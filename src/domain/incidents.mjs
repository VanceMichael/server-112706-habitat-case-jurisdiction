import { assertDate, isDate, isBefore, recheckDeadline, timestamp } from './dates.mjs';
import { badRequest, conflict, forbidden, notFound, unprocessable } from './errors.mjs';
import { assertGrid, assertGridList, isGrid } from './ownership.mjs';

function text(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${field}必须是非空字符串`);
  }
  return value;
}

function optionalId(value, field) {
  if (value === undefined || value === null) return null;
  return text(value, field);
}

function normalizeGridField(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError(`${field}必须是数组`);
  const out = [];
  for (const grid of value) {
    assertGrid(grid, field);
    if (!out.includes(grid)) out.push(grid);
  }
  return out;
}

export function normalizeObservation(input, source = '巡查观测') {
  if (!input || typeof input !== 'object') throw new TypeError('观察记录必须是对象');
  const id = text(input.id, '观察编号');
  const recordedOn = assertDate(input.recordedOn, '观察日期');
  const observer = text(input.observer, '观察员');
  const objectRef = text(input.objectRef, '观察对象线索');
  const confirmedGrid = normalizeGridField(input.confirmedGrid, 'confirmedGrid');
  const uncertainGrid = normalizeGridField(input.uncertainGrid, 'uncertainGrid');
  const overlap = confirmedGrid.filter(grid => uncertainGrid.includes(grid));
  if (overlap.length > 0) {
    throw new TypeError(`同一记录中的网格不能既确认又存疑：${overlap.join(', ')}`);
  }
  if (confirmedGrid.length === 0 && uncertainGrid.length === 0) {
    throw new TypeError('观察记录至少要主张一个网格');
  }
  const restricted = input.restricted === true;
  const corrects = optionalId(input.corrects, 'corrects');
  if (corrects === id) throw new TypeError('观察记录不能更正自身');
  return {
    id,
    recordedOn,
    observer,
    objectRef,
    confirmedGrid,
    uncertainGrid,
    restricted,
    corrects,
    source: text(input.source ?? source, '来源'),
    receivedAt: input.receivedAt ? timestamp(input.receivedAt) : null
  };
}

export class ObservationBook {
  #records = new Map();
  #supersededBy = new Map();

  add(input, { source = '巡查观测' } = {}) {
    const observation = normalizeObservation(input, source);
    if (this.#records.has(observation.id)) {
      throw conflict(`观察编号 ${observation.id} 已存在，原始记录不可覆盖`);
    }
    if (observation.corrects) {
      const target = this.#records.get(observation.corrects);
      if (!target) throw unprocessable(`更正目标 ${observation.corrects} 不存在`);
      if (target.observer !== observation.observer) {
        throw unprocessable('更正只能由同一观察员针对自己的记录提出');
      }
      if (target.objectRef !== observation.objectRef) {
        throw unprocessable('更正记录的观察对象线索必须与原件一致');
      }
      if (this.#supersededBy.has(target.id)) {
        throw conflict(`记录 ${target.id} 已被 ${this.#supersededBy.get(target.id)} 更正，不能重复替代`);
      }
      if (!isDate(observation.recordedOn) || isBefore(observation.recordedOn, target.recordedOn)) {
        throw unprocessable('更正记录的观察日期不能早于被更正记录');
      }
      this.#supersededBy.set(target.id, observation.id);
    }
    this.#records.set(observation.id, observation);
    return this.clone(observation.id);
  }

  has(id) {
    return this.#records.has(id);
  }

  get(id) {
    return this.clone(id);
  }

  clone(id) {
    const record = this.#records.get(id);
    if (!record) return null;
    return {
      ...record,
      confirmedGrid: [...record.confirmedGrid],
      uncertainGrid: [...record.uncertainGrid],
      supersededBy: this.#supersededBy.get(id) ?? null,
      effective: !this.#supersededBy.has(id)
    };
  }

  /** 同来源（观察员 + 线索）的有效记录，用于核对原始身份。 */
  byClue(observer, objectRef) {
    return Array.from(this.#records.keys())
      .map(id => this.clone(id))
      .filter(item => item.observer === observer && item.objectRef === objectRef)
      .sort((a, b) => a.recordedOn.localeCompare(b.recordedOn) || a.id.localeCompare(b.id));
  }

  supersedingChain(id) {
    const chain = [];
    let current = id;
    while (this.#supersededBy.has(current)) {
      current = this.#supersededBy.get(current);
      chain.push(current);
    }
    return chain;
  }
}

export class IncidentBook {
  #observations;
  #incidents = new Map();
  #assignment = new Map(); // observationId -> incidentId
  #sequence = 0;

