import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { apply } from '../lib/index.js';
import { recent as recentAudit } from '../lib/audit.js';
import { createFakeHost } from './harness.mjs';

// Keep audit/snapshots in a temp home so test runs never touch the real profile.
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-mcp-plugin-home-'));

const MCP_TOOLS = [
  { name: 'mcp__fake__echo', description: 'echo text back', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'mcp__fake__sum', description: 'add numbers', parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } },
  { name: 'bash', description: 'not an MCP tool' },
];

function settingsPath() {
  return join(mkdtempSync(join(tmpdir(), 'mcp-plugin-')), 'settings.json');
}

test('provisions one official client row per server and hides its tools by default', async () => {
  const host = createFakeHost({ tools: MCP_TOOLS });
  await apply(host.ctx, {
    settingsPath: settingsPath(),
    // Boot-time provisioning is the eager mode; lazy connections are the default.
    lazyConnect: false,
    servers: [{ name: 'fake', transport: 'stdio', command: process.execPath, args: ['server.mjs'] }],
  });

  const create = host.loaderCalls.find((call) => call[0] === 'create');
  assert.ok(create, 'loader.create must be called');
  assert.equal(create[1], 'dshmcp-fake');
  assert.equal(create[2].name, '@deepseek-ai/dsh-mcp-client');
  assert.equal(create[2].config.serverName, 'fake');
  assert.equal(create[2].config.transport, 'stdio');
  assert.equal(create[2].config.command, process.execPath);

  assert.deepEqual(host.restrictions.get(host.agents[0]), ['mcp__fake__echo', 'mcp__fake__sum']);

  const definition = host.registered.get('mcp');
  const servers = await definition.execute({ action: 'servers' }, { agent: host.agents[0] });
  assert.match(servers.text, /fake \[connected\]/);
  assert.match(servers.text, /tools=2/);

  const tools = await definition.execute({ action: 'tools', server: 'fake' }, { agent: host.agents[0] });
  assert.match(tools.text, /echo/);
  assert.doesNotMatch(tools.text, /bash/);

  const described = await definition.execute({ action: 'describe', server: 'fake', tool: 'sum' }, { agent: host.agents[0] });
  assert.equal(JSON.parse(described.text).inputSchema.properties.a.type, 'number');

  const search = await definition.execute({ action: 'search', query: 'echo' }, { agent: host.agents[0] });
  assert.match(search.text, /fake\/echo/);
  host.dispose();
  assert.ok(host.loaderCalls.some((call) => call[0] === 'remove' && call[1] === 'dshmcp-fake'), 'plugin unload must remove provisioned rows');
});

function fakeResponse() {
  return { status: 0, body: '', writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
}

test('API routes trust only the owner Peer on hosts that pass one, regardless of transport origin', async () => {
  const host = createFakeHost();
  await apply(host.ctx, { settingsPath: settingsPath(), servers: [] });
  const handler = host.routes.get('/api/mcp/status');
  assert.ok(handler, 'status route must be registered');
  const req = { method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3000' } };

  const denied = fakeResponse();
  await handler(req, denied, { principal: { kind: 'device' } });
  assert.equal(denied.status, 403);

  const permitted = fakeResponse();
  await handler(req, permitted, { principal: { kind: 'owner' } });
  assert.equal(permitted.status, 200);

  // rc.4 已完成准入；非回环、没有 Origin 的已认证 owner 请求不能再次被旧来源检查拦下。
  const remote = { method: 'GET', socket: { remoteAddress: '100.64.0.5' }, headers: { host: 'dsh.example:3000' } };
  const remoteDenied = fakeResponse();
  await handler(remote, remoteDenied, { principal: { kind: 'device' } });
  assert.equal(remoteDenied.status, 403);
  const remoteOwner = fakeResponse();
  await handler(remote, remoteOwner, { principal: { kind: 'owner' } });
  assert.equal(remoteOwner.status, 200);

  const post = host.routes.get('/api/mcp/prompts');
  assert.ok(post, 'prompts POST route must be registered');
  const postReq = {
    method: 'POST',
    socket: { remoteAddress: '100.64.0.5' },
    headers: { host: 'dsh.example:3000', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ server: 'fake' })); },
  };
  const postOwner = fakeResponse();
  await post(postReq, postOwner, { principal: { kind: 'owner' } });
  assert.equal(postOwner.status, 200, 'postRoute must not re-run the legacy source check');
});

