import { assertDate, isDate, isPastDeadline, today, timestamp } from './domain/dates.mjs';
import { badRequest, conflict, forbidden, notFound, unauthorized, unprocessable } from './domain/errors.mjs';
import { loadArchive, archiveAccessor } from './source.mjs';
import { IncidentBook, ObservationBook } from './domain/incidents.mjs';
import { OwnershipRegistry, assertGrid } from './domain/ownership.mjs';
import { WorkBook } from './domain/work.mjs';

const ROLES = new Set(['coordinator', 'observer', 'unit']);

function principalOf(input) {
  if (!input || typeof input !== 'object') throw unauthorized();
  const id = input.id;
  if (typeof id !== 'string' || id.trim() === '') throw unauthorized('身份缺少编号');
  if (!ROLES.has(input.role)) throw unauthorized(`身份角色无效：${input.role}`);
  if (input.role === 'unit' && (typeof input.unit !== 'string' || !input.unit)) {
    throw unauthorized('管护单位身份缺少单位编号');
  }
  return {
    id,
    role: input.role,
    unit: input.role === 'unit' ? input.unit : null,
    coordinator: input.coordinator === true,
    displayName: input.displayName ?? input.id
  };
}

export class WatershedService {
  #ownership;
  #observations;
  #incidents;
  #work;
  #clock;

  constructor({ archive = null, clock = () => new Date() } = {}) {
    this.#ownership = new OwnershipRegistry();
    this.#observations = new ObservationBook();
    this.#incidents = new IncidentBook(this.#observations);
    this.#work = new WorkBook({ incidents: this.#incidents, ownership: this.#ownership });
    this.#clock = clock;
    this.archive = archive;
  }

  static async fromArchive(file, options = {}) {
    const groups = await loadArchive(file);
    const archive = archiveAccessor(groups);
    const service = new WatershedService({ archive, ...options });
    service.seedArchive(archive);
    return service;
  }

  get ownership() {
    return this.#ownership;
  }

  get observations() {
    return this.#observations;
  }

  get incidents() {
    return this.#incidents;
  }

  get work() {
    return this.#work;
  }

  seedArchive(archive) {
    const versions = archive.versioned('网格归属');
    for (const facts of versions) this.#ownership.add(facts);
    for (const [id, facts] of archive.entries('巡查观测')) {
      this.#observations.add({ ...facts, id }, { source: '巡查观测' });
    }
    // 历史复查工作事实按原样作为归档证据载入，不假设它们仍处于当前责任。
    const archived = archive.entries('复查工作事实').map(([id, facts]) => ({
      id, ...facts, archived: true
    }));
    this.archivedWorkFacts = archived;
  }

  /** 历史复查事实只在经办核对时只读呈现，不参与当前承诺冲突判断。 */
  archivedWork({ incidentId = null } = {}) {
    if (!incidentId) return this.archivedWorkFacts.map(item => structuredClone(item));
    const scopes = new Map(
      this.#incidents.listIds().map(id => [id, this.#incidents.scope(id)])
    );
    return this.archivedWorkFacts
      .filter(item => (item.observations ?? []).some(observationId =>
        [...scopes.values()].some(scope => scope.observationIds.includes(observationId))))
      .map(item => structuredClone(item));
  }

