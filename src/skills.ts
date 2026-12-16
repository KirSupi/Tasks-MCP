import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fail, type Handler } from './core.js';

function validName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && !/[^a-z0-9-]/.test(name);
}

function loadSkill(root: string, name: string) {
  const directory = join(root, name);
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  const path = join(directory, 'SKILL.md');
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;

  const markdown = readFileSync(path, 'utf8');
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1];
  if (!header) return;

  // Bundled skills use single-line frontmatter fields.
  const fields = new Map<string, string>();
  for (const line of header.split(/\r?\n/)) {
    const field = /^(name|description|version):[ \t]*(.+)$/.exec(line);
    if (!field) continue;
    const [, key, raw] = field;
    const value = raw.trim();
    const quoted = /^(['"])(.*)\1$/.exec(value);
    if (!quoted) {
      fields.set(key, value);
    } else {
      const [, quote, text] = quoted;
      fields.set(key, quote === "'" ? text.replace(/''/g, "'") : text);
    }
  }
  const version = fields.get('version');
  const summary = fields.get('description');
  if (fields.get('name') !== name || !version || !summary) return;
  return { name, version, summary, markdown };
}

export const handlers: Record<string, Handler> = {
  skills_list() {
    const root = resolve('skills');
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return { items: [] };
    const items = [];
    for (const name of readdirSync(root).sort()) {
      if (!validName(name)) continue;
      const skill = loadSkill(root, name);
      if (skill) items.push({ name: skill.name, version: skill.version, summary: skill.summary });
    }
    return { items };
  },
  skill_get(_ctx, { name }) {
    if (!validName(name)) fail('validation', ['Invalid skill name', 'Недопустимое имя скилла'], { field: 'name' });
    const root = resolve('skills');
    if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      const skill = loadSkill(root, name);
      if (skill) return { name: skill.name, version: skill.version, markdown: skill.markdown };
    }
    return fail('not_found', ['Skill not found', 'Скилл не найден']);
  },
};
