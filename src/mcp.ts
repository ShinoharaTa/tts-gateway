/**
 * MCP（Model Context Protocol）の POST /mcp（docs/api.md「MCP」）。Streamable HTTP の JSON 応答だけ（SSE は使わない）。
 *
 * - ステートレス。セッション ID は発行せず、受け取った Mcp-Session-Id は見ない
 * - 現行（2026-07-28）: 要求の params._meta に版がある。MCP-Protocol-Version・Mcp-Method・Mcp-Name ヘッダを本文と突き合わせる
 * - 旧式（2025-11-25・2025-06-18・2025-03-26）: initialize を受ける。initialize を経ていない要求も受ける
 * - 認証・Host / Origin・接続元・本文の上限は server.ts が先に通す。本文・ツールの引数はログに出さない
 */
import type { IncomingHttpHeaders } from 'node:http';
import { VERSION } from './config.ts';
import { ApiError, invalid } from './errors.ts';
import { log } from './log.ts';
import type { App } from './server.ts';
import { normalizeSurface, READING_SOURCES } from './text/readings.ts';
import { checkEnum, checkInt, checkKeys, checkObject, checkString, MAX_REQUEST_READINGS } from './validate.ts';

/** 現行の版 */
export const MCP_VERSION = '2026-07-28';
/** initialize で応える旧式の版（新しい順） */
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const SUPPORTED_VERSIONS: readonly string[] = [MCP_VERSION, ...LEGACY_VERSIONS];

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

const SERVER_INFO = { name: 'tts-gateway', version: VERSION };
const CAPABILITIES = { tools: {} };
/** server/discover・tools/list のキャッシュの指示。一覧は後でトークンの権限で変わるので private、TTL は 0 */
const CACHE_HINTS = { ttlMs: 0, cacheScope: 'private' };

// JSON-RPC・MCP のエラーコード
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

// ---- ツール ----

/** ツールに要る権限。今は全部 read。書き込みのツールを足したら、tools/list をトークンの権限で出し分ける */
export type ToolPermission = 'read' | 'dictionary:write';

type ToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean>;
  permission: ToolPermission;
  /** 検証エラーは ApiError（4xx）で投げる（isError: true の結果になる） */
  run: (app: App, args: Record<string, unknown>) => Record<string, unknown>;
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

const MAX_LIST_LIMIT = 500;
const DEFAULT_LIST_LIMIT = 100;
const DICTIONARY_KINDS = ['reading'] as const;
/** GET /v1/dictionary の source（要求ごとの request は辞書に入らない） */
const DICTIONARY_SOURCES = READING_SOURCES.filter(s => s !== 'request');

/** 照合用の形（NFKC + 大文字小文字を同一視） */
const foldKey = (s: string): string => normalizeSurface(s).toLowerCase();

const runNormalize = (app: App, args: Record<string, unknown>): Record<string, unknown> => {
  checkKeys(args, ['text', 'readings', 'dictionary']);
  let readings: Record<string, unknown> | undefined;
  if (args.readings !== undefined) {
    if (!Array.isArray(args.readings)) throw invalid('readings must be an array', 'readings');
    if (args.readings.length > MAX_REQUEST_READINGS) throw invalid(`readings must have at most ${MAX_REQUEST_READINGS} entries`, 'readings');
    readings = Object.fromEntries(
      (args.readings as unknown[]).map((item, i) => {
        const field = `readings[${i}]`;
        const o = checkObject(item, field);
        checkKeys(o, ['surface', 'reading'], `${field}.`);
        if (o.surface === undefined) throw invalid(`${field}.surface is required`, `${field}.surface`);
        if (o.reading === undefined) throw invalid(`${field}.reading is required`, `${field}.reading`);
        return [checkString(o.surface, `${field}.surface`), checkString(o.reading, `${field}.reading`)];
      }),
    );
  }
  // POST /v1/normalize と同じ検査・同じ処理（readings は HTTP と同じ { 語: 読み } にして渡す）
  return app.synth.normalize({ text: args.text, dictionary: args.dictionary, readings });
};

const runListDictionary = (app: App, args: Record<string, unknown>): Record<string, unknown> => {
  checkKeys(args, ['kind', 'query', 'source', 'limit']);
  if (args.kind === undefined) throw invalid('kind is required', 'kind');
  checkEnum(args.kind, 'kind', DICTIONARY_KINDS);
  const query = args.query === undefined ? '' : foldKey(checkString(args.query, 'query'));
  const source = args.source === undefined ? undefined : checkEnum(args.source, 'source', DICTIONARY_SOURCES);
  const limit = args.limit === undefined ? DEFAULT_LIST_LIMIT : checkInt(args.limit, 'limit', 1, MAX_LIST_LIMIT);
  const { version, entries } = app.dictionary.toJSON();
  const matched = entries.filter(
    e => (source === undefined || e.source === source) && (!query || foldKey(e.surface).includes(query) || foldKey(e.reading).includes(query)),
  );
  return { version, total: matched.length, entries: matched.slice(0, limit) };
};

