import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

let tempDir: string;
let repo: typeof import('./repo');
let auth: typeof import('./auth');
let files: typeof import('./files');
let mcp: typeof import('./mcp');
let closeDatabase: typeof import('./db').closeDatabase;

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'agent-board-v1-'));
  process.env['AGENT_BOARD_DB'] = join(tempDir, 'board.db');
  repo = await import('./repo');
  auth = await import('./auth');
  files = await import('./files');
  mcp = await import('./mcp');
  closeDatabase = (await import('./db')).closeDatabase;
});

afterAll(() => {
  closeDatabase();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('shared queue fields', () => {
  it('stores target, due date and result, and filters by target', () => {
    const a = repo.createTask({ title: 'for chatgpt', target: ' ChatGPT ', due_date: '2026-12-01' });
    repo.createTask({ title: 'for anyone' });
    expect(a.target).toBe('chatgpt');
    expect(a.due_date).toBe('2026-12-01');
    expect(a.result_links).toEqual([]);
    expect(repo.listTasks({ target: 'chatgpt' }).map((t) => t.title)).toEqual(['for chatgpt']);
    expect(repo.listTasks({ target: '' }).map((t) => t.title)).toEqual(['for anyone']);
    expect(repo.listTargets()).toEqual(['chatgpt']);

    const done = repo.setResult(a.id, { result: 'shipped', links: ['https://example.com/pr/1'], agent: 'x' });
    expect(done?.result).toBe('shipped');
    expect(done?.result_links).toEqual(['https://example.com/pr/1']);
    expect(repo.listComments(a.id).some((e) => e.kind === 'result')).toBe(true);
  });

  it('validates due dates and links', () => {
    expect(repo.parseDueDate('2026-02-30')).toBe('invalid');
    expect(repo.parseDueDate('tomorrow')).toBe('invalid');
    expect(repo.parseDueDate('')).toBeNull();
    expect(repo.parseLinks(['javascript:alert(1)'])).toBeNull();
    expect(repo.parseLinks(['https://ok.example/a'])).toEqual(['https://ok.example/a']);
  });

  it('keeps attachments on disk under random names and drops them with the row', () => {
    const t = repo.createTask({ title: 'with file' });
    const stored = files.storeFile(Buffer.from('hello'));
    const att = repo.addAttachment({
      task_id: t.id,
      filename: files.cleanFilename('../../etc/passwd'),
      content_type: files.cleanContentType('text/html'),
      size: 5,
      stored_name: stored,
      uploaded_by: 'x',
    });
    expect(att.filename).toBe('passwd');
    expect(att.content_type).toBe('application/octet-stream');
    expect(files.readStoredFile(stored).toString()).toBe('hello');
    expect(repo.deleteAttachment(att.id)?.stored_name).toBe(stored);
    files.removeStoredFile(stored);
    expect(() => files.readStoredFile(stored)).toThrow();
  });
});

describe('auth rules', () => {
  it('requires the group in a groups list', () => {
    expect(auth.notAllowed({ sub: '6', groups: ['board-users'] }, 'board-users')).toBeNull();
    expect(auth.notAllowed({ sub: '6', groups: ['other'] }, 'board-users')).toMatch(/not in group/);
    expect(auth.notAllowed({ sub: '6' }, 'board-users')).toMatch(/not in group/);
    expect(auth.notAllowed({ sub: '6', groups: 'board-users' } as never, 'board-users')).toMatch(
      /not in group/,
    );
    expect(auth.notAllowed({ groups: ['board-users'] }, 'board-users')).toMatch(/subject/);
  });

  it('only redirects to local paths', () => {
    expect(auth.safeNext('/board?x=1')).toBe('/board?x=1');
    expect(auth.safeNext('//evil.example')).toBe('/');
    expect(auth.safeNext('https://evil.example')).toBe('/');
    expect(auth.safeNext('/\\evil')).toBe('/');
  });

  it('makes signed-in users act as themselves', () => {
    const web = { kind: 'web' as const, sub: '6', name: 'borgo' };
    const token = { kind: 'token' as const, sub: 'token:orchestrator', name: 'orchestrator' };
    expect(auth.actorFor(web, 'someone-else')).toBe('borgo');
    expect(auth.actorFor(token, 'claude-1')).toBe('claude-1');
    expect(auth.actorFor(token, undefined)).toBe('orchestrator');
  });

  it('is fail closed without configuration', () => {
    const c = auth.readConfig();
    expect(c.disabled).toBe(false);
    expect(auth.webProblem(c)).not.toBeNull();
    expect(auth.oauthProblem(c)).not.toBeNull();
  });
});

describe('mcp actor', () => {
  it('records an OAuth user as the actor whatever agent name is passed', async () => {
    const server = mcp.createMailboxMcpServer({
      mode: 'full',
      principal: { kind: 'oauth', sub: '6', name: 'borgo' },
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '1' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const res = (await client.callTool({
      name: 'post_task',
      arguments: { title: 'via mcp', target: 'orchestrator', agent: 'impostor' },
    })) as unknown as { structuredContent: { task: { created_by: string; target: string } } };
    expect(res.structuredContent.task.created_by).toBe('borgo');
    expect(res.structuredContent.task.target).toBe('orchestrator');
    await client.close();
    await server.close();
  });
});

describe('mcp argument names', () => {
  async function connect(mode: 'full' | 'search') {
    const server = mcp.createMailboxMcpServer({
      mode,
      principal: { kind: 'token', sub: 'token:orchestrator', name: 'orchestrator' },
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '1' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    return { server, client };
  }
  type Res = { isError?: boolean; structuredContent: Record<string, any> };

  it('accepts priority levels as strings and rejects unknown ones', async () => {
    expect(repo.parsePriority('normal')).toBe(0);
    expect(repo.parsePriority('URGENT')).toBe(2);
    expect(repo.parsePriority('3')).toBe(3);
    expect(repo.parsePriority('soon')).toBe('invalid');
    const { server, client } = await connect('full');
    const res = (await client.callTool({
      name: 'post_task',
      arguments: { title: 'prio', body: 'text', priority: 'high' },
    })) as unknown as Res;
    expect(res.structuredContent['task'].priority).toBe(1);
    expect(res.structuredContent['task'].body).toBe('text');
    const bad = (await client.callTool({
      name: 'post_task',
      arguments: { title: 'prio', priority: 'soon' },
    })) as unknown as Res;
    expect(bad.isError).toBe(true);
    await client.close();
    await server.close();
  });

  for (const mode of ['full', 'search'] as const) {
    it(`accepts id and message as deprecated aliases (${mode})`, async () => {
      const { server, client } = await connect(mode);
      const call = (name: string, args: Record<string, unknown>) =>
        (mode === 'full'
          ? client.callTool({ name, arguments: args })
          : client.callTool({ name: 'call_tool', arguments: { tool: name, args } })) as Promise<Res>;
      const t = repo.createTask({ title: `alias ${mode}` });
      const got = await call('get_task', { id: t.id });
      expect(got.isError).toBeFalsy();
      expect(got.structuredContent['task'].id).toBe(t.id);
      const upd = await call('update_task', { id: String(t.id), priority: 'urgent' });
      expect(upd.structuredContent['task'].priority).toBe(2);
      const old = await call('comment_task', { task_id: t.id, agent: 'x', message: 'old name' });
      expect(old.isError).toBeFalsy();
      const neu = await call('comment_task', { task_id: t.id, agent: 'x', body: 'new name' });
      expect(neu.isError).toBeFalsy();
      const texts = repo.listComments(t.id).map((c) => JSON.stringify(c));
      expect(texts.some((c) => c.includes('old name'))).toBe(true);
      expect(texts.some((c) => c.includes('new name'))).toBe(true);
      const missing = await call('get_task', {});
      expect(missing.isError).toBe(true);
      await client.close();
      await server.close();
    });
  }

  it('dispatches targeted todos, promotions and safe retries through MCP', async () => {
    const { server, client } = await connect('full');
    const events: { event: string; delivery_id: string; task: { id: number; target: string } }[] = [];
    vi.stubEnv('AGENT_BOARD_NOTIFY_IN_TESTS', '1');
    vi.stubEnv('AGENT_BOARD_WEBHOOK_URLS', 'https://receiver.invalid/hook');
    vi.stubEnv('AGENT_BOARD_DISCORD_BOT_TOKEN', '');
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      events.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 202 });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: { agent: 'sender', ...args } }) as Promise<Res>;
    const post = async (status: string) =>
      (await call('post_task', { title: 'dispatch', status, target: 'brain' })).structuredContent['task'].id;
    try {
      const tools = (await client.listTools()).tools;
      for (const name of ['post_task', 'handoff_task']) {
        const description = tools.find((t) => t.name === name)?.description;
        for (const target of ['orchestrator', 'clashboard', 'brain', 'side', 'chatgpt', 'alessandro']) {
          expect(description).toContain(target);
        }
      }
      const task_id = await post('todo');
      const first = await post('idea');
      const second = await post('idea');
      expect(events).toMatchObject([{ event: 'task.created', task: { id: task_id, target: 'brain' } }]);
      await call('set_task_status', { task_id: first, status: 'todo' });
      await call('handoff_task', { task_id: second, target: 'brain' });
      const retry = { task_id, target: ' Brain ' };
      await call('handoff_task', retry);
      expect(events.slice(1)).toMatchObject([first, second, task_id].map((id) => ({
        event: 'task.retargeted', task: { id, target: 'brain' },
      })));
      expect(new Set(events.map((e) => e.delivery_id)).size).toBe(4);

      // A busy receiver accepted the wake but did not yet take ownership.
      expect(repo.listTasks({ target: 'brain', status: 'todo' }).map((t) => t.id)).toContain(task_id);
      expect(repo.claimTask(task_id, 'worker').ok).toBe(true);
      expect(repo.claimTask(task_id, 'duplicate').ok).toBe(false);
      for (const status of ['claimed', 'in_progress', 'blocked'] as const) {
        if (status !== 'claimed') expect(repo.setStatus(task_id, status, 'worker').ok).toBe(true);
        const before = repo.getTask(task_id);
        expect((await call('handoff_task', { ...retry, result: 'stale' })).isError).toBe(true);
        expect(repo.getTask(task_id)).toEqual(before);
        expect(events).toHaveLength(4);
      }
      const moved = await call('handoff_task', { task_id, target: 'side' });
      expect(moved.structuredContent['task']).toMatchObject({ status: 'todo', claimed_by: null, target: 'side' });
      expect(events.slice(4)).toMatchObject([{ event: 'task.retargeted', task: { id: task_id, target: 'side' } }]);
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await client.close();
      await server.close();
    }
  });

  it('creates ideas via post_task, filters them, and transitions idea <-> todo', async () => {
    const { server, client } = await connect('full');
    const created = (await client.callTool({
      name: 'post_task',
      arguments: {
        title: 'MCP backlog idea',
        body: 'Explore later',
        status: 'idea',
        tags: 'research,ideas',
        agent: 'brain',
      },
    })) as unknown as Res;
    expect(created.isError).toBeFalsy();
    const idea = created.structuredContent['task'];
    expect(idea.status).toBe('idea');
    expect(idea.target).toBe('');

    const listed = (await client.callTool({
      name: 'list_tasks',
      arguments: { status: 'idea', q: 'MCP backlog idea' },
    })) as unknown as Res;
    expect(listed.structuredContent['tasks'].map((t: { id: number }) => t.id)).toContain(idea.id);

    const promoted = (await client.callTool({
      name: 'set_task_status',
      arguments: { task_id: idea.id, status: 'todo', agent: 'brain' },
    })) as unknown as Res;
    expect(promoted.isError).toBeFalsy();
    expect(promoted.structuredContent['task'].status).toBe('todo');

    const demoted = (await client.callTool({
      name: 'set_task_status',
      arguments: { task_id: idea.id, status: 'idea', agent: 'brain', body: 'Back to backlog' },
    })) as unknown as Res;
    expect(demoted.isError).toBeFalsy();
    expect(demoted.structuredContent['task'].status).toBe('idea');

    await client.close();
    await server.close();
  });
});
