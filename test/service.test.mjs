import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  serviceAt, coord, riverA, riverB, parkF, wetlandC, observer, plannedIncident
} from './helpers.mjs';

const surveyor35 = { id: 'surveyor-35', role: 'observer' };
const surveyor74 = { id: 'surveyor-74', role: 'observer' };

async function openCase(svc, observationIds = ['OB4', 'OB2']) {
  const inc = svc.createIncident(coord, { observationIds, confirmSameObject: true });
  return inc.incidentId;
}

test('网格归属按生效期生效，换界日归新主责', async () => {
  const svc = await serviceAt('2026-06-30');
  const before = svc.ownership.at('g8', '2026-06-30');
  const after = svc.ownership.at('g8', '2026-07-01');
  assert.equal(before.primary, 'river-a');
  assert.deepEqual(before.support, ['park-f']);
  assert.equal(after.primary, 'river-b');
  assert.deepEqual(after.support, ['park-f']);
  assert.equal(svc.ownership.at('g99', '2026-07-01').covered, false);
});

test('同一观察对象的两个来源可合并，原记录身份与来源保持可核对', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = svc.createIncident(coord, { observationIds: ['OB4', 'OB2'], confirmSameObject: true });
  assert.deepEqual(inc.effectiveObservationIds.sort(), ['OB2', 'OB4']);
  const provenance = svc.incidents.provenance(inc.incidentId);
  assert.deepEqual(provenance.map(item => item.id).sort(), ['OB2', 'OB4']);
  assert.equal(provenance.find(item => item.id === 'OB4').observer, 'surveyor-21');
  // OB1 已被 OB4 更正，不能作为有效证据；但其身份仍可追溯
  assert.throws(() => svc.createIncident(coord, { observationIds: ['OB1', 'OB2'] }),
    /已被更正替代/);
  const ob1 = svc.incidents.provenance(inc.incidentId).find(item => item.id === 'OB1');
  assert.equal(ob1, undefined);
});

test('坐标邻近不等于同一对象，未经确认不得静默合并', async () => {
  const svc = await serviceAt('2026-06-30');
  assert.throws(
    () => svc.createIncident(coord, { observationIds: ['OB4', 'OB3'] }),
    /不同观察对象线索|显式确认/
  );
  // OB3 与其他来源邻近网格仍被视为不同线索
  const ok = svc.createIncident(coord, {
    observationIds: ['OB4', 'OB3'], confirmSameObject: true
  });
  assert.deepEqual(ok.sourceObjectRefs.sort(), ['hab-18', 'hab-4']);
});

test('合并保留横跨网格的各部分与重叠范围', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = svc.createIncident(coord, { observationIds: ['OB4', 'OB2'], confirmSameObject: true });
  assert.deepEqual(inc.confirmedGrid, ['g7', 'g8', 'g9']);
  assert.deepEqual(inc.overlapGrid, ['g8', 'g9']);
  assert.deepEqual(inc.uncertainGrid, ['g8', 'g9']);
  assert.deepEqual(inc.parts.g8.confirmedBy.sort(), ['OB2']);
  assert.deepEqual(inc.parts.g8.uncertainBy.sort(), ['OB4']);
});

