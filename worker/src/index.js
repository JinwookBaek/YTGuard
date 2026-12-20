// ============================================================================
// YTGuard Cloudflare Worker (Single-File Serverless Backend)
//
// [Cloudflare 대시보드 환경 변수 / Secrets 설정 목록]
//   필수 (Secrets 권장):
//     - TELEGRAM_BOT_TOKEN       : BotFather 봇 토큰
//     - TELEGRAM_CHAT_ID         : 가족 그룹방 Chat ID (예: -1001234567890)
//     - NOTION_TOKEN             : Notion API 토큰 (ntn_...)
//     - NOTION_DATABASE_ID       : Notion DB 32자리 ID
//     - DEVICE_API_KEY           : 자녀 노트북 확장 프로그램 인증용 임의 비밀번호
//     - TELEGRAM_WEBHOOK_SECRET  : Telegram Webhook 보안용 임의 문자열 (영문/숫자/-/_)
//   선택 (Variables):
//     - ALLOWED_PARENT_USER_IDS  : 허용할 부모님 Telegram User ID 쉼표 구분 (예: 123456789,987654321)
//     - NOTION_API_VERSION       : 기본값 "2022-06-28"
//     - AUTO_CLEANUP_DAYS        : 기본값 "90" (0이면 비활성화)
//
// [배포 후 딱 1번 브라우저에서 열어서 자동 세팅하기]
//   https://<내-워커-주소>.workers.dev/admin/setup?secret=<TELEGRAM_WEBHOOK_SECRET>
// ============================================================================

const DEFAULT_NOTION_VERSION = "2022-06-28";

const DEFAULT_KEYWORD_GROUPS = [
  {
    label: "기본 금지어 (타투/문신)",
    words: "타투, 문신, 이레즈미, tattoo, tattoos, tattooed, tattooing"
  },
  {
    label: "기본 금지어 (폭력/자해)",
    words:
      "살인, 참수, 고어, 폭행, 잔인한, 유혈, 자해, 자살, gore, gory, beheading, dismember, brutal fight, street fight, bloodbath, massacre, self-harm, suicide"
  },
  {
    label: "기본 금지어 (성인/선정)",
    words: "야동, 성인물, 포르노, porn, porno, xxx, nsfw, hentai"
  }
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-YTGuard-Key"
};

// ============================================================================
// 유틸리티
// ============================================================================

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS
    }
  });
}

function stripHyphens(id) {
  return String(id || "").replace(/-/g, "").trim();
}

function toHyphenatedUuid(raw) {
  const clean = stripHyphens(raw);
  if (clean.length !== 32) return raw;
  return `${clean.slice(0, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}-${clean.slice(16, 20)}-${clean.slice(20)}`;
}

