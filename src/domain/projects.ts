import { fail, id, type Context, type Handler } from '../core.js';

type ProjectRow = { id: string; name: string; archived: number };
type AgentRow = { id: string; name: string };

function requireAdmin({ actor }: Context): void {
  if (actor.role !== 'admin') fail('forbidden', ['Administrator privileges are required', 'Требуются права администратора']);
}

function projectInfo({ id, name, archived }: ProjectRow) {
  return { id, name, archived: Boolean(archived) };
}

function getProject({ db }: Context, projectId: string): ProjectRow {
  const row = db.prepare('SELECT id, name, archived FROM projects WHERE id = ?').get(projectId);
  if (!row) fail('not_found', ['Project not found', 'Проект не найден']);
  return row as ProjectRow;
}

function memberships({ db }: Context, agentId: string): string[] {
  return db.prepare(`
    SELECT project_id FROM project_memberships WHERE agent_id = ? ORDER BY project_id
  `).all(agentId).map((row) => row.project_id as string);
}

function revokeAccess({ db, now }: Context, agentId: string, projectId: string): void {
  db.prepare('DELETE FROM project_memberships WHERE agent_id = ? AND project_id = ?')
    .run(agentId, projectId);
  db.prepare(`
    UPDATE reminders SET state = 'cancelled'
    WHERE project_id = ? AND recipient_id = ? AND state = 'scheduled'
  `).run(projectId, agentId);
  // Archived cards are checked for invalid assignments when restored.
  db.prepare(`
    UPDATE tasks SET assignee_id = NULL, version = version + 1, updated_at = ?
    WHERE project_id = ? AND assignee_id = ? AND archived = 0
      AND EXISTS (SELECT 1 FROM projects WHERE id = tasks.project_id AND archived = 0)
  `).run(now, projectId, agentId);
}

export const handlers: Record<string, Handler> = {
  projects_list({ db, actor }, { include_archived }) {
    const rows = db.prepare(`
      SELECT p.id, p.name, p.archived FROM projects p
      WHERE (p.archived = 0 OR ?)
        AND (? = 'admin' OR EXISTS (
          SELECT 1 FROM project_memberships m WHERE m.project_id = p.id AND m.agent_id = ?
        ))
      ORDER BY p.name, p.id
    `).all(Number(Boolean(include_archived)), actor.role, actor.id) as ProjectRow[];
    return { items: rows.map(projectInfo) };
  },

  project_create({ db, actor, now }, { name }) {
    const projectId = id();
    const trimmedName = name.trim();
    db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)')
      .run(projectId, trimmedName, now);
    if (actor.role === 'agent') {
      db.prepare('INSERT INTO project_memberships (agent_id, project_id) VALUES (?, ?)')
        .run(actor.id, projectId);
    }
    return { id: projectId, name: trimmedName, archived: false };
  },

  project_rename(ctx, { project_id, name }) {
    const project = getProject(ctx, project_id);
    const trimmedName = name.trim();
    if (project.archived) fail('conflict', ['Project is archived', 'Проект в архиве']);
    if (project.name !== trimmedName) {
      ctx.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(trimmedName, project_id);
    }
    return { id: project.id, name: trimmedName, archived: false };
  },

  project_archive(ctx, { project_id, archived }) {
    requireAdmin(ctx);
    const project = getProject(ctx, project_id);
    if (Boolean(project.archived) === archived) return projectInfo(project);
    ctx.db.prepare('UPDATE projects SET archived = ? WHERE id = ?').run(Number(archived), project_id);
    if (!archived) {
      ctx.db.prepare(`
        UPDATE tasks SET assignee_id = NULL, version = version + 1, updated_at = ?
        WHERE project_id = ? AND archived = 0 AND assignee_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM project_memberships
            WHERE project_id = tasks.project_id AND agent_id = tasks.assignee_id
          )
      `).run(ctx.now, project_id);
    }
    return { id: project.id, name: project.name, archived };
  },

  agent_create(ctx, { name }) {
    requireAdmin(ctx);
    const agentId = id();
    const trimmedName = name.trim();
    ctx.db.prepare("INSERT INTO principals (id, role, name, created_at) VALUES (?, 'agent', ?, ?)")
      .run(agentId, trimmedName, ctx.now);
    return { id: agentId, name: trimmedName, project_ids: [] };
  },

  agents_list(ctx) {
    requireAdmin(ctx);
    const agents = ctx.db.prepare("SELECT id, name FROM principals WHERE role = 'agent' ORDER BY name, id")
      .all() as AgentRow[];
    return { items: agents.map(({ id, name }) => ({ id, name, project_ids: memberships(ctx, id) })) };
  },

  agent_access_set(ctx, { agent_id, project_ids, expected_project_ids }) {
    requireAdmin(ctx);
    const { db } = ctx;
    const agent = db.prepare("SELECT id, name FROM principals WHERE id = ? AND role = 'agent'")
      .get(agent_id) as AgentRow | undefined;
    if (!agent) fail('not_found', ['Agent not found', 'Агент не найден']);

    const current = new Set(memberships(ctx, agent.id));
    if (expected_project_ids !== undefined) {
      const expected = new Set<string>(expected_project_ids);
      if (expected.size !== current.size || [...current].some((projectId) => !expected.has(projectId))) {
        fail('conflict', ['The agent’s project access has already changed', 'Доступ агента к проектам уже изменён']);
      }
    }

    const desired = new Set<string>(project_ids);
    const newProjects = [...desired].filter((projectId) => !current.has(projectId));
    const projectExists = db.prepare('SELECT 1 FROM projects WHERE id = ?');
    for (const projectId of newProjects) {
      if (!projectExists.get(projectId)) fail('not_found', ['Project not found', 'Проект не найден']);
    }

    const grant = db.prepare('INSERT INTO project_memberships (agent_id, project_id) VALUES (?, ?)');
    for (const projectId of newProjects) grant.run(agent.id, projectId);
    for (const projectId of current) {
      if (!desired.has(projectId)) revokeAccess(ctx, agent.id, projectId);
    }

    return { id: agent.id, name: agent.name, project_ids: [...desired].sort() };
  },
};