export const TOOLS: readonly ToolDef[] = [
  {
    name: 'normalize',
    description:
      '合成せずに、前処理と読み辞書を通した後の読み上げ文（spoken・文の分け方・当たった語・辞書に無い英単語）を返します。' +
      '読み上げ前の確認や、辞書に足す語を探すときに使います。readings で登録前の読みを試せます。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '読み上げる文' },
        readings: {
          type: 'array',
          description: `この要求だけに使う読み（${MAX_REQUEST_READINGS} 件まで）。辞書の語より優先する`,
          maxItems: MAX_REQUEST_READINGS,
          items: {
            type: 'object',
            properties: {
              surface: { type: 'string', description: '語（100 字まで）' },
              reading: { type: 'string', description: '読み（全角カタカナ・長音符・中黒・空白、100 字まで）' },
            },
            required: ['surface', 'reading'],
            additionalProperties: false,
          },
        },
        dictionary: { type: 'boolean', description: '読み辞書を通すか（既定 true）' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    permission: 'read',
    run: runNormalize,
  },
  {
    name: 'list_dictionary',
    description:
      '読み辞書（組み込みとユーザー追加）の語を検索して返します。' +
      'ある語がもう登録されているか、どう読むかを確かめるときに使います。query は語か読みに部分一致します（NFKC・大文字小文字を区別しない）。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: [...DICTIONARY_KINDS], description: '辞書の種類（今は reading だけ）' },
        query: { type: 'string', description: '語か読みに部分一致させる文字列' },
        source: { type: 'string', enum: DICTIONARY_SOURCES, description: 'builtin（組み込み）か user（ユーザー追加）に絞る' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT, default: DEFAULT_LIST_LIMIT, description: '返す件数の上限' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    permission: 'read',
    run: runListDictionary,
  },
];

const toolsJson = (): unknown[] =>
  TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations }));

// ---- JSON-RPC ----

/** 応答。body が undefined なら本文なし（202） */
export type McpReply = { status: number; body?: unknown };

type Id = string | number;

class RpcError extends Error {
  readonly status: number;
  readonly code: number;
  readonly data: unknown;

  constructor(status: number, code: number, message: string, data?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

const errorReply = (id: Id | undefined, e: RpcError): McpReply => ({
  status: e.status,
  body: {
    jsonrpc: '2.0',
    ...(id === undefined ? {} : { id }),
    error: { code: e.code, message: e.message, ...(e.data === undefined ? {} : { data: e.data }) },
  },
});

const isId = (v: unknown): v is Id => typeof v === 'string' || (typeof v === 'number' && Number.isInteger(v));

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const header = (headers: IncomingHttpHeaders, name: string): string | undefined => {
  const v = headers[name];
  return Array.isArray(v) ? v.join(', ') : v;
};

/** Mcp-Name の Base64 の形（=?base64?…?=）を戻す */
const decodeHeaderValue = (v: string): string => {
  const m = /^=\?base64\?(.*)\?=$/.exec(v);
  return m ? Buffer.from(m[1]!, 'base64').toString('utf8') : v;
};

const unsupportedVersion = (requested: string): RpcError =>
  new RpcError(400, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: SUPPORTED_VERSIONS, requested });

/** 現行の要求のヘッダを本文と突き合わせる */
const checkHeaders = (headers: IncomingHttpHeaders, method: string, params: Record<string, unknown>): void => {
  const mismatch = (message: string): RpcError => new RpcError(400, HEADER_MISMATCH, `Header mismatch: ${message}`);
  const version = header(headers, 'mcp-protocol-version');
  if (version === undefined) throw mismatch('MCP-Protocol-Version header is missing');
  if (version !== MCP_VERSION) throw mismatch(`MCP-Protocol-Version header value '${version}' does not match body value '${MCP_VERSION}'`);
  const m = header(headers, 'mcp-method');
  if (m === undefined) throw mismatch('Mcp-Method header is missing');
  if (m !== method) throw mismatch('Mcp-Method header value does not match body value');
  if (method === 'tools/call' || method === 'resources/read' || method === 'prompts/get') {
    const name = header(headers, 'mcp-name');
    if (name === undefined) throw mismatch('Mcp-Name header is missing');
    const body = method === 'resources/read' ? params.uri : params.name;
    if (decodeHeaderValue(name) !== body) throw mismatch('Mcp-Name header value does not match body value');
  }
};

const callTool = (app: App, params: Record<string, unknown>, f: Record<string, unknown>): Record<string, unknown> => {
  const name = params.name;
  if (typeof name !== 'string') throw new RpcError(200, INVALID_PARAMS, 'params.name must be a string');
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) throw new RpcError(200, INVALID_PARAMS, `Unknown tool: ${name}`);
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!isPlainObject(args)) throw new RpcError(200, INVALID_PARAMS, 'params.arguments must be an object');
  try {
    const out = tool.run(app, args);
    return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
  } catch (e) {
    if (e instanceof ApiError && e.status < 500) {
      const err = e.toJSON();
      return { content: [{ type: 'text', text: e.message }], structuredContent: err, isError: true };
    }
    // 詳細はログにだけ出す（引数は出さない）
    log.error('mcp tool failed', { ...f, tool: name, err: e });
    throw new RpcError(500, INTERNAL_ERROR, 'internal error');
  }
};