  constructor(observations) {
    if (!(observations instanceof ObservationBook)) {
      throw new TypeError('IncidentBook 需要 ObservationBook');
    }
    this.#observations = observations;
  }

  get observations() {
    return this.#observations;
  }

  create({ objectRef, observationIds, by, at = new Date(), note = '', confirmSameObject = false }) {
    text(by, '经办人');
    const observations = this.#resolveMergeable(observationIds, by, confirmSameObject, []);
    const incidentId = `INC-${String(++this.#sequence).padStart(4, '0')}`;
    const clues = [...new Set(observations.map(item => item.objectRef))];
    if (clues.length > 1 && !confirmSameObject) {
      throw unprocessable('来源线索不一致；确认属于同一观察事项需显式 confirmSameObject', {
        objectRefs: clues
      });
    }
    const incident = {
      id: incidentId,
      objectRef: objectRef ? text(objectRef, '观察对象') : clues[0],
      sourceObjectRefs: clues,
      observationIds: [],
      createdBy: by,
      createdAt: timestamp(at),
      note,
      needRecheck: new Map(), // grid -> { decidedBy, decidedAt, deadline, discoveryDate }
      scopeRevision: 0,
      lastScopeChange: null,
      closedAt: null,
      mergedAt: [],
      correctionsOf: [] // 合并时保留来源更正的对应关系
    };
    this.#incidents.set(incidentId, incident);
    this.#attach(incident, observations, by, at, 'create', note);
    return this.view(incidentId);
  }

  has(id) {
    return this.#incidents.has(id);
  }

  incident(id) {
    const incident = this.#incidents.get(id);
    if (!incident) throw notFound(`找不到观察事项 ${id}`);
    return incident;
  }

