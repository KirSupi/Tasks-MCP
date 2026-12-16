import express, { type CookieOptions, type ErrorRequestHandler, type Request, type RequestHandler } from 'express';
import { authEnabled, browserSessionLifetimeMs, getAdmin, login, logout, pruneBrowserSessions, resolveHuman } from './auth.js';
import { AppError, fail } from './core.js';
import type { openStore } from './db.js';
import { purgeExpiredDrafts } from './domain/files.js';
import { mountMcp, parseJsonBody, requireAllowedHost, requireSameOrigin } from './mcp.js';
import { logOperationError, operationError, type OperationScope } from './operation-errors.js';
import { createService } from './operations.js';
import type { Language } from './messages.js';

const sessionCookie = 'tracker_session';
const expectedActorHeader = 'X-Tracker-Actor';
const maintenanceIntervalMs = 60 * 1000;
const endpointOperations = new Map<string, OperationScope>([
  ['GET /api/v1/auth-status', 'auth_status'],
  ['POST /api/v1/session', 'session_login'],
  ['DELETE /api/v1/session', 'session_logout'],
]);

function cookieOptions(secure: boolean): CookieOptions {
  return { httpOnly: true, sameSite: 'strict', secure, path: '/' };
}

function requestLanguage(req: Request): Language {
  return req.acceptsLanguages('en', 'ru') === 'ru' ? 'ru' : 'en';
}

const handleError: ErrorRequestHandler = (error, req, res, _next) => {
  const path = req.path.toLowerCase().replace(/\/$/, '');
  const isMcp = path === '/mcp';
  const tooLarge = error.type === 'entity.too.large';
  const invalidBody = [400, 415].includes(error.status);
  const invalidMcpJson = !(error instanceof AppError) && invalidBody && !tooLarge && isMcp;
  if (!(error instanceof AppError) && (tooLarge || invalidBody)) {
    error = tooLarge
      ? new AppError('file_too_large', ['Request exceeds the size limit', 'Размер запроса превышает допустимый'])
      : new AppError('validation', ['Expected valid JSON', 'Ожидается корректный JSON']);
  }
  const { status, body } = operationError(error, isMcp ? 'en' : requestLanguage(req));
  const name: unknown = res.locals.operationName;
  const scope = name !== undefined
    ? 'http_operation'
    : endpointOperations.get(`${req.method} ${path}`) ?? (path === '/mcp' ? 'mcp' : 'http');
  logOperationError(scope, body.error.code, name);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (invalidMcpJson) {
    res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: body.error.message } });
    return;
  }
  if (status === 401 && isMcp) res.set('WWW-Authenticate', 'Bearer');
  if (!isMcp) res.vary('Accept-Language');
  res.status(status).json(body);
};

const noStore: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};

export function createApp(store: ReturnType<typeof openStore>) {
  const app = express();
  app.disable('x-powered-by');
  app.use(requireAllowedHost);
  const { execute } = createService(store);

  function browserActor(req: Request) {
    const actor = resolveHuman(store.db, req.headers.cookie);
    const expectedActor = req.get(expectedActorHeader);
    if (expectedActor !== undefined && expectedActor !== actor.id) {
      fail('unauthenticated', ['The signed-in account has changed', 'Учётная запись для этого сеанса изменилась']);
    }
    return actor;
  }

  app.get('/health/ready', noStore, (_req, res) => {
    let ready = false;
    try {
      ready = !!store.db.prepare('SELECT 1 FROM settings WHERE id = 1').get();
    } catch (error) {
      logOperationError('health_ready', operationError(error).body.error.code);
    }
    res.status(ready ? 200 : 503).json({ ready });
  });

  const api = express.Router();
  api.use(noStore, requireSameOrigin);
  api.get('/auth-status', (_req, res) => {
    res.json({ auth_enabled: authEnabled(store.db) });
  });
  api.post('/session', (req, res) => {
    const bearer = /^Bearer[ \t]+([^ \t,]+)$/i.exec(req.get('authorization') ?? '');
    if (!bearer) fail('unauthenticated', ['An administrator key is required', 'Требуется ключ администратора']);
    const token = login(store.db, bearer[1]);
    res.cookie(sessionCookie, token, { ...cookieOptions(req.secure), maxAge: browserSessionLifetimeMs });
    res.json({ data: {} });
  });
  api.delete('/session', (req, res) => {
    if (req.get(expectedActorHeader) !== undefined) browserActor(req);
    logout(store.db, req.headers.cookie);
    res.clearCookie(sessionCookie, cookieOptions(req.secure));
    res.json({ data: {} });
  });
  api.post<'/operations/:name'>('/operations/:name',
    (req, res, next) => {
      res.locals.operationName = req.params.name;
      next();
    },
    parseJsonBody(store, (req) => req.params.name === 'file_upload'),
    (req, res) => {
      const actor = browserActor(req);
      if (req.body === undefined) fail('validation', ['Expected a JSON object', 'Ожидается объект JSON']);
      res.vary('Accept-Language').json({ data: execute(actor, req.params.name, req.body, requestLanguage(req)) });
    },
  );
  api.use((_req, _res) => fail('not_found', ['Operation not found', 'Операция не найдена']));

  app.use('/api/v1', api);
  const mcp = mountMcp(app, store, execute);
  app.use(handleError);

  const timer = setInterval(() => {
    const now = Date.now();
    void mcp.expireIdleSessions(now);
    const timestamp = new Date(now).toISOString();
    try {
      pruneBrowserSessions(store.db, timestamp);
    } catch (error) {
      // Retry on the next sweep if SQLite is unavailable.
      logOperationError('prune_browser_sessions', operationError(error).body.error.code);
    }
    try {
      store.transaction(() => purgeExpiredDrafts({ db: store.db, actor: getAdmin(store.db), now: timestamp }));
    } catch (error) {
      logOperationError('http', operationError(error).body.error.code);
    }
  }, maintenanceIntervalMs);
  timer.unref();

  return Object.assign(app, {
    async close() {
      clearInterval(timer);
      await mcp.close();
    },
  });
}
