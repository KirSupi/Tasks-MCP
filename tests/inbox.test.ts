import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { getAdmin } from "../src/auth.js";
import type { Principal } from "../src/core.js";
import { openStore } from "../src/db.js";
import { createService } from "../src/operations.js";

const start = "2026-12-16T10:00:00.000Z";
const due = "2026-12-16T11:00:00.000Z";
const later = "2026-12-16T12:00:00.000Z";

function fixture(t: TestContext) {
  const store = openStore(":memory:");
  t.after(() => store.close());
  let now = start;
  const { execute } = createService(store, () => now);
  const admin = getAdmin(store.db);
  const asAdmin = (name: string, input: object) => execute(admin, name, input);
  const project = asAdmin("project_create", { name: "Inbox", request_id: randomUUID() });
  const projectId = { project_id: project.id };
  function addAgent(name: string): Principal {
    const { id } = asAdmin("agent_create", { name, request_id: randomUUID() });
    asAdmin("agent_access_set", { agent_id: id, project_ids: [project.id] });
    return { id, role: "agent" };
  }
  const agent = addAgent("Agent");
  const other = addAgent("Other");
  const task = execute(agent, "task_create", {
    ...projectId, request_id: randomUUID(), title: "Task", assignee_id: agent.id, due_at: due,
  });
  const taskId = { ...projectId, task_id: task.id };
  const asAgent = (name: string, input: object) => execute(agent, name, input);
  function setReminder(actor = agent, recipient = agent, extra = {}) {
    return execute(actor, "reminder_set", {
      ...taskId, request_id: randomUUID(), recipient, text: "Follow up", due_at: due, ...extra,
    });
  }
  return {
    db: store.db, admin, agent, other, asAdmin, asAgent, task, projectId, taskId, setReminder,
    clock: (at: string) => { now = at; },
  };
}

test("materializes a self-authored reminder once through either feed without changing the task", (t) => {
  const { agent, asAgent, task, projectId, taskId, setReminder, clock } = fixture(t);
  asAgent("task_create", {
    ...projectId, title: "Deadline only", request_id: randomUUID(), due_at: due,
  });
  const reminder = setReminder();
  assert.deepEqual(reminder, {
    id: reminder.id, ...taskId, author: agent, recipient: agent, text: "Follow up",
    due_at: due, state: "scheduled", created_at: start,
  });
  assert.deepEqual(asAgent("inbox_list", projectId).items, []);
  clock(later);
  const { items: [change] } = asAgent("changes_for_me", projectId);
  const { items } = asAgent("inbox_list", projectId);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    id: change.event_id, ...taskId, recipient: agent, kind: "reminder_due",
    source_id: reminder.id, created_at: later, ack_at: null, summary: "Follow up",
    file_ids: [], details: { due_at: due },
  });
  assert.deepEqual(change, {
    event_id: items[0].id, task_id: task.id, task_number: task.number, kind: "reminder_due",
    source_id: reminder.id, created_at: later, summary: "Follow up",
  });
  assert.equal(asAgent("reminders_list", taskId).items[0].state, "issued");
  assert.equal(asAgent("task_get", taskId).task.version, task.version);
  assert.throws(() => setReminder(agent, agent, { reminder_id: reminder.id }), { code: "conflict" });
  assert.deepEqual(asAgent("inbox_list", projectId).items, items);
});

test("normalizes a reminder's offset and issues it at the exact due instant", (t) => {
  const { agent, asAgent, projectId, setReminder, clock } = fixture(t);
  const reminder = setReminder(agent, agent, { due_at: "2026-12-16T14:00:00+03:00" });
  assert.equal(reminder.due_at, due);
  clock(due);
  const [event] = asAgent("inbox_list", projectId).items;
  assert.deepEqual(event.details, { due_at: due });
});

