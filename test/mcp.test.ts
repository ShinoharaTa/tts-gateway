import assert from 'node:assert/strict';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { setLogSink } from '../src/log.ts';
import { MCP_VERSION } from '../src/mcp.ts';
import { createApp, createHandler, MAX_BODY_BYTES, type App } from '../src/server.ts';
import { FakeEngine, installedModel, tempDir } from './helpers.ts';

setLogSink(() => {});

type Ctx = { port: number; app: App; stop: () => Promise<void> };

const start = async (env: Record<string, string> = {}): Promise<Ctx> => {
  const { dir, cleanup } = await tempDir();
  const server = createServer();
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const config = loadConfig({ TTS_DATA_DIR: join(dir, 'data'), TTS_CACHE_DIR: join(dir, 'cache'), FFMPEG: 'false', TTS_PORT: String(port), ...env }, () => {});
  const engine = new FakeEngine();
  const app = await createApp(config, {
    engines: deps => {
      engine.registry = deps.registry;
      engine.settings = deps.settings;
      return new Map([[engine.id, engine]]);
    },
  });
  await app.registry.add(installedModel('zen-tts', 'marine'));
  server.on('request', createHandler(app));
  return {
    port, app,
    stop: async () => {
      await new Promise<void>(r => server.close(() => r()));
      await app.close();
      await cleanup();
    },
  };
};

type Res = { status: number; headers: IncomingHttpHeaders; text: string; json: any };

const send = (c: Ctx, method: string, headers: Record<string, string>, body?: string): Promise<Res> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: c.port, method, path: '/mcp', headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode!, headers: res.headers, text, json: text ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    req.end(body);
  });

const BASE_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

/** 旧式の要求（_meta に版なし） */
const legacy = (c: Ctx, msg: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Res> =>
  send(c, 'POST', { ...BASE_HEADERS, ...headers }, JSON.stringify({ jsonrpc: '2.0', ...msg }));

const META = {
  'io.modelcontextprotocol/protocolVersion': MCP_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

/** 現行の要求。ヘッダは本文から作り、extra で上書き・消す（undefined） */
const modern = (
  c: Ctx, id: number, method: string, params: Record<string, unknown> = {}, extra: Record<string, string | undefined> = {}, meta: Record<string, unknown> = META,
): Promise<Res> => {
  const headers: Record<string, string | undefined> = {
    ...BASE_HEADERS,
    'MCP-Protocol-Version': String(meta['io.modelcontextprotocol/protocolVersion']),
    'Mcp-Method': method,
    ...(method === 'tools/call' ? { 'Mcp-Name': String(params.name) } : {}),
    ...extra,
  };
  for (const k of Object.keys(headers)) if (headers[k] === undefined) delete headers[k];
  return send(c, 'POST', headers as Record<string, string>, JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } }));
};

const call = (c: Ctx, id: number, name: string, args: unknown): Promise<Res> => modern(c, id, 'tools/call', { name, arguments: args });

