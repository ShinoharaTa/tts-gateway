import assert from 'node:assert/strict';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { setLogSink } from '../src/log.ts';
import { validateZenTtsOptions } from '../src/engines/zen-tts/engine.ts';
import { MCP_VERSION } from '../src/mcp.ts';
import { createApp, createHandler, MAX_BODY_BYTES, type App } from '../src/server.ts';
import { FakeEngine, installedModel, tempDir } from './helpers.ts';

setLogSink(() => {});

type Ctx = { port: number; app: App; stop: () => Promise<void> };

/** アクセント辞書（zenTts.accentDict）を受ける偽エンジン。検査は zen-tts のもの */
class AccentEngine extends FakeEngine {
  override describe(): Record<string, unknown> {
    return { options: ['speed', 'accentDict'] };
  }

  override validateOptions(raw: unknown): Record<string, unknown> {
    return validateZenTtsOptions(raw);
  }
}

type StartOptions = {
  /** 既定のエンジンを、アクセント辞書を受けるものにする */
  accentEngine?: boolean;
  /** 起動前にデータディレクトリにファイルを置く */
  prepare?: (dataDir: string) => Promise<void>;
};

const start = async (env: Record<string, string> = {}, o: StartOptions = {}): Promise<Ctx> => {
  const { dir, cleanup } = await tempDir();
  const server = createServer();
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const config = loadConfig({ TTS_DATA_DIR: join(dir, 'data'), TTS_CACHE_DIR: join(dir, 'cache'), FFMPEG: 'false', TTS_PORT: String(port), ...env }, () => {});
  if (o.prepare) {
    await mkdir(config.dataDir, { recursive: true });
    await o.prepare(config.dataDir);
  }
  const engine = o.accentEngine ? new AccentEngine() : new FakeEngine();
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

const call = (c: Ctx, id: number, name: string, args: unknown, extra: Record<string, string | undefined> = {}): Promise<Res> =>
  modern(c, id, 'tools/call', { name, arguments: args }, extra);

const ALL_TOOLS = ['normalize', 'list_dictionary', 'set_reading', 'delete_reading', 'set_accent', 'delete_accent', 'list_dictionary_history'];
const READ_TOOLS = ['normalize', 'list_dictionary'];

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
    // トークンなしの構成は管理 API が通るので、書き込みのツールも出る
    assert.deepEqual(tools.map(t => t.name), ALL_TOOLS);
    for (const t of tools) {
      assert.equal(t.inputSchema.type, 'object');
      assert.equal(t.inputSchema.additionalProperties, false);
      assert.equal(t.annotations.readOnlyHint, ['normalize', 'list_dictionary', 'list_dictionary_history'].includes(t.name));
    }

    const n = await call(c, 3, 'normalize', { text: 'GitHub に push しました。', readings: [{ surface: 'push', reading: 'オス' }] });
    assert.equal(n.status, 200);
    const r = n.json.result;
    assert.equal(r.resultType, 'complete');
    assert.equal(r.isError, undefined);
    assert.equal(r.structuredContent.spoken, 'ギットハブ に オス しました。');
    assert.deepEqual(Object.keys(r.structuredContent).sort(), ['accentHits', 'hits', 'sentences', 'spoken', 'text', 'unknownWords']);
    assert.deepEqual(r.content, [{ type: 'text', text: JSON.stringify(r.structuredContent) }]);
    // HTTP の /v1/normalize と同じ内容
    const http = c.app.synth.normalizeWithAccents({ text: 'GitHub に push しました。', readings: { push: 'オス' } });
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
    assert.equal(l.json.result.tools.length, 7);
    assert.equal(l.json.result.resultType, undefined);
    const t = await legacy(c, { id: 4, method: 'tools/call', params: { name: 'normalize', arguments: { text: 'GitHub' } } }, h);
    assert.equal(t.status, 200);
    assert.equal(t.json.result.structuredContent.spoken, 'ギットハブ');

    // initialize を経ず、ヘッダも無い
    const l2 = await legacy(c, { id: 5, method: 'tools/list' });
    assert.equal(l2.status, 200);
    assert.equal(l2.json.result.tools.length, 7);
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

/** 結果の structuredContent */
const sc = (r: Res): any => r.json.result.structuredContent;

test('tools/list: 辞書の書き込み権限で出し分ける（現行・旧式）', async () => {
  const names = async (c: Ctx, auth: Record<string, string>): Promise<[string[], string[]]> => {
    const m = await modern(c, 1, 'tools/list', {}, auth);
    const l = await legacy(c, { id: 2, method: 'tools/list' }, auth);
    assert.equal(m.status, 200);
    assert.equal(l.status, 200);
    return [m.json.result.tools.map((t: { name: string }) => t.name), l.json.result.tools.map((t: { name: string }) => t.name)];
  };
  const c = await start({ TTS_TOKEN: 'user-token', TTS_ADMIN_TOKEN: 'admin-token' });
  try {
    const writer = await c.app.tokens.issue('writer', 3600, ['dictionary:write']);
    const reader = await c.app.tokens.issue('reader', 3600);
    assert.deepEqual(await names(c, { Authorization: 'Bearer admin-token' }), [ALL_TOOLS, ALL_TOOLS]);
    assert.deepEqual(await names(c, { Authorization: `Bearer ${writer.token}` }), [ALL_TOOLS, ALL_TOOLS]);
    assert.deepEqual(await names(c, { Authorization: `Bearer ${reader.token}` }), [READ_TOOLS, READ_TOOLS]);
    // TTS_ADMIN_TOKEN がある構成の TTS_TOKEN は管理 API を通らない
    assert.deepEqual(await names(c, { Authorization: 'Bearer user-token' }), [READ_TOOLS, READ_TOOLS]);
  } finally {
    await c.stop();
  }
  // TTS_ADMIN_TOKEN が無い構成では TTS_TOKEN が管理トークン
  const c2 = await start({ TTS_TOKEN: 'only-token' });
  try {
    assert.deepEqual(await names(c2, { Authorization: 'Bearer only-token' }), [ALL_TOOLS, ALL_TOOLS]);
  } finally {
    await c2.stop();
  }
  // トークンなしの構成は管理 API も通る
  const c3 = await start();
  try {
    assert.deepEqual(await names(c3, {}), [ALL_TOOLS, ALL_TOOLS]);
  } finally {
    await c3.stop();
  }
});

test('読み取りだけのトークンで書き込みツールを呼ぶと isError（forbidden）で、辞書も履歴も変わらない', async () => {
  const c = await start({ TTS_TOKEN: 'user-token', TTS_ADMIN_TOKEN: 'admin-token' });
  try {
    const reader = await c.app.tokens.issue('reader', 3600);
    const version = c.app.dictionary.toJSON().version;
    const accents = c.app.accents.version();
    const calls: [string, Record<string, unknown>][] = [
      ['set_reading', { surface: 'Foobar', reading: 'フーバー' }],
      ['delete_reading', { surface: 'GitHub' }],
      ['set_accent', { surface: '東京', reading: 'トウキョウ', accent: 0 }],
      ['delete_accent', { surface: '東京' }],
      ['list_dictionary_history', {}],
    ];
    for (const auth of ['user-token', reader.token]) {
      for (const [i, [name, args]] of calls.entries()) {
        const r = await call(c, i, name, args, { Authorization: `Bearer ${auth}` });
        assert.equal(r.status, 200, name);
        assert.equal(r.json.result.isError, true, name);
        assert.deepEqual(sc(r).error, { code: 'forbidden', message: 'this token cannot write the dictionary (dictionary:write is required)' }, name);
      }
      // 未知のツールは今までどおり -32602（forbidden と区別する）
      assert.equal((await call(c, 9, 'nope', {}, { Authorization: `Bearer ${auth}` })).json.error.code, -32602);
    }
    assert.equal(c.app.dictionary.toJSON().version, version);
    assert.equal(c.app.accents.version(), accents);
    assert.equal(c.app.history.list(10).length, 0);
    // 読みのツールは通る
    assert.equal((await call(c, 10, 'normalize', { text: 'a' }, { Authorization: `Bearer ${reader.token}` })).json.result.isError, undefined);
  } finally {
    await c.stop();
  }
});

test('set_reading・delete_reading: previous・overridesBuiltin・before / after・fallsBackTo と履歴', async () => {
  const c = await start({ TTS_TOKEN: 'user-token', TTS_ADMIN_TOKEN: 'admin-token' });
  try {
    const writer = await c.app.tokens.issue('writer', 3600, ['dictionary:write']);
    const auth = { Authorization: `Bearer ${writer.token}` };

    const s1 = sc(await call(c, 1, 'set_reading', { surface: 'Ｆｏｏｂａｒ', reading: 'フーバー', context: 'Foobar を使う', note: '英字の語' }, auth));
    assert.deepEqual(s1, { surface: 'Foobar', reading: 'フーバー', previous: null, overridesBuiltin: false, before: 'Foobar を使う', after: 'フーバー を使う' });
    assert.equal(c.app.synth.normalize({ text: 'Foobar' }).spoken, 'フーバー');
    const h = c.app.history.list(1)[0]!;
    assert.deepEqual(
      { kind: h.kind, action: h.action, surface: h.surface, via: h.via, actor: h.actor, note: h.note, context: h.context },
      { kind: 'reading', action: 'set', surface: 'Foobar', via: 'mcp', actor: { type: 'token', id: writer.view.id, label: 'writer' }, note: '英字の語', context: 'Foobar を使う' },
    );

    // 組み込みにある語。2 回目は previous が前の読み
    const s2 = sc(await call(c, 2, 'set_reading', { surface: 'GitHub', reading: 'ギットハブー' }, auth));
    assert.deepEqual(s2, { surface: 'GitHub', reading: 'ギットハブー', previous: null, overridesBuiltin: true });
    assert.equal(sc(await call(c, 3, 'set_reading', { surface: 'github', reading: 'ギット' }, { Authorization: 'Bearer admin-token' })).previous, 'ギットハブー');
    // 管理トークンは admin
    assert.deepEqual(c.app.history.list(1)[0]!.actor, { type: 'admin' });

    const d1 = sc(await call(c, 4, 'delete_reading', { surface: 'GitHub', note: '戻す' }, auth));
    assert.deepEqual(d1, { surface: 'GitHub', previous: 'ギット', fallsBackTo: 'ギットハブ' });
    const hd = c.app.history.list(1)[0]!;
    assert.equal(hd.action, 'delete');
    assert.equal(hd.via, 'mcp');
    assert.equal(hd.note, '戻す');
    assert.deepEqual(sc(await call(c, 5, 'delete_reading', { surface: 'foobar' }, auth)), { surface: 'foobar', previous: 'フーバー', fallsBackTo: null });

    const before = c.app.history.list(100).length;
    const gone = await call(c, 6, 'delete_reading', { surface: 'Foobar' }, auth);
    assert.equal(gone.json.result.isError, true);
    assert.deepEqual(sc(gone).error, { code: 'not_found', message: 'Foobar is not in the user dictionary' });
    assert.equal(c.app.history.list(100).length, before);
  } finally {
    await c.stop();
  }
});

test('set_accent・delete_accent: 新規・更新で zenTts と note を残す・accent を省くと消える・shadowedByReading・check', async () => {
  const c = await start();
  try {
    const s1 = sc(await call(c, 1, 'set_accent', { surface: '東京', reading: 'トウキョウ', accent: 0, note: '平板' }));
    assert.deepEqual(s1, { entry: { surface: '東京', reading: 'トウキョウ', accent: 0, note: '平板' }, previous: null, shadowedByReading: null });
    const h1 = c.app.history.list(1)[0]!;
    assert.deepEqual([h1.kind, h1.action, h1.via, h1.note], ['accent', 'set', 'mcp', '平板']);
    assert.deepEqual(h1.actor, { type: 'admin' });

    // 設定画面・HTTP で入れた zenTts は、MCP で更新しても残る。note を省けば保存済みの note を残す
    await c.app.accents.set({ surface: '東京', reading: 'トウキョウ', accent: 0, note: '平板', zenTts: { strength: 1.5 } });
    const s2 = sc(await call(c, 2, 'set_accent', { surface: '東京', reading: 'トーキョー', accent: 1, context: '東京に行く' }));
    assert.deepEqual(s2.entry, { surface: '東京', reading: 'トーキョー', accent: 1, note: '平板', zenTts: { strength: 1.5 } });
    assert.deepEqual(s2.previous, { surface: '東京', reading: 'トウキョウ', accent: 0, note: '平板', zenTts: { strength: 1.5 } });
    assert.equal(typeof s2.check.spoken, 'string');
    const h2 = c.app.history.list(1)[0]!;
    assert.equal(h2.context, '東京に行く');
    // 残した note は、この変更のメモとしては履歴に書かない
    assert.equal(h2.note, undefined);

    // accent を省くとおまかせ（消える）。note を渡せば置き換わる
    const s3 = sc(await call(c, 3, 'set_accent', { surface: '東京', reading: 'トウキョウ', note: '型はおまかせ' }));
    assert.deepEqual(s3.entry, { surface: '東京', reading: 'トウキョウ', note: '型はおまかせ', zenTts: { strength: 1.5 } });
    assert.deepEqual(c.app.accents.get('東京'), s3.entry);

    // 読み辞書（組み込み）にある語
    assert.equal(sc(await call(c, 4, 'set_accent', { surface: 'GitHub', reading: 'ギットハブ' })).shadowedByReading, 'ギットハブ');

    const d = sc(await call(c, 5, 'delete_accent', { surface: '東京', note: 'やめる' }));
    assert.deepEqual(d, { surface: '東京', previous: s3.entry });
    const hd = c.app.history.list(1)[0]!;
    assert.deepEqual([hd.kind, hd.action, hd.via, hd.note], ['accent', 'delete', 'mcp', 'やめる']);
    assert.equal(c.app.accents.get('東京'), null);
    const gone = await call(c, 6, 'delete_accent', { surface: '東京' });
    assert.equal(gone.json.result.isError, true);
    assert.deepEqual(sc(gone).error, { code: 'not_found', message: '東京 is not in the accent dictionary' });
  } finally {
    await c.stop();
  }
});

test('list_dictionary_history: kind・limit。list_dictionary の kind accent', async () => {
  const c = await start();
  try {
    await call(c, 1, 'set_reading', { surface: 'Foobar', reading: 'フーバー' });
    await call(c, 2, 'set_accent', { surface: '東京', reading: 'トウキョウ', accent: 0, note: 'メモ' });
    await c.app.accents.set({ surface: '大阪', reading: 'オオサカ', zenTts: { strength: 1 } });
    await call(c, 3, 'set_accent', { surface: 'GitHub', reading: 'ギットハブ' });

    const all = sc(await call(c, 4, 'list_dictionary_history', {}));
    assert.deepEqual(all.entries.map((e: { surface: string }) => e.surface), ['GitHub', '東京', 'Foobar']);
    assert.deepEqual(all, { entries: c.app.history.list(20) });
    const acc = sc(await call(c, 5, 'list_dictionary_history', { kind: 'accent', limit: 1 }));
    assert.deepEqual(acc.entries.map((e: { kind: string; surface: string }) => [e.kind, e.surface]), [['accent', 'GitHub']]);
    assert.equal((await call(c, 6, 'list_dictionary_history', { limit: 201 })).json.result.structuredContent.error.field, 'limit');
    assert.equal((await call(c, 7, 'list_dictionary_history', { kind: 'x' })).json.result.structuredContent.error.field, 'kind');

    const list = sc(await call(c, 8, 'list_dictionary', { kind: 'accent' }));
    assert.equal(list.version, c.app.accents.version());
    assert.equal(list.total, 3);
    assert.deepEqual(list.entries.find((e: { surface: string }) => e.surface === '大阪'), {
      surface: '大阪', reading: 'オオサカ', hasEngineOptions: true, shadowedByReading: null,
    });
    assert.deepEqual(list.entries.find((e: { surface: string }) => e.surface === '東京'), {
      surface: '東京', reading: 'トウキョウ', accent: 0, note: 'メモ', hasEngineOptions: false, shadowedByReading: null,
    });
    assert.equal(list.entries.find((e: { surface: string }) => e.surface === 'GitHub').shadowedByReading, 'ギットハブ');
    // query は語か読みに部分一致
    assert.deepEqual(sc(await call(c, 9, 'list_dictionary', { kind: 'accent', query: 'おおさ' })).total, 0);
    assert.deepEqual(sc(await call(c, 10, 'list_dictionary', { kind: 'accent', query: 'オサカ' })).entries.map((e: { surface: string }) => e.surface), ['大阪']);
    assert.deepEqual(sc(await call(c, 11, 'list_dictionary', { kind: 'accent', query: 'github' })).total, 1);
    const limited = sc(await call(c, 12, 'list_dictionary', { kind: 'accent', limit: 1 }));
    assert.equal(limited.entries.length, 1);
    assert.equal(limited.total, 3);
    const src = await call(c, 13, 'list_dictionary', { kind: 'accent', source: 'user' });
    assert.equal(src.json.result.isError, true);
    assert.equal(sc(src).error.field, 'source');
  } finally {
    await c.stop();
  }
});

test('normalize の accents: 既定のエンジンの固有オプションに写す。件数・形の違いは isError、受けないエンジンも isError', async () => {
  const c = await start({}, { accentEngine: true });
  try {
    const ok = await call(c, 1, 'normalize', { text: '東京に行く', accents: [{ surface: '東京', reading: 'トウキョウ', accent: 0 }] });
    assert.equal(ok.json.result.isError, undefined);
    // HTTP の /v1/normalize に zenTts.accentDict を渡したのと同じ
    assert.deepEqual(sc(ok), c.app.synth.normalizeWithAccents({ text: '東京に行く', zenTts: { accentDict: [{ surface: '東京', reading: 'トウキョウ', accent: 0 }] } }));

    const many = Array.from({ length: 101 }, () => ({ surface: '東京', reading: 'トウキョウ' }));
    const r101 = await call(c, 2, 'normalize', { text: 'a', accents: many });
    assert.equal(r101.json.result.isError, true);
    assert.equal(sc(r101).error.field, 'accents');
    const field = async (accents: unknown): Promise<string> => sc(await call(c, 3, 'normalize', { text: 'a', accents })).error.field;
    assert.equal(await field({ 東京: 'トウキョウ' }), 'accents');
    assert.equal(await field(['東京']), 'accents[0]');
    assert.equal(await field([{ surface: '東京' }]), 'accents[0].reading');
    assert.equal(await field([{ surface: '東京', reading: 'abc' }]), 'accents[0].reading');
    assert.equal(await field([{ surface: '東京', reading: 'トウキョウ', accent: -1 }]), 'accents[0].accent');
    assert.equal(await field([{ surface: '東京', reading: 'トウキョウ', strength: 1 }]), 'accents[0].strength');
    const msg = sc(await call(c, 4, 'normalize', { text: 'a', accents: [{ surface: '東京', reading: 'abc' }] })).error.message;
    assert.ok(!msg.includes('zenTts'), msg);
  } finally {
    await c.stop();
  }
  const c2 = await start();
  try {
    const r = await call(c2, 1, 'normalize', { text: 'a', accents: [{ surface: '東京', reading: 'トウキョウ' }] });
    assert.equal(r.json.result.isError, true);
    assert.deepEqual(sc(r).error, { code: 'invalid_request', message: 'accents is not supported by engine zen-tts', field: 'accents' });
  } finally {
    await c2.stop();
  }
});

test('書き込みツールの検査エラーの field は引数名', async () => {
  const c = await start();
  try {
    const field = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const r = await call(c, 1, name, args);
      assert.equal(r.json.result.isError, true, `${name} ${JSON.stringify(args)}`);
      return sc(r).error.field;
    };
    const long = 'あ'.repeat(201);
    assert.equal(await field('set_reading', { reading: 'フー' }), 'surface');
    assert.equal(await field('set_reading', { surface: '#a', reading: 'フー' }), 'surface');
    assert.equal(await field('set_reading', { surface: 'foo' }), 'reading');
    assert.equal(await field('set_reading', { surface: 'foo', reading: 'foo' }), 'reading');
    assert.equal(await field('set_reading', { surface: 'foo', reading: 'フー', note: long }), 'note');
    assert.equal(await field('set_reading', { surface: 'foo', reading: 'フー', context: long }), 'context');
    assert.equal(await field('set_reading', { surface: 'foo', reading: 'フー', extra: 1 }), 'extra');
    assert.equal(await field('set_accent', { surface: '東京', reading: 'abc' }), 'reading');
    assert.equal(await field('set_accent', { surface: '東京', reading: 'トウキョウ', accent: 'x' }), 'accent');
    assert.equal(await field('set_accent', { surface: '東京', reading: 'トウキョウ', note: long }), 'note');
    assert.equal(await field('set_accent', { surface: '東京', reading: 'トウキョウ', context: 'a\nb' }), 'context');
    assert.equal(await field('set_accent', { surface: '東京', reading: 'トウキョウ', zenTts: {} }), 'zenTts');
    assert.equal(await field('delete_reading', { surface: 1 }), 'surface');
    assert.equal(await field('delete_accent', { surface: '東京', note: 1 }), 'note');
    assert.equal(c.app.history.list(10).length, 0);
  } finally {
    await c.stop();
  }
});

test('読み辞書の上限（2,000 語）は isError', async () => {
  const lines = Array.from({ length: 2000 }, (_, i) => `word${i}\tワード\n`).join('');
  const c = await start({}, { prepare: dir => writeFile(join(dir, 'readings.tsv'), lines) });
  try {
    const r = await call(c, 1, 'set_reading', { surface: 'Foobar', reading: 'フーバー' });
    assert.equal(r.json.result.isError, true);
    assert.deepEqual(sc(r).error, { code: 'invalid_request', message: 'too many dictionary entries (up to 2000)' });
    // 既存の語の更新は通る
    assert.equal(sc(await call(c, 2, 'set_reading', { surface: 'word1', reading: 'ワードワン' })).previous, 'ワード');
    assert.equal(c.app.history.list(10).length, 1);
  } finally {
    await c.stop();
  }
});
