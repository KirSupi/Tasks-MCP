import { schemas } from './contracts.js';
import { AppError } from './core.js';
import { messageIn, type Language } from './messages.js';

const statusCodes = new Map([
  ['validation', 400],
  ['unauthenticated', 401],
  ['forbidden', 403],
  ['not_found', 404],
  ['conflict', 409],
  ['file_too_large', 413],
  ['gone', 410],
  ['storage_unavailable', 503],
]);

export function operationError(error: unknown, language: Language = 'en') {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (code === 'storage_unavailable' || code === 'ERR_SQLITE_ERROR' || code === 'ERR_INVALID_STATE') {
    error = new AppError('storage_unavailable', ['Storage is unavailable', 'Хранилище недоступно']);
  }
  if (error instanceof AppError) {
    return {
      status: statusCodes.get(error.code) ?? 500,
      body: { error: { code: error.code, message: error.messageFor(language), details: error.details ?? {} } },
    };
  }
  return {
    status: 500,
    body: { error: { code: 'internal', message: messageIn(['Internal server error', 'Внутренняя ошибка сервера'], language), details: {} } },
  };
}

export type OperationScope = 'http' | 'http_operation' | 'auth_status' | 'session_login' | 'session_logout'
  | 'mcp' | 'mcp_tool' | 'health_ready' | 'prune_browser_sessions';

export function logOperationError(scope: OperationScope, code: string, name?: unknown) {
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    operation: typeof name === 'string' && Object.hasOwn(schemas, name) ? name : scope,
    code: statusCodes.has(code) ? code : 'internal',
  }));
}
