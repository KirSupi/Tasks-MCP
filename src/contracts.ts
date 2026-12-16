import { z } from 'zod';
import type { Principal } from './core.js';

export type { Principal } from './core.js';

const id = z.string().toLowerCase().check(z.uuid());
const positiveInteger = z.number().int().positive();
const status = z.enum(['todo', 'in_progress', 'review', 'done']);
const columnId = z.union([
  z.enum(['todo', 'in_progress', 'review', 'done', 'backlog', 'blocked', 'on_hold', 'testing', 'cancelled']),
  id,
]);
const priority = z.enum(['low', 'normal', 'high']);
const outcome = z.enum(['passed', 'failed', 'not_checked']);
const dateTime = z.iso.datetime({ offset: true }).refine(
  (value) => /T\d{2}:\d{2}:\d{2}/u.test(value),
  'Include seconds and a time zone',
);
const principal = z.strictObject({ role: z.enum(['admin', 'human', 'agent']), id });
const grantMode = z.enum(['selected', 'all']);

const project = { project_id: id };
const task = { ...project, task_id: id };
const versionedTask = { ...task, expected_version: positiveInteger };
const pagination = { cursor: z.string().min(1).optional(), limit: positiveInteger.max(100).default(50) };
const taskPage = z.strictObject({ ...task, ...pagination });
const assignee = id.nullable();
const taskFilters = { assignee_id: assignee.optional(), search: z.string().optional(), column_id: columnId.optional() };

function maxCharacters(schema: z.ZodString, limit: number) {
  return schema
    .refine((value) => [...value].length <= limit, `Use at most ${limit} characters`)
    .meta({ maxLength: limit });
}

const nonBlank = z.string().min(1).refine((value) => value.trim().length > 0, 'Enter a non-blank value');
const name = maxCharacters(z.string().trim().min(1), 200);
const description = z.string().refine(
  (value) => Buffer.byteLength(value, 'utf8') <= 65536,
  'The description must be at most 64 KiB in UTF-8',
);
const dueAt = dateTime.nullable();
const criterionText = maxCharacters(nonBlank, 1000);
const outOfScope = maxCharacters(z.string(), 4000);
const handoffText = maxCharacters(nonBlank, 2000);
const reviewResult = z.strictObject({
  criterion_id: id,
  outcome,
  note: maxCharacters(nonBlank, 2000),
});

const boardColumn = z.strictObject({
  id: columnId,
  status,
  name: name.nullable(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/u),
  icon: nonBlank,
  enabled: z.boolean(),
});
const boardRemap = z.strictObject({
  from_column_id: columnId,
  to_column_id: columnId,
  expected_count: positiveInteger,
});

export const agentTasksListSchema = z.strictObject({
  ...project, ...taskFilters, ...pagination, status: status.optional(),
});
export const agentBoardStatusesGetSchema = z.strictObject(project);

