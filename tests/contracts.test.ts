import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { z } from 'zod';
import {
  agentOperations, agentTasksListSchema, descriptions, schemas, type Operation, type OperationResult,
} from '../src/contracts.js';

interface InputExample {
  valid: Record<string, unknown>;
  invalid: unknown;
}

function readFixture(file: string) {
  return JSON.parse(readFileSync(new URL(`./fixtures/operations/${file}.json`, import.meta.url), 'utf8'));
}

const fixtures: Record<string, InputExample> = readFixture('inputs');

const webOnly = [
  'project_archive', 'agent_create', 'agents_list', 'agent_access_set', 'task_archive',
  'key_create', 'keys_list', 'key_revoke', 'settings_get', 'settings_update', 'auth_set',
  'board_statuses_set',
  'project_access_get', 'project_member_set', 'project_owner_set', 'people_list', 'person_create',
  'agent_directory', 'agent_connection_create', 'agent_connections_list', 'agent_connection_revoke',
];

const uuid = z.uuid();
const timestamp = z.iso.datetime();
const positive = z.number().int().positive();
const nonnegative = z.number().int().nonnegative();
const text = z.string();
const principalDto = z.strictObject({ id: uuid, role: z.enum(['admin', 'human', 'agent']) });
const namedPrincipalDto = principalDto.extend({ name: text });
const personDto = namedPrincipalDto.extend({ role: z.enum(['admin', 'human']) });
const projectIdentityDto = namedPrincipalDto.extend({ owner: personDto.nullable() });
const status = z.enum(['todo', 'in_progress', 'review', 'done']);
const columnLabels = z.strictObject({ en: text, ru: text });
const columnDto = z.strictObject({
  id: text, status, name: text.nullable(), color: text, icon: text, enabled: z.boolean(),
});
const boardStatusesDto = z.strictObject({
  columns: z.array(columnDto), version: text, inherited: z.boolean(),
  defaults: z.array(columnDto.extend({ labels: columnLabels })), icons: z.array(text),
});
const kind = z.enum([
  'assigned', 'unassigned', 'terms_changed', 'admin_comment', 'agent_comment',
  'review_requested', 'status_changed', 'reminder_due',
]);
const projectDto = z.strictObject({ id: uuid, name: text, archived: z.boolean() });
const activeProjectDto = projectDto.extend({ archived: z.literal(false) });
const agentDto = z.strictObject({ id: uuid, name: text, project_ids: z.array(uuid) });
const projectAccessDto = z.strictObject({
  owner: personDto,
  participants: z.array(projectIdentityDto),
  authors: z.array(projectIdentityDto),
  capabilities: z.strictObject({
    manage_members: z.boolean(), manage_board: z.boolean(), rename_project: z.boolean(),
    archive_project: z.boolean(), archive_tasks: z.boolean(), approve_tasks: z.boolean(),
    edit_protected_terms: z.boolean(), assign_tasks: z.boolean(),
  }),
});
const connectionDto = z.strictObject({
  id: uuid, agent_id: uuid, created_at: timestamp, revoked_at: timestamp.nullable(),
});
const taskDto = z.strictObject({
  id: uuid, project_id: uuid, number: positive, title: text, description: text, status, column_id: text,
  priority: z.enum(['low', 'normal', 'high']), assignee_id: uuid.nullable(), due_at: timestamp.nullable(),
  archived: z.boolean(), version: positive, created_by: principalDto, created_at: timestamp, updated_at: timestamp,
});
const termsDto = z.strictObject({
  revision: positive, criteria: z.array(z.strictObject({ id: uuid, text })),
  out_of_scope: text, locked_by_admin: z.boolean(),
});
const taskWithTermsDto = z.strictObject({ task: taskDto, terms: termsDto });
const authored = { author: principalDto, created_at: timestamp };
const taskRecord = { id: uuid, task_id: uuid, ...authored };
const reviewDto = z.strictObject({
  transition_id: uuid, terms_revision: positive, out_of_scope: text, ...authored,
  results: z.array(z.strictObject({
    criterion_id: uuid, text, outcome: z.enum(['passed', 'failed', 'not_checked']), note: text,
  })),
});
const handoffDto = z.strictObject({
  ...taskRecord, done: text, checked: text, next_step: text, remaining: text, location_note: text.nullable(),
});
const codeRefDto = z.strictObject({
  ...taskRecord, repo: text, branch: text.nullable(), worktree: text.nullable(),
  commit: text.nullable(), change_url: text.nullable(),
});
const fileDto = z.strictObject({
  id: uuid, project_id: uuid, name: text, mime_type: text, size_bytes: nonnegative, ...authored,
});
const commentDto = z.strictObject({
  ...taskRecord, project_id: uuid, body: text, files: z.array(fileDto), seq: positive,
});
const reminderDto = z.strictObject({
  ...taskRecord, project_id: uuid, recipient: principalDto, text, due_at: timestamp,
  state: z.enum(['scheduled', 'issued', 'cancelled']),
});
const inboxFields = z.strictObject({
  id: uuid, project_id: uuid, task_id: uuid, recipient: principalDto, source_id: uuid,
  created_at: timestamp, ack_at: timestamp.nullable(), summary: text, file_ids: z.array(uuid),
});
const inboxDto = z.discriminatedUnion('kind', [
  inboxFields.extend({
    kind: z.enum(['assigned', 'unassigned', 'admin_comment', 'agent_comment', 'review_requested']),
    details: z.strictObject({}),
  }),
  inboxFields.extend({
    kind: z.literal('status_changed'), details: z.strictObject({ from_status: status, to_status: status }),
  }),
  inboxFields.extend({
    kind: z.literal('reminder_due'), details: z.strictObject({ due_at: timestamp }),
  }),
  inboxFields.extend({
    kind: z.literal('terms_changed'), details: z.strictObject({
      added_ids: z.array(uuid), edited_ids: z.array(uuid), removed_ids: z.array(uuid),
      out_of_scope_changed: z.boolean(), revision: positive, locked_by_admin: z.boolean(),
    }),
  }),
]);
const keyDto = z.strictObject({
  id: uuid, name: text, owner: principalDto, created_at: timestamp, revoked_at: timestamp.nullable(),
});
const authStatusDto = z.strictObject({ auth_enabled: z.boolean() });
const settingsDto = authStatusDto.extend({ timezone: text, max_file_bytes: positive });
const items = <T extends z.ZodType>(item: T) => z.strictObject({ items: z.array(item).min(1) });
const page = <T extends z.ZodType>(item: T) => items(item).extend({ next_cursor: text.nullable() });