test('activation narrows the per-Agent restriction and the guard follows it', async () => {
  const host = createFakeHost({ tools: MCP_TOOLS });
  await apply(host.ctx, {
    settingsPath: settingsPath(),
    servers: [{ name: 'fake', transport: 'stdio', command: process.execPath }],
  });
  const agent = host.agents[0];
  const definition = host.registered.get('mcp');

  const guard = host.guards[0];
  assert.ok(guard, 'a global guard must be registered');
  assert.match(guard({ name: 'mcp__fake__echo', agent }), /未在当前会话激活/);
  assert.equal(guard({ name: 'bash', agent }), undefined);

  const activated = await definition.execute({ action: 'activate', server: 'fake', tools: ['echo'] }, { agent });
  assert.match(activated.text, /已激活/);
  assert.deepEqual(host.restrictions.get(agent), ['mcp__fake__sum']);
  assert.equal(guard({ name: 'mcp__fake__echo', agent }), undefined);

  const status = await definition.execute({ action: 'status' }, { agent });
  assert.match(status.text, /active mcp__fake__echo/);

  // The settings page has no Agent; it still sees the session's activation.
  const panel = await definition.execute({ action: 'servers' });
  assert.match(panel.text, /active=1/);

  const deactivated = await definition.execute({ action: 'deactivate', server: 'fake' }, { agent });
  assert.match(deactivated.text, /已停用/);
  assert.deepEqual(host.restrictions.get(agent), ['mcp__fake__echo', 'mcp__fake__sum']);
  host.dispose();
});

test('lazy=false keeps every MCP tool visible and the guard inert', async () => {
  const host = createFakeHost({ tools: MCP_TOOLS });
  await apply(host.ctx, {
    settingsPath: settingsPath(),
    lazy: false,
    servers: [{ name: 'fake', transport: 'stdio', command: process.execPath }],
  });
  assert.equal(host.restrictions.get(host.agents[0]), undefined);
  const guard = host.guards[0];
  assert.equal(guard({ name: 'mcp__fake__echo', agent: host.agents[0] }), undefined);
  host.dispose();
});