function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTimeHHMM(timestampMs, tzOffsetHours = 7) {
  // 기본 표시 시간대 (환경변수 DISPLAY_TZ_OFFSET_HOURS 없으면 UTC+7 또는 +9 설정 가능)
  const d = new Date(timestampMs + tzOffsetHours * 60 * 60 * 1000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function getTzOffsetHours(env) {
  const n = Number(env.DISPLAY_TZ_OFFSET_HOURS);
  return Number.isFinite(n) ? n : 7;
}

function parseAllowedParentIds(env) {
  const raw = String(env.ALLOWED_PARENT_USER_IDS || "").trim();
  if (!raw) return [];
  return raw
    .split(/[,;\s]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

function normalizeChannelHandle(input) {
  if (!input || typeof input !== "string") return "";
  const trimmed = input.trim();
  if (!trimmed) return "";

  const handleMatch = trimmed.match(/\/@([^/?#]+)/);
  if (handleMatch) {
    try {
      return "@" + decodeURIComponent(handleMatch[1]);
    } catch {
      return "@" + handleMatch[1];
    }
  }
  const ucMatch = trimmed.match(/\/channel\/(UC[a-zA-Z0-9_-]+)/);
  if (ucMatch) return ucMatch[1];
  if (trimmed.startsWith("@")) return trimmed;
  if (/^UC[a-zA-Z0-9_-]{10,}$/.test(trimmed)) return trimmed;
  return "";
}

function getRichTextValue(prop) {
  if (!prop || !Array.isArray(prop.rich_text)) return "";
  return prop.rich_text.map((t) => t.plain_text || "").join("").trim();
}

function getTitleValue(prop) {
  if (!prop || !Array.isArray(prop.title)) return "";
  return prop.title.map((t) => t.plain_text || "").join("").trim();
}

function getSelectValue(prop) {
  return prop?.select?.name || "";
}

function getDateStart(prop) {
  return prop?.date?.start || null;
}

// ============================================================================
// 외부 API 헬퍼 (Notion, Telegram, YouTube oEmbed)
// ============================================================================

async function notionFetch(env, path, options = {}) {
  const res = await fetch(`https://api.notion.com/v1${path}`, {
    method: options.method || "GET",
    headers: {
      Authorization: `Bearer ${env.NOTION_TOKEN}`,
      "Notion-Version": env.NOTION_API_VERSION || DEFAULT_NOTION_VERSION,
      "Content-Type": "application/json"
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }

  if (!res.ok) {
    throw new Error(data?.message || `Notion API HTTP ${res.status}`);
  }
  return data;
}

async function telegramFetch(env, method, payload = {}) {
  const res = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data?.description || `Telegram API HTTP ${res.status}`);
  }
  return data.result;
}

async function resolveVideoMetadata(videoId, clientMeta = {}) {
  let oembed = null;
  try {
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`
    );
    if (res.ok) {
      const json = await res.json();
      oembed = {
        title: json.title || "",
        channelName: json.author_name || "",
        channelUrl: json.author_url || "",
        channelKey: normalizeChannelHandle(json.author_url || ""),
        thumbnailUrl: json.thumbnail_url || ""
      };
    }
  } catch {
    // fallback to clientMeta
  }

  const clientChannelHandle = normalizeChannelHandle(clientMeta.channelUrl || "");
  const clientChannelIdUC = normalizeChannelHandle(clientMeta.channelIdUC || "");
  const channelKey =
    (oembed && oembed.channelKey) || clientChannelHandle || clientChannelIdUC || "";

  return {
    videoId,
    title:
      (oembed && oembed.title) ||
      clientMeta.title ||
      `YouTube Video (${videoId})`,
    channelName:
      (oembed && oembed.channelName) ||
      clientMeta.channelName ||
      "Unknown Channel",
    channelUrl:
      (oembed && oembed.channelUrl) ||
      clientMeta.channelUrl ||
      (channelKey.startsWith("@")
        ? `https://www.youtube.com/${channelKey}`
        : channelKey.startsWith("UC")
          ? `https://www.youtube.com/channel/${channelKey}`
          : ""),
    channelKey,
    channelIdUC: clientChannelIdUC,
    thumbnailUrl:
      (oembed && oembed.thumbnailUrl) ||
      `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`
  };
}

// ============================================================================
// YouTube 영상/채널 승인 조회 및 요청
// ============================================================================

function matchesChannelRow(row, meta) {
  const props = row.properties || {};
  const rowChannelId = getRichTextValue(props["채널ID"]).toLowerCase();
  const rowChannelName = getRichTextValue(props["채널명"]).toLowerCase();

  const candidates = [meta.channelKey, meta.channelIdUC]
    .filter(Boolean)
    .map((s) => s.toLowerCase());

  if (rowChannelId && candidates.includes(rowChannelId)) return true;
  if (
    rowChannelName &&
    meta.channelName &&
    meta.channelName !== "Unknown Channel" &&
    rowChannelName === meta.channelName.toLowerCase()
  ) {
    return true;
  }
  return false;
}

async function queryNotionVideoAccess(env, videoId, meta) {
  const dbId = stripHyphens(env.NOTION_DATABASE_ID);
  const videoOnlyFilter = {
    property: "Video ID",
    rich_text: { equals: videoId }
  };

  const orFilters = [videoOnlyFilter];
  const channelMatchers = [];
  const uniqueIds = new Set(
    [meta.channelKey, meta.channelIdUC].filter((v) => v && v.trim() !== "")
  );

  for (const cid of uniqueIds) {
    channelMatchers.push({ property: "채널ID", rich_text: { equals: cid } });
  }
  if (meta.channelName && meta.channelName !== "Unknown Channel") {
    channelMatchers.push({
      property: "채널명",
      rich_text: { equals: meta.channelName }
    });
  }

  for (const matcher of channelMatchers) {
    orFilters.push({
      and: [
        { property: "허용범위", select: { equals: "채널" } },
        { property: "상태", select: { equals: "영구허용" } },
        matcher
      ]
    });
  }

  const sorts = [
    { property: "요청일시", direction: "descending" },
    { timestamp: "last_edited_time", direction: "descending" }
  ];

  try {
    const res = await notionFetch(env, `/databases/${dbId}/query`, {
      method: "POST",
      body: {
        filter: orFilters.length === 1 ? orFilters[0] : { or: orFilters },
        sorts,
        page_size: 20
      }
    });
    return res.results || [];
  } catch (err) {
    if (String(err.message || "").includes("select option")) {
      const fallback = await notionFetch(env, `/databases/${dbId}/query`, {
        method: "POST",
        body: {
          filter: videoOnlyFilter,
          sorts,
          page_size: 20
        }
      });
      return fallback.results || [];
    }
    throw err;
  }
}

async function handleCheckVideo(env, body) {
  const videoId = String(body.videoId || "").trim();
  if (!videoId) return jsonResponse({ status: "ERROR", error: "Missing videoId" }, 400);

  const meta = await resolveVideoMetadata(videoId, body.clientMeta || {});
  const rows = await queryNotionVideoAccess(env, videoId, meta);
  const now = Date.now();

  // 1순위: 채널 상시 허용
  const channelRow = rows.find((row) => {
    const p = row.properties || {};
    return (
      getSelectValue(p["허용범위"]) === "채널" &&
      getSelectValue(p["상태"]) === "영구허용" &&
      matchesChannelRow(row, meta)
    );
  });

  if (channelRow) {
    return jsonResponse({
      status: "ALLOWED",
      scope: "channel",
      permanent: true,
      expiresAt: null,
      approvedBy: getRichTextValue(channelRow.properties["승인자"]) || "부모님",
      meta
    });
  }

  // 2순위: 해당 영상의 최신 기록
  const videoRow = rows.find((row) => {
    const p = row.properties || {};
    return (
      getSelectValue(p["허용범위"]) === "영상" &&
      getRichTextValue(p["Video ID"]) === videoId
    );
  });

  if (videoRow) {
    const p = videoRow.properties || {};
    const state = getSelectValue(p["상태"]);
    const approvedBy = getRichTextValue(p["승인자"]) || "부모님";
    const expiryIso = getDateStart(p["만료시각"]);
    const expiryMs = expiryIso ? Date.parse(expiryIso) : null;

    if (state === "영구허용") {
      return jsonResponse({
        status: "ALLOWED",
        scope: "video",
        permanent: true,
        expiresAt: null,
        approvedBy,
        meta
      });
    }
    if (state === "승인") {
      if (expiryMs && expiryMs > now) {
        return jsonResponse({
          status: "ALLOWED",
          scope: "video",
          permanent: false,
          expiresAt: expiryMs,
          approvedBy,
          meta
        });
      }
      return jsonResponse({ status: "EXPIRED", expiredAt: expiryMs, approvedBy, meta });
    }
    if (state === "대기") {
      return jsonResponse({ status: "PENDING", pageId: videoRow.id, meta });
    }
    if (state === "거절") {
      const isRevoked = approvedBy.includes("권한회수");
      return jsonResponse({
        status: isRevoked ? "REVOKED" : "REJECTED",
        approvedBy,
        meta
      });
    }
  }

  return jsonResponse({ status: "BLOCKED", meta });
}

function buildVideoInlineKeyboard(pageId) {
  const compactId = stripHyphens(pageId);
  return {
    inline_keyboard: [
      [
        { text: "✅ 30분 승인", callback_data: `a30:${compactId}` },
        { text: "✅ 1시간 승인", callback_data: `a60:${compactId}` }
      ],
      [
        { text: "이 영상 상시허용", callback_data: `avw:${compactId}` },
        { text: "이 채널 상시허용", callback_data: `acw:${compactId}` }
      ],
      [{ text: "❌ 거절", callback_data: `rej:${compactId}` }]
    ]
  };
}

function buildWebInlineKeyboard(pageId) {
  const compactId = stripHyphens(pageId);
  return {
    inline_keyboard: [
      [
        { text: "✅ 30분 승인", callback_data: `w30:${compactId}` },
        { text: "✅ 1시간 승인", callback_data: `w60:${compactId}` }
      ],
      [
        { text: "이 사이트 상시허용", callback_data: `asw:${compactId}` },
        { text: "❌ 거절", callback_data: `rej:${compactId}` }
      ]
    ]
  };
}

function buildRevokeKeyboard(pageId, scopeType) {
  const compactId = stripHyphens(pageId);
  let label = "시청권한 회수 (차단)";
  if (scopeType === "channel") label = "채널 허용 취소 (차단)";
  else if (scopeType === "website") label = "사이트 허용 취소 (차단)";
  else if (scopeType === "website_temp") label = "사이트 권한 회수 (차단)";
  return {
    inline_keyboard: [[{ text: label, callback_data: `rev:${compactId}` }]]
  };
}

async function handleRequestVideo(env, body) {
  const videoId = String(body.videoId || "").trim();
  const reason = String(body.reason || "").trim();
  const deviceName = String(body.deviceName || "자녀 노트북").trim();
  if (!videoId) return jsonResponse({ ok: false, error: "Missing videoId" }, 400);

  const meta = await resolveVideoMetadata(videoId, body.clientMeta || {});

  // 중복 대기 요청 방지 (최근 60초 내 대기 중인 동일 영상 확인)
  const existingRows = await queryNotionVideoAccess(env, videoId, meta);
  const now = Date.now();
  const recentPending = existingRows.find((r) => {
    const p = r.properties || {};
    if (getSelectValue(p["허용범위"]) !== "영상") return false;
    if (getRichTextValue(p["Video ID"]) !== videoId) return false;
    if (getSelectValue(p["상태"]) !== "대기") return false;
    const reqIso = getDateStart(p["요청일시"]);
    return reqIso && now - Date.parse(reqIso) < 60 * 1000;
  });

  if (recentPending) {
    return jsonResponse({
      ok: true,
      alreadyPending: true,
      status: "PENDING",
      pageId: recentPending.id,
      meta
    });
  }

  const dbId = stripHyphens(env.NOTION_DATABASE_ID);
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;

  const page = await notionFetch(env, "/pages", {
    method: "POST",
    body: {
      parent: { database_id: dbId },
      properties: {
        제목: { title: [{ text: { content: meta.title.slice(0, 180) } }] },
        허용범위: { select: { name: "영상" } },
        "Video ID": { rich_text: [{ text: { content: videoId } }] },
        채널ID: {
          rich_text: meta.channelKey ? [{ text: { content: meta.channelKey } }] : []
        },
        채널명: { rich_text: [{ text: { content: meta.channelName.slice(0, 100) } }] },
        URL: { url: watchUrl },
        상태: { select: { name: "대기" } },
        요청사유: {
          rich_text: [{ text: { content: (reason || "사유 미입력").slice(0, 200) } }]
        },
        요청일시: { date: { start: new Date().toISOString() } }
      }
    }
  });

  const channelLine = meta.channelKey
    ? `${escapeHtml(meta.channelName)} (${escapeHtml(meta.channelKey)})`
    : escapeHtml(meta.channelName);

  const caption = [
    `🔔 <b>[유튜브 시청 승인 요청]</b>`,
    ``,
    `💻 <b>기기:</b> ${escapeHtml(deviceName)}`,
    `🎬 <b>제목:</b> ${escapeHtml(meta.title)}`,
    `📺 <b>채널:</b> ${channelLine}`,
    `📝 <b>사유:</b> ${escapeHtml(reason || "사유 미입력")}`,
    `🔗 <a href="${watchUrl}">영상 링크 열기</a>`,
    ``,
    `아래 버튼으로 승인 또는 거절해 주세요.`
  ].join("\n");

  const replyMarkup = buildVideoInlineKeyboard(page.id);

  try {
    await telegramFetch(env, "sendPhoto", {
      chat_id: env.TELEGRAM_CHAT_ID,
      photo: meta.thumbnailUrl,
      caption,
      parse_mode: "HTML",
      reply_markup: replyMarkup
    });
  } catch {
    await telegramFetch(env, "sendMessage", {
      chat_id: env.TELEGRAM_CHAT_ID,
      text: caption,
      parse_mode: "HTML",
      reply_markup: replyMarkup
    });
  }

  return jsonResponse({ ok: true, status: "PENDING", pageId: page.id, meta });
}

// ============================================================================
// v2: 일반 웹사이트 승인 & 금지어 관리
// ============================================================================

async function fetchNotionKeywordRows(env) {
  const dbId = stripHyphens(env.NOTION_DATABASE_ID);
  try {
    const res = await notionFetch(env, `/databases/${dbId}/query`, {
      method: "POST",
      body: {
        filter: { property: "허용범위", select: { equals: "금지어" } },
        sorts: [{ property: "요청일시", direction: "ascending" }],
        page_size: 100
      }
    });
    return (res.results || []).filter(
      (r) => getSelectValue(r.properties?.["상태"]) !== "거절"
    );
  } catch (err) {
    if (String(err.message || "").includes("select option")) return [];
    throw err;
  }
}

async function seedDefaultKeywordsIfEmpty(env) {
  const existing = await fetchNotionKeywordRows(env);
  if (existing.length > 0) return existing;

  const dbId = stripHyphens(env.NOTION_DATABASE_ID);
  const nowIso = new Date().toISOString();
  const created = [];

  for (const group of DEFAULT_KEYWORD_GROUPS) {
    const page = await notionFetch(env, "/pages", {
      method: "POST",
      body: {
        parent: { database_id: dbId },
        properties: {
          제목: { title: [{ text: { content: group.words } }] },
          허용범위: { select: { name: "금지어" } },
          상태: { select: { name: "영구허용" } },
          요청사유: { rich_text: [{ text: { content: group.label } }] },
          승인자: { rich_text: [{ text: { content: "시스템 기본값" } }] },
          요청일시: { date: { start: nowIso } }
        }
      }
    });
    created.push(page);
  }
  return created;
}

function parseKeywordsFromRows(rows) {
  const list = [];
  for (const row of rows) {
    const raw = getTitleValue(row.properties?.["제목"]);
    raw
      .split(/[,;\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((kw) => list.push(kw));
  }
  return Array.from(new Set(list));
}

async function handleGetKeywords(env) {
  const rows = await fetchNotionKeywordRows(env);
  const keywords = parseKeywordsFromRows(rows);
  return jsonResponse({ ok: true, keywords });
}

async function handleCheckWebsite(env, body) {
  const host = String(body.hostname || "")
    .toLowerCase()
    .replace(/^www\./, "")
    .trim();
  if (!host) return jsonResponse({ status: "BLOCKED" });

  const dbId = stripHyphens(env.NOTION_DATABASE_ID);
  const res = await notionFetch(env, `/databases/${dbId}/query`, {
    method: "POST",
    body: {
      filter: { property: "채널ID", rich_text: { equals: host } },
      sorts: [
        { property: "요청일시", direction: "descending" },
        { timestamp: "last_edited_time", direction: "descending" }
      ],
      page_size: 15
    }
  });

  const rows = (res.results || []).filter(
    (r) => getSelectValue(r.properties?.["허용범위"]) === "웹사이트"
  );
  const now = Date.now();

  const permRow = rows.find(
    (r) => getSelectValue(r.properties?.["상태"]) === "영구허용"
  );
  if (permRow) {
    return jsonResponse({
      status: "ALLOWED",
      scope: "website",
      permanent: true,
      expiresAt: null,
      approvedBy: getRichTextValue(permRow.properties["승인자"]) || "부모님"
    });
  }

  const latest = rows[0];
  if (latest) {
    const p = latest.properties || {};
    const state = getSelectValue(p["상태"]);
    const approvedBy = getRichTextValue(p["승인자"]) || "부모님";
    const expiryIso = getDateStart(p["만료시각"]);
    const expiryMs = expiryIso ? Date.parse(expiryIso) : null;

    if (state === "승인") {
      if (expiryMs && expiryMs > now) {
        return jsonResponse({
          status: "ALLOWED",
          scope: "website",
          permanent: false,
          expiresAt: expiryMs,
          approvedBy
        });
      }
      return jsonResponse({ status: "EXPIRED", expiredAt: expiryMs, approvedBy });
    }
    if (state === "대기") {
      return jsonResponse({ status: "PENDING", pageId: latest.id });
    }
    if (state === "거절") {
      const isRevoked = approvedBy.includes("권한회수");
      return jsonResponse({ status: isRevoked ? "REVOKED" : "REJECTED", approvedBy });
    }
  }

  return jsonResponse({ status: "BLOCKED" });
}

async function handleRequestWebsite(env, body) {
  const host = String(body.hostname || "")
    .toLowerCase()
    .replace(/^www\./, "")
    .trim();
  const url = String(body.url || `https://${host}`).trim();
  const title = String(body.title || host).trim();
  const reason = String(body.reason || "").trim();
  const deviceName = String(body.deviceName || "자녀 노트북").trim();
  const matchedKeywords = Array.isArray(body.matchedKeywords) ? body.matchedKeywords : [];

  if (!host) return jsonResponse({ ok: false, error: "Missing hostname" }, 400);

  const dbId = stripHyphens(env.NOTION_DATABASE_ID);
  const kwSummary = matchedKeywords.slice(0, 5).join(", ");
  const fullReason = kwSummary
    ? `${reason || "사유 미입력"} (감지: ${kwSummary})`
    : reason || "사유 미입력";

  const page = await notionFetch(env, "/pages", {
    method: "POST",
    body: {
      parent: { database_id: dbId },
      properties: {
        제목: { title: [{ text: { content: `[웹] ${title}`.slice(0, 180) } }] },
        허용범위: { select: { name: "웹사이트" } },
        "Video ID": { rich_text: [] },
        채널ID: { rich_text: [{ text: { content: host } }] },
        채널명: { rich_text: [{ text: { content: host } }] },
        URL: { url },
        상태: { select: { name: "대기" } },
        요청사유: { rich_text: [{ text: { content: fullReason.slice(0, 200) } }] },
        요청일시: { date: { start: new Date().toISOString() } }
      }
    }
  });

  const caption = [
    `🌐 <b>[웹사이트 접속 승인 요청]</b>`,
    ``,
    `💻 <b>기기:</b> ${escapeHtml(deviceName)}`,
    `📄 <b>제목:</b> ${escapeHtml(title)}`,
    `🌍 <b>도메인:</b> ${escapeHtml(host)}`,
    kwSummary ? `⚠️ <b>감지 키워드:</b> ${escapeHtml(kwSummary)}` : null,
    `📝 <b>사유:</b> ${escapeHtml(reason || "사유 미입력")}`,
    `🔗 <a href="${escapeHtml(url)}">페이지 링크 열기</a>`,
    ``,
    `아래 버튼으로 승인 또는 거절해 주세요.`
  ]
    .filter((line) => line !== null)
    .join("\n");

  await telegramFetch(env, "sendMessage", {
    chat_id: env.TELEGRAM_CHAT_ID,
    text: caption,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: buildWebInlineKeyboard(page.id)
  });

  return jsonResponse({ ok: true, status: "PENDING", pageId: page.id });
}

// ============================================================================
// Telegram Webhook 처리 (버튼 승인·회수 & 슬래시 명령어 /ban, /unban, /banlist)
// ============================================================================

async function updateTelegramResultMessage(
  env,
  cb,
  resultLine,
  replyMarkup = { inline_keyboard: [] },
  videoId = "",
  pageUrl = ""
) {
  const msg = cb.message;
  if (!msg || !msg.chat) return;

  const isPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
  const originalContent = isPhoto ? msg.caption || "" : msg.text || "";
  const cleanedOriginal = originalContent
    .replace(/\n*아래 버튼으로 승인 또는 거절해 주세요\.?\s*$/, "")
    .trim();

  let escapedOriginal = escapeHtml(cleanedOriginal);
  if (videoId) {
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    escapedOriginal = escapedOriginal.replace(
      "영상 링크 열기",
      `<a href="${watchUrl}">영상 링크 열기</a>`
    );
  }
  if (pageUrl) {
    escapedOriginal = escapedOriginal.replace(
      "페이지 링크 열기",
      `<a href="${escapeHtml(pageUrl)}">페이지 링크 열기</a>`
    );
  }

  const hasSeparator = cleanedOriginal.includes("━━━━━━━━━━━━━━");
  const updatedText = hasSeparator
    ? `${escapedOriginal}\n${escapeHtml(resultLine)}`
    : `${escapedOriginal}\n\n━━━━━━━━━━━━━━\n${escapeHtml(resultLine)}`;

  const payload = {
    chat_id: msg.chat.id,
    message_id: msg.message_id,
    parse_mode: "HTML",
    reply_markup: replyMarkup
  };

  try {
    if (isPhoto) {
      await telegramFetch(env, "editMessageCaption", { ...payload, caption: updatedText });
    } else {
      await telegramFetch(env, "editMessageText", { ...payload, text: updatedText });
    }
  } catch {
    // ignore if message unchanged
  }
}

function buildBanListPayload(rows) {
  if (!rows || rows.length === 0) {
    return {
      text: "📋 <b>현재 등록된 금지어가 없습니다.</b>\n\n추가하려면:\n<code>/ban 타투, 문신, horror</code>",
      reply_markup: { inline_keyboard: [] }
    };
  }

  const lines = [`🛡️ <b>[현재 금지어 목록 - Notion 연동]</b>`, ``];
  const keyboard = [];

  rows.forEach((row, idx) => {
    const title = getTitleValue(row.properties?.["제목"]);
    const note = getRichTextValue(row.properties?.["요청사유"]);
    lines.push(
      `${idx + 1}. ${escapeHtml(title)}${note ? ` <i>(${escapeHtml(note)})</i>` : ""}`
    );

    const shortTitle = title.length > 22 ? `${title.slice(0, 20)}…` : title;
    keyboard.push([
      {
        text: `❌ ${idx + 1}번 삭제: ${shortTitle}`,
        callback_data: `delkw:${stripHyphens(row.id)}`
      }
    ]);
  });

  lines.push(``);
  lines.push(`➕ 추가: <code>/ban 단어1, 단어2</code>`);
  lines.push(`➖ 특정 단어만 삭제: <code>/unban 단어</code>`);

  return {
    text: lines.join("\n"),
    reply_markup: { inline_keyboard: keyboard.slice(0, 20) }
  };
}

async function handleCallbackQuery(env, cb) {
  if (String(cb.message?.chat?.id || "") !== String(env.TELEGRAM_CHAT_ID)) return;

  const allowedParents = parseAllowedParentIds(env);
  if (allowedParents.length > 0 && !allowedParents.includes(cb.from?.id)) {
    await telegramFetch(env, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "승인 권한이 없는 계정입니다.",
      show_alert: true
    }).catch(() => {});
    return;
  }

  const match = String(cb.data || "").match(
    /^(a30|a60|avw|acw|w30|w60|asw|rej|rev|delkw):([0-9a-fA-F]{32})$/
  );
  if (!match) return;

  const action = match[1];
  const pageId = toHyphenatedUuid(match[2]);
  const approverName =
    [cb.from?.first_name, cb.from?.last_name].filter(Boolean).join(" ") ||
    cb.from?.username ||
    "부모님";

  // 금지어 삭제 버튼
  if (action === "delkw") {
    const page = await notionFetch(env, `/pages/${pageId}`);
    const title = getTitleValue(page.properties?.["제목"]) || "항목";

    await notionFetch(env, `/pages/${pageId}`, {
      method: "PATCH",
      body: { archived: true }
    });

    await telegramFetch(env, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: `"${title.slice(0, 25)}" 삭제 완료!`
    }).catch(() => {});

    const updatedRows = await fetchNotionKeywordRows(env);
    const listPayload = buildBanListPayload(updatedRows);

    await telegramFetch(env, "editMessageText", {
      chat_id: cb.message.chat.id,
      message_id: cb.message.message_id,
      text: `${listPayload.text}\n\n✅ ${escapeHtml(approverName)}님이 <b>${escapeHtml(title)}</b> 삭제함`,
      parse_mode: "HTML",
      reply_markup: listPayload.reply_markup
    }).catch(() => {});
    return;
  }

  const notionPage = await notionFetch(env, `/pages/${pageId}`);
  const props = notionPage.properties || {};
  const currentState = getSelectValue(props["상태"]);
  const currentScope = getSelectValue(props["허용범위"]);
  const videoId = getRichTextValue(props["Video ID"]);
  const channelName = getRichTextValue(props["채널명"]) || "알 수 없는 채널";
  const channelKey = getRichTextValue(props["채널ID"]);
  const pageUrl = props["URL"]?.url || "";

  // 권한 회수 / 채널·사이트 허용 취소
  if (action === "rev") {
    if (currentState !== "승인" && currentState !== "영구허용") {
      await telegramFetch(env, "answerCallbackQuery", {
        callback_query_id: cb.id,
        text: "이미 회수되었거나 거절된 항목입니다.",
        show_alert: true
      }).catch(() => {});
      await updateTelegramResultMessage(
        env,
        cb,
        `ℹ️ 이미 차단(회수)된 항목입니다.`,
        { inline_keyboard: [] },
        videoId,
        pageUrl
      );
      return;
    }

    const isChannel = currentScope === "채널";
    const isWebsite = currentScope === "웹사이트";

    await notionFetch(env, `/pages/${pageId}`, {
      method: "PATCH",
      body: {
        properties: {
          상태: { select: { name: "거절" } },
          만료시각: { date: null },
          승인자: {
            rich_text: [{ text: { content: `${approverName} (권한회수)` } }]
          }
        }
      }
    });

    const toastText = isWebsite
      ? `[${channelKey || channelName}] 사이트 허용을 취소했습니다.`
      : isChannel
        ? `[${channelName}] 채널 허용을 취소했습니다.`
        : "시청 권한을 회수했습니다.";
    const resultLine = isWebsite
      ? `🚫 ${approverName}님이 [${channelKey || channelName}] 사이트 접근 권한을 회수(차단)함`
      : isChannel
        ? `🚫 ${approverName}님이 [${channelName}] 채널 허용을 취소(차단)함`
        : `🚫 ${approverName}님이 [시청권한 회수] 처리함`;

    await telegramFetch(env, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: toastText
    }).catch(() => {});

    await updateTelegramResultMessage(
      env,
      cb,
      resultLine,
      { inline_keyboard: [] },
      videoId,
      pageUrl
    );
    return;
  }

  // 중복 클릭 방지
  if (currentState && currentState !== "대기") {
    const prevApprover = getRichTextValue(props["승인자"]) || "다른 부모님";
    const revokeScope =
      currentScope === "채널"
        ? "channel"
        : currentScope === "웹사이트"
          ? currentState === "영구허용"
            ? "website"
            : "website_temp"
          : "video";
    const keepRevokeBtn =
      currentState === "승인" || currentState === "영구허용"
        ? buildRevokeKeyboard(pageId, revokeScope)
        : { inline_keyboard: [] };

    await telegramFetch(env, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: `이미 ${prevApprover}님이 [${currentState}] 처리했습니다.`,
      show_alert: true
    }).catch(() => {});

    await updateTelegramResultMessage(
      env,
      cb,
      `ℹ️ 이미 ${prevApprover}님이 [${currentState}] 처리 완료했습니다.`,
      keepRevokeBtn,
      videoId,
      pageUrl
    );
    return;
  }

  const now = Date.now();
  const tzOffset = getTzOffsetHours(env);
  let notionUpdate = {};
  let toastText = "";
  let resultLine = "";

  if (action === "a30" || action === "a60" || action === "w30" || action === "w60") {
    const mins = action === "a30" || action === "w30" ? 30 : 60;
    const expiresAt = now + mins * 60 * 1000;
    const expiryLabel = formatTimeHHMM(expiresAt, tzOffset);
    notionUpdate = {
      상태: { select: { name: "승인" } },
      승인유형: { select: { name: mins === 30 ? "일회성(30분)" : "일회성(1시간)" } },
      만료시각: { date: { start: new Date(expiresAt).toISOString() } },
      승인자: { rich_text: [{ text: { content: approverName } }] }
    };
    toastText = `${mins}분 승인 완료! (만료 ${expiryLabel})`;
    resultLine = `✅ ${approverName}님이 [${mins}분 승인] 처리함 (만료: ${expiryLabel})`;
  } else if (action === "avw") {
    notionUpdate = {
      허용범위: { select: { name: "영상" } },
      상태: { select: { name: "영구허용" } },
      승인유형: { select: { name: "영상 상시허용" } },
      만료시각: { date: null },
      승인자: { rich_text: [{ text: { content: approverName } }] }
    };
    toastText = "이 영상을 상시 허용했습니다.";
    resultLine = `⭐ ${approverName}님이 [이 영상 상시허용] 처리함`;
  } else if (action === "acw") {
    notionUpdate = {
      제목: { title: [{ text: { content: `[채널] ${channelName}`.slice(0, 180) } }] },
      허용범위: { select: { name: "채널" } },
      상태: { select: { name: "영구허용" } },
      승인유형: { select: { name: "채널 상시허용" } },
      만료시각: { date: null },
      승인자: { rich_text: [{ text: { content: approverName } }] }
    };
    toastText = `[${channelName}] 채널을 상시 허용했습니다!`;
    resultLine = `📺 ${approverName}님이 [${channelName}] 채널을 상시허용(화이트리스트) 처리함`;
  } else if (action === "asw") {
    const hostLabel = channelKey || channelName;
    notionUpdate = {
      제목: { title: [{ text: { content: `[웹사이트] ${hostLabel}`.slice(0, 180) } }] },
      허용범위: { select: { name: "웹사이트" } },
      상태: { select: { name: "영구허용" } },
      승인유형: { select: { name: "웹사이트 상시허용" } },
      만료시각: { date: null },
      승인자: { rich_text: [{ text: { content: approverName } }] }
    };
    toastText = `[${hostLabel}] 사이트를 상시 허용했습니다!`;
    resultLine = `🌐 ${approverName}님이 [${hostLabel}] 사이트를 상시허용 처리함`;
  } else if (action === "rej") {
    notionUpdate = {
      상태: { select: { name: "거절" } },
      만료시각: { date: null },
      승인자: { rich_text: [{ text: { content: approverName } }] }
    };
    toastText = "요청을 거절했습니다.";
    resultLine = `❌ ${approverName}님이 [거절] 처리함`;
  }

  await notionFetch(env, `/pages/${pageId}`, {
    method: "PATCH",
    body: { properties: notionUpdate }
  });

  await telegramFetch(env, "answerCallbackQuery", {
    callback_query_id: cb.id,
    text: toastText
  }).catch(() => {});

  let nextMarkup = { inline_keyboard: [] };
  if (action !== "rej") {
    const scopeKey =
      action === "acw"
        ? "channel"
        : action === "asw"
          ? "website"
          : action === "w30" || action === "w60"
            ? "website_temp"
            : "video";
    nextMarkup = buildRevokeKeyboard(pageId, scopeKey);
  }

  await updateTelegramResultMessage(env, cb, resultLine, nextMarkup, videoId, pageUrl);
}

async function handleCommandMessage(env, msg) {
  if (!msg || !msg.text || msg.from?.is_bot) return;
  if (String(msg.chat?.id || "") !== String(env.TELEGRAM_CHAT_ID)) return;

  const allowedParents = parseAllowedParentIds(env);
  if (allowedParents.length > 0 && !allowedParents.includes(msg.from?.id)) return;

  const match = msg.text
    .trim()
    .match(/^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/);
  if (!match) return;

  const cmd = match[1].toLowerCase();
  const arg = (match[2] || "").trim();
  const senderName =
    [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") ||
    msg.from?.username ||
    "부모님";

  if (cmd === "help") {
    await telegramFetch(env, "sendMessage", {
      chat_id: env.TELEGRAM_CHAT_ID,
      text: [
        `🛡️ <b>[YTGuard 텔레그램 명령어 안내]</b>`,
        ``,
        `• <code>/ban 단어1, 단어2</code> — 금지어 추가 (Notion 자동 저장)`,
        `• <code>/unban 단어</code> — 금지어 삭제`,
        `• <code>/banlist</code> — 현재 금지어 목록 및 버튼 삭제`,
        `• <code>/help</code> — 이 도움말 보기`
      ].join("\n"),
      parse_mode: "HTML"
    });
    return;
  }

  if (cmd === "banlist") {
    const rows = await fetchNotionKeywordRows(env);
    const payload = buildBanListPayload(rows);
    await telegramFetch(env, "sendMessage", {
      chat_id: env.TELEGRAM_CHAT_ID,
      text: payload.text,
      parse_mode: "HTML",
      reply_markup: payload.reply_markup
    });
    return;
  }

  if (cmd === "ban") {
    const newWords = arg
      .split(/[,;\n]/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (newWords.length === 0) {
      await telegramFetch(env, "sendMessage", {
        chat_id: env.TELEGRAM_CHAT_ID,
        text: "⚠️ 추가할 금지어를 함께 입력해 주세요.\n예: <code>/ban 피어싱, 공포, horror</code>",
        parse_mode: "HTML"
      });
      return;
    }

    const rows = await fetchNotionKeywordRows(env);
    const existingLower = new Set(
      parseKeywordsFromRows(rows).map((k) => k.toLowerCase())
    );
    const toAdd = newWords.filter((w) => !existingLower.has(w.toLowerCase()));

    if (toAdd.length === 0) {
      await telegramFetch(env, "sendMessage", {
        chat_id: env.TELEGRAM_CHAT_ID,
        text: `ℹ️ 이미 등록된 금지어입니다: <b>${escapeHtml(newWords.join(", "))}</b>`,
        parse_mode: "HTML"
      });
      return;
    }

    const dbId = stripHyphens(env.NOTION_DATABASE_ID);
    await notionFetch(env, "/pages", {
      method: "POST",
      body: {
        parent: { database_id: dbId },
        properties: {
          제목: { title: [{ text: { content: toAdd.join(", ").slice(0, 180) } }] },
          허용범위: { select: { name: "금지어" } },
          상태: { select: { name: "영구허용" } },
          요청사유: { rich_text: [{ text: { content: "텔레그램으로 추가됨" } }] },
          승인자: { rich_text: [{ text: { content: senderName } }] },
          요청일시: { date: { start: new Date().toISOString() } }
        }
      }
    });

    const updatedCount = parseKeywordsFromRows(await fetchNotionKeywordRows(env)).length;
    await telegramFetch(env, "sendMessage", {
      chat_id: env.TELEGRAM_CHAT_ID,
      text: `✅ <b>금지어 추가 완료!</b> (Notion 저장됨)\n\n• 추가된 단어: <b>${escapeHtml(toAdd.join(", "))}</b>\n• 등록자: ${escapeHtml(senderName)}\n• 전체 금지어 수: ${updatedCount}개`,
      parse_mode: "HTML"
    });
    return;
  }

  if (cmd === "unban") {
    const targets = arg
      .split(/[,;\n]/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    if (targets.length === 0) {
      await telegramFetch(env, "sendMessage", {
        chat_id: env.TELEGRAM_CHAT_ID,
        text: "⚠️ 삭제할 금지어를 입력해 주세요.\n예: <code>/unban 피어싱</code> 또는 <code>/banlist</code>",
        parse_mode: "HTML"
      });
      return;
    }

    const targetSet = new Set(targets);
    const rows = await fetchNotionKeywordRows(env);
    const removedWords = [];

    for (const row of rows) {
      const words = getTitleValue(row.properties?.["제목"])
        .split(/[,;\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const remaining = [];
      let changed = false;

      for (const w of words) {
        if (targetSet.has(w.toLowerCase())) {
          removedWords.push(w);
          changed = true;
        } else {
          remaining.push(w);
        }
      }
      if (!changed) continue;

      if (remaining.length === 0) {
        await notionFetch(env, `/pages/${row.id}`, {
          method: "PATCH",
          body: { archived: true }
        });
      } else {
        await notionFetch(env, `/pages/${row.id}`, {
          method: "PATCH",
          body: {
            properties: {
              제목: { title: [{ text: { content: remaining.join(", ").slice(0, 180) } }] }
            }
          }
        });
      }
    }

    if (removedWords.length === 0) {
      await telegramFetch(env, "sendMessage", {
        chat_id: env.TELEGRAM_CHAT_ID,
        text: `ℹ️ 일치하는 금지어가 없습니다: <b>${escapeHtml(arg)}</b>`,
        parse_mode: "HTML"
      });
      return;
    }

    const updatedCount = parseKeywordsFromRows(await fetchNotionKeywordRows(env)).length;
    await telegramFetch(env, "sendMessage", {
      chat_id: env.TELEGRAM_CHAT_ID,
      text: `🗑️ <b>금지어 삭제 완료!</b> (Notion 반영됨)\n\n• 삭제된 단어: <b>${escapeHtml(removedWords.join(", "))}</b>\n• 처리자: ${escapeHtml(senderName)}\n• 남은 금지어 수: ${updatedCount}개`,
      parse_mode: "HTML"
    });
  }
}

// ============================================================================
// 90일 지난 오래된 기록 자동 정리 (Cloudflare Cron Trigger 지원)
// ============================================================================

async function runScheduledCleanup(env) {
  const days = Number(env.AUTO_CLEANUP_DAYS ?? 90);
  if (!Number.isFinite(days) || days <= 0) return 0;

  const dbId = stripHyphens(env.NOTION_DATABASE_ID);
  const now = Date.now();
  const cutoffIso = new Date(now - days * 24 * 60 * 60 * 1000).toISOString();

  let startCursor = undefined;
  let archivedCount = 0;

  for (let p = 0; p < 5 && archivedCount < 20; p++) {
    const body = {
      filter: { property: "요청일시", date: { before: cutoffIso } },
      sorts: [{ property: "요청일시", direction: "ascending" }],
      page_size: 25
    };
    if (startCursor) body.start_cursor = startCursor;

    const res = await notionFetch(env, `/databases/${dbId}/query`, {
      method: "POST",
      body
    });

    for (const row of res.results || []) {
      if (archivedCount >= 20) break;
      const props = row.properties || {};
      const state = getSelectValue(props["상태"]);
      const scope = getSelectValue(props["허용범위"]);
      const expiryIso = getDateStart(props["만료시각"]);
      const expiryMs = expiryIso ? Date.parse(expiryIso) : null;

      if (state === "영구허용" || scope === "금지어") continue;
      if (state === "승인" && expiryMs && expiryMs > now) continue;

      await notionFetch(env, `/pages/${row.id}`, {
        method: "PATCH",
        body: { archived: true }
      });
      archivedCount++;
    }

    if (!res.has_more || !res.next_cursor) break;
    startCursor = res.next_cursor;
  }

  return archivedCount;
}

// ============================================================================
// 원클릭 초기 세팅 & 진단 엔드포인트 (/admin/setup)
// ============================================================================

async function handleAdminSetup(env, url) {
  const secret = url.searchParams.get("secret") || "";
  if (!env.TELEGRAM_WEBHOOK_SECRET || secret !== env.TELEGRAM_WEBHOOK_SECRET) {
    return jsonResponse({ ok: false, error: "Invalid secret parameter." }, 403);
  }

  const webhookUrl = `${url.origin}/telegram/webhook`;
  const report = { ok: true, webhookUrl };

  // 1) Telegram Webhook 등록
  await telegramFetch(env, "setWebhook", {
    url: webhookUrl,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["callback_query", "message"]
  });
  report.telegramWebhook = "OK";

  // 2) Telegram 슬래시 명령어 메뉴 등록
  await telegramFetch(env, "setMyCommands", {
    commands: [
      { command: "ban", description: "금지어 추가 (예: /ban 피어싱, 공포)" },
      { command: "unban", description: "금지어 삭제 (예: /unban 피어싱)" },
      { command: "banlist", description: "현재 금지어 목록 보기 및 버튼 삭제" },
      { command: "help", description: "YTGuard 명령어 사용법" }
    ]
  });
  report.telegramCommands = "OK";

  // 3) Notion DB 연결 확인 및 기본 금지어 시드
  const rows = await seedDefaultKeywordsIfEmpty(env);
  report.notionConnection = "OK";
  report.keywordRowsCount = rows.length;

  return jsonResponse(report);
}

// ============================================================================
// Worker 메인 진입점 (fetch + scheduled)
// ============================================================================

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // 1. 헬스체크
      if (path === "/" || path === "/health") {
        return jsonResponse({ ok: true, service: "YTGuard Worker v2" });
      }

      // 2. 원클릭 Webhook 등록 및 연결 진단
      if (path === "/admin/setup" && request.method === "GET") {
        return await handleAdminSetup(env, url);
      }

      // 3. Telegram Webhook 수신
      if (path === "/telegram/webhook" && request.method === "POST") {
        const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
        if (
          env.TELEGRAM_WEBHOOK_SECRET &&
          headerSecret !== env.TELEGRAM_WEBHOOK_SECRET
        ) {
          return jsonResponse({ ok: false, error: "Forbidden" }, 403);
        }

        const update = await request.json();
        if (update.callback_query) {
          ctx.waitUntil(
            handleCallbackQuery(env, update.callback_query).catch((err) =>
              console.error("[YTGuard Worker] callback error:", err)
            )
          );
        } else if (update.message) {
          ctx.waitUntil(
            handleCommandMessage(env, update.message).catch((err) =>
              console.error("[YTGuard Worker] command error:", err)
            )
          );
        }
        return jsonResponse({ ok: true });
      }

      // 4. 브라우저 확장 프로그램 API (X-YTGuard-Key 인증 필수)
      if (path.startsWith("/api/")) {
        const deviceKey = request.headers.get("X-YTGuard-Key") || "";
        if (!env.DEVICE_API_KEY || deviceKey !== env.DEVICE_API_KEY) {
          return jsonResponse({ ok: false, error: "Unauthorized device key" }, 401);
        }

        if (path === "/api/keywords" && request.method === "GET") {
          return await handleGetKeywords(env);
        }

        const body = request.method === "POST" ? await request.json() : {};

        if (path === "/api/video/check") {
          return await handleCheckVideo(env, body);
        }
        if (path === "/api/video/request") {
          return await handleRequestVideo(env, body);
        }
        if (path === "/api/web/check") {
          return await handleCheckWebsite(env, body);
        }
        if (path === "/api/web/request") {
          return await handleRequestWebsite(env, body);
        }
      }

      return jsonResponse({ ok: false, error: "Not found" }, 404);
    } catch (err) {
      console.error("[YTGuard Worker] Error:", err);
      return jsonResponse({ ok: false, status: "ERROR", error: err.message }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runScheduledCleanup(env).catch((err) => console.error(err)));
  }
};
