import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, recheckDeadline, isPastDeadline, compareDates, assertDate } from '../src/domain/dates.mjs';
import { OwnershipRegistry, assertGrid } from '../src/domain/ownership.mjs';

test('日期按当地日历整日计算，闰年与月末正确', () => {
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addDays('2024-02-28', 2), '2024-03-01');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(recheckDeadline('2026-06-27'), '2026-07-04');
  assert.equal(compareDates('2026-07-04', '2026-07-04'), 0);
});

test('无效日期被拒绝而不是静默顺延', () => {
  assert.throws(() => assertDate('2026-02-30'), /有效日历日期/);
  assert.throws(() => assertDate('2026-6-1'), /YYYY-MM-DD/);
  assert.throws(() => recheckDeadline('not-a-date'), /有效日历日期/);
});

test('时限在最后一日日终前不算超期', () => {
  assert.equal(isPastDeadline('2026-07-04', '2026-07-04'), false);
  assert.equal(isPastDeadline('2026-07-05', '2026-07-04'), true);
});

test('归属版本之间的同期网格不能重叠', () => {
  const registry = new OwnershipRegistry([
    { id: 'A', from: '2026-01-01', until: '2026-07-01', primary: { g1: 'u1' } }
  ]);
  assert.throws(() => registry.add({
    id: 'B', from: '2026-06-01', until: '2026-08-01', primary: { g1: 'u2' }
  }), /重叠/);
  // 不同网格可以同期并存
  assert.doesNotThrow(() => registry.add({
    id: 'C', from: '2026-06-01', until: '2026-08-01', primary: { g2: 'u2' }
  }));
});

test('生效期终点不含，换界日归新版本', () => {
  const registry = new OwnershipRegistry([
    { id: 'A', from: '2026-01-01', until: '2026-07-01', primary: { g1: 'u1' } },
    { id: 'B', from: '2026-07-01', until: '2027-01-01', primary: { g1: 'u2' } }
  ]);
  assert.equal(registry.at('g1', '2026-06-30').primary, 'u1');
  assert.equal(registry.at('g1', '2026-07-01').primary, 'u2');
  assert.equal(registry.at('g1', '2026-01-01').primary, 'u1');
  assert.equal(registry.at('g1', '2027-01-01').covered, false);
});

test('主责与协同单位不能重复，交接可在同期声明', () => {
  const registry = new OwnershipRegistry();
  assert.throws(() => registry.add({
    id: 'A', from: '2026-01-01', until: '2026-07-01',
    primary: { g1: 'u1' }, support: { g1: ['u1'] }
  }), /不能同时列为协同/);
  assert.throws(() => registry.add({
    id: 'B', from: '2026-01-01', until: '2026-07-01', primary: { g1: 'u1' },
    support: { g2: ['u2'] }
  }), /不在主责映射/);
  assert.throws(() => registry.add({
    id: 'C', from: '2026-01-01', until: '2026-07-01', primary: { g1: 'u1' },
    handover: [{ from: 'u2', grids: ['g9'] }]
  }), /不在本版本主责映射/);
});

test('网格编号必须是稳定可辨识的合成编号', () => {
  assert.equal(assertGrid('g7'), 'g7');
  assert.throws(() => assertGrid(''), /稳定网格编号/);
  assert.throws(() => assertGrid('g 7'), /稳定网格编号/);
});
