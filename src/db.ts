import { DatabaseSync } from 'node:sqlite';
import { id } from './core.js';

const migrations = [
  `
    CREATE TABLE principals (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('admin', 'agent')),
      name TEXT NOT NULL,
      ref TEXT UNIQUE CHECK (length(ref) BETWEEN 1 AND 64 AND ref NOT GLOB '*[^a-z0-9-]*'),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX singleton_admin ON principals(role) WHERE role = 'admin';

    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      ref TEXT UNIQUE CHECK (length(ref) BETWEEN 1 AND 64 AND ref NOT GLOB '*[^a-z0-9-]*'),
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE project_memberships (
      agent_id TEXT NOT NULL REFERENCES principals(id),
      project_id TEXT NOT NULL REFERENCES projects(id),
      PRIMARY KEY (agent_id, project_id)
    ) STRICT;
    CREATE INDEX memberships_by_project ON project_memberships(project_id, agent_id);

    CREATE TABLE settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      timezone TEXT NOT NULL DEFAULT 'UTC',
      max_file_bytes INTEGER NOT NULL DEFAULT 10485760 CHECK (max_file_bytes > 0),
      auth_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auth_enabled IN (0, 1))
    ) STRICT;
    INSERT INTO settings (id) VALUES (1);

    CREATE TABLE api_keys (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES principals(id),
      name TEXT NOT NULL,
      secret_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      UNIQUE (id, owner_id)
    ) STRICT;
    CREATE INDEX keys_by_owner ON api_keys(owner_id, revoked_at);

    CREATE TABLE browser_sessions (
      token_hash TEXT PRIMARY KEY,
      key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX sessions_by_key ON browser_sessions(key_id);
    CREATE INDEX sessions_by_expiration ON browser_sessions(expires_at);

    CREATE TABLE bootstrap_keys (
      project_id TEXT NOT NULL REFERENCES projects(id),
      agent_id TEXT NOT NULL REFERENCES principals(id),
      key_id TEXT NOT NULL UNIQUE,
      PRIMARY KEY (project_id, agent_id),
      FOREIGN KEY (key_id, agent_id) REFERENCES api_keys(id, owner_id)
    ) STRICT;

    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      number INTEGER NOT NULL CHECK (number > 0),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'review', 'done')),
      priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
      assignee_id TEXT REFERENCES principals(id),
      due_at TEXT,
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
      created_by_id TEXT NOT NULL REFERENCES principals(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (project_id, number),
      UNIQUE (id, project_id)
    ) STRICT;
    CREATE INDEX tasks_by_status ON tasks(project_id, status, archived, number);
    CREATE INDEX tasks_by_assignee ON tasks(project_id, assignee_id, archived);

    CREATE TABLE task_terms (
      task_id TEXT NOT NULL REFERENCES tasks(id),
      revision INTEGER NOT NULL CHECK (revision > 0),
      criteria_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(criteria_json) AND json_type(criteria_json) = 'array'),
      out_of_scope TEXT NOT NULL DEFAULT '',
      author_id TEXT NOT NULL REFERENCES principals(id),
      created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, revision)
    ) STRICT;

    CREATE TABLE task_transitions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      from_status TEXT CHECK (from_status IN ('todo', 'in_progress', 'review', 'done')),
      to_status TEXT NOT NULL CHECK (to_status IN ('todo', 'in_progress', 'review', 'done')),
      author_id TEXT NOT NULL REFERENCES principals(id),
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE comments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT NOT NULL,
      author_id TEXT NOT NULL REFERENCES principals(id),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (id, task_id, project_id),
      FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id)
    ) STRICT;

    CREATE TABLE files (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT,
      comment_id TEXT CHECK (comment_id IS NULL OR task_id IS NOT NULL),
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK (size_bytes = length(data)),
      author_id TEXT NOT NULL REFERENCES principals(id),
      created_at TEXT NOT NULL,
      data BLOB NOT NULL,
      FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id),
      FOREIGN KEY (comment_id, task_id, project_id) REFERENCES comments(id, task_id, project_id)
    ) STRICT;
    CREATE INDEX files_by_task ON files(task_id, comment_id);
    CREATE INDEX files_by_comment ON files(comment_id);
    CREATE INDEX drafts_by_age ON files(created_at) WHERE task_id IS NULL;

    CREATE TABLE reminders (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL REFERENCES principals(id),
      author_id TEXT NOT NULL REFERENCES principals(id),
      text TEXT NOT NULL,
      due_at TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'scheduled' CHECK (state IN ('scheduled', 'issued', 'cancelled')),
      created_at TEXT NOT NULL,
      FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id)
    ) STRICT;
    CREATE INDEX reminders_due ON reminders(project_id, recipient_id, due_at) WHERE state = 'scheduled';
    CREATE INDEX reminders_by_task ON reminders(task_id, created_at, id);

    CREATE TABLE inbox_events (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL REFERENCES principals(id),
      kind TEXT NOT NULL CHECK (kind IN (
        'assigned', 'unassigned', 'terms_changed', 'admin_comment', 'agent_comment',
        'review_requested', 'status_changed', 'reminder_due'
      )),
      source_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      ack_at TEXT,
      summary TEXT NOT NULL,
      file_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(file_ids_json) AND json_type(file_ids_json) = 'array'),
      details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json) AND json_type(details_json) = 'object'),
      UNIQUE (recipient_id, kind, source_id),
      FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id)
    ) STRICT;
    CREATE INDEX inbox_by_recipient ON inbox_events(project_id, recipient_id, created_at, id);
    CREATE INDEX unread_by_recipient ON inbox_events(project_id, recipient_id, created_at, id) WHERE ack_at IS NULL;

    CREATE TABLE replays (
      actor_id TEXT NOT NULL REFERENCES principals(id),
      project_id TEXT NOT NULL DEFAULT '',
      operation TEXT NOT NULL,
      request_id TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      result_json TEXT NOT NULL CHECK (json_valid(result_json)),
      created_at TEXT NOT NULL,
      PRIMARY KEY (actor_id, project_id, operation, request_id)
    ) STRICT;
    CREATE INDEX replays_by_age ON replays(created_at);
  `,
  `
    ALTER TABLE task_terms ADD COLUMN locked_by_admin INTEGER NOT NULL DEFAULT 0 CHECK (locked_by_admin IN (0, 1));
    UPDATE task_terms SET locked_by_admin = 1;

    ALTER TABLE comments ADD COLUMN seq INTEGER NOT NULL DEFAULT 1 CHECK (seq > 0);
    WITH ordered AS MATERIALIZED (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY created_at, rowid) AS seq
      FROM comments
    )
    UPDATE comments SET seq = (SELECT seq FROM ordered WHERE ordered.id = comments.id);
    CREATE UNIQUE INDEX unique_comment_seq ON comments(task_id, seq);

    ALTER TABLE task_transitions ADD COLUMN seq INTEGER NOT NULL DEFAULT 1 CHECK (seq > 0);
    WITH ordered AS MATERIALIZED (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY created_at, rowid) AS seq
      FROM task_transitions
    )
    UPDATE task_transitions SET seq = (SELECT seq FROM ordered WHERE ordered.id = task_transitions.id);
    CREATE UNIQUE INDEX unique_transition_seq ON task_transitions(task_id, seq);
    ALTER TABLE task_transitions ADD COLUMN review_json TEXT
      CHECK (review_json IS NULL OR (json_valid(review_json) AND json_type(review_json) = 'object'));

    CREATE TABLE handoffs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      author_id TEXT NOT NULL REFERENCES principals(id),
      created_at TEXT NOT NULL,
      seq INTEGER NOT NULL CHECK (seq > 0),
      done TEXT NOT NULL,
      checked TEXT NOT NULL,
      next_step TEXT NOT NULL,
      remaining TEXT NOT NULL,
      location_note TEXT,
      UNIQUE (task_id, seq)
    ) STRICT;

    CREATE TABLE code_refs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      author_id TEXT NOT NULL REFERENCES principals(id),
      created_at TEXT NOT NULL,
      repo TEXT NOT NULL,
      branch TEXT,
      worktree TEXT,
      "commit" TEXT,
      change_url TEXT
    ) STRICT;
    CREATE INDEX code_refs_by_task ON code_refs(task_id, created_at, id);
  `,
  `
    UPDATE replays
    SET result_json = json_set(replays.result_json, '$.seq', comments.seq)
    FROM comments
    WHERE replays.operation = 'comment_add'
      AND replays.project_id = comments.project_id
      AND json_type(replays.result_json, '$.seq') IS NULL
      AND json_extract(replays.result_json, '$.id') = comments.id;
  `,
  `
    ALTER TABLE settings ADD COLUMN board_columns_json TEXT
      CHECK (board_columns_json IS NULL OR (json_valid(board_columns_json) AND json_type(board_columns_json) = 'array'));
    ALTER TABLE settings ADD COLUMN board_columns_version INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE projects ADD COLUMN board_columns_json TEXT
      CHECK (board_columns_json IS NULL OR (json_valid(board_columns_json) AND json_type(board_columns_json) = 'array'));
    ALTER TABLE projects ADD COLUMN board_columns_version INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE custom_board_column_keys (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('todo', 'in_progress', 'review', 'done'))
    ) STRICT;

    -- A null column_id in pre-upgrade rows means the canonical column for status.
    ALTER TABLE tasks ADD COLUMN column_id TEXT;
    CREATE INDEX tasks_by_column ON tasks(COALESCE(column_id, status), project_id, archived, number);
    ALTER TABLE task_transitions ADD COLUMN from_column_id TEXT;
    ALTER TABLE task_transitions ADD COLUMN to_column_id TEXT;
    ALTER TABLE task_transitions ADD COLUMN from_column_label TEXT;
    ALTER TABLE task_transitions ADD COLUMN to_column_label TEXT;

    -- Use the original result, even when the task has since moved to another column.
    UPDATE replays SET result_json = json_set(result_json, '$.column_id', json_extract(result_json, '$.status'))
    WHERE operation = 'task_create' AND json_type(result_json, '$.column_id') IS NULL;
  `,
  `
    CREATE TABLE team_principals (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('admin', 'human', 'agent')),
      name TEXT NOT NULL,
      ref TEXT CHECK (length(ref) BETWEEN 1 AND 64 AND ref NOT GLOB '*[^a-z0-9-]*'),
      created_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO team_principals SELECT id, role, name, ref, created_at FROM principals;
    DROP TABLE principals;
    ALTER TABLE team_principals RENAME TO principals;
    CREATE UNIQUE INDEX singleton_admin ON principals(role) WHERE role = 'admin';

    CREATE TABLE project_owners (
      project_id TEXT PRIMARY KEY REFERENCES projects(id),
      person_id TEXT NOT NULL REFERENCES principals(id)
    ) STRICT;
    INSERT INTO project_owners SELECT id, (SELECT id FROM principals WHERE role = 'admin') FROM projects;
    CREATE TRIGGER legacy_project_owner AFTER INSERT ON projects BEGIN
      INSERT INTO project_owners VALUES (NEW.id, (SELECT id FROM principals WHERE role = 'admin'));
    END;
    CREATE TABLE project_people (
      project_id TEXT NOT NULL REFERENCES projects(id),
      person_id TEXT NOT NULL REFERENCES principals(id),
      PRIMARY KEY (project_id, person_id)
    ) STRICT;
    CREATE INDEX projects_by_person ON project_people(person_id, project_id);

    CREATE TABLE agent_profiles (
      agent_id TEXT PRIMARY KEY REFERENCES principals(id),
      owner_id TEXT NOT NULL REFERENCES principals(id),
      grant_mode TEXT NOT NULL DEFAULT 'selected' CHECK (grant_mode IN ('selected', 'all')),
      enrolled INTEGER NOT NULL DEFAULT 1 CHECK (enrolled IN (0, 1))
    ) STRICT;
    INSERT INTO agent_profiles (agent_id, owner_id)
      SELECT id, (SELECT id FROM principals WHERE role = 'admin') FROM principals WHERE role = 'agent';
    CREATE INDEX agents_by_owner ON agent_profiles(owner_id, agent_id);
    CREATE INDEX agent_refs ON principals(ref) WHERE role = 'agent' AND ref IS NOT NULL;
    CREATE TRIGGER legacy_agent_owner AFTER INSERT ON principals WHEN NEW.role = 'agent' BEGIN
      INSERT INTO agent_profiles (agent_id, owner_id)
        VALUES (NEW.id, (SELECT id FROM principals WHERE role = 'admin'));
    END;
    CREATE TABLE agent_connections (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL UNIQUE REFERENCES agent_profiles(agent_id),
      secret_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    ) STRICT;

    CREATE VIEW human_project_access AS
      SELECT pr.id AS project_id, p.id AS person_id FROM projects pr CROSS JOIN principals p WHERE p.role = 'admin'
      UNION SELECT project_id, person_id FROM project_owners
      UNION SELECT project_id, person_id FROM project_people;

    CREATE VIEW participant_access AS
      SELECT project_id, person_id AS principal_id FROM human_project_access
      UNION ALL
      SELECT h.project_id, a.agent_id FROM agent_profiles a
        JOIN human_project_access h ON h.person_id = a.owner_id
        WHERE a.enrolled = 1 AND (a.grant_mode = 'all' OR EXISTS (
          SELECT 1 FROM project_memberships g WHERE g.project_id = h.project_id AND g.agent_id = a.agent_id
        ));
  `,
];

