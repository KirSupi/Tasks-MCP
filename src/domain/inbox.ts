import { fail, id, type Context, type Handler, type Principal } from "../core.js";
import { agentProfile, projectParticipant } from "../authorization.js";
import { cursorScope, emit, generatedSummary, getTask, keysetPage } from "./shared.js";

type ReminderRow = {
  id: string;
  project_id: string;
  task_id: string;
  recipient_id: string;
  recipient_role: Principal["role"];
  author_id: string;
  author_role: Principal["role"];
  text: string;
  due_at: string;
  state: "scheduled" | "issued" | "cancelled";
  created_at: string;
};

type EventRow = {
  id: string;
  project_id: string;
  task_id: string;
  task_number: number;
  recipient_id: string;
  kind: string;
  source_id: string;
  created_at: string;
  ack_at: string | null;
  summary: string;
  file_ids_json: string;
  details_json: string;
  comment_body: string | null;
};

const reminderSelect = `
  SELECT r.*, recipient.role AS recipient_role, author.role AS author_role
  FROM reminders AS r
  JOIN principals AS recipient ON recipient.id = r.recipient_id
  JOIN principals AS author ON author.id = r.author_id
`;

function reminderDto(row: ReminderRow) {
  return {
    id: row.id,
    project_id: row.project_id,
    task_id: row.task_id,
    recipient: { id: row.recipient_id, role: row.recipient_role },
    author: { id: row.author_id, role: row.author_role },
    text: row.text,
    due_at: row.due_at,
    state: row.state,
    created_at: row.created_at,
  };
}

function findReminder(ctx: Context, input: any, reminderId: string): ReminderRow {
  const row = ctx.db.prepare(`${reminderSelect} WHERE r.project_id = ? AND r.task_id = ? AND r.id = ?`)
    .get(input.project_id, input.task_id, reminderId) as ReminderRow | undefined;
  if (!row) fail("not_found", ["Reminder not found", "Напоминание не найдено"]);
  return row;
}

function checkRecipient(ctx: Context, recipient: Principal) {
  const person = ctx.db.prepare("SELECT role FROM principals WHERE id = ?").get(recipient.id);
  if (!person) fail("not_found", ["Recipient not found", "Получатель не найден"]);
  if (person.role !== recipient.role) {
    fail("validation", ["Role does not match the recipient", "Роль не соответствует получателю"], { field: "recipient" });
  }
}

function checkTimerOwner(ctx: Context, reminder: ReminderRow) {
  if (ctx.actor.role !== "admin" && reminder.author_id !== ctx.actor.id) {
    fail("forbidden", ["You can only change reminders you created", "Можно изменить только созданные вами напоминания"]);
  }
}

// The dispatcher may also call this before replaying a successful reminder_set.
export function assertReminderSetAccess(ctx: Context, input: any) {
  const task = getTask(ctx, input, true);
  const recipient: Principal = input.recipient;
  const existing = input.reminder_id ? findReminder(ctx, input, input.reminder_id) : undefined;
  if (existing) checkTimerOwner(ctx, existing);
  if (ctx.actor.role === "agent" &&
      (recipient.role !== "agent" || recipient.id !== ctx.actor.id || task.assignee_id !== ctx.actor.id)) {
    fail("forbidden", ["You can only set reminders for yourself on tasks assigned to you", "Можно ставить напоминания только себе по назначенной задаче"]);
  }
  checkRecipient(ctx, recipient);
  if (!projectParticipant(ctx, task.project_id, recipient.id)) {
    fail("not_found", ["Recipient not found in this project", "Получатель не найден в проекте"]);
  }
  return { task, existing };
}

