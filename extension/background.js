importScripts("config.js");

const BASE_CONFIG = globalThis.YTGUARD_CONFIG || {};
let CONFIG = { ...BASE_CONFIG };

const USER_SETTINGS_KEY = "ytguard_user_settings";

async function syncRuntimeConfig() {
  try {
    const data = await chrome.storage.local.get(USER_SETTINGS_KEY);
    const saved = data[USER_SETTINGS_KEY] || {};
    CONFIG = {
      ...BASE_CONFIG,
      WORKER_URL:
        saved.workerUrl !== undefined && saved.workerUrl !== ""
          ? saved.workerUrl
          : BASE_CONFIG.WORKER_URL,
      DEVICE_API_KEY:
        saved.deviceApiKey !== undefined && saved.deviceApiKey !== ""
          ? saved.deviceApiKey
          : BASE_CONFIG.DEVICE_API_KEY,
      DEVICE_NAME:
        saved.deviceName !== undefined && saved.deviceName !== ""
          ? saved.deviceName
          : BASE_CONFIG.DEVICE_NAME,
      ALLOW_SEARCH:
        saved.allowSearch !== undefined
          ? Boolean(saved.allowSearch)
          : BASE_CONFIG.ALLOW_SEARCH
    };
  } catch {
    CONFIG = { ...BASE_CONFIG };
  }
  return CONFIG;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[USER_SETTINGS_KEY]) {
    syncRuntimeConfig();
  }
});

chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

const STORAGE_KEYS = {
  ACCESS_CACHE: "ytguard_access_cache",
  OEMBED_CACHE: "ytguard_oembed_cache",
  PENDING_REQUESTS: "ytguard_pending_requests",
  TELEGRAM_OFFSET: "ytguard_telegram_offset",
  LAST_CLEANUP_AT: "ytguard_last_cleanup_at",
  WEB_KEYWORDS_CACHE: "ytguard_web_keywords_cache",
  WEB_KEYWORDS_SEEDED: "ytguard_web_keywords_seeded",
  WEB_ACCESS_CACHE: "ytguard_web_access_cache"
};

const POLL_ALARM_NAME = "ytguard-telegram-poll";

// 현재 승인 대기 화면이 열려 있는 content script 포트 목록 (MV3 Service Worker 활성 유지용)
const activeWaitPorts = new Set();
let isPollingLoopRunning = false;
let isCleanupRunning = false;

// ============================================================================
// 유틸리티 함수
// ============================================================================

function isWorkerMode() {
  if (!CONFIG) return false;
  const url = String(CONFIG.WORKER_URL || "").trim();
  const key = String(CONFIG.DEVICE_API_KEY || "").trim();
  return (
    /^https?:\/\//i.test(url) &&
    !url.includes("YOUR_") &&
    key !== "" &&
    !key.includes("YOUR_")
  );
}

function isConfigReady() {
  if (!CONFIG) return false;
  if (isWorkerMode()) return true;
  const values = [
    CONFIG.TELEGRAM_BOT_TOKEN,
    CONFIG.TELEGRAM_CHAT_ID,
    CONFIG.NOTION_TOKEN,
    CONFIG.NOTION_DATABASE_ID
  ];
  return values.every(
    (v) => typeof v === "string" && v.trim() !== "" && !v.includes("YOUR_")
  );
}

