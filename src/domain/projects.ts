import {
  agentProfile, canManageProject, clearInvalidProjectWork, managedAgent, person, projectOwner, requireHuman, requireProjectManager,
  type AgentProfile,
} from '../authorization.js';
import { fail, id, type Context, type Handler } from '../core.js';

type ProjectRow = { id: string; name: string; archived: number };

function projectInfo({ id, name, archived }: ProjectRow) {
  return { id, name, archived: Boolean(archived) };
}

function getProject({ db }: Context, projectId: string): ProjectRow {
  const row = db.prepare('SELECT id, name, archived FROM projects WHERE id = ?').get(projectId);
  if (!row) fail('not_found', ['Project not found', 'Проект не найден']);
  return row as ProjectRow;
}

function grants({ db }: Context, agentId: string): string[] {
  return db.prepare('SELECT project_id FROM project_memberships WHERE agent_id = ? ORDER BY project_id')
    .all(agentId).map((row) => row.project_id as string);
}

function matchesProjectIds(actual: string[], expectedIds?: string[]): boolean {
  if (expectedIds === undefined) return true;
  const expected = new Set(expectedIds);
  return expected.size === actual.length && actual.every((projectId) => expected.has(projectId));
}

export function validateAgentGrants(ctx: Context, ownerId: string, projectIds: string[]): void {
  const hasAccess = ctx.db.prepare('SELECT 1 FROM human_project_access WHERE person_id = ? AND project_id = ?');
  for (const projectId of projectIds) {
    if (!hasAccess.get(ownerId, projectId)) fail('not_found', ['Project not found', 'Проект не найден']);
  }
}

export function registerAgent(ctx: Context, name: string, ownerId: string, mode: string, enrolled: boolean) {
  const agentId = id();
  const trimmed = name.trim();
  ctx.db.prepare("INSERT INTO principals (id, role, name, created_at) VALUES (?, 'agent', ?, ?)")
    .run(agentId, trimmed, ctx.now);
  ctx.db.prepare('UPDATE agent_profiles SET owner_id = ?, grant_mode = ?, enrolled = ? WHERE agent_id = ?')
    .run(ownerId, mode, Number(enrolled), agentId);
  return { id: agentId, name: trimmed, project_ids: [] as string[] };
}

export function replaceAgentGrants(ctx: Context, agentId: string, projectIds: string[]) {
  ctx.db.prepare('DELETE FROM project_memberships WHERE agent_id = ?').run(agentId);
  const grant = ctx.db.prepare('INSERT INTO project_memberships (agent_id, project_id) VALUES (?, ?)');
  for (const projectId of new Set(projectIds)) grant.run(agentId, projectId);
}

function externalAgent({ db }: Context, agent: AgentProfile) {
  const projectIds = db.prepare('SELECT project_id FROM participant_access WHERE principal_id = ? ORDER BY project_id')
    .all(agent.id).map(({ project_id }) => String(project_id));
  return { id: agent.id, name: agent.name, project_ids: projectIds };
}

function directoryAgent(ctx: Context, agent: AgentProfile) {
  return {
    ...externalAgent(ctx, agent), owner: person(ctx, agent.owner_id), grant_mode: agent.grant_mode,
    selected_project_ids: grants(ctx, agent.id), enrolled: Boolean(agent.enrolled),
  };
}

function managedAgents({ db, actor }: Context): AgentProfile[] {
  return db.prepare(`
    SELECT p.id, p.name, a.owner_id, a.grant_mode, a.enrolled
    FROM agent_profiles a JOIN principals p ON p.id = a.agent_id
    WHERE ? = 'admin' OR a.owner_id = ?
    ORDER BY p.name, p.id
  `).all(actor.role, actor.id) as AgentProfile[];
}