test('現行: server/discover・tools/list・tools/call', async () => {
  const c = await start();
  try {
    const d = await modern(c, 1, 'server/discover');
    assert.equal(d.status, 200);
    assert.match(String(d.headers['content-type']), /^application\/json/);
    assert.equal(d.headers['mcp-session-id'], undefined);
    assert.equal(d.json.id, 1);
    assert.equal(d.json.result.resultType, 'complete');
    assert.deepEqual(d.json.result.supportedVersions, [MCP_VERSION, '2025-11-25', '2025-06-18', '2025-03-26']);
    assert.deepEqual(d.json.result.capabilities, { tools: {} });
    assert.deepEqual(d.json.result._meta['io.modelcontextprotocol/serverInfo'], { name: 'tts-gateway', version: '0.1.0' });
    assert.equal(d.json.result.ttlMs, 0);
    assert.equal(d.json.result.cacheScope, 'private');

    const l = await modern(c, 2, 'tools/list');
    assert.equal(l.status, 200);
    const tools = l.json.result.tools as { name: string; inputSchema: { type: string; additionalProperties: boolean }; annotations: { readOnlyHint: boolean } }[];
    assert.deepEqual(tools.map(t => t.name), ['normalize', 'list_dictionary']);
    for (const t of tools) {
      assert.equal(t.inputSchema.type, 'object');
      assert.equal(t.inputSchema.additionalProperties, false);
      assert.equal(t.annotations.readOnlyHint, true);
    }

    const n = await call(c, 3, 'normalize', { text: 'GitHub に push しました。', readings: [{ surface: 'push', reading: 'オス' }] });
    assert.equal(n.status, 200);
    const r = n.json.result;
    assert.equal(r.resultType, 'complete');
    assert.equal(r.isError, undefined);
    assert.equal(r.structuredContent.spoken, 'ギットハブ に オス しました。');
    assert.deepEqual(Object.keys(r.structuredContent).sort(), ['hits', 'sentences', 'spoken', 'text', 'unknownWords']);
    assert.deepEqual(r.content, [{ type: 'text', text: JSON.stringify(r.structuredContent) }]);
    // HTTP の /v1/normalize と同じ内容
    const http = c.app.synth.normalize({ text: 'GitHub に push しました。', readings: { push: 'オス' } });
    assert.deepEqual(r.structuredContent, http);

    const ld = await call(c, 4, 'list_dictionary', { kind: 'reading', query: 'github' });
    assert.equal(ld.status, 200);
    assert.ok(ld.json.result.structuredContent.entries.some((e: { surface: string }) => e.surface === 'GitHub'));
  } finally {
    await c.stop();
  }
});