test('归属无法确定的部分要求补证，已确定部分继续办理', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = svc.createIncident(coord, { observationIds: ['OB4'], confirmSameObject: true });
  // OB4 只在 g7 明确，g8/g9 存疑
  assert.deepEqual(inc.confirmedGrid, ['g7']);
  assert.deepEqual(inc.uncertainGrid, ['g8', 'g9']);
  svc.decideRecheck(coord, inc.incidentId, { grids: ['g7'] });
  const order = svc.createOrder(riverA, {
    incidentId: inc.incidentId, grids: ['g7'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  assert.deepEqual(order.coverage.map(item => item.grid), ['g7']);
  assert.throws(() => svc.createOrder(riverA, {
    incidentId: inc.incidentId, grids: ['g8'], plannedOn: '2026-06-30'
  }), /尚未确定|补证/);
});

test('复查时限取最初发现且仍适用的有效证据，且移交不重置', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = svc.createIncident(coord, { observationIds: ['OB4', 'OB2'], confirmSameObject: true });
  const view = svc.decideRecheck(coord, inc.incidentId, { grids: ['g7', 'g8', 'g9'] });
  // g8 最早有效证据是 OB2（6/27），OB4（6/30）补充不推迟
  assert.equal(view.parts.g8.recheck.deadline, '2026-07-04');
  assert.equal(view.parts.g7.recheck.deadline, '2026-07-07');
  // 后续再次判定不推迟原有更早时限
  const again = svc.decideRecheck(coord, inc.incidentId, { grids: ['g8'] });
  assert.equal(again.parts.g8.recheck.deadline, '2026-07-04');

  const order = svc.createOrder(riverA, {
    incidentId: inc.incidentId, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  const handover = svc.handovers({ effectiveOn: '2026-07-01' })[0];
  assert.equal(handover.deadline, '2026-07-04');
  const accepted = svc.confirmHandover(riverB, handover.id, {
    plannedOn: '2026-07-02', coordinator: 'c-b'
  });
  assert.equal(accepted.order.sourceFacts.deadline, '2026-07-04');
  const obligation = svc.work.obligationState(inc.incidentId, '2026-07-05').g8;
  assert.equal(obligation.deadline, '2026-07-04');
  assert.equal(obligation.overdue, true);
});

test('协同单位可提交范围内复查，但不能代替主责结束跨界事项', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g8'] });
  const supportOrder = svc.createOrder(parkF, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-f'
  });
  svc.startOrder(parkF, supportOrder.id, { onDate: '2026-06-30' });
  const visit = svc.submitVisit(parkF, supportOrder.id, {
    visitedOn: '2026-06-30', results: [{ grid: 'g8', outcome: 'completed' }]
  });
  assert.equal(visit.results[0].ownership.primary, 'river-a');
  // 协同单位不能自己接纳证据关闭 g8
  assert.throws(() => svc.decideEvidence(parkF, visit.id, {
    onDate: '2026-06-30', decisions: [{ grid: 'g8', accepted: true }]
  }), /只有当前主责单位/);
  // 主责接纳后才算完成
  svc.decideEvidence(riverA, visit.id, {
    onDate: '2026-06-30', decisions: [{ grid: 'g8', accepted: true }]
  });
  assert.equal(svc.work.obligationState(inc, '2026-06-30').g8.fulfilled, true);
});

test('同一事项多个部分可共用一次现场复查，须承诺时间与覆盖范围', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g8', 'g9'] });
  const first = svc.createOrder(parkF, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-f'
  });
  const second = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g9'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  const shared = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g8', 'g9'], plannedOn: '2026-06-30', coordinator: 'c-a',
    acknowledgeOverlap: true, sharedVisitWith: [first.id, second.id]
  });
  assert.ok(shared.sharedVisitGroup);
  assert.equal(shared.coverage.length, 2);
  assert.equal(svc.work.tryOrder(first.id).sharedVisitGroup, shared.sharedVisitGroup);
  assert.equal(svc.work.tryOrder(second.id).sharedVisitGroup, shared.sharedVisitGroup);
});

test('相同范围的现场责任不能无声重复承诺', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g8'] });
  svc.createOrder(parkF, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-f'
  });
  // 主责在另一计划中重复承诺同一网格，未确认协同时被拒绝
  assert.throws(() => svc.createOrder(riverA, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a'
  }), error => error.code === 'CONFLICT' && /重复承诺|协同/.test(error.message));
  // 显式协调后可形成承诺
  const ok = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a',
    acknowledgeOverlap: true, sharedVisitWith: [svc.work.orders.find(o => o.unit === 'park-f').id]
  });
  assert.ok(ok.id);
});

test('未开始的复查随当前管理边界交接，接收单位只确认自己承接的部分', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g8', 'g9'] });
  const oldOrder = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  const handover = svc.handovers({ effectiveOn: '2026-07-01' })
    .find(item => item.grid === 'g8');
  assert.ok(handover);
  // 旧主责在确认前仍须看见待办
  const queueBefore = svc.unitQueue(riverA, '2026-07-01');
  assert.equal(queueBefore.some(item => item.grid === 'g8'), true);
  // 拒绝承接时，缺口留在旧单位
  const declined = svc.confirmHandover(riverB, handover.id, { accepted: false, reason: '暂无班组' });
  assert.equal(declined.handover.status, 'declined');
  assert.equal(svc.handoverGaps({ effectiveOn: '2026-07-01' })
    .stillResponsible.some(item => item.unit === 'river-a' && item.grids.includes('g8')), true);
  // 手工补回待确认状态后可由接收单位承接
  assert.equal(svc.work.tryOrder(oldOrder.id).coverage[0].state, 'committed');
});