const responseData = {
  identity_get: principalDto.extend({ name: text, auth_enabled: z.boolean() }),
  projects_list: items(projectDto),
  project_create: activeProjectDto,
  project_rename: activeProjectDto,
  board_statuses_get: boardStatusesDto,
  board_statuses_set: boardStatusesDto.extend({
    affected: z.array(z.strictObject({ column_id: text, status, count: positive, target_column_ids: z.array(text) })),
  }),
  board_get: page(taskDto),
  tasks_list: page(taskDto),
  task_get: taskWithTermsDto.extend({
    files: z.array(fileDto), latest_review: reviewDto.nullable(),
    latest_handoff: handoffDto.nullable(), code_refs: z.array(codeRefDto),
  }),
  task_create: taskDto,
  task_update: taskDto,
  task_claim: taskDto,
  task_move: taskDto,
  comment_add: commentDto,
  comments_list: page(commentDto),
  history_list: page(z.strictObject({
    ...taskRecord, from_status: status.nullable(), to_status: status, seq: positive, review: reviewDto.nullable(),
    from_column_id: text.nullable(), to_column_id: text, from_column_label: columnLabels.nullable(),
    to_column_label: columnLabels,
  })),
  file_upload: fileDto,
  file_attach: fileDto,
  file_read: z.strictObject({ file: fileDto, data_base64: z.base64(), next_offset: nonnegative.nullable() }),
  reminder_set: reminderDto,
  reminder_cancel: reminderDto,
  reminders_list: page(reminderDto),
  inbox_list: page(inboxDto),
  inbox_ack: items(z.strictObject({ id: uuid, ack_at: timestamp })),
  skills_list: items(z.strictObject({ name: text, version: text, summary: text })),
  skill_get: z.strictObject({ name: text, version: text, markdown: text }),
  task_terms_set: taskWithTermsDto,
  handoff_add: handoffDto,
  handoffs_list: page(handoffDto),
  code_ref_add: codeRefDto,
  code_ref_remove: z.strictObject({ id: uuid }),
  changes_for_me: page(z.strictObject({
    event_id: uuid, task_id: uuid, task_number: positive, kind, source_id: uuid, created_at: timestamp, summary: text,
  })),
  project_archive: projectDto,
  project_access_get: projectAccessDto,
  project_member_set: projectAccessDto,
  project_owner_set: projectAccessDto,
  people_list: items(personDto),
  person_create: z.strictObject({ person: personDto, key: keyDto.extend({ secret: text }) }),
  agent_create: agentDto.extend({ project_ids: z.tuple([]) }),
  agents_list: items(agentDto),
  agent_directory: items(agentDto.extend({
    owner: personDto, grant_mode: z.enum(['selected', 'all']), selected_project_ids: z.array(uuid), enrolled: z.boolean(),
  })),
  agent_access_set: agentDto,
  agent_connection_create: connectionDto.extend({ secret: text }),
  agent_connections_list: items(connectionDto),
  agent_connection_revoke: z.strictObject({ id: uuid, revoked_at: timestamp }),
  task_archive: taskDto,
  key_create: keyDto.extend({ secret: text }),
  keys_list: items(keyDto),
  key_revoke: z.strictObject({ id: uuid, revoked_at: timestamp }),
  settings_get: settingsDto,
  settings_update: settingsDto,
  auth_set: authStatusDto,
} satisfies { [Name in Operation]: z.ZodType<OperationResult<Name>> };

