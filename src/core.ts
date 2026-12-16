import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { messageIn, type Language, type Message } from './messages.js';

export type Principal = { role: 'admin' | 'human' | 'agent'; id: string };

export type Context = { db: DatabaseSync; actor: Principal; now: string; language?: Language };

export type Handler = (ctx: Context, input: any) => any;

export class AppError extends Error {
  constructor(
    public readonly code: string,
    private readonly localizedMessage: Message,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(messageIn(localizedMessage));
    this.name = 'AppError';
  }

  messageFor(language: Language): string {
    return messageIn(this.localizedMessage, language);
  }
}

export function fail(code: string, message: Message, details?: Record<string, unknown>): never {
  throw new AppError(code, message, details);
}

export function id(): string {
  return randomUUID();
}