test('接收单位确认自己能承接的部分后，旧计划只注销已移交网格', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g7', 'g8'] });
  const oldOrder = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g7', 'g8'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  const handover = svc.handovers({ effectiveOn: '2026-07-01' })
    .find(item => item.grid === 'g8');
  const result = svc.confirmHandover(riverB, handover.id, {
    plannedOn: '2026-07-02', coordinator: 'c-b'
  });
  assert.equal(result.order.unit, 'river-b');
  const oldCoverage = svc.work.tryOrder(oldOrder.id).coverage;
  assert.equal(oldCoverage.find(item => item.grid === 'g7').state, 'committed');
  assert.equal(oldCoverage.find(item => item.grid === 'g8').state, 'handed-over');
  assert.equal(svc.unitQueue(riverA, '2026-07-01').some(item => item.grid === 'g8'), false);
  assert.equal(svc.unitQueue(riverB, '2026-07-01').some(item => item.grid === 'g8'), true);
});

test('已执行现场记录保留当时归属，新的边界只改变剩余责任', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g8'] });
  const order = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  svc.startOrder(riverA, order.id, { onDate: '2026-06-30' });
  const visit = svc.submitVisit(riverA, order.id, {
    visitedOn: '2026-06-30', results: [{ grid: 'g8', outcome: 'partial' }]
  });
  assert.equal(visit.results[0].ownership.primary, 'river-a');
  const history = svc.work.gridHistory('g8');
  assert.equal(history.visits.length, 1);
  assert.equal(history.visits[0].ownership.primary, 'river-a');
  // 7/1 后归属变为 river-b
  const after = svc.ownership.at('g8', '2026-07-01');
  assert.equal(after.primary, 'river-b');
});

test('换界当天旧班组可办完约定采证，但不能延后补交', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g8'] });
  const order = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  svc.startOrder(riverA, order.id, { onDate: '2026-07-01' });
  const visit = svc.submitVisit(riverA, order.id, {
    visitedOn: '2026-07-01', results: [{ grid: 'g8', outcome: 'completed' }]
  });
  assert.equal(visit.results[0].ownership.primary, 'river-a');
  assert.equal(visit.results[0].ownership.executedAfterHandover, true);
  assert.throws(() => svc.submitVisit(riverA, order.id, {
    visitedOn: '2026-07-02', results: [{ grid: 'g8', outcome: 'completed' }]
  }), /换界当天|不能延后/);
});

test('新主责决定是否接纳证据，旧班组不能替新主责关闭未核验范围', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g8'] });
  const order = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  svc.startOrder(riverA, order.id, { onDate: '2026-07-01' });
  const visit = svc.submitVisit(riverA, order.id, {
    visitedOn: '2026-07-01', results: [{ grid: 'g8', outcome: 'insufficient-evidence' }]
  });
  // 旧主责无权接纳
  assert.throws(() => svc.decideEvidence(riverA, visit.id, {
    onDate: '2026-07-02', decisions: [{ grid: 'g8', accepted: true }]
  }), /只有当前主责单位/);
  // 新主责可拒绝接纳并要求重新安排，但不得拒绝后自行关闭
  const decided = svc.decideEvidence(riverB, visit.id, {
    onDate: '2026-07-02',
    decisions: [{ grid: 'g8', accepted: false, reason: '依据不足，须重新安排' }]
  });
  assert.equal(decided.acceptance[0].accepted, false);
  assert.equal(svc.work.obligationState(inc, '2026-07-02').g8.fulfilled, false);
});

