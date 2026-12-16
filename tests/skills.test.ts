import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Context } from '../src/core.js';
import { handlers } from '../src/skills.js';

// These operations are independent of the actor and database.
const ctx = {} as Context;

function fixture(t: TestContext) {
  const previous = process.cwd();
  const root = mkdtempSync(join(tmpdir(), 'tracker-skills-'));
  t.after(() => {
    process.chdir(previous);
    rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
}

function writeSkill(name: string, markdown: string, parent = 'skills') {
  const directory = join(parent, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'SKILL.md'), markdown, 'utf8');
}

test('skills_list returns sorted metadata from Markdown frontmatter', (t) => {
  fixture(t);
  writeSkill('task-work', "---\r\nname: task-work\r\ndescription: 'Work: an agent''s tasks'\r\nversion: '1.0.0'\r\n---\r\n# Work\r\n");
  writeSkill('feedback', '---\nname: feedback\ndescription: Comments and reminders\nversion: "1.0.0"\n---\n# Feedback\n');
  writeSkill('wrong-name', '---\nname: other\ndescription: Wrong name\nversion: 1.0.0\n---\n');
  mkdirSync('skills/no-document');
  assert.deepEqual(handlers.skills_list(ctx, {}), {
    items: [
      { name: 'feedback', version: '1.0.0', summary: 'Comments and reminders' },
      { name: 'task-work', version: '1.0.0', summary: "Work: an agent's tasks" },
    ],
  });
});

test('skill_get returns the full original Markdown', (t) => {
  fixture(t);
  const markdown = "---\r\nname: start-session\r\ndescription: Start a session\r\nversion: '1.0.0'\r\n---\r\n# Getting started\r\n";
  writeSkill('start-session', markdown);
  assert.deepEqual(handlers.skill_get(ctx, { name: 'start-session' }), {
    name: 'start-session',
    version: '1.0.0',
    markdown,
  });
});

test('an absent skills directory returns an empty catalog and unknown skills are not found', (t) => {
  fixture(t);
  assert.deepEqual(handlers.skills_list(ctx, {}), { items: [] });
  assert.throws(() => handlers.skill_get(ctx, { name: 'unknown' }), { code: 'not_found' });
});

test('skill_get rejects names containing path components', (t) => {
  fixture(t);
  for (const name of ['..', '../private', 'sub/../private', '..\\private', 'private:stream']) {
    assert.throws(() => handlers.skill_get(ctx, { name }), { code: 'validation' });
  }
});

test('skill_get rejects a name longer than a filesystem path component', (t) => {
  fixture(t);
  mkdirSync('skills');
  assert.throws(() => handlers.skill_get(ctx, { name: 'a'.repeat(256) }), {
    code: 'validation',
    details: { field: 'name' },
  });
});

test('a linked skill directory cannot expose Markdown from outside the catalog', (t) => {
  fixture(t);
  writeSkill('private', '---\nname: private\ndescription: Private\nversion: 1.0.0\n---\n', 'elsewhere');
  mkdirSync('skills');
  symlinkSync(join(process.cwd(), 'elsewhere', 'private'), join('skills', 'private'), 'junction');
  assert.deepEqual(handlers.skills_list(ctx, {}), { items: [] });
  assert.throws(() => handlers.skill_get(ctx, { name: 'private' }), { code: 'not_found' });
});