test("checks timer ownership, immutable recipients, and current assignment before rescheduling", (t) => {
  const { admin, agent, other, asAgent, asAdmin, task, taskId, setReminder, clock, projectId } = fixture(t);
  const mine = setReminder();
  const assignedByAdmin = setReminder(admin);
  const addressedToOther = setReminder(admin, other);
  const scheduledIds = (items: { id: string }[]) => items.map((item) => item.id).sort();
  assert.deepEqual(scheduledIds(asAgent("reminders_list", taskId).items), [mine.id, assignedByAdmin.id].sort());
  assert.deepEqual(scheduledIds(asAdmin("reminders_list", taskId).items), [mine.id, assignedByAdmin.id, addressedToOther.id].sort());
  assert.throws(() => asAgent("reminder_cancel", { ...taskId, reminder_id: assignedByAdmin.id }), { code: "forbidden" });
  assert.throws(() => setReminder(admin, other, { reminder_id: mine.id }), { code: "validation" });
  const moved = setReminder(agent, agent, { reminder_id: mine.id, text: "Updated", due_at: later });
  assert.deepEqual(moved, { ...mine, text: "Updated", due_at: later });
  asAdmin("task_update", { ...taskId, expected_version: task.version, patch: { assignee_id: other.id } });
  assert.throws(() => setReminder(), { code: "forbidden" });
  assert.throws(() => setReminder(agent, agent, { reminder_id: mine.id }), { code: "forbidden" });
  clock(later);
  const cancel = () => asAgent("reminder_cancel", { ...taskId, reminder_id: mine.id });
  const cancelled = cancel();
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual(cancel(), cancelled);
  const events = asAgent("inbox_list", projectId).items;
  assert.deepEqual(
    events.filter((event: { kind: string }) => event.kind === "reminder_due").map((event: { source_id: string }) => event.source_id),
    [assignedByAdmin.id],
  );
});

test("reminder pages read bounded rows in ID order for tied timestamps and bind the recipient", (t) => {
  const { db, admin, other, asAgent, asAdmin, taskId, setReminder } = fixture(t);
  const mine = Array.from({ length: 4 }, () => setReminder());
  const foreign = setReminder(admin, other);
  const sortedIds = mine.map((reminder) => reminder.id as string).sort();

  const prepare = db.prepare.bind(db);
  t.mock.method(db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    const all = statement.all.bind(statement);
    t.mock.method(statement, "all", (...params: Parameters<typeof all>) => {
      const rows = all(...params);
      if (rows.some((row) => Object.hasOwn(row, "recipient_role"))) assert.ok(rows.length <= 2);
      return rows;
    });
    return statement;
  });

  const input = { ...taskId, limit: 1 };
  let cursor: string | null = null;
  for (const [i, reminderId] of sortedIds.entries()) {
    const result = asAgent("reminders_list", { ...input, cursor: cursor ?? undefined });
    assert.deepEqual(result.items, [mine.find((row) => row.id === reminderId)]);
    assert.equal(typeof result.next_cursor === "string", i < sortedIds.length - 1);
    cursor = result.next_cursor;
    if (i === 0) {
      assert.throws(() => asAdmin("reminders_list", { ...input, cursor }), { code: "validation" });
    }
  }
  const first = asAdmin("reminders_list", input);
  const firstId = [...sortedIds, foreign.id].sort()[0];
  assert.deepEqual(first.items, [[...mine, foreign].find((row) => row.id === firstId)]);
});

test("acknowledges only the current recipient's whole batch and preserves the original acknowledgement", (t) => {
  const { admin, agent, asAdmin, asAgent, projectId, setReminder, clock } = fixture(t);
  setReminder();
  setReminder(admin, admin);
  clock(due);
  assert.deepEqual(asAdmin("inbox_list", { ...projectId, recipient: agent }).items, []);
  asAgent("inbox_list", projectId);
  const { items: [agentEvent] } = asAdmin("inbox_list", { ...projectId, recipient: agent });
  const { items: [adminEvent] } = asAdmin("inbox_list", projectId);
  assert.throws(() => asAgent("inbox_list", { ...projectId, recipient: admin }), { code: "forbidden" });
  assert.throws(() => asAdmin("inbox_ack", { ...projectId, event_ids: [adminEvent.id, agentEvent.id] }), { code: "not_found" });
  assert.equal(asAdmin("inbox_list", projectId).items[0].ack_at, null);
  const ack = () => asAgent("inbox_ack", { ...projectId, event_ids: [agentEvent.id] });
  assert.deepEqual(ack(), { items: [{ id: agentEvent.id, ack_at: due }] });
  assert.deepEqual(asAgent("changes_for_me", projectId).items, []);
  clock(later);
  assert.deepEqual(ack(), { items: [{ id: agentEvent.id, ack_at: due }] });
  assert.deepEqual(asAgent("inbox_list", { ...projectId, unread_only: false }).items, [
    { ...agentEvent, ack_at: due },
  ]);
});

