// ==UserScript==
// @name          claude-anchor-sync
// @namespace     https://github.com/xcsbkv
// @version       0.2.2
// @description   claude.ai の選択範囲をアンカーとして Obsidian へ継続同期する
// @author        xcsbkv
// @match         https://claude.ai/*
// @grant         GM_getValue
// @grant         GM_setValue
// @grant         GM_xmlhttpRequest
// @run-at        document-idle
// @noframes
// @updateURL     https://raw.githubusercontent.com/xcsbkv/claude-anchor-sync-userscript/main/claude-anchor-sync.user.js
// @downloadURL   https://raw.githubusercontent.com/xcsbkv/claude-anchor-sync-userscript/main/claude-anchor-sync.user.js
// @homepageURL   https://github.com/xcsbkv/claude-anchor-sync-userscript
// ==/UserScript==
(() => {
  // src/currentPath.mjs
  var ROOT_SENTINEL = "00000000-0000-4000-8000-000000000000";
  function currentPath(conv) {
    if (!conv || typeof conv !== "object") {
      throw new Error("currentPath: 会話 JSON が不正");
    }
    const leaf = conv.current_leaf_message_uuid;
    if (typeof leaf !== "string" || leaf.length === 0) {
      throw new Error("currentPath: current_leaf_message_uuid が欠落");
    }
    if (!Array.isArray(conv.chat_messages)) {
      throw new Error("currentPath: chat_messages が配列でない");
    }
    const byId = /* @__PURE__ */ new Map();
    for (const m of conv.chat_messages) {
      if (!m || typeof m.uuid !== "string") {
        throw new Error("currentPath: uuid を持たないメッセージがある");
      }
      if (byId.has(m.uuid)) {
        throw new Error(`currentPath: uuid 重複 ${m.uuid}`);
      }
      byId.set(m.uuid, m);
    }
    const set = /* @__PURE__ */ new Set();
    const ordered = [];
    let cur = leaf;
    while (cur !== ROOT_SENTINEL) {
      if (set.has(cur)) {
        throw new Error(`currentPath: 親子関係に循環 (${cur})`);
      }
      const msg = byId.get(cur);
      if (!msg) {
        throw new Error(`currentPath: uuid ${cur} が chat_messages に存在しない`);
      }
      set.add(cur);
      ordered.push(cur);
      const parent = msg.parent_message_uuid;
      if (typeof parent !== "string" || parent.length === 0) {
        throw new Error(
          `currentPath: uuid ${cur} の parent_message_uuid が欠落 (ROOT sentinel は必須)`
        );
      }
      cur = parent;
    }
    return {
      set,
      ordered,
      branchState: (uuid) => set.has(uuid) ? "current" : "abandoned"
    };
  }

  // src/validateConversation.mjs
  var KNOWN_CONTENT_TYPES = Object.freeze([
    "text",
    "thinking",
    "tool_use",
    "tool_result"
  ]);
  var SchemaValidationError = class extends Error {
    constructor(errors) {
      super(
        "会話 JSON のスキーマ検証に失敗しました（" + errors.length + "件）:\n" + errors.map((e) => "  - " + e).join("\n") + "\n\n内部 API は非公式であり予告なく変わります。検証を緩めて回避せず、SPEC.md §3.3 / §3.7 を更新してください。"
      );
      this.name = "SchemaValidationError";
      this.errors = errors;
    }
  };
  function validateConversation(conv) {
    const errors = [];
    const warnings = [];
    if (!conv || typeof conv !== "object" || Array.isArray(conv)) {
      throw new SchemaValidationError(["会話 JSON がオブジェクトでない"]);
    }
    if (typeof conv.current_leaf_message_uuid !== "string" || conv.current_leaf_message_uuid === "") {
      errors.push("current_leaf_message_uuid が欠落している");
    }
    if (!Array.isArray(conv.chat_messages)) {
      errors.push("chat_messages が配列でない");
      throw new SchemaValidationError(errors);
    }
    if (conv.chat_messages.length === 0) {
      warnings.push("chat_messages が空である（取得に失敗した可能性）");
    }
    const seenUuids = /* @__PURE__ */ new Set();
    let rootCount = 0;
    let truncatedCount = 0;
    const unknownTypes = /* @__PURE__ */ new Map();
    conv.chat_messages.forEach((m, i) => {
      const at = `chat_messages[${i}]`;
      if (!m || typeof m !== "object") {
        errors.push(`${at} がオブジェクトでない`);
        return;
      }
      if (typeof m.uuid !== "string" || m.uuid === "") {
        errors.push(`${at}.uuid が欠落している`);
      } else if (seenUuids.has(m.uuid)) {
        errors.push(`${at}.uuid が重複している (${m.uuid})`);
      } else {
        seenUuids.add(m.uuid);
      }
      if (typeof m.parent_message_uuid !== "string" || m.parent_message_uuid === "") {
        errors.push(
          `${at}.parent_message_uuid が欠落している（ルートも sentinel ${ROOT_SENTINEL} を持つ仕様）`
        );
      } else if (m.parent_message_uuid === ROOT_SENTINEL) {
        rootCount++;
      }
      if (!Array.isArray(m.content)) {
        errors.push(`${at}.content が配列でない`);
      } else {
        m.content.forEach((c, j) => {
          if (!c || typeof c !== "object") {
            errors.push(`${at}.content[${j}] がオブジェクトでない`);
            return;
          }
          if (typeof c.type !== "string") {
            errors.push(`${at}.content[${j}].type が欠落している`);
            return;
          }
          if (!KNOWN_CONTENT_TYPES.includes(c.type)) {
            unknownTypes.set(c.type, (unknownTypes.get(c.type) ?? 0) + 1);
          }
          if (c.type === "text" && typeof c.text !== "string") {
            errors.push(`${at}.content[${j}].text が文字列でない（type=text）`);
          }
        });
      }
      if (typeof m.text === "string" && m.text !== "") {
        warnings.push(
          `${at}.text が空でない。rendering_mode=messages が効いていない可能性がある（本文は content[].text から読むこと。§3.4）`
        );
      }
      if (m.truncated === true) truncatedCount++;
    });
    if (errors.length === 0 && rootCount === 0 && conv.chat_messages.length > 0) {
      errors.push(
        `parent_message_uuid が ${ROOT_SENTINEL} のメッセージが1件も無い（ルート sentinel の値が変わった可能性。§3.5）`
      );
    }
    if (rootCount > 1) {
      warnings.push(`ルート（sentinel を親に持つメッセージ）が ${rootCount} 件ある`);
    }
    if (typeof conv.current_leaf_message_uuid === "string" && conv.current_leaf_message_uuid !== "" && seenUuids.size > 0 && !seenUuids.has(conv.current_leaf_message_uuid)) {
      errors.push(
        `current_leaf_message_uuid (${conv.current_leaf_message_uuid}) が chat_messages に存在しない`
      );
    }
    for (const [type, count] of unknownTypes) {
      warnings.push(
        `未知の content.type "${type}" が ${count} 件ある。アンカー対象にすべきか（§4.5）を判断し、SPEC §3.3 を更新すること`
      );
    }
    if (truncatedCount > 0) {
      warnings.push(
        `truncated === true のメッセージが ${truncatedCount} 件ある。本文が切り詰められており、照合失敗の原因になる（§10）`
      );
    }
    if (conv.is_temporary === true) {
      warnings.push("is_temporary === true。一時チャットは保存されない可能性がある");
    }
    if (errors.length > 0) throw new SchemaValidationError(errors);
    return { warnings };
  }

  // src/claudeApi.mjs
  var REQUIRED_QUERY = Object.freeze({
    tree: "True",
    rendering_mode: "messages",
    render_all_tools: "true"
  });
  var REQUIRED_CAPABILITY = "chat";
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  var OrgSelectionError = class extends Error {
    constructor(message, candidates) {
      super(message);
      this.name = "OrgSelectionError";
      this.candidates = candidates;
    }
  };
  var ConversationFetchError = class extends Error {
    constructor(message, { status } = {}) {
      super(message);
      this.name = "ConversationFetchError";
      this.status = status;
    }
  };
  function conversationIdFromPath(pathname) {
    const m = /^\/chat\/([^/?#]+)/.exec(String(pathname ?? ""));
    if (!m) {
      throw new Error(
        `会話ページではありません（path: ${JSON.stringify(pathname)}）。
\`/chat/<uuid>\` を開いた状態で実行してください。`
      );
    }
    const id = m[1];
    if (!UUID_RE.test(id)) {
      throw new Error(
        `conversation uuid の形ではありません: ${JSON.stringify(id)}
URL が想定と違います。claude.ai の URL 形式が変わった可能性があります。`
      );
    }
    return id;
  }
  function selectOrg(orgs) {
    if (!Array.isArray(orgs)) {
      throw new TypeError("selectOrg: orgs が配列でない");
    }
    const hits = orgs.filter((o) => Array.isArray(o?.capabilities) && o.capabilities.includes(REQUIRED_CAPABILITY));
    const list = (xs) => xs.map((o) => `    - ${o?.name ?? "(名前なし)"} : capabilities=${JSON.stringify(o?.capabilities ?? null)}`).join("\n");
    if (hits.length === 0) {
      throw new OrgSelectionError(
        `${REQUIRED_CAPABILITY} capability を持つ org が見つかりません。

  取得した org（${orgs.length} 件）:
${list(orgs) || "    （0件）"}

**uuid をハードコードして回避しないこと**（CLAUDE.md 禁止事項）。
ログインし直すか、capabilities の名前が変わっていないか確認してください。`,
        orgs
      );
    }
    if (hits.length > 1) {
      throw new OrgSelectionError(
        `${REQUIRED_CAPABILITY} capability を持つ org が ${hits.length} 件あります。

${list(hits)}

**どれを使うべきか決められないので中止します**（不変条件7）。
もっともらしい方を選ぶことはしません。どの org を使うかを決めて、
選び方の規則を SPEC §3.1 に足してください。`,
        hits
      );
    }
    return hits[0];
  }
  function buildConversationUrl(orgUuid, conversationUuid) {
    for (const [name, v] of [["orgUuid", orgUuid], ["conversationUuid", conversationUuid]]) {
      if (typeof v !== "string" || v.length === 0) {
        throw new TypeError(`buildConversationUrl: ${name} が必要`);
      }
    }
    const q = new URLSearchParams(REQUIRED_QUERY).toString();
    return `/api/organizations/${orgUuid}/chat_conversations/${conversationUuid}?${q}`;
  }
  async function fetchOrgs(transport) {
    if (typeof transport !== "function") throw new TypeError("fetchOrgs: transport が必要");
    const res = await transport("/api/organizations");
    if (!res?.ok) {
      throw new ConversationFetchError(
        `org 一覧を取得できません（HTTP ${res?.status}）。
claude.ai にログインした状態のタブで実行してください。`,
        { status: res?.status }
      );
    }
    return res.json();
  }
  async function fetchConversation({ orgUuid, conversationUuid, transport }) {
    if (typeof transport !== "function") throw new TypeError("fetchConversation: transport が必要");
    const url = buildConversationUrl(orgUuid, conversationUuid);
    const res = await transport(url);
    if (!res?.ok) {
      throw new ConversationFetchError(
        `会話を取得できません（HTTP ${res?.status}）。
  ${url}

401 / 403 ならログインが切れています。404 なら会話 uuid が違います。
**内部 API は非公式であり予告なく変わります**（CLAUDE.md）。`,
        { status: res?.status }
      );
    }
    const conv = await res.json();
    validateConversation(conv);
    return conv;
  }

  // src/sha256.mjs
  var K = new Uint32Array([
    1116352408,
    1899447441,
    3049323471,
    3921009573,
    961987163,
    1508970993,
    2453635748,
    2870763221,
    3624381080,
    310598401,
    607225278,
    1426881987,
    1925078388,
    2162078206,
    2614888103,
    3248222580,
    3835390401,
    4022224774,
    264347078,
    604807628,
    770255983,
    1249150122,
    1555081692,
    1996064986,
    2554220882,
    2821834349,
    2952996808,
    3210313671,
    3336571891,
    3584528711,
    113926993,
    338241895,
    666307205,
    773529912,
    1294757372,
    1396182291,
    1695183700,
    1986661051,
    2177026350,
    2456956037,
    2730485921,
    2820302411,
    3259730800,
    3345764771,
    3516065817,
    3600352804,
    4094571909,
    275423344,
    430227734,
    506948616,
    659060556,
    883997877,
    958139571,
    1322822218,
    1537002063,
    1747873779,
    1955562222,
    2024104815,
    2227730452,
    2361852424,
    2428436474,
    2756734187,
    3204031479,
    3329325298
  ]);
  var rotr = (x, n) => x >>> n | x << 32 - n;
  function sha256Bytes(bytes) {
    const len = bytes.length;
    const bitLen = len * 8;
    const wordLen = ((len + 8 >> 6) + 1) * 16;
    const w = new Uint32Array(wordLen);
    for (let i = 0; i < len; i++) w[i >> 2] |= bytes[i] << 24 - i % 4 * 8;
    w[len >> 2] |= 128 << 24 - len % 4 * 8;
    w[wordLen - 2] = Math.floor(bitLen / 4294967296);
    w[wordLen - 1] = bitLen >>> 0;
    let h0 = 1779033703, h1 = 3144134277, h2 = 1013904242, h3 = 2773480762;
    let h4 = 1359893119, h5 = 2600822924, h6 = 528734635, h7 = 1541459225;
    const s = new Uint32Array(64);
    for (let i = 0; i < wordLen; i += 16) {
      for (let t = 0; t < 16; t++) s[t] = w[i + t];
      for (let t = 16; t < 64; t++) {
        const a2 = s[t - 15], b2 = s[t - 2];
        const s0 = rotr(a2, 7) ^ rotr(a2, 18) ^ a2 >>> 3;
        const s1 = rotr(b2, 17) ^ rotr(b2, 19) ^ b2 >>> 10;
        s[t] = s[t - 16] + s0 + s[t - 7] + s1 >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let t = 0; t < 64; t++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = e & f ^ ~e & g;
        const T1 = h + S1 + ch + K[t] + s[t] >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = a & b ^ a & c ^ b & c;
        const T2 = S0 + maj >>> 0;
        h = g;
        g = f;
        f = e;
        e = d + T1 >>> 0;
        d = c;
        c = b;
        b = a;
        a = T1 + T2 >>> 0;
      }
      h0 = h0 + a >>> 0;
      h1 = h1 + b >>> 0;
      h2 = h2 + c >>> 0;
      h3 = h3 + d >>> 0;
      h4 = h4 + e >>> 0;
      h5 = h5 + f >>> 0;
      h6 = h6 + g >>> 0;
      h7 = h7 + h >>> 0;
    }
    const out = new Uint8Array(32);
    [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => {
      out[i * 4] = v >>> 24;
      out[i * 4 + 1] = v >>> 16 & 255;
      out[i * 4 + 2] = v >>> 8 & 255;
      out[i * 4 + 3] = v & 255;
    });
    return out;
  }
  function sha256Hex(str) {
    if (typeof str !== "string") throw new TypeError("sha256Hex: string expected");
    const bytes = new TextEncoder().encode(str);
    let hex = "";
    for (const b of sha256Bytes(bytes)) hex += b.toString(16).padStart(2, "0");
    return hex;
  }

  // src/normalize.mjs
  var NORMALIZE_VERSION = 1;
  function assertSingleNormalizeVersion(anchors, opts = {}) {
    if (!Array.isArray(anchors)) {
      throw new TypeError("assertSingleNormalizeVersion: anchors が配列でない");
    }
    if (anchors.length === 0) return;
    const expected = opts.expected ?? NORMALIZE_VERSION;
    const byVersion = /* @__PURE__ */ new Map();
    anchors.forEach((a, i) => {
      const v = a.normalize_version === void 0 || a.normalize_version === null ? "(未設定)" : String(a.normalize_version);
      const at = a.id !== void 0 && a.id !== null ? a.id : `index ${i}`;
      const list = byVersion.get(v);
      if (list === void 0) byVersion.set(v, [at]);
      else list.push(at);
    });
    const versions = [...byVersion.keys()];
    const mixed = versions.length > 1;
    const wrong = !mixed && versions[0] !== String(expected);
    if (!mixed && !wrong) return;
    const detail = [...byVersion.entries()].map(([v, list]) => `  - normalize_version = ${v} : ${list.length} 件（例: ${list.slice(0, 5).join(" , ")}${list.length > 5 ? " …" : ""}）`).join("\n");
    throw new Error(
      (mixed ? `normalize_version が混在しています（${versions.length} 種類）:
` : `normalize_version が期待値 ${expected} と違います:
`) + detail + `

**userscript のバージョン不一致が疑われます。**
normalize() は userscript に埋め込まれており、その出力を変えると text_hash が
変わります。古い userscript が古い規則で計算した値を送り続けると、
同じ要所が別の dedupe_key を持ち、2行に分かれます。
値そのものは正しく見えるため、重複検知では捕まりません。

切り分け手順:
  1. 拡張のダッシュボードで userscript の @version を確認する
  2. リポジトリ側の NORMALIZE_VERSION（現在 ${expected}）と突き合わせる
  3. 古ければ貼り直す（配布経路があれば「更新を確認」を実行する）
     （自動更新は即時ではない。@version を上げ忘れていると更新もされない）
  4. 更新後、古いバージョンで作られた行を再同期して text_hash を作り直す
     — この再計算は dedupe_key と block_id を変えるため、Notes/ からの参照が
       切れる。移行手順とセットで人間が判断すること（不変条件6）

**行を勝手に削除しないこと**（不変条件3）。どちらが正しいかは人間が判断する。`
    );
  }
  function isWordChar(ch) {
    return ch !== "" && /[\p{L}\p{N}]/u.test(ch);
  }
  function normalize(src) {
    if (typeof src !== "string") throw new TypeError("normalize: string expected");
    let s = src;
    s = s.replace(/^```[^\n]*\n?/gm, "");
    s = s.replace(/\n?```\s*$/gm, "");
    s = s.replace(/```/g, "");
    s = s.replace(/`([^`]*)`/g, "$1");
    s = s.replace(/!?\[([^\]]*)\]\(([^)]*)\)/g, "$1");
    s = s.replace(/^\s{0,3}#{1,6}\s+/gm, "");
    s = s.replace(/^\s{0,3}(?:>\s?)+/gm, "");
    s = s.replace(/^\s{0,3}(?:[-*+]|\d+\.)\s+/gm, "");
    s = s.replace(/_+/gu, (run, offset, whole) => {
      const before = offset > 0 ? whole[offset - 1] : "";
      const after = whole[offset + run.length] ?? "";
      return isWordChar(before) && isWordChar(after) ? run : "";
    });
    s = s.replace(/\*/g, "");
    s = s.replace(/[\r\n]+/g, " ");
    s = s.replace(/\s+/g, " ");
    s = s.trim();
    s = s.normalize("NFKC");
    return s;
  }
  async function textHash(normalizedText) {
    return sha256Hex(normalizedText).slice(0, 16);
  }

  // src/splitSelection.mjs
  var RAW_CONTEXT_CHARS = 64;
  var NORMALIZED_CONTEXT_CHARS = 32;
  function splitSelection(pieces, opts = {}) {
    if (!Array.isArray(pieces)) {
      throw new TypeError("splitSelection: pieces が配列でない");
    }
    const merged = [];
    for (const p of pieces) {
      if (!p || typeof p.selectedText !== "string") {
        throw new Error("splitSelection: piece.selectedText が必要");
      }
      if (typeof p.messageKey !== "string" || p.messageKey === "") {
        throw new Error("splitSelection: piece.messageKey が必要");
      }
      const last = merged[merged.length - 1];
      if (last && last.messageKey === p.messageKey) {
        last.selectedText += p.selectedText;
        last.rawContextAfter = p.rawContextAfter ?? "";
      } else {
        merged.push({
          messageKey: p.messageKey,
          selectedText: p.selectedText,
          rawContextBefore: p.rawContextBefore ?? "",
          rawContextAfter: p.rawContextAfter ?? ""
        });
      }
    }
    const discarded = [];
    const kept = [];
    merged.forEach((m, i) => {
      const normalized = normalize(m.selectedText);
      if (normalized === "" || !hasWordCharacter(normalized)) {
        discarded.push({
          source_index: i,
          raw: m.selectedText,
          reason: normalized === "" ? "正規化後に空になった" : "正規化後が空白・記号のみだった"
        });
        return;
      }
      kept.push({ ...m, normalized });
    });
    const needsGroup = kept.length > 1;
    const groupId = needsGroup ? opts.groupId : null;
    if (needsGroup && (typeof groupId !== "string" || groupId === "")) {
      throw new Error(
        `splitSelection: 断片が ${kept.length} 件あるため group_id が必要です（またぎ選択は共通の group_id で束ねる。§4.4）`
      );
    }
    const fragments = kept.map((m, seq) => ({
      group_seq: seq,
      // DOM 出現順。破棄した断片があっても 0 から詰め直す
      group_id: needsGroup ? groupId : null,
      excerpt: m.selectedText,
      // 逐語。加工しない（不変条件4）
      normalized_text: m.normalized,
      prefix: trimContext(m.rawContextBefore, "end"),
      suffix: trimContext(m.rawContextAfter, "start")
    }));
    return { fragments, discarded, group_id: needsGroup ? groupId : null };
  }
  function trimContext(raw, keep) {
    const source = String(raw ?? "");
    const sliced = keep === "end" ? source.slice(-RAW_CONTEXT_CHARS) : source.slice(0, RAW_CONTEXT_CHARS);
    const normalized = normalize(sliced);
    return keep === "end" ? normalized.slice(-NORMALIZED_CONTEXT_CHARS) : normalized.slice(0, NORMALIZED_CONTEXT_CHARS);
  }
  function hasWordCharacter(s) {
    return /[\p{L}\p{N}]/u.test(s);
  }

  // src/domSelection.mjs
  var BODY_CONTAINERS = Object.freeze([
    // assistant（**Prose が本文コンテナである**）
    Object.freeze({ selector: '[data-cds="Prose"]', sender: "assistant" }),
    // human
    Object.freeze({ selector: '[data-cds="UserMessage"] .select-text', sender: "human" })
  ]);
  var BODY_CONTAINER_SELECTORS = BODY_CONTAINERS.map((c) => c.selector);
  var MARKDOWN_TAG_ALLOWLIST = /* @__PURE__ */ new Set([
    "p",
    "br",
    "strong",
    "em",
    "del",
    "code",
    "pre",
    "a",
    "span",
    "ul",
    "ol",
    "li",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "blockquote",
    "hr",
    "table",
    "thead",
    "tbody",
    "tr",
    "td",
    "th",
    "div"
  ]);
  var BLOCK_BOUNDARY_TAGS = /* @__PURE__ */ new Set([
    "p",
    "br",
    "pre",
    "li",
    "ul",
    "ol",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "blockquote",
    "hr",
    "table",
    "thead",
    "tbody",
    "tr",
    "td",
    "th",
    "div"
  ]);
  var UI_MARKER_ATTRS = ["data-cds", "role", "aria-hidden", "data-not-prose"];
  var MIN_ADOPTED_RATIO = 0.5;
  var SelectorStaleError = class extends Error {
    constructor(selectors) {
      super(
        "本文コンテナが1件も見つかりません。claude.ai の UI 変更により セレクタが古くなった可能性が高いです。\n試したセレクタ: " + selectors.join(" , ") + "\ntools/dom-snapshot.js で構造スナップショットを取り直し、BODY_CONTAINER_SELECTORS を更新してください。"
      );
      this.name = "SelectorStaleError";
      this.selectors = selectors;
    }
  };
  var SelectionMostlyDiscardedError = class extends Error {
    constructor({ adoptedChars, totalChars, discarded }) {
      const pct = totalChars === 0 ? 0 : Math.round(adoptedChars / totalChars * 100);
      const tags = summarizeDiscarded(discarded);
      super(
        `選択のうち本文として採用できたのは ${adoptedChars} / ${totalChars} 文字（${pct}%）でした。
${Math.round(MIN_ADOPTED_RATIO * 100)}% を下回るため中止します。


落とした部分:
` + tags + "\n\n「未知のタグ」が並んでいる場合、claude.ai の UI 変更で本文の構造が\n変わった可能性があります。MARKDOWN_TAG_ALLOWLIST の更新が要るか\n確認してください（黙って一部だけ保存しないための中止です）。"
      );
      this.name = "SelectionMostlyDiscardedError";
      this.adoptedChars = adoptedChars;
      this.totalChars = totalChars;
      this.discarded = discarded;
    }
  };
  var DetachedSelectionError = class extends Error {
    constructor({ detachedCount, totalCount }) {
      super(
        `選択した ${totalCount} 断片のうち ${detachedCount} 個が DOM から外れています。

仮想スクロールにより、選択範囲の一部が画面外に出てアンマウントされた
可能性が高いです（docs/DECISIONS.md D-02）。このまま採ると、消えた部分が
無かったことになった短い excerpt が保存されます。

対処: 選択したい範囲が画面に収まる位置までスクロールしてから、
選択し直してください。長い範囲は複数回に分けて捕捉してください。

**ただしこの対処が効かない場合がある。** マウントされている行は連続して
いない — 100往復以上のスレッドの上端で、data-index が 0〜3 と 283〜285 の
2つに分かれていた（2026-09-04 実測）。**穴を跨ぐ選択は、スクロールしても
埋まらない。** 間の行は DOM に存在しないため。SPEC §4.2 の未解決を参照。`
      );
      this.name = "DetachedSelectionError";
      this.detachedCount = detachedCount;
      this.totalCount = totalCount;
    }
  };
  function assertBodyContainersPresent(doc, selectors = BODY_CONTAINER_SELECTORS) {
    if (!doc || typeof doc.querySelectorAll !== "function") {
      throw new TypeError("assertBodyContainersPresent: document が必要");
    }
    let total = 0;
    for (const sel of selectors) {
      total += doc.querySelectorAll(sel).length;
    }
    if (total === 0) throw new SelectorStaleError(selectors);
    return total;
  }
  var BODY_ISLAND_TAGS = /* @__PURE__ */ new Set(["pre", "table"]);
  function findBodyIslands(node) {
    const out = [];
    (function search(n) {
      for (const c of n.childNodes ?? []) {
        if (c.nodeType !== 1) continue;
        const tag = String(c.tagName ?? "").toLowerCase();
        if (BODY_ISLAND_TAGS.has(tag) && shouldDescend(c).descend) out.push(c);
        else search(c);
      }
    })(node);
    return out;
  }
  function identityOf(el) {
    const get = (n) => typeof el.getAttribute === "function" ? el.getAttribute(n) : null;
    const cls = get("class");
    return {
      role: get("role") ?? void 0,
      data_cds: get("data-cds") ?? void 0,
      class_head: typeof cls === "string" && cls !== "" ? cls.slice(0, 40) : void 0
    };
  }
  var UI_MARKER_CLASSES = ["sr-only", "select-none"];
  function uiMarkerOf(el) {
    const get = (n) => typeof el.getAttribute === "function" ? el.getAttribute(n) : null;
    for (const name of UI_MARKER_ATTRS) {
      const v = get(name);
      if (v !== null && v !== void 0) return name;
    }
    const cls = get("class");
    if (typeof cls === "string") {
      const tokens = cls.split(/\s+/);
      for (const c of UI_MARKER_CLASSES) if (tokens.includes(c)) return `class~${c}`;
    }
    return null;
  }
  function shouldDescend(el) {
    const tag = String(el.tagName ?? "").toLowerCase();
    if (!MARKDOWN_TAG_ALLOWLIST.has(tag)) {
      return { descend: false, reason: "unknown-tag", detail: tag };
    }
    const marker = uiMarkerOf(el);
    if (marker !== null) {
      return { descend: false, reason: "ui-marker", detail: marker };
    }
    return { descend: true };
  }
  function extractBodyText(container) {
    const discarded = [];
    let adopted = "";
    let totalChars = 0;
    function textLengthOf(node) {
      if (node.nodeType === 3) return (node.nodeValue ?? "").length;
      if (node.nodeType !== 1) return 0;
      let n = 0;
      for (const c of node.childNodes ?? []) n += textLengthOf(c);
      return n;
    }
    function walk(node) {
      if (node.nodeType === 3) {
        const t = node.nodeValue ?? "";
        totalChars += t.length;
        adopted += t;
        return;
      }
      if (node.nodeType !== 1) return;
      const verdict = shouldDescend(node);
      if (!verdict.descend) {
        const islands = verdict.reason === "ui-marker" ? findBodyIslands(node) : [];
        const len = textLengthOf(node) - islands.reduce((a, n) => a + textLengthOf(n), 0);
        totalChars += len;
        discarded.push({
          tag: String(node.tagName ?? "").toLowerCase(),
          reason: verdict.reason,
          detail: verdict.detail,
          text_length: len,
          ...identityOf(node),
          ...islands.length > 0 ? { islands: islands.length } : {}
        });
        for (const isl of islands) walk(isl);
        return;
      }
      for (const c of node.childNodes ?? []) walk(c);
    }
    for (const c of container.childNodes ?? []) walk(c);
    return { text: adopted, adoptedChars: adopted.length, totalChars, discarded };
  }
  var MultiRangeSelectionError = class extends Error {
    constructor(gap) {
      super(
        `1つの吹き出しの中で、選択が本文を挟んで飛んでいます。

  挟まれた本文: ${JSON.stringify(gap.slice(0, 60))}

**この形は扱いません。** 飛び飛びの選択を1つのアンカーにすると、
間の本文を落としたまま逐語として保存することになります（不変条件2）。
連続した範囲を選び直してください。`
      );
      this.name = "MultiRangeSelectionError";
      this.gap = gap;
    }
  };
  function collectSelectedRuns(container, selectionOf) {
    if (typeof selectionOf !== "function") {
      throw new TypeError("collectSelectedRuns: selectionOf が必要");
    }
    const runs = [];
    let current = "";
    let before = "";
    let after = "";
    let seen = false;
    let pendingBreak = false;
    const flush = () => {
      if (current !== "") runs.push(current);
      current = "";
    };
    function walk(node) {
      if (node.nodeType === 3) {
        const t = node.nodeValue ?? "";
        const sel = selectionOf(node);
        if (sel === null || sel === void 0 || sel.end <= sel.start) {
          if (seen) after = (after + t).slice(0, RAW_CONTEXT_CHARS);
          else before = (before + t).slice(-RAW_CONTEXT_CHARS);
          return;
        }
        if (seen && after !== "") throw new MultiRangeSelectionError(after);
        if (!seen) before = (before + t.slice(0, sel.start)).slice(-RAW_CONTEXT_CHARS);
        if (pendingBreak) {
          flush();
          pendingBreak = false;
        }
        current += t.slice(sel.start, sel.end);
        seen = true;
        after = (after + t.slice(sel.end)).slice(0, RAW_CONTEXT_CHARS);
        return;
      }
      if (node.nodeType !== 1) return;
      const verdict = shouldDescend(node);
      if (!verdict.descend) {
        if (seen) pendingBreak = true;
        if (verdict.reason === "ui-marker") {
          for (const isl of findBodyIslands(node)) walk(isl);
          if (seen) pendingBreak = true;
        }
        return;
      }
      const block = BLOCK_BOUNDARY_TAGS.has(String(node.tagName ?? "").toLowerCase());
      if (block && seen) pendingBreak = true;
      for (const c of node.childNodes ?? []) walk(c);
      if (block && seen) pendingBreak = true;
    }
    for (const c of container.childNodes ?? []) walk(c);
    flush();
    return { runs, rawContextBefore: before, rawContextAfter: after };
  }
  function summarizeDiscarded(discarded) {
    if (!discarded || discarded.length === 0) return "  （なし）";
    const byKey = /* @__PURE__ */ new Map();
    for (const d of discarded) {
      const who = [
        d.role !== void 0 ? `role=${d.role}` : null,
        d.data_cds !== void 0 ? `data-cds=${d.data_cds}` : null,
        d.class_head !== void 0 ? `class=${d.class_head}…` : null
      ].filter(Boolean).join(" ");
      const key = d.reason === "unknown-tag" ? `未知のタグ <${d.tag}>${who ? ` [${who}]` : ""}` : `UI 部品 <${d.tag}> (${d.detail})${who ? ` [${who}]` : ""}`;
      const cur = byKey.get(key) ?? { count: 0, chars: 0 };
      cur.count += 1;
      cur.chars += d.text_length;
      byKey.set(key, cur);
    }
    return [...byKey.entries()].sort((a, b) => b[1].chars - a[1].chars).map(([k, v]) => `  ${k} — ${v.count} 件 / ${v.chars} 文字`).join("\n");
  }
  function assertMostlyAdopted(result, minRatio = MIN_ADOPTED_RATIO) {
    const { adoptedChars, totalChars, discarded } = result;
    if (totalChars === 0) return result;
    if (adoptedChars / totalChars < minRatio) {
      throw new SelectionMostlyDiscardedError({ adoptedChars, totalChars, discarded });
    }
    return result;
  }
  function assertAllFragmentsConnected(nodes) {
    const list = [...nodes ?? []];
    if (list.length === 0) return 0;
    let detached = 0;
    for (const n of list) {
      if (n?.isConnected !== true) detached += 1;
    }
    if (detached > 0) {
      throw new DetachedSelectionError({ detachedCount: detached, totalCount: list.length });
    }
    return list.length;
  }

  // src/resolveAnchor.mjs
  function enumerateTextBlocks(conv) {
    if (!conv || !Array.isArray(conv.chat_messages)) {
      throw new Error("resolveAnchor: chat_messages が配列でない");
    }
    const out = [];
    for (const m of conv.chat_messages) {
      if (!m || typeof m.uuid !== "string") continue;
      const content = Array.isArray(m.content) ? m.content : [];
      for (let i = 0; i < content.length; i++) {
        const c = content[i];
        if (!c || c.type !== "text") continue;
        const raw = typeof c.text === "string" ? c.text : "";
        out.push({
          message_uuid: m.uuid,
          content_index: i,
          normalized: normalize(raw),
          raw
        });
      }
    }
    return out;
  }

  // src/rawSpan.mjs
  var SEARCH_MARGIN = 24;
  var MAX_MARGIN = 512;
  var RawSpanNotFoundError = class extends Error {
    constructor({ needle, normOffset, margin }) {
      super(
        `正規化後の位置に対応する原文の範囲を特定できませんでした。
正規化後の開始位置: ${normOffset}
探索した余裕: ±${margin} 文字
対象（先頭40字）: ${JSON.stringify(needle.slice(0, 40))}

normalize() の規則と原文の対応が想定と違う可能性があります。
**近似で確定させないため中止しました。** 位置がずれた excerpt は
逐語のつもりで別の範囲を保存することになり、後から気づけません。`
      );
      this.name = "RawSpanNotFoundError";
      this.needle = needle;
      this.normOffset = normOffset;
    }
  };
  function normalizedPrefixLength(raw, k) {
    return normalize(raw.slice(0, k)).length;
  }
  function lowerBound(raw, target) {
    let lo = 0;
    let hi = raw.length;
    while (lo < hi) {
      const mid = lo + hi >> 1;
      if (normalizedPrefixLength(raw, mid) >= target) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }
  function mapNormalizedSpanToRaw(raw, needle, normOffset) {
    if (typeof raw !== "string") throw new TypeError("mapNormalizedSpanToRaw: raw は文字列");
    if (typeof needle !== "string") throw new TypeError("mapNormalizedSpanToRaw: needle は文字列");
    const leadingWs = needle.length - needle.trimStart().length;
    const trailingWs = needle.length - needle.trimEnd().length;
    const target = needle.trim();
    if (target.length === 0) {
      throw new RawSpanNotFoundError({ needle, normOffset, margin: 0 });
    }
    normOffset += leadingWs;
    needle = target;
    const normEnd = normOffset + needle.length;
    const padLeft = leadingWs > 0;
    const padRight = trailingWs > 0;
    const approxStart = lowerBound(raw, normOffset + 1) - 1;
    const approxEnd = lowerBound(raw, normEnd);
    for (let margin = SEARCH_MARGIN; margin <= MAX_MARGIN; margin *= 2) {
      const found = findNearExact(raw, approxStart, approxEnd, needle, margin);
      if (found !== null) {
        const { start, end } = padWhitespace(raw, found.start, found.end, padLeft, padRight);
        return { start, end, text: raw.slice(start, end) };
      }
    }
    throw new RawSpanNotFoundError({ needle, normOffset, margin: MAX_MARGIN });
  }
  function isWs(ch) {
    return ch !== void 0 && /\s/.test(ch);
  }
  function padWhitespace(raw, start, end, padLeft, padRight) {
    if (padLeft) {
      while (start > 0 && isWs(raw[start - 1])) start--;
    }
    if (padRight) {
      while (end < raw.length && isWs(raw[end])) end++;
    }
    return { start, end };
  }
  function findNearExact(raw, approxStart, approxEnd, needle, margin) {
    if (needle.length === 0) return null;
    const deltas = [0];
    for (let d = 1; d <= margin; d++) deltas.push(-d, d);
    const generousEnd = Math.min(raw.length, approxEnd + margin);
    let start = null;
    for (const ds of deltas) {
      const cand = approxStart + ds;
      if (cand < 0 || cand >= raw.length) continue;
      if (normalize(raw.slice(cand, generousEnd)).startsWith(needle)) {
        start = cand;
        break;
      }
    }
    if (start === null) return null;
    let end = null;
    for (const de of deltas) {
      const cand = approxEnd + de;
      if (cand <= start || cand > raw.length) continue;
      if (normalize(raw.slice(start, cand)) === needle) {
        end = cand;
        break;
      }
    }
    if (end === null) return null;
    while (start < end && normalize(raw.slice(start + 1, end)) === needle) start++;
    while (end > start && normalize(raw.slice(start, end - 1)) === needle) end--;
    return { start, end };
  }
  function mapRunsToRawSpan(raw, runs) {
    if (!Array.isArray(runs) || runs.length === 0) {
      throw new Error("mapRunsToRawSpan: runs が空");
    }
    const spans = runs.map((r) => mapNormalizedSpanToRaw(raw, r.needle, r.normOffset));
    const start = Math.min(...spans.map((s) => s.start));
    const end = Math.max(...spans.map((s) => s.end));
    return {
      start,
      end,
      text: raw.slice(start, end),
      spans: spans.map(({ start: s, end: e }) => ({ start: s, end: e }))
    };
  }

  // src/locateContentBlock.mjs
  var MIN_NORMALIZED_LENGTH = 20;
  function locateContentBlock(conv, selection, opts = {}) {
    if (!selection || typeof selection.normalized_text !== "string") {
      throw new Error("locateContentBlock: selection.normalized_text が必要");
    }
    const needle = selection.normalized_text;
    const prefix = typeof selection.prefix === "string" ? selection.prefix : "";
    const suffix = typeof selection.suffix === "string" ? selection.suffix : "";
    const preferCurrentPath = opts.preferCurrentPath === true;
    const minLength = typeof opts.minLength === "number" ? opts.minLength : MIN_NORMALIZED_LENGTH;
    if (needle.length < minLength) {
      return {
        status: "too_short",
        length: needle.length,
        minimum: minLength,
        reason: `正規化後 ${needle.length} 文字。一意性を担保できないため ${minLength} 文字以上を選択してください。`
      };
    }
    let path = null;
    try {
      path = currentPath(conv);
    } catch (err) {
      if (preferCurrentPath) {
        throw err;
      }
      path = null;
    }
    const branchStateOf = (uuid) => path ? path.branchState(uuid) : "unknown";
    const blocks = enumerateTextBlocks(conv);
    const hits = [];
    for (const b of blocks) {
      let from = 0;
      while (true) {
        const i = b.normalized.indexOf(needle, from);
        if (i < 0) break;
        hits.push({ ...b, offset: i, needle });
        from = i + 1;
      }
    }
    if (hits.length === 0) {
      return {
        status: "not_found",
        reason: `選択テキストが会話 JSON のどの text ブロックにも見つかりません。
選択（正規化後）: ${runEnds(needle.trim())}
UI テキストの混入、または thinking / tool ブロックの選択が疑われます。`
      };
    }
    if (hits.length === 1) {
      return located(hits[0], "unique", branchStateOf);
    }
    const narrowed = hits.filter((h) => {
      const beforeStart = Math.max(0, h.offset - prefix.length);
      const before = h.normalized.slice(beforeStart, h.offset);
      const afterEnd = Math.min(
        h.normalized.length,
        h.offset + needle.length + suffix.length
      );
      const after = h.normalized.slice(h.offset + needle.length, afterEnd);
      const okPrefix = prefix.length === 0 || before.endsWith(prefix) || prefix.endsWith(before);
      const okSuffix = suffix.length === 0 || after.startsWith(suffix) || suffix.startsWith(after);
      return okPrefix && okSuffix;
    });
    if (narrowed.length === 1) {
      return located(narrowed[0], "prefix_suffix", branchStateOf);
    }
    const remaining = narrowed.length > 0 ? narrowed : hits;
    if (preferCurrentPath && path) {
      const onPath = remaining.filter((h) => path.set.has(h.message_uuid));
      if (onPath.length === 1) {
        return located(onPath[0], "current_path", branchStateOf);
      }
    }
    return {
      status: "ambiguous",
      candidates: remaining.map((h) => ({
        message_uuid: h.message_uuid,
        content_index: h.content_index,
        branch_state: branchStateOf(h.message_uuid)
      })),
      reason: `候補が ${remaining.length} 件あり一意に定まりません。選択範囲を広げて再試行してください。`
    };
  }
  function located(hit, matchedBy, branchStateOf) {
    const span = mapNormalizedSpanToRaw(hit.raw, hit.needle ?? hit.matchedNeedle, hit.offset);
    return {
      status: "located",
      message_uuid: hit.message_uuid,
      content_index: hit.content_index,
      matched_by: matchedBy,
      branch_state: branchStateOf(hit.message_uuid),
      excerpt: span.text,
      raw_start: span.start,
      raw_end: span.end
    };
  }
  var MAX_RUN_GAP = 400;
  function locateSelectionRuns(conv, runs, opts = {}) {
    if (!Array.isArray(runs)) throw new Error("locateSelectionRuns: runs が配列でない");
    const minLength = typeof opts.minLength === "number" ? opts.minLength : MIN_NORMALIZED_LENGTH;
    const maxGap = typeof opts.maxGap === "number" ? opts.maxGap : MAX_RUN_GAP;
    const kept = runs.map((r) => {
      const original = String(r ?? "");
      return { original, core: original.trim() };
    }).filter((x) => x.core.length > 0);
    const cleaned = kept.map((x) => x.core);
    if (cleaned.length === 0) {
      return {
        status: "formula_only",
        reason: "選択に本文が含まれていません（数式などの非テキスト要素のみ）。\n数式はアンカーの対象にできません。前後の文を含めて選択し直してください。"
      };
    }
    const totalLength = cleaned.reduce((a, r) => a + r.length, 0);
    if (totalLength < minLength) {
      return {
        status: "too_short",
        length: totalLength,
        minimum: minLength,
        reason: `連続部分の合計が正規化後 ${totalLength} 文字。一意性を担保できないため ${minLength} 文字以上を選択してください。`
      };
    }
    if (kept.length === 1) {
      return locateContentBlock(conv, { ...opts, normalized_text: kept[0].original }, opts);
    }
    let path = null;
    try {
      path = currentPath(conv);
    } catch {
      path = null;
    }
    const branchStateOf = (uuid) => path ? path.branchState(uuid) : "unknown";
    const blocks = enumerateTextBlocks(conv);
    const solutions = [];
    for (const b of blocks) {
      for (const first of allOffsets(b.normalized, cleaned[0])) {
        const offsets2 = [first];
        let cursor = first + cleaned[0].length;
        let ok = true;
        for (let i = 1; i < cleaned.length; i++) {
          const at = b.normalized.indexOf(cleaned[i], cursor);
          if (at < 0) {
            ok = false;
            break;
          }
          if (at - cursor > maxGap) {
            ok = false;
            break;
          }
          offsets2.push(at);
          cursor = at + cleaned[i].length;
        }
        if (ok) solutions.push({ block: b, offsets: offsets2 });
      }
    }
    if (solutions.length === 0) {
      const k = longestOrderedPrefix(blocks, cleaned, maxGap);
      return {
        status: "not_found",
        failed_run: k,
        reason: `連続部分が会話 JSON 上で順序どおりに見つかりません。
止まったのは ${cleaned.length} 個中 ${k + 1} 個目: ${runEnds(cleaned[k])}
UI テキストの混入、または選択が複数メッセージにまたがっている可能性があります。`
      };
    }
    if (solutions.length > 1) {
      return {
        status: "ambiguous",
        candidates: solutions.map((s) => ({
          message_uuid: s.block.message_uuid,
          content_index: s.block.content_index,
          branch_state: branchStateOf(s.block.message_uuid)
        })),
        reason: `候補が ${solutions.length} 件あり一意に定まりません。選択範囲を広げて再試行してください。`
      };
    }
    const { block, offsets } = solutions[0];
    const span = mapRunsToRawSpan(
      block.raw,
      kept.map((x, i) => {
        const lead = x.original.length - x.original.trimStart().length;
        return { needle: x.original, normOffset: Math.max(0, offsets[i] - lead) };
      })
    );
    return {
      status: "located",
      message_uuid: block.message_uuid,
      content_index: block.content_index,
      matched_by: "runs",
      branch_state: branchStateOf(block.message_uuid),
      excerpt: span.text,
      // 間の LaTeX を原文のまま含む（逐語）
      raw_start: span.start,
      raw_end: span.end,
      runs: cleaned.length
    };
  }
  function longestOrderedPrefix(blocks, runs, maxGap) {
    let best = 0;
    for (const b of blocks) {
      for (const first of allOffsets(b.normalized, runs[0])) {
        let n = 1;
        let cursor = first + runs[0].length;
        for (; n < runs.length; n++) {
          const at = b.normalized.indexOf(runs[n], cursor);
          if (at < 0 || at - cursor > maxGap) break;
          cursor = at + runs[n].length;
        }
        if (n > best) best = n;
        if (best === runs.length - 1) return best;
      }
    }
    return Math.min(best, runs.length - 1);
  }
  function runEnds(run, edge = 16) {
    const s = String(run);
    return s.length <= edge * 2 + 1 ? `「${s}」` : `「${s.slice(0, edge)}…${s.slice(-edge)}」（${s.length} 字）`;
  }
  function allOffsets(hay, needle) {
    const out = [];
    let from = 0;
    while (true) {
      const i = hay.indexOf(needle, from);
      if (i < 0) break;
      out.push(i);
      from = i + 1;
    }
    return out;
  }

  // src/blockId.mjs
  var BLOCK_ID_LENGTH = 6;
  var BASE36_SPACE = 36n ** BigInt(BLOCK_ID_LENGTH);
  function dedupeKey(anchor) {
    if (!anchor || typeof anchor !== "object") {
      throw new TypeError("dedupeKey: anchor が必要");
    }
    const { message_uuid, content_index, text_hash } = anchor;
    if (typeof message_uuid !== "string" || message_uuid.length === 0) {
      throw new Error("dedupeKey: message_uuid が欠落");
    }
    if (!Number.isInteger(content_index) || content_index < 0) {
      throw new Error(
        `dedupeKey: content_index が非負整数でない (${content_index})`
      );
    }
    if (typeof text_hash !== "string" || text_hash.length === 0) {
      throw new Error("dedupeKey: text_hash が欠落");
    }
    return `${message_uuid}:${content_index}:${text_hash}`;
  }
  function blockId(keyOrAnchor) {
    const key = typeof keyOrAnchor === "string" ? keyOrAnchor : dedupeKey(keyOrAnchor);
    const digest = sha256Bytes(new TextEncoder().encode(key));
    let hex = "";
    for (let i = 0; i < 8; i++) hex += digest[i].toString(16).padStart(2, "0");
    const head = BigInt("0x" + hex);
    return (head % BASE36_SPACE).toString(36).padStart(BLOCK_ID_LENGTH, "0");
  }
  function assertNoDuplicateDedupeKeys(anchors) {
    if (!Array.isArray(anchors)) {
      throw new TypeError("assertNoDuplicateDedupeKeys: anchors が配列でない");
    }
    const seen = /* @__PURE__ */ new Map();
    anchors.forEach((a, i) => {
      const key = dedupeKey(a);
      const at = a.id !== void 0 && a.id !== null ? a.id : `index ${i}`;
      const list = seen.get(key);
      if (list === void 0) seen.set(key, [at]);
      else list.push(at);
    });
    const dupes = [...seen.entries()].filter(([, list]) => list.length > 1);
    if (dupes.length === 0) return;
    const detail = dupes.map(([key, list]) => `  - ${key}
      該当する行: ${list.join(" , ")}`).join("\n");
    throw new Error(
      `dedupe_key が重複しています（${dupes.length} 件）:
${detail}

同じ dedupe_key の行が複数あると、同一の block_id が1つのノートに複数出力され、Notes/ からのブロック参照が不定になります。
upsert の冪等性が破れています。次を確認してください（SPEC §7.4）:
  ・同じ選択を別のタブ・別の端末から同時に捕捉しなかったか（直列送信はタブ1つしか覆わない）
  ・タイムアウトしたあと、すぐに再捕捉しなかったか
  ・anchors を書く経路が増えていないか
重複行を削除する前に、どちらが正しいかを人間が判断すること（不変条件3）。`
    );
  }
  function resolveGroupBlockIds(anchors) {
    if (!Array.isArray(anchors)) {
      throw new TypeError("resolveGroupBlockIds: anchors が配列でない");
    }
    const representative = /* @__PURE__ */ new Map();
    for (const a of anchors) {
      const gid = a.group_id;
      if (gid === null || gid === void 0 || gid === "") continue;
      const seq = normalizeGroupSeq(a.group_seq);
      const cur = representative.get(gid);
      if (cur === void 0 || seq < normalizeGroupSeq(cur.group_seq)) {
        representative.set(gid, a);
      } else if (seq === normalizeGroupSeq(cur.group_seq)) {
        throw new Error(
          `resolveGroupBlockIds: group ${gid} に group_seq=${seq} が重複している（代表アンカーが一意に定まらない）`
        );
      }
    }
    const out = /* @__PURE__ */ new Map();
    for (const a of anchors) {
      const key = dedupeKey(a);
      const gid = a.group_id;
      const rep = gid === null || gid === void 0 || gid === "" ? a : representative.get(gid);
      out.set(key, blockId(rep));
    }
    return out;
  }
  function normalizeGroupSeq(v) {
    if (!Number.isInteger(v)) {
      throw new Error(`resolveGroupBlockIds: group_seq が整数でない (${v})`);
    }
    return v;
  }
  var REQUIRED_ANCHOR_FIELDS = [
    "conversation_id",
    "message_uuid",
    "text_hash",
    "normalized_text",
    "excerpt"
  ];
  function assertRequiredFieldsPresent(anchors) {
    if (!Array.isArray(anchors)) {
      throw new TypeError("assertRequiredFieldsPresent: anchors が配列でない");
    }
    const missing = [];
    anchors.forEach((a, i) => {
      const at = a?.id !== void 0 && a?.id !== null ? a.id : `index ${i}`;
      for (const f of REQUIRED_ANCHOR_FIELDS) {
        const v = a?.[f];
        if (v === void 0 || v === null || String(v).trim() === "") {
          missing.push({ at, field: f });
        }
      }
      if (!Number.isInteger(a?.content_index) || a.content_index < 0) {
        missing.push({ at, field: "content_index" });
      }
    });
    if (missing.length === 0) return anchors.length;
    const byField = /* @__PURE__ */ new Map();
    for (const m of missing) {
      if (!byField.has(m.field)) byField.set(m.field, []);
      byField.get(m.field).push(m.at);
    }
    const detail = [...byField.entries()].map(([f, ats]) => `  ${f} — ${ats.length} 件: ${ats.slice(0, 5).join(", ")}` + (ats.length > 5 ? ` …他 ${ats.length - 5} 件` : "")).join("\n");
    throw new Error(
      "必須列が空のアンカーがあります。生成を中止しました。\n\n" + detail + "\n\n**NocoDB は必須列を強制しません**（UI に Required が無く、空のまま保存できる）。\nschema.json の required は意図の記録であって制約ではないため、\nここで止めています。\n\nとりわけ excerpt が空だと、空の引用が Threads/ に出力され、\nNotes/ からの参照は張られたまま中身だけが無い状態になります。\n**黙って通すと気づく手段がありません**（不変条件2）。\n\n確認する場所: Make の [5] Create Record のマッピングに空欄が無いか。\n"
    );
  }

  // src/buildAnchors.mjs
  var AnchorLocationError = class extends Error {
    constructor(fragment, result) {
      const where = fragment.group_id ? `断片 ${fragment.group_seq + 1} 件目` : "選択範囲";
      const lines = [
        `${where}を会話 JSON 上で特定できませんでした（${result.status}）。`,
        "",
        result.reason ?? "（理由なし）"
      ];
      if (Array.isArray(result.candidates) && result.candidates.length > 0) {
        lines.push("", "  候補:");
        for (const c of result.candidates) {
          lines.push(`    - ${c.message_uuid} #${c.content_index} (${c.branch_state})`);
        }
        lines.push("", "  **もっともらしい候補を選ぶことはしません**（不変条件7）。");
      }
      super(lines.join("\n"));
      this.name = "AnchorLocationError";
      this.status = result.status;
      this.candidates = result.candidates ?? [];
      this.fragment = fragment;
    }
  };
  function parentIndexOf(conv) {
    const idx = /* @__PURE__ */ new Map();
    for (const m of conv?.chat_messages ?? []) {
      if (typeof m?.uuid === "string") idx.set(m.uuid, m.parent_message_uuid ?? null);
    }
    return idx;
  }
  async function buildAnchors({ conv, conversationId, fragments, capturedAt }) {
    if (!Array.isArray(fragments) || fragments.length === 0) {
      throw new Error("buildAnchors: fragments が空です（捕捉の側が壊れています）");
    }
    if (typeof conversationId !== "string" || conversationId === "") {
      throw new TypeError("buildAnchors: conversationId が必要");
    }
    const at = capturedAt ?? (/* @__PURE__ */ new Date()).toISOString();
    const parents = parentIndexOf(conv);
    const located2 = [];
    for (const f of fragments) {
      const runs = (f.runs ?? []).map((r) => normalize(r));
      const result = locateSelectionRuns(conv, runs, {
        prefix: f.prefix ?? "",
        suffix: f.suffix ?? ""
      });
      if (result.status !== "located") throw new AnchorLocationError(f, result);
      if (result.branch_state !== "current" && result.branch_state !== "abandoned") {
        throw new Error(
          `branch_state を決められません（${result.branch_state}）。
current_leaf_message_uuid からの遡上に失敗しています（SPEC §3.6）。
**推測して current と書きません**（不変条件7）。`
        );
      }
      located2.push({ fragment: f, result });
    }
    const seqOf = /* @__PURE__ */ new Map();
    const staged = [];
    for (const { fragment: f, result } of located2) {
      const excerpt = result.excerpt;
      const normalized_text = normalize(excerpt);
      const blockKey = `${result.message_uuid}:${result.content_index}`;
      const seq = seqOf.get(blockKey) ?? 0;
      seqOf.set(blockKey, seq + 1);
      staged.push({
        conversation_id: conversationId,
        message_uuid: result.message_uuid,
        content_index: result.content_index,
        parent_message_uuid: parents.get(result.message_uuid) ?? null,
        group_id: f.group_id ?? null,
        group_seq: f.group_seq,
        seq,
        sender: f.sender,
        excerpt,
        normalized_text,
        text_hash: await textHash(normalized_text),
        normalize_version: NORMALIZE_VERSION,
        prefix: f.prefix ?? "",
        suffix: f.suffix ?? "",
        branch_state: result.branch_state,
        // **いま照合できたのだから orphaned ではない。** 照合失敗はここへ来ない
        // （上で中止している）。
        orphaned: false,
        captured_at: at,
        // **照合が成功した時刻である。** 捕捉時刻と同じ値になるが、意味が違う。
        // 再同期では照合に成功したときだけ更新される（SPEC §7.3）。
        resolved_at: at
      });
    }
    const blockIds = resolveGroupBlockIds(staged);
    return staged.map((a) => {
      const key = dedupeKey(a);
      return { ...a, dedupe_key: key, block_id: blockIds.get(key) };
    });
  }

  // src/teeHook.mjs
  var HOOK_ROUTES = Object.freeze({
    "anchor-sync": Object.freeze({ maxBytes: 256 * 1024 }),
    chat: Object.freeze({ maxBytes: 4 * 1024 * 1024 })
  });
  var HookSettingError = class extends Error {
    constructor(message) {
      super(message);
      this.name = "HookSettingError";
    }
  };
  var HookResponseError = class extends Error {
    constructor(message, { status } = {}) {
      super(message);
      this.name = "HookResponseError";
      this.status = status;
    }
  };
  var LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
  var DOMAIN_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);
  function normalizeHookDomain(raw) {
    if (typeof raw !== "string") throw new HookSettingError("受け口のドメインが未設定です。");
    const d = raw.trim().toLowerCase();
    if (d === "") throw new HookSettingError("受け口のドメインが空です。");
    if (/[/:]/.test(d)) {
      throw new HookSettingError(
        "受け口のドメインに「/」か「:」が入っています。\n**ドメインだけ**を貼ってください（例: example.com）。`https://` もパスも付けません。"
      );
    }
    if (d.startsWith("hook.")) {
      throw new HookSettingError(
        "受け口のドメインが `hook.` で始まっています。\n`hook.` は userscript が付けます。**その後ろだけ**を貼ってください（例: example.com）。"
      );
    }
    if (!DOMAIN_RE.test(d)) {
      throw new HookSettingError(
        "受け口のドメインの形ではありません（英小文字・数字・ハイフンとドットだけ。例: example.com）。"
      );
    }
    return d;
  }
  function hookUrl(domain, route) {
    if (!Object.hasOwn(HOOK_ROUTES, route)) {
      throw new TypeError(`hookUrl: 知らない経路です: ${String(route)}`);
    }
    return `https://hook.${normalizeHookDomain(domain)}/${route}`;
  }
  function hookHeaders(token) {
    if (typeof token !== "string" || token.trim() === "") {
      throw new HookSettingError("受け口のトークンが未設定です。");
    }
    const t = token.trim();
    if (/\s/.test(t)) {
      throw new HookSettingError(
        "受け口のトークンに空白か改行が入っています（貼り付けで混ざった可能性があります）。\nトークンだけを貼り直してください。**値はここに表示しません。**"
      );
    }
    return { "Content-Type": "application/json", Authorization: `Bearer ${t}` };
  }
  function utf8Bytes(s) {
    return new TextEncoder().encode(s).length;
  }
  function assertWithinHookLimit(body, route) {
    const cfg = HOOK_ROUTES[route];
    if (!cfg) throw new TypeError(`assertWithinHookLimit: 知らない経路です: ${String(route)}`);
    if (typeof body !== "string" || body.length === 0) {
      throw new TypeError("assertWithinHookLimit: 本文が空です（受け口は空の本文を 400 で断ります）");
    }
    const bytes = utf8Bytes(body);
    if (bytes > cfg.maxBytes) {
      throw new Error(
        `本文が受け口の上限を超えています（${bytes} バイト > ${cfg.maxBytes} バイト。経路 ${route}）。
**削って送ることはしません**（欠けた記録を正本に入れない）。送らずに止めます。`
      );
    }
    return bytes;
  }
  function explainStatus(status, route) {
    switch (status) {
      case 401:
        return `トークンが受け口と合いません（401）。
経路 ${route} のトークンを貼り直してください（ユーザースクリプト拡張のストレージ）。`;
      case 404:
        return `経路 ${route} が受け口で閉じているか、ドメインが違います（404）。
受け口は、トークンが登録されていない経路と、止めてある経路を 404 で返します。
ドメインを確かめ、正しければ C2 の側で経路が開いているかを確かめてください。`;
      case 413:
        return "本文が受け口の上限を超えました（413）。";
      case 400:
      case 405:
      case 415:
        return `受け口が形を断りました（${status}）。**userscript の誤りです**（送り方が契約と違う）。`;
      case 503:
        return "受け口がこの経路を受けられない状態です（503）。C2 の側の設定を確かめてください。";
      default:
        return status >= 500 ? `受け口の内部で失敗しました（${status}）。少し待ってから送り直してください。` : `受け口が想定外の状態を返しました（${status}）。`;
    }
  }
  function readHookReceipt(response, { route } = {}) {
    if (response === null || typeof response !== "object") {
      throw new TypeError("readHookReceipt: response が必要");
    }
    const { status, body } = response;
    if (status !== 202) {
      throw new HookResponseError(explainStatus(status, route), { status });
    }
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new HookResponseError(
        "受け口の応答が JSON ではありません（状態は 202）。\n**別の物に届いている可能性があります**（ドメインを確かめてください）。",
        { status }
      );
    }
    const keys = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed).sort().join(",") : "";
    if (keys !== "id,ok" || parsed.ok !== true || typeof parsed.id !== "string" || parsed.id === "") {
      throw new HookResponseError(
        `受け口の応答が契約の形ではありません（期待: {"ok":true,"id":"…"}）。
  受け取ったキー: ${keys || "（無し）"}
**知っている形だけを成功とします**（P-01）。`,
        { status }
      );
    }
    return { ok: true, id: parsed.id };
  }
  async function sendToHook({ url, token, body, route, transport }) {
    if (typeof transport !== "function") {
      throw new TypeError("sendToHook: transport が必要（通信は注入する）");
    }
    if (typeof url !== "string" || !url.startsWith("https://hook.") || !url.endsWith(`/${route}`)) {
      throw new TypeError(`sendToHook: url が経路 ${route} の受け口の形ではありません`);
    }
    const headers = hookHeaders(token);
    const bytes = assertWithinHookLimit(body, route);
    const response = await transport({ url, body, headers });
    return { ...readHookReceipt(response, { route }), bytes };
  }

  // src/sendPayload.mjs
  function assertSendable(anchors, opts = {}) {
    if (!Array.isArray(anchors)) {
      throw new TypeError("assertSendable: anchors が配列でない");
    }
    if (anchors.length === 0) {
      throw new Error(
        "assertSendable: 送るアンカーが0件です。\n**「送るものが無い」を成功として扱いません。**\n選択があったのに0件になったなら、捕捉か分割の側が壊れています。"
      );
    }
    assertRequiredFieldsPresent(anchors);
    assertSingleNormalizeVersion(
      anchors,
      opts.expectedNormalizeVersion === void 0 ? {} : { expected: opts.expectedNormalizeVersion }
    );
    assertNoDuplicateDedupeKeys(anchors);
  }
  var ANCHOR_ROUTE = "anchor-sync";
  var ANCHOR_RECORD_COLUMNS = Object.freeze([
    "dedupe_key",
    "conversation_id",
    "message_uuid",
    "content_index",
    "parent_message_uuid",
    "group_id",
    "group_seq",
    "seq",
    "sender",
    "excerpt",
    "normalized_text",
    "text_hash",
    "normalize_version",
    "prefix",
    "suffix",
    "block_id",
    "branch_state",
    "orphaned",
    "captured_at",
    "resolved_at"
  ]);
  var DEDUPE_KEY_MAX = 200;
  function anchorRequestBody(anchor) {
    if (Array.isArray(anchor) || anchor === null || typeof anchor !== "object") {
      throw new TypeError(
        "anchorRequestBody: アンカーを1件だけ渡してください（配列は受け取りません）。\n経路 anchor-sync の本文は record を1つだけ持つ形です。"
      );
    }
    const extra = Object.keys(anchor).filter((k) => !ANCHOR_RECORD_COLUMNS.includes(k));
    if (extra.length > 0) {
      throw new Error(
        `anchorRequestBody: 正典に無い列を持っています: ${extra.join(", ")}
**黙って落としません**（許可リスト。P-01）。nocodb/schema.json と buildAnchors() のずれです。`
      );
    }
    const missing = ANCHOR_RECORD_COLUMNS.filter((k) => !Object.hasOwn(anchor, k) || anchor[k] === void 0);
    if (missing.length > 0) {
      throw new Error(
        `anchorRequestBody: 列が足りません: ${missing.join(", ")}
値が無い列は null で持ってください（キーごと欠けた行は送りません）。`
      );
    }
    if (typeof anchor.dedupe_key !== "string" || anchor.dedupe_key === "") {
      throw new Error("anchorRequestBody: dedupe_key がありません");
    }
    if (anchor.dedupe_key.length > DEDUPE_KEY_MAX) {
      throw new Error(
        `anchorRequestBody: dedupe_key が経路の上限（${DEDUPE_KEY_MAX} 字）を超えています（${anchor.dedupe_key.length} 字）。`
      );
    }
    const record = {};
    for (const k of ANCHOR_RECORD_COLUMNS) record[k] = anchor[k];
    return JSON.stringify({ v: 1, kind: "anchor", dedupe_key: anchor.dedupe_key, record });
  }
  var PartialSendError = class extends Error {
    constructor({ total, savedCount, failedIndex, cause }) {
      const rest = total - savedCount - 1;
      super(
        `${total} 件中 ${savedCount} 件を受け口が受け付けました。${failedIndex + 1} 件目で止まりました。
残り ${rest} 件は送っていません。

  止まった理由:
${String(cause?.message ?? cause).split("\n").map((l) => `    ${l}`).join("\n")}

**同じ選択をもう一度捕捉して構いません。** C2 の取り込みは dedupe_key で重ねるので、
受け付け済みのものをもう一度送っても行は増えません（D-33）。
応答が返らずに止まった場合は、受け口に届いている可能性があります（それでも重ねて送って構いません）。`
      );
      this.name = "PartialSendError";
      this.total = total;
      this.savedCount = savedCount;
      this.failedIndex = failedIndex;
      this.cause = cause;
    }
  };
  var sendQueueTail = Promise.resolve();
  function postAnchors(args) {
    const run = () => sendAll(args);
    const result = sendQueueTail.then(run, run);
    sendQueueTail = result.catch(() => {
    });
    return result;
  }
  async function sendAll({
    anchors,
    domain,
    token,
    transport,
    expectedNormalizeVersion
  }) {
    if (typeof transport !== "function") {
      throw new TypeError("postAnchors: transport が必要（通信は注入する）");
    }
    const url = hookUrl(domain, ANCHOR_ROUTE);
    hookHeaders(token);
    assertSendable(anchors, { expectedNormalizeVersion });
    const bodies = anchors.map((a, i) => {
      if (typeof a.dedupe_key !== "string" || a.dedupe_key === "") {
        throw new Error(
          `postAnchors: ${i + 1} 件目に dedupe_key がありません（buildAnchors() が付けるはずの列です）。`
        );
      }
      const derived = dedupeKey(a);
      if (a.dedupe_key !== derived) {
        throw new Error(
          `postAnchors: ${i + 1} 件目の dedupe_key が、導出した値と一致しません。

  列の値   : ${a.dedupe_key}
  導出した値: ${derived}

**C2 は列の値で重ね、重複検知は導出した値で見ています。**
食い違ったまま送ると、門番が見ている key と実際に書かれる key が別物になります。`
        );
      }
      try {
        return anchorRequestBody(a);
      } catch (e) {
        throw new Error(`postAnchors: ${i + 1} 件目を本文にできません。
${e.message}`);
      }
    });
    const ids = [];
    for (const [i, body] of bodies.entries()) {
      try {
        const r = await sendToHook({ url, token, body, route: ANCHOR_ROUTE, transport });
        ids.push(r.id);
      } catch (cause) {
        throw new PartialSendError({
          total: anchors.length,
          savedCount: i,
          failedIndex: i,
          cause
        });
      }
    }
    return { ok: true, count: anchors.length, ids };
  }

  // userscript/hookSettings.mjs
  var store = {
    get(key, fallback) {
      return typeof GM_getValue === "function" ? GM_getValue(key, fallback) : fallback;
    },
    set(key, value) {
      if (typeof GM_setValue === "function") GM_setValue(key, value);
    }
  };
  var HOOK_SETTING_KEYS = Object.freeze({
    domain: "hookDomain",
    token: "hookToken"
  });
  function requireHookSettings({ route }) {
    let domain = store.get(HOOK_SETTING_KEYS.domain, "");
    if (!domain) {
      const input = window.prompt(
        "C2 の受け口のドメインを入力してください（`hook.` を付けない。例: example.com）。\n（ユーザースクリプト拡張のストレージに保存されます。ソースには書きません）",
        ""
      );
      if (!input) throw new Error("受け口のドメインが未設定です。設定するまで送信できません。");
      domain = normalizeHookDomain(input);
      store.set(HOOK_SETTING_KEYS.domain, domain);
    }
    let token = store.get(HOOK_SETTING_KEYS.token, "");
    if (!token) {
      const input = window.prompt(
        `受け口の経路 ${route} のトークンを入力してください。
（ユーザースクリプト拡張のストレージに保存されます。ソースには書きません）`,
        ""
      );
      if (!input) throw new Error(`経路 ${route} のトークンが未設定です。設定するまで送信できません。`);
      hookHeaders(input);
      token = input.trim();
      store.set(HOOK_SETTING_KEYS.token, token);
    }
    return { domain, token };
  }
  var gmPostTransport = ({ url, body, headers }) => new Promise((resolve, reject) => {
    if (typeof GM_xmlhttpRequest !== "function") {
      reject(new Error("GM_xmlhttpRequest がありません。@grant を確認してください。"));
      return;
    }
    GM_xmlhttpRequest({
      method: "POST",
      url,
      headers,
      data: body,
      timeout: 3e4,
      onload: (res) => resolve({ status: res.status, body: res.responseText }),
      onerror: () => reject(new Error(`受け口へ送信できません: ${url}（ネットワークか、拡張の確認ダイアログで拒否された）`)),
      ontimeout: () => reject(new Error("受け口がタイムアウトしました（30 秒）"))
    });
  });

  // userscript/main.mjs
  var CONFIG_KEYS = Object.freeze({
    hotkey: "hotkey"
  });
  var DEFAULT_HOTKEY = "Ctrl+Shift+A";
  function matchesHotkey(e, spec) {
    const parts = String(spec).split("+").map((s) => s.trim().toLowerCase());
    const key = parts.pop();
    const want = new Set(parts);
    if (want.has("ctrl") !== e.ctrlKey) return false;
    if (want.has("shift") !== e.shiftKey) return false;
    if (want.has("alt") !== e.altKey) return false;
    if (want.has("meta") !== e.metaKey) return false;
    return String(e.key ?? "").toLowerCase() === key;
  }
  var sameOriginTransport = (url) => fetch(url, { credentials: "include" });
  function notify(kind, title, detail) {
    const box = document.createElement("div");
    box.setAttribute("data-anchor-sync-notice", kind);
    Object.assign(box.style, {
      position: "fixed",
      right: "16px",
      bottom: "16px",
      zIndex: "2147483647",
      maxWidth: "520px",
      padding: "12px 14px",
      borderRadius: "8px",
      font: "13px/1.6 system-ui, sans-serif",
      whiteSpace: "pre-wrap",
      color: "#fff",
      background: { ok: "#2d7", info: "#567" }[kind] ?? "#c33",
      boxShadow: "0 4px 16px rgba(0,0,0,.3)"
    });
    box.textContent = `${title}

${detail ?? ""}`.trimEnd();
    box.addEventListener("click", () => box.remove());
    document.body.appendChild(box);
    if (kind === "ok") setTimeout(() => box.remove(), 15e3);
    (kind === "error" ? console.error : console.log)(`[anchor-sync] ${title}
${detail ?? ""}`);
    return box;
  }
  function selectedContainers(selection) {
    const found = [];
    for (const { selector, sender } of BODY_CONTAINERS) {
      for (const el of document.querySelectorAll(selector)) {
        for (let i = 0; i < selection.rangeCount; i += 1) {
          if (selection.getRangeAt(i).intersectsNode(el)) {
            found.push({ el, sender });
            break;
          }
        }
      }
    }
    found.sort((a, b) => {
      const rel = a.el.compareDocumentPosition(b.el);
      if (rel & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (rel & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });
    return found;
  }
  function selectionRangeReader(selection) {
    const ranges = [];
    for (let i = 0; i < selection.rangeCount; i += 1) ranges.push(selection.getRangeAt(i));
    return (node) => {
      const len = (node.nodeValue ?? "").length;
      for (const r of ranges) {
        if (!r.intersectsNode(node)) continue;
        const start = r.startContainer === node ? r.startOffset : 0;
        const end = r.endContainer === node ? r.endOffset : len;
        if (end > start) return { start, end };
      }
      return null;
    };
  }
  async function capture() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      const n = notify(
        "info",
        "選択がありません",
        "ホットキーは届いています。ページ上の選択が空でした（選択し直してから押してください）。"
      );
      setTimeout(() => n.remove(), 5e3);
      return;
    }
    const pending = notify("info", "捕捉しています…", "会話を取得して照合し、1件ずつ送ります。押し直さないでください。");
    try {
      await captureSelection(selection);
    } finally {
      pending.remove();
    }
  }
  async function captureSelection(selection) {
    const hook = requireHookSettings({ route: "anchor-sync" });
    assertBodyContainersPresent(document, BODY_CONTAINER_SELECTORS);
    const nodes = [];
    for (let i = 0; i < selection.rangeCount; i += 1) {
      nodes.push(selection.getRangeAt(i).commonAncestorContainer);
    }
    assertAllFragmentsConnected(nodes);
    const containers = selectedContainers(selection);
    if (containers.length === 0) {
      throw new Error(
        "選択が本文の外にあります。\nthinking / ツールの表示 / UI テキストだけを選んでいませんか（SPEC §4.5）。"
      );
    }
    for (const { el } of containers) assertMostlyAdopted(extractBodyText(el));
    const readRange = selectionRangeReader(selection);
    const pieces = containers.map(({ el, sender }, i) => {
      const got = collectSelectedRuns(el, readRange);
      return {
        // **不透明トークンである。** 同一吹き出しの判定にだけ使い、下流へ渡さない
        // （message_uuid は §4.6 の照合で決める）。
        messageKey: `bubble-${i}`,
        runs: got.runs,
        sender,
        selectedText: got.runs.join(""),
        rawContextBefore: got.rawContextBefore,
        rawContextAfter: got.rawContextAfter
      };
    });
    const split = splitSelection(pieces, { groupId: crypto.randomUUID() });
    if (split.discarded.length > 0) {
      console.warn("[anchor-sync] 破棄した断片", split.discarded);
    }
    const dropped = new Set(split.discarded.map((d) => d.source_index));
    const kept = pieces.filter((_, i) => !dropped.has(i));
    if (kept.length !== split.fragments.length) {
      throw new Error(
        `断片の対応が取れません（pieces ${kept.length} / fragments ${split.fragments.length}）。
**推測して並べ直しません**（不変条件7）。`
      );
    }
    const conversationUuid = conversationIdFromPath(location.pathname);
    const org = selectOrg(await fetchOrgs(sameOriginTransport));
    const conv = await fetchConversation({
      orgUuid: org.uuid,
      conversationUuid,
      transport: sameOriginTransport
    });
    const anchors = await buildAnchors({
      conv,
      conversationId: conversationUuid,
      fragments: split.fragments.map((f, i) => ({
        group_seq: f.group_seq,
        group_id: f.group_id,
        prefix: f.prefix,
        suffix: f.suffix,
        runs: kept[i].runs,
        sender: kept[i].sender
      }))
    });
    const result = await postAnchors({
      anchors,
      domain: hook.domain,
      token: hook.token,
      transport: gmPostTransport
    });
    notify(
      "ok",
      `${result.count} 件を C2 の受け口が受け付けました`,
      "取り込みは数分以内に C2 の側で行われます。"
    );
  }
  function install() {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
      return;
    }
    const hotkey = store.get(CONFIG_KEYS.hotkey, DEFAULT_HOTKEY);
    window.addEventListener("keydown", (e) => {
      if (!matchesHotkey(e, hotkey)) return;
      e.preventDefault();
      capture().catch((err) => {
        const title = err.name === "PartialSendError" ? "途中で止まりました" : err.name === "HookSettingError" ? "受け口の設定を確かめてください" : err.name === "Error" ? "中止しました" : err.name;
        notify("error", title, err.message);
      });
    }, true);
    const build = "anchor-sync-build:4111199ac5b5".split(":")[1];
    console.log(`[anchor-sync] 起動しました v${"0.2.2"} build ${build}（${hotkey}）。変更するには GM_setValue('hotkey', …）`);
  }
  install();
  var publicApi = { normalize, NORMALIZE_VERSION };
  if (typeof globalThis !== "undefined") {
    globalThis.__CLAUDE_ANCHOR_SYNC__ = publicApi;
  }
})();