test('/mcp scope moves a server between global and the current workspace', async () => {
  const host = createFakeHost({
    tools: MCP_TOOLS,
    workspaces: [{ id: 'ws-1', title: 'one', path: '/tmp/one', sessionIds: ['agent-1'] }],
  });
  await apply(host.ctx, {
    settingsPath: settingsPath(),
    servers: [
      { name: 'fake', transport: 'stdio', command: process.execPath },
      { name: 'scoped', transport: 'stdio', command: process.execPath, workspaceIds: ['ws-2'] },
    ],
  });
  const agent = host.agents[0];
  const command = host.commands.find((item) => item.name === 'mcp');

  const toGlobal = await command.handler({ rawInput: 'scope scoped global', agent });
  assert.equal(toGlobal.kind, 'success');
  const panel = await host.registered.get('mcp').execute({ action: 'servers' });
  assert.doesNotMatch(panel.text, /scoped \[.*仅限指定工作区/);

  const toHere = await command.handler({ rawInput: 'scope scoped here', agent });
  assert.equal(toHere.kind, 'success');
  assert.match(toHere.text, /ws-1/);
  const scopedRow = (await host.registered.get('mcp').execute({ action: 'servers' })).text;
  assert.match(scopedRow, /scoped .*仅限指定工作区/);

  assert.equal((await command.handler({ rawInput: 'scope nope global', agent })).kind, 'error');
  assert.equal((await command.handler({ rawInput: 'scope scoped', agent })).kind, 'error');
  host.dispose();
});

test('a workspace-scoped server is invisible to sessions outside it', async () => {
  const host = createFakeHost({ tools: MCP_TOOLS });
  await apply(host.ctx, {
    settingsPath: settingsPath(),
    servers: [
      { name: 'fake', transport: 'stdio', command: process.execPath },
      { name: 'scoped', transport: 'stdio', command: process.execPath, workspaceIds: ['ws-other'] },
    ],
  });
  const agent = host.agents[0];
  const definition = host.registered.get('mcp');

  const forAgent = await definition.execute({ action: 'servers' }, { agent });
  assert.doesNotMatch(forAgent.text, /scoped/);
  const forPanel = await definition.execute({ action: 'servers' });
  assert.match(forPanel.text, /scoped/);

  await assert.rejects(
    definition.execute({ action: 'activate', server: 'scoped' }, { agent }),
    /不属于当前工作区/,
  );
  host.dispose();
});

test('a disabled tool is listed as disabled, not activatable, not callable', async () => {
  const host = createFakeHost({ tools: MCP_TOOLS });
  await apply(host.ctx, {
    settingsPath: settingsPath(),
    servers: [{ name: 'fake', transport: 'stdio', command: process.execPath, disabledTools: ['echo'] }],
  });
  const agent = host.agents[0];
  const definition = host.registered.get('mcp');

  const tools = await definition.execute({ action: 'tools', server: 'fake' }, { agent });
  assert.match(tools.text, /sum/);
  assert.doesNotMatch(tools.text, /echo/);

  await assert.rejects(
    definition.execute({ action: 'activate', server: 'fake', tools: ['echo'] }, { agent }),
    /已被配置禁用/,
  );

  const guard = host.guards[0];
  assert.match(guard({ name: 'mcp__fake__echo', agent }), /不在当前可见范围内/);
  host.dispose();
});

test('the call route settles one call through the batch executor', async () => {
  const host = createFakeHost({ tools: MCP_TOOLS });
  await apply(host.ctx, {
    settingsPath: settingsPath(),
    servers: [{ name: 'fake', transport: 'stdio', command: process.execPath }],
  });
  const command = host.commands.find((item) => item.name === 'mcp');
  const out = await command.handler({ rawInput: 'fake call echo {"text":"hi"}' });
  assert.equal(out.kind, 'success');
  assert.match(out.text, /mcp__fake__echo/);
  host.dispose();
});

test('ttl settings come from the plugin settings file, not the patch row', async () => {
  const host = createFakeHost({ tools: MCP_TOOLS });
  const path = settingsPath();
  const cfg = { settingsPath: path, servers: [{ name: 'fake', transport: 'stdio', command: process.execPath }], maxTtlMinutes: 30 };
  await apply(host.ctx, cfg);
  const definition = host.registered.get('mcp');
  const agent = host.agents[0];

  // patch value (30) applies on a fresh install
  const first = await definition.execute({ action: 'activate', server: 'fake', ttlMinutes: 30 }, { agent });
  assert.match(first.text, /30 分钟/);

  // a number in the patch above the settings ceiling still wins until settings exist
  const patched = createFakeHost({ tools: MCP_TOOLS });
  await apply(patched.ctx, { ...cfg, maxTtlMinutes: 90 });
  const wide = await patched.registered.get('mcp').execute({ action: 'activate', server: 'fake', ttlMinutes: 80 }, { agent: patched.agents[0] });
  assert.match(wide.text, /80 分钟/);
  patched.dispose();
  host.dispose();
});

test('editing settings.json applies the ttl ceiling without a restart', async () => {
  const host = createFakeHost({ tools: MCP_TOOLS });
  const path = settingsPath();
  await apply(host.ctx, { settingsPath: path, servers: [{ name: 'fake', transport: 'stdio', command: process.execPath }] });
  const definition = host.registered.get('mcp');
  const agent = host.agents[0];

  await definition.execute({ action: 'activate', server: 'fake', ttlMinutes: 100 }, { agent }); // 默认上限 120
  // 手改文件把上限压到 60（文件可能尚未创建，直接写完整内容）
  const existing = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  writeFileSync(path, JSON.stringify({
    ...existing,
    servers: [{ name: 'fake', transport: 'stdio', command: process.execPath }],
    maxTtlMinutes: 60,
  }, null, 2));
  await assert.rejects(
    definition.execute({ action: 'activate', server: 'fake', ttlMinutes: 100 }, { agent }),
    /1 到 60/,
  );
  host.dispose();
});

test('/mcp reports servers and their tools', async () => {
  const host = createFakeHost({ tools: MCP_TOOLS });
  await apply(host.ctx, {
    settingsPath: settingsPath(),
    lazyConnect: false,
    servers: [{ name: 'fake', transport: 'stdio', command: process.execPath }],
  });
  const command = host.commands.find((item) => item.name === 'mcp');
  assert.ok(command);
  assert.match((await command.handler({ rawInput: '' })).text, /fake \[connected\]/);
  assert.match((await command.handler({ rawInput: 'fake tools' })).text, /mcp__fake__echo/);
  const called = await command.handler({ rawInput: 'fake call echo {"text":"hi"}' });
  assert.equal(called.kind, 'success');
  assert.match(called.text, /mcp__fake__echo/);
  const callEvents = recentAudit({ action: 'call' });
  assert.ok(callEvents.length > 0);
  assert.match(callEvents[0].detail, /mcp__fake__echo/);

  const agent = host.agents[0];
  const activated = await command.handler({ rawInput: 'activate fake echo', agent });
  assert.equal(activated.kind, 'success');
  assert.deepEqual(host.restrictions.get(agent), ['mcp__fake__sum']);
  assert.match((await command.handler({ rawInput: '', agent })).text, /hidden=1 active=1/);

  const deactivated = await command.handler({ rawInput: 'deactivate fake', agent });
  assert.equal(deactivated.kind, 'success');
  assert.deepEqual(host.restrictions.get(agent), ['mcp__fake__echo', 'mcp__fake__sum']);
  assert.equal((await command.handler({ rawInput: 'activate', agent })).kind, 'error');
  assert.match((await command.handler({ rawInput: 'help' })).text, /\/mcp activate <server>/);
  assert.equal((await command.handler({ rawInput: 'nope tools' })).kind, 'error');
  host.dispose();
});

test('lazy boot mounts nothing; activate connects, disable unmounts, tools stay listed from the catalogue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-lazy-'));
  const host = createFakeHost({
    onCreate: (_entry, tools) => {
      for (const tool of MCP_TOOLS) tools.set(tool.name, tool);
    },
  });
  await apply(host.ctx, {
    settingsPath: join(dir, 'settings.json'),
    catalogPath: join(dir, 'catalog.json'),
    servers: [{ name: 'fake', transport: 'stdio', command: process.execPath }],
  });

  assert.equal(host.loaderCalls.length, 0, 'lazy boot must not mount a client');
  const definition = host.registered.get('mcp');
  const agent = host.agents[0];

  assert.match((await definition.execute({ action: 'servers' }, { agent })).text, /fake \[idle\]/);
  assert.match((await definition.execute({ action: 'tools', server: 'fake' }, { agent })).text, /没有可用工具/);

  const activated = await definition.execute({ action: 'activate', server: 'fake', tools: ['echo'] }, { agent });
  assert.match(activated.text, /已激活/);
  assert.equal(host.loaderCalls.filter((call) => call[0] === 'create').length, 1);

  await definition.execute({ action: 'disable', server: 'fake' }, { agent });
  assert.equal(host.loaderCalls.filter((call) => call[0] === 'remove').length, 1);
  assert.match((await definition.execute({ action: 'servers' }, { agent })).text, /fake \[idle\]/);

  const cached = await definition.execute({ action: 'tools', server: 'fake' }, { agent });
  assert.match(cached.text, /来自上次连接的工具目录/);
  assert.match(cached.text, /echo/);
  assert.equal(JSON.parse((await definition.execute({ action: 'describe', server: 'fake', tool: 'sum' }, { agent })).text).cached, true);

  await definition.execute({ action: 'enable', server: 'fake' }, { agent });
  assert.match((await definition.execute({ action: 'servers' }, { agent })).text, /fake \[connected\]/);
  host.dispose();
});

test('autostart:true opts one server back into a boot connection', async () => {
  const host = createFakeHost({
    onCreate: (entry, tools) => {
      const name = `mcp__${entry.config.serverName}__ping`;
      tools.set(name, { name, description: 'ping' });
    },
  });
  await apply(host.ctx, {
    settingsPath: settingsPath(),
    servers: [
      { name: 'eager', transport: 'stdio', command: process.execPath, autostart: true },
      { name: 'later', transport: 'stdio', command: process.execPath },
    ],
  });
  const created = host.loaderCalls.filter((call) => call[0] === 'create').map((call) => call[1]);
  assert.deepEqual(created, ['dshmcp-eager']);
  const rows = (await host.registered.get('mcp').execute({ action: 'servers' })).text;
  assert.match(rows, /eager \[connected\]/);
  assert.match(rows, /later \[idle\]/);
  host.dispose();
});
