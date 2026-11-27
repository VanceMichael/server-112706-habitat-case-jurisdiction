import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const defaultArchive = new URL('../data/watershed-log.json', import.meta.url);

export async function loadArchive(file = defaultArchive) {
  const raw = JSON.parse(await readFile(file, 'utf8'));
  if (!raw.sets || typeof raw.sets !== 'object' || Array.isArray(raw.sets)) {
    throw new Error('资料缺少分类索引');
  }
  const groups = new Map();
  for (const [name, records] of Object.entries(raw.sets)) {
    if (!Array.isArray(records)) throw new Error(`不是记录列表的分类 ${name}`);
    const entries = new Map();
    for (const record of records) {
      if (typeof record?.id !== 'string' || !record.id ||
          !record.facts || typeof record.facts !== 'object' || Array.isArray(record.facts)) {
        throw new Error(`资料格式错误，分类为 ${name}`);
      }
      if (entries.has(record.id)) throw new Error(`同一分类出现重复编号 ${name}/${record.id}`);
      entries.set(record.id, record.facts);
    }
    groups.set(name, entries);
  }
  return groups;
}

/** 把来源分组映射包装成按来源取值的小工具，供服务装载资料时使用。 */
export function archiveAccessor(groups) {
  return {
    groups,
    entries(source) {
      const records = groups.get(source);
      if (!records) throw new Error(`找不到资料分类 ${source}`);
      return [...records.entries()];
    },
    versioned(source) {
      return [...this.entries(source)].map(([id, facts]) => ({ ...facts, id }));
    }
  };
}

async function showArchive([source, id]) {
  const groups = await loadArchive();
  if (source === undefined) {
    return Array.from(groups, ([name, records]) => ({ name, count: records.size }));
  }
  const records = groups.get(source);
  if (!records) throw new Error(`找不到资料分类 ${source}`);
  if (id === undefined) {
    return Array.from(records, ([key, facts]) => ({ id: key, facts }));
  }
  if (!records.has(id)) throw new Error(`在 ${source} 中找不到编号 ${id}`);
  return { id, facts: records.get(id) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await showArchive(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