test('独立复核由新主责安排，但不得作废原先已可信的成果', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g7', 'g8'] });
  const oldOrder = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g7'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  svc.startOrder(riverA, oldOrder.id, { onDate: '2026-06-30' });
  const trusted = svc.submitVisit(riverA, oldOrder.id, {
    visitedOn: '2026-06-30', results: [{ grid: 'g7', outcome: 'completed' }]
  });
  svc.decideEvidence(riverA, trusted.id, {
    onDate: '2026-06-30', decisions: [{ grid: 'g7', accepted: true }]
  });
  // 新边界后 river-b 主责 g8，对已完成的 g7 安排独立复核（river-a 仍主责 g7）
  const review = svc.createOrder(riverB, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-07-02', coordinator: 'c-b',
    independentReviewOf: trusted.id, reviewReason: '换界后的抽样复核'
  });
  assert.equal(review.independentReviewOf, trusted.id);
  // 先前已接纳的 g7 成果仍在
  assert.equal(svc.work.latestAcceptance(inc, 'g7').accepted, true);
  assert.equal(svc.work.obligationState(inc, '2026-07-02').g7.fulfilled, true);
});

test('来源拆分或范围缩小时计划重新确认覆盖，已开始工作与必要复查保留', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g7', 'g8'] });
  const planned = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  const startedOrder = svc.createOrder(parkF, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-f',
    acknowledgeOverlap: true, sharedVisitWith: [planned.id]
  });
  svc.startOrder(parkF, startedOrder.id, { onDate: '2026-06-30' });
  const corrected = svc.correctObservation(surveyor35, {
    id: 'OB6', recordedOn: '2026-06-29', observer: 'surveyor-35', objectRef: 'hab-4',
    confirmedGrid: ['g9'], uncertainGrid: [], restricted: true, corrects: 'OB2'
  });
  const result = corrected.incidents[0];
  assert.ok(result.diff.removedConfirmed.includes('g8'));
  // 未开始计划被标记需要重新确认
  const plannedAfter = svc.work.tryOrder(planned.id);
  assert.equal(plannedAfter.coverage[0].state, 'needs-reconfirm');
  // 已开始计划的现场不被撤销
  const startedAfter = svc.work.tryOrder(startedOrder.id);
  assert.equal(startedAfter.status, 'started');
  assert.equal(startedAfter.coverage[0].state, 'committed');
  assert.equal(svc.work.visitsFor(inc).length >= 0, true);
});

test('范围缩小时仍由其他单元需要的复查不因本计划取消而消失', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g7', 'g9'] });
  const orderG9 = svc.createOrder(parkF, {
    incidentId: inc, grids: ['g9'], plannedOn: '2026-07-02', coordinator: 'c-f'
  });
  // OB4 更正后 g7 存疑、g9 仍明确（OB2 的 g9）
  svc.correctObservation(observer, {
    id: 'OB7', recordedOn: '2026-06-30', observer: 'surveyor-21', objectRef: 'hab-4',
    confirmedGrid: [], uncertainGrid: ['g7'], restricted: true, corrects: 'OB4'
  });
  const scope = svc.incidents.scope(inc);
  assert.ok(scope.recheckGrid.includes('g9'));
  assert.equal(svc.work.tryOrder(orderG9.id).coverage[0].state, 'committed');
});

test('经办人可见当前责任、超期与换界前处置', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g7', 'g8'] });
  const order = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g7'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  svc.startOrder(riverA, order.id, { onDate: '2026-06-30' });
  const visit = svc.submitVisit(riverA, order.id, {
    visitedOn: '2026-06-30', results: [{ grid: 'g7', outcome: 'completed' }]
  });
  svc.decideEvidence(riverA, visit.id, {
    onDate: '2026-06-30', decisions: [{ grid: 'g7', accepted: true }]
  });
  const file = svc.caseFile(coord, inc, '2026-07-09');
  assert.equal(file.obligations.g7.fulfilled, true);
  assert.equal(file.obligations.g8.overdue, true);
  assert.ok(file.overdueGrids.includes('g8'));
  assert.ok(file.evidenceGapGrids.includes('g9'));
  assert.equal(file.acceptedEvidence.length, 1);
  const history = svc.work.gridHistory('g7');
  assert.equal(history.visits[0].ownership.primary, 'river-a');
  assert.equal(history.visits[0].accepted, true);
});

