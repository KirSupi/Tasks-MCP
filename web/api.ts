import { language, t } from "./i18n.js";

export type Project = { id: string; name: string; archived: boolean };
export type Agent = { id: string; name: string; project_ids: string[] };

export class ApiError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.details = details;
  }
}

const sessionEvents = new EventTarget();
const sessionExpired = "expired";
const sessionChangeKey = "tasks-mcp-session-change";
let actorId: string | null = null;

export function bindActor(id: string | null) {
  actorId = id;
}

function sessionChanged() {
  try {
    localStorage.setItem(sessionChangeKey, uuid());
  } catch {
    // The operation header also detects a changed cookie when storage is unavailable.
  }
}

export function onSessionExpired(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== sessionChangeKey) return;
    bindActor(null);
    listener();
  };
  sessionEvents.addEventListener(sessionExpired, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    sessionEvents.removeEventListener(sessionExpired, listener);
    window.removeEventListener("storage", onStorage);
  };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("Accept-Language", language());
  let response: Response;
  try {
    response = await fetch(`/api/v1/${path}`, { ...init, headers, credentials: "same-origin" });
  } catch {
    throw new ApiError("network", t("Could not reach the server. Check your connection and try again.", "Не удалось связаться с сервером. Проверьте подключение и повторите попытку."));
  }

  const body = await response.json().catch(() => null);
  if (body?.error) {
    throw new ApiError(body.error.code, body.error.message, body.error.details);
  }
  if (!response.ok) {
    if (response.status === 401) throw new ApiError("unauthenticated", t("Sign-in required.", "Требуется вход."));
    throw new ApiError("http_error", t(`Request failed (HTTP ${response.status}).`, `Запрос не выполнен (HTTP ${response.status}).`));
  }
  if (response.status === 204) return undefined as T;
  if (!body || typeof body !== "object" || (path.startsWith("operations/") && !("data" in body))) {
    throw new ApiError("invalid_response", t("The server returned an unexpected response.", "Сервер вернул неожиданный ответ."));
  }
  return "data" in body ? body.data : body;
}

export async function api<T = any>(name: string, input: object = {}): Promise<T> {
  const actor = actorId;
  if (!actor && name !== "identity_get") throw new ApiError("unauthenticated", t("Sign-in required.", "Требуется вход."));
  try {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (actor) headers.set("X-Tracker-Actor", actor);
    const result = await request<T>(`operations/${encodeURIComponent(name)}`, {
      method: "POST",
      headers,
      body: JSON.stringify(input),
    });
    if (actor && actor !== actorId) throw new ApiError("unauthenticated", t("Your account changed.", "Ваша учётная запись изменилась."));
    if (name === "auth_set") sessionChanged();
    return result;
  } catch (error) {
    if (actor && actor === actorId && error instanceof ApiError && error.code === "unauthenticated") {
      bindActor(null);
      sessionEvents.dispatchEvent(new Event(sessionExpired));
    }
    throw error;
  }
}

export function authStatus(): Promise<{ auth_enabled: boolean }> {
  return request("auth-status");
}

export async function sessionLogin(key: string): Promise<void> {
  await request("session", { method: "POST", headers: { Authorization: `Bearer ${key.trim()}` } });
  bindActor(null);
  sessionChanged();
}

export async function sessionLogout(): Promise<void> {
  const actor = actorId;
  if (!actor) return;
  try {
    await request("session", { method: "DELETE", headers: { "X-Tracker-Actor": actor } });
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "unauthenticated") throw error;
    bindActor(null);
    return;
  }
  bindActor(null);
  sessionChanged();
}

export function uuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function dateFormatter(timeZone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
}

let formatter = dateFormatter("UTC");

export function setTimezone(timezone: string) {
  formatter = dateFormatter(timezone);
}

function localTimestamp(date: Date) {
  const parts = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

export function toLocal(iso: string | null): string {
  return iso ? localTimestamp(new Date(iso)).slice(0, 16) : "";
}

export function fromLocal(value: string): string | null {
  if (!value) return null;
  const wallTime = Date.parse(`${value}Z`);
  if (!Number.isFinite(wallTime)) throw new ApiError("validation", t("Check the date and time.", "Проверьте дату и время."));
  // Sample both sides of a transition. Repeated times use the earlier instant;
  // skipped times are advanced by the size of the offset change.
  const day = 86_400_000;
  const wholeSeconds = Math.floor(wallTime / 1000) * 1000;
  const candidates = [wholeSeconds - day, wholeSeconds + day].map(sample => {
    const offset = Date.parse(`${localTimestamp(new Date(sample))}Z`) - sample;
    return wallTime - offset;
  }).sort((a, b) => a - b);
  const matching = candidates.find(candidate =>
    Date.parse(`${localTimestamp(new Date(candidate))}Z`) === wholeSeconds,
  );
  return new Date(matching ?? candidates[candidates.length - 1]).toISOString();
}