test('旧式: initialize → initialized（202）→ tools/list → tools/call。initialize なし・ping', async () => {
  const c = await start();
  try {
    const i = await legacy(c, { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.equal(i.status, 200);
    assert.deepEqual(i.json, {
      jsonrpc: '2.0', id: 1,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'tts-gateway', version: '0.1.0' } },
    });
    assert.equal(i.headers['mcp-session-id'], undefined);
    // 知らない版には 2025-11-25 で応える
    const i2 = await legacy(c, { id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
    assert.equal(i2.json.result.protocolVersion, '2025-11-25');

    const n = await legacy(c, { method: 'notifications/initialized' }, { 'MCP-Protocol-Version': '2025-06-18' });
    assert.equal(n.status, 202);
    assert.equal(n.text, '');

    const h = { 'MCP-Protocol-Version': '2025-06-18', 'Mcp-Session-Id': 'ignored' };
    const l = await legacy(c, { id: 3, method: 'tools/list' }, h);
    assert.equal(l.status, 200);
    assert.equal(l.json.result.tools.length, 2);
    assert.equal(l.json.result.resultType, undefined);
    const t = await legacy(c, { id: 4, method: 'tools/call', params: { name: 'normalize', arguments: { text: 'GitHub' } } }, h);
    assert.equal(t.status, 200);
    assert.equal(t.json.result.structuredContent.spoken, 'ギットハブ');

    // initialize を経ず、ヘッダも無い
    const l2 = await legacy(c, { id: 5, method: 'tools/list' });
    assert.equal(l2.status, 200);
    assert.equal(l2.json.result.tools.length, 2);
    const p = await legacy(c, { id: 'p', method: 'ping' });
    assert.deepEqual(p.json, { jsonrpc: '2.0', id: 'p', result: {} });

    // 旧式の未知のメソッドは JSON-RPC のエラー（HTTP 200）
    const u = await legacy(c, { id: 6, method: 'resources/list' });
    assert.equal(u.status, 200);
    assert.equal(u.json.error.code, -32601);
    // 対応しない版のヘッダは 400
    const bad = await legacy(c, { id: 7, method: 'tools/list' }, { 'MCP-Protocol-Version': '1900-01-01' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, -32022);
  } finally {
    await c.stop();
  }
});

test('現行: ヘッダの不一致・欠落は -32020、未対応の版は -32022、未知のメソッドは 404', async () => {
  const c = await start();
  try {
    const m = await modern(c, 1, 'tools/list', {}, { 'Mcp-Method': 'tools/call' });
    assert.equal(m.status, 400);
    assert.equal(m.json.id, 1);
    assert.equal(m.json.error.code, -32020);
    const noName = await modern(c, 2, 'tools/call', { name: 'normalize', arguments: { text: 'a' } }, { 'Mcp-Name': undefined });
    assert.equal(noName.status, 400);
    assert.equal(noName.json.error.code, -32020);
    const wrongName = await modern(c, 3, 'tools/call', { name: 'normalize', arguments: { text: 'a' } }, { 'Mcp-Name': 'list_dictionary' });
    assert.equal(wrongName.json.error.code, -32020);
    // Base64 の形の Mcp-Name は戻して比べる
    const b64 = await modern(c, 4, 'tools/call', { name: 'normalize', arguments: { text: 'a' } }, { 'Mcp-Name': `=?base64?${Buffer.from('normalize').toString('base64')}?=` });
    assert.equal(b64.status, 200);
    const noVer = await modern(c, 5, 'tools/list', {}, { 'MCP-Protocol-Version': undefined });
    assert.equal(noVer.status, 400);
    assert.equal(noVer.json.error.code, -32020);
    const noMethod = await modern(c, 6, 'tools/list', {}, { 'Mcp-Method': undefined });
    assert.equal(noMethod.json.error.code, -32020);

    const v = await modern(c, 7, 'tools/list', {}, {}, { ...META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' });
    assert.equal(v.status, 400);
    assert.equal(v.json.error.code, -32022);
    assert.deepEqual(v.json.error.data, { supported: [MCP_VERSION, '2025-11-25', '2025-06-18', '2025-03-26'], requested: '1900-01-01' });

    const u = await modern(c, 8, 'resources/list');
    assert.equal(u.status, 404);
    assert.equal(u.json.error.code, -32601);
    // ping は 2026-07-28 で無くなった
    assert.equal((await modern(c, 9, 'ping')).status, 404);

    // clientCapabilities が無い要求は -32602（400）
    const noCaps = await modern(c, 10, 'tools/list', {}, {}, { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION });
    assert.equal(noCaps.status, 400);
    assert.equal(noCaps.json.error.code, -32602);
  } finally {
    await c.stop();
  }
});

test('JSON でない本文は -32700、バッチ・形の違いは -32600', async () => {
  const c = await start();
  try {
    const p = await send(c, 'POST', BASE_HEADERS, '{not json');
    assert.equal(p.status, 400);
    assert.deepEqual(p.json, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } });
    const empty = await send(c, 'POST', BASE_HEADERS, '');
    assert.equal(empty.json.error.code, -32700);
    const b = await send(c, 'POST', BASE_HEADERS, JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]));
    assert.equal(b.status, 400);
    assert.equal(b.json.error.code, -32600);
    for (const msg of [{ id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 1 }, { jsonrpc: '2.0', id: null, method: 'ping' }, { jsonrpc: '2.0', id: 1, method: 'ping', params: [] }, 'x']) {
      const r = await send(c, 'POST', BASE_HEADERS, JSON.stringify(msg));
      assert.equal(r.status, 400, JSON.stringify(msg));
      assert.equal(r.json.error.code, -32600, JSON.stringify(msg));
    }
    // JSON 以外の Content-Type は既存の 415
    const t = await send(c, 'POST', { 'Content-Type': 'text/plain' }, '{}');
    assert.equal(t.status, 415);
    assert.equal(t.json.error.code, 'unsupported_media_type');
  } finally {
    await c.stop();
  }
});

test('tools/call: 未知のツール・引数がオブジェクトでないと -32602、検証エラーは isError', async () => {
  const c = await start();
  try {
    const u = await call(c, 1, 'nope', {});
    assert.equal(u.json.error.code, -32602);
    const a = await call(c, 2, 'normalize', 'text');
    assert.equal(a.json.error.code, -32602);

    const n = await call(c, 3, 'normalize', {});
    assert.equal(n.status, 200);
    const r = n.json.result;
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.error.field, 'text');
    assert.equal(r.structuredContent.error.code, 'invalid_request');
    assert.equal(r.content[0].text, r.structuredContent.error.message);
    // HTTP では受ける engine なども、ツールの引数には無い
    assert.equal((await call(c, 4, 'normalize', { text: 'a', engine: 'zen-tts' })).json.result.structuredContent.error.field, 'engine');
    assert.equal((await call(c, 5, 'normalize', { text: 'a', readings: { a: 'エー' } })).json.result.structuredContent.error.field, 'readings');
    assert.equal(
      (await call(c, 6, 'normalize', { text: 'a', readings: [{ surface: 'a', reading: 'abc' }] })).json.result.structuredContent.error.field,
      'readings.a',
    );
    assert.equal((await call(c, 7, 'normalize', { text: 'a', readings: [{ surface: 'a' }] })).json.result.structuredContent.error.field, 'readings[0].reading');
    assert.equal((await call(c, 8, 'list_dictionary', {})).json.result.structuredContent.error.field, 'kind');
    assert.equal((await call(c, 9, 'list_dictionary', { kind: 'reading', limit: 501 })).json.result.structuredContent.error.field, 'limit');
    assert.equal((await call(c, 10, 'list_dictionary', { kind: 'reading', source: 'request' })).json.result.structuredContent.error.field, 'source');
  } finally {
    await c.stop();
  }
});

