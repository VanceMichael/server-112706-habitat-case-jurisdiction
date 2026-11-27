const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function utcParts(value) {
  if (typeof value !== 'string') return null;
  const match = DATE_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const time = Date.UTC(year, month - 1, day);
  const check = new Date(time);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, time };
}

export function isDate(value) {
  return utcParts(value) !== null;
}

export function assertDate(value, field = '日期') {
  if (!isDate(value)) {
    throw new TypeError(`${field}必须是 YYYY-MM-DD 形式的有效日历日期`);
  }
  return value;
}

export function compareDates(left, right) {
  assertDate(left, '左日期');
  assertDate(right, '右日期');
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isBefore(left, right) {
  return compareDates(left, right) < 0;
}

export function isAfter(left, right) {
  return compareDates(left, right) > 0;
}

export function addDays(value, days) {
  assertDate(value);
  if (!Number.isInteger(days)) throw new TypeError('天数必须是整数');
  const { time } = utcParts(value);
  return new Date(time + days * DAY_MS).toISOString().slice(0, 10);
}

/** 时限按发现日期后七个日历日的日终计算，返回最后有效日。 */
export function recheckDeadline(discoveredOn, days = 7) {
  return addDays(discoveredOn, days);
}

/** 查询日已经越过时限最后一日（即已进入次日）才算超期。 */
export function isPastDeadline(asOf, deadline) {
  return isAfter(asOf, deadline);
}

export function today() {
  return new Date().toISOString().slice(0, 10);
}

export function timestamp(value = new Date()) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  throw new TypeError('时间戳无效');
}
