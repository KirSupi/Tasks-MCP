import { parseArgs } from 'node:util';
import { authEnabled, getAdmin, handlers as auth, issueKey, verifyAdminKey, verifyPersonKey } from './auth.js';
import { person, projectParticipant } from './authorization.js';
import { AppError, fail, type Context } from './core.js';
import { openStore } from './db.js';
import { handlers as projects } from './domain/projects.js';

type Command =
  | { kind: 'recover-admin' }
  | {
    kind: 'bootstrap';
    projectRef: string;
    projectName: string;
    agentRef: string;
    agentName: string;
    ownerId?: string;
    rotate: boolean;
  };

function ref(value: string | undefined, option: string): string {
  if (!value || value.length > 64 || /[^a-z0-9-]/.test(value)) {
    fail('validation', `${option} must contain 1–64 characters from [a-z0-9-]`);
  }
  return value;
}

function name(value: string | undefined, option: string): string {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 200) {
    fail('validation', `${option} must contain 1–200 characters after trimming`);
  }
  return trimmed;
}

function parseCommand([command, ...args]: string[]): Command {
  if (command !== 'bootstrap' && command !== 'recover-admin') {
    fail('validation', 'Expected trackerctl bootstrap or trackerctl recover-admin');
  }
  const commandOptions = {
    json: { type: 'boolean' },
    'project-ref': { type: 'string' },
    'project-name': { type: 'string' },
    'agent-ref': { type: 'string' },
    'agent-name': { type: 'string' },
    'rotate-agent-key': { type: 'boolean' },
    'owner-id': { type: 'string' },
  } as const;
  let parsed;
  try {
    parsed = parseArgs({ args, options: commandOptions, tokens: true });
  } catch {
    // Argument-parser errors can quote their input.
    fail('validation', 'Unknown option, unexpected argument, or missing option value');
  }
  const options = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue;
    if (command === 'recover-admin' && token.name !== 'json') {
      fail('validation', 'recover-admin accepts only --json');
    }
    if (options.has(token.name)) fail('validation', 'Options must not be repeated');
    options.add(token.name);
  }
  if (command === 'recover-admin') return { kind: command };
  const { values } = parsed;
  const ownerId = values['owner-id']?.toLowerCase();
  if (ownerId !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(ownerId)) {
    fail('validation', '--owner-id must be an account ID');
  }
  return {
    kind: command,
    projectRef: ref(values['project-ref'], '--project-ref'),
    projectName: name(values['project-name'], '--project-name'),
    agentRef: ref(values['agent-ref'], '--agent-ref'),
    agentName: name(values['agent-name'], '--agent-name'),
    ownerId,
    rotate: values['rotate-agent-key'] === true,
  };
}