/** 本文（読み込み済み）を処理して応答を返す。f はログに付ける要求の情報 */
export const handleMcp = (app: App, raw: Buffer, headers: IncomingHttpHeaders, f: Record<string, unknown>): McpReply => {
  let msg: unknown;
  try {
    msg = JSON.parse(raw.toString('utf8'));
  } catch {
    return errorReply(undefined, new RpcError(400, PARSE_ERROR, 'Parse error'));
  }
  if (Array.isArray(msg)) return errorReply(undefined, new RpcError(400, INVALID_REQUEST, 'Invalid Request: batches are not supported'));
  if (!isPlainObject(msg)) return errorReply(undefined, new RpcError(400, INVALID_REQUEST, 'Invalid Request'));
  const hasId = 'id' in msg;
  const id = isId(msg.id) ? msg.id : undefined;
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || (hasId && id === undefined) || (msg.params !== undefined && !isPlainObject(msg.params)))
    return errorReply(id, new RpcError(400, INVALID_REQUEST, 'Invalid Request'));
  const method = msg.method;
  const params = (msg.params ?? {}) as Record<string, unknown>;
  // 通知（id なし）は受けて 202
  if (!hasId) return { status: 202 };

  try {
    const meta = isPlainObject(params._meta) ? params._meta : undefined;
    const metaVersion = meta?.[META_VERSION];
    if (metaVersion !== undefined) {
      if (typeof metaVersion !== 'string') throw new RpcError(400, INVALID_PARAMS, `_meta.${META_VERSION} must be a string`);
      if (metaVersion === MCP_VERSION) return { status: 200, body: { jsonrpc: '2.0', id, result: modern(app, headers, method, params, meta!, f) } };
      if (!(LEGACY_VERSIONS as readonly string[]).includes(metaVersion)) throw unsupportedVersion(metaVersion);
    }
    return { status: 200, body: { jsonrpc: '2.0', id, result: legacy(app, headers, method, params, f) } };
  } catch (e) {
    if (e instanceof RpcError) return errorReply(id, e);
    log.error('mcp request failed', { ...f, method, err: e });
    return errorReply(id, new RpcError(500, INTERNAL_ERROR, 'internal error'));
  }
};

/** 現行（2026-07-28）。結果に resultType と serverInfo を付ける */
const modern = (
  app: App, headers: IncomingHttpHeaders, method: string, params: Record<string, unknown>, meta: Record<string, unknown>, f: Record<string, unknown>,
): Record<string, unknown> => {
  checkHeaders(headers, method, params);
  if (!isPlainObject(meta[META_CAPABILITIES])) throw new RpcError(400, INVALID_PARAMS, `_meta.${META_CAPABILITIES} is required`);
  const done = (r: Record<string, unknown>): Record<string, unknown> => ({ resultType: 'complete', ...r, _meta: { [META_SERVER_INFO]: SERVER_INFO } });
  switch (method) {
    case 'server/discover':
      return done({ supportedVersions: SUPPORTED_VERSIONS, capabilities: CAPABILITIES, ...CACHE_HINTS });
    case 'tools/list':
      return done({ tools: toolsJson(), ...CACHE_HINTS });
    case 'tools/call':
      return done(callTool(app, params, f));
    default:
      throw new RpcError(404, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
};

/** 旧式（initialize の版）。initialize を経ていない要求も受ける */
const legacy = (app: App, headers: IncomingHttpHeaders, method: string, params: Record<string, unknown>, f: Record<string, unknown>): Record<string, unknown> => {
  // ヘッダが無ければ旧式（2025-03-26 とみなす）。現行の版なら _meta が欠けている
  const version = header(headers, 'mcp-protocol-version');
  if (version === MCP_VERSION) throw new RpcError(400, INVALID_PARAMS, `_meta.${META_VERSION} is required for protocol version ${MCP_VERSION}`);
  if (version !== undefined && !(LEGACY_VERSIONS as readonly string[]).includes(version)) throw unsupportedVersion(version);
  switch (method) {
    case 'initialize': {
      const requested = params.protocolVersion;
      const protocolVersion = (LEGACY_VERSIONS as readonly unknown[]).includes(requested) ? (requested as string) : LEGACY_VERSIONS[0];
      return { protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER_INFO };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: toolsJson() };
    case 'tools/call':
      return callTool(app, params, f);
    default:
      // 旧仕様は HTTP のステータスを決めていない。JSON-RPC のエラーとして 200 で返す
      throw new RpcError(200, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
};