export const schemas = {
  identity_get: z.strictObject({}),
  projects_list: z.strictObject({ include_archived: z.boolean().default(false) }),
  project_create: z.strictObject({ request_id: id, name }),
  project_rename: z.strictObject({ ...project, name }),
  board_statuses_get: z.strictObject({ project_id: id.optional() }),
  board_statuses_set: z.strictObject({
    project_id: id.optional(),
    expected_version: nonBlank,
    columns: z.array(boardColumn).nullable(),
    preview: z.boolean().optional(),
    remaps: z.array(boardRemap).optional(),
  }),
  board_get: z.strictObject({
    ...project, ...taskFilters, ...pagination, status, overdue: z.boolean().optional(),
  }),
  tasks_list: agentTasksListSchema.extend({ archived: z.literal(true).optional() }),
  task_get: z.strictObject(task),
  task_create: z.strictObject({
    ...project,
    request_id: id,
    title: name,
    description: description.default(''),
    priority: priority.default('normal'),
    due_at: dueAt.default(null),
    assignee_id: assignee.default(null),
    criteria: z.array(z.strictObject({ text: criterionText })).max(50).optional(),
    out_of_scope: outOfScope.optional(),
  }),
  task_update: z.strictObject({
    ...versionedTask,
    patch: z.strictObject({
      title: name.optional(),
      description: description.optional(),
      priority: priority.optional(),
      due_at: dueAt.optional(),
      assignee_id: assignee.optional(),
    }),
  }),
  task_claim: z.strictObject(versionedTask),
  task_move: z.strictObject({
    ...versionedTask, status, column_id: columnId.optional(), results: z.array(reviewResult).optional(),
  }).refine(
    ({ status, results }) => status === 'review' || results === undefined,
    { path: ['results'], message: 'Results are only allowed when submitting for review' },
  ),
  comment_add: z.strictObject({
    ...task, request_id: id, body: z.string(), file_ids: z.array(id).default([]),
  }).refine(
    ({ body, file_ids }) => body.trim().length > 0 || file_ids.length > 0,
    { path: ['body'], message: 'Add text or attach a file' },
  ),
  comments_list: taskPage,
  history_list: taskPage,
  file_upload: z.strictObject({
    ...project, request_id: id, name: nonBlank, mime_type: nonBlank, data_base64: z.base64(),
  }),
  file_attach: z.strictObject({ ...task, file_id: id }),
  file_read: z.strictObject({
    ...project,
    file_id: id,
    offset: z.number().int().nonnegative().default(0),
    limit_bytes: positiveInteger.max(65536).default(65536),
  }),
  reminder_set: z.strictObject({
    ...task, request_id: id, recipient: principal, text: nonBlank, due_at: dateTime, reminder_id: id.optional(),
  }),
  reminder_cancel: z.strictObject({ ...task, reminder_id: id }),
  reminders_list: taskPage,
  inbox_list: z.strictObject({
    ...project, ...pagination, unread_only: z.boolean().default(true), recipient: principal.optional(),
  }),
  inbox_ack: z.strictObject({ ...project, event_ids: z.array(id) }),
  skills_list: z.strictObject({}),
  skill_get: z.strictObject({ name: nonBlank }),
  task_terms_set: z.strictObject({
    ...versionedTask,
    criteria: z.array(z.strictObject({ id: id.optional(), text: criterionText })).max(50).refine(
      (criteria) => {
        const ids = criteria.flatMap(({ id }) => id === undefined ? [] : [id]);
        return new Set(ids).size === ids.length;
      },
      'Criterion IDs must be unique',
    ),
    out_of_scope: outOfScope,
  }),
  handoff_add: z.strictObject({
    ...task,
    request_id: id,
    done: handoffText,
    checked: handoffText,
    next_step: handoffText,
    remaining: handoffText,
    location_note: maxCharacters(z.string(), 2000).optional(),
  }),
  handoffs_list: taskPage,
  code_ref_add: z.strictObject({
    ...task,
    request_id: id,
    repo: maxCharacters(nonBlank, 2048),
    branch: maxCharacters(nonBlank, 2048).optional(),
    worktree: maxCharacters(nonBlank, 2048).optional(),
    commit: z.string().regex(/^[a-fA-F0-9]{7,64}$/u).optional(),
    change_url: maxCharacters(z.string().regex(/^[Hh][Tt][Tt][Pp][Ss]?:\/\//u), 2048).refine(
      (value) => URL.canParse(value),
      'Enter a valid HTTP(S) URL',
    ).optional(),
  }),
  code_ref_remove: z.strictObject({ ...task, ref_id: id }),
  changes_for_me: z.strictObject({ ...project, ...pagination }),
  project_archive: z.strictObject({ ...project, archived: z.boolean() }),
  project_access_get: z.strictObject(project),
  project_member_set: z.strictObject({ ...project, person_id: id, enabled: z.boolean() }),
  project_owner_set: z.strictObject({ ...project, person_id: id }),
  people_list: z.strictObject({}),
  person_create: z.strictObject({ name }),
  agent_create: z.strictObject({ request_id: id, name: nonBlank, owner_id: id.optional() }),
  agents_list: z.strictObject({}),
  agent_directory: z.strictObject({}),
  agent_access_set: z.strictObject({
    agent_id: id, project_ids: z.array(id), expected_project_ids: z.array(id).optional(),
    expected_effective_project_ids: z.array(id).optional(),
    grant_mode: grantMode.optional(), expected_grant_mode: grantMode.optional(),
  }),
  agent_connection_create: z.strictObject({
    name, project_ids: z.array(id), grant_mode: grantMode.optional(), owner_id: id.optional(),
  }),
  agent_connections_list: z.strictObject({}),
  agent_connection_revoke: z.strictObject({ connection_id: id }),
  task_archive: z.strictObject({ ...versionedTask, archived: z.boolean() }),
  key_create: z.strictObject({ owner: principal, name: nonBlank }),
  keys_list: z.strictObject({}),
  key_revoke: z.strictObject({ key_id: id }),
  settings_get: z.strictObject({}),
  settings_update: z.strictObject({
    patch: z.strictObject({
      timezone: nonBlank.optional(),
      max_file_bytes: positiveInteger.optional(),
    }),
  }),
  auth_set: z.strictObject({ enabled: z.boolean(), admin_key: nonBlank }),
};

export type Operation = keyof typeof schemas;
export type OperationInput<O extends Operation> = z.input<(typeof schemas)[O]>;
export type OperationArgs<O extends Operation> = z.output<(typeof schemas)[O]>;

export const agentSchemas = {
  tasks_list: agentTasksListSchema,
  board_statuses_get: agentBoardStatusesGetSchema,
} satisfies Partial<Record<Operation, z.ZodType>>;

export const agentOperations: Operation[] = [
  'identity_get',
  'projects_list', 'project_create', 'project_rename', 'board_statuses_get', 'board_get',
  'tasks_list', 'task_get', 'task_create', 'task_update', 'task_claim', 'task_move',
  'comment_add', 'comments_list', 'history_list',
  'file_upload', 'file_attach', 'file_read',
  'reminder_set', 'reminder_cancel', 'reminders_list',
  'inbox_list', 'inbox_ack', 'skills_list', 'skill_get',
  'task_terms_set', 'handoff_add', 'handoffs_list',
  'code_ref_add', 'code_ref_remove', 'changes_for_me',
];

export const descriptions: Record<Operation, string> = {
  identity_get: 'Get the current account ID and role, and check whether authentication is enabled.',
  projects_list: 'List accessible projects. Set include_archived to include archived projects.',
  project_create: 'Create a project and gain access to it. Reuse the same request_id when retrying after a failure.',
  project_rename: 'Rename an accessible active project while keeping its ID, tasks, and access permissions.',
  board_statuses_get: 'Read the project’s ordered board columns, IDs, and behavior statuses. Only enabled columns can receive tasks.',
  board_statuses_set: 'Preview or save global board columns or a project override. Reset a project with columns: null.',
  board_get: 'Get tasks in one behavior status or filter by exact column_id. Filter by assignee, overdue status, or search; use next_cursor to continue.',
  tasks_list: 'Find project tasks by status, exact column_id, assignee, number, or title. Set assignee_id to your own ID to find your tasks.',
  task_get: 'Read a task card with files, terms, the latest review report and handoff, and code references.',
  task_create: 'Create a task in todo, optionally with criteria and an out-of-scope note. Use task_claim to take an unassigned task.',
  task_update: 'Update task fields using the current version. Omitted fields are preserved, and null clears the due date. Only administrators can reassign tasks.',
  task_claim: 'Claim an unassigned todo task and move it to in_progress in one operation. Provide the current version.',
  task_move: 'Move to an exact column_id or the default column for a behavior status. On entry into review from another status, provide an outcome and explanation for each criterion.',
  comment_add: 'Post a comment with text or previously uploaded files. For an attachment-only comment, pass body: "".',
  comments_list: 'Read task comments in posting order, with attachment metadata.',
  history_list: 'Read task status transitions in order, including saved review reports.',
  file_upload: 'Upload a base64-encoded file as a draft. Use the returned ID with file_attach or comment_add.',
  file_attach: 'Attach a file you uploaded to a task card. It is safe to retry a direct attachment to the same card.',
  file_read: 'Read a base64-encoded chunk of a file. Continue at next_offset until it is null.',
  reminder_set: 'Create a one-time reminder or update a pending one by reminder_id. Provide a recipient and a time with a time zone.',
  reminder_cancel: 'Cancel a reminder that has not been sent yet. It is safe to retry.',
  reminders_list: 'Read task reminders. Agents can only see reminders addressed to them.',
  inbox_list: 'Read inbox events. By default, only unread events are returned. Reading does not acknowledge them.',
  inbox_ack: 'Acknowledge the specified events for the current account. Retrying preserves the original timestamps.',
  skills_list: 'List built-in skills with their versions and short descriptions.',
  skill_get: 'Read the full Markdown of a built-in skill by its name from skills_list.',
  task_terms_set: 'Replace all task criteria and the out-of-scope note using the current version. Keep IDs for existing criteria.',
  handoff_add: 'Record a handoff before pausing: what you did and checked, where to pick up, and what remains.',
  handoffs_list: 'Read task handoffs from newest to oldest. The latest is also available through task_get.',
  code_ref_add: 'Link a task to a local or remote repository. Branch, worktree, Git commit, and HTTP(S) URL are optional.',
  code_ref_remove: 'Remove the specified code reference from the task.',
  changes_for_me: 'Get a short page of your unread events. Open related records by ID and use inbox_ack for events you have processed.',
  project_archive: 'Archive or restore a project.',
  project_access_get: 'Read a project’s owner, participant and author directories, and your project permissions.',
  project_member_set: 'Add or remove a person from the project.',
  project_owner_set: 'Transfer project ownership and retain the previous owner’s access.',
  people_list: 'List human accounts as administrator.',
  person_create: 'Create a human account and issue its first login key.',
  agent_create: 'Register an agent without granting access to any projects.',
  agents_list: 'List registered agents and the projects they can access.',
  agent_directory: 'List managed agents with their owner and grant configuration.',
  agent_access_set: 'Replace the full set of projects an agent can access.',
  agent_connection_create: 'Issue a connection credential for a new agent.',
  agent_connections_list: 'List managed connection credentials without secrets.',
  agent_connection_revoke: 'Revoke a connection credential and its access to MCP.',
  task_archive: 'Archive or restore a task using its current version.',
  key_create: 'Issue a key to the specified owner. The secret is returned only once.',
  keys_list: 'List key metadata without returning secrets.',
  key_revoke: 'Revoke a key and end its browser sessions.',
  settings_get: 'Read the time zone, attachment size limit, and authentication mode.',
  settings_update: 'Change the time zone, the file size limit in bytes, or both.',
  auth_set: 'Change authentication mode by providing a valid administrator key.',
};

export type TaskStatus = z.infer<typeof status>;
export type TaskPriority = z.infer<typeof priority>;
export type ReviewOutcome = z.infer<typeof outcome>;

export type BoardColumn = z.infer<typeof boardColumn>;
export interface ColumnLabels { en: string; ru: string }

export interface BoardStatuses {
  columns: BoardColumn[];
  version: string;
  inherited: boolean;
  defaults: (BoardColumn & { labels: ColumnLabels })[];
  icons: string[];
}

export interface BoardColumnImpact {
  column_id: string;
  status: TaskStatus;
  count: number;
  target_column_ids: string[];
}

export interface Project {
  id: string;
  name: string;
  archived: boolean;
}

export interface Agent {
  id: string;
  name: string;
  project_ids: string[];
}

export interface IdentityName extends Principal {
  name: string;
}

export interface Person extends IdentityName {
  role: 'admin' | 'human';
}

export type ProjectIdentity = IdentityName & { owner: Person | null };

export interface ProjectAccess {
  owner: Person;
  participants: ProjectIdentity[];
  authors: ProjectIdentity[];
  capabilities: {
    manage_members: boolean;
    manage_board: boolean;
    rename_project: boolean;
    archive_project: boolean;
    archive_tasks: boolean;
    approve_tasks: boolean;
    edit_protected_terms: boolean;
    assign_tasks: boolean;
  };
}

export interface ManagedAgent extends Agent {
  owner: Person;
  grant_mode: 'selected' | 'all';
  selected_project_ids: string[];
  enrolled: boolean;
}

export interface AgentConnection {
  id: string;
  agent_id: string;
  created_at: string;
  revoked_at: string | null;
}

export interface AuthStatus {
  auth_enabled: boolean;
}

export interface Identity extends Principal, AuthStatus {
  name: string;
}

export interface Settings extends AuthStatus {
  timezone: string;
  max_file_bytes: number;
}

export interface Task {
  id: string;
  project_id: string;
  number: number;
  title: string;
  description: string;
  status: TaskStatus;
  column_id: string;
  priority: TaskPriority;
  assignee_id: string | null;
  due_at: string | null;
  archived: boolean;
  version: number;
  created_by: Principal;
  created_at: string;
  updated_at: string;
}

export interface Criterion {
  id: string;
  text: string;
}

export interface TaskTerms {
  revision: number;
  criteria: Criterion[];
  out_of_scope: string;
  locked_by_admin: boolean;
}

export interface TaskWithTerms {
  task: Task;
  terms: TaskTerms;
}

export interface ReviewResult extends z.infer<typeof reviewResult> {
  text: string;
}

export interface ReviewSnapshot {
  transition_id: string;
  terms_revision: number;
  out_of_scope: string;
  author: Principal;
  created_at: string;
  results: ReviewResult[];
}

export interface Transition {
  id: string;
  task_id: string;
  from_status: TaskStatus | null;
  to_status: TaskStatus;
  from_column_id: string | null;
  to_column_id: string;
  from_column_label: ColumnLabels | null;
  to_column_label: ColumnLabels;
  author: Principal;
  created_at: string;
  seq: number;
  review: ReviewSnapshot | null;
}

export interface Handoff {
  id: string;
  task_id: string;
  author: Principal;
  created_at: string;
  done: string;
  checked: string;
  next_step: string;
  remaining: string;
  location_note: string | null;
}

export interface CodeRef {
  id: string;
  task_id: string;
  author: Principal;
  created_at: string;
  repo: string;
  branch: string | null;
  worktree: string | null;
  commit: string | null;
  change_url: string | null;
}

export interface TaskDetails extends TaskWithTerms {
  files: FileInfo[];
  latest_review: ReviewSnapshot | null;
  latest_handoff: Handoff | null;
  code_refs: CodeRef[];
}

export interface FileInfo {
  id: string;
  project_id: string;
  name: string;
  mime_type: string;
  size_bytes: number;
  author: Principal;
  created_at: string;
}

export interface FileBlock {
  file: FileInfo;
  data_base64: string;
  next_offset: number | null;
}

export interface Comment {
  id: string;
  project_id: string;
  task_id: string;
  author: Principal;
  body: string;
  files: FileInfo[];
  created_at: string;
  seq: number;
}

export type ReminderState = 'scheduled' | 'issued' | 'cancelled';

export interface Reminder {
  id: string;
  project_id: string;
  task_id: string;
  recipient: Principal;
  author: Principal;
  text: string;
  due_at: string;
  state: ReminderState;
  created_at: string;
}

export interface TermsChangedDetails {
  added_ids: string[];
  edited_ids: string[];
  removed_ids: string[];
  out_of_scope_changed: boolean;
  revision: number;
  locked_by_admin: boolean;
}

interface InboxDetailsByKind {
  assigned: Record<string, never>;
  unassigned: Record<string, never>;
  admin_comment: Record<string, never>;
  agent_comment: Record<string, never>;
  review_requested: Record<string, never>;
  status_changed: { from_status: TaskStatus; to_status: TaskStatus };
  reminder_due: { due_at: string };
  terms_changed: TermsChangedDetails;
}

export type InboxKind = keyof InboxDetailsByKind;

interface InboxItemFields {
  id: string;
  project_id: string;
  task_id: string;
  recipient: Principal;
  source_id: string;
  created_at: string;
  ack_at: string | null;
  summary: string;
  file_ids: string[];
}

export type InboxItem = InboxItemFields & {
  [K in InboxKind]: { kind: K; details: InboxDetailsByKind[K] };
}[InboxKind];

export interface InboxAcknowledgment {
  id: string;
  ack_at: string;
}

export interface ChangeForMe {
  event_id: string;
  task_id: string;
  task_number: number;
  kind: InboxKind;
  source_id: string;
  created_at: string;
  summary: string;
}

export interface SkillInfo {
  name: string;
  version: string;
  summary: string;
}

export interface Skill {
  name: string;
  version: string;
  markdown: string;
}

export interface KeyInfo {
  id: string;
  name: string;
  owner: Principal;
  created_at: string;
  revoked_at: string | null;
}

export interface CreatedKey extends KeyInfo {
  secret: string;
}

export interface RevokedKey {
  id: string;
  revoked_at: string;
}

export interface Items<T> {
  items: T[];
}

export interface Page<T> extends Items<T> {
  next_cursor: string | null;
}

export interface OperationResults {
  identity_get: Identity;
  projects_list: Items<Project>;
  project_create: Project & { archived: false };
  project_rename: Project & { archived: false };
  board_statuses_get: BoardStatuses;
  board_statuses_set: BoardStatuses & { affected: BoardColumnImpact[] };
  board_get: Page<Task>;
  tasks_list: Page<Task>;
  task_get: TaskDetails;
  task_create: Task;
  task_update: Task;
  task_claim: Task;
  task_move: Task;
  comment_add: Comment;
  comments_list: Page<Comment>;
  history_list: Page<Transition>;
  file_upload: FileInfo;
  file_attach: FileInfo;
  file_read: FileBlock;
  reminder_set: Reminder;
  reminder_cancel: Reminder;
  reminders_list: Page<Reminder>;
  inbox_list: Page<InboxItem>;
  inbox_ack: Items<InboxAcknowledgment>;
  skills_list: Items<SkillInfo>;
  skill_get: Skill;
  task_terms_set: TaskWithTerms;
  handoff_add: Handoff;
  handoffs_list: Page<Handoff>;
  code_ref_add: CodeRef;
  code_ref_remove: { id: string };
  changes_for_me: Page<ChangeForMe>;
  project_archive: Project;
  project_access_get: ProjectAccess;
  project_member_set: ProjectAccess;
  project_owner_set: ProjectAccess;
  people_list: Items<Person>;
  person_create: { person: Person; key: CreatedKey };
  agent_create: Agent & { project_ids: [] };
  agents_list: Items<Agent>;
  agent_directory: Items<ManagedAgent>;
  agent_access_set: Agent;
  agent_connection_create: AgentConnection & { secret: string };
  agent_connections_list: Items<AgentConnection>;
  agent_connection_revoke: RevokedKey;
  task_archive: Task;
  key_create: CreatedKey;
  keys_list: Items<KeyInfo>;
  key_revoke: RevokedKey;
  settings_get: Settings;
  settings_update: Settings;
  auth_set: AuthStatus;
}

export type OperationResult<O extends Operation> = OperationResults[O];

export type ErrorCode =
  | 'validation'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'file_too_large'
  | 'gone'
  | 'storage_unavailable';

export interface OperationError {
  code: ErrorCode;
  message: string;
  details: Record<string, unknown>;
}

export type OperationResponse<O extends Operation> = { data: OperationResult<O> } | { error: OperationError };

interface BootstrapProfile {
  project_id: string;
  agent_id: string;
  mcp_url: string;
}

export type BootstrapResult = BootstrapProfile & (
  | { auth_enabled: false; headers: { 'X-Agent-Id': string }; credential_status?: never }
  | { auth_enabled: true; headers: { Authorization: string }; credential_status?: never }
  | { auth_enabled: true; headers: Record<string, never>; credential_status: 'reuse_saved' }
);

export type RecoveredAdminKey = Pick<CreatedKey, 'id' | 'secret'>;
