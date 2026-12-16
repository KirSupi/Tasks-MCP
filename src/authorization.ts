import { fail, type Context, type Principal } from './core.js';

export type Person = { id: string; role: 'admin' | 'human'; name: string };
export type NamedPrincipal = Principal & { name: string };
export type AgentProfile = { id: string; name: string; owner_id: string; grant_mode: 'selected' | 'all'; enrolled: number };

export function requireHuman(ctx: Context): void {
  if (ctx.actor.role === 'agent') fail('forbidden', ['This operation requires a human account', 'Для операции нужна учётная запись пользователя']);
}

export function person(ctx: Context, personId: string): Person {
  const row = ctx.db.prepare("SELECT id, role, name FROM principals WHERE id = ? AND role IN ('admin', 'human')")
    .get(personId) as Person | undefined;
  if (!row) fail('not_found', ['Person not found', 'Пользователь не найден']);
  return row;
}

export function projectOwner(ctx: Context, projectId: string): Person {
  const row = ctx.db.prepare(`
    SELECT p.id, p.role, p.name FROM project_owners o JOIN principals p ON p.id = o.person_id
    WHERE o.project_id = ?
  `).get(projectId) as Person | undefined;
  if (!row) fail('not_found', ['Project not found', 'Проект не найден']);
  return row;
}

export function canManageProject(ctx: Context, projectId: string): boolean {
  return ctx.actor.role === 'admin' || (ctx.actor.role === 'human' && projectOwner(ctx, projectId).id === ctx.actor.id);
}

export function requireProjectManager(ctx: Context, projectId: string): void {
  if (!canManageProject(ctx, projectId)) {
    fail('forbidden', ['Project owner privileges are required', 'Требуются права владельца проекта']);
  }
}

export function assertTaskAttachmentWritable(ctx: Context, task: { project_id: string; status: string }): void {
  if (task.status === 'done' && !canManageProject(ctx, task.project_id)) {
    fail('forbidden', ['Only a project manager can edit a completed task', 'Изменить завершённую задачу может только управляющий проектом']);
  }
}

export function agentProfile(ctx: Context, agentId: string) {
  return ctx.db.prepare(`
    SELECT p.id, p.name, a.owner_id, a.grant_mode, a.enrolled
    FROM agent_profiles a JOIN principals p ON p.id = a.agent_id WHERE p.id = ?
  `).get(agentId) as AgentProfile | undefined;
}

export function managedAgent(ctx: Context, agentId: string): AgentProfile {
  const agent = agentProfile(ctx, agentId);
  if (!agent || !(ctx.actor.role === 'admin' || (ctx.actor.role === 'human' && agent.owner_id === ctx.actor.id))) {
    fail('not_found', ['Agent not found', 'Агент не найден']);
  }
  return agent;
}

export function mayRenameProject(ctx: Context, projectId: string): boolean {
  if (ctx.actor.role !== 'agent') return canManageProject(ctx, projectId);
  const actor = agentProfile(ctx, ctx.actor.id);
  if (!actor) return false;
  const owner = person(ctx, actor.owner_id);
  return owner.role === 'admin' || projectOwner(ctx, projectId).id === owner.id;
}

export function projectParticipant(ctx: Context, projectId: string, principalId: string) {
  return ctx.db.prepare(`
    SELECT p.id, p.role, p.name FROM participant_access a JOIN principals p ON p.id = a.principal_id
    WHERE a.project_id = ? AND a.principal_id = ?
  `).get(projectId, principalId) as NamedPrincipal | undefined;
}

export function projectAccess(ctx: Context, projectId: string) {
  const project = ctx.db.prepare(`
    SELECT p.archived FROM projects p JOIN participant_access a ON a.project_id = p.id
    WHERE p.id = ? AND a.principal_id = ?
  `).get(projectId, ctx.actor.id);
  if (!project) fail('not_found', ['Project not found', 'Проект не найден']);
  return project;
}

export function clearInvalidProjectWork(ctx: Context, projectId: string, removedPersonId?: string): void {
  const scoped = removedPersonId !== undefined;
  const affected = scoped
    ? 'SELECT ? AS id UNION ALL SELECT agent_id FROM agent_profiles WHERE owner_id = ?'
    : 'SELECT id FROM principals';
  const invalid = `
    WITH invalid AS (
      SELECT id FROM (${affected}) WHERE id NOT IN (
        SELECT principal_id FROM participant_access WHERE project_id = ?
      )
    )
  `;
  const scope = scoped ? [removedPersonId, removedPersonId, projectId] : [projectId];
  ctx.db.prepare(`
    ${invalid}
    UPDATE reminders SET state = 'cancelled'
    WHERE project_id = ? AND state = 'scheduled' AND (
      recipient_id IN (SELECT id FROM invalid) OR author_id IN (SELECT id FROM invalid)
    )
  `).run(...scope, projectId);
  // The legacy agent-grant replacement workflow retains archived cards until restore.
  ctx.db.prepare(`
    ${invalid}
    UPDATE tasks SET assignee_id = NULL, version = version + 1, updated_at = ?
    WHERE project_id = ? AND assignee_id IN (SELECT id FROM invalid)
      AND (? OR (archived = 0 AND EXISTS (SELECT 1 FROM projects WHERE id = tasks.project_id AND archived = 0)))
  `).run(...scope, ctx.now, projectId, Number(scoped));
}
