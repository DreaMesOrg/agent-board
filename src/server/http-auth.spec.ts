import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApiRouter } from './api';
import { reloadAuthConfig, requireApi, requireMcp } from './auth';
import { closeDatabase, db } from './db';
import { createMcpRouter } from './mcp';

const token = 't'.repeat(32);
const origin = 'https://board.example';
const cookie = 'board_session=test-session';
let server: Server;
let base: string;

beforeAll(async () => {
  vi.stubEnv('AGENT_BOARD_DB', ':memory:');
  vi.stubEnv('AGENT_BOARD_AUTH', 'on');
  vi.stubEnv('AGENT_BOARD_MCP_TOOLS', 'search');
  vi.stubEnv('AGENT_BOARD_NOTIFY_IN_TESTS', '');
  vi.stubEnv('AGENT_BOARD_API_TOKEN', token);
  vi.stubEnv('AGENT_BOARD_OAUTH_ISSUER', '');
  vi.stubEnv('AGENT_BOARD_WEB_ISSUER', 'https://issuer.example');
  vi.stubEnv('AGENT_BOARD_WEB_CLIENT_ID', 'board');
  vi.stubEnv('AGENT_BOARD_WEB_CLIENT_SECRET', 'test');
  vi.stubEnv('SESSION_KEY', 'k'.repeat(32));
  vi.stubEnv('PUBLIC_BASE_URL', origin);
  reloadAuthConfig();
  const now = Date.now();
  db()
    .prepare(
      `INSERT INTO web_sessions
    (id_hash, sub, username, csrf, created_at, expires_at, checked_at, confirmed_at)
    VALUES (?, 'user-1', 'alice', 'test-csrf', ?, ?, ?, ?)`,
    )
    .run(createHash('sha256').update('test-session').digest('hex'), now, now + 60000, now, now);
  const app = express();
  app.use('/api', requireApi(), createApiRouter());
  app.use('/mcp', requireMcp(), createMcpRouter());
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  base = 'http://127.0.0.1:' + address.port;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  vi.unstubAllEnvs();
  reloadAuthConfig();
});

it('requires a bearer on MCP even with a valid API session', async () => {
  const headers = { cookie };
  expect((await fetch(base + '/api/me', { headers })).status).toBe(200);
  expect((await fetch(base + '/mcp', { headers })).status).toBe(401);
  for (const path of ['/api/me', '/mcp']) {
    const bad = { cookie, authorization: 'Bearer ' + token.slice(1) + 'x' };
    expect((await fetch(base + path, { headers: bad })).status).toBe(401);
  }
  const bearer = { authorization: 'Bearer ' + token };
  expect((await fetch(base + '/api/me', { headers: bearer })).status).toBe(200);
  const response = await fetch(base + '/mcp', {
    method: 'POST',
    headers: {
      ...bearer,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    id: 1,
    result: { tools: expect.arrayContaining([expect.objectContaining({ name: 'call_tool' })]) },
  });
});

it('checks CSRF and origin on cookie writes and binds the actor to the session', async () => {
  const post = (extra: Record<string, string>) =>
    fetch(base + '/api/tasks', {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/json', ...extra },
      body: JSON.stringify({ title: 'session task', agent: 'bob' }),
    });
  const csrf = { 'x-xsrf-token': 'test-csrf' };
  expect((await post({})).status).toBe(403);
  expect((await post({ ...csrf, origin: 'https://other.example' })).status).toBe(403);
  const response = await post(csrf);
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ created_by: 'alice' });
});
