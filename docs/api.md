# tts-gateway API 仕様 v1

機械可読な仕様は [`openapi.yaml`](../openapi.yaml)（OpenAPI 3.1）。両者の内容は一致させる（食い違いはバグ）。

- ベース URL: `http://<host>:<port>`（既定ポート 8710）
- 文字コード: UTF-8。リクエスト本文は `Content-Type: application/json` のみ受け付ける（それ以外は 415）。JSON を受ける `POST` / `PUT` は本文が空でも `Content-Type` が違えば 415。本文の上限は 1MB（超えたら 400）。
- 認証: 環境変数 `TTS_TOKEN` を設定したときだけ、`/healthz`・`/health`・`/health/live`・`/health/ready` と設定画面の静的ファイル（`/admin/`。画面で入力したトークンを API の呼び出しに付ける）以外で `Authorization: Bearer <TTS_TOKEN>` が必須。`TTS_ADMIN_TOKEN` でも通る。
  `/v1/admin/*` は `TTS_ADMIN_TOKEN` を設定したときだけ、その値が必須（未設定なら `TTS_TOKEN` の規則に従う）。
  認証はパスの有無より先に行う（トークンが要る構成では、未定義のパス・未対応のメソッドも未認証なら 401）。
  設定画面で発行した API トークン（`ttsg_…`、[POST /v1/admin/tokens](#post-v1admintokens)）は、`TTS_TOKEN` が要る通常の API（`/v1/admin/*` 以外）に使える。`/v1/admin/*` には使えない（401）。ただし `dictionary:write` の権限（`scopes`）を持つものは、`PUT` / `DELETE /v1/admin/dictionary/{surface}`・`/v1/admin/accents/{surface}` と `GET /v1/admin/dictionary/history` にも使える。期限切れ・失効済みも 401。`TTS_TOKEN` が無い構成では発行できない。
- 接続元: `TTS_ALLOW_CIDRS` に入らない接続元は 403（`forbidden`）。
- Host: `Host` ヘッダが `TTS_HOSTS` の各アドレス:`TTS_PORT`（IPv6 は `[::1]:8710` の形。ポート 80 ならポート無しも可）、`127.0.0.1`・`::1` で待ち受けるときの `localhost:<port>`、`TTS_ALLOWED_HOSTS` のホスト名（ポートは問わない）以外なら全パスで 421（`misdirected_request`）。DNS rebinding 対策。
- Origin: `GET` / `HEAD` / `OPTIONS` 以外で `Origin` ヘッダがあり、その host（ポート含む）が上の Host の許可に入らなければ 403（`forbidden_origin`）。`Origin: null` も 403。`Origin` が無い要求（curl など）は通す。
- CORS ヘッダは返さない（別オリジンのブラウザからは呼べない。JSON 必須と合わせて CSRF 対策）。
- リクエスト ID: すべての応答（エラー・静的ファイル・音声を含む）に `X-Request-Id` ヘッダを付ける。要求の `X-Request-Id` が `^[A-Za-z0-9._-]{1,64}$` に合えばその値、無ければ `Cf-Ray` が同じ形に合えばその値、どちらも無ければ生成した UUID。アクセスログ・エラーログの `requestId` と同じ値。

## エラー形式

```json
{ "error": { "code": "invalid_request", "message": "zenTts.speed must be between 0.5 and 1.5", "field": "zenTts.speed" } }
```

| HTTP | code | 意味 |
|---|---|---|
| 400 | `invalid_request` | パラメータ不正（範囲外・型違い・未知のフィールド・そのエンジンが対応しないオプション・本文が 1MB 超） |
| 400 | `bad_request` | リクエストターゲットが解釈できない（`GET //` など） |
| 401 | `unauthorized` | トークンが無い・違う |
| 403 | `forbidden` | 接続元が許可リスト外 |
| 403 | `forbidden_origin` | `Origin` が許可外・`null`（`GET` / `HEAD` / `OPTIONS` 以外） |
| 404 | `not_found` | エンジン・声・モデル・パスが無い |
| 405 | `method_not_allowed` | パスはあるがメソッドが違う。`Allow` ヘッダ付き |
| 409 | `conflict` | 同じ id のモデルがある・ダウンロード中（取得の要求が重なった）・削除の処理中・`TTS_TOKEN` が無く API トークンを発行できない など |
| 413 | `text_too_long` | `text` が上限（`TTS_MAX_CHARS`、既定 2,000 字）を超えた。または前処理と読み辞書を通した後の文が上限の 3 倍（既定 6,000 字）を超えた |
| 415 | `unsupported_media_type` | JSON 以外の本文（JSON を受ける `POST` / `PUT` は本文が空でも） |
| 421 | `misdirected_request` | `Host` ヘッダが許可外・無い |
| 422 | `model_not_installed` | 声は登録済みだが重みが未取得 |
| 422 | `unprocessable_text` | 読み上げられない長さの語が含まれる（1 回の合成の上限を超える文を割り直しても収まらない） |
| 429 | `queue_full` | 待ち行列が満杯・同時ダウンロードが上限（2 件）。`Retry-After` ヘッダ（秒）付き |
| 500 | `internal_error` | 想定外の失敗 |
| 503 | `engine_unavailable` | モデル読み込み・合成プロセスの失敗。ffmpeg が無い（起動できない）ときに ffmpeg の要る要求（`wav` 以外、またはリサンプルの要る `wav`）。ffmpeg が 30 秒で終わらない（`timed out`）。待ち行列での待ちが `TTS_TIMEOUT_SEC` を超えた（`Retry-After` ヘッダ付き） |
| 504 | `timeout` | 合成が時間内（既定 60 秒）に終わらなかった |

**未知のフィールドは 400**（打ち間違いを黙って無視しない）。

---

## GET /healthz（HEAD も可）

モデルを読まずに返す。認証不要。`HEAD` は 200 で本文なし。`GET` / `HEAD` 以外は 405（`Allow: GET, HEAD`）。

```json
{ "status": "ok", "version": "0.1.0" }
```

`GET /health`・`GET /health/live`（HEAD も可）も同じ応答。

### GET /health/ready（HEAD も可）

準備ができていれば 200 で `/healthz` と同じ本文。認証・メソッドの規則も `/healthz` と同じ。
次のときは 503（`Retry-After` は付けない。エラー形式ではなくこの形）:

| `reason` | 条件 |
|---|---|
| `shutting down` | 終了処理中（SIGTERM などを受けた後） |
| `data directory is not writable` | データディレクトリ（`TTS_DATA_DIR`）が無い・読み書きできない |

```json
{ "status": "unavailable", "reason": "shutting down" }
```

合成エンジン・ffmpeg・声の有無は見ない（声が 0 件でも 200）。

## GET /v1/engines

エンジン・声・対応オプションの一覧。

```json
{
  "default": { "engine": "zen-tts", "voice": "marine" },
  "engines": [
    {
      "id": "zen-tts",
      "name": "ZEN-TTS",
      "version": "1.3.0",
      "credit": { "ja": "音声合成：ZEN-TTS（https://zenryokukikai.com）", "en": "Speech synthesis: ZEN-TTS (https://zenryokukikai.com)", "url": "https://zenryokukikai.com" },
      "sampleRate": 44100,
      "voices": [
        { "id": "marine", "name": "全力 マリン", "installed": true, "default": true }
      ],
      "options": ["emotion", "change", "strength", "speed", "pitch", "latin", "numbers", "accentDict", "accentSettings"],
      "emotions": ["neutral", "happy", "sad", "angry", "apologetic"],
      "curves": ["ease", "linear", "fast-start", "late-surge", "switch", "steps", "hill", "valley", "wave"],
      "capabilities": {
        "emotions": ["neutral", "happy", "sad", "angry", "apologetic"],
        "emotionMix": true,
        "emotionStrength": { "min": 0, "max": 2, "default": 1 },
        "speed": { "min": 0.5, "max": 1.5, "default": 1 },
        "pitch": { "min": -6, "max": 12, "default": 0 }
      }
    }
  ]
}
```

`capabilities` は `/v1/synthesize` の共通フィールド（`emotion`・`emotionStrength`・`speed`・`pitch`）への対応と範囲。
`emotions` は `emotion` に使える感情名、`emotionMix` は比率のオブジェクトで混ぜられるか。対応しない項目は `null`。

## POST /v1/synthesize

テキストを音声にする。成功時の本文は音声バイナリ。

### リクエスト

| フィールド | 型 | 既定 | 説明 |
|---|---|---|---|
| `text` | string | （必須） | 読む文章。1〜2,000 字（`TTS_MAX_CHARS`）。改行・「。！？」で文に分けて順に合成する |
| `engine` | string | 設定の既定 | `GET /v1/engines` の `id` |
| `voice` | string | エンジンの既定 | `voices[].id` |
| `format` | string | `wav` | `wav`（16bit PCM）/ `mp3` / `opus`（Ogg）/ `m4a`（AAC）/ `flac` |
| `sampleRate` | integer | エンジンの値 | 出力のサンプルレート。`8000` `16000` `22050` `24000` `44100` `48000` のいずれか。`opus` は Opus が扱えない `22050`・`44100` を `48000` で書く（`X-Sample-Rate` は実際の値） |
| `bitrate` | string | `mp3`:`128k` `opus`:`48k` `m4a`:`64k` | 圧縮形式のビットレート（`<数>k`）。範囲は `opus` `6k`〜`256k`、`mp3` `8k`〜`320k`、`m4a` `8k`〜`320k`。範囲外・`wav`・`flac` で指定すると 400（`field: bitrate`） |
| `volume` | number | `0` | 音量の増減（dB、`-20`〜`+12`）。クリップしないよう ±1 に丸める |
| `sentencePauseMs` | integer | `250` | 文と文の間の無音（ms、`0`〜`3000`） |
| `leadingSilenceMs` | integer | `0` | 先頭に足す無音（ms、`0`〜`3000`） |
| `trailingSilenceMs` | integer | `0` | 末尾に足す無音（ms、`0`〜`3000`） |
| `trimSilence` | boolean | `true` | 各文の前後の無音を詰めてから `sentencePauseMs` を入れる |
| `maxSentenceChars` | integer | `120` | 1 文の最大字数（`20`〜`120`）。超える文は読点・空白で分ける。ZEN-TTS で `speed` < 1 のときは `120 × speed` 字が上限になる |
| `preprocess` | boolean | `true` | 記号の読み替え（URL 削除、`%`→パーセント、`$20`→20ドル、`→`→から 等） |
| `dictionary` | boolean | `true` | 読み辞書（英字 → カタカナ）を通す |
| `readings` | object | `{}` | この要求だけの読み辞書の追加・上書き。`{ "Foo": "フー" }`。最大 200 語。読みはカタカナ。語・読みはそれぞれ 100 字まで（超えたら 400、`field` は `readings.<語>`） |
| `cache` | boolean | `true` | `false` でキャッシュを読まず書かない |
| `emotion` | string / object | `neutral` | 感情。`"happy"` か比率の `{ "happy": 70, "neutral": 30 }`（`"happy"` は `{ "happy": 100 }` と同じ）。使える名前は `capabilities.emotions` |
| `emotionStrength` | number | `1` | 抑揚の強さ（1 = 標準）。範囲は `capabilities.emotionStrength` |
| `speed` | number | `1` | 話す速さの倍率（1 = 標準）。範囲は `capabilities.speed` |
| `pitch` | number | `0` | 声の高さ（半音、0 = 標準）。範囲は `capabilities.pitch` |
| `zenTts` | object | — | ZEN-TTS 固有のオプション（下表）。`engine` が `zen-tts` 以外なら 400 |

`emotion`・`emotionStrength`・`speed`・`pitch` はエンジンによらない共通フィールドで、検査の段階でエンジン固有のオプションに畳む
（ZEN-TTS: `emotion` → `zenTts.emotion`、`emotionStrength` → `zenTts.strength`、`speed` → `zenTts.speed`、`pitch` → `zenTts.pitch`）。

- 範囲・感情名の検査は畳んだ後の固有オプションの規則による。400 の `field` は共通側の名前（例 `speed`、`emotion`）。
- 共通と固有で同じ項目を両方指定したら、値が同じでも 400（例 `{"speed":1.1,"zenTts":{"speed":1.2}}` → `field: speed`、`speed is specified in both speed and zenTts.speed`）。
- エンジンが対応しない共通フィールドは 400（`<field> is not supported by engine <id>`）。ただし標準値（`emotion: "neutral"`・`emotionStrength: 1`・`speed: 1`・`pitch: 0`）はどのエンジンでも通す。

`zenTts` オブジェクト（ZEN-TTS 1.3.0 の `speak()` のオプションをすべて受ける）:

| フィールド | 型 | 既定 | 説明 |
|---|---|---|---|
| `emotion` | object | neutral | 感情の比率。`{ "happy": 70, "neutral": 30 }`。キーは `neutral` `happy` `sad` `angry` `apologetic`、値は 0 以上（比だけが効く） |
| `change` | object | — | 文の途中で感情を変える。`{ "to": {…感情…}, "curve": "ease", "from": 0.2, "until": 0.8 }`。`from`・`until` は 0〜1（`from` < `until`） |
| `strength` | number | `1` | 抑揚の強さ（`0`〜`2`） |
| `speed` | number | `1` | 話す速さ（`0.5`〜`1.5`） |
| `pitch` | number | `0` | 声の高さ（半音、`-6`〜`+12`） |
| `latin` | boolean | `true` | ローマ字・短い略語を規則で読む（`SDK` → エスディーケー） |
| `numbers` | string | `rule` | 長い金額・単位の前の 5 けた以上の数字を `rule`（規則）か `model`（読みのモデル）で読む |
| `accentDict` | array | `[]` | ZEN-TTS の読み・アクセント辞書（最大 100 件）。要素 `{ surface, reading, accent?, phrase?, strength?, contour?, pitch?, length?, note? }`（ZEN-TTS README「辞書の形式」と同じ） |
| `accentSettings` | object | — | `{ "accentHeight": number, "pitchRange"?: number[5] }` |

`change`・`emotion` は文ごとに同じ値を使う（文章全体ではなく 1 文の中で変化する）。

例:

```bash
curl -sS -X POST http://127.0.0.1:8710/v1/synthesize \
  -H 'Content-Type: application/json' \
  -d '{"text":"GitHub に Claude のコードを push しました。","voice":"marine","format":"mp3","speed":1.1,"emotion":{"happy":60,"neutral":40}}' \
  -o out.mp3
```

### 中断と待ち

- 応答を受け取る前にクライアントが接続を切ると、その要求の合成（待ち行列での待ち・エンジン・ffmpeg）を止め、応答は書かない。止めた合成はキャッシュに書かない。
  同じ合成を複数の要求が待っている（合流）ときは、待っている要求が 1 つでも残っていれば続ける（全員が切ったときだけ止める）。
- 待ち行列に入ってから合成が始まるまでが `TTS_TIMEOUT_SEC` を超えたら 503 `engine_unavailable`（`Retry-After: 5`）。合成そのものの上限（504）は始まってから数える。

### レスポンス

- `200`、本文は音声。`Content-Type`: `audio/wav` / `audio/mpeg` / `audio/ogg` / `audio/mp4` / `audio/flac`
- ヘッダ:

| ヘッダ | 例 | 説明 |
|---|---|---|
| `X-Engine` | `zen-tts` | 使ったエンジン |
| `X-Voice` | `marine` | 使った声 |
| `X-Audio-Duration-Ms` | `3120` | 音声の長さ |
| `X-Sample-Rate` | `44100` | 出力のサンプルレート |
| `X-Cache` | `hit` / `miss` / `bypass` | キャッシュ |
| `X-Synthesis-Ms` | `410` | 合成にかかった時間（`hit` なら 0） |
| `X-TTS-Credit` | `Speech%20synthesis%3A%20ZEN-TTS%20(https%3A%2F%2Fzenryokukikai.com)` | 帰属表示（URL エンコード）。**この音声を使う側でも表示が必要** |
| `ETag` | `"<cache key>"` | キャッシュキー |

## POST /v1/normalize

合成せずに、前処理と読み辞書を通した後の文を返す。リクエストは `/v1/synthesize` と同じ（音声関係のフィールド・`zenTts` などエンジン固有のオプションも無視せず同じ規則で検証する）。
ただし共通フィールド `emotion`・`emotionStrength`・`speed`・`pitch` は受けない（400 `unknown field`）。速さは `zenTts.speed` で渡す。
`sentences` は合成と同じ分け方: `maxSentenceChars` とエンジンの上限（ZEN-TTS で `zenTts.speed` < 1 なら `120 × speed` 字）の小さい方で切る。

```json
{
  "text": "GitHub に Claude のコードを push しました。",
  "spoken": "ギットハブ に クロード のコードを プッシュ しました。",
  "sentences": ["ギットハブ に クロード のコードを プッシュ しました。"],
  "hits": [{ "surface": "github", "reading": "ギットハブ" }, { "surface": "claude", "reading": "クロード" }, { "surface": "push", "reading": "プッシュ" }],
  "unknownWords": [],
  "accentHits": []
}
```

`unknownWords`: 辞書に無い、小文字を含む英単語（`[{ "word": "foo", "count": 1 }]`）。辞書に足す候補。

`accentHits`: この文でエンジンに渡るアクセント辞書の語（`[{ "surface": "明日", "reading": "アシタ", "accent": 3, "source": "user" }]`。`accent` は無ければ省く）。
要求の `zenTts.accentDict` のうち文に含まれるもの（`source: "request"`、要求の順）、続いて保存したアクセント辞書から選んだもの（`source: "user"`、語の順）。
要求の `accentDict` で文に含まれない語は出さない（エンジンには今までどおり渡る）。`dictionary: false` なら `user` は出ない。ZEN-TTS 以外のエンジンでは `[]`。
選び方は[アクセント辞書](#アクセント辞書)。MCP の `normalize` にも同じ形で入る。

## GET /v1/dictionary

読み辞書（組み込み + ユーザー追加）。

```json
{
  "version": "<sha256>",
  "entries": [{ "surface": "GitHub", "reading": "ギットハブ", "source": "builtin" }, { "surface": "Foo", "reading": "フー", "source": "user" }]
}
```

`source`: `builtin`（`dict/readings.tsv`、リポジトリ）/ `user`（データディレクトリの `readings.tsv`）。同じ語なら `user` が優先。

## GET /v1/accents

アクセント辞書（[アクセント辞書](#アクセント辞書)）。認証は通常の API と同じ。

```json
{
  "version": "<sha256>",
  "entries": [
    { "surface": "明日", "reading": "アシタ", "accent": 3, "note": "「あす」と読ませない", "shadowedByReading": null },
    { "surface": "雨", "reading": "アメ", "zenTts": { "contour": [1, -1] }, "shadowedByReading": null }
  ]
}
```

`version`: 中身（全件）の sha256。`entries` の並びは読み辞書と同じ（NFKC + 小文字にした語の順）。`shadowedByReading` は下の PUT と同じ。

---

## MCP（POST /mcp）

[Model Context Protocol](https://modelcontextprotocol.io/) のサーバー。AI エージェント（Claude Code など）から読みの確認と辞書の検索、権限があれば辞書の書き換えができる。
トランスポートは Streamable HTTP の JSON 応答だけ（SSE は使わない）。

- エンドポイント: `POST /mcp` だけ。`GET`・`DELETE` は 405（`Allow: POST`）。本文は JSON-RPC 2.0 のメッセージ 1 つ（配列のバッチは受けない）。応答は常に `application/json`。
- ステートレス: セッション ID を発行しない。受け取った `Mcp-Session-Id` は見ない。
- 認証・接続元・Host・Origin・`Content-Type`（415）・本文の上限（1MB、超えたら 400）は通常の API と同じ。`TTS_TOKEN`・`TTS_ADMIN_TOKEN`・発行した API トークン（`ttsg_…`）で通る。これらの失敗は上の「エラー形式」で返す（JSON-RPC の形にしない）。
- アクセスログは他の API と同じ 1 行（`path` は `/mcp`）。本文・ツールの引数はログに出さない。
- 権限: 要求が辞書を書き換えられるか（書き込み可）は、[PUT /v1/admin/dictionary/{surface}](#put-v1admindictionarysurface--delete-v1admindictionarysurface) が通る条件と同じ。
  `TTS_ADMIN_TOKEN`（無ければ `TTS_TOKEN`。どちらも無い構成ではトークンなし）と、`dictionary:write` を持つ発行トークンが書き込み可。
  ほか（`TTS_ADMIN_TOKEN` がある構成の `TTS_TOKEN`、scope の無い発行トークン）は読み取りだけ。
  `tools/list` は書き込み可なら 7 個、読み取りだけなら 2 個（`normalize`・`list_dictionary`）を返す。

### 対応する版

| 版 | 判定 | 備考 |
|---|---|---|
| `2026-07-28`（現行） | `params._meta["io.modelcontextprotocol/protocolVersion"]` がこの版 | `_meta["io.modelcontextprotocol/clientCapabilities"]` も必須。ヘッダ `MCP-Protocol-Version`・`Mcp-Method`（`tools/call` では `Mcp-Name`。`=?base64?…?=` の形は戻して比べる）を本文と突き合わせる。結果に `resultType: "complete"` と `_meta["io.modelcontextprotocol/serverInfo"]` を付ける |
| `2025-11-25`・`2025-06-18`・`2025-03-26`（旧式） | `_meta` に版が無い | `initialize` で版を決める（要求の `protocolVersion` がこの 3 つのどれかならその版、ほかは `2025-11-25`）。`initialize` を経ていない要求も受ける。ヘッダ `MCP-Protocol-Version` は無いか、この 3 つのどれか |

メソッド:

| メソッド | 版 | 結果 |
|---|---|---|
| `server/discover` | 現行 | `supportedVersions`（上の 4 つ）、`capabilities: { tools: {} }`、`ttlMs: 0`、`cacheScope: "private"`、`_meta["io.modelcontextprotocol/serverInfo"]: { name: "tts-gateway", version }` |
| `initialize` | 旧式 | `protocolVersion`、`capabilities: { tools: {} }`、`serverInfo: { name: "tts-gateway", version }` |
| `ping` | 旧式 | `{}`（`2026-07-28` では無くなったので 404） |
| `tools/list` | 両方 | 下のツールのうち要求の権限で使えるもの（現行は `ttlMs: 0`・`cacheScope: "private"` 付き。一覧はトークンで変わる） |
| `tools/call` | 両方 | 下を参照 |
| 通知（`id` なし。`notifications/initialized` など） | 両方 | 202、本文なし |

### ツール

結果は `structuredContent`（オブジェクト）と、同じ JSON を文字列にした `content: [{ "type": "text", "text": "…" }]` を返す。
`inputSchema` は `additionalProperties: false`（知らない引数は検証エラー）。検査は HTTP の同じ操作と同じ関数を通す（語は `checkSurface`、読みの形、アクセントの 1 件、`note`・`context` は 200 字まで・制御文字なし）。

| ツール | 権限 | 対応する HTTP | annotations |
|---|---|---|---|
| `normalize` | 読み | `POST /v1/normalize` | `readOnlyHint: true` |
| `list_dictionary` | 読み | `GET /v1/dictionary`・`GET /v1/accents` | `readOnlyHint: true` |
| `set_reading` | 書き | `PUT /v1/admin/dictionary/{surface}` | `readOnlyHint: false`・`destructiveHint: true`・`idempotentHint: true` |
| `delete_reading` | 書き | `DELETE /v1/admin/dictionary/{surface}` | 同上 |
| `set_accent` | 書き | `PUT /v1/admin/accents/{surface}` | 同上 |
| `delete_accent` | 書き | `DELETE /v1/admin/accents/{surface}` | 同上 |
| `list_dictionary_history` | 書き | `GET /v1/admin/dictionary/history` | `readOnlyHint: true` |

どれも `openWorldHint: false`。`set_*` は既存の語を置き換えるので `destructiveHint: true`。`list_dictionary_history` は書き換えないが、HTTP の履歴の GET と同じく書き込み可の要求だけに出す。
書き込みツールで変えた分は変更履歴に `via: "mcp"` で残る。`actor` は HTTP と同じ（発行トークンならその id とラベル、ほかは `admin`）。

**`normalize`**: [POST /v1/normalize](#post-v1normalize) と同じ処理。結果は HTTP の応答そのまま（項目を選ばない。HTTP の応答に項目が増えれば、ここにも出る）。

| 引数 | 型 | 既定 | 内容 |
|---|---|---|---|
| `text` | string | 必須 | 読み上げる文（`TTS_MAX_CHARS` まで） |
| `readings` | `[{ surface, reading }]` | なし | この要求だけに使う読み（登録前の読みを試す）。200 件まで、語・読みはそれぞれ 100 字まで。同じ語は後の方 |
| `accents` | `[{ surface, reading, accent? }]` | なし | この要求だけに使うアクセント（登録前のアクセントを試す）。100 件まで。既定のエンジンの固有オプション（zen-tts なら `zenTts.accentDict`）に写して、HTTP と同じ検査を通す。アクセント辞書を受けないエンジンでは `accents is not supported by engine <id>` |
| `dictionary` | boolean | `true` | 読み辞書を通すか |

**`list_dictionary`**: 読み辞書（[GET /v1/dictionary](#get-v1dictionary) と同じ語）かアクセント辞書（[GET /v1/accents](#get-v1accents)）を検索する。

| 引数 | 型 | 既定 | 内容 |
|---|---|---|---|
| `kind` | `"reading"` / `"accent"` | 必須 | 辞書の種類 |
| `query` | string | なし | `surface` か `reading` に部分一致（NFKC + 大文字小文字を同一視） |
| `source` | `"builtin"` / `"user"` | なし | 組み込み・ユーザー追加に絞る（`kind: "reading"` のときだけ。`accent` で指定すると検証エラー） |
| `limit` | integer | `100` | 返す件数（1〜500） |

```json
{ "version": "<sha256>", "total": 1, "entries": [{ "surface": "GitHub", "reading": "ギットハブ", "source": "builtin" }] }
```

`kind: "accent"` の `entries` は `{ surface, reading, accent?, note?, hasEngineOptions, shadowedByReading }`。`hasEngineOptions` はエンジン別の細かい設定（`zenTts`）を持つか、
`shadowedByReading` は同じ語の読み辞書の読み（無ければ `null`）。`version` はアクセント辞書のもの。`total` は絞り込んだ後、`limit` で切る前の件数。

**`set_reading`**: 読み辞書（ユーザー追加）に読みを登録・更新する。カタカナで直せる語（英字の語、略語、固有名詞）向け。

| 引数 | 型 | 既定 | 内容 |
|---|---|---|---|
| `surface` | string | 必須 | 語（100 字まで） |
| `reading` | string | 必須 | 読み（全角カタカナ・長音符・中黒・空白、100 字まで） |
| `context` | string | なし | この語を含む例文（200 字まで）。登録の前後に normalize した `spoken` を返し、履歴の `context` に残す |
| `note` | string | なし | 履歴に残すメモ（200 字まで） |

```json
{ "surface": "Foobar", "reading": "フーバー", "previous": null, "overridesBuiltin": false, "before": "Foobar を使う", "after": "フーバー を使う" }
```

`previous` は直前のユーザー辞書の読み（無ければ `null`）、`overridesBuiltin` は組み込み辞書に同じ語があるか。`before`・`after` は `context` を渡したときだけ。

**`delete_reading`**: 読み辞書（ユーザー追加）から消す。引数は `surface`（必須）・`note`。結果は `{ surface, previous, fallsBackTo }`（`fallsBackTo` は消した後に当たる組み込みの読み、無ければ `null`）。
ユーザー辞書に無い語は `isError`（`not_found`、`<surface> is not in the user dictionary`。HTTP の DELETE と同じ）。

**`set_accent`**: アクセント辞書に語の読み（かな）とアクセント型を登録・更新する。漢字の読み分けやアクセントの修正向け。

| 引数 | 型 | 既定 | 内容 |
|---|---|---|---|
| `surface` | string | 必須 | 語（100 字まで） |
| `reading` | string | 必須 | 読み（カタカナかひらがな、100 字まで） |
| `accent` | integer | なし | 何拍目の後で下がるか（0 = 平板、1 = 頭高、0〜100）。省くとモデル任せ（登録済みの型も消す） |
| `context` | string | なし | この語を含む例文（200 字まで）。登録の後に normalize した結果を `check` に返し、履歴の `context` に残す |
| `note` | string | なし | 辞書と履歴に残すメモ（200 字まで）。省くと登録済みの `note` を残す（履歴の `note` には書かない） |

既存の語を更新するときは、ツールで扱わないエンジン別の設定（`zenTts`。設定画面・HTTP で入れたもの）を残す。結果:

```json
{ "entry": { "surface": "東京", "reading": "トウキョウ", "accent": 0 }, "previous": null, "shadowedByReading": null, "check": { "spoken": "東京に行く" } }
```

`check` は `context` を渡したときだけで、`spoken` と、normalize の応答に `accentHits` があればそれ。

**`delete_accent`**: アクセント辞書から消す。引数は `surface`（必須）・`note`。結果は `{ surface, previous }`。無い語は `isError`（`not_found`、`<surface> is not in the accent dictionary`）。

**`list_dictionary_history`**: 変更履歴を新しい順に返す。引数は `kind`（`"reading"` / `"accent"`、省くと両方）・`limit`（1〜200、既定 20）。
結果は `{ entries: [...] }`（[GET /v1/admin/dictionary/history](#get-v1admindictionaryhistory) と同じ形）。

上限（読み辞書のユーザー追加 2,000 語、アクセント辞書 500 件）を超える新しい語は `isError`（`invalid_request`。HTTP と同じメッセージ）。

#### フィードバックを受けて辞書を直す流れ

1. `normalize` で、指摘された文がどう読まれるかを確かめる（`readings` / `accents` で登録前の直し方を試す）。
2. `list_dictionary` で、その語がもう読み辞書・アクセント辞書にあるかを確かめる。
3. 英字の語・略語・固有名詞は `set_reading`、漢字の読み分け・アクセントは `set_accent` で直す（`context` に指摘された文を入れると、直った結果が返る）。
   同じ語を両方の辞書に入れない（読み辞書が先に当たる）。読み辞書の語は部分一致で置き換わるので、短い語は送り仮名や前後の語を含めた長い語にする。
4. `list_dictionary_history` で、変えた内容を確かめる。
5. 戻すときは、履歴の `previous` の値で `set_reading` / `set_accent` を呼ぶ。`previous` が `null`（前は無かった語）なら `delete_reading` / `delete_accent`。

### エラー

| 場合 | HTTP | JSON-RPC の code |
|---|---|---|
| 本文が JSON として読めない（空を含む） | 400 | `-32700` |
| バッチ（配列）・JSON-RPC の形でない（`jsonrpc` が `"2.0"` でない、`method` が無い、`id` が `null`、`params` がオブジェクトでない など） | 400 | `-32600` |
| 現行: ヘッダの欠落・本文との不一致 | 400 | `-32020` |
| 対応しない版（`_meta` の版、または旧式の `MCP-Protocol-Version`） | 400 | `-32022`（`data: { supported, requested }`） |
| 現行: `_meta` の `clientCapabilities` が無い、ヘッダが `2026-07-28` なのに `_meta` に版が無い | 400 | `-32602` |
| 未知のメソッド | 現行 404 / 旧式 200 | `-32601` |
| 未知のツール・`arguments` がオブジェクトでない | 200 | `-32602` |
| 読み取りだけの要求で書き込みツールを呼んだ | 200 | なし（下の `isError` の結果。`code` は `forbidden`） |
| 内部エラー（詳細はログだけ） | 500 | `-32603` |

ツールの引数の検証エラー（通常の API の 4xx に当たるもの）は JSON-RPC のエラーにせず、HTTP 200 の結果で返す。`field` はツールの引数名
（`normalize` の `accents` の中身なら `accents[0].reading` など）。読み取りだけの要求で書き込みツールを呼ぶと `code` が `forbidden`、
`message` が `this token cannot write the dictionary (dictionary:write is required)` の結果になる（ツールを知らないときの `-32602` とは別）:

```json
{
  "content": [{ "type": "text", "text": "text is required" }],
  "structuredContent": { "error": { "code": "invalid_request", "message": "text is required", "field": "text" } },
  "isError": true
}
```

---

## 管理 API（/v1/admin/*）

設定画面（`GET /admin/`）が使う。

### GET /v1/admin/status

```json
{
  "version": "0.1.0",
  "uptimeSec": 120,
  "engines": [{
    "id": "zen-tts", "loaded": "marine", "kernel": "wasm", "process": { "pid": 1234, "rssBytes": 300000000 },
    "processes": [
      { "slot": 0, "voice": "marine", "pid": 1234, "state": "idle", "rssBytes": 300000000 },
      { "slot": 1, "voice": "kai", "pid": 1240, "state": "busy", "rssBytes": 310000000 }
    ],
    "idleUnloadSec": 600
  }],
  "queue": { "running": 1, "waiting": 0, "max": 8, "concurrency": 2 },
  "cache": { "entries": 12, "bytes": 1048576, "maxBytes": 524288000 },
  "ffmpeg": { "available": true, "path": "ffmpeg", "version": "7.0.2", "reason": null },
  "memory": { "rssBytes": 80000000 }
}
```

`loaded`・`kernel`・`process` は合成プロセス 1 つ分（互換のため残している）。`processes` はスロット（`TTS_CONCURRENCY` 個）ごとの合成プロセスで、
`state` は `starting`（声の読み込み中）・`idle`・`busy`（合成中）。`rssBytes` は取れなければ `null`。プロセスの無いスロットは載らない。

`ffmpeg` は `FFMPEG -version` を試した結果（`path` は `FFMPEG` の値、`version` は出力の 1 行目から取った版、取れなければ `null`、`reason` は使えない理由、使えれば `null`）。
起動時に 1 回試し、その後は状態取得・ffmpeg の要る要求のときに前回から 30 秒以上たっていれば試し直す（起動後に入れても 30 秒以内に反映される）。
`available` が `false` なら、ffmpeg の要る要求は ffmpeg を起動せずに 503 `engine_unavailable` を返す。

### GET /v1/admin/settings / PUT /v1/admin/settings

画面から変えられる設定。`PUT` は部分更新（送ったキーだけ変える）で、更新後の全体を返す。

```json
{
  "defaultEngine": "zen-tts",
  "defaultVoices": { "zen-tts": "marine" },
  "idleUnloadSec": 600,
  "cacheMaxMB": 500,
  "cacheTtlDays": 30
}
```

範囲: `idleUnloadSec` 0（解放しない）または 60〜86400、`cacheMaxMB` 0（キャッシュ無効）〜10000、`cacheTtlDays` 1〜365。
`defaultVoices` の声はインストール済みであること（でなければ 400）。

### GET /v1/admin/catalog

追加できる公式モデルの一覧（リポジトリの `catalog/*.json`）。

```json
{ "models": [{ "engine": "zen-tts", "id": "kikka", "name": "全力 キッカ", "url": "https://tts-models.zenryoku.work/v1.3.0/kikka.ztm", "sha256": "81f3…", "bytes": 27700000, "registered": false }] }
```

### GET /v1/admin/models

登録済みモデルと状態。

```json
{
  "models": [
    {
      "engine": "zen-tts", "id": "marine", "name": "全力 マリン",
      "source": { "url": "https://tts-models.zenryoku.work/v1.3.0/marine.ztm", "sha256": "c7bd…" },
      "status": "installed",
      "bytes": 27700000,
      "progress": null,
      "error": null,
      "addedAt": "2026-11-12T00:00:00Z"
    }
  ]
}
```

`status`: `pending`（未取得）/ `downloading`（`progress`: `{ "receivedBytes", "totalBytes" | null }`）/ `verifying` / `installed` / `error`（`error` に理由）。

### POST /v1/admin/models

モデルを登録し、ダウンロードを始める（非同期。`202` を返し、状態は `GET /v1/admin/models` で見る）。

```json
{ "engine": "zen-tts", "id": "kikka", "name": "全力 キッカ", "url": "https://tts-models.zenryoku.work/v1.3.0/kikka.ztm", "sha256": "81f3…" }
```

- `catalog: "kikka"` だけを送るとカタログの値で登録する（`{ "engine": "zen-tts", "catalog": "kikka" }`）。
- `id`: `^[a-z0-9][a-z0-9_-]{0,31}$`。同じエンジンに同じ id があれば 409（その id を削除の処理中も 409）。
- `url`: `https://` のみ、ポートは 443 のみ（省略か明示の `:443`。ほかは 400）。ホストは `TTS_MODEL_HOSTS`（既定 `tts-models.zenryoku.work,huggingface.co,hf.co`）のどれか、またはそのサブドメインであること。リダイレクト先も同じ規則（ホスト・ポート）で検査する。リダイレクトは最大 5 回。上限 `TTS_MODEL_MAX_MB`（既定 512MB）。
- 時間の上限: 1 件の取得の全体で `TTS_MODEL_TIMEOUT_SEC`（既定 600 秒）、無通信が 30 秒。超えたら `error` にして途中のファイルを消す。
- 書き込みに失敗したとき（ディスクの空き不足・権限など）も `error` にして途中のファイルを消す。
- 登録は全エンジンの合計 50 件まで（超える追加は 400）。
- 同時ダウンロードは 2 件まで。超えたら 429（`Retry-After: 5`）で、登録しない。
- `sha256`: 任意。指定したら一致しないと `error`。省略したら取得したファイルの値を記録する（以後の再取得はその値で検査する）。
- 取得後、エンジンで読み込めるか検査する（ZEN-TTS: `.ztm` のヘッダと読み込み）。失敗なら `error` にしてファイルを消す。

### POST /v1/admin/models/{engine}/{id}/download

`pending` / `error` のモデルを取り直す。`202`。同じ id の取得が重なったら 2 つ目は 409、削除の処理中も 409。同時ダウンロードが 2 件なら 429（`Retry-After: 5`）。

### DELETE /v1/admin/models/{engine}/{id}

登録と重みのファイルを消す。既定の声に設定されているものは 409。ダウンロード中なら中止し、途中のファイル（`.part`）が消えるのを待ってから消す。その間に来た同じ id の追加・取り直しは 409。`204`。

### PUT /v1/admin/dictionary/{surface} / DELETE /v1/admin/dictionary/{surface}

ユーザー辞書の語を追加・更新（本文 `{ "reading": "フー" }`）・削除。`surface` は URL エンコード。
認証: 管理のトークンのほか、`dictionary:write` の権限を持つ発行トークン（[POST /v1/admin/tokens](#post-v1admintokens) の `scopes`）でも通る（`TTS_TOKEN` があるときだけ）。権限の無い発行トークンは 401。
`surface`・`reading` はそれぞれ 100 字まで（超えたら 400、`field` は `surface` / `reading`）。
組み込み辞書の語を `PUT` すると、ユーザー辞書の値で上書きされる（組み込みの TSV は変えない）。
`DELETE` で消せるのはユーザー辞書の語だけ（組み込みは 404）。返り値は `GET /v1/dictionary` と同じ形に `previous`（直前のユーザー辞書の読み。無ければ `null`。組み込み辞書の読みは入れない）を足したもの。
ユーザー辞書は 2,000 語まで。超える新しい語の `PUT` は 400（`field` なし、`too many dictionary entries (up to 2000)`）。既存の語の更新は通る。

`PUT` の本文には `note`・`context`（任意の文字列。変更の理由・その語が出てきた文など）を入れられ、変更履歴に残る。それぞれ前後の空白を落として 200 字（コードポイント数）まで。空白だけなら省略と同じ。超えたら 400（`note must be 1 to 200 characters`）、制御文字（改行・タブを含む）は 400（`note must not contain control characters`）。`field` は `note` / `context`。ログには出さない。`DELETE` は本文を取らない。

```json
{ "reading": "クバネティス", "note": "記事で未知語として検出", "context": "Kubernetes のクラスタを" }
```

成功した `PUT` / `DELETE` は 1 回ごとに変更履歴に 1 件足す（同じ読みの再 `PUT` でも足す。404・400 では足さない）。

### PUT /v1/admin/accents/{surface} / DELETE /v1/admin/accents/{surface}

アクセント辞書の語を追加・更新・削除する。`surface` は URL エンコード。認証は読み辞書の `PUT` / `DELETE` と同じ（管理のトークンか、`dictionary:write` を持つ発行トークン。権限の無い発行トークンは 401）。

`PUT` の本文（未知のキーは 400）。**1 件まるごと置き換える**（省いた項目は消える。`zenTts` を持つ語を `zenTts` なしで `PUT` すると `zenTts` は消える）。

```json
{ "reading": "アシタ", "accent": 3, "zenTts": { "contour": [0, 1, 0] }, "note": "「あす」と読ませない", "context": "明日は晴れ" }
```

- `reading`: 必須。かな（カタカナ・ひらがな・長音符「ー」）だけ、1〜100 字。それ以外は 400（`field: "reading"`、`reading must be kana`）。
- `accent`、`zenTts`、`note` は[アクセント辞書](#アクセント辞書)の表のとおり。`note` は辞書に保存し、変更履歴の `note` にも入る。
- `context`: 変更履歴にだけ残す（辞書には保存しない）。`note`・`context` の検査は読み辞書の `PUT` と同じ（200 字まで、制御文字は 400）。ログには出さない。
- 500 語まで。超える新しい語は 400（`field` なし、`too many accent entries (up to 500)`）。既存の語の更新は通る。

`PUT` の応答:

```json
{ "entry": { "surface": "明日", "reading": "アシタ", "accent": 3, "note": "「あす」と読ませない" }, "previous": null, "shadowedByReading": null }
```

- `entry`: 保存した 1 件（`surface` は NFKC にした形）。`previous`: 直前の 1 件まるごと（無ければ `null`）。
- `shadowedByReading`: 読み辞書（組み込み + ユーザー）に同じ語があれば、その読み（文字列）。無ければ `null`。読み辞書が先に当たるため、この登録は効かない。自動では消さないので、どちらかを消す。

`DELETE` は本文を取らない。アクセント辞書に無い語は 404。応答は `GET /v1/accents` と同じ形に `previous`（消した 1 件まるごと）を足したもの。

成功した `PUT` / `DELETE` は 1 回ごとに変更履歴に 1 件足す（`kind: "accent"`。404・400 では足さない）。

### GET /v1/admin/dictionary/history

辞書の変更履歴。新しい順。認証は `PUT` / `DELETE /v1/admin/dictionary/{surface}` と同じ（管理のトークンか、`dictionary:write` を持つ発行トークン）。

- `limit`: 1〜200（既定 50）。範囲外・整数でなければ 400（`field: "limit"`）。
- `kind`: `reading`（読み辞書）/ `accent`（アクセント辞書）（省略は全部）。ほかは 400（`field: "kind"`）。

```json
{
  "entries": [
    {
      "id": "9c2e41a07b3d", "at": "2026-12-01T03:00:00Z", "kind": "reading", "action": "set",
      "surface": "Kubernetes", "reading": "クバネティス", "previous": null,
      "actor": { "type": "token", "id": "3f9a1c2e", "label": "Pixel" }, "via": "http",
      "note": "記事で未知語として検出", "context": "Kubernetes のクラスタを"
    }
  ]
}
```

- `action`: `set`（追加・更新）/ `delete`。`reading`: `set` の新しい読み（`delete` は `null`）。`previous`: 直前のユーザー辞書の読み（無ければ `null`）。
- `actor`: 発行トークンで変えたら `{ "type": "token", "id", "label" }`、それ以外（環境変数のトークン・認証なしの構成）は `{ "type": "admin" }`。`via`: `http`。
- `note`・`context` は付けたときだけ。履歴は新しい 1,000 件まで残る。
- `kind: "accent"` の行は、`reading` の代わりに `value`（`set` の新しい 1 件まるごと。`delete` は `null`）を持ち、`previous` は直前の 1 件まるごと（無ければ `null`）。

```json
{
  "id": "1b7f0c22d9e4", "at": "2026-12-01T03:05:00Z", "kind": "accent", "action": "set", "surface": "明日",
  "value": { "surface": "明日", "reading": "アシタ", "accent": 3 }, "previous": { "surface": "明日", "reading": "アス" },
  "actor": { "type": "admin" }, "via": "http"
}
```

### GET /v1/admin/tokens

発行した API トークンの一覧。`createdAt` の新しい順（同時刻は発行の新しい順）。トークンの値・ハッシュは返さない。失効したものは載らない。

```json
{
  "enabled": true,
  "tokens": [
    { "id": "3f9a1c2e", "label": "Pixel", "createdAt": "2026-11-25T03:00:00Z", "expiresAt": "2026-11-26T03:00:00Z", "lastUsedAt": "2026-11-25T04:10:00Z", "expired": false, "scopes": [] }
  ]
}
```

- `enabled`: `TTS_TOKEN` が設定されていれば `true`（`false` なら発行できない）。
- `expired`: 期限を過ぎたら `true`。期限切れは期限から 7 日後に一覧から消える（`DELETE` でも消せる）。
- `lastUsedAt`: 最後に認証を通った時刻（未使用なら `null`）。一覧には即時に出るが、ファイルへの保存は最大 60 秒遅れる（その間にプロセスが落ちると失われる）。
- `scopes`: 権限（`dictionary:write` だけ。無ければ `[]`）。

### POST /v1/admin/tokens

期限つきの API トークンを発行する。`201` で、`GET` の 1 件と同じ項目に `token`（値）を足して返す。**値を返すのはこの応答の 1 回だけ**（サーバーはハッシュだけを保存する）。

```json
{ "label": "Pixel", "expiresInSec": 86400, "scopes": ["dictionary:write"] }
```

```json
{ "id": "3f9a1c2e", "label": "Pixel", "createdAt": "2026-11-25T03:00:00Z", "expiresAt": "2026-11-26T03:00:00Z", "lastUsedAt": null, "expired": false, "scopes": ["dictionary:write"], "token": "ttsg_3f9a1c2e_<48 桁の hex>" }
```

- 形式: `ttsg_` + id（hex 8 桁）+ `_` + hex 48 桁（全 62 字）。
- `label`: 必須。前後の空白を落として 1〜40 字（コードポイント数）。制御文字は不可。同じラベルも可。
- `expiresInSec`: 必須。`3600`（1 時間）/ `86400`（24 時間）/ `604800`（7 日）/ `2592000`（30 日）/ `7776000`（90 日）/ `31536000`（1 年）のどれか、または `null`（無期限）。無期限のトークンは `expiresAt` が `null` で、失効するまで使える。
- `scopes`: 任意（省略は `[]`）。入れられるのは `dictionary:write`（読み辞書の追加・削除）だけ。配列でない（`scopes must be an array`）・ほかの値を含む（`scopes must contain only dictionary:write`）・重複（`scopes must not contain duplicates`）は 400（`field` は `scopes`）。
- 期限内のトークンは 20 件まで（超える発行は 400、`field` なし）。
- `TTS_TOKEN` が無い構成（通常の API に認証が無い）では 409 `conflict`（本文の検査より先）。
- 使えるのは通常の API（`GET /v1/engines`・`POST /v1/synthesize`・`POST /v1/normalize`・`GET /v1/dictionary`）。`/v1/admin/*` は 401（`dictionary:write` があれば `PUT` / `DELETE /v1/admin/dictionary/{surface}` だけ通る）。

| 状態 | 条件 |
|---|---|
| 201 | 発行した |
| 400 `invalid_request` | 未知のフィールド・`label` / `expiresInSec` の欠落や不正・`scopes` の不正（`field` 付き）、期限内が 20 件（`field` なし） |
| 401 | 管理のトークンが無い・違う（発行したトークンでも 401） |
| 409 `conflict` | `TTS_TOKEN` が無く発行できない |
| 415 | 本文が JSON でない |

### DELETE /v1/admin/tokens/{id}

失効する（期限切れなら一覧から消す）。次の要求から 401 になる。`204`。無い id・形の違う id は 404（`token <id> not found`）。
ファイルへの書き込みに失敗したら 500 を返すが、メモリでは消えたまま（60 秒ごとに書き直す）。書けないまま再起動するとそのトークンは戻る。

### DELETE /v1/admin/cache

音声キャッシュを全部消す。`204`。

---

## アクセント辞書

語ごとに、読み（かな）・アクセント型と、エンジン別の細かい設定を登録する（データディレクトリの `accents.json`）。
合成のとき（`/v1/synthesize`）、文に含まれる語をエンジンに渡す（ZEN-TTS では `zenTts.accentDict` に足す）。

| 項目 | 型 | 説明 |
|---|---|---|
| `surface` | string | 語（100 字まで。検査は読み辞書の語と同じ）。同じ語の判定は読み辞書と同じ（NFKC + 大文字小文字を同一視） |
| `reading` | string | 読み。かなだけ、1〜100 字 |
| `accent` | integer | 0〜100。何拍目の後で下がるか（0 = 平板、1 = 頭高）。省略はモデル任せ |
| `note` | string | メモ（200 字まで） |
| `zenTts` | object | zen-tts だけが使う細かい形状。`phrase`（`split` / `join`）・`strength`（0〜2）・`contour`（拍ごと、-3〜3 の配列）・`pitch`（-24〜24 の配列）・`length`（0.1〜10 の配列）。範囲は `zenTts.accentDict` の各項目と同じ。未知のキーは 400。空なら省く |

読み辞書との使い分け: カタカナで直せる英字の語は読み辞書、漢字の読み分け・アクセントはアクセント辞書。同じ語を両方に入れない（読み辞書が先に当たり、アクセント辞書の登録は効かない。`shadowedByReading` で分かる）。

合成への適用:

- 対象: `dictionary: true`（既定）の要求だけ。`dictionary: false` なら読み辞書と同じく使わない（要求の `zenTts.accentDict` は効く）。保存した辞書を使うのは ZEN-TTS だけ。
- 選び方: 前処理と読み辞書を通した後の文（エンジンに渡す文）に `surface` が含まれる語だけを渡す。照合は読み辞書と同じ「同じ語」の規則（NFKC + 大文字小文字を同一視）で、単語境界は見ない部分一致（`ok` は `tokyo` にも当たる）。要求全体の文で 1 回選び、全文に同じ語を渡す。
- 読み辞書が先に当たる語は、置き換えた後の文に `surface` が残らないので渡らない。
- 優先順位: 要求の `zenTts.accentDict` → 保存した辞書。同じ語なら要求が勝ち、保存分は渡さない。
- 件数: `zenTts.accentDict` の上限（100 件）は要求分だけ。保存分は別枠で、選んだ語をすべて渡す。
- 渡す形: `reading`・`accent` と `zenTts` の各項目を ZEN-TTS の辞書の 1 件にそのまま写す。`note` は渡さない。並びは要求分の後に、保存分を語の順（NFKC + 小文字）。
- どの語が渡るかは `/v1/normalize` の `accentHits` で分かる。

## 読み辞書の規則

- 適用の順: NFKC・URL とメールアドレスの削除 → 読み辞書 → 残りの記号の規則（日付・`%`・通貨・矢印・単位など）。`GPT-4o`・`COVID-19` も辞書に当たる。
- 照合は NFKC + 大文字小文字を同一視。長い語から当てる（`MacBook Pro` が `MacBook` より先）。
- 語の境界: 前が英数字でない、後ろが英字でない（`iPhone16` → アイフォーン16）。語の間の空白は改行をまたがない。
- 登録した語は全部大文字でも置き換える（`NASA` `API`）。
- 置き換えない: URL・メールアドレス・ドメイン（`example.com`）の中。ただし語自体がドットを含むもの（`Character.AI` `Booking.com`）はドメインの形でも当てる。
- 語の直後の所有格 `'s` は消し、`-数字`・`-英字` のハイフンは空白にする（`Pixel-9` → ピクセル 9）。
- 読みは全角カタカナ・長音符・中黒・空白だけ（半角カナは 400）。`#` で始まる語は 400。
- 語・読みはそれぞれ 100 字（コードポイント数）まで。前処理と辞書を通した後の文が `TTS_MAX_CHARS` の 3 倍を超えたら 413（`text_too_long`。`/v1/synthesize`・`/v1/normalize` とも）。
- `unknownWords` は辞書に無い英単語。全部大文字で 3 字以内（`API` `GPU`）は出さない。

## キャッシュ

キーは sha256(エンジン id・版、声 id とモデルの sha256、前処理・辞書を通した後の文、音声に効くすべてのパラメータ、出力形式)。
共通フィールド（`emotion`・`emotionStrength`・`speed`・`pitch`）は固有オプションに畳んでからキーを作る。`{"speed":1.1}` と `{"zenTts":{"speed":1.1}}`、`{"emotion":"happy"}` と `{"zenTts":{"emotion":{"happy":100}}}` は同じキー。
辞書を変えても、その文の読みが変わらなければヒットする。
アクセント辞書は、文に含まれる語を足した後のオプションからキーを作る。保存した語を含まない文のキーは、アクセント辞書を変えても変わらない。含む文は、その語の登録・変更・削除でキーが変わる（`note` だけの変更は変わらない）。
保存先 `TTS_CACHE_DIR`（既定 `~/.cache/tts-gateway/audio`）。
`cacheMaxMB` を超えたら最終アクセスの古い順に消す。`cacheTtlDays` を過ぎたものも消す。
キャッシュに当たった要求は、ffmpeg が無くても 200 を返す。

## 同時実行

- 合成は `TTS_CONCURRENCY`（既定 1、最大 2）本ずつ。待ち行列は `TTS_QUEUE_MAX`（既定 8）件まで、超えたら 429。
- 同じキャッシュキーの要求が合成中なら、新たに合成せずその結果を待つ。
- モデルは最初の要求で読み込み（数秒）、`idleUnloadSec` 使われなければ合成プロセスごと終了してメモリを返す（スロットごとに数える）。
- 合成プロセスは同時実行の枠（スロット）ごとに 1 つで、それぞれ 1 つの声を読む。別の声の要求がそのスロットに来たら、そのプロセスだけ読み直す。
- `TTS_CONCURRENCY=1` の待ち行列は FIFO。`2` では、空いたスロットが次の順で 1 件取る（声の読み直しを減らす）:
  1. 待ち行列の先頭（最も古い）の要求が、待ち行列に入ってから 15 秒以上たっていれば、それ（声が違えば読み直す）
  2. 最初に追い越されてから `TTS_AFFINITY_MAX_WAIT_MS`（既定 5000）ミリ秒以上たった要求のうち最も古いもの（声が違えば読み直す）
  3. このスロットの声と同じ声の要求のうち最も古いもの
  4. 他のスロットが読み込んでいない声の要求のうち最も古いもの
  5. 先頭の要求

  そのため `2` では、要求が届いた順に始まるとは限らない（追い越され始めてから最長でおよそ `TTS_AFFINITY_MAX_WAIT_MS`、
  待ち行列に入ってから最長でおよそ 15 秒と、そのとき合成中の要求が終わるまで）。