test("orders same-time events by ID and rejects cursors for a different filter or feed", (t) => {
  const { agent, asAgent, projectId, setReminder, clock } = fixture(t);
  const longText = "x".repeat(241);
  setReminder(agent, agent, { text: longText });
  setReminder(agent, agent, { text: longText });
  clock(due);
  const first = asAgent("inbox_list", { ...projectId, limit: 1 });
  const next = asAgent("inbox_list", { ...projectId, cursor: first.next_cursor });
  assert.equal(next.items.length, 1);
  assert.equal(next.next_cursor, null);
  assert.ok(first.items[0].id < next.items[0].id);
  assert.throws(() => asAgent("inbox_list", {
    ...projectId, cursor: first.next_cursor, unread_only: false,
  }), { code: "validation" });
  assert.throws(() => asAgent("changes_for_me", { ...projectId, cursor: first.next_cursor }), { code: "validation" });
  const changes = asAgent("changes_for_me", projectId).items;
  assert.deepEqual(changes.map((event: { event_id: string }) => event.event_id), [first.items[0].id, next.items[0].id]);
  assert.equal(changes[0].summary, "x".repeat(240));
  assert.equal(first.items[0].summary, longText);
});

test("both feeds read bounded event payloads and resume after acknowledgement removes the cursor row", (t) => {
  const { db, agent, other, asAgent, task, projectId } = fixture(t);
  const eventIds = Array.from({ length: 6 }, () => randomUUID()).sort();
  const insert = db.prepare(`
    INSERT INTO inbox_events(id, project_id, task_id, recipient_id, kind, source_id, created_at, summary)
    VALUES (?, ?, ?, ?, 'assigned', ?, ?, 'Assigned')
  `);
  for (const eventId of eventIds) {
    insert.run(eventId, projectId.project_id, task.id, agent.id, randomUUID(), start);
  }
  insert.run(randomUUID(), projectId.project_id, task.id, other.id, randomUUID(), start);

  const prepare = db.prepare.bind(db);
  t.mock.method(db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    const all = statement.all.bind(statement);
    t.mock.method(statement, "all", (...params: Parameters<typeof all>) => {
      const rows = all(...params);
      if (rows.some((row) => Object.hasOwn(row, "summary"))) {
        assert.ok(rows.length <= 2, `read ${rows.length} event payloads for a one-item page`);
      }
      return rows;
    });
    return statement;
  });

  const input = { ...projectId, limit: 1 };
  let inbox = asAgent("inbox_list", input);
  let changes = asAgent("changes_for_me", input);
  for (const [index, eventId] of eventIds.entries()) {
    assert.deepEqual(inbox.items.map((row: { id: string }) => row.id), [eventId]);
    assert.deepEqual(changes.items.map((row: { event_id: string }) => row.event_id), [eventId]);
    asAgent("inbox_ack", { ...projectId, event_ids: [eventId] });
    if (index === eventIds.length - 1) break;
    assert.ok(inbox.next_cursor);
    assert.ok(changes.next_cursor);
    inbox = asAgent("inbox_list", { ...input, cursor: inbox.next_cursor });
    changes = asAgent("changes_for_me", { ...input, cursor: changes.next_cursor });
  }
  assert.equal(inbox.next_cursor, null);
  assert.equal(changes.next_cursor, null);
  const firstRead = asAgent("inbox_list", { ...input, unread_only: false });
  assert.equal(firstRead.items[0].id, eventIds[0]);
  assert.equal(firstRead.items[0].ack_at, start);
});

