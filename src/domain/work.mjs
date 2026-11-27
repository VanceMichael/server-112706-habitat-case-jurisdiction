import { addDays, assertDate, isAfter, isDate, timestamp } from './dates.mjs';
import { badRequest, conflict, forbidden, notFound, unprocessable } from './errors.mjs';
import { assertGrid } from './ownership.mjs';

const OUTCOMES = new Set(['completed', 'partial', 'insufficient-evidence', 'needs-more']);
const ACTIVE = new Set(['planned', 'started']);

function texts(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new TypeError('至少需要一个网格');
  }
  const out = [];
  for (const value of values) {
    assertGrid(value);
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

function text(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${field}必须是非空字符串`);
  }
  return value;
}

function copyCoverage(entry) {
  return { ...entry, history: entry.history.map(item => ({ ...item })) };
}

export class WorkBook {
  #incidents;
  #ownership;
  #orders = new Map();
  #visits = new Map();
  #acceptances = new Map(); // `${incidentId}|${grid}` -> [decision]
  #coordinationGroups = new Map();
  #orderSeq = 0;
  #visitSeq = 0;
  #acceptSeq = 0;
  #groupSeq = 0;
  #handoverSeq = 0;
  #handoverKeys = new Map();

  constructor({ incidents, ownership }) {
    if (!incidents || !ownership) throw new TypeError('WorkBook 需要事项与归属资料');
    this.#incidents = incidents;
    this.#ownership = ownership;
  }

  get orders() {
    return [...this.#orders.values()];
  }

  order(id) {
    const found = this.#orders.get(id);
    if (!found) throw notFound(`找不到复查计划 ${id}`);
    return found;
  }

  viewOrder(id) {
    return this.#orderView(this.order(id));
  }

  /** 只读查询，未知编号返回 null。 */
  tryOrder(id) {
    const found = this.#orders.get(id);
    return found ? this.#orderView(found) : null;
  }

  #orderView(order) {
    return {
      id: order.id,
      incidentId: order.incidentId,
      unit: order.unit,
      coordinator: order.coordinator,
      plannedOn: order.plannedOn,
      startedOn: order.startedOn,
      status: order.status,
      handoffFrom: order.handoffFrom,
      coverage: order.coverage.map(copyCoverage),
      executionOwnership: order.executionOwnership.map(item => ({ ...item })),
      sharedVisitGroup: order.sharedVisitGroup,
      independentReviewOf: order.independentReviewOf,
      reviewReason: order.reviewReason,
      createdBy: order.createdBy,
      createdAt: order.createdAt,
      note: order.note,
      visits: order.visits.map(visitId => this.#visitView(this.#visits.get(visitId))),
      sourceFacts: order.sourceFacts ? structuredClone(order.sourceFacts) : null
    };
  }

  createOrder({
    id = null,
    incidentId,
    unit,
    grids,
    plannedOn,
    coordinator = null,
    createdBy,
    at = new Date(),
    note = '',
    acknowledgeOverlap = false,
    sharedVisitWith = [],
    independentReviewOf = null,
    reviewReason = '',
    handoffFrom = null,
    sourceFacts = null
  }) {
    text(unit, '承接单位');
    text(createdBy, '经办人');
    assertDate(plannedOn, '承诺日期');
    const incident = this.#incidents.incident(incidentId);
    if (incident.closedAt) throw conflict('事项已结束，不能新建复查计划');
    const scope = this.#incidents.scope(incidentId);
    const coverageGrids = texts(grids);

    for (const grid of coverageGrids) {
      const part = scope.parts[grid];
      if (!part) throw unprocessable(`网格 ${grid} 不在事项范围内`);
      if (!part.confirmed) {
        throw unprocessable(`网格 ${grid} 归属或范围尚未确定，应先补证，不能直接安排复查`);
      }
      if (!part.needRecheck) {
        throw unprocessable(`网格 ${grid} 尚未被经办人判定需要复查`);
      }
      // 仍是存疑范围的部分允许"部分完成"：经办人已明确需复查，接收方按获准范围承接。
      const duty = this.#ownership.at(grid, plannedOn);
      if (!duty.covered) throw unprocessable(`${plannedOn} 网格 ${grid} 没有归属资料`);
      if (duty.primary !== unit && !duty.support.includes(unit)) {
        throw forbidden(`${unit} 在 ${plannedOn} 对网格 ${grid} 没有职责`, {
          grid, primary: duty.primary, support: duty.support
        });
      }
    }

    const overlap = this.#findOverlap(incidentId, coverageGrids);
    if (overlap.length > 0) {
      const units = new Set([unit, ...overlap.map(item => item.order.unit)]);
      const missingCoordinator = overlap.filter(item => !item.order.coordinator);
      if (!coordinator && units.size > 1) {
        throw conflict('跨单位重复承诺同一范围的现场责任，必须指定本单位协调员', {
          grids: overlap.map(item => item.grid),
          units: [...units]
        });
      }
      if (units.size > 1 && missingCoordinator.length > 0) {
        throw conflict('已有计划缺少协调员，不能形成显式协同承诺', {
          orders: missingCoordinator.map(item => item.order.id)
        });
      }
      if (!acknowledgeOverlap && sharedVisitWith.length === 0) {
        throw conflict('相同范围已有其他有效复查计划；须显式确认协同或共用现场', {
          overlaps: overlap.map(item => ({
            grid: item.grid, orderId: item.order.id, unit: item.order.unit,
            plannedOn: item.order.plannedOn, coordinator: item.order.coordinator
          }))
        });
      }
    }

    if (sharedVisitWith.length > 0) {
      for (const otherId of sharedVisitWith) {
        const other = this.order(otherId);
        if (other.incidentId !== incidentId) throw unprocessable('只能共用同一事项的现场复查');
        if (!ACTIVE.has(other.status)) throw conflict(`计划 ${otherId} 已不处于可共用状态`);
        const shared = other.coverage.some(entry =>
          entry.state === 'committed' && coverageGrids.includes(entry.grid));
        if (!shared) throw unprocessable(`计划 ${otherId} 与本次覆盖范围没有交集`);
      }
      if (!coordinator) throw unprocessable('共用现场复查必须承诺本单位协调员');
    }

    let groupId = null;
    if (sharedVisitWith.length > 0) {
      const existingGroups = new Set(sharedVisitWith.map(otherId => this.order(otherId).sharedVisitGroup).filter(Boolean));
      groupId = existingGroups.size === 1 ? [...existingGroups][0] : this.#newGroupId();
      for (const otherId of sharedVisitWith) {
        const other = this.order(otherId);
        other.sharedVisitGroup = groupId;
        if (!this.#coordinationGroups.has(groupId)) {
          this.#coordinationGroups.set(groupId, { id: groupId, orders: new Set() });
        }
        this.#coordinationGroups.get(groupId).orders.add(otherId);
      }
      if (existingGroups.size > 1) {
        // 合并多个既有协同组，保留一个组号。
        for (const oldGroup of existingGroups) {
          const group = this.#coordinationGroups.get(oldGroup);
          if (!group) continue;
          for (const orderId of group.orders) {
            this.order(orderId).sharedVisitGroup = groupId;
            this.#coordinationGroups.get(groupId).orders.add(orderId);
          }
          this.#coordinationGroups.delete(oldGroup);
        }
      }
    }

    let orderId = id;
    if (orderId !== null) {
      if (typeof orderId !== 'string' || orderId.trim() === '') {
        throw new TypeError('计划编号必须是非空字符串');
      }
      if (this.#orders.has(orderId)) throw conflict(`复查计划 ${orderId} 已存在`);
    } else {
      do {
        orderId = `WO-${String(++this.#orderSeq).padStart(4, '0')}`;
      } while (this.#orders.has(orderId));
    }

    const order = {
      id: orderId,
      incidentId,
      unit,
      coordinator,
      plannedOn,
      startedOn: null,
      status: 'planned',
      handoffFrom,
      coverage: coverageGrids.map(grid => ({
        grid,
        state: 'committed',
        deadline: scope.parts[grid].recheck?.deadline ?? null,
        committedAt: timestamp(at),
        note: '',
        history: [{ at: timestamp(at), by: createdBy, action: 'commit', reason: note || '' }]
      })),
      executionOwnership: [],
      sharedVisitGroup: groupId,
      independentReviewOf,
      reviewReason,
      createdBy,
      createdAt: timestamp(at),
      note,
      visits: [],
      sourceFacts
    };
    this.#orders.set(orderId, order);
    if (groupId) {
      if (!this.#coordinationGroups.has(groupId)) {
        this.#coordinationGroups.set(groupId, { id: groupId, orders: new Set() });
      }
      this.#coordinationGroups.get(groupId).orders.add(orderId);
    }

    if (overlap.length > 0) {
      for (const item of overlap) {
        item.order.coverage.find(entry => entry.grid === item.grid).history.push({
          at: timestamp(at), by: createdBy, action: 'overlap-acknowledged',
          reason: `与 ${orderId} 协调，协调员 ${coordinator ?? '未指定'}`
        });
      }
    }
    return this.#orderView(order);
  }

  #newGroupId() {
    return `SV-${String(++this.#groupSeq).padStart(4, '0')}`;
  }

  #findOverlap(incidentId, grids) {
    const found = [];
    for (const order of this.#orders.values()) {
      if (order.incidentId !== incidentId || !ACTIVE.has(order.status)) continue;
      for (const entry of order.coverage) {
        if (entry.state === 'committed' && grids.includes(entry.grid)) {
          found.push({ order, grid: entry.grid });
        }
      }
    }
    return found;
  }

  /** 修复范围缩小后，受影响的未开始计划必须重新确认覆盖。 */
  applyScopeChange(incidentId, before, after, { by, at = new Date(), action = 'scope-change' }) {
    const affected = [];
    for (const order of this.#orders.values()) {
      if (order.incidentId !== incidentId || !ACTIVE.has(order.status)) continue;
      const changed = [];
      for (const entry of order.coverage) {
        if (entry.state !== 'committed') continue;
        const part = after.parts[entry.grid];
        const stillNeeded = part?.confirmed && part?.needRecheck;
        if (stillNeeded) continue;
        changed.push(entry.grid);
        if (order.status === 'planned') {
          entry.state = 'needs-reconfirm';
          entry.note = part
            ? '证据范围已变化，须重新确认覆盖'
            : '来源记录更正后该网格已不属于事项范围';
        }
        entry.history.push({
          at: timestamp(at), by, action,
          reason: part ? '范围或复查要求已变化' : '网格已移出范围'
        });
      }
      if (changed.length > 0) {
        affected.push({ orderId: order.id, gridChanged: changed, started: order.status !== 'planned' });
      }
    }
    return affected;
  }

  reconfirmCoverage(orderId, { grids, by, at = new Date(), note = '' }) {
    const order = this.order(orderId);
    text(by, '确认人');
    if (order.status === 'cancelled' || order.status === 'closed') {
      throw conflict('计划已经结束');
    }
    const scope = this.#incidents.scope(order.incidentId);
    for (const grid of texts(grids)) {
      const entry = order.coverage.find(item => item.grid === grid);
      if (!entry) throw unprocessable(`计划 ${orderId} 未覆盖网格 ${grid}`);
      if (entry.state === 'committed') continue;
      if (entry.state !== 'needs-reconfirm') {
        throw conflict(`网格 ${grid} 当前状态为 ${entry.state}，不能重新确认`);
      }
      const part = scope.parts[grid];
      if (!part?.confirmed || !part?.needRecheck) {
        throw unprocessable(`网格 ${grid} 已不在复查范围内，只能撤销该部分覆盖`);
      }
      entry.state = 'committed';
      entry.note = note;
      entry.history.push({ at: timestamp(at), by, action: 'reconfirm', reason: note });
    }
    return this.#orderView(order);
  }

  dropCoverage(orderId, { grid, by, at = new Date(), reason }) {
    const order = this.order(orderId);
    text(by, '经办人');
    if (!reason) throw badRequest('撤销覆盖必须说明原因');
    if (order.status === 'started') {
      throw conflict('现场工作已经开始，不能撤销已开始的覆盖范围');
    }
    const entry = order.coverage.find(item => item.grid === grid);
    if (!entry) throw unprocessable(`计划 ${orderId} 未覆盖网格 ${grid}`);
    if (entry.state === 'dropped') return this.#orderView(order);
    entry.state = 'dropped';
    entry.note = reason;
    entry.history.push({ at: timestamp(at), by, action: 'drop', reason });
    if (!order.coverage.some(item => item.state === 'committed')) {
      order.status = 'cancelled';
      order.cancelledAt = timestamp(at);
      order.cancelReason = reason;
    }
    return this.#orderView(order);
  }

  startOrder(orderId, { by, at = new Date(), onDate }) {
    const order = this.order(orderId);
    text(by, '现场负责人');
    assertDate(onDate, '进场日期');
    if (order.status !== 'planned') throw conflict(`计划 ${orderId} 当前状态不能进场`);
    if (onDate < order.plannedOn) {
      throw conflict(`计划承诺于 ${order.plannedOn} 起执行，不能提前进场`);
    }
    const committed = order.coverage.filter(entry => entry.state === 'committed');
    const blocked = order.coverage.filter(entry => entry.state === 'needs-reconfirm');
    if (blocked.length > 0) {
      throw conflict('覆盖范围因证据变化需要重新确认，确认前不能进场', {
        grids: blocked.map(entry => entry.grid)
      });
    }
    if (committed.length === 0) throw conflict('没有已确认的覆盖范围，不能进场');

    const snapshots = [];
    for (const entry of committed) {
      const duty = this.#ownership.at(entry.grid, onDate);
      if (duty.covered && (duty.primary === order.unit || duty.support.includes(order.unit))) {
        snapshots.push({
          grid: entry.grid, primary: duty.primary, support: duty.support,
          versionId: duty.versionId, ownershipDate: onDate, handoverDayFinish: false,
          handoverDate: null
        });
        continue;
      }
      // 进场日已经换界：仅当计划在换界前已作出承诺，才允许当天按旧归属办完约定采证。
      const previousDate = addDays(onDate, -1);
      const previous = this.#ownership.at(entry.grid, previousDate);
      const transfer = this.#ownership.transfersAt(onDate)
        .find(item => item.grid === entry.grid && item.fromUnit === order.unit);
      const committedBefore = entry.committedAt.slice(0, 10) < onDate;
      if (transfer && committedBefore &&
          (previous.primary === order.unit || previous.support.includes(order.unit))) {
        snapshots.push({
          grid: entry.grid, primary: previous.primary, support: previous.support,
          versionId: previous.versionId, ownershipDate: previousDate,
          handoverDayFinish: true, handoverDate: onDate
        });
        continue;
      }
      throw forbidden(`${order.unit} 在 ${onDate} 对网格 ${entry.grid} 没有现场职责`, {
        grid: entry.grid, currentPrimary: duty.primary, transferEffectiveOn: transfer?.effectiveOn ?? null
      });
    }

    order.startedOn = onDate;
    order.startedAt = timestamp(at);
    order.startedBy = by;
    order.status = 'started';
    order.executionOwnership = snapshots;
    return this.#orderView(order);
  }

  submitVisit(orderId, { by, at = new Date(), visitedOn, results, note = '' }) {
    const order = this.order(orderId);
    text(by, '提交人');
    assertDate(visitedOn, '现场日期');
    if (order.status !== 'started' && order.status !== 'handed-over') {
      throw conflict('计划尚未进场，不能提交现场记录');
    }
    if (!Array.isArray(results) || results.length === 0) {
      throw unprocessable('现场记录至少要包含一个网格的结果');
    }
    const seen = new Set();
    const normalized = [];
    for (const result of results) {
      if (!result || typeof result !== 'object') throw new TypeError('现场结果必须是对象');
      assertGrid(result.grid);
      if (seen.has(result.grid)) throw unprocessable(`现场结果重复包含网格 ${result.grid}`);
      seen.add(result.grid);
      const entry = order.coverage.find(item => item.grid === result.grid);
      if (!entry || (entry.state !== 'committed' && entry.state !== 'handed-over')) {
        throw unprocessable(`计划未承诺覆盖网格 ${result.grid}`);
      }
      if (entry.state === 'handed-over') {
        // 剩余责任已移交：只可在换界当天办完已约定的采证，已执行的记录不受影响。
        const effectiveOn = entry.handoverEffectiveOn;
        if (!order.startedOn || order.startedOn >= effectiveOn || visitedOn > effectiveOn) {
          throw conflict(`网格 ${result.grid} 的剩余责任已于 ${effectiveOn} 移交，不能继续提交现场记录`, {
            grid: result.grid, handoverEffectiveOn: effectiveOn
          });
        }
      }
      if (!OUTCOMES.has(result.outcome)) {
        throw unprocessable(`网格 ${result.grid} 的复查结果无效`);
      }
      const ownership = this.#executionOwnership(order, result.grid, visitedOn);
      normalized.push({
        grid: result.grid,
        outcome: result.outcome,
        note: result.note ?? '',
        ownership
      });
    }

    const visitId = `FV-${String(++this.#visitSeq).padStart(4, '0')}`;
    const visit = {
      id: visitId,
      incidentId: order.incidentId,
      orderId,
      unit: order.unit,
      visitedOn,
      submittedBy: by,
      submittedAt: timestamp(at),
      note,
      results: normalized,
      acceptance: []
    };
    this.#visits.set(visitId, visit);
    order.visits.push(visitId);
    return this.#visitView(visit);
  }

  #visitView(visit) {
    if (!visit) return null;
    return {
      ...visit,
      results: visit.results.map(item => ({ ...item, ownership: { ...item.ownership, support: [...item.ownership.support] } })),
      acceptance: visit.acceptance.map(item => ({ ...item }))
    };
  }

  /**
   * 现场记录归属取执行当时。计划已进场时，现场日期必须落在已登记的现场区间内；
   * 未进场但计划在换界前承诺时，仅允许换界当天按旧归属完成约定采证。
   */
  #executionOwnership(order, grid, visitedOn) {
    const entry = order.coverage.find(item => item.grid === grid);
    if (order.startedOn) {
      if (visitedOn < order.startedOn) {
        throw conflict(`现场日期 ${visitedOn} 早于计划入场日期 ${order.startedOn}`);
      }
      const snapshot = order.executionOwnership.find(item => item.grid === grid);
      if (!snapshot) throw conflict(`网格 ${grid} 没有进场归属快照`);
      if (snapshot.handoverDayFinish) {
        if (isAfter(visitedOn, snapshot.handoverDate)) {
          throw conflict(
            `换界当天 ${snapshot.handoverDate} 可完成已约定的采证，不能延后到 ${visitedOn} 补交`,
            { grid, handoverDate: snapshot.handoverDate }
          );
        }
        return {
          primary: snapshot.primary,
          support: [...snapshot.support],
          versionId: snapshot.versionId,
          ownershipDate: snapshot.ownershipDate,
          handoverDayFinish: true,
          executedAfterHandover: true
        };
      }
      const current = this.#ownership.at(grid, visitedOn);
      if (current.primary !== order.unit && !current.support.includes(order.unit)) {
        // 换界当天仍在现场的旧班组可以办完约定采证，但只限当天。
        const transferToday = this.#ownership.transfersAt(visitedOn)
          .find(item => item.grid === grid && item.fromUnit === order.unit);
        const previous = this.#ownership.at(grid, addDays(visitedOn, -1));
        if (transferToday && order.startedOn < visitedOn &&
            (previous.primary === order.unit || previous.support.includes(order.unit))) {
          return {
            primary: previous.primary,
            support: [...previous.support],
            versionId: previous.versionId,
            ownershipDate: addDays(visitedOn, -1),
            handoverDayFinish: true,
            executedAfterHandover: true
          };
        }
        throw conflict(`网格 ${grid} 已不在 ${order.unit} 当前职责内，不能继续提交现场记录`, {
          grid, transferEffectiveOn: this.#nextTransferDate(grid, visitedOn)
        });
      }
      return {
        primary: snapshot.primary,
        support: [...snapshot.support],
        versionId: snapshot.versionId,
        ownershipDate: snapshot.ownershipDate,
        handoverDayFinish: false,
        executedAfterHandover: false
      };
    }

    // 未登记进场：仅换界当天可按换界前已承诺的范围办完约定采证。
    const current = this.#ownership.at(grid, visitedOn);
    if (!current.covered) {
      throw unprocessable(`网格 ${grid} 在 ${visitedOn} 没有归属资料`);
    }
    const priorPromise = entry.committedAt.slice(0, 10) < visitedOn;
    const transferToday = this.#ownership.transfersAt(visitedOn)
      .find(item => item.grid === grid && item.fromUnit === order.unit);
    if (transferToday && priorPromise) {
      const previous = this.#ownership.at(grid, addDays(visitedOn, -1));
      if (previous.primary === order.unit || previous.support.includes(order.unit)) {
        return {
          primary: previous.primary,
          support: [...previous.support],
          versionId: previous.versionId,
          ownershipDate: addDays(visitedOn, -1),
          handoverDayFinish: true,
          executedAfterHandover: true
        };
      }
    }
    if (current.primary !== order.unit && !current.support.includes(order.unit)) {
      throw forbidden(`${order.unit} 在 ${visitedOn} 对网格 ${grid} 没有现场职责`, {
        grid, currentPrimary: current.primary
      });
    }
    return {
      primary: current.primary,
      support: [...current.support],
      versionId: current.versionId,
      ownershipDate: visitedOn,
      handoverDayFinish: false,
      executedAfterHandover: false
    };
  }

  #nextTransferDate(grid, after) {
    const dates = new Set();
    for (const order of this.#orders.values()) {
      for (const entry of order.coverage) {
        if (entry.grid === grid && entry.committedAt) dates.add(entry.committedAt.slice(0, 10));
      }
    }
    for (const version of this.#ownership.versions) {
      if (grid in version.primary && version.from > after) dates.add(version.from);
    }
    return [...dates].sort()[0] ?? null;
  }

  visit(id) {
    const found = this.#visits.get(id);
    if (!found) throw notFound(`找不到现场记录 ${id}`);
    return found;
  }

  viewVisit(id) {
    return this.#visitView(this.visit(id));
  }

  /**
   * 新主责按网格决定是否接纳证据。旧班组不能替新主责关闭未核验范围。
   * 已接纳的成果保留在历史中，后续边界调整不会作废。
   */
  decideEvidence(visitId, { by, unit, at = new Date(), onDate, decisions, note = '' }) {
    const visit = this.visit(visitId);
    text(by, '决定人');
    assertDate(onDate, '决定日期');
    if (!Array.isArray(decisions) || decisions.length === 0) {
      throw unprocessable('至少需要对一个网格作出决定');
    }
    const known = new Set(visit.results.map(item => item.grid));
    const seen = new Set();
    for (const decision of decisions) {
      assertGrid(decision?.grid);
      if (seen.has(decision.grid)) throw unprocessable(`网格 ${decision.grid} 重复决定`);
      seen.add(decision.grid);
      if (!known.has(decision.grid)) throw unprocessable(`现场记录不包含网格 ${decision.grid}`);
      if (typeof decision.accepted !== 'boolean') throw new TypeError('accepted 必须是布尔值');
      const duty = this.#ownership.at(decision.grid, onDate);
      if (!duty.covered) throw unprocessable(`${onDate} 网格 ${decision.grid} 没有归属资料`);
      if (unit !== duty.primary) {
        throw forbidden('只有当前主责单位可以决定是否接纳证据', {
          grid: decision.grid, currentPrimary: duty.primary, attemptedBy: unit
        });
      }
      if (!decision.accepted && !decision.reason) {
        throw badRequest(`拒绝接纳 ${decision.grid} 的证据必须说明理由`);
      }
      // 拒绝接纳不关闭责任：该网格仍留在当前主责的待办中，由其另行安排。
      const priorAccepted = (this.#acceptances.get(`${visit.incidentId}|${decision.grid}`) ?? [])
        .find(item => item.visitId === visitId && item.accepted);
      if (priorAccepted) throw conflict(`现场记录 ${visitId} 的网格 ${decision.grid} 已作出接纳决定`);
      const record = {
        id: `EV-${String(++this.#acceptSeq).padStart(4, '0')}`,
        incidentId: visit.incidentId,
        grid: decision.grid,
        visitId,
        orderId: visit.orderId,
        executingUnit: visit.unit,
        accepted: decision.accepted,
        outcome: decision.accepted
          ? visit.results.find(item => item.grid === decision.grid).outcome
          : null,
        reason: decision.reason ?? note,
        decidedBy: by,
        decidingUnit: unit,
        decidedAt: timestamp(at),
        ownership: {
          primary: duty.primary,
          support: [...duty.support],
          versionId: duty.versionId
        }
      };
      visit.acceptance.push(record);
      const key = `${visit.incidentId}|${decision.grid}`;
      const list = this.#acceptances.get(key) ?? [];
      list.push(record);
      this.#acceptances.set(key, list);
      // 已接纳并完成的网格不再是移交缺口；撤销仍未确认的移交建议。
      if (record.accepted) {
        const scope = this.#incidents.scope(visit.incidentId);
        if (!scope.parts[decision.grid]?.needRecheck ||
            record.outcome === 'completed') {
          for (const handover of this.#handoverKeys.values()) {
            if (handover.incidentId === visit.incidentId &&
                handover.grid === decision.grid && handover.status === 'proposed') {
              handover.status = 'superseded';
              handover.supersededAt = timestamp(at);
              handover.supersededBy = record.id;
            }
          }
        }
      }
    }
    return this.#visitView(visit);
  }

  acceptancesFor(incidentId, grid = null) {
    if (grid) {
      return (this.#acceptances.get(`${incidentId}|${grid}`) ?? []).map(item => ({ ...item }));
    }
    const out = [];
    for (const [key, list] of this.#acceptances) {
      if (!key.startsWith(`${incidentId}|`)) continue;
      out.push(...list.map(item => ({ ...item })));
    }
    return out;
  }

  latestAcceptance(incidentId, grid) {
    const list = this.acceptancesFor(incidentId, grid);
    return list.length === 0 ? null : list[list.length - 1];
  }

  /** 同一事项可跨网格共用一次现场复查：检查一次现场是否覆盖多个部分。 */
  visitsFor(incidentId) {
    return [...this.#visits.values()]
      .filter(visit => visit.incidentId === incidentId)
      .map(visit => this.#visitView(visit));
  }

  ordersFor(incidentId) {
    return [...this.#orders.values()]
      .filter(order => order.incidentId === incidentId)
      .map(order => this.#orderView(order));
  }

  activeOrdersForUnit(unit) {
    return [...this.#orders.values()]
      .filter(order => order.unit === unit && ACTIVE.has(order.status))
      .map(order => this.#orderView(order));
  }

  /** 逐网格责任状态，含时限与已接纳证据。 */
  obligationState(incidentId, asOf, { unit = null } = {}) {
    assertDate(asOf, '查询日期');
    const scope = this.#incidents.scope(incidentId, asOf);
    const result = {};
    for (const [grid, part] of Object.entries(scope.parts)) {
      const duty = this.#ownership.at(grid, asOf);
      const acceptance = this.latestAcceptance(incidentId, grid);
      const fulfilled = Boolean(acceptance?.accepted && acceptance.outcome === 'completed');
      const orders = [...this.#orders.values()].filter(order =>
        order.incidentId === incidentId && ACTIVE.has(order.status) &&
        order.coverage.some(entry => entry.grid === grid &&
          (entry.state === 'committed' || entry.state === 'needs-reconfirm')));
      const visits = this.visitsFor(incidentId).filter(visit =>
        visit.results.some(item => item.grid === grid));
      let status;
      if (!part.confirmed) status = 'evidence-needed';
      else if (!part.needRecheck) status = 'monitor';
      else if (fulfilled) status = 'fulfilled';
      else if (visits.some(visit => {
        const outcome = visit.results.find(item => item.grid === grid)?.outcome;
        const acceptedHere = (this.#acceptances.get(`${incidentId}|${grid}`) ?? [])
          .some(acc => acc.visitId === visit.id && acc.accepted);
        return outcome && outcome !== 'completed' && !acceptedHere;
      })) {
        // 组织提交了部分完成或依据不足的结果，尚待主责决定是否接纳。
        status = 'awaiting-acceptance';
      } else if (orders.some(order => order.status === 'started')) status = 'in-progress';
      else if (orders.length > 0) status = 'planned';
      else status = 'unplanned';
      const recheck = part.recheck;
      const overdue = Boolean(part.needRecheck && !fulfilled && recheck && isAfter(asOf, recheck.deadline));
      if (unit && duty.primary !== unit && !duty.support.includes(unit) &&
          !orders.some(order => order.unit === unit)) {
        continue;
      }
      result[grid] = {
        grid,
        confirmed: part.confirmed,
        uncertain: part.uncertain,
        overlap: part.overlap,
        needRecheck: part.needRecheck,
        discoveryDate: recheck?.discoveryDate ?? part.firstSeenOn,
        deadline: recheck?.deadline ?? null,
        overdue,
        fulfilled,
        status,
        primary: duty.primary,
        support: duty.support,
        versionId: duty.versionId,
        acceptance,
        orders: orders.map(order => ({
          id: order.id, unit: order.unit, status: order.status,
          plannedOn: order.plannedOn, startedOn: order.startedOn,
          coordinator: order.coordinator,
          coverage: order.coverage.filter(entry => entry.grid === grid).map(copyCoverage)
        })),
        visits: visits.map(visit => ({
          id: visit.id, unit: visit.unit, visitedOn: visit.visitedOn,
          result: visit.results.find(item => item.grid === grid),
          accepted: visit.acceptance.some(item => item.grid === grid && item.accepted)
        }))
      };
    }
    return result;
  }

  closeOrder(orderId, { by, at = new Date(), note = '' }) {
    const order = this.order(orderId);
    text(by, '经办人');
    if (order.status === 'cancelled' || order.status === 'closed') {
      throw conflict('计划已经结束');
    }
    const scope = this.#incidents.scope(order.incidentId);
    const open = order.coverage.filter(entry => {
      if (entry.state !== 'committed' && entry.state !== 'needs-reconfirm') return false;
      // 已执行但仍需处理的范围不能结束；事项已不再要求复查的范围可结案保留历史。
      const stillNeeded = scope.parts[entry.grid]?.confirmed && scope.parts[entry.grid]?.needRecheck;
      if (!stillNeeded) return false;
      return !this.#gridFulfilledByOrder(order, entry.grid);
    });
    if (open.length > 0) {
      throw conflict('仍有未核验的网格，不能结束计划', { grids: open.map(entry => entry.grid) });
    }
    order.status = 'closed';
    order.closedAt = timestamp(at);
    order.closedBy = by;
    order.closeNote = note;
    return this.#orderView(order);
  }

  #gridFulfilledByOrder(order, grid) {
    const acceptance = this.latestAcceptance(order.incidentId, grid);
    return Boolean(acceptance?.accepted && acceptance.outcome === 'completed');
  }

  /** 已移交网格的旧计划部分不再计入未完成责任，但历史保留。 */
  retireTransferredCoverage(orderId, { grids, by, at = new Date(), reason = '交接已由接收单位确认', effectiveOn = null }) {
    const order = this.order(orderId);
    text(by, '经办人');
    for (const grid of grids) {
      const entry = order.coverage.find(item => item.grid === grid);
      if (!entry || entry.state === 'dropped' || entry.state === 'handed-over') continue;
      // 已开始的现场不会被撤销，但剩余责任随边界移交。
      entry.state = 'handed-over';
      entry.retiredAt = timestamp(at);
      entry.handoverEffectiveOn = effectiveOn ?? (at instanceof Date
        ? at.toISOString().slice(0, 10)
        : String(at).slice(0, 10));
      entry.note = reason;
      entry.history.push({ at: timestamp(at), by, action: 'handover-confirmed', reason });
    }
    if (!order.coverage.some(item => item.state === 'committed' || item.state === 'needs-reconfirm')) {
      if (order.status === 'planned') {
        order.status = 'cancelled';
        order.cancelledAt = timestamp(at);
        order.cancelReason = reason;
      } else if (order.status === 'started') {
        // 现场已经开始：保留"可补交换界当天采证"的窗口，不再标记为彻底关闭。
        order.status = 'handed-over';
        order.handedOverAt = timestamp(at);
        order.closeNote = `剩余范围已移交；${reason}`;
      }
    }
    return this.#orderView(order);
  }

  /** 事项经办汇总：历史履责、当前责任、证据缺口。 */
  caseSnapshot(incidentId, asOf) {
    const incident = this.#incidents.incident(incidentId);
    const scope = this.#incidents.scope(incidentId, asOf);
    const obligations = this.obligationState(incidentId, asOf);
    const historical = [];
    for (const [grid, part] of Object.entries(scope.parts)) {
      for (const observationId of [...part.confirmedBy, ...part.uncertainBy]) {
        const observation = this.#incidents.observations.get(observationId);
        if (!observation) continue;
        historical.push({
          grid, observationId, recordedOn: observation.recordedOn,
          observer: observation.observer, restricted: observation.restricted,
          confirmed: part.confirmedBy.includes(observationId)
        });
      }
    }
    const evidenceBefore = this.acceptancesFor(incidentId);
    return {
      incidentId,
      objectRef: incident.objectRef,
      sourceObjectRefs: [...incident.sourceObjectRefs],
      asOf,
      scope,
      obligations,
      historical,
      acceptedEvidence: evidenceBefore,
      evidenceGapGrids: Object.values(obligations)
        .filter(item => item.uncertain || !item.confirmed).map(item => item.grid),
      overdueGrids: Object.values(obligations)
        .filter(item => item.overdue).map(item => item.grid),
      openGrids: Object.values(obligations)
        .filter(item => item.needRecheck && !item.fulfilled).map(item => item.grid)
    };
  }

  /** 某网格的历史归属与处置轨迹，供经办核对换界前后。 */
  gridHistory(grid, { until = null } = {}) {
    assertGrid(grid);
    const versions = this.#ownership.versions
      .filter(version => grid in version.primary)
      .filter(version => until === null || version.from <= until)
      .map(version => ({
        versionId: version.id, from: version.from, until: version.until,
        primary: version.primary[grid], support: [...(version.support[grid] ?? [])]
      }));
    const visits = [];
    for (const order of this.#orders.values()) {
      for (const visitId of order.visits) {
        const visit = this.#visits.get(visitId);
        const result = visit.results.find(item => item.grid === grid);
        if (!result) continue;
        visits.push({
          visitId, orderId: order.id, incidentId: order.incidentId,
          unit: visit.unit, visitedOn: visit.visitedOn,
          outcome: result.outcome, ownership: result.ownership,
          accepted: visit.acceptance.some(item => item.grid === grid && item.accepted),
          decidedBy: visit.acceptance.find(item => item.grid === grid)?.decidingUnit ?? null
        });
      }
    }
    return { grid, versions, visits };
  }

  isOrderActive(orderId) {
    const order = this.#orders.get(orderId);
    return Boolean(order && ACTIVE.has(order.status));
  }

  /**
   * 生成或补全某生效日的移交建议。按 计划+网格+生效日 幂等。
   * 只要计划单位在换界前对该网格有职责、换界后不再是主责，就向新主责提出移交：
   * 这覆盖主责转出（旧主责可能仍保留协同角色）以及协同职责结束两种情形。
   */
  planHandovers(effectiveOn, { by = 'system' } = {}) {
    assertDate(effectiveOn, '换界日期');
    const previousDate = addDays(effectiveOn, -1);
    const created = [];
    for (const order of this.#orders.values()) {
      if (order.status !== 'planned' && order.status !== 'started') continue;
      for (const entry of order.coverage) {
        if (entry.state !== 'committed' && entry.state !== 'needs-reconfirm') continue;
        const duty = this.#ownership.at(entry.grid, effectiveOn);
        if (duty.primary === order.unit) continue;
        const previous = this.#ownership.at(entry.grid, previousDate);
        const hadDuty = previous.covered &&
          (previous.primary === order.unit || previous.support.includes(order.unit));
        if (!hadDuty) continue;
        // 新版本没有覆盖该网格时也必须留下缺口记录，不能让待办静默留在旧单位。
        if (!duty.covered) {
          const key = `${order.id}|${entry.grid}|${effectiveOn}|uncovered`;
          if (this.#handoverKeys.has(key)) continue;
          const scope = this.#incidents.scope(order.incidentId);
          const part = scope.parts[entry.grid];
          const record = {
            id: `HO-${String(++this.#handoverSeq).padStart(4, '0')}`,
            key,
            effectiveOn,
            incidentId: order.incidentId,
            grid: entry.grid,
            fromUnit: order.unit,
            toUnit: null,
            previousPrimary: previous.primary ?? null,
            wasSupport: previous.primary !== order.unit,
            orderId: order.id,
            orderStatusAtHandover: order.status,
            deadline: part?.recheck?.deadline ?? null,
            discoveryDate: part?.firstSeenOn ?? null,
            coverageState: entry.state,
            status: 'uncovered',
            acceptedOn: null,
            acceptedBy: null,
            acceptedOrderId: null,
            declinedReason: null
          };
          this.#handoverKeys.set(key, record);
          created.push({ ...record });
          continue;
        }
        const acceptance = this.latestAcceptance(order.incidentId, entry.grid);
        if (acceptance?.accepted) continue;
        const key = `${order.id}|${entry.grid}|${effectiveOn}`;
        if (this.#handoverKeys.has(key)) continue;
        const scope = this.#incidents.scope(order.incidentId);
        const part = scope.parts[entry.grid];
        const record = {
          id: `HO-${String(++this.#handoverSeq).padStart(4, '0')}`,
          key,
          effectiveOn,
          incidentId: order.incidentId,
          grid: entry.grid,
          fromUnit: order.unit,
          toUnit: duty.primary,
          previousPrimary: previous.primary ?? null,
          wasSupport: previous.primary !== order.unit,
          orderId: order.id,
          orderStatusAtHandover: order.status,
          deadline: part?.recheck?.deadline ?? null,
          discoveryDate: part?.firstSeenOn ?? null,
          coverageState: entry.state,
          status: 'proposed',
          createdAt: timestamp(new Date()),
          createdBy: by,
          acceptedOn: null,
          acceptedBy: null,
          acceptedOrderId: null,
          declinedReason: null
        };
        this.#handoverKeys.set(key, record);
        created.push({ ...record });
      }
    }
    return created;
  }

  allHandovers() {
    return [...this.#handoverKeys.values()].map(item => ({ ...item }));
  }

  findHandover(id) {
    const found = [...this.#handoverKeys.values()].find(item => item.id === id);
    return found ? { ...found } : null;
  }

  updateHandover(id, patch) {
    const found = [...this.#handoverKeys.values()].find(item => item.id === id);
    if (!found) return null;
    Object.assign(found, patch);
    return { ...found };
  }
}

export { OUTCOMES, isDate };
