// ==UserScript==
// @name          claude-chat-capture
// @namespace     https://github.com/xcsbkv
// @version       0.1.1
// @description   claude.ai の会話を木ごと全文で C2 へ送る（開いたスレッドは即時、ほかは更新された会話を数分おきに）
// @author        xcsbkv
// @match         https://claude.ai/*
// @grant         GM_getValue
// @grant         GM_setValue
// @grant         GM_xmlhttpRequest
// @run-at        document-idle
// @noframes
// @updateURL     https://raw.githubusercontent.com/xcsbkv/claude-anchor-sync-userscript/main/claude-chat-capture.user.js
// @downloadURL   https://raw.githubusercontent.com/xcsbkv/claude-anchor-sync-userscript/main/claude-chat-capture.user.js
// @homepageURL   https://github.com/xcsbkv/claude-anchor-sync-userscript
// ==/UserScript==
(() => {
  // src/currentPath.mjs
  var ROOT_SENTINEL = "00000000-0000-4000-8000-000000000000";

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
  function buildConversationUrl(orgUuid2, conversationUuid) {
    for (const [name, v] of [["orgUuid", orgUuid2], ["conversationUuid", conversationUuid]]) {
      if (typeof v !== "string" || v.length === 0) {
        throw new TypeError(`buildConversationUrl: ${name} が必要`);
      }
    }
    const q = new URLSearchParams(REQUIRED_QUERY).toString();
    return `/api/organizations/${orgUuid2}/chat_conversations/${conversationUuid}?${q}`;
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
  async function fetchConversation({ orgUuid: orgUuid2, conversationUuid, transport }) {
    if (typeof transport !== "function") throw new TypeError("fetchConversation: transport が必要");
    const url = buildConversationUrl(orgUuid2, conversationUuid);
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

  // src/chatCapture.mjs
  var CHAT_ROUTE = "chat";
  var LIST_PAGE_SIZE = 50;
  var MAX_LIST_PAGES = 40;
  var CHAT_LIMITS = Object.freeze({
    conversationId: 200,
    title: 1e3,
    project: 200,
    model: 100,
    messageUuid: 200,
    parentUuid: 200,
    projectId: 200,
    projectName: 400
  });
  var UUID_RE2 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var LIST_WRAPPER_KEYS = Object.freeze(["data", "conversations", "chat_conversations", "projects", "items", "results"]);
  var ChatCaptureError = class extends Error {
    constructor(message) {
      super(message);
      this.name = "ChatCaptureError";
    }
  };
  var ChatDetailBehindError = class extends ChatCaptureError {
    constructor(message) {
      super(message);
      this.name = "ChatDetailBehindError";
    }
  };
  function assertPage({ limit, offset }) {
    if (!Number.isInteger(limit) || limit <= 0) throw new TypeError("limit は正の整数");
    if (!Number.isInteger(offset) || offset < 0) throw new TypeError("offset は 0 以上の整数");
  }
  function buildConversationListUrl(orgUuid2, page) {
    if (typeof orgUuid2 !== "string" || orgUuid2 === "") throw new TypeError("orgUuid が必要");
    assertPage(page);
    return `/api/organizations/${orgUuid2}/chat_conversations?limit=${page.limit}&offset=${page.offset}`;
  }
  function buildProjectListUrl(orgUuid2, page) {
    if (typeof orgUuid2 !== "string" || orgUuid2 === "") throw new TypeError("orgUuid が必要");
    assertPage(page);
    return `/api/organizations/${orgUuid2}/projects?limit=${page.limit}&offset=${page.offset}`;
  }
  function describeShape(json) {
    if (Array.isArray(json)) return `配列（${json.length} 件）`;
    if (json === null || typeof json !== "object") return `${json === null ? "null" : typeof json}`;
    return `オブジェクト（鍵: ${Object.keys(json).map((k) => `${k}:${Array.isArray(json[k]) ? "array" : typeof json[k]}`).join(", ") || "無し"}）`;
  }
  function readListPage(json, { what }) {
    if (Array.isArray(json)) return { items: json, hasMore: void 0 };
    if (json !== null && typeof json === "object") {
      const keys = LIST_WRAPPER_KEYS.filter((k) => Array.isArray(json[k]));
      if (keys.length === 1) {
        return { items: json[keys[0]], hasMore: typeof json.has_more === "boolean" ? json.has_more : void 0 };
      }
    }
    throw new ChatCaptureError(
      `${what}の応答が知っている形ではありません: ${describeShape(json)}
**内部 API の形が変わった可能性があります**（【確認 Phase 2】）。推測して読まずに止めます。`
    );
  }
  function timeOf(v) {
    if (typeof v !== "string" || v === "") return NaN;
    return Date.parse(v);
  }
  function readListItem(item, { position }) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new ChatCaptureError(`会話の一覧の ${position} 件目がオブジェクトではありません。`);
    }
    if (typeof item.uuid !== "string" || !UUID_RE2.test(item.uuid)) {
      throw new ChatCaptureError(`会話の一覧の ${position} 件目に uuid がありません（鍵: ${Object.keys(item).join(", ")}）。`);
    }
    const updatedAt = timeOf(item.updated_at);
    if (Number.isNaN(updatedAt)) {
      throw new ChatCaptureError(
        `会話の一覧の ${position} 件目に updated_at がありません（鍵: ${Object.keys(item).join(", ")}）。
**更新日時が無いと、変わった会話を選べません。**一覧の形が変わった可能性があります（【確認 Phase 2】）。`
      );
    }
    return { uuid: item.uuid, updatedAt, item };
  }
  async function collectChangedConversations({
    fetchPage,
    since,
    pageSize = LIST_PAGE_SIZE,
    maxPages = MAX_LIST_PAGES
  }) {
    if (typeof fetchPage !== "function") throw new TypeError("fetchPage が必要");
    if (!Number.isFinite(since)) throw new TypeError("since は数（ミリ秒）");
    const changed = [];
    const seen = /* @__PURE__ */ new Set();
    let prev = Infinity;
    let offset = 0;
    for (let page = 0; page < maxPages; page += 1) {
      const { items, hasMore } = readListPage(await fetchPage({ limit: pageSize, offset }), { what: "会話の一覧" });
      for (const [i, raw] of items.entries()) {
        const it = readListItem(raw, { position: offset + i + 1 });
        if (it.updatedAt > prev) {
          throw new ChatCaptureError(
            `会話の一覧が更新日時の新しい順ではありません。
  ${offset + i + 1} 件目が、その前の項目より新しい（${new Date(it.updatedAt).toISOString()} > ${new Date(prev).toISOString()}）。
**順でない一覧を途中で打ち切ると、送り漏れが黙って起きます。**止めます（【確認 Phase 2】）。`
          );
        }
        prev = it.updatedAt;
        if (it.updatedAt <= since) return changed;
        if (seen.has(it.uuid)) continue;
        seen.add(it.uuid);
        changed.push(it);
      }
      if (items.length === 0 || items.length < pageSize || hasMore === false) return changed;
      offset += items.length;
    }
    throw new ChatCaptureError(
      `会話の一覧を ${maxPages} ページ（${maxPages * pageSize} 件）たどっても、前回の取得の時刻に届きません。
**黙って打ち切りません。**一覧が offset を無視しているか、変わった会話が多すぎます。`
    );
  }
  async function collectAllProjects({ fetchPage, pageSize = LIST_PAGE_SIZE, maxPages = MAX_LIST_PAGES }) {
    if (typeof fetchPage !== "function") throw new TypeError("fetchPage が必要");
    const all = [];
    const seen = /* @__PURE__ */ new Set();
    let offset = 0;
    for (let page = 0; page < maxPages; page += 1) {
      const { items, hasMore } = readListPage(await fetchPage({ limit: pageSize, offset }), { what: "Project の一覧" });
      let fresh = 0;
      for (const p of items) {
        const id = p?.uuid;
        if (typeof id === "string" && seen.has(id)) continue;
        if (typeof id === "string") seen.add(id);
        all.push(p);
        fresh += 1;
      }
      if (items.length === 0 || items.length < pageSize || hasMore === false) return all;
      if (fresh === 0) {
        throw new ChatCaptureError("Project の一覧が offset を無視しています（同じページが返った）。黙って打ち切りません。");
      }
      offset += items.length;
    }
    throw new ChatCaptureError(`Project の一覧が ${maxPages} ページで終わりません。黙って打ち切りません。`);
  }
  function capped(value, max, what) {
    if (typeof value === "string" && value.length > max) {
      throw new ChatCaptureError(`${what}が経路の上限（${max} 字）を超えています（${value.length} 字）。削らずに止めます。`);
    }
    return value;
  }
  function projectOf(detail, listItem) {
    for (const src of [detail, listItem]) {
      if (src === null || typeof src !== "object") continue;
      if (Object.hasOwn(src, "project_uuid")) {
        const v = src.project_uuid;
        if (v === null || v === "") return { observed: true, value: null };
        if (typeof v === "string") return { observed: true, value: capped(v, CHAT_LIMITS.project, "所属 Project の UUID") };
        throw new ChatCaptureError(`project_uuid が文字列でも null でもありません（${typeof v}）。`);
      }
      if (Object.hasOwn(src, "project")) {
        const p = src.project;
        if (p === null) return { observed: true, value: null };
        if (typeof p === "object" && typeof p.uuid === "string" && p.uuid !== "") {
          return { observed: true, value: capped(p.uuid, CHAT_LIMITS.project, "所属 Project の UUID") };
        }
      }
    }
    return { observed: false };
  }
  function toConversationBody(conv, { listItem, expectedId } = {}) {
    if (conv === null || typeof conv !== "object") throw new TypeError("toConversationBody: 会話が必要");
    if (typeof conv.uuid !== "string" || !UUID_RE2.test(conv.uuid)) {
      throw new ChatCaptureError("会話の uuid がありません。");
    }
    if (expectedId !== void 0 && conv.uuid !== expectedId) {
      throw new ChatCaptureError(`取得した会話の uuid が頼んだものと違います（${conv.uuid} / ${expectedId}）。`);
    }
    if (!Array.isArray(conv.chat_messages)) throw new ChatCaptureError("chat_messages がありません。");
    const listUpdated = timeOf(listItem?.updated_at);
    const detailUpdated = timeOf(conv.updated_at);
    if (Number.isFinite(listUpdated) && Number.isFinite(detailUpdated) && detailUpdated < listUpdated) {
      throw new ChatDetailBehindError(
        `会話 ${conv.uuid} の詳細が一覧より古い（詳細 ${conv.updated_at} ＜ 一覧 ${listItem.updated_at}）。claude.ai の側でまだ揃っていない＝この回は送らず、次の回に取り直します。`
      );
    }
    const conversation = { id: capped(conv.uuid, CHAT_LIMITS.conversationId, "会話の id") };
    if (typeof conv.name === "string") conversation.title = capped(conv.name, CHAT_LIMITS.title, "題名");
    const project = projectOf(conv, listItem);
    if (project.observed) conversation.project = project.value;
    if (typeof conv.model === "string" && conv.model !== "") conversation.model = capped(conv.model, CHAT_LIMITS.model, "model");
    if (typeof conv.created_at === "string") conversation.created_at = conv.created_at;
    if (typeof conv.updated_at === "string") conversation.updated_at = conv.updated_at;
    const skipped = { nonTextBlocks: {}, messagesWithoutText: 0, truncatedMessages: 0 };
    const messages = [];
    for (const [mi, m] of conv.chat_messages.entries()) {
      const where = `${mi + 1} 番目の発話`;
      if (typeof m?.uuid !== "string" || m.uuid === "") throw new ChatCaptureError(`${where}に uuid がありません。`);
      if (m.sender !== "human" && m.sender !== "assistant") {
        throw new ChatCaptureError(`${where}の sender が human でも assistant でもありません（${JSON.stringify(m.sender)}）。推測して割り振りません。`);
      }
      if (typeof m.parent_message_uuid !== "string" || m.parent_message_uuid === "") {
        throw new ChatCaptureError(`${where}に parent_message_uuid がありません（根は sentinel を親に持つはずです）。`);
      }
      if (!Array.isArray(m.content)) throw new ChatCaptureError(`${where}に content がありません。`);
      if (m.truncated === true) skipped.truncatedMessages += 1;
      let texts = 0;
      for (const [ci, block] of m.content.entries()) {
        if (block?.type === "text" && typeof block.text === "string") {
          const row = {
            uuid: capped(m.uuid, CHAT_LIMITS.messageUuid, "発話の uuid"),
            parent_uuid: capped(m.parent_message_uuid, CHAT_LIMITS.parentUuid, "親の uuid"),
            sender: m.sender,
            content_index: ci,
            text: block.text
          };
          if (typeof m.created_at === "string") row.created_at = m.created_at;
          messages.push(row);
          texts += 1;
        } else {
          const t = typeof block?.type === "string" ? block.type : "(型なし)";
          skipped.nonTextBlocks[t] = (skipped.nonTextBlocks[t] ?? 0) + 1;
        }
      }
      if (texts === 0) skipped.messagesWithoutText += 1;
    }
    return {
      body: {
        v: 1,
        source: "claude-ai",
        kind: "conversation",
        captured_via: "userscript",
        conversation,
        messages
      },
      skipped
    };
  }
  function toProjectsBody(items) {
    if (!Array.isArray(items)) throw new TypeError("toProjectsBody: 配列が必要");
    const projects = items.map((p, i) => {
      if (p === null || typeof p !== "object") throw new ChatCaptureError(`Project の一覧の ${i + 1} 件目がオブジェクトではありません。`);
      if (typeof p.uuid !== "string" || p.uuid === "") {
        throw new ChatCaptureError(`Project の一覧の ${i + 1} 件目に uuid がありません（鍵: ${Object.keys(p).join(", ")}）。`);
      }
      if (typeof p.name !== "string" || p.name === "") {
        throw new ChatCaptureError(`Project の一覧の ${i + 1} 件目に name がありません（鍵: ${Object.keys(p).join(", ")}）。`);
      }
      const out = {
        id: capped(p.uuid, CHAT_LIMITS.projectId, "Project の id"),
        name: capped(p.name, CHAT_LIMITS.projectName, "Project の名前")
      };
      if (Object.hasOwn(p, "archived_at")) out.archived = p.archived_at !== null && p.archived_at !== "";
      else if (typeof p.is_archived === "boolean") out.archived = p.is_archived;
      else if (typeof p.archived === "boolean") out.archived = p.archived;
      return out;
    });
    projects.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    return { v: 1, source: "claude-ai", kind: "projects", captured_via: "userscript", projects };
  }
  function isTemporaryConversation(conv) {
    return conv?.is_temporary === true;
  }
  var INITIAL_LOOKBACK_MS = 48 * 60 * 60 * 1e3;
  var WATERMARK_MARGIN_MS = 2 * 60 * 1e3;
  function changedSince({ now, lastSuccessStartedAt }) {
    if (!Number.isFinite(now)) throw new TypeError("now は数（ミリ秒）");
    if (lastSuccessStartedAt === null || lastSuccessStartedAt === void 0) return now - INITIAL_LOOKBACK_MS;
    return lastSuccessStartedAt - WATERMARK_MARGIN_MS;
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

  // userscript/chat.mjs
  var TAG = "[chat-capture]";
  var POLL_MS = 5 * 60 * 1e3;
  var PROJECTS_EVERY_MS = 30 * 60 * 1e3;
  var PATH_WATCH_MS = 1e3;
  var FETCH_GAP_MS = 300;
  var CONVERSATION_GAP_MS = 1100;
  var sleep = (ms) => new Promise((r) => {
    setTimeout(r, ms);
  });
  var sameOriginTransport = (url) => fetch(url, { credentials: "include" });
  async function getJson(url) {
    const res = await sameOriginTransport(url);
    if (!res?.ok) {
      throw new Error(`claude.ai の内部 API が失敗しました（HTTP ${res?.status}）: ${url.split("?")[0]}
401 / 403 ならログインが切れています。**内部 API は非公式であり予告なく変わります。**`);
    }
    return res.json();
  }
  var errorBox = null;
  function showError(title, detail) {
    console.error(`${TAG} ${title}
${detail ?? ""}`);
    if (typeof document === "undefined" || !document.body) return;
    if (!errorBox || !errorBox.isConnected) {
      errorBox = document.createElement("div");
      errorBox.setAttribute("data-chat-capture-notice", "error");
      Object.assign(errorBox.style, {
        position: "fixed",
        left: "16px",
        bottom: "16px",
        zIndex: "2147483647",
        maxWidth: "520px",
        maxHeight: "40vh",
        overflow: "auto",
        padding: "12px 14px",
        borderRadius: "8px",
        font: "13px/1.6 system-ui, sans-serif",
        whiteSpace: "pre-wrap",
        color: "#fff",
        background: "#c33",
        boxShadow: "0 4px 16px rgba(0,0,0,.3)"
      });
      errorBox.title = "クリックで閉じる";
      errorBox.addEventListener("click", () => errorBox.remove());
      document.body.appendChild(errorBox);
    }
    errorBox.textContent = `${TAG} ${title}

${detail ?? ""}`.trimEnd();
  }
  function clearError() {
    if (errorBox && errorBox.isConnected) errorBox.remove();
    errorBox = null;
  }
  var state = {
    org: null,
    lastSuccessStartedAt: null,
    lastProjectsAt: null,
    lastPath: null,
    sent: 0,
    skippedTemporary: 0,
    lastSummary: null
  };
  var queueTail = Promise.resolve();
  function enqueue(job) {
    const run = () => job();
    const p = queueTail.then(run, run);
    queueTail = p.catch(() => {
    });
    return p;
  }
  async function orgUuid() {
    if (!state.org) state.org = selectOrg(await fetchOrgs(sameOriginTransport)).uuid;
    return state.org;
  }
  async function sendBody(body) {
    const hook = requireHookSettings({ route: CHAT_ROUTE });
    return sendToHook({
      url: hookUrl(hook.domain, CHAT_ROUTE),
      token: hook.token,
      body: JSON.stringify(body),
      route: CHAT_ROUTE,
      transport: gmPostTransport
    });
  }
  function skippedNote(skipped) {
    const parts = [];
    const blocks = Object.entries(skipped.nonTextBlocks).map(([t, n]) => `${t}×${n}`);
    if (blocks.length) parts.push(`本文でない要素 ${blocks.join(" ")}`);
    if (skipped.messagesWithoutText) parts.push(`本文の無い発話 ${skipped.messagesWithoutText}`);
    if (skipped.truncatedMessages) parts.push(`途中で切れた発話 ${skipped.truncatedMessages}`);
    return parts.length ? `（送らなかった物: ${parts.join(" / ")}）` : "";
  }
  async function sendConversation(conversationUuid, listItem) {
    const conv = await fetchConversation({
      orgUuid: await orgUuid(),
      conversationUuid,
      transport: sameOriginTransport
    });
    if (isTemporaryConversation(conv)) {
      state.skippedTemporary += 1;
      console.info(`${TAG} 一時チャットは送りません: ${conversationUuid}`);
      return { temporary: true };
    }
    const { body, skipped } = toConversationBody(conv, { listItem, expectedId: conversationUuid });
    const r = await sendToHookWithContext(body, `会話 ${conversationUuid}`);
    state.sent += 1;
    console.log(`${TAG} 送りました: 会話 ${conversationUuid}・発話 ${body.messages.length} 件・${r.bytes} バイト ${skippedNote(skipped)}`);
    return r;
  }
  async function sendToHookWithContext(body, what) {
    try {
      return await sendBody(body);
    } catch (e) {
      e.message = `${what}: ${e.message}`;
      throw e;
    }
  }
  function sendOpenedThread() {
    let id;
    try {
      id = conversationIdFromPath(location.pathname);
    } catch {
      return Promise.resolve();
    }
    return enqueue(() => sendConversation(id)).catch((e) => showError("開いたスレッドを送れませんでした", e.message));
  }
  async function sendProjects(org) {
    const items = await collectAllProjects({
      fetchPage: async (page) => {
        await sleep(FETCH_GAP_MS);
        return getJson(buildProjectListUrl(org, page));
      }
    });
    const body = toProjectsBody(items);
    await sendToHookWithContext(body, "Project の一覧");
    console.log(`${TAG} 送りました: Project の一覧 ${body.projects.length} 件`);
  }
  async function pollOnce() {
    const startedAt = Date.now();
    const org = await orgUuid();
    const failures = [];
    if (state.lastProjectsAt === null || startedAt - state.lastProjectsAt >= PROJECTS_EVERY_MS) {
      try {
        await sendProjects(org);
        state.lastProjectsAt = startedAt;
      } catch (e) {
        failures.push(`Project の一覧: ${e.message}`);
      }
    }
    const since = changedSince({ now: startedAt, lastSuccessStartedAt: state.lastSuccessStartedAt });
    const changed = await collectChangedConversations({
      fetchPage: async (page) => {
        await sleep(FETCH_GAP_MS);
        return getJson(buildConversationListUrl(org, page));
      },
      since
    });
    for (const c of changed) {
      try {
        await sleep(CONVERSATION_GAP_MS);
        await sendConversation(c.uuid, c.item);
      } catch (e) {
        failures.push(e.message);
      }
    }
    state.lastSummary = {
      at: new Date(startedAt).toISOString(),
      since: new Date(since).toISOString(),
      changed: changed.length,
      failures: failures.length
    };
    if (failures.length) {
      showError(`${failures.length} 件を送れませんでした（次の回にもう一度送ります）`, failures.join("\n\n"));
      return;
    }
    state.lastSuccessStartedAt = startedAt;
    clearError();
    console.log(`${TAG} 一覧の取得: 変わった会話 ${changed.length} 件を送りました（${state.lastSummary.since} より後）`);
  }
  function poll() {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return Promise.resolve();
    return enqueue(pollOnce).catch((e) => showError("会話の一覧を取得できませんでした", e.message));
  }
  function install() {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function" || typeof document === "undefined" || typeof document.addEventListener !== "function" || typeof setInterval !== "function") {
      return;
    }
    state.lastPath = location.pathname;
    sendOpenedThread();
    poll();
    setInterval(poll, POLL_MS);
    setInterval(() => {
      if (location.pathname === state.lastPath) return;
      state.lastPath = location.pathname;
      sendOpenedThread();
    }, PATH_WATCH_MS);
    window.addEventListener("popstate", () => {
      if (location.pathname === state.lastPath) return;
      state.lastPath = location.pathname;
      sendOpenedThread();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") poll();
    });
    const build = "anchor-sync-build:3c75ea21f3e9".split(":")[1];
    console.log(`${TAG} 起動しました v${"0.1.1"} build ${build}（一覧は ${POLL_MS / 6e4} 分ごと）`);
  }
  install();
  var publicApi = {
    toConversationBody,
    toProjectsBody,
    status: () => ({ ...state, org: state.org ? "(取得済み)" : null }),
    sendSince: (hours) => {
      if (!Number.isFinite(hours) || hours <= 0) throw new TypeError("sendSince(時間) の時間は正の数");
      state.lastSuccessStartedAt = Date.now() - hours * 60 * 60 * 1e3;
      return enqueue(pollOnce).catch((e) => showError("会話の一覧を取得できませんでした", e.message));
    }
  };
  if (typeof globalThis !== "undefined") {
    globalThis.__CLAUDE_CHAT_CAPTURE__ = publicApi;
  }
})();