async function workerFetch(path, body = null) {
  const baseUrl = String(CONFIG.WORKER_URL || "").trim().replace(/\/+$/, "");
  const res = await fetch(`${baseUrl}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      "X-YTGuard-Key": String(CONFIG.DEVICE_API_KEY || "").trim()
    },
    body: body ? JSON.stringify(body) : undefined
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }

  if (!res.ok) {
    throw new Error(data?.error || `Worker HTTP ${res.status}`);
  }
  return data;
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

function formatTimeHHMM(timestampMs) {
  const d = new Date(timestampMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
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

async function getStorage(key, fallback) {
  const data = await chrome.storage.local.get(key);
  return data[key] !== undefined ? data[key] : fallback;
}

async function setStorage(key, value) {
  await chrome.storage.local.set({ [key]: value });
}

// ============================================================================
// YouTube oEmbed 메타데이터 조회 (DOM 스크래핑 한계 및 iframe 대응)
// ============================================================================

async function resolveVideoMetadata(videoId, clientMeta = {}) {
  const oembedCache = await getStorage(STORAGE_KEYS.OEMBED_CACHE, {});
  const cached = oembedCache[videoId];
  const now = Date.now();

  let oembed = null;
  if (cached && now - cached.fetchedAt < 30 * 60 * 1000) {
    oembed = cached;
  } else {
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
          thumbnailUrl: json.thumbnail_url || "",
          fetchedAt: now
        };
        // 캐시 크기가 과도하게 커지지 않도록 최대 150개 유지
        const keys = Object.keys(oembedCache);
        if (keys.length > 150) {
          keys
            .sort((a, b) => (oembedCache[a].fetchedAt || 0) - (oembedCache[b].fetchedAt || 0))
            .slice(0, 40)
            .forEach((k) => delete oembedCache[k]);
        }
        oembedCache[videoId] = oembed;
        await setStorage(STORAGE_KEYS.OEMBED_CACHE, oembedCache);
      }
    } catch (err) {
      console.warn("[YTGuard] oEmbed 조회 실패:", err);
    }
  }

  const clientChannelHandle = normalizeChannelHandle(clientMeta.channelUrl || "");
  const clientChannelIdUC = normalizeChannelHandle(clientMeta.channelIdUC || "");
  const channelKey =
    (oembed && oembed.channelKey) ||
    clientChannelHandle ||
    clientChannelIdUC ||
    "";

  return {
    videoId,
    title:
      (oembed && oembed.title) ||
      clientMeta.title ||
      `YouTube 영상 (${videoId})`,
    channelName:
      (oembed && oembed.channelName) ||
      clientMeta.channelName ||
      "알 수 없는 채널",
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
// Notion API 통신
// ============================================================================

async function notionFetch(path, options = {}) {
  const res = await fetch(`https://api.notion.com/v1${path}`, {
    method: options.method || "GET",
    headers: {
      Authorization: `Bearer ${CONFIG.NOTION_TOKEN}`,
      "Notion-Version": CONFIG.NOTION_API_VERSION || "2022-06-28",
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
    const errMsg = data?.message || `Notion API HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return data;
}

async function queryNotionAccess(videoId, meta) {
  const dbId = stripHyphens(CONFIG.NOTION_DATABASE_ID);

  // 1) 영상 단위 매칭 조건 (rich_text만 사용해 Select 옵션 미생성 시에도 안전)
  const videoOnlyFilter = {
    property: "Video ID",
    rich_text: { equals: videoId }
  };

  const orFilters = [videoOnlyFilter];

  // 2) 채널 단위 화이트리스트 매칭 조건 (허용범위=채널 AND 상태=영구허용 인 행만!)
  const channelMatchers = [];
  const uniqueIds = new Set(
    [meta.channelKey, meta.channelIdUC].filter((v) => v && v.trim() !== "")
  );

  for (const cid of uniqueIds) {
    channelMatchers.push({ property: "채널ID", rich_text: { equals: cid } });
  }
  if (meta.channelName && meta.channelName !== "알 수 없는 채널") {
    channelMatchers.push({
      property: "채널명",
      rich_text: { equals: meta.channelName }
    });
  }

  if (channelMatchers.length > 0) {
    // Notion API는 복합 필터를 최대 2단계(or -> and)까지만 허용하므로 평탄화
    for (const matcher of channelMatchers) {
      orFilters.push({
        and: [
          { property: "허용범위", select: { equals: "채널" } },
          { property: "상태", select: { equals: "영구허용" } },
          matcher
        ]
      });
    }
  }

  const sorts = [
    { property: "요청일시", direction: "descending" },
    { timestamp: "last_edited_time", direction: "descending" }
  ];

  try {
    const result = await notionFetch(`/databases/${dbId}/query`, {
      method: "POST",
      body: {
        filter: orFilters.length === 1 ? orFilters[0] : { or: orFilters },
        sorts,
        page_size: 20
      }
    });
    return result.results || [];
  } catch (err) {
    // 아직 DB에 "채널" 또는 "영구허용" Select 옵션이 한 번도 생성되지 않은 초기 상태라면
    // 채널 화이트리스트 행이 0개라는 뜻이므로 Video ID 단독 조회로 안전하게 폴백
    if (String(err.message || "").includes("select option")) {
      const fallback = await notionFetch(`/databases/${dbId}/query`, {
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

async function createPendingNotionPage(meta, reason) {
  const dbId = stripHyphens(CONFIG.NOTION_DATABASE_ID);
  const nowIso = new Date().toISOString();
  const watchUrl = `https://www.youtube.com/watch?v=${meta.videoId}`;

  const properties = {
    제목: {
      title: [{ text: { content: meta.title.slice(0, 180) } }]
    },
    허용범위: {
      select: { name: "영상" }
    },
    "Video ID": {
      rich_text: [{ text: { content: meta.videoId } }]
    },
    채널ID: {
      rich_text: meta.channelKey
        ? [{ text: { content: meta.channelKey } }]
        : []
    },
    채널명: {
      rich_text: [{ text: { content: meta.channelName.slice(0, 100) } }]
    },
    URL: {
      url: watchUrl
    },
    상태: {
      select: { name: "대기" }
    },
    요청사유: {
      rich_text: [{ text: { content: (reason || "사유 미입력").slice(0, 200) } }]
    },
    요청일시: {
      date: { start: nowIso }
    }
  };

  return notionFetch("/pages", {
    method: "POST",
    body: {
      parent: { database_id: dbId },
      properties
    }
  });
}

async function getNotionPage(pageId) {
  return notionFetch(`/pages/${toHyphenatedUuid(pageId)}`);
}

async function updateNotionPage(pageId, properties) {
  return notionFetch(`/pages/${toHyphenatedUuid(pageId)}`, {
    method: "PATCH",
    body: { properties }
  });
}

// ============================================================================
// 승인 상태 확인 및 캐싱
// ============================================================================

function matchesChannelRow(row, meta) {
  const props = row.properties || {};
  const rowChannelId = getRichTextValue(props["채널ID"]).toLowerCase();
  const rowChannelName = getRichTextValue(props["채널명"]).toLowerCase();

  const candidates = [meta.channelKey, meta.channelIdUC]
    .filter(Boolean)
    .map((s) => s.toLowerCase());

  if (rowChannelId && candidates.includes(rowChannelId)) {
    return true;
  }
  if (
    rowChannelName &&
    meta.channelName &&
    meta.channelName !== "알 수 없는 채널" &&
    rowChannelName === meta.channelName.toLowerCase()
  ) {
    return true;
  }
  return false;
}

async function readAccessCache(videoId) {
  const cache = await getStorage(STORAGE_KEYS.ACCESS_CACHE, {});
  const entry = cache[videoId];
  if (!entry) return null;

  const ttlMs = (CONFIG.CACHE_TTL_SECONDS || 120) * 1000;
  if (Date.now() - entry.cachedAt > ttlMs) {
    return null;
  }
  if (entry.status === "ALLOWED" && !entry.permanent && entry.expiresAt) {
    if (Date.now() >= entry.expiresAt) {
      return null;
    }
  }
  return entry;
}

async function writeAccessCache(videoId, decision) {
  const cache = await getStorage(STORAGE_KEYS.ACCESS_CACHE, {});
  cache[videoId] = {
    ...decision,
    cachedAt: Date.now()
  };

  const keys = Object.keys(cache);
  if (keys.length > 200) {
    keys
      .sort((a, b) => (cache[a].cachedAt || 0) - (cache[b].cachedAt || 0))
      .slice(0, 50)
      .forEach((k) => delete cache[k]);
  }
  await setStorage(STORAGE_KEYS.ACCESS_CACHE, cache);
}

async function clearAccessCache(videoId) {
  const cache = await getStorage(STORAGE_KEYS.ACCESS_CACHE, {});
  if (videoId) {
    delete cache[videoId];
    await setStorage(STORAGE_KEYS.ACCESS_CACHE, cache);
  } else {
    await setStorage(STORAGE_KEYS.ACCESS_CACHE, {});
  }
}

async function checkVideoAccess(videoId, clientMeta = {}, forceRefresh = false) {
  if (!isConfigReady()) {
    return {
      status: "CONFIG_ERROR",
      error: "config.js 파일에 Cloudflare Worker 또는 Telegram/Notion 설정값을 먼저 입력해 주세요."
    };
  }

  if (isWorkerMode()) {
    if (!forceRefresh) {
      const cached = await readAccessCache(videoId);
      if (cached && cached.status === "ALLOWED") {
        return cached;
      }
    }
    try {
      const decision = await workerFetch("/api/video/check", {
        videoId,
        clientMeta
      });
      if (decision?.status === "ALLOWED") {
        await writeAccessCache(videoId, decision);
      } else {
        await clearAccessCache(videoId);
      }
      return decision;
    } catch (err) {
      console.error("[YTGuard] Worker 영상 조회 오류:", err);
      return {
        status: "ERROR",
        error: `Could not verify approval status. (${err.message})`
      };
    }
  }

  const meta = await resolveVideoMetadata(videoId, clientMeta);

  if (!forceRefresh) {
    const cached = await readAccessCache(videoId);
    if (cached && cached.status === "ALLOWED") {
      return { ...cached, meta: { ...meta, ...(cached.meta || {}) } };
    }
  }

  try {
    const rows = await queryNotionAccess(videoId, meta);
    const now = Date.now();

    // 1순위: 채널 상시 허용(화이트리스트) 확인
    const channelRow = rows.find((row) => {
      const p = row.properties || {};
      return (
        getSelectValue(p["허용범위"]) === "채널" &&
        getSelectValue(p["상태"]) === "영구허용" &&
        matchesChannelRow(row, meta)
      );
    });

    if (channelRow) {
      const decision = {
        status: "ALLOWED",
        scope: "channel",
        permanent: true,
        expiresAt: null,
        approvedBy: getRichTextValue(channelRow.properties["승인자"]) || "부모님",
        meta
      };
      await writeAccessCache(videoId, decision);
      return decision;
    }

    // 2순위: 해당 영상의 가장 최신 기록 확인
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
        const decision = {
          status: "ALLOWED",
          scope: "video",
          permanent: true,
          expiresAt: null,
          approvedBy,
          meta
        };
        await writeAccessCache(videoId, decision);
        return decision;
      }

      if (state === "승인") {
        if (expiryMs && expiryMs > now) {
          const decision = {
            status: "ALLOWED",
            scope: "video",
            permanent: false,
            expiresAt: expiryMs,
            approvedBy,
            meta
          };
          await writeAccessCache(videoId, decision);
          return decision;
        }
        return {
          status: "EXPIRED",
          expiredAt: expiryMs,
          approvedBy,
          meta
        };
      }

      if (state === "대기") {
        // 새로고침 후에도 대기 요청을 추적할 수 있도록 로컬 목록 보강
        await ensurePendingTracked(videoRow.id, meta);
        await ensurePollingAlarm();
        return {
          status: "PENDING",
          pageId: videoRow.id,
          meta
        };
      }

      if (state === "거절") {
        return {
          status: "REJECTED",
          approvedBy,
          meta
        };
      }
    }

    return {
      status: "BLOCKED",
      meta
    };
  } catch (err) {
    console.error("[YTGuard] Notion 조회 오류:", err);
    // Fail-Closed: 에러 발생 시 안전하게 차단 유지
    return {
      status: "ERROR",
      error: `Could not verify approval status. (${err.message})`,
      meta
    };
  }
}

// ============================================================================
// Telegram Bot API 통신
// ============================================================================

