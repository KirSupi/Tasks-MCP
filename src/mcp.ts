import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import express, { type Express, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import { completeAgentInitialization, credentialIdentity, resolveAgent } from './auth.js';
import { agentOperations, agentSchemas, descriptions, schemas } from './contracts.js';
import { fail, type Principal } from './core.js';
import type { openStore } from './db.js';
import { logOperationError, operationError } from './operation-errors.js';
import { createService } from './operations.js';

type Store = ReturnType<typeof openStore>;
type Execute = ReturnType<typeof createService>['execute'];

const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', 'tracker']);

export const requireAllowedHost: RequestHandler = (req, _res, next) => {
  const host = req.get('host');
  // Check the raw hostname before URL normalization (which accepts shorthand IPv4 addresses).
  const authority = /^(\[[^\]]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.exec(host ?? '');
  if (req.headersDistinct.host?.length !== 1 || !authority || !localHosts.has(authority[1].toLowerCase()) ||
    !URL.canParse(`${req.protocol}://${host}`)) {
    fail('forbidden', ['Invalid Host header', 'Недопустимый заголовок Host']);
  }
  next();
};

export const requireSameOrigin: RequestHandler = (req, _res, next) => {
  const origin = req.get('origin');
  const expected = URL.parse(`${req.protocol}://${req.get('host')}`);
  if (req.get('sec-fetch-site')?.toLowerCase() === 'cross-site' ||
    (origin !== undefined && expected?.origin !== origin)) {
    fail('forbidden', ['Invalid request origin', 'Недопустимый источник запроса']);
  }
  next();
};

const jsonOverheadBytes = 1024 * 1024;
const smallJsonBody = express.json({ limit: jsonOverheadBytes });

export function parseJsonBody(store: Store, allowFileUpload: (req: Request) => boolean): RequestHandler {
  return (req, res, next) => {
    if (!allowFileUpload(req)) return smallJsonBody(req, res, next);

    const settings = store.db.prepare('SELECT max_file_bytes FROM settings WHERE id = 1').get();
    const maxFileBytes = Number(settings?.max_file_bytes);
    if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
      fail('storage_unavailable', ['Storage is unavailable', 'Хранилище недоступно']);
    }
    const limit = 4 * Math.ceil(maxFileBytes / 3) + jsonOverheadBytes;
    // The domain still checks the exact decoded byte count, including near the boundary.
    return express.json({ limit })(req, res, next);
  };
}

function jsonRpcError(code: number, message: string) {
  return { jsonrpc: '2.0', id: null, error: { code, message } };
}

const sessionIdleMs = 30 * 60 * 1000;

export function mountMcp(app: Express, store: Store, execute = createService(store).execute) {
  const tools = new Map<string, Tool>();
  for (const name of agentOperations) {
    const schema = Object.hasOwn(agentSchemas, name) ? agentSchemas[name as keyof typeof agentSchemas] : schemas[name];
    tools.set(name, {
      name,
      description: descriptions[name],
      inputSchema: z.toJSONSchema(schema, { io: 'input' }) as Tool['inputSchema'],
    });
  }

  type Session = {
    credential: string;
    transport: StreamableHTTPServerTransport;
    close: () => Promise<void>;
    lastActivity: number;
  };
  const sessions = new Map<string, Session>();
  let closing = false;

  function removeSession(id: string, session: Session) {
    sessions.delete(id);
    return session.close();
  }

  function assertAgent(headers: Parameters<typeof resolveAgent>[1], initialize = false): Principal {
    const actor = resolveAgent(store.db, headers, initialize);
    if (actor.role !== 'agent') fail('forbidden', 'MCP requires an agent account');
    return actor;
  }

  function createServer(credential: string) {
    const mcp = new Server({ name: 'tasks-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...tools.values()] }));
    mcp.setRequestHandler(CallToolRequestSchema, ({ params }, extra) => {
      let structuredContent: Record<string, unknown>;
      let isError = false;
      try {
        const actor = assertAgent(extra.requestInfo?.headers ?? {});
        if (credentialIdentity(actor) !== credential) fail('not_found', 'Session not found');
        if (!tools.has(params.name)) fail('not_found', 'Operation not found');
        structuredContent = { data: execute(actor, params.name, params.arguments ?? {}) };
      } catch (error) {
        const { body } = operationError(error);
        logOperationError('mcp_tool', body.error.code, tools.has(params.name) ? params.name : undefined);
        structuredContent = body;
        isError = true;
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
        structuredContent,
        isError,
      };
    });
    return mcp;
  }

  const parseMcpBody = parseJsonBody(store, () => true);
  app.all('/mcp', requireAllowedHost, requireSameOrigin, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'POST') return parseMcpBody(req, res, next);
    next();
  }, async (req, res) => {
    if (closing) fail('storage_unavailable', 'Storage is unavailable');
    const sessionId = req.get('mcp-session-id');
    const initializing = sessionId === undefined && req.method === 'POST' && isInitializeRequest(req.body);
    const actor = assertAgent(req.headers, initializing);
    const credential = credentialIdentity(actor);
    if (!['GET', 'POST', 'DELETE'].includes(req.method)) {
      res.set('Allow', 'GET, POST, DELETE').status(405)
        .json(jsonRpcError(-32000, 'Method not supported'));
      return;
    }
    if (req.method === 'POST' && req.body === undefined) {
      const status = req.is('application/json') === false ? 415 : 400;
      res.status(status).json(jsonRpcError(-32700, 'Expected a JSON request'));
      return;
    }
    if (sessionId !== undefined) {
      const session = sessions.get(sessionId);
      if (!session || session.credential !== credential) {
        res.status(404).json(jsonRpcError(-32001, 'Session not found'));
        return;
      }
      const now = Date.now();
      if (now - session.lastActivity >= sessionIdleMs) {
        await removeSession(sessionId, session);
        res.status(404).json(jsonRpcError(-32001, 'Session not found'));
        return;
      }
      session.lastActivity = now;
      await session.transport.handleRequest(req, res, req.body);
      return;
    }

    if (!initializing) {
      res.status(400).json(jsonRpcError(-32000, 'MCP initialization or a session ID is required'));
      return;
    }

    const mcp = createServer(credential);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        if (!closing) {
          const { db } = store;
          store.transaction(() => completeAgentInitialization({ db, actor, now: new Date().toISOString() }));
          sessions.set(id, {
            credential,
            transport,
            close: () => mcp.close(),
            lastActivity: Date.now(),
          });
        }
      },
      onsessionclosed: (id) => { sessions.delete(id); },
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } finally {
      if (!transport.sessionId || !sessions.has(transport.sessionId)) await mcp.close();
    }
  });

  return {
    async expireIdleSessions(now: number) {
      const expired: Promise<void>[] = [];
      for (const [id, session] of sessions) {
        if (now - session.lastActivity >= sessionIdleMs) expired.push(removeSession(id, session));
      }
      await Promise.allSettled(expired);
    },
    async close() {
      closing = true;
      await Promise.allSettled([...sessions].map(([id, session]) => removeSession(id, session)));
    },
  };
}