function projectDirectory(ctx: Context, projectId: string) {
  const owner = projectOwner(ctx, projectId);
  const managing = canManageProject(ctx, projectId);
  const identity = `
    SELECT p.id, p.role, p.name, h.id AS owner_id, h.name AS owner_name, h.role AS owner_role
    FROM principals p
    LEFT JOIN agent_profiles a ON a.agent_id = p.id
    LEFT JOIN principals h ON h.id = a.owner_id
  `;
  const withOwner = ({ owner_id, owner_name, owner_role, ...row }: Record<string, unknown>) => ({
    ...row, owner: owner_id ? { id: owner_id, name: owner_name, role: owner_role } : null,
  });
  const participants = ctx.db.prepare(`
    ${identity}
    JOIN participant_access v ON v.principal_id = p.id
    WHERE v.project_id = ? ORDER BY p.name, p.id
  `).all(projectId).map(withOwner);
  const authors = ctx.db.prepare(`
    ${identity}
    WHERE p.id IN (
      SELECT created_by_id FROM tasks WHERE project_id = ?
      UNION SELECT assignee_id FROM tasks WHERE project_id = ?
      UNION SELECT author_id FROM comments WHERE project_id = ?
      UNION SELECT author_id FROM files WHERE project_id = ? AND task_id IS NOT NULL
      UNION SELECT t.author_id FROM task_transitions t JOIN tasks k ON k.id = t.task_id WHERE k.project_id = ?
      UNION SELECT t.author_id FROM task_terms t JOIN tasks k ON k.id = t.task_id WHERE k.project_id = ?
      UNION SELECT h.author_id FROM handoffs h JOIN tasks k ON k.id = h.task_id WHERE k.project_id = ?
      UNION SELECT r.author_id FROM code_refs r JOIN tasks k ON k.id = r.task_id WHERE k.project_id = ?
    ) ORDER BY p.name, p.id
  `).all(projectId, projectId, projectId, projectId, projectId, projectId, projectId, projectId).map(withOwner);
  return {
    owner, participants, authors, capabilities: {
      manage_members: managing, manage_board: managing, rename_project: managing,
      archive_project: managing, archive_tasks: managing, approve_tasks: managing,
      edit_protected_terms: managing, assign_tasks: true,
    },
  };
}