function setReminder(ctx: Context, input: any) {
  const { task, existing } = assertReminderSetAccess(ctx, input);
  if (task.status === "done") fail("conflict", ["Task is closed", "Задача закрыта"]);
  const due = new Date(input.due_at);
  if (Number.isNaN(due.getTime())) fail("validation", ["Invalid date", "Недопустимая дата"], { field: "due_at" });
  const dueAt = due.toISOString();
  if (existing) {
    if (existing.state !== "scheduled") fail("conflict", ["Reminder has already been sent or cancelled", "Напоминание уже выдано или отменено"]);
    if (input.recipient.id !== existing.recipient_id) {
      fail("validation", ["The reminder recipient cannot be changed", "Получателя напоминания нельзя изменить"], { field: "recipient" });
    }
    ctx.db.prepare("UPDATE reminders SET text = ?, due_at = ? WHERE id = ?")
      .run(input.text, dueAt, existing.id);
    return reminderDto({ ...existing, text: input.text, due_at: dueAt });
  }

  const reminderId = id();
  ctx.db.prepare(`
    INSERT INTO reminders (id, project_id, task_id, recipient_id, author_id, text, due_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(reminderId, task.project_id, task.id, input.recipient.id, ctx.actor.id, input.text, dueAt, ctx.now);
  return reminderDto(findReminder(ctx, input, reminderId));
}

function cancelReminder(ctx: Context, input: any) {
  getTask(ctx, input, true);
  const reminder = findReminder(ctx, input, input.reminder_id);
  checkTimerOwner(ctx, reminder);
  if (reminder.state === "issued") fail("conflict", ["Reminder has already been sent", "Напоминание уже выдано"]);
  if (reminder.state === "scheduled") {
    ctx.db.prepare("UPDATE reminders SET state = 'cancelled' WHERE id = ?").run(reminder.id);
  }
  return reminderDto({ ...reminder, state: "cancelled" });
}

function listReminders(ctx: Context, input: any) {
  const task = getTask(ctx, input);
  const audience = ctx.actor.role === "admin" ? "" : ctx.actor.role === "agent"
    ? "AND r.recipient_id = ?" : "AND (r.recipient_id = ? OR r.author_id = ?)";
  const audienceIds = ctx.actor.role === "admin" ? [] : ctx.actor.role === "agent"
    ? [ctx.actor.id] : [ctx.actor.id, ctx.actor.id];
  const result = keysetPage(
    { ...input, recipient: ctx.actor.role === "admin" ? null : ctx.actor },
    cursorScope(ctx, "reminders_list"), ["string", "string"],
    (previous, limit) => ctx.db.prepare(`
      ${reminderSelect}
      WHERE r.project_id = ? AND r.task_id = ?
        ${audience}
        ${previous === null ? "" : "AND (r.created_at, r.id) > (?, ?)"}
      ORDER BY r.created_at, r.id LIMIT ?
    `).all(task.project_id, task.id, ...audienceIds,
      ...(previous ?? []), limit) as ReminderRow[],
    (row) => [row.created_at, row.id],
  );
  return { ...result, items: result.items.map(reminderDto) };
}

function materializeDue(ctx: Context, projectId: string, recipient: Principal) {
  if (!projectParticipant(ctx, projectId, recipient.id)) return;
  // Reads run inside the dispatcher's write transaction, so issuance and state change commit together.
  const batchSize = 100;
  const selectDue = ctx.db.prepare(`
    SELECT r.id, r.task_id, r.due_at, r.text
    FROM reminders AS r
    JOIN projects AS p ON p.id = r.project_id
    JOIN tasks AS t ON t.id = r.task_id AND t.project_id = r.project_id
    WHERE p.id = ? AND p.archived = 0
      AND t.archived = 0 AND t.status <> 'done'
      AND r.recipient_id = ? AND r.state = 'scheduled' AND r.due_at <= ?
    ORDER BY r.due_at, r.id
    LIMIT ?
  `);
  const markIssued = ctx.db.prepare("UPDATE reminders SET state = 'issued' WHERE id = ?");
  while (true) {
    const due = selectDue.all(projectId, recipient.id, ctx.now, batchSize) as
      Pick<ReminderRow, "id" | "task_id" | "due_at" | "text">[];
    for (const reminder of due) {
      emit(ctx, { id: reminder.task_id, project_id: projectId }, recipient, "reminder_due",
        reminder.id, reminder.text, { due_at: reminder.due_at });
      markIssued.run(reminder.id);
    }
    if (due.length < batchSize) break;
  }
}

function eventPage(ctx: Context, input: any, recipient: Principal, unreadOnly: boolean, scope: string) {
  return keysetPage(
    { ...input, recipient, unread_only: unreadOnly }, cursorScope(ctx, scope), ["string", "string"],
    (previous, limit) => {
      materializeDue(ctx, input.project_id, recipient);
      return ctx.db.prepare(`
        SELECT e.*, t.number AS task_number, c.body AS comment_body
        FROM inbox_events AS e
        JOIN tasks AS t ON t.id = e.task_id AND t.project_id = e.project_id
        LEFT JOIN comments AS c ON c.id = e.source_id AND c.task_id = e.task_id
          AND e.kind IN ('admin_comment', 'agent_comment') AND e.file_ids_json <> '[]'
        WHERE e.project_id = ? AND e.recipient_id = ?
          ${unreadOnly ? "AND e.ack_at IS NULL" : ""}
          ${previous === null ? "" : "AND (e.created_at, e.id) > (?, ?)"}
        ORDER BY e.created_at, e.id
        LIMIT ?
      `).all(input.project_id, recipient.id, ...(previous ?? []), limit) as EventRow[];
    },
    (row) => [row.created_at, row.id],
  );
}

function eventSummary(ctx: Context, row: EventRow, details = JSON.parse(row.details_json)) {
  // A comment can contain the exact text of the attachment notice. Check its
  // original body before replacing any persisted summary, including legacy ones.
  if ((row.kind === "admin_comment" || row.kind === "agent_comment") && row.comment_body?.trim() !== "") {
    return row.summary;
  }
  return generatedSummary(row.kind, details, ctx.language) ?? row.summary;
}

function listInbox(ctx: Context, input: any) {
  const recipient: Principal = input.recipient ?? ctx.actor;
  if (recipient.id !== ctx.actor.id) {
    const agent = recipient.role === "agent" ? agentProfile(ctx, recipient.id) : undefined;
    // Preserve the administrator's legacy access and add the agent owner's read-only history.
    if (!(recipient.role === "agent" && ctx.actor.role === "admin") &&
        !(ctx.actor.role === "human" && agent?.owner_id === ctx.actor.id)) {
      fail("forbidden", ["You can only read your inbox or your agent’s delivery history", "Можно читать свои входящие и историю доставки своего агента"]);
    }
  }
  if (input.recipient) checkRecipient(ctx, recipient);
  const result = eventPage(ctx, input, recipient, input.unread_only ?? true, "inbox_list");
  return {
    ...result,
    items: result.items.map((row) => {
      const details = JSON.parse(row.details_json);
      return {
        id: row.id,
        project_id: row.project_id,
        task_id: row.task_id,
        recipient,
        kind: row.kind,
        source_id: row.source_id,
        created_at: row.created_at,
        ack_at: row.ack_at,
        summary: eventSummary(ctx, row, details),
        file_ids: JSON.parse(row.file_ids_json),
        details,
      };
    }),
  };
}

function acknowledgeInbox(ctx: Context, input: any) {
  const find = ctx.db.prepare(`
    SELECT id, ack_at FROM inbox_events WHERE id = ? AND project_id = ? AND recipient_id = ?
  `);
  const items = (input.event_ids as string[]).map((eventId) => {
    const row = find.get(eventId, input.project_id, ctx.actor.id) as Pick<EventRow, "id" | "ack_at"> | undefined;
    if (!row) fail("not_found", ["Event not found", "Событие не найдено"]);
    return { id: row.id, ack_at: row.ack_at ?? ctx.now };
  });
  const update = ctx.db.prepare("UPDATE inbox_events SET ack_at = ? WHERE id = ? AND ack_at IS NULL");
  for (const item of items) update.run(item.ack_at, item.id);
  return { items };
}

function changesForMe(ctx: Context, input: any) {
  const result = eventPage(ctx, input, ctx.actor, true, "changes_for_me");
  return {
    ...result,
    items: result.items.map((row) => ({
      event_id: row.id,
      task_id: row.task_id,
      task_number: row.task_number,
      kind: row.kind,
      source_id: row.source_id,
      created_at: row.created_at,
      summary: Array.from(eventSummary(ctx, row)).slice(0, 240).join(""),
    })),
  };
}

export const handlers: Record<string, Handler> = {
  reminder_set: setReminder,
  reminder_cancel: cancelReminder,
  reminders_list: listReminders,
  inbox_list: listInbox,
  inbox_ack: acknowledgeInbox,
  changes_for_me: changesForMe,
};