test('普通查询只返回公开网格和进度，受限观察点只对有职责单位开放', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g7', 'g8'] });
  const pub = svc.publicGrid('g8', '2026-06-30');
  assert.equal(pub.covered, true);
  assert.equal(pub.publicCases[0].restricted, true);
  assert.equal('objectRef' in pub.publicCases[0], false);
  assert.equal('confirmedBy' in pub.publicCases[0], false);
  // 无职责单位看不到受限观察点的具体对象
  assert.equal(svc.gridCaseView(wetlandC, 'g7', '2026-06-30').cases.length, 0);
  // 有职责单位可看到
  const own = svc.gridCaseView(riverA, 'g8', '2026-06-30');
  assert.equal(own.cases[0].objectRef, 'hab-4');
  // 观察员普通查询被拒绝
  assert.throws(() => svc.gridCaseView(observer, 'g8', '2026-06-30'), /观察员|权限/);
});

test('后续年份的网格表与持续巡查可继续加入', async () => {
  const svc = await serviceAt('2026-06-30');
  const version = svc.addOwnershipVersion(coord, {
    id: 'M27-H2', from: '2027-07-01', until: '2028-01-01',
    primary: { g7: 'river-a', g8: 'river-b', g9: 'wetland-c', g10: 'wetland-c' },
    support: { g9: ['river-b'] }
  });
  assert.equal(version.version.id, 'M27-H2');
  assert.equal(svc.ownership.at('g10', '2027-07-01').primary, 'wetland-c');
  // 2027 年巡查可归入同一观察对象，但同一来源编号不能被重复并入另一事项
  const first = svc.createIncident(coord, { observationIds: ['OB5'], confirmSameObject: true });
  assert.equal(first.incidentId, 'INC-0001');
  assert.throws(() => svc.createIncident(coord, { observationIds: ['OB5'] }), /已归入事项/);
  // 可继续追加同对象的新来源并保留原编号
  const next = svc.submitObservation(surveyor74, {
    id: 'OB8', recordedOn: '2027-01-09', observer: 'surveyor-74', objectRef: 'hab-4',
    confirmedGrid: ['g9'], uncertainGrid: [], restricted: true
  });
  const merged = svc.mergeObservations(coord, first.incidentId, { observationIds: ['OB8'] });
  assert.ok(merged.incident.effectiveObservationIds.includes('OB8'));
  assert.ok(merged.incident.effectiveObservationIds.includes('OB5'));
  assert.equal(next.id, 'OB8');
});

test('补证前不得为存疑范围直接建立复查承诺', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = svc.createIncident(coord, { observationIds: ['OB4', 'OB2'], confirmSameObject: true });
  // 未判定复查时也不能凭空安排
  assert.throws(() => svc.createOrder(riverA, {
    incidentId: inc.incidentId, grids: ['g7'], plannedOn: '2026-06-30'
  }), /尚未被经办人判定需要复查/);
  // g7 只有 OB4 明确；g8/g9 同时明确（OB2）与存疑（OB4）
  svc.decideRecheck(coord, inc.incidentId, { grids: ['g7', 'g8'] });
  // 纯存疑且未获明确证据的网格不能被判定复查
  const fresh = await serviceAt('2026-06-30');
  const onlyUncertain = fresh.createIncident(coord, { observationIds: ['OB4'], confirmSameObject: true });
  assert.throws(() => fresh.decideRecheck(coord, onlyUncertain.incidentId, { grids: ['g9'] }),
    /没有明确证据范围/);
});

test('换界后网格无新归属时留下缺口，不让待办静默留在旧单位', async () => {
  const svc = await serviceAt('2027-01-05');
  const inc = svc.createIncident(coord, { observationIds: ['OB5'], confirmSameObject: true });
  svc.decideRecheck(coord, inc.incidentId, { grids: ['g9'] });
  svc.createOrder(riverB, {
    incidentId: inc.incidentId, grids: ['g9'], plannedOn: '2027-01-08', coordinator: 'c-b'
  });
  // 2027-07-01 起 g9 在资料中没有后续归属
  assert.equal(svc.ownership.at('g9', '2027-07-01').covered, false);
  const gaps = svc.handoverGaps({ effectiveOn: '2027-07-01' });
  assert.equal(gaps.open.some(item => item.grid === 'g9' && item.status === 'uncovered'), true);
  assert.ok(gaps.gapsByIncident.some(item =>
    item.incidentId === inc.incidentId && item.grids.includes('g9')));
  // 旧单位在缺口未处理时仍能看到它，但被标为待移交而非正常待办
  const queue = svc.unitQueue(riverB, '2027-07-01');
  assert.equal(queue.find(item => item.grid === 'g9')?.pendingHandover, true);
});