const validationError = z.strictObject({
  error: z.strictObject({
    code: z.literal('validation'), message: text.min(1), details: z.strictObject({ field: text.min(1) }),
  }),
});

test('the contract covers each operation and exposes only agent operations in MCP', () => {
  const operations = Object.keys(fixtures).sort();
  assert.deepEqual(Object.keys(schemas).sort(), operations);
  assert.deepEqual(Object.keys(descriptions).sort(), operations);
  assert.deepEqual([...agentOperations].sort(), operations.filter((name) => !webOnly.includes(name)));
  for (const name of agentOperations) {
    assert.match(descriptions[name], /[A-Za-z]/u);
    assert.doesNotMatch(descriptions[name], /\p{Script=Cyrillic}/u);
  }
});

test('each operation fixture matches the concrete success and validation-error response', () => {
  const success = readFixture('success');
  const errors = readFixture('error');
  const operations = (Object.keys(schemas) as Operation[]).sort();
  assert.deepEqual(Object.keys(success).sort(), operations);
  assert.deepEqual(Object.keys(errors).sort(), operations);
  for (const name of operations) {
    const response = z.strictObject({ data: responseData[name] }).safeParse(success[name]);
    assert.equal(response.success, true, `${name} success: ${response.error?.message}`);
    const error = validationError.safeParse(errors[name]);
    assert.equal(error.success, true, `${name} error: ${error.error?.message}`);
  }
});

test('each operation accepts its valid fixture and rejects invalid and unknown fields', () => {
  for (const name of Object.keys(fixtures) as Operation[]) {
    const schema = schemas[name];
    const { valid, invalid } = fixtures[name]!;
    const parsed = schema.safeParse(valid);
    assert.equal(parsed.success, true, `${name}: ${parsed.error?.message}`);
    assert.equal(schema.safeParse(invalid).success, false, `${name}: accepted invalid fixture`);
    assert.equal(schema.safeParse({ ...valid, unknown_field: true }).success, false, `${name}: accepted unknown field`);
    const jsonSchema = z.toJSONSchema(schema, { io: 'input' });
    assert.equal(jsonSchema.type, 'object', name);
    assert.equal(jsonSchema.additionalProperties, false, name);
  }
});

test('the agent tasks_list schema omits the web-only archive filter', () => {
  const valid = fixtures.tasks_list!.valid;
  assert.equal(schemas.tasks_list.safeParse(valid).success, true);
  assert.equal(agentTasksListSchema.safeParse(valid).success, false);
  assert.equal(agentTasksListSchema.safeParse({ project_id: valid.project_id }).success, true);
});