async function telegramFetch(method, payload = {}) {
  const url = `https://api.telegram.org/bot${CONFIG.TELEGRAM_BOT_TOKEN}/${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data?.description || `Telegram API HTTP ${res.status}`);
  }
  return data.result;
}

function buildTelegramRequestCaption(meta, reason) {
  const watchUrl = `https://www.youtube.com/watch?v=${meta.videoId}`;
  const channelLine = meta.channelKey
    ? `${escapeHtml(meta.channelName)} (${escapeHtml(meta.channelKey)})`
    : escapeHtml(meta.channelName);

  return [
    `🔔 <b>[유튜브 시청 승인 요청]</b>`,
    ``,
    `💻 <b>기기:</b> ${escapeHtml(CONFIG.DEVICE_NAME)}`,
    `🎬 <b>제목:</b> ${escapeHtml(meta.title)}`,
    `📺 <b>채널:</b> ${channelLine}`,
    `📝 <b>사유:</b> ${escapeHtml(reason || "사유 미입력")}`,
    `🔗 <a href="${watchUrl}">영상 링크 열기</a>`,
    ``,
    `아래 버튼으로 승인 또는 거절해 주세요.`
  ].join("\n");
}

function buildInlineKeyboard(pageId) {
  // Telegram callback_data 최대 64바이트 제한 준수: "a30:" (4) + 32hex = 36바이트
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

function buildRevokeKeyboard(pageId, scopeType) {
  const compactId = stripHyphens(pageId);
  let label = "시청권한 회수 (차단)";
  if (scopeType === "channel") {
    label = "채널 허용 취소 (차단)";
  } else if (scopeType === "website") {
    label = "사이트 허용 취소 (차단)";
  } else if (scopeType === "website_temp") {
    label = "사이트 권한 회수 (차단)";
  }
  return {
    inline_keyboard: [
      [
        {
          text: label,
          callback_data: `rev:${compactId}`
        }
      ]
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

async function sendApprovalRequestToTelegram(pageId, meta, reason) {
  const caption = buildTelegramRequestCaption(meta, reason);
  const replyMarkup = buildInlineKeyboard(pageId);

  // 썸네일 포함 전송 우선 시도 (부모님이 영상 내용을 직관적으로 확인 가능)
  if (meta.thumbnailUrl) {
    try {
      const msg = await telegramFetch("sendPhoto", {
        chat_id: CONFIG.TELEGRAM_CHAT_ID,
        photo: meta.thumbnailUrl,
        caption,
        parse_mode: "HTML",
        reply_markup: replyMarkup
      });
      return { messageId: msg.message_id, hasPhoto: true };
    } catch (err) {
      console.warn("[YTGuard] sendPhoto 실패, 텍스트 메시지로 폴백:", err);
    }
  }

  const msg = await telegramFetch("sendMessage", {
    chat_id: CONFIG.TELEGRAM_CHAT_ID,
    text: caption,
    parse_mode: "HTML",
    disable_web_page_preview: false,
    reply_markup: replyMarkup
  });
  return { messageId: msg.message_id, hasPhoto: false };
}

async function ensurePendingTracked(pageId, meta, extra = {}) {
  const pending = await getStorage(STORAGE_KEYS.PENDING_REQUESTS, {});
  const existing = pending[meta.videoId] || {};
  pending[meta.videoId] = {
    ...existing,
    pageId: toHyphenatedUuid(pageId),
    videoId: meta.videoId,
    title: meta.title,
    channelName: meta.channelName,
    channelKey: meta.channelKey,
    channelIdUC: meta.channelIdUC,
    channelUrl: meta.channelUrl,
    requestedAt: extra.requestedAt || existing.requestedAt || Date.now(),
    reason: extra.reason !== undefined ? extra.reason : existing.reason || "",
    messageId: extra.messageId || existing.messageId || null,
    hasPhoto: extra.hasPhoto !== undefined ? extra.hasPhoto : existing.hasPhoto || false
  };
  await setStorage(STORAGE_KEYS.PENDING_REQUESTS, pending);
}

async function removePendingByPageId(pageId) {
  const target = stripHyphens(pageId);
  const pending = await getStorage(STORAGE_KEYS.PENDING_REQUESTS, {});
  let removed = null;
  for (const [vid, item] of Object.entries(pending)) {
    if (stripHyphens(item.pageId) === target) {
      removed = item;
      delete pending[vid];
    }
  }
  await setStorage(STORAGE_KEYS.PENDING_REQUESTS, pending);
  return removed;
}

async function requestVideoApproval(videoId, clientMeta = {}, reason = "") {
  if (!isConfigReady()) {
    return {
      ok: false,
      error: "config.js 파일에 설정값을 먼저 입력해 주세요."
    };
  }

  if (isWorkerMode()) {
    try {
      return await workerFetch("/api/video/request", {
        videoId,
        clientMeta,
        reason,
        deviceName: CONFIG.DEVICE_NAME || "자녀 노트북"
      });
    } catch (err) {
      console.error("[YTGuard] Worker 승인 요청 오류:", err);
      return { ok: false, error: `Could not send request. (${err.message})` };
    }
  }

  const meta = await resolveVideoMetadata(videoId, clientMeta);
  const pending = await getStorage(STORAGE_KEYS.PENDING_REQUESTS, {});
  const existing = pending[videoId];
  const cooldownMs = (CONFIG.REQUEST_COOLDOWN_SECONDS || 60) * 1000;

  // 중복 연타 방지
  if (existing && Date.now() - existing.requestedAt < cooldownMs) {
    await ensurePollingAlarm();
    startPollingLoopIfNeeded();
    return {
      ok: true,
      alreadyPending: true,
      status: "PENDING",
      pageId: existing.pageId,
      meta
    };
  }

  // 요청 직전 이미 승인되었는지 최신 상태 확인
  const latest = await checkVideoAccess(videoId, clientMeta, true);
  if (latest.status === "ALLOWED") {
    return { ok: true, alreadyAllowed: true, decision: latest };
  }

  try {
    const page = await createPendingNotionPage(meta, reason);
    const tgResult = await sendApprovalRequestToTelegram(page.id, meta, reason);

    await ensurePendingTracked(page.id, meta, {
      requestedAt: Date.now(),
      reason,
      messageId: tgResult.messageId,
      hasPhoto: tgResult.hasPhoto
    });

    await ensurePollingAlarm();
    startPollingLoopIfNeeded();

    return {
      ok: true,
      status: "PENDING",
      pageId: page.id,
      meta
    };
  } catch (err) {
    console.error("[YTGuard] 승인 요청 전송 오류:", err);
    return {
      ok: false,
      error: `승인 요청을 보내지 못했습니다. (${err.message})`
    };
  }
}

// ============================================================================
// Telegram 콜백 폴링 (MV3 Service Worker 안전 설계)
// ============================================================================

async function ensurePollingAlarm() {
  const existing = await chrome.alarms.get(POLL_ALARM_NAME);
  if (!existing) {
    // 대기 중인 요청이 있을 때만 백업 알람(30초 간격) 가동
    chrome.alarms.create(POLL_ALARM_NAME, { periodInMinutes: 0.5 });
  }
}

async function pollTelegramOnce(timeoutSec) {
  if (!isConfigReady() || isWorkerMode()) return;

  const offset = await getStorage(STORAGE_KEYS.TELEGRAM_OFFSET, 0);
  const updates = await telegramFetch("getUpdates", {
    offset,
    timeout: timeoutSec,
    allowed_updates: ["callback_query", "message"]
  });

  if (!Array.isArray(updates) || updates.length === 0) return;

  // 다음 offset을 먼저 영속화하여 Service Worker 중단 시 중복 처리 방지
  const maxUpdateId = updates.reduce(
    (max, u) => Math.max(max, u.update_id || 0),
    offset - 1
  );
  if (maxUpdateId >= offset) {
    await setStorage(STORAGE_KEYS.TELEGRAM_OFFSET, maxUpdateId + 1);
  }

  for (const update of updates) {
    if (update.callback_query) {
      try {
        await handleTelegramCallbackQuery(update.callback_query);
      } catch (err) {
        console.error("[YTGuard] callback_query 처리 오류:", err);
      }
    } else if (update.message) {
      try {
        await handleTelegramCommandMessage(update.message);
      } catch (err) {
        console.error("[YTGuard] message 명령 처리 오류:", err);
      }
    }
  }
}

async function startPollingLoopIfNeeded() {
  if (isPollingLoopRunning || isWorkerMode()) return;
  if (!isConfigReady()) return;

  if (activeWaitPorts.size === 0) {
    return;
  }

  isPollingLoopRunning = true;
  try {
    // YouTube 시청/대기 탭이 열려 있는 동안 Long Polling 유지 (승인 및 즉시 권한 회수 지원)
    while (activeWaitPorts.size > 0) {
      try {
        const timeout = Math.min(CONFIG.TELEGRAM_POLL_TIMEOUT_SECONDS || 20, 25);
        await pollTelegramOnce(timeout);
      } catch (err) {
        console.warn("[YTGuard] Telegram 폴링 재시도 대기:", err.message);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  } finally {
    isPollingLoopRunning = false;
  }
}

async function updateTelegramResultMessage(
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
      await telegramFetch("editMessageCaption", {
        ...payload,
        caption: updatedText
      });
    } else {
      await telegramFetch("editMessageText", {
        ...payload,
        text: updatedText
      });
    }
  } catch (err) {
    console.warn("[YTGuard] 텔레그램 메시지 수정 실패:", err.message);
  }
}

async function handleTelegramCallbackQuery(cb) {
  const chatId = String(cb.message?.chat?.id || "");
  if (chatId !== String(CONFIG.TELEGRAM_CHAT_ID)) {
    return;
  }

  // 부모님 User ID 화이트리스트 검증 (설정이 비어있지 않은 경우)
  if (
    Array.isArray(CONFIG.ALLOWED_PARENT_USER_IDS) &&
    CONFIG.ALLOWED_PARENT_USER_IDS.length > 0
  ) {
    const senderId = cb.from?.id;
    if (!CONFIG.ALLOWED_PARENT_USER_IDS.includes(senderId)) {
      await telegramFetch("answerCallbackQuery", {
        callback_query_id: cb.id,
        text: "승인 권한이 없는 계정입니다.",
        show_alert: true
      }).catch(() => {});
      return;
    }
  }

  const dataStr = cb.data || "";
  const match = dataStr.match(/^(a30|a60|avw|acw|w30|w60|asw|rej|rev|delkw):([0-9a-fA-F]{32})$/);
  if (!match) {
    await telegramFetch("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "지원하지 않는 요청 형식입니다."
    }).catch(() => {});
    return;
  }

  const action = match[1];
  const pageId = toHyphenatedUuid(match[2]);
  const approverName =
    [cb.from?.first_name, cb.from?.last_name].filter(Boolean).join(" ") ||
    cb.from?.username ||
    "부모님";

  // 텔레그램 금지어 목록에서 인라인 삭제 버튼 클릭 처리
  if (action === "delkw") {
    await handleDeleteKeywordButton(cb, pageId, approverName);
    return;
  }

  // 1. Notion에서 최신 페이지 상태를 확인
  const notionPage = await getNotionPage(pageId);
  const props = notionPage.properties || {};
  const currentState = getSelectValue(props["상태"]);
  const currentScope = getSelectValue(props["허용범위"]);
  const videoId = getRichTextValue(props["Video ID"]);
  const channelName = getRichTextValue(props["채널명"]) || "알 수 없는 채널";
  const channelKey = getRichTextValue(props["채널ID"]);
  const title = getTitleValue(props["제목"]);
  const pageUrl = props["URL"]?.url || "";

  // 권한 회수 / 채널·사이트 허용 취소 처리
  if (action === "rev") {
    if (currentState !== "승인" && currentState !== "영구허용") {
      await telegramFetch("answerCallbackQuery", {
        callback_query_id: cb.id,
        text: "이미 회수되었거나 거절된 항목입니다.",
        show_alert: true
      }).catch(() => {});
      await updateTelegramResultMessage(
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

    await updateNotionPage(pageId, {
      상태: { select: { name: "거절" } },
      만료시각: { date: null },
      승인자: {
        rich_text: [{ text: { content: `${approverName} (권한회수)` } }]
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

    await telegramFetch("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: toastText
    }).catch(() => {});

    await updateTelegramResultMessage(
      cb,
      resultLine,
      { inline_keyboard: [] },
      videoId,
      pageUrl
    );

    if (isWebsite) {
      const host = (channelKey || channelName || "").toLowerCase();
      await clearWebAccessCache(host);
      await broadcastWebAccessUpdate({
        hostname: host,
        decision: {
          status: "REVOKED",
          scope: "website",
          approvedBy: approverName
        }
      });
    } else {
      if (isChannel) {
        await clearAccessCache(null);
      } else if (videoId) {
        await clearAccessCache(videoId);
      }

      await broadcastAccessUpdate({
        videoId,
        channelKey,
        channelName,
        decision: {
          status: "REVOKED",
          scope: isChannel ? "channel" : "video",
          approvedBy: approverName
        }
      });
    }
    return;
  }

  // 일반 승인/거절 중복 처리 방지 (엄마/아빠 동시 클릭)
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

    await telegramFetch("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: `이미 ${prevApprover}님이 [${currentState}] 처리했습니다.`,
      show_alert: true
    }).catch(() => {});
    await updateTelegramResultMessage(
      cb,
      `ℹ️ 이미 ${prevApprover}님이 [${currentState}] 처리 완료했습니다.`,
      keepRevokeBtn,
      videoId,
      pageUrl
    );
    await removePendingByPageId(pageId);
    return;
  }

  const now = Date.now();
  const isWebAction =
    action === "w30" ||
    action === "w60" ||
    action === "asw" ||
    (action === "rej" && currentScope === "웹사이트");

  let notionUpdate = {};
  let toastText = "";
  let resultLine = "";
  let broadcastDecision = null;

  if (action === "a30" || action === "a60" || action === "w30" || action === "w60") {
    const mins = action === "a30" || action === "w30" ? 30 : 60;
    const expiresAt = now + mins * 60 * 1000;
    const approvalType = mins === 30 ? "일회성(30분)" : "일회성(1시간)";
    const expiryLabel = formatTimeHHMM(expiresAt);

    notionUpdate = {
      상태: { select: { name: "승인" } },
      승인유형: { select: { name: approvalType } },
      만료시각: { date: { start: new Date(expiresAt).toISOString() } },
      승인자: { rich_text: [{ text: { content: approverName } }] }
    };
    toastText = `${mins}분 승인 완료! (만료 ${expiryLabel})`;
    resultLine = `✅ ${approverName}님이 [${mins}분 승인] 처리함 (만료: ${expiryLabel})`;
    broadcastDecision = {
      status: "ALLOWED",
      scope: isWebAction ? "website" : "video",
      permanent: false,
      expiresAt,
      approvedBy: approverName
    };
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
    broadcastDecision = {
      status: "ALLOWED",
      scope: "video",
      permanent: true,
      expiresAt: null,
      approvedBy: approverName
    };
  } else if (action === "acw") {
    // 채널 화이트리스트로 승격 (앞으로 해당 채널의 모든 영상 자동 허용)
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
    broadcastDecision = {
      status: "ALLOWED",
      scope: "channel",
      permanent: true,
      expiresAt: null,
      approvedBy: approverName
    };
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
    broadcastDecision = {
      status: "ALLOWED",
      scope: "website",
      permanent: true,
      expiresAt: null,
      approvedBy: approverName
    };
  } else if (action === "rej") {
    notionUpdate = {
      상태: { select: { name: "거절" } },
      만료시각: { date: null },
      승인자: { rich_text: [{ text: { content: approverName } }] }
    };
    toastText = "요청을 거절했습니다.";
    resultLine = `❌ ${approverName}님이 [거절] 처리함`;
    broadcastDecision = {
      status: "REJECTED",
      scope: isWebAction ? "website" : "video",
      approvedBy: approverName
    };
  }

  // 2. Notion 업데이트
  await updateNotionPage(pageId, notionUpdate);

  // 3. Telegram 응답(스피너 종료) 및 승인 건에는 권한 회수 버튼 표시
  await telegramFetch("answerCallbackQuery", {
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

  await updateTelegramResultMessage(cb, resultLine, nextMarkup, videoId, pageUrl);

  // 4. 대기 목록 정리, 캐시 갱신 및 열린 탭에 즉시 브로드캐스트
  await removePendingByPageId(pageId);

  if (isWebAction) {
    const host = (channelKey || channelName || "").toLowerCase();
    if (broadcastDecision.status === "ALLOWED") {
      await writeWebAccessCache(host, broadcastDecision);
    } else {
      await clearWebAccessCache(host);
    }
    await broadcastWebAccessUpdate({
      hostname: host,
      decision: broadcastDecision
    });
    return;
  }

  if (action === "acw") {
    await clearAccessCache(null);
  } else if (videoId) {
    if (broadcastDecision.status === "ALLOWED") {
      await writeAccessCache(videoId, {
        ...broadcastDecision,
        meta: { videoId, title, channelName, channelKey }
      });
    } else {
      await clearAccessCache(videoId);
    }
  }

  await broadcastAccessUpdate({
    videoId,
    channelKey,
    channelName,
    decision: broadcastDecision
  });
}

async function broadcastAccessUpdate(payload) {
  const message = { type: "ACCESS_UPDATED", ...payload };

  // 대기 포트에 즉시 푸시
  for (const port of activeWaitPorts) {
    try {
      port.postMessage(message);
    } catch {
      activeWaitPorts.delete(port);
    }
  }

  // 열려 있는 모든 YouTube 탭에도 브로드캐스트
  try {
    const tabs = await chrome.tabs.query({
      url: [
        "https://www.youtube.com/*",
        "https://m.youtube.com/*",
        "https://music.youtube.com/*",
        "https://www.youtube-nocookie.com/*"
      ]
    });
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, message).catch(() => {});
      }
    }
  } catch (err) {
    console.warn("[YTGuard] 탭 브로드캐스트 실패:", err);
  }
}

// ============================================================================
// v2: 일반 웹사이트 승인, Notion 커스텀 금지어 동기화 및 웹 탭 브로드캐스트
// ============================================================================

async function readWebAccessCache(hostname) {
  const key = String(hostname || "").toLowerCase();
  const cache = await getStorage(STORAGE_KEYS.WEB_ACCESS_CACHE, {});
  const entry = cache[key];
  if (!entry) return null;

  const ttlMs = (CONFIG.CACHE_TTL_SECONDS || 120) * 1000;
  if (Date.now() - entry.cachedAt > ttlMs) return null;
  if (entry.status === "ALLOWED" && !entry.permanent && entry.expiresAt) {
    if (Date.now() >= entry.expiresAt) return null;
  }
  return entry;
}

async function writeWebAccessCache(hostname, decision) {
  const key = String(hostname || "").toLowerCase();
  const cache = await getStorage(STORAGE_KEYS.WEB_ACCESS_CACHE, {});
  cache[key] = { ...decision, cachedAt: Date.now() };
  await setStorage(STORAGE_KEYS.WEB_ACCESS_CACHE, cache);
}

async function clearWebAccessCache(hostname) {
  const cache = await getStorage(STORAGE_KEYS.WEB_ACCESS_CACHE, {});
  if (hostname) {
    delete cache[String(hostname).toLowerCase()];
    await setStorage(STORAGE_KEYS.WEB_ACCESS_CACHE, cache);
  } else {
    await setStorage(STORAGE_KEYS.WEB_ACCESS_CACHE, {});
  }
}

// 기본 금지어를 최초 1회 Notion DB로 자동 등록 (이후 Notion이 단일 기준)
const DEFAULT_KEYWORD_GROUPS = [
  {
    label: "기본 금지어 (타투/문신)",
    words: "타투, 문신, 이레즈미, tattoo, tattoos, tattooed, tattooing"
  },
  {
    label: "기본 금지어 (폭력/자해)",
    words: "살인, 참수, 고어, 폭행, 잔인한, 유혈, 자해, 자살, gore, gory, beheading, dismember, brutal fight, street fight, bloodbath, massacre, self-harm, suicide"
  },
  {
    label: "기본 금지어 (성인/선정)",
    words: "야동, 성인물, 포르노, porn, porno, xxx, nsfw, hentai"
  }
];

async function fetchNotionKeywordRows() {
  const dbId = stripHyphens(CONFIG.NOTION_DATABASE_ID);
  try {
    const res = await notionFetch(`/databases/${dbId}/query`, {
      method: "POST",
      body: {
        filter: {
          property: "허용범위",
          select: { equals: "금지어" }
        },
        sorts: [{ property: "요청일시", direction: "ascending" }],
        page_size: 100
      }
    });
    return (res.results || []).filter(
      (row) => getSelectValue(row.properties?.["상태"]) !== "거절"
    );
  } catch (err) {
    if (String(err.message || "").includes("select option")) {
      return [];
    }
    throw err;
  }
}

let seedInFlightPromise = null;

async function seedDefaultKeywordsToNotionIfNeeded() {
  if (!isConfigReady()) return [];
  if (seedInFlightPromise) return seedInFlightPromise;

  seedInFlightPromise = (async () => {
    if (isWorkerMode()) {
    if (!forceRefresh && cached && Date.now() - (cached.syncedAt || 0) <= syncMs) {
      return Array.isArray(cached.keywords) ? cached.keywords : fallbackDefaults;
    }
    try {
      const res = await workerFetch("/api/keywords");
      const keywords = Array.isArray(res?.keywords) ? res.keywords : fallbackDefaults;
      await setStorage(STORAGE_KEYS.WEB_KEYWORDS_CACHE, {
        keywords,
        syncedAt: Date.now()
      });
      return keywords;
    } catch (err) {
      console.warn("[YTGuard] Worker 금지어 조회 실패:", err.message);
      return Array.isArray(cached?.keywords) ? cached.keywords : fallbackDefaults;
    }
  }

  const seeded = await getStorage(STORAGE_KEYS.WEB_KEYWORDS_SEEDED, false);
    const existingRows = await fetchNotionKeywordRows();
    if (existingRows.length > 0) {
      if (!seeded) await setStorage(STORAGE_KEYS.WEB_KEYWORDS_SEEDED, true);
      return existingRows;
    }
    if (seeded) return [];

    const dbId = stripHyphens(CONFIG.NOTION_DATABASE_ID);
    const nowIso = new Date().toISOString();
    const created = [];

    for (const group of DEFAULT_KEYWORD_GROUPS) {
      try {
        const page = await notionFetch("/pages", {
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
        await new Promise((r) => setTimeout(r, 350));
      } catch (err) {
        console.warn("[YTGuard] 기본 금지어 Notion 시드 실패:", err.message);
      }
    }

    if (created.length > 0) {
      await setStorage(STORAGE_KEYS.WEB_KEYWORDS_SEEDED, true);
    }
    return created;
  })();

  try {
    return await seedInFlightPromise;
  } finally {
    seedInFlightPromise = null;
  }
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

async function getEffectiveBlockedKeywords(forceRefresh = false) {
  const wf = CONFIG.WEB_FILTER || {};
  const fallbackDefaults = Array.isArray(wf.BLOCKED_KEYWORDS)
    ? wf.BLOCKED_KEYWORDS
    : [];

  if (!isConfigReady()) {
    return Array.from(
      new Set(fallbackDefaults.map((k) => String(k).trim()).filter(Boolean))
    );
  }

  const syncMs = (wf.SYNC_INTERVAL_SECONDS || 300) * 1000;
  const cached = await getStorage(STORAGE_KEYS.WEB_KEYWORDS_CACHE, null);
  if (isWorkerMode()) {
    if (!forceRefresh && cached && Date.now() - (cached.syncedAt || 0) <= syncMs) {
      return Array.isArray(cached.keywords) ? cached.keywords : fallbackDefaults;
    }
    try {
      const res = await workerFetch("/api/keywords");
      const keywords = Array.isArray(res?.keywords) ? res.keywords : fallbackDefaults;
      await setStorage(STORAGE_KEYS.WEB_KEYWORDS_CACHE, {
        keywords,
        syncedAt: Date.now()
      });
      return keywords;
    } catch (err) {
      console.warn("[YTGuard] Worker 금지어 조회 실패:", err.message);
      return Array.isArray(cached?.keywords) ? cached.keywords : fallbackDefaults;
    }
  }

  const seeded = await getStorage(STORAGE_KEYS.WEB_KEYWORDS_SEEDED, false);

  if (
    seeded &&
    !forceRefresh &&
    cached &&
    Date.now() - (cached.syncedAt || 0) <= syncMs
  ) {
    return Array.isArray(cached.keywords) ? cached.keywords : fallbackDefaults;
  }

  try {
    const rows = await seedDefaultKeywordsToNotionIfNeeded();
    const keywords = parseKeywordsFromRows(rows);
    await setStorage(STORAGE_KEYS.WEB_KEYWORDS_CACHE, {
      keywords,
      syncedAt: Date.now()
    });
    return keywords;
  } catch (err) {
    console.warn("[YTGuard] Notion 금지어 동기화 실패:", err.message);
    return Array.isArray(cached?.keywords) ? cached.keywords : fallbackDefaults;
  }
}

async function broadcastKeywordsUpdated(keywords) {
  const message = { type: "KEYWORDS_UPDATED", keywords };
  try {
    const tabs = await chrome.tabs.query({ url: ["https://*/*", "http://*/*"] });
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, message).catch(() => {});
      }
    }
  } catch {
    // ignore
  }
}

// ============================================================================
// Telegram 슬래시 명령어 (/ban, /unban, /banlist, /help) 처리
// ============================================================================

async function registerTelegramBotCommands() {
  if (!isConfigReady()) return;
  try {
    await telegramFetch("setMyCommands", {
      commands: [
        { command: "ban", description: "금지어 추가 (예: /ban 피어싱, 공포)" },
        { command: "unban", description: "금지어 삭제 (예: /unban 피어싱)" },
        { command: "banlist", description: "현재 금지어 목록 보기 및 버튼 삭제" },
        { command: "help", description: "YTGuard 명령어 사용법" }
      ]
    });
  } catch (err) {
    console.warn("[YTGuard] setMyCommands 등록 실패:", err.message);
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
    const label = note ? `${title} <i>(${escapeHtml(note)})</i>` : escapeHtml(title);
    lines.push(`${idx + 1}. ${note ? escapeHtml(title) + ` <i>(${escapeHtml(note)})</i>` : label}`);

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

async function handleDeleteKeywordButton(cb, pageId, approverName) {
  try {
    const page = await getNotionPage(pageId);
    const title = getTitleValue(page.properties?.["제목"]) || "항목";

    await notionFetch(`/pages/${toHyphenatedUuid(pageId)}`, {
      method: "PATCH",
      body: { archived: true }
    });

    const keywords = await getEffectiveBlockedKeywords(true);
    await broadcastKeywordsUpdated(keywords);

    await telegramFetch("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: `"${title.slice(0, 25)}" 삭제 완료!`
    }).catch(() => {});

    const updatedRows = await fetchNotionKeywordRows();
    const listPayload = buildBanListPayload(updatedRows);

    await telegramFetch("editMessageText", {
      chat_id: cb.message.chat.id,
      message_id: cb.message.message_id,
      text: `${listPayload.text}\n\n✅ ${escapeHtml(approverName)}님이 <b>${escapeHtml(title)}</b> 삭제함`,
      parse_mode: "HTML",
      reply_markup: listPayload.reply_markup
    }).catch(() => {});
  } catch (err) {
    await telegramFetch("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: `삭제 실패: ${err.message}`,
      show_alert: true
    }).catch(() => {});
  }
}

async function handleTelegramCommandMessage(msg) {
  if (!msg || !msg.text || msg.from?.is_bot) return;

  const chatId = String(msg.chat?.id || "");
  if (chatId !== String(CONFIG.TELEGRAM_CHAT_ID)) return;

  if (
    Array.isArray(CONFIG.ALLOWED_PARENT_USER_IDS) &&
    CONFIG.ALLOWED_PARENT_USER_IDS.length > 0
  ) {
    if (!CONFIG.ALLOWED_PARENT_USER_IDS.includes(msg.from?.id)) {
      return;
    }
  }

  const text = msg.text.trim();
  const cmdMatch = text.match(/^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/);
  if (!cmdMatch) return;

  const cmd = cmdMatch[1].toLowerCase();
  const arg = (cmdMatch[2] || "").trim();
  const senderName =
    [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") ||
    msg.from?.username ||
    "부모님";

  if (cmd === "help") {
    const helpText = [
      `🛡️ <b>[YTGuard 텔레그램 명령어 안내]</b>`,
      ``,
      `• <code>/ban 단어1, 단어2</code> — 금지어 추가 (Notion 자동 저장)`,
      `• <code>/unban 단어</code> — 금지어 삭제 (묶음 행에서도 해당 단어만 제거)`,
      `• <code>/banlist</code> — 현재 금지어 목록 확인 및 버튼 삭제`,
      `• <code>/help</code> — 이 도움말 다시 보기`,
      ``,
      `💡 Notion <b>유튜브 시청 관리</b> 표에서도 <code>허용범위: 금지어</code> 행을 직접 수정·삭제할 수 있습니다.`
    ].join("\n");

    await telegramFetch("sendMessage", {
      chat_id: CONFIG.TELEGRAM_CHAT_ID,
      text: helpText,
      parse_mode: "HTML"
    });
    return;
  }

  if (cmd === "banlist") {
    const rows = await seedDefaultKeywordsToNotionIfNeeded();
    const payload = buildBanListPayload(rows);
    await telegramFetch("sendMessage", {
      chat_id: CONFIG.TELEGRAM_CHAT_ID,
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
      await telegramFetch("sendMessage", {
        chat_id: CONFIG.TELEGRAM_CHAT_ID,
        text: "⚠️ 추가할 금지어를 함께 입력해 주세요.\n예: <code>/ban 피어싱, 공포, horror</code>",
        parse_mode: "HTML"
      });
      return;
    }

    // 기존 목록 확보 (최초 시드 포함)
    await seedDefaultKeywordsToNotionIfNeeded();
    const currentKeywords = await getEffectiveBlockedKeywords(true);
    const existingLower = new Set(currentKeywords.map((k) => k.toLowerCase()));
    const toAdd = newWords.filter((w) => !existingLower.has(w.toLowerCase()));

    if (toAdd.length === 0) {
      await telegramFetch("sendMessage", {
        chat_id: CONFIG.TELEGRAM_CHAT_ID,
        text: `ℹ️ 이미 등록되어 있는 금지어입니다: <b>${escapeHtml(newWords.join(", "))}</b>`,
        parse_mode: "HTML"
      });
      return;
    }

    const dbId = stripHyphens(CONFIG.NOTION_DATABASE_ID);
    await notionFetch("/pages", {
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

    const updatedKeywords = await getEffectiveBlockedKeywords(true);
    await broadcastKeywordsUpdated(updatedKeywords);

    await telegramFetch("sendMessage", {
      chat_id: CONFIG.TELEGRAM_CHAT_ID,
      text: `✅ <b>금지어 추가 완료!</b> (Notion 저장됨)\n\n• 추가된 단어: <b>${escapeHtml(toAdd.join(", "))}</b>\n• 등록자: ${escapeHtml(senderName)}\n• 전체 금지어 수: ${updatedKeywords.length}개`,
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
      await telegramFetch("sendMessage", {
        chat_id: CONFIG.TELEGRAM_CHAT_ID,
        text: "⚠️ 삭제할 금지어를 함께 입력해 주세요.\n예: <code>/unban 피어싱</code>\n또는 <code>/banlist</code>로 목록에서 버튼 삭제할 수 있습니다.",
        parse_mode: "HTML"
      });
      return;
    }

    const targetSet = new Set(targets);
    const rows = await seedDefaultKeywordsToNotionIfNeeded();
    const removedWords = [];

    for (const row of rows) {
      const raw = getTitleValue(row.properties?.["제목"]);
      const words = raw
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
        await notionFetch(`/pages/${row.id}`, {
          method: "PATCH",
          body: { archived: true }
        });
      } else {
        await updateNotionPage(row.id, {
          제목: { title: [{ text: { content: remaining.join(", ").slice(0, 180) } }] }
        });
      }
      await new Promise((r) => setTimeout(r, 350));
    }

    if (removedWords.length === 0) {
      await telegramFetch("sendMessage", {
        chat_id: CONFIG.TELEGRAM_CHAT_ID,
        text: `ℹ️ 목록에서 일치하는 금지어를 찾지 못했습니다: <b>${escapeHtml(arg)}</b>\n<code>/banlist</code>로 정확한 단어를 확인해 보세요.`,
        parse_mode: "HTML"
      });
      return;
    }

    const updatedKeywords = await getEffectiveBlockedKeywords(true);
    await broadcastKeywordsUpdated(updatedKeywords);

    await telegramFetch("sendMessage", {
      chat_id: CONFIG.TELEGRAM_CHAT_ID,
      text: `🗑️ <b>금지어 삭제 완료!</b> (Notion 반영됨)\n\n• 삭제된 단어: <b>${escapeHtml(removedWords.join(", "))}</b>\n• 처리자: ${escapeHtml(senderName)}\n• 남은 금지어 수: ${updatedKeywords.length}개`,
      parse_mode: "HTML"
    });
  }
}

async function checkWebsiteAccess(hostname, forceRefresh = false) {
  const host = String(hostname || "").toLowerCase().replace(/^www\./, "");
  if (!host || !isConfigReady()) {
    return { status: "BLOCKED" };
  }

  if (!forceRefresh) {
    const cached = await readWebAccessCache(host);
    if (cached && cached.status === "ALLOWED") {
      return cached;
    }
  }

  if (isWorkerMode()) {
    try {
      const decision = await workerFetch("/api/web/check", { hostname: host });
      if (decision?.status === "ALLOWED") {
        await writeWebAccessCache(host, decision);
      } else {
        await clearWebAccessCache(host);
      }
      return decision || { status: "BLOCKED" };
    } catch (err) {
      console.warn("[YTGuard] Worker 웹사이트 조회 실패:", err.message);
      return { status: "BLOCKED" };
    }
  }

  try {
    const dbId = stripHyphens(CONFIG.NOTION_DATABASE_ID);
    const res = await notionFetch(`/databases/${dbId}/query`, {
      method: "POST",
      body: {
        filter: {
          property: "채널ID",
          rich_text: { equals: host }
        },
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
      const decision = {
        status: "ALLOWED",
        scope: "website",
        permanent: true,
        expiresAt: null,
        approvedBy: getRichTextValue(permRow.properties["승인자"]) || "부모님"
      };
      await writeWebAccessCache(host, decision);
      return decision;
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
          const decision = {
            status: "ALLOWED",
            scope: "website",
            permanent: false,
            expiresAt: expiryMs,
            approvedBy
          };
          await writeWebAccessCache(host, decision);
          return decision;
        }
        return { status: "EXPIRED", expiredAt: expiryMs, approvedBy };
      }
      if (state === "대기") {
        await ensurePollingAlarm();
        return { status: "PENDING", pageId: latest.id };
      }
      if (state === "거절") {
        return { status: "REJECTED", approvedBy };
      }
    }

    return { status: "BLOCKED" };
  } catch (err) {
    console.warn("[YTGuard] 웹사이트 승인 조회 실패:", err.message);
    return { status: "BLOCKED" };
  }
}

async function requestWebsiteApproval(
  hostname,
  url,
  title,
  matchedKeywords = [],
  reason = ""
) {
  if (!isConfigReady()) {
    return {
      ok: false,
      error: "config.js setup is incomplete."
    };
  }

  const host = String(hostname || "").toLowerCase().replace(/^www\./, "");

  if (isWorkerMode()) {
    try {
      return await workerFetch("/api/web/request", {
        hostname: host,
        url,
        title,
        matchedKeywords,
        reason,
        deviceName: CONFIG.DEVICE_NAME || "자녀 노트북"
      });
    } catch (err) {
      console.error("[YTGuard] Worker 웹사이트 승인 요청 오류:", err);
      return { ok: false, error: `Request failed. (${err.message})` };
    }
  }

  const pendingKey = `web:${host}`;
  const pending = await getStorage(STORAGE_KEYS.PENDING_REQUESTS, {});
  const existing = pending[pendingKey];
  const cooldownMs = (CONFIG.REQUEST_COOLDOWN_SECONDS || 60) * 1000;

  if (existing && Date.now() - existing.requestedAt < cooldownMs) {
    await ensurePollingAlarm();
    startPollingLoopIfNeeded();
    return { ok: true, alreadyPending: true, status: "PENDING", pageId: existing.pageId };
  }

  const latest = await checkWebsiteAccess(host, true);
  if (latest.status === "ALLOWED") {
    return { ok: true, alreadyAllowed: true, decision: latest };
  }

  try {
    const dbId = stripHyphens(CONFIG.NOTION_DATABASE_ID);
    const nowIso = new Date().toISOString();
    const kwSummary = matchedKeywords.slice(0, 5).join(", ");
    const fullReason = kwSummary
      ? `${reason || "사유 미입력"} (감지: ${kwSummary})`
      : reason || "사유 미입력";

    const page = await notionFetch("/pages", {
      method: "POST",
      body: {
        parent: { database_id: dbId },
        properties: {
          제목: {
            title: [{ text: { content: `[웹] ${title || host}`.slice(0, 180) } }]
          },
          허용범위: { select: { name: "웹사이트" } },
          "Video ID": { rich_text: [] },
          채널ID: { rich_text: [{ text: { content: host } }] },
          채널명: { rich_text: [{ text: { content: host } }] },
          URL: { url: url || `https://${host}` },
          상태: { select: { name: "대기" } },
          요청사유: { rich_text: [{ text: { content: fullReason.slice(0, 200) } }] },
          요청일시: { date: { start: nowIso } }
        }
      }
    });

    const caption = [
      `🌐 <b>[웹사이트 접속 승인 요청]</b>`,
      ``,
      `💻 <b>기기:</b> ${escapeHtml(CONFIG.DEVICE_NAME)}`,
      `📄 <b>제목:</b> ${escapeHtml(title || host)}`,
      `🌍 <b>도메인:</b> ${escapeHtml(host)}`,
      kwSummary ? `⚠️ <b>감지 키워드:</b> ${escapeHtml(kwSummary)}` : null,
      `📝 <b>사유:</b> ${escapeHtml(reason || "사유 미입력")}`,
      `🔗 <a href="${escapeHtml(url)}">페이지 링크 열기</a>`,
      ``,
      `아래 버튼으로 승인 또는 거절해 주세요.`
    ]
      .filter((line) => line !== null)
      .join("\n");

    const tgMsg = await telegramFetch("sendMessage", {
      chat_id: CONFIG.TELEGRAM_CHAT_ID,
      text: caption,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: buildWebInlineKeyboard(page.id)
    });

    pending[pendingKey] = {
      pageId: toHyphenatedUuid(page.id),
      hostname: host,
      requestedAt: Date.now(),
      messageId: tgMsg.message_id
    };
    await setStorage(STORAGE_KEYS.PENDING_REQUESTS, pending);

    await ensurePollingAlarm();
    startPollingLoopIfNeeded();

    return { ok: true, status: "PENDING", pageId: page.id };
  } catch (err) {
    console.error("[YTGuard] 웹사이트 승인 요청 오류:", err);
    return { ok: false, error: `Request failed. (${err.message})` };
  }
}

async function broadcastWebAccessUpdate(payload) {
  const message = { type: "WEB_ACCESS_UPDATED", ...payload };

  for (const port of activeWaitPorts) {
    try {
      port.postMessage(message);
    } catch {
      activeWaitPorts.delete(port);
    }
  }

  try {
    const tabs = await chrome.tabs.query({ url: ["https://*/*", "http://*/*"] });
    const targetHost = String(payload.hostname || "").toLowerCase().replace(/^www\./, "");
    for (const tab of tabs) {
      if (!tab.id || !tab.url) continue;
      try {
        const tabHost = new URL(tab.url).hostname.toLowerCase().replace(/^www\./, "");
        if (tabHost === targetHost || tabHost.endsWith(`.${targetHost}`)) {
          chrome.tabs.sendMessage(tab.id, message).catch(() => {});
        }
      } catch {
        // ignore invalid tab URL
      }
    }
  } catch (err) {
    console.warn("[YTGuard] 웹 탭 브로드캐스트 실패:", err);
  }
}

// ============================================================================
// 이벤트 리스너 등록 (메시지 / 포트 / 알람 / 시작)
// ============================================================================

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "ytguard-wait") return;

  activeWaitPorts.add(port);
  startPollingLoopIfNeeded();

  port.onMessage.addListener((msg) => {
    if (msg?.type === "PING") {
      startPollingLoopIfNeeded();
    }
  });

  port.onDisconnect.addListener(() => {
    activeWaitPorts.delete(port);
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === "OPEN_OPTIONS") {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "CHECK_ACCESS") {
    syncRuntimeConfig()
      .then(() =>
        checkVideoAccess(
          message.videoId,
          message.clientMeta || {},
          Boolean(message.forceRefresh)
        )
      )
      .then((decision) => sendResponse(decision))
      .catch((err) =>
        sendResponse({ status: "ERROR", error: err.message })
      );
    return true;
  }

  if (message.type === "REQUEST_APPROVAL") {
    syncRuntimeConfig()
      .then(() =>
        requestVideoApproval(
          message.videoId,
          message.clientMeta || {},
          message.reason || ""
        )
      )
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === "MANUAL_POLL") {
    syncRuntimeConfig()
      .then(() => pollTelegramOnce(0))
      .then(() =>
        checkVideoAccess(message.videoId, message.clientMeta || {}, true)
      )
      .then((decision) => sendResponse(decision))
      .catch((err) => sendResponse({ status: "ERROR", error: err.message }));
    return true;
  }

  if (message.type === "GET_BLOCKED_KEYWORDS") {
    syncRuntimeConfig()
      .then(() => getEffectiveBlockedKeywords(Boolean(message.forceRefresh)))
      .then((keywords) => sendResponse({ ok: true, keywords }))
      .catch((err) => sendResponse({ ok: false, keywords: [], error: err.message }));
    return true;
  }

  if (message.type === "CHECK_WEB_ACCESS") {
    syncRuntimeConfig()
      .then(() =>
        checkWebsiteAccess(message.hostname, Boolean(message.forceRefresh))
      )
      .then((decision) => sendResponse(decision))
      .catch((err) => sendResponse({ status: "BLOCKED", error: err.message }));
    return true;
  }

  if (message.type === "REQUEST_WEB_APPROVAL") {
    syncRuntimeConfig()
      .then(() =>
        requestWebsiteApproval(
          message.hostname,
          message.url,
          message.title,
          message.matchedKeywords || [],
          message.reason || ""
        )
      )
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === "MANUAL_WEB_POLL") {
    syncRuntimeConfig()
      .then(() => pollTelegramOnce(0))
      .then(() => checkWebsiteAccess(message.hostname, true))
      .then((decision) => sendResponse(decision))
      .catch((err) => sendResponse({ status: "BLOCKED", error: err.message }));
    return true;
  }

  return false;
});

// ============================================================================
// 오래된 Notion 기록 자동 정리 (하루 1회, 영구허용 행 절대 보호)
// ============================================================================

async function runAutoCleanupIfNeeded() {
  if (isCleanupRunning || !isConfigReady() || isWorkerMode()) return;

  const days = Number(CONFIG.AUTO_CLEANUP_DAYS || 0);
  if (!Number.isFinite(days) || days <= 0) return;

  const lastCleanupAt = await getStorage(STORAGE_KEYS.LAST_CLEANUP_AT, 0);
  const oneDayMs = 24 * 60 * 60 * 1000;
  if (Date.now() - lastCleanupAt < oneDayMs) return;

  isCleanupRunning = true;
  try {
    const dbId = stripHyphens(CONFIG.NOTION_DATABASE_ID);
    const now = Date.now();
    const cutoffIso = new Date(now - days * oneDayMs).toISOString();

    let startCursor = undefined;
    let archivedCount = 0;
    let pagesScanned = 0;
    const MAX_ARCHIVE_PER_RUN = 20;
    const MAX_PAGES_TO_SCAN = 5;

    while (archivedCount < MAX_ARCHIVE_PER_RUN && pagesScanned < MAX_PAGES_TO_SCAN) {
      const body = {
        filter: {
          property: "요청일시",
          date: { before: cutoffIso }
        },
        sorts: [{ property: "요청일시", direction: "ascending" }],
        page_size: 25
      };
      if (startCursor) body.start_cursor = startCursor;

      const res = await notionFetch(`/databases/${dbId}/query`, {
        method: "POST",
        body
      });
      pagesScanned++;

      const rows = res.results || [];
      for (const row of rows) {
        if (archivedCount >= MAX_ARCHIVE_PER_RUN) break;

        const props = row.properties || {};
        const state = getSelectValue(props["상태"]);
        const expiryIso = getDateStart(props["만료시각"]);
        const expiryMs = expiryIso ? Date.parse(expiryIso) : null;

        // 영구허용(교육 채널·상시 허용 영상·금지어) 및 아직 만료 전인 승인 항목은 절대 보호
        if (state === "영구허용") continue;
        if (getSelectValue(props["허용범위"]) === "금지어") continue;
        if (state === "승인" && expiryMs && expiryMs > now) continue;

        try {
          await notionFetch(`/pages/${row.id}`, {
            method: "PATCH",
            body: { archived: true }
          });
          archivedCount++;
          // Notion API 호출 제한(초당 3회) 준수
          await new Promise((r) => setTimeout(r, 400));
        } catch (err) {
          console.warn("[YTGuard] 오래된 기록 정리 실패:", err.message);
        }
      }

      if (!res.has_more || !res.next_cursor) break;
      startCursor = res.next_cursor;
    }

    await setStorage(STORAGE_KEYS.LAST_CLEANUP_AT, Date.now());
    if (archivedCount > 0) {
      console.log(`[YTGuard] ${days}일 지난 오래된 기록 ${archivedCount}건 자동 정리 완료`);
    }
  } catch (err) {
    console.warn("[YTGuard] 자동 정리 조회 오류:", err.message);
  } finally {
    isCleanupRunning = false;
  }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== POLL_ALARM_NAME) return;
  if (!isConfigReady() || isWorkerMode()) return;

  // 이미 Long Polling 루프가 돌고 있으면 중복 호출 방지
  if (!isPollingLoopRunning) {
    try {
      await pollTelegramOnce(0);
    } catch (err) {
      console.warn("[YTGuard] 백업 알람 폴링 오류:", err.message);
    }
  }

  // 하루 1회 오래된 기록 자동 정리
  runAutoCleanupIfNeeded().catch(() => {});
});

// 설치/시작 시 설정 동기화 및 백업 폴링 알람 관리
chrome.runtime.onInstalled.addListener(async () => {
  await syncRuntimeConfig();
  if (!isConfigReady()) return;
  await setStorage(STORAGE_KEYS.WEB_KEYWORDS_CACHE, null);
  if (isWorkerMode()) {
    await chrome.alarms.clear(POLL_ALARM_NAME);
    return;
  }
  await ensurePollingAlarm();
  registerTelegramBotCommands().catch(() => {});
  getEffectiveBlockedKeywords(true).catch(() => {});
});

chrome.runtime.onStartup.addListener(async () => {
  await syncRuntimeConfig();
  if (!isConfigReady() || isWorkerMode()) return;
  await ensurePollingAlarm();
  registerTelegramBotCommands().catch(() => {});
  pollTelegramOnce(0).catch(() => {});
  runAutoCleanupIfNeeded().catch(() => {});
});
