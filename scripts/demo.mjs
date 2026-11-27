import { WatershedService } from '../src/service.mjs';

const coord = { id: 'coord-demo', role: 'coordinator', displayName: '流域经办' };
const riverA = { id: 'u-a', role: 'unit', unit: 'river-a' };
const riverB = { id: 'u-b', role: 'unit', unit: 'river-b' };
const parkF = { id: 'u-f', role: 'unit', unit: 'park-f' };

const log = (label, value) =>
  console.log(`\n== ${label} ==\n${JSON.stringify(value, null, 2)}`);

const svc = await WatershedService.fromArchive(
  new URL('../data/watershed-log.json', import.meta.url),
  { clock: () => new Date('2026-06-30T09:00:00Z') }
);

// 1. 两条来源指向同一对象，经办员显式确认合并
const incident = svc.createIncident(coord, {
  observationIds: ['OB4', 'OB2'],
  confirmSameObject: true,
  note: '两套名册的同一栖息地记录'
});
log('合并后的范围（g8/g9 同时明确与存疑）', {
  confirmed: incident.confirmedGrid,
  uncertain: incident.uncertainGrid,
  overlap: incident.overlapGrid,
  sources: incident.sourceObjectRefs
});

// 2. 经办人判定需要复查的部分，时限按最早有效证据计
const decided = svc.decideRecheck(coord, incident.incidentId, {
  grids: ['g7', 'g8', 'g9']
});
log('逐网格复查时限', Object.fromEntries(
  Object.entries(decided.parts).map(([grid, part]) => [
    grid, { discovery: part.recheck.discoveryDate, deadline: part.recheck.deadline }
  ])
));

// 3. 主责单位 river-a 承诺一次现场，覆盖 g7、g8
const order = svc.createOrder(riverA, {
  incidentId: incident.incidentId,
  grids: ['g7', 'g8'],
  plannedOn: '2026-06-30',
  coordinator: 'coord-river-a'
});
svc.startOrder(riverA, order.id, { onDate: '2026-06-30' });
const visit = svc.submitVisit(riverA, order.id, {
  visitedOn: '2026-06-30',
  results: [
    { grid: 'g7', outcome: 'completed' },
    { grid: 'g8', outcome: 'partial', note: 'g8 只看到北段' }
  ]
});
log('现场记录保留执行时归属', visit.results.map(item => ({
  grid: item.grid,
  outcome: item.outcome,
  primary: item.ownership.primary
})));
svc.decideEvidence(riverA, visit.id, {
  onDate: '2026-06-30',
  decisions: [
    { grid: 'g7', accepted: true },
    { grid: 'g8', accepted: true, reason: '部分完成，仍需继续' }
  ]
});

// 4. 7 月 1 日换界：g8 由 river-a 交 river-b，g9 由 park-f 交 wetland-c
const handovers = svc.handovers({ effectiveOn: '2026-07-01' });
log('换界前的移交建议', handovers.map(item => ({
  id: item.id, grid: item.grid, from: item.fromUnit, to: item.toUnit,
  deadline: item.deadline, status: item.status
})));

// 5. 旧主责在确认前仍能看到未移交待办
log('river-a 换界当天队列', svc.unitQueue(riverA, '2026-07-01').map(item => ({
  grid: item.grid, order: item.orderId, status: item.status, overdue: item.overdue
})));

// 6. 新主责只承接自己能承接的部分
const g8 = handovers.find(item => item.grid === 'g8');
const accepted = svc.confirmHandover(riverB, g8.id, {
  plannedOn: '2026-07-02',
  coordinator: 'coord-river-b',
  note: '承接 g8 剩余复查'
});
log('river-b 承接结果（时限沿用原发现日期）', {
  order: accepted.order.id,
  sourceFacts: accepted.order.sourceFacts,
  oldOrderGrids: svc.work.tryOrder(accepted.handover.orderId ?? order.id).coverage
    .map(item => `${item.grid}:${item.state}`)
});

// 7. 交接缺口仍显示由谁继续负责
log('交接缺口', svc.handoverGaps({ effectiveOn: '2026-07-01' }).stillResponsible);

// 8. 经办总览：当前谁处理、是否超期、换界前已处置的证据
const file = svc.caseFile(coord, incident.incidentId, '2026-07-09');
log('7 月 9 日经办总览', {
  current: Object.fromEntries(Object.entries(file.obligations).map(([grid, item]) => [
    grid, { primary: item.primary, status: item.status, overdue: item.overdue }
  ])),
  evidenceGap: file.evidenceGapGrids,
  overdue: file.overdueGrids,
  acceptedBeforeHandover: file.acceptedEvidence.map(item => ({
    grid: item.grid, decidedBy: item.decidingUnit, at: item.decidedAt.slice(0, 10)
  }))
});

// 9. 普通查询只到网格与办理进度
log('g8 公开查询', svc.publicGrid('g8', '2026-07-09'));