export interface Store {
  db: DatabaseSync;
  transaction<T>(fn: () => T): T;
  close(): void;
}

export function openStore(path: string): Store {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5_000 });
  let depth = 0;

  function transaction<T>(fn: () => T): T {
    const outer = depth === 0;
    const savepoint = `store_${depth}`;
    db.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
    depth++;
    try {
      const result = fn();
      if (typeof (result as PromiseLike<unknown> | null)?.then === 'function') {
        throw new TypeError('Storage transaction callbacks must be synchronous');
      }
      db.exec(outer ? 'COMMIT' : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      if (db.isTransaction) {
        db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      }
      throw error;
    } finally {
      depth--;
    }
  }

  try {
    // Replacing principals preserves the referenced table name and all dependent rows.
    // SQLite only allows toggling FK enforcement outside the migration transaction.
    db.exec('PRAGMA foreign_keys = OFF');
    transaction(() => {
      const row = db.prepare('PRAGMA user_version').get();
      const version = Number(row?.user_version);
      if (!Number.isInteger(version) || version < 0 || version > migrations.length) {
        throw new Error(`Unsupported SQLite schema version ${version}`);
      }
      if (version === 0 && db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()) {
        throw new Error('Cannot initialize an unversioned, nonempty SQLite database');
      }
      for (let index = version; index < migrations.length; index++) {
        db.exec(migrations[index]);
        if (index === 0) {
          db.prepare("INSERT INTO principals(id, role, name, created_at) VALUES (?, 'admin', 'Local admin', ?)")
            .run(id(), new Date().toISOString());
        }
        db.exec(`PRAGMA user_version = ${index + 1}`);
      }
      if (version < migrations.length && db.prepare('PRAGMA foreign_key_check').get()) {
        throw new Error('Foreign key validation failed during migration');
      }
    });
    db.exec('PRAGMA foreign_keys = ON');
  } catch (error) {
    db.close();
    throw error;
  }

  return { db, transaction, close: () => db.close() };
}