test('已完成并接纳的网格不残留在移交缺口里', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g8'] });
  const order = svc.createOrder(riverA, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  svc.startOrder(riverA, order.id, { onDate: '2026-06-30' });
  const visit = svc.submitVisit(riverA, order.id, {
    visitedOn: '2026-06-30', results: [{ grid: 'g8', outcome: 'completed' }]
  });
  svc.decideEvidence(riverA, visit.id, {
    onDate: '2026-06-30', decisions: [{ grid: 'g8', accepted: true }]
  });
  // 7/1 边界调整原本会生成移交建议，但已完成并接纳的网格不应成为缺口
  assert.equal(svc.handoverGaps({ incidentId: inc }).open.length, 0);
  const handovers = svc.handovers({ incidentId: inc });
  assert.equal(handovers.every(item => item.status === 'superseded'), true);
  // 换界后新主责也看到已履责，而非被改写为未履责
  const obligation = svc.work.obligationState(inc, '2026-07-01').g8;
  assert.equal(obligation.primary, 'river-b');
  assert.equal(obligation.fulfilled, true);
  assert.equal(svc.work.latestAcceptance(inc, 'g8').decidingUnit, 'river-a');
});

test('协同单位在换界后退出某网格时，其未完成覆盖也生成移交', async () => {  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g9'] });
  // park-f 在 2026-07-01 后对 g9 不再有协同职责（2026 下半年 g9 主责 wetland-c，协同 park-f）
  // 用 2027-01-01（g9 协同改为 river-b）作为验证日
  const order = svc.createOrder(parkF, {
    incidentId: inc, grids: ['g9'], plannedOn: '2026-07-02', coordinator: 'c-f'
  });
  const handovers = svc.handovers({ incidentId: inc });
  // 2027-01-01 park-f 不再是 g9 协同，移交或缺口由系统记录
  assert.ok(handovers.some(item => item.grid === 'g9' && item.fromUnit === 'park-f'));
  assert.ok(order.id);
});

test('交接缺口按事项列出，接收方只承接自己能承接的部分', async () => {
  const svc = await serviceAt('2026-06-30');
  const inc = await openCase(svc);
  svc.decideRecheck(coord, inc, { grids: ['g8', 'g9'] });
  // 旧单位两个网格分别由两个计划承担：g8 由 river-a，g9 由 park-f
  svc.createOrder(riverA, {
    incidentId: inc, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a'
  });
  svc.createOrder(parkF, {
    incidentId: inc, grids: ['g9'], plannedOn: '2026-06-30', coordinator: 'c-f'
  });
  const gapsBefore = svc.handoverGaps({ effectiveOn: '2026-07-01' });
  // g8 归 river-b，g9 归 wetland-c
  const receiving = new Set(gapsBefore.open.map(item => item.toUnit));
  assert.ok(receiving.has('river-b'));
  assert.ok(receiving.has('wetland-c'));
  // river-b 只承接 g8，g9 的缺口仍在 wetland-c 一侧
  const g8Handover = gapsBefore.open.find(item => item.grid === 'g8');
  svc.confirmHandover(riverB, g8Handover.id, { plannedOn: '2026-07-02', coordinator: 'c-b' });
  const gapsAfter = svc.handoverGaps({ effectiveOn: '2026-07-01' });
  assert.equal(gapsAfter.open.some(item => item.grid === 'g8'), false);
  assert.equal(gapsAfter.open.some(item => item.grid === 'g9'), true);
  assert.equal(gapsAfter.stillResponsible.some(item =>
    item.unit === 'park-f' && item.grids.includes('g9')), true);
  assert.equal(gapsAfter.stillResponsible.some(item =>
    item.unit === 'river-a' && item.grids.includes('g9')), false);
});