function bootstrap(
  ctx: Context,
  command: Extract<Command, { kind: 'bootstrap' }>,
  enabled: boolean,
  mcpUrl: string,
) {
  const { db } = ctx;
  const project = db.prepare('SELECT id, archived FROM projects WHERE ref = ?')
    .get(command.projectRef) as { id: string; archived: number } | undefined;
  if (project && !projectParticipant(ctx, project.id, ctx.actor.id)) fail('not_found', 'Project not found');
  if (project?.archived) fail('conflict', 'The bootstrap project is archived');
  const projectId: string = project?.id ?? projects.project_create(ctx, { name: command.projectName }).id;
  if (!project) db.prepare('UPDATE projects SET ref = ? WHERE id = ?').run(command.projectRef, projectId);

  const agent = db.prepare(`
    SELECT p.id, a.grant_mode FROM principals p JOIN agent_profiles a ON a.agent_id = p.id
    WHERE p.ref = ? AND a.owner_id = ?
  `).get(command.agentRef, ctx.actor.id);
  const agentId = agent ? String(agent.id) : projects.agent_create(ctx, { name: command.agentName }).id as string;
  if (!agent) db.prepare('UPDATE principals SET ref = ? WHERE id = ?').run(command.agentRef, agentId);

  const memberships = db.prepare('SELECT project_id FROM project_memberships WHERE agent_id = ?')
    .all(agentId) as { project_id: string }[];
  const projectIds = memberships.map(({ project_id }) => project_id);
  if (!projectIds.includes(projectId)) {
    projects.agent_access_set(ctx, { agent_id: agentId, project_ids: [...projectIds, projectId], grant_mode: agent?.grant_mode });
  }

  const profile = { project_id: projectId, agent_id: agentId, mcp_url: mcpUrl, auth_enabled: enabled };
  if (!enabled) return { ...profile, headers: { 'X-Agent-Id': agentId } };

  // Names are shared across projects for this agent; only the mapped key belongs to this bootstrap.
  const activeKey = db.prepare(`
    SELECT k.id FROM bootstrap_keys AS b
    JOIN api_keys AS k ON k.id = b.key_id AND k.owner_id = b.agent_id
    WHERE b.project_id = ? AND b.agent_id = ? AND k.revoked_at IS NULL
  `).get(projectId, agentId);
  if (activeKey && !command.rotate) {
    return { ...profile, headers: {}, credential_status: 'reuse_saved' };
  }
  if (activeKey) auth.key_revoke(ctx, { key_id: activeKey.id });
  const key = issueKey(db, { id: agentId, role: 'agent' }, `bootstrap:${command.agentRef}`);
  db.prepare(`
    INSERT INTO bootstrap_keys (project_id, agent_id, key_id) VALUES (?, ?, ?)
    ON CONFLICT(project_id, agent_id) DO UPDATE SET key_id = excluded.key_id
  `).run(projectId, agentId, key.id);
  return { ...profile, headers: { Authorization: `Bearer ${key.secret}` } };
}

function recoverAdmin(ctx: Context) {
  const { db, actor } = ctx;
  const previous = db.prepare('SELECT id FROM api_keys WHERE owner_id = ? AND revoked_at IS NULL').all(actor.id);
  // Issue first so the auth module always sees at least one active admin key.
  const key = issueKey(db, actor, 'Recovered administrator key');
  for (const { id } of previous) {
    auth.key_revoke(ctx, { key_id: id });
  }
  return { id: key.id, secret: key.secret };
}

function run(args: string[], env: NodeJS.ProcessEnv) {
  const command = parseCommand(args);
  const port = env.TRACKER_PORT || '8765';
  if (command.kind === 'bootstrap' && (/[^0-9]/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    fail('validation', 'TRACKER_PORT must be a port number from 1 to 65535');
  }
  const store = openStore(env.TRACKER_DB ?? '/data/tracker.sqlite');
  try {
    return store.transaction(() => {
      const { db } = store;
      const now = new Date().toISOString();
      if (command.kind === 'recover-admin') {
        return recoverAdmin({ db, actor: getAdmin(db), now });
      }
      const enabled = authEnabled(db);
      let actor = getAdmin(db);
      if (enabled) {
        actor = env.TRACKER_PERSON_KEY !== undefined
          ? verifyPersonKey(db, env.TRACKER_PERSON_KEY)
          : verifyAdminKey(db, env.TRACKER_ADMIN_KEY ?? '');
      }
      if (command.ownerId !== undefined) {
        if (actor.role !== 'admin' && actor.id !== command.ownerId) fail('not_found', 'Person not found');
        const owner = person({ db, actor, now }, command.ownerId);
        actor = { id: owner.id, role: owner.role };
      }
      return bootstrap({ db, actor, now }, command, enabled, `http://127.0.0.1:${Number(port)}/mcp`);
    });
  } finally {
    store.close();
  }
}

try {
  process.stdout.write(`${JSON.stringify(run(process.argv.slice(2), process.env))}\n`);
} catch (error) {
  const message = error instanceof AppError
    ? `${error.code}: ${error.message}`
    : 'storage_unavailable: The tracker database operation failed';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
