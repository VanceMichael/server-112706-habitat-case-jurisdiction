import { assertDate, compareDates, isDate } from './dates.mjs';
import { badRequest, conflict, unprocessable } from './errors.mjs';

const GRID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

export function assertGrid(grid, field = '网格') {
  if (typeof grid !== 'string' || !GRID_PATTERN.test(grid)) {
    throw new TypeError(`${field}必须是非空的稳定网格编号`);
  }
  return grid;
}

function assertUnit(unit, field = '单位') {
  if (typeof unit !== 'string' || unit.trim() === '') {
    throw new TypeError(`${field}必须是非空字符串`);
  }
  return unit;
}

function uniqueStrings(values, label) {
  if (!Array.isArray(values)) throw new TypeError(`${label}必须是数组`);
  const out = [];
  for (const value of values) {
    assertUnit(value, label);
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

function normalizeVersion(input) {
  if (!input || typeof input !== 'object') throw new TypeError('网格归属版本必须是对象');
  const id = assertUnit(input.id, '版本编号');
  const from = assertDate(input.from, '生效起点');
  const until = assertDate(input.until, '生效终点');
  if (compareDates(from, until) >= 0) throw new TypeError('生效起点必须早于终点');
  if (!input.primary || typeof input.primary !== 'object' || Array.isArray(input.primary)) {
    throw new TypeError('primary 必须是网格到主责单位的映射');
  }
  const primary = {};
  for (const [grid, unit] of Object.entries(input.primary)) {
    assertGrid(grid);
    assertUnit(unit, `${grid} 的主责单位`);
    primary[grid] = unit;
  }
  if (Object.keys(primary).length === 0) throw new TypeError('网格归属版本至少要有一个网格');

  const support = {};
  const rawSupport = input.support ?? {};
  if (typeof rawSupport !== 'object' || Array.isArray(rawSupport)) {
    throw new TypeError('support 必须是网格到协同单位列表的映射');
  }
  for (const [grid, units] of Object.entries(rawSupport)) {
    assertGrid(grid);
    if (!(grid in primary)) throw new TypeError(`协同网格 ${grid} 不在主责映射中`);
    const list = uniqueStrings(units, `${grid} 的协同单位`);
    if (list.includes(primary[grid])) {
      throw new TypeError(`网格 ${grid} 的主责单位不能同时列为协同单位`);
    }
    support[grid] = list;
  }

  const handover = [];
  const rawHandover = input.handover ?? [];
  if (!Array.isArray(rawHandover)) throw new TypeError('handover 必须是数组');
  for (const item of rawHandover) {
    if (!item || typeof item !== 'object') throw new TypeError('交接范围项必须是对象');
    const fromUnit = assertUnit(item.from, '交接来源单位');
    const grids = uniqueStrings(item.grids, '交接网格');
    if (grids.length === 0) throw new TypeError('交接范围至少要有一个网格');
    for (const grid of grids) {
      assertGrid(grid);
      if (!(grid in primary)) throw new TypeError(`交接网格 ${grid} 不在本版本主责映射中`);
    }
    handover.push({ from: fromUnit, grids });
  }

  return { id, from, until, primary, support, handover };
}

export class OwnershipRegistry {
  #versions = [];

  constructor(versions = []) {
    for (const version of versions) this.add(version);
  }

  get versions() {
    return this.#versions.map(copyVersion);
  }

  add(version) {
    const normalized = normalizeVersion(version);
    if (this.#versions.some(item => item.id === normalized.id)) {
      throw conflict(`网格归属版本 ${normalized.id} 已存在`);
    }
    for (const [grid, unit] of Object.entries(normalized.primary)) {
      for (const existing of this.#versions) {
        if (!(grid in existing.primary)) continue;
        if (overlaps(normalized, existing)) {
          throw conflict(`网格 ${grid} 的生效期与版本 ${existing.id} 重叠`, {
            grid, existingVersion: existing.id, from: normalized.from, until: normalized.until
          });
        }
      }
      if (unit === '') throw badRequest('主责单位不能为空');
    }
    this.#versions.push(normalized);
    this.#versions.sort((a, b) =>
      compareDates(a.from, b.from) || compareDates(a.until, b.until) || a.id.localeCompare(b.id));
    return copyVersion(normalized);
  }

  version(id) {
    const found = this.#versions.find(item => item.id === id);
    return found ? copyVersion(found) : null;
  }

  /** 返回某网格在某日的归属；没有覆盖时 covered=false。 */
  at(grid, date) {
    assertGrid(grid);
    assertDate(date);
    let best = null;
    for (const version of this.#versions) {
      if (!(grid in version.primary)) continue;
      if (version.from <= date && date < version.until) {
        if (!best || compareDates(version.from, best.from) > 0) best = version;
      }
    }
    if (!best) {
      return { grid, covered: false, primary: null, support: [], versionId: null, from: null, until: null };
    }
    return {
      grid,
      covered: true,
      primary: best.primary[grid],
      support: [...(best.support[grid] ?? [])],
      versionId: best.id,
      from: best.from,
      until: best.until,
      handover: best.handover.filter(item =>
        item.grids.includes(grid) && item.from !== best.primary[grid])
    };
  }

  /** 该日所有已覆盖网格的归属。 */
  coverageOn(date) {
    assertDate(date);
    const grids = new Set();
    for (const version of this.#versions) {
      for (const grid of Object.keys(version.primary)) grids.add(grid);
    }
    const result = {};
    for (const grid of [...grids].sort()) {
      const duty = this.at(grid, date);
      if (duty.covered) result[grid] = duty;
    }
    return result;
  }

  /**
   * 某生效日的主责变化。fromUnit 为 null 表示此前该网格没有归属记录。
   * 交接范围在表中声明时标记 declared，未声明时仍按主责变化推导，
   * 以免责任因表格遗漏而在交接时消失。
   */
  transfersAt(date) {
    assertDate(date);
    const result = [];
    const versions = this.#versions.filter(item => item.from === date);
    for (const version of versions) {
      for (const [grid, toUnit] of Object.entries(version.primary)) {
        const previous = this.#previousVersion(grid, date);
        const fromUnit = previous?.primary[grid] ?? null;
        if (fromUnit === toUnit) continue;
        const declared = version.handover.find(item =>
          item.from === fromUnit && item.grids.includes(grid));
        result.push({
          grid,
          fromUnit,
          toUnit,
          previousVersionId: previous?.id ?? null,
          versionId: version.id,
          effectiveOn: date,
          supportBefore: [...(previous?.support[grid] ?? [])],
          supportAfter: [...(version.support[grid] ?? [])],
          declaredHandover: Boolean(declared),
          declaredScope: declared ? [...declared.grids] : []
        });
      }
      for (const [grid, fromUnit] of Object.entries(this.#previousPrimaryMap(date))) {
        if (grid in version.primary) continue;
        result.push({
          grid,
          fromUnit,
          toUnit: null,
          previousVersionId: this.#previousVersion(grid, date)?.id ?? null,
          versionId: version.id,
          effectiveOn: date,
          supportBefore: [...(this.#previousVersion(grid, date)?.support[grid] ?? [])],
          supportAfter: [],
          declaredHandover: false,
          declaredScope: []
        });
      }
    }
    return result.sort((a, b) => a.grid.localeCompare(b.grid));
  }

  #previousVersion(grid, date) {
    let previous = null;
    for (const version of this.#versions) {
      if (!(grid in version.primary)) continue;
      if (version.from >= date) continue;
      if (!previous || compareDates(version.from, previous.from) > 0 ||
          (version.from === previous.from && version.until > previous.until)) {
        previous = version;
      }
    }
    return previous;
  }

  #previousPrimaryMap(date) {
    const map = {};
    const grids = new Set();
    for (const version of this.#versions) {
      for (const grid of Object.keys(version.primary)) grids.add(grid);
    }
    for (const grid of grids) {
      const previous = this.#previousVersion(grid, date);
      if (previous) map[grid] = previous.primary[grid];
    }
    return map;
  }
}

function overlaps(left, right) {
  return left.from < right.until && right.from < left.until;
}

function copyVersion(version) {
  return {
    id: version.id,
    from: version.from,
    until: version.until,
    primary: { ...version.primary },
    support: Object.fromEntries(Object.entries(version.support).map(([grid, units]) => [grid, [...units]])),
    handover: version.handover.map(item => ({ from: item.from, grids: [...item.grids] }))
  };
}

export function isGrid(value) {
  return typeof value === 'string' && GRID_PATTERN.test(value);
}

export function assertGridList(grids, field = '网格列表') {
  if (!Array.isArray(grids) || grids.length === 0) {
    throw unprocessable(`${field}至少需要一个网格`);
  }
  const out = [];
  for (const grid of grids) {
    assertGrid(grid, field);
    if (!out.includes(grid)) out.push(grid);
  }
  return out;
}