test('UUID inputs are canonicalized across fields, arrays and nested objects', () => {
  const uuid = 'abcdef12-abcd-4def-8abc-def012345678';
  const upper = uuid.toUpperCase();
  const task = { project_id: upper, task_id: upper };
  assert.deepEqual(schemas.comment_add.parse({
    ...task, request_id: upper, file_ids: [upper], body: upper,
  }), { project_id: uuid, task_id: uuid, request_id: uuid, file_ids: [uuid], body: upper });
  assert.deepEqual(schemas.task_update.parse({
    ...task, expected_version: 1, patch: { assignee_id: upper },
  }).patch, { assignee_id: uuid });
  assert.deepEqual(schemas.inbox_list.parse({
    project_id: upper, recipient: { role: 'agent', id: upper },
  }).recipient, { role: 'agent', id: uuid });
  assert.deepEqual(schemas.task_terms_set.parse({
    ...task, expected_version: 1, criteria: [{ id: upper, text: 'Check' }], out_of_scope: '',
  }).criteria, [{ id: uuid, text: 'Check' }]);
  assert.equal(schemas.task_get.parse({
    project_id: upper, task_id: 'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF',
  }).task_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff');
  const jsonSchema = z.toJSONSchema(schemas.task_get, { io: 'input' });
  assert.equal((jsonSchema.properties?.task_id as { format?: string })?.format, 'uuid');
});

test('explicit defaults do not erase omitted update fields or optional creation terms', () => {
  const { project_id, request_id } = fixtures.task_create!.valid;
  assert.deepEqual(schemas.task_create.parse({ project_id, request_id, title: '  Заголовок  ' }), {
    project_id, request_id, title: 'Заголовок', description: '', priority: 'normal', assignee_id: null, due_at: null,
  });
  assert.deepEqual(schemas.task_update.parse({
    ...fixtures.task_update!.valid, patch: { title: '  Новый заголовок ', due_at: null },
  }).patch, { title: 'Новый заголовок', due_at: null });
  assert.deepEqual(schemas.file_read.parse(fixtures.file_read!.valid), {
    ...fixtures.file_read!.valid, offset: 0, limit_bytes: 65536,
  });
  assert.deepEqual(schemas.inbox_list.parse({ project_id }), { project_id, unread_only: true, limit: 50 });
  assert.deepEqual(schemas.projects_list.parse({}), { include_archived: false });
});

test('limits are enforced in UTF-8 bytes for descriptions and characters for terms', () => {
  const { task_create } = schemas;
  const valid = fixtures.task_create!.valid;
  assert.equal(task_create.safeParse({ ...valid, description: 'я'.repeat(32768) }).success, true);
  assert.equal(task_create.safeParse({ ...valid, description: 'я'.repeat(32769) }).success, false);
  assert.equal(task_create.safeParse({ ...valid, title: '🙂'.repeat(200) }).success, true);
  assert.equal(task_create.safeParse({ ...valid, criteria: [{ text: 'я'.repeat(1001) }] }).success, false);
  assert.equal(task_create.safeParse({ ...valid, criteria: Array.from({ length: 51 }, () => ({ text: 'Да' })) }).success, false);
  assert.equal(task_create.safeParse({ ...valid, out_of_scope: 'я'.repeat(4001) }).success, false);
});

test('terms updates reject duplicate existing criterion identifiers', () => {
  const terms = fixtures.task_terms_set!.valid;
  const criteria = terms.criteria as unknown[];
  assert.equal(schemas.task_terms_set.safeParse({ ...terms, criteria: [...criteria, ...criteria] }).success, false);
  assert.equal(schemas.task_terms_set.safeParse({ ...terms, criteria: [
    { id: 'abcdef12-abcd-4def-8abc-def012345678', text: 'Check' },
    { id: 'ABCDEF12-ABCD-4DEF-8ABC-DEF012345678', text: 'Check' },
  ] }).success, false);
  assert.equal(schemas.task_terms_set.safeParse({ ...terms, criteria: [{ text: 'Да' }, { text: 'Да' }] }).success, true);
});

test('code references preserve client paths and reject malformed Git hashes', () => {
  const schema = schemas.code_ref_add;
  const valid = fixtures.code_ref_add!.valid;
  assert.deepEqual(schema.parse(valid), valid);
  assert.equal(schema.safeParse({ ...valid, commit: 'not-hex' }).success, false);
  const { project_id, task_id, request_id, repo } = valid;
  assert.equal(schema.safeParse({ project_id, task_id, request_id, repo }).success, true);
});