test('list_dictionary: query・source・limit・total', async () => {
  const c = await start();
  try {
    await c.app.dictionary.set('Foobar', 'フーバー');
    await c.app.dictionary.set('Ｆｏｏｂａｚ', 'フーバズ');
    const get = async (args: Record<string, unknown>) => (await call(c, 1, 'list_dictionary', { kind: 'reading', ...args })).json.result.structuredContent;

    const all = await get({});
    assert.equal(all.version, c.app.dictionary.toJSON().version);
    assert.equal(all.total, c.app.dictionary.toJSON().entries.length);
    assert.equal(all.entries.length, Math.min(100, all.total));

    // NFKC + 大文字小文字を同一視。語か読みに部分一致
    const foo = await get({ query: 'ＦＯＯＢ' });
    assert.deepEqual(foo.entries.map((e: { surface: string }) => e.surface).sort(), ['Foobar', 'Foobaz']);
    assert.equal(foo.total, 2);
    const kana = await get({ query: 'フーバズ' });
    assert.deepEqual(kana.entries, [{ surface: 'Foobaz', reading: 'フーバズ', source: 'user' }]);

    const user = await get({ source: 'user' });
    assert.equal(user.total, 2);
    assert.equal((await get({ source: 'builtin', query: 'foob' })).total, 0);

    const limited = await get({ limit: 1 });
    assert.equal(limited.entries.length, 1);
    assert.equal(limited.total, all.total);
  } finally {
    await c.stop();
  }
});

test('認証・Origin・メソッド・本文の上限は既存の規則', async () => {
  const c = await start({ TTS_TOKEN: 'user-token', TTS_ADMIN_TOKEN: 'admin-token' });
  try {
    const msg = { id: 1, method: 'tools/list' };
    const none = await legacy(c, msg);
    assert.equal(none.status, 401);
    assert.equal(none.json.error.code, 'unauthorized');
    assert.equal((await legacy(c, msg, { Authorization: 'Bearer user-token' })).status, 200);
    assert.equal((await legacy(c, msg, { Authorization: 'Bearer admin-token' })).status, 200);
    const { token } = await c.app.tokens.issue('mcp', 3600);
    const issued = await modern(c, 2, 'tools/list', {}, { Authorization: `Bearer ${token}` });
    assert.equal(issued.status, 200);
    assert.equal(issued.json.result.tools.length, 2);

    const auth = { Authorization: 'Bearer user-token' };
    const o = await legacy(c, msg, { ...auth, Origin: 'http://evil.example.com' });
    assert.equal(o.status, 403);
    assert.equal(o.json.error.code, 'forbidden_origin');
    assert.equal((await legacy(c, msg, { ...auth, Origin: `http://127.0.0.1:${c.port}` })).status, 200);

    for (const method of ['GET', 'DELETE']) {
      const r = await send(c, method, auth);
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.allow, 'POST');
      assert.equal(r.json.error.code, 'method_not_allowed');
    }
    assert.equal((await send(c, 'GET', {})).status, 401);

    // 本文の上限は既存の検査（400 invalid_request、JSON-RPC の形にしない）
    const big = await send(c, 'POST', { ...BASE_HEADERS, ...auth }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'a'.repeat(MAX_BODY_BYTES) } }));
    assert.equal(big.status, 400);
    assert.equal(big.json.error.code, 'invalid_request');
  } finally {
    await c.stop();
  }
});