export const handlers: Record<string, Handler> = {
  projects_list({ db, actor }, { include_archived }) {
    const rows = db.prepare(`
      SELECT p.id, p.name, p.archived FROM projects p
      JOIN participant_access a ON a.project_id = p.id
      WHERE (p.archived = 0 OR ?) AND a.principal_id = ? ORDER BY p.name, p.id
    `).all(Number(Boolean(include_archived)), actor.id) as ProjectRow[];
    return { items: rows.map(projectInfo) };
  },

  project_create(ctx, { name }) {
    const { db, actor, now } = ctx;
    const projectId = id();
    const trimmedName = name.trim();
    db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(projectId, trimmedName, now);
    const ownerId = actor.role === 'agent' ? agentProfile(ctx, actor.id)!.owner_id : actor.id;
    db.prepare('UPDATE project_owners SET person_id = ? WHERE project_id = ?').run(ownerId, projectId);
    if (actor.role === 'agent') {
      db.prepare('INSERT INTO project_memberships (agent_id, project_id) VALUES (?, ?)').run(actor.id, projectId);
    }
    return { id: projectId, name: trimmedName, archived: false };
  },

  project_rename(ctx, { project_id, name }) {
    const project = getProject(ctx, project_id);
    if (project.archived) fail('conflict', ['Project is archived', 'Проект находится в архиве']);
    const trimmedName = name.trim();
    if (project.name !== trimmedName) ctx.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(trimmedName, project_id);
    return { id: project.id, name: trimmedName, archived: false };
  },

  project_archive(ctx, { project_id, archived }) {
    requireProjectManager(ctx, project_id);
    const project = getProject(ctx, project_id);
    if (Boolean(project.archived) === archived) return projectInfo(project);
    ctx.db.prepare('UPDATE projects SET archived = ? WHERE id = ?').run(Number(archived), project_id);
    if (!archived) clearInvalidProjectWork(ctx, project_id);
    return { id: project.id, name: project.name, archived };
  },

  project_access_get: (ctx, { project_id }) => projectDirectory(ctx, project_id),

  project_member_set(ctx, { project_id, person_id, enabled }) {
    requireProjectManager(ctx, project_id);
    const member = person(ctx, person_id);
    if (member.role === 'admin' || member.id === projectOwner(ctx, project_id).id) {
      fail('conflict', ['The administrator or project owner has inherent access', 'Администратор и владелец имеют постоянный доступ']);
    }
    if (enabled) {
      ctx.db.prepare('INSERT OR IGNORE INTO project_people (project_id, person_id) VALUES (?, ?)').run(project_id, member.id);
    } else {
      const removed = ctx.db.prepare('DELETE FROM project_people WHERE project_id = ? AND person_id = ?').run(project_id, member.id);
      if (removed.changes) {
        ctx.db.prepare(`
          DELETE FROM project_memberships WHERE project_id = ? AND agent_id IN (
            SELECT agent_id FROM agent_profiles WHERE owner_id = ?
          )
        `).run(project_id, member.id);
        clearInvalidProjectWork(ctx, project_id, member.id);
      }
    }
    return projectDirectory(ctx, project_id);
  },

  project_owner_set(ctx, { project_id, person_id }) {
    requireProjectManager(ctx, project_id);
    const next = person(ctx, person_id);
    const former = projectOwner(ctx, project_id);
    if (former.id !== next.id) {
      // Preserve the former owner's participation on transfer.
      if (former.role !== 'admin') {
        ctx.db.prepare('INSERT OR IGNORE INTO project_people (project_id, person_id) VALUES (?, ?)').run(project_id, former.id);
      }
      ctx.db.prepare('UPDATE project_owners SET person_id = ? WHERE project_id = ?').run(next.id, project_id);
      ctx.db.prepare('DELETE FROM project_people WHERE project_id = ? AND person_id = ?').run(project_id, next.id);
    }
    return projectDirectory(ctx, project_id);
  },

  agent_create(ctx, { name, owner_id }) {
    requireHuman(ctx);
    const owner = person(ctx, owner_id ?? ctx.actor.id);
    return registerAgent(ctx, name, owner.id, 'selected', true);
  },

  agents_list(ctx) {
    requireHuman(ctx);
    return { items: managedAgents(ctx).filter((agent) => agent.enrolled).map((agent) => externalAgent(ctx, agent)) };
  },

  agent_directory(ctx) {
    requireHuman(ctx);
    return { items: managedAgents(ctx).map((agent) => directoryAgent(ctx, agent)) };
  },

  agent_access_set(ctx, { agent_id, project_ids, expected_project_ids, expected_effective_project_ids, grant_mode, expected_grant_mode }) {
    requireHuman(ctx);
    const agent = managedAgent(ctx, agent_id);
    const current = grants(ctx, agent.id);
    const previousAccess = externalAgent(ctx, agent).project_ids;
    const comparedProjectIds = grant_mode === undefined && expected_grant_mode === undefined ? previousAccess : current;
    if (!matchesProjectIds(comparedProjectIds, expected_project_ids) ||
        !matchesProjectIds(previousAccess, expected_effective_project_ids)) {
      fail('conflict', ['The agent’s project access has already changed', 'Доступ агента к проектам уже изменён']);
    }
    if (expected_grant_mode !== undefined && expected_grant_mode !== agent.grant_mode) {
      fail('conflict', ['The agent’s grant mode has already changed', 'Режим доступа агента уже изменён']);
    }
    validateAgentGrants(ctx, agent.owner_id, project_ids);
    replaceAgentGrants(ctx, agent.id, project_ids);
    const mode = grant_mode ?? 'selected';
    ctx.db.prepare('UPDATE agent_profiles SET grant_mode = ? WHERE agent_id = ?').run(mode, agent.id);
    const updated = externalAgent(ctx, agent);
    const stillAccessible = new Set(updated.project_ids);
    for (const projectId of previousAccess) {
      if (!stillAccessible.has(projectId)) clearInvalidProjectWork(ctx, projectId);
    }
    return updated;
  },
};