  #now() {
    const value = this.#clock();
    return value instanceof Date ? value : new Date(value);
  }

  #date() {
    return this.#now().toISOString().slice(0, 10);
  }

  // ---------- 观察与事项 ----------

  submitObservation(principal, input) {
    const actor = principalOf(principal);
    if (actor.role !== 'observer' && actor.role !== 'coordinator') {
      throw forbidden('只有巡查员或流域经办人可以提交观察记录');
    }
    if (actor.role === 'observer') {
      if (input.observer !== undefined && input.observer !== actor.id) {
        throw forbidden('巡查员只能以本人身份提交观察记录');
      }
    }
    const observation = this.#observations.add(
      {
        ...input,
        observer: input.observer ?? actor.id,
        receivedAt: input.receivedAt ?? timestamp(this.#now())
      },
      { source: input.source ?? '巡查观测' }
    );
    return this.#observationView(actor, observation);
  }

  createIncident(principal, input) {
    const actor = principalOf(principal);
    this.#requireCoordinator(actor);
    if (input.observationIds) {
      for (const id of input.observationIds) {
        if (!this.#observations.has(id)) throw unprocessable(`观察记录 ${id} 不存在`);
      }
    }
    const incident = this.#incidents.create({
      ...input,
      by: actor.id,
      at: this.#now()
    });
    return this.#incidentView(actor, incident.incidentId);
  }

  mergeObservations(principal, incidentId, input) {
    const actor = principalOf(principal);
    this.#requireCoordinator(actor);
    const before = this.#incidents.scope(incidentId);
    this.#incidents.merge(incidentId, { ...input, by: actor.id, at: this.#now() });
    // 追加证据后，依据新范围重新评估相关计划。
    const after = this.#incidents.scope(incidentId);
    const affected = this.#work.applyScopeChange(incidentId, before, after, {
      by: actor.id, at: this.#now(), action: 'merge-scope-change'
    });
    return { incident: this.#incidentView(actor, incidentId), affectedOrders: affected };
  }

  decideRecheck(principal, incidentId, input) {
    const actor = principalOf(principal);
    this.#requireCoordinator(actor);
    const view = this.#incidents.decideRecheck(incidentId, {
      ...input, by: actor.id, at: this.#now()
    });
    return this.#incidentView(actor, incidentId, view);
  }

  withdrawRecheck(principal, incidentId, input) {
    const actor = principalOf(principal);
    this.#requireCoordinator(actor);
    this.#incidents.withdrawRecheck(incidentId, { ...input, by: actor.id, at: this.#now() });
    const scope = this.#incidents.scope(incidentId);
    const affected = this.#work.applyScopeChange(incidentId, scope, scope, {
      by: actor.id, at: this.#now(), action: 'withdraw-recheck'
    });
    return { incident: this.#incidentView(actor, incidentId), affectedOrders: affected };
  }

  /** 来源记录更正或拆分后，重新核对范围与时限。 */
  applyCorrection(principal, incidentId, { before = null } = {}) {
    const actor = principalOf(principal);
    this.#requireCoordinator(actor);
    const prior = before ?? this.#incidents.scope(incidentId);
    const recomputed = this.#incidents.recomputeRecheck(incidentId);
    const after = this.#incidents.scope(incidentId);
    const affected = this.#work.applyScopeChange(incidentId, prior, after, {
      by: actor.id, at: this.#now(), action: 'source-correction'
    });
    return {
      incident: this.#incidentView(actor, incidentId),
      diff: this.#incidents.diffScope(prior, after),
      removedRecheck: recomputed.removed,
      affectedOrders: affected
    };
  }

  /**
   * 同来源更正：先记录更正前范围，再应用更正，确保受影响的未开始计划被标出重新确认。
   * 已开始的现场和已接纳的成果不会被撤销。
   */
  correctObservation(principal, input) {
    const actor = principalOf(principal);
    const target = this.#observations.get(input.corrects);
    if (!target) throw unprocessable(`更正目标 ${input.corrects} 不存在`);
    const incidents = this.#incidents.incidentsForObservation(input.corrects);
    const before = new Map(incidents.map(id => [id, this.#incidents.scope(id)]));
    const observation = this.submitObservation(principal, input);
    const results = [];
    for (const incidentId of incidents) {
      const prior = before.get(incidentId);
      const recomputed = this.#incidents.recomputeRecheck(incidentId);
      const after = this.#incidents.scope(incidentId);
      const affected = this.#work.applyScopeChange(incidentId, prior, after, {
        by: actor.id, at: this.#now(), action: 'source-correction'
      });
      results.push({
        incidentId,
        diff: this.#incidents.diffScope(prior, after),
        removedRecheck: recomputed.removed,
        affectedOrders: affected
      });
    }
    return { observation, incidents: results };
  }

  // ---------- 复查计划 ----------

  createOrder(principal, input) {
    const actor = principalOf(principal);
    const unit = this.#unitFor(actor, input.unit);
    const order = this.#work.createOrder({
      ...input,
      unit,
      createdBy: actor.id,
      at: this.#now()
    });
    this.#refreshHandovers();
    return order;
  }

  reconfirmCoverage(principal, orderId, input) {
    const actor = principalOf(principal);
    const order = this.#work.order(orderId);
    this.#requireUnit(actor, order.unit);
    return this.#work.reconfirmCoverage(orderId, { ...input, by: actor.id, at: this.#now() });
  }

  dropCoverage(principal, orderId, input) {
    const actor = principalOf(principal);
    const order = this.#work.order(orderId);
    this.#requireUnit(actor, order.unit);
    return this.#work.dropCoverage(orderId, { ...input, by: actor.id, at: this.#now() });
  }

  startOrder(principal, orderId, input) {
    const actor = principalOf(principal);
    const order = this.#work.order(orderId);
    this.#requireUnit(actor, order.unit);
    const onDate = input.onDate ?? this.#date();
    return this.#work.startOrder(orderId, { ...input, onDate, by: actor.id, at: this.#now() });
  }

  submitVisit(principal, orderId, input) {
    const actor = principalOf(principal);
    const order = this.#work.order(orderId);
    this.#requireUnit(actor, order.unit);
    return this.#work.submitVisit(orderId, {
      ...input,
      by: actor.id,
      at: this.#now(),
      visitedOn: input.visitedOn ?? this.#date()
    });
  }

  decideEvidence(principal, visitId, input) {
    const actor = principalOf(principal);
    if (actor.role !== 'unit') throw forbidden('只有管护单位可以决定是否接纳现场证据');
    return this.#work.decideEvidence(visitId, {
      ...input,
      unit: actor.unit,
      by: actor.id,
      at: this.#now(),
      onDate: input.onDate ?? this.#date()
    });
  }

  closeOrder(principal, orderId, input = {}) {
    const actor = principalOf(principal);
    this.#requireCoordinator(actor);
    return this.#work.closeOrder(orderId, { ...input, by: actor.id, at: this.#now() });
  }

  // ---------- 边界调整与交接 ----------

  addOwnershipVersion(principal, version) {
    const actor = principalOf(principal);
    this.#requireCoordinator(actor);
    const added = this.#ownership.add(version);
    const handovers = this.#work.planHandovers(added.from, { by: actor.id });
    return { version: added, handovers };
  }

  /** 显式补全某生效日的移交建议，供经办在边界公布后立即核对。 */
  prepareHandovers(principal, effectiveOn) {
    const actor = principalOf(principal);
    this.#requireCoordinator(actor);
    assertDate(effectiveOn, '换界日期');
    return this.#work.planHandovers(effectiveOn, { by: actor.id });
  }

  /** 复查计划变动后，把所有未来生效日/失效日的移交建议补齐；按计划+网格+日期幂等。 */
  #refreshHandovers() {
    const today = this.#date();
    const dates = new Set();
    for (const version of this.#ownership.versions) {
      if (version.from >= today) dates.add(version.from);
      // 版本终点也视为边界变化日：覆盖在此结束的网格也要留下缺口记录。
      if (version.until >= today) dates.add(version.until);
    }
    for (const date of [...dates].sort()) this.#work.planHandovers(date, { by: 'system' });
  }

  /** 经办人查看交接缺口：未确认的网格仍由旧单位负责。 */
  handoverGaps({ effectiveOn = null, incidentId = null } = {}) {
    const records = this.handovers({ effectiveOn, incidentId });
    // 已接纳或已被证据完成取代的建议不再构成缺口。
    const open = records.filter(item =>
      item.status !== 'accepted' && item.status !== 'superseded');
    const byUnit = {};
    for (const item of open) {
      byUnit[item.fromUnit] ??= { unit: item.fromUnit, grids: [], handoverIds: [] };
      if (!byUnit[item.fromUnit].grids.includes(item.grid)) {
        byUnit[item.fromUnit].grids.push(item.grid);
      }
      byUnit[item.fromUnit].handoverIds.push(item.id);
    }
    return {
      effectiveOn,
      open: open.map(item => ({ ...item })),
      stillResponsible: Object.values(byUnit),
      gapsByIncident: groupGaps(open)
    };
  }

  handovers({ unit = null, incidentId = null, status = null, effectiveOn = null } = {}) {
    return this.#work.allHandovers()
      .filter(item => unit === null || item.fromUnit === unit || item.toUnit === unit)
      .filter(item => incidentId === null || item.incidentId === incidentId)
      .filter(item => status === null || item.status === status)
      .filter(item => effectiveOn === null || item.effectiveOn === effectiveOn);
  }

  /**
   * 接收单位确认承接的范围。只能确认自己实际能承接的网格；未确认部分仍留在旧主责待办。
   * 确认后由接收单位在新边界下建立自己的复查承诺（含时间与覆盖范围）。
   */
  confirmHandover(principal, handoverId, input) {
    const actor = principalOf(principal);
    const record = this.#work.findHandover(handoverId);
    if (!record) throw notFound(`找不到移交记录 ${handoverId}`);
    if (actor.role !== 'unit') throw forbidden('只有管护单位可以确认移交');
    if (actor.unit !== record.toUnit) throw forbidden('只有接收单位可以确认该移交');
    if (record.status !== 'proposed') throw conflict(`移交记录 ${handoverId} 已处理`);
    const accepted = input.accepted !== false;
    if (!accepted) {
      if (!input.reason) throw badRequest('拒绝承接必须说明理由');
      return {
        handover: this.#work.updateHandover(handoverId, {
          status: 'declined',
          declinedReason: input.reason,
          acceptedOn: timestamp(this.#now()),
          acceptedBy: actor.id
        })
      };
    }
    if (!isDate(input.plannedOn)) throw badRequest('确认承接必须承诺现场日期 plannedOn');
    if (input.coordinator === undefined || input.coordinator === null || input.coordinator === '') {
      throw badRequest('确认承接必须指定本单位协调员');
    }

    const scope = this.#incidents.scope(record.incidentId);
    const part = scope.parts[record.grid];
    if (!part?.confirmed || !part?.needRecheck) {
      throw unprocessable(`网格 ${record.grid} 已不在复查范围内，不能承接`);
    }
    const order = this.#work.createOrder({
      incidentId: record.incidentId,
      unit: record.toUnit,
      grids: [record.grid],
      plannedOn: input.plannedOn,
      coordinator: input.coordinator,
      handoffFrom: record.fromUnit,
      createdBy: actor.id,
      at: this.#now(),
      note: input.note ?? `承接 ${record.id}`,
      acknowledgeOverlap: true,
      sourceFacts: {
        handoverId: record.id,
        discoveryDate: record.discoveryDate,
        deadline: record.deadline,
        originalOrderId: record.orderId
      }
    });
    this.#work.retireTransferredCoverage(record.orderId, {
      grids: [record.grid],
      by: actor.id,
      at: this.#now(),
      reason: `已由 ${record.toUnit} 确认承接 ${record.id}`,
      effectiveOn: record.effectiveOn
    });
    const handover = this.#work.updateHandover(handoverId, {
      status: 'accepted',
      acceptedOn: timestamp(this.#now()),
      acceptedBy: actor.id,
      acceptedOrderId: order.id
    });
    return { handover, order };
  }

  // ---------- 查询 ----------

  orderStatus(principal, orderId) {
    const actor = principalOf(principal);
    const order = this.#work.tryOrder(orderId);
    if (!order) throw notFound(`找不到复查计划 ${orderId}`);
    if (actor.role === 'unit' && actor.unit !== order.unit) {
      const scope = this.#incidents.scope(order.incidentId, this.#date());
      if (scope.restricted && !this.#canSeeRestricted(actor, null, this.#date(), null, scope)) {
        throw forbidden('受限观察点只对有职责单位开放');
      }
    }
    return order;
  }

  /** 普通查询：只返回可公开网格与办理进度，不暴露受限观察点与微观证据。 */
  publicGrid(grid, asOf = this.#date()) {
    assertGrid(grid);
    assertDate(asOf, '查询日期');
    const duty = this.#ownership.at(grid, asOf);
    if (!duty.covered) return { grid, covered: false, asOf };
    const cases = [];
    for (const incidentId of this.#incidents.listIds()) {
      const scope = this.#incidents.scope(incidentId, asOf);
      const part = scope.parts[grid];
      if (!part) continue;
      const obligations = this.#work.obligationState(incidentId, asOf);
      const state = obligations[grid];
      const restricted = scope.restricted;
      cases.push({
        incidentId,
        restricted,
        confirmed: part.confirmed,
        needRecheck: part.needRecheck,
        deadline: state?.deadline ?? null,
        overdue: state?.overdue ?? false,
        progress: state?.status ?? 'monitor',
        fulfilled: state?.fulfilled ?? false
      });
    }
    return {
      grid,
      covered: true,
      asOf,
      primary: duty.primary,
      support: [...duty.support],
      versionId: duty.versionId,
      publicCases: cases.map(item => item.restricted
        ? {
            incidentId: item.incidentId,
            restricted: true,
            progress: publicProgress(item),
            confirmed: item.confirmed,
            needRecheck: item.needRecheck,
            overdue: item.overdue
          }
        : item)
    };
  }

  /** 职责内查询：受限观察点仅对当前对该网格有主责/协同职责的单位开放。 */
  gridCaseView(principal, grid, asOf = this.#date()) {
    const actor = principalOf(principal);
    if (actor.role === 'observer') {
      throw forbidden('观察员只能使用普通查询；受限观察点只对有职责单位开放');
    }
    assertGrid(grid);
    assertDate(asOf, '查询日期');
    const duty = this.#ownership.at(grid, asOf);
    if (!duty.covered) throw notFound(`网格 ${grid} 在 ${asOf} 没有归属资料`);
    const cases = [];
    for (const incidentId of this.#incidents.listIds()) {
      const scope = this.#incidents.scope(incidentId, asOf);
      if (!scope.parts[grid]) continue;
      const privileged = this.#canSeeRestricted(actor, grid, asOf);
      if (scope.restricted && !privileged) {
        // 受限观察点对无职责单位完全隐藏，只保留可公开的网格级进度。
        continue;
      }
      const obligation = this.#work.obligationState(incidentId, asOf)[grid];
      const part = scope.parts[grid];
      const redacted = scope.restricted && !this.#canSeeIncident(actor, scope, asOf);
      cases.push({
        incidentId,
        restricted: scope.restricted,
        objectRef: redacted ? null : scope.objectRef,
        confirmed: obligation?.confirmed ?? part.confirmed,
        needRecheck: obligation?.needRecheck ?? part.needRecheck,
        deadline: obligation?.deadline ?? part.recheck?.deadline ?? null,
        overdue: obligation?.overdue ?? false,
        status: obligation?.status ?? null,
        primary: obligation?.primary ?? null,
        support: obligation?.support ?? [],
        orders: obligation?.orders ?? [],
        visits: obligation?.visits ?? [],
        acceptance: obligation?.acceptance ?? null,
        evidence: redacted ? [] : this.#work.gridHistory(grid, { until: asOf }).visits,
        microEvidenceRestricted: redacted
      });
    }
    return { grid, asOf, duty, cases, privileged: this.#canSeeRestricted(actor, grid, asOf) };
  }

  #canSeeIncident(actor, scope, asOf) {
    return this.#canSeeRestricted(actor, null, asOf, null, scope);
  }

  /** 经办汇总：历史履责、当前责任与仍缺依据区域。 */
  caseFile(principal, incidentId, asOf = this.#date()) {
    const actor = principalOf(principal);
    this.#requireCoordinator(actor);
    assertDate(asOf, '查询日期');
    const snapshot = this.#work.caseSnapshot(incidentId, asOf);
    const handovers = this.handovers({ incidentId });
    return {
      ...snapshot,
      handovers,
      provenance: this.#incidents.provenance(incidentId).map(item => ({
        id: item.id,
        recordedOn: item.recordedOn,
        observer: item.observer,
        objectRef: item.objectRef,
        effective: item.effective,
        supersededBy: item.supersededBy,
        correctedByChain: item.correctedByChain,
        restricted: item.restricted
      })),
      orderSummaries: this.#work.ordersFor(incidentId).map(order => ({
        id: order.id,
        unit: order.unit,
        status: order.status,
        plannedOn: order.plannedOn,
        startedOn: order.startedOn,
        coordinator: order.coordinator,
        coverage: order.coverage,
        sharedVisitGroup: order.sharedVisitGroup,
        independentReviewOf: order.independentReviewOf
      }))
    };
  }

  unitQueue(principal, asOf = this.#date()) {
    const actor = principalOf(principal);
    if (actor.role !== 'unit') throw forbidden('只有管护单位可以查看本单位队列');
    assertDate(asOf, '查询日期');
    const items = [];
    const openHandovers = this.#work.allHandovers()
      .filter(item => item.status === 'proposed' || item.status === 'declined' || item.status === 'uncovered');
    for (const order of this.#work.activeOrdersForUnit(actor.unit)) {
      const scope = this.#incidents.scope(order.incidentId, asOf);
      for (const entry of order.coverage) {
        if (entry.state !== 'committed' && entry.state !== 'needs-reconfirm') continue;
        // 换界后本单位已无该网格职责的覆盖不再进入待办；但若移交尚未确认，
        // 旧主责仍须看见自己未移交的待办。
        const duty = this.#ownership.at(entry.grid, asOf);
        const stillDuty = duty.covered &&
          (duty.primary === actor.unit || duty.support.includes(actor.unit));
        const pendingHandover = openHandovers.some(item =>
          item.orderId === order.id && item.grid === entry.grid && item.fromUnit === actor.unit);
        if (!stillDuty && !pendingHandover) continue;
        const obligation = this.#work.obligationState(order.incidentId, asOf)[entry.grid] ?? null;
        // 已完成并接纳的网格不再是待办；仅保留真正需要动作的项。
        if (obligation?.fulfilled) continue;
        items.push({
          orderId: order.id,
          incidentId: order.incidentId,
          grid: entry.grid,
          coverageState: entry.state,
          plannedOn: order.plannedOn,
          orderStatus: order.status,
          deadline: obligation?.deadline ?? entry.deadline,
          overdue: obligation?.overdue ?? false,
          status: obligation?.status ?? null,
          restricted: scope.restricted,
          handoffIncoming: Boolean(order.handoffFrom),
          pendingHandover: pendingHandover && !stillDuty
        });
      }
    }
    return items;
  }

  transferReport(principal, effectiveOn) {
    const actor = principalOf(principal);
    this.#requireCoordinator(actor);
    assertDate(effectiveOn, '换界日期');
    const transfers = this.#ownership.transfersAt(effectiveOn);
    const handovers = this.handovers({ effectiveOn });
    return {
      effectiveOn,
      transfers,
      handovers,
      gaps: this.handoverGaps({ effectiveOn })
    };
  }

  // ---------- 内部 ----------

  #provenanceView(actor, observationId) {
    const record = this.#observations.get(observationId);
    if (!record) throw notFound(`找不到观察记录 ${observationId}`);
    const asOf = this.#date();
    if (record.restricted && !this.#canSeeRestricted(actor, null, asOf, record)) {
      return { id: record.id, restricted: true, note: '受限观察点' };
    }
    return { ...record, correctedByChain: this.#observations.supersedingChain(record.id) };
  }

  #observationView(actor, observation) {
    const view = this.#provenanceView(actor, observation.id);
    if (view.restricted === true && view.note) return { id: observation.id, restricted: true };
    return view;
  }

  #incidentView(actor, incidentId, preset = null) {
    const scope = preset ?? this.#incidents.scope(incidentId);
    if (!scope.restricted) return this.#incidents.view(incidentId);
    if (this.#canSeeRestricted(actor, null, this.#date(), null, scope)) {
      return this.#incidents.view(incidentId);
    }
    return {
      incidentId,
      restricted: true,
      objectRef: null,
      confirmedGrid: scope.confirmedGrid,
      uncertainGrid: scope.uncertainGrid,
      recheckGrid: scope.recheckGrid,
      evidenceGapGrid: scope.evidenceGapGrid,
      revision: scope.revision,
      note: '受限观察点，仅对有职责单位开放'
    };
  }

  #canSeeRestricted(actor, grid, asOf, observation = null, scope = null) {
    if (actor.role === 'coordinator') return true;
    if (actor.role !== 'unit') return false;
    if (grid) {
      const duty = this.#ownership.at(grid, asOf);
      if (duty.covered && (duty.primary === actor.unit || duty.support.includes(actor.unit))) {
        return true;
      }
    }
    const scopeOrRecord = scope ?? (observation ? { confirmedGrid: observation.confirmedGrid, uncertainGrid: observation.uncertainGrid } : null);
    if (!scopeOrRecord) return false;
    for (const checkGrid of [...scopeOrRecord.confirmedGrid, ...scopeOrRecord.uncertainGrid]) {
      const duty = this.#ownership.at(checkGrid, asOf);
      if (duty.covered && (duty.primary === actor.unit || duty.support.includes(actor.unit))) {
        return true;
      }
    }
    return false;
  }

  #requireCoordinator(actor) {
    if (actor.role !== 'coordinator') throw forbidden('需要流域经办人权限');
  }

  #requireUnit(actor, unit) {
    if (actor.role === 'coordinator') return;
    if (actor.role !== 'unit' || actor.unit !== unit) {
      throw forbidden('只能操作本管护单位的记录');
    }
  }

  #unitFor(actor, requested) {
    if (actor.role === 'unit') {
      if (requested && requested !== actor.unit) {
        throw forbidden('不能代替其他单位提交复查计划');
      }
      return actor.unit;
    }
    if (actor.role === 'coordinator') {
      if (!requested) throw badRequest('经办人代建计划时必须指明承接单位');
      return requested;
    }
    throw forbidden('观察员不能建立复查计划');
  }
}

function publicProgress(item) {
  if (item.fulfilled) return 'fulfilled';
  if (item.overdue) return 'overdue';
  if (item.progress === 'needs-reconfirm') return 'awaiting-reconfirm';
  return item.progress;
}

function groupGaps(open) {
  const map = {};
  for (const item of open) {
    map[item.incidentId] ??= { incidentId: item.incidentId, grids: [], receivingUnits: [] };
    map[item.incidentId].grids.push(item.grid);
    if (!map[item.incidentId].receivingUnits.includes(item.toUnit)) {
      map[item.incidentId].receivingUnits.push(item.toUnit);
    }
  }
  return Object.values(map);
}

export { isPastDeadline, today };