test("issues all due reminders in bounded batches before serving the first feed page", (t) => {
  const { db, agent, task, projectId, asAgent, clock } = fixture(t);
  const insert = db.prepare(`
    INSERT INTO reminders(id, project_id, task_id, recipient_id, author_id, text, due_at, created_at)
    VALUES (?, ?, ?, ?, ?, 'Follow up', ?, ?)
  `);
  for (let i = 0; i < 101; i++) {
    insert.run(randomUUID(), projectId.project_id, task.id, agent.id, agent.id, due, start);
  }
  const prepare = db.prepare.bind(db);
  t.mock.method(db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    const all = statement.all.bind(statement);
    t.mock.method(statement, "all", (...params: Parameters<typeof all>) => {
      const rows = all(...params);
      if (rows.some((row) => Object.hasOwn(row, "text"))) {
        assert.ok(rows.length <= 100, `read ${rows.length} reminders at once`);
      }
      return rows;
    });
    return statement;
  });

  clock(due);
  const first = asAgent("changes_for_me", { ...projectId, limit: 1 });
  assert.equal(first.items[0].kind, "reminder_due");
  assert.ok(first.next_cursor);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM reminders WHERE state = 'issued'").get()?.count, 101);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inbox_events").get()?.count, 101);
});

test("pauses materialization for archived projects and resumes after restoration", (t) => {
  const { agent, asAdmin, asAgent, projectId, taskId, setReminder, clock } = fixture(t);
  const reminder = setReminder();
  asAdmin("project_archive", { ...projectId, archived: true });
  clock(later);
  assert.deepEqual(asAdmin("inbox_list", { ...projectId, recipient: agent }).items, []);
  assert.equal(asAdmin("reminders_list", taskId).items[0].state, "scheduled");
  asAdmin("project_archive", { ...projectId, archived: false });
  assert.equal(asAgent("changes_for_me", projectId).items[0].source_id, reminder.id);
});

test("closing a task cancels its timers and blocks new or rescheduled reminders", (t) => {
  const { admin, agent, asAdmin, asAgent, projectId, task, taskId, setReminder, clock } = fixture(t);
  const reminder = setReminder();
  asAdmin("task_move", { ...taskId, expected_version: task.version, status: "done" });
  assert.equal(asAgent("reminders_list", taskId).items[0].state, "cancelled");
  assert.throws(() => setReminder(admin), { code: "conflict" });
  assert.throws(() => setReminder(admin, agent, { reminder_id: reminder.id }), { code: "conflict" });
  clock(later);
  assert.ok(asAgent("inbox_list", projectId).items.every((event: { kind: string }) => event.kind !== "reminder_due"));
});

test("revoking membership cancels pending timers and hides existing events", (t) => {
  const { admin, agent, asAdmin, asAgent, projectId, taskId, setReminder, clock } = fixture(t);
  setReminder();
  clock(due);
  const issued = asAgent("inbox_list", projectId).items[0];
  const pending = setReminder(admin, agent, { due_at: later });
  asAdmin("agent_access_set", { agent_id: agent.id, project_ids: [] });
  clock(later);
  assert.throws(() => asAgent("changes_for_me", projectId), { code: "not_found" });
  assert.throws(() => asAgent("inbox_ack", { ...projectId, event_ids: [issued.id] }), { code: "not_found" });
  assert.deepEqual(asAdmin("inbox_list", { ...projectId, recipient: agent }).items, [issued]);
  assert.equal(asAdmin("reminders_list", taskId).items.find((item: { id: string }) => item.id === pending.id).state, "cancelled");
  asAdmin("agent_access_set", { agent_id: agent.id, project_ids: [projectId.project_id] });
  assert.deepEqual(asAgent("inbox_list", projectId).items, [issued]);
});