  merge(incidentId, { observationIds, by, at = new Date(), note = '', confirmSameObject = false }) {
    const incident = this.incident(incidentId);
    text(by, '经办人');
    const existingRefs = new Set(incident.sourceObjectRefs);
    const observations = this.#resolveMergeable(
      observationIds, by, confirmSameObject, incident.observationIds, existingRefs
    );
    if (observations.length === 0) return this.view(incidentId);
    const newClues = [...new Set(observations.map(item => item.objectRef))];
    if (!confirmSameObject && newClues.some(clue => !existingRefs.has(clue))) {
      throw unprocessable('新来源的观察对象线索不同；合并需经办员显式确认同一对象', {
        existing: [...existingRefs],
        incoming: newClues
      });
    }
    this.#attach(incident, observations, by, at, 'merge', note);
    incident.mergedAt.push({ at: timestamp(at), by, observationIds: observations.map(item => item.id) });
    return this.view(incidentId);
  }

  #resolveMergeable(ids, by, confirmSameObject, currentIds = [], existingRefs = null) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw unprocessable('至少需要一条观察记录');
    }
    const unique = [...new Set(ids)];
    const observations = [];
    for (const id of unique) {
      if (currentIds.includes(id)) continue;
      const observation = this.#observations.get(id);
      if (!observation) throw unprocessable(`观察记录 ${id} 不存在`);
      if (!observation.effective) {
        throw unprocessable(`观察记录 ${id} 已被更正替代，不能作为有效范围合并`);
      }
      const assigned = this.#assignment.get(id);
      if (assigned) throw conflict(`观察记录 ${id} 已归入事项 ${assigned}`);
      observations.push(observation);
    }
    const all = [...currentIds.map(id => this.#observations.get(id)), ...observations];
    const clues = new Set(all.map(item => item.objectRef));
    if (clues.size > 1 && !confirmSameObject) {
      throw unprocessable('合并涉及不同观察对象线索，需经办员显式确认同一对象', {
        objectRefs: [...clues]
      });
    }
    if (existingRefs && !confirmSameObject) {
      for (const observation of observations) {
        if (!existingRefs.has(observation.objectRef)) {
          throw unprocessable('新旧来源观察对象线索不同，需经办员显式确认同一对象');
        }
      }
    }
    return observations;
  }

  #attach(incident, observations, by, at, action, note) {
    const before = incident.observationIds.length === 0 ? null : this.scope(incident.id);
    for (const observation of observations) {
      incident.observationIds.push(observation.id);
      this.#assignment.set(observation.id, incident.id);
      // 已判定复查的网格不因合并另一来源而取消；是否复查仍由经办人决定。
    }
    incident.scopeRevision += 1;
    const after = this.scope(incident.id);
    incident.lastScopeChange = {
      at: timestamp(at),
      by,
      action,
      note,
      addedObservationIds: observations.map(item => item.id),
      before: before ? summarizeScope(before) : null,
      after: summarizeScope(after)
    };
  }

  decideRecheck(incidentId, { grids, by, at = new Date(), note = '' }) {
    const incident = this.incident(incidentId);
    text(by, '经办人');
    if (incident.closedAt) throw conflict('事项已结束，不能再安排复查');
    const list = assertGridList(grids, '复查网格');
    const scope = this.scope(incidentId);
    const notConfirmed = list.filter(grid => !scope.parts[grid]?.confirmedBy.length);
    if (notConfirmed.length > 0) {
      throw unprocessable(`以下网格没有明确证据范围，不能直接判定复查：${notConfirmed.join(', ')}`, {
        grids: notConfirmed
      });
    }
    const changed = [];
    for (const grid of list) {
      const discoveryDate = scope.parts[grid].firstSeenOn;
      const existing = incident.needRecheck.get(grid);
      const deadline = recheckDeadline(discoveryDate);
      // 时限以最初发现且仍适用于该范围的有效证据计；补充判定不推迟时限。
      const finalDeadline = existing && existing.deadline < deadline ? existing.deadline : deadline;
      incident.needRecheck.set(grid, {
        decidedBy: by,
        decidedAt: timestamp(at),
        discoveryDate: existing && existing.discoveryDate < discoveryDate
          ? existing.discoveryDate : discoveryDate,
        deadline: finalDeadline,
        note
      });
      changed.push(grid);
    }
    incident.scopeRevision += 1;
    incident.lastScopeChange = {
      at: timestamp(at), by, action: 'decide-recheck', note,
      grids: changed, before: null, after: null
    };
    return this.view(incidentId);
  }

  withdrawRecheck(incidentId, { grids, by, at = new Date(), reason = '' }) {
    const incident = this.incident(incidentId);
    text(by, '经办人');
    if (!reason) throw badRequest('撤回复查必须说明依据');
    for (const grid of assertGridList(grids, '撤回网格')) {
      incident.needRecheck.delete(grid);
    }
    incident.scopeRevision += 1;
    incident.lastScopeChange = {
      at: timestamp(at), by, action: 'withdraw-recheck', note: reason, grids
    };
    return this.view(incidentId);
  }

  /** 复核范围现状。有效性随更正实时变化，因此调用方可在更正后比较前后差异。 */
  scope(incidentId, asOf = null) {
    const incident = this.incident(incidentId);
    if (asOf !== null) assertDate(asOf, '查询日期');
    const parts = {};
    const effective = [];
    const superseded = [];
    for (const id of incident.observationIds) {
      const record = this.#observations.clone(id);
      if (!record) continue;
      if (asOf !== null && record.recordedOn > asOf) continue;
      if (!record.effective) {
        superseded.push(id);
        continue;
      }
      effective.push(record);
      for (const grid of record.confirmedGrid) {
        parts[grid] ??= { grid, confirmedBy: [], uncertainBy: [], firstSeenOn: record.recordedOn };
        parts[grid].confirmedBy.push(id);
        if (record.recordedOn < parts[grid].firstSeenOn) parts[grid].firstSeenOn = record.recordedOn;
      }
      for (const grid of record.uncertainGrid) {
        parts[grid] ??= { grid, confirmedBy: [], uncertainBy: [], firstSeenOn: record.recordedOn };
        parts[grid].uncertainBy.push(id);
        if (record.recordedOn < parts[grid].firstSeenOn) parts[grid].firstSeenOn = record.recordedOn;
      }
    }
    const partList = Object.values(parts).sort((a, b) => a.grid.localeCompare(b.grid));
    for (const part of partList) {
      part.confirmed = part.confirmedBy.length > 0;
      part.uncertain = part.uncertainBy.length > 0;
      part.overlap = part.confirmed && part.uncertain;
      part.shared = part.confirmedBy.length + part.uncertainBy.length > 1;
      part.needRecheck = incident.needRecheck.has(part.grid);
      part.recheck = incident.needRecheck.get(part.grid) ?? null;
    }
    return {
      incidentId,
      objectRef: incident.objectRef,
      sourceObjectRefs: [...incident.sourceObjectRefs],
      restricted: effective.some(item => item.restricted),
      observationIds: incident.observationIds,
      effectiveObservationIds: effective.map(item => item.id),
      supersededObservationIds: superseded,
      parts: Object.fromEntries(partList.map(part => [part.grid, part])),
      confirmedGrid: partList.filter(part => part.confirmed).map(part => part.grid),
      uncertainGrid: partList.filter(part => part.uncertain).map(part => part.grid),
      overlapGrid: partList.filter(part => part.overlap).map(part => part.grid),
      evidenceGapGrid: partList.filter(part => part.uncertain).map(part => part.grid),
      recheckGrid: partList.filter(part => part.needRecheck).map(part => part.grid),
      revision: incident.scopeRevision,
      closedAt: incident.closedAt
    };
  }

  /** 供服务层在更正或缩小范围后判断任务是否受影响。 */
  diffScope(before, after) {
    const beforeConfirmed = new Set(before.confirmedGrid);
    const afterConfirmed = new Set(after.confirmedGrid);
    const beforeUncertain = new Set(before.uncertainGrid);
    const afterUncertain = new Set(after.uncertainGrid);
    return {
      removedConfirmed: [...beforeConfirmed].filter(grid => !afterConfirmed.has(grid)),
      addedConfirmed: [...afterConfirmed].filter(grid => !beforeConfirmed.has(grid)),
      removedUncertain: [...beforeUncertain].filter(grid => !afterUncertain.has(grid)),
      addedUncertain: [...afterUncertain].filter(grid => !beforeUncertain.has(grid)),
      removedRecheck: before.recheckGrid.filter(grid => !after.recheckGrid.includes(grid)),
      addedRecheck: after.recheckGrid.filter(grid => !before.recheckGrid.includes(grid))
    };
  }

  /** 来源更正后重算复查依据：仍适用该范围的最早有效证据决定时限。 */
  recomputeRecheck(incidentId) {
    const incident = this.incident(incidentId);
    const scope = this.scope(incidentId);
    const removed = [];
    for (const [grid, entry] of [...incident.needRecheck]) {
      const part = scope.parts[grid];
      if (!part || !part.confirmed) {
        incident.needRecheck.delete(grid);
        removed.push({ grid, previousDeadline: entry.deadline, reason: '该网格已无有效明确证据' });
        continue;
      }
      const deadline = recheckDeadline(part.firstSeenOn);
      if (deadline !== entry.deadline || part.firstSeenOn !== entry.discoveryDate) {
        entry.previousDeadline = entry.deadline;
        entry.deadline = deadline;
        entry.discoveryDate = part.firstSeenOn;
        entry.recomputedAt = new Date().toISOString();
      }
    }
    return { removed, scope };
  }

  /** 某条来源记录承担在哪些事项中。 */
  incidentsForObservation(observationId) {
    const incidentId = this.#assignment.get(observationId);
    return incidentId ? [incidentId] : [];
  }

  close(incidentId, { by, at = new Date(), note = '' }) {
    const incident = this.incident(incidentId);
    text(by, '经办人');
    incident.closedAt = timestamp(at);
    incident.closedBy = by;
    incident.closeNote = note;
    return this.view(incidentId);
  }

  reopen(incidentId, { by, at = new Date(), reason }) {
    const incident = this.incident(incidentId);
    text(by, '经办人');
    if (!incident.closedAt) throw conflict('事项尚未结束');
    if (!reason) throw badRequest('重新打开必须说明原因');
    incident.closedAt = null;
    incident.reopenedAt = timestamp(at);
    incident.reopenReason = reason;
    return this.view(incidentId);
  }

  view(id, asOf = null) {
    const incident = this.incident(id);
    const scope = this.scope(id, asOf);
    return {
      ...scope,
      createdBy: incident.createdBy,
      createdAt: incident.createdAt,
      note: incident.note,
      scopeRevision: incident.scopeRevision,
      lastScopeChange: incident.lastScopeChange,
      mergedAt: incident.mergedAt,
      closedAt: incident.closedAt,
      closedBy: incident.closedBy ?? null,
      closeNote: incident.closeNote ?? null,
      reopenedAt: incident.reopenedAt ?? null,
      reopenReason: incident.reopenReason ?? null
    };
  }

  /** 由来源编号还原事项与原始身份，供经办核对。 */
  provenance(incidentId) {
    const incident = this.incident(incidentId);
    return incident.observationIds.map(id => {
      const record = this.#observations.clone(id);
      return {
        ...record,
        assignment: incidentId,
        correctedByChain: this.#observations.supersedingChain(id)
      };
    });
  }

  listIds() {
    return [...this.#incidents.keys()];
  }
}

function summarizeScope(scope) {
  return {
    confirmedGrid: [...scope.confirmedGrid],
    uncertainGrid: [...scope.uncertainGrid],
    recheckGrid: [...scope.recheckGrid],
    effectiveObservationIds: [...scope.effectiveObservationIds],
    restricted: scope.restricted
  };
}

export { isGrid, forbidden };
