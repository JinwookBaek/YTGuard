(() => {
  "use strict";

  const BASE_CONFIG = globalThis.YTGUARD_CONFIG || {
    ALLOW_SEARCH: true,
    QUICK_REASONS: ["Homework", "Class Video", "Science / Math", "Music / Art"],
    TEACHER_NOTICE: {
      ENABLED: true,
      TITLE: "For Teachers",
      MESSAGE:
        "This laptop uses YTGuard, a parent-managed YouTube filter. Educational channels and class videos can be approved instantly by parents.",
      CONTACT: ""
    }
  };

  let CONFIG = {
    ...BASE_CONFIG,
    TEACHER_NOTICE: { ...(BASE_CONFIG.TEACHER_NOTICE || {}) }
  };

  const IS_IFRAME = window.top !== window.self;
  const ROOT = document.documentElement;

  function isWorkerModeActive() {
    const url = String(CONFIG.WORKER_URL || "").trim();
    const key = String(CONFIG.DEVICE_API_KEY || "").trim();
    return (
      /^https?:\/\//i.test(url) &&
      !url.includes("YOUR_") &&
      key !== "" &&
      !key.includes("YOUR_")
    );
  }

  async function loadUserSettings() {
    try {
      const data = await chrome.storage.local.get("ytguard_user_settings");
      const saved = data.ytguard_user_settings;
      if (!saved) return;
      CONFIG = {
        ...BASE_CONFIG,
        WORKER_URL: saved.workerUrl || BASE_CONFIG.WORKER_URL,
        DEVICE_API_KEY: saved.deviceApiKey || BASE_CONFIG.DEVICE_API_KEY,
        ALLOW_SEARCH:
          saved.allowSearch !== undefined
            ? Boolean(saved.allowSearch)
            : BASE_CONFIG.ALLOW_SEARCH,
        TEACHER_NOTICE: {
          ...(BASE_CONFIG.TEACHER_NOTICE || {}),
          ENABLED:
            saved.teacherNoticeEnabled !== undefined
              ? Boolean(saved.teacherNoticeEnabled)
              : Boolean(BASE_CONFIG.TEACHER_NOTICE?.ENABLED !== false),
          CONTACT:
            saved.teacherContact !== undefined
              ? saved.teacherContact
              : BASE_CONFIG.TEACHER_NOTICE?.CONTACT || ""
        }
      };
      setHtmlPageClasses(STATE.pageType);
    } catch {
      // ignore
    }
  }

  const STATE = {
    currentUrl: "",
    pageType: "unknown", // home | search | channel | watch | shorts | other
    videoId: null,
    isLocked: true,
    decision: null,
    meta: null,
    checkSeq: 0,
    waitPort: null,
    waitPingTimer: null,
    waitReconnectTimer: null,
    workerPollTimer: null,
    expiryTimer: null,
    badgeHideTimer: null,
    videoGuardTimer: null,
    mutedByGuard: new WeakSet(),
    hookedVideos: new WeakSet()
  };

  // ============================================================================
  // URL 파싱 및 페이지 분류
  // ============================================================================

  function parsePageContext(href) {
    let url;
    try {
      url = new URL(href);
    } catch {
      return { pageType: "other", videoId: null };
    }

    const host = url.hostname.toLowerCase();
    const path = url.pathname;

    // youtu.be/<videoId>
    if (host === "youtu.be") {
      const vid = path.replace(/^\/+/, "").split("/")[0];
      if (vid && /^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        return { pageType: "watch", videoId: vid };
      }
      return { pageType: "home", videoId: null };
    }

    // Shorts 차단
    if (path.startsWith("/shorts")) {
      return { pageType: "shorts", videoId: null };
    }

    // Embed 영상 (/embed/<videoId>)
    const embedMatch = path.match(/^\/embed\/([a-zA-Z0-9_-]{11})/);
    if (embedMatch) {
      return { pageType: "watch", videoId: embedMatch[1] };
    }

    // Live 영상 (/live/<videoId>)
    const liveMatch = path.match(/^\/live\/([a-zA-Z0-9_-]{11})/);
    if (liveMatch) {
      return { pageType: "watch", videoId: liveMatch[1] };
    }

    // 일반 시청 (/watch?v=<videoId>)
    if (path === "/watch") {
      const vid = url.searchParams.get("v");
      if (vid && /^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        return { pageType: "watch", videoId: vid };
      }
    }

    // 검색 결과 (/results)
    if (path === "/results") {
      return { pageType: "search", videoId: null };
    }

    // 홈 (/)
    if (path === "/" || path === "") {
      return { pageType: "home", videoId: null };
    }

    // 채널 페이지 (/@handle, /channel/UC..., /c/..., /user/...)
    if (
      path.startsWith("/@") ||
      path.startsWith("/channel/") ||
      path.startsWith("/c/") ||
      path.startsWith("/user/")
    ) {
      return { pageType: "channel", videoId: null };
    }

    return { pageType: "other", videoId: null };
  }

  function extractClientMetadata() {
    const meta = {
      title: "",
      channelName: "",
      channelUrl: "",
      channelIdUC: ""
    };

    try {
      const titleEl =
        document.querySelector("ytd-watch-metadata h1 yt-formatted-string") ||
        document.querySelector("h1.ytd-video-primary-info-renderer") ||
        document.querySelector("meta[name='title']");
      if (titleEl) {
        meta.title = (titleEl.textContent || titleEl.getAttribute("content") || "").trim();
      }
      if (!meta.title && document.title) {
        meta.title = document.title.replace(/\s*-\s*YouTube\s*$/i, "").trim();
      }

      const channelLink =
        document.querySelector("ytd-video-owner-renderer ytd-channel-name a") ||
        document.querySelector("#owner #channel-name a") ||
        document.querySelector("a.yt-simple-endpoint[href^='/@']");
      if (channelLink) {
        meta.channelName = (channelLink.textContent || "").trim();
        const rawHref = channelLink.getAttribute("href") || "";
        if (rawHref) {
          meta.channelUrl = rawHref.startsWith("http")
            ? rawHref
            : `https://www.youtube.com${rawHref}`;
        }
      }

      const channelIdMeta = document.querySelector("meta[itemprop='channelId']");
      if (channelIdMeta) {
        meta.channelIdUC = (channelIdMeta.getAttribute("content") || "").trim();
      }
    } catch {
      // DOM 준비 전 호출될 수 있으므로 무시 (background의 oEmbed가 보완함)
    }

    return meta;
  }

  // ============================================================================
  // 재생 잠금 / 해제 (Fail-Closed)
  // ============================================================================

  function setHtmlPageClasses(pageType) {
    ROOT.classList.remove(
      "ytguard-home",
      "ytguard-search",
      "ytguard-channel",
      "ytguard-watch",
      "ytguard-shorts"
    );

    if (IS_IFRAME) {
      ROOT.classList.add("ytguard-embed");
    }
    if (!CONFIG.ALLOW_SEARCH) {
      ROOT.classList.add("ytguard-search-blocked");
    } else {
      ROOT.classList.remove("ytguard-search-blocked");
    }

    if (pageType === "home") ROOT.classList.add("ytguard-home");
    if (pageType === "search") ROOT.classList.add("ytguard-search");
    if (pageType === "channel") ROOT.classList.add("ytguard-channel");
    if (pageType === "watch") ROOT.classList.add("ytguard-watch");
    if (pageType === "shorts") ROOT.classList.add("ytguard-shorts");
  }

  function hookVideoElement(video) {
    if (!video || STATE.hookedVideos.has(video)) return;
    STATE.hookedVideos.add(video);

    const stopIfLocked = () => {
      if (!STATE.isLocked) return;
      if (!video.paused) {
        video.pause();
      }
      if (!video.muted) {
        STATE.mutedByGuard.add(video);
        video.muted = true;
      }
    };

    video.addEventListener("play", stopIfLocked, true);
    video.addEventListener("playing", stopIfLocked, true);
    video.addEventListener("timeupdate", stopIfLocked, true);
    stopIfLocked();
  }

  function enforceLockOnAllVideos() {
    if (!STATE.isLocked) return;
    const videos = document.querySelectorAll("video");
    for (const v of videos) {
      hookVideoElement(v);
      if (!v.paused) v.pause();
      if (!v.muted) {
        STATE.mutedByGuard.add(v);
        v.muted = true;
      }
    }
  }

  function lockPlayback() {
    STATE.isLocked = true;
    ROOT.classList.add("ytguard-locked");
    ROOT.classList.remove("ytguard-unlocked");
    clearExpiryTimer();
    removeTimerBadge();
    enforceLockOnAllVideos();

    if (!STATE.videoGuardTimer) {
      STATE.videoGuardTimer = setInterval(enforceLockOnAllVideos, 300);
    }
  }

  function unlockPlayback(decision) {
    STATE.isLocked = false;
    STATE.decision = decision;
    ROOT.classList.remove("ytguard-locked");
    ROOT.classList.add("ytguard-unlocked");

    if (STATE.videoGuardTimer) {
      clearInterval(STATE.videoGuardTimer);
      STATE.videoGuardTimer = null;
    }

    // 시청 중에도 부모님의 텔레그램 '시청권한 회수 / 채널 허용 취소'를 즉시 수신
    if (isWorkerModeActive()) {
      startWorkerStatusPolling(12000);
    } else {
      connectWaitPort();
    }
    removeOverlay();

    // 가드가 음소거했던 영상 원복
    const videos = document.querySelectorAll("video");
    for (const v of videos) {
      if (STATE.mutedByGuard.has(v)) {
        v.muted = false;
        STATE.mutedByGuard.delete(v);
      }
    }

    if (decision && !decision.permanent && decision.expiresAt) {
      startExpiryTimer(decision.expiresAt);
    } else if (decision && decision.permanent) {
      showPermanentBadge(decision.scope);
    }
  }

  // 잠금 상태에서 키보드 재생 단축키(Space, K) 차단 (입력창은 정상 동작)
  window.addEventListener(
    "keydown",
    (e) => {
      if (!STATE.isLocked) return;
      const tag = (e.target && e.target.tagName) || "";
      const isEditable =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        (e.target && e.target.isContentEditable);
      if (isEditable) return;

      if (
        e.code === "Space" ||
        e.key === "k" ||
        e.key === "K" ||
        e.key === "f" ||
        e.key === "F" ||
        e.key === "MediaPlayPause"
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );

  // ============================================================================
  // 만료 타이머 및 상태 배지
  // ============================================================================

  function clearExpiryTimer() {
    if (STATE.expiryTimer) {
      clearInterval(STATE.expiryTimer);
      STATE.expiryTimer = null;
    }
    if (STATE.badgeHideTimer) {
      clearTimeout(STATE.badgeHideTimer);
      STATE.badgeHideTimer = null;
    }
  }

  function removeTimerBadge() {
    const existing = document.getElementById("ytguard-timer-badge");
    if (existing) existing.remove();
  }

  function formatRemaining(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    }
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  function showPermanentBadge(scope) {
    removeTimerBadge();
    if (!document.body) return;

    const badge = document.createElement("div");
    badge.id = "ytguard-timer-badge";
    badge.className = "ytg-timer-permanent";
    badge.textContent =
      scope === "channel" ? "📺 Approved Educational Channel" : "⭐ Approved Video";
    document.body.appendChild(badge);

    STATE.badgeHideTimer = setTimeout(() => {
      badge.classList.add("ytg-fade-out");
      setTimeout(() => badge.remove(), 450);
    }, 4000);
  }

  function startExpiryTimer(expiresAtMs) {
    clearExpiryTimer();
    removeTimerBadge();
    if (!document.body) return;

    const badge = document.createElement("div");
    badge.id = "ytguard-timer-badge";
    document.body.appendChild(badge);

    const tick = () => {
      const remaining = expiresAtMs - Date.now();
      if (remaining <= 0) {
        clearExpiryTimer();
        lockPlayback();
        renderWatchOverlay({
          status: "EXPIRED",
          meta: STATE.meta || extractClientMetadata()
        });
        return;
      }

      badge.textContent = `⏱ Time left ${formatRemaining(remaining)}`;
      if (remaining <= 2 * 60 * 1000) {
        badge.classList.add("ytg-timer-warning");
      } else {
        badge.classList.remove("ytg-timer-warning");
      }
    };

    tick();
    STATE.expiryTimer = setInterval(tick, 1000);
  }

  // ============================================================================
  // MV3 Service Worker 대기 포트 관리 (승인 대기 중 실시간 Telegram 폴링 유지)
  // ============================================================================

  function connectWaitPort() {
    if (STATE.waitPort) return;
    if (!chrome?.runtime?.connect) return;

    try {
      const port = chrome.runtime.connect({ name: "ytguard-wait" });
      STATE.waitPort = port;

      port.onMessage.addListener((msg) => {
        if (msg?.type === "ACCESS_UPDATED") {
          handleAccessUpdatedBroadcast(msg);
        }
      });

      port.onDisconnect.addListener(() => {
        STATE.waitPort = null;
        if (STATE.waitPingTimer) {
          clearInterval(STATE.waitPingTimer);
          STATE.waitPingTimer = null;
        }
        // 시청 또는 대기 중이면 1초 뒤 자동 재연결 (실시간 승인/권한 회수 수신)
        if (
          STATE.pageType === "watch" &&
          (STATE.decision?.status === "PENDING" ||
            STATE.decision?.status === "ALLOWED")
        ) {
          STATE.waitReconnectTimer = setTimeout(connectWaitPort, 1000);
        }
      });

      STATE.waitPingTimer = setInterval(() => {
        try {
          port.postMessage({ type: "PING" });
        } catch {
          disconnectWaitPort();
        }
      }, 18000);
    } catch (err) {
      console.warn("[YTGuard] 대기 포트 연결 실패:", err);
    }
  }

  function stopWorkerStatusPolling() {
    if (STATE.workerPollTimer) {
      clearInterval(STATE.workerPollTimer);
      STATE.workerPollTimer = null;
    }
  }

  function startWorkerStatusPolling(intervalMs) {
    stopWorkerStatusPolling();
    if (!isWorkerModeActive() || STATE.pageType !== "watch" || !STATE.videoId) return;

    const targetVideoId = STATE.videoId;
    STATE.workerPollTimer = setInterval(async () => {
      if (STATE.pageType !== "watch" || STATE.videoId !== targetVideoId) {
        stopWorkerStatusPolling();
        return;
      }
      const res = await sendBgMessage({
        type: "CHECK_ACCESS",
        videoId: targetVideoId,
        clientMeta: extractClientMetadata(),
        forceRefresh: true
      });
      if (!res || STATE.videoId !== targetVideoId) return;

      const prev = STATE.decision?.status;
      if (res.status === "ALLOWED" && prev !== "ALLOWED") {
        applyWatchDecision(res);
      } else if (
        prev === "ALLOWED" &&
        res.status !== "ALLOWED" &&
        res.status !== "ERROR"
      ) {
        applyWatchDecision(res);
      } else if (
        prev === "PENDING" &&
        res.status !== "PENDING" &&
        res.status !== "ERROR"
      ) {
        applyWatchDecision(res);
      }
    }, intervalMs);
  }

  function disconnectWaitPort() {
    stopWorkerStatusPolling();
    if (STATE.waitReconnectTimer) {
      clearTimeout(STATE.waitReconnectTimer);
      STATE.waitReconnectTimer = null;
    }
    if (STATE.waitPingTimer) {
      clearInterval(STATE.waitPingTimer);
      STATE.waitPingTimer = null;
    }
    if (STATE.waitPort) {
      try {
        STATE.waitPort.disconnect();
      } catch {
        // ignore
      }
      STATE.waitPort = null;
    }
  }

  // ============================================================================
  // UI 렌더링 (홈 배너, 쇼츠 차단, 시청 승인 오버레이)
  // ============================================================================

  function removeHomeBanner() {
    const el = document.getElementById("ytguard-home-banner");
    if (el) el.remove();
  }

  function buildTeacherNoticeElement() {
    const notice = CONFIG.TEACHER_NOTICE;
    if (!notice || !notice.ENABLED || IS_IFRAME) return null;

    const box = document.createElement("div");
    box.className = "ytg-teacher-notice";

    const title = document.createElement("div");
    title.className = "ytg-teacher-title";
    title.textContent = `👩‍🏫 ${notice.TITLE || "For Teachers"}`;
    box.appendChild(title);

    if (notice.MESSAGE) {
      const msg = document.createElement("p");
      msg.className = "ytg-teacher-msg";
      msg.textContent = notice.MESSAGE;
      box.appendChild(msg);
    }

    if (notice.CONTACT) {
      const contact = document.createElement("p");
      contact.className = "ytg-teacher-contact";
      contact.textContent = `✉️ ${notice.CONTACT}`;
      box.appendChild(contact);
    }

    return box;
  }

  function renderHomeBanner() {
    if (IS_IFRAME || !document.body) return;
    if (document.getElementById("ytguard-home-banner")) return;

    const banner = document.createElement("div");
    banner.id = "ytguard-home-banner";

    const icon = document.createElement("div");
    icon.className = "ytg-home-icon";
    icon.textContent = CONFIG.ALLOW_SEARCH ? "🔍" : "🛡️";

    const h1 = document.createElement("h1");
    h1.textContent = CONFIG.ALLOW_SEARCH
      ? "Search for a video to watch!"
      : "YTGuard Protection Active";

    const p = document.createElement("p");
    p.textContent = CONFIG.ALLOW_SEARCH
      ? "Recommended feeds are hidden. Use the search bar above to find videos for homework or learning."
      : "Please open a video link shared by your teacher or parent to request approval.";

    const tip = document.createElement("div");
    tip.className = "ytg-home-tip";
    tip.textContent =
      "💡 Approved educational channels play automatically. For other videos, click [Request Parent Approval].";

    banner.append(icon, h1, p, tip);

    const teacherBox = buildTeacherNoticeElement();
    if (teacherBox) banner.appendChild(teacherBox);

    document.body.appendChild(banner);
  }

  function removeOverlay() {
    const existing = document.getElementById("ytguard-overlay");
    if (existing) existing.remove();
  }

  function createOverlayRoot(keepHeaderVisible = false) {
    removeOverlay();
    if (!document.body) return null;

    const overlay = document.createElement("div");
    overlay.id = "ytguard-overlay";
    if (keepHeaderVisible && !IS_IFRAME && CONFIG.ALLOW_SEARCH) {
      overlay.classList.add("ytg-with-header");
    }
    const card = document.createElement("div");
    card.className = "ytg-card";
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    return card;
  }

  function renderShortsBlockedOverlay() {
    const card = createOverlayRoot(true);
    if (!card) return;

    const badge = document.createElement("div");
    badge.className = "ytg-badge ytg-badge-danger";
    badge.textContent = "🚫 Shorts Blocked";

    const title = document.createElement("h2");
    title.className = "ytg-title";
    title.textContent = "YouTube Shorts are not available";

    const desc = document.createElement("p");
    desc.className = "ytg-desc";
    desc.textContent =
      "Short-form videos are blocked to help stay focused. Please search for regular learning videos instead.";

    const actions = document.createElement("div");
    actions.className = "ytg-actions";

    const homeBtn = document.createElement("button");
    homeBtn.className = "ytg-btn ytg-btn-primary";
    homeBtn.type = "button";
    homeBtn.textContent = "🔍 Back to YouTube Search";
    homeBtn.addEventListener("click", () => {
      window.location.href = "https://www.youtube.com/";
    });

    actions.appendChild(homeBtn);
    card.append(badge, title, desc, actions);

    const teacherBox = buildTeacherNoticeElement();
    if (teacherBox) card.appendChild(teacherBox);
  }

  function renderSearchBlockedOverlay() {
    const card = createOverlayRoot(false);
    if (!card) return;

    const badge = document.createElement("div");
    badge.className = "ytg-badge ytg-badge-danger";
    badge.textContent = "🛡️ Search Restricted";

    const title = document.createElement("h2");
    title.className = "ytg-title";
    title.textContent = "YouTube Search is disabled";

    const desc = document.createElement("p");
    desc.className = "ytg-desc";
    desc.textContent =
      "Please open a direct video link shared by your teacher or parent.";

    card.append(badge, title, desc);

    const teacherBox = buildTeacherNoticeElement();
    if (teacherBox) card.appendChild(teacherBox);
  }

  function renderCheckingOverlay() {
    const card = createOverlayRoot(true);
    if (!card) return;

    const spinner = document.createElement("div");
    spinner.className = "ytg-spinner";

    const title = document.createElement("h2");
    title.className = "ytg-title";
    title.textContent = "Checking video approval...";

    const desc = document.createElement("p");
    desc.className = "ytg-desc";
    desc.textContent = "Verifying whether this channel or video is approved.";

    card.append(spinner, title, desc);
  }

  function renderWatchOverlay(decision, errorMessage = "") {
    const card = createOverlayRoot(true);
    if (!card) return;

    const status = decision?.status || "BLOCKED";
    const meta = decision?.meta || STATE.meta || extractClientMetadata();

    const badge = document.createElement("div");
    badge.className = "ytg-badge";

    const title = document.createElement("h2");
    title.className = "ytg-title";

    const desc = document.createElement("p");
    desc.className = "ytg-desc";

    if (status === "PENDING") {
      badge.classList.add("ytg-badge-warn");
      badge.textContent = "⏳ Waiting for Approval";
      title.textContent = "Approval request sent!";
      desc.textContent =
        "Once your parent approves on Telegram, this video will unlock and play automatically.";
    } else if (status === "REVOKED") {
      badge.classList.add("ytg-badge-danger");
      badge.textContent = "🔒 Access Revoked";
      title.textContent = "Watch permission was ended by your parent";
      desc.textContent =
        "Your parent has turned off access for this video or channel. You can find another video or request approval again if needed.";
    } else if (status === "REJECTED") {
      badge.classList.add("ytg-badge-danger");
      badge.textContent = "❌ Request Declined";
      title.textContent = "Your parent declined this video";
      desc.textContent =
        "Please pick another learning video, or add a clear reason below if it is needed for class.";
    } else if (status === "EXPIRED") {
      badge.classList.add("ytg-badge-warn");
      badge.textContent = "⏰ Time's Up";
      title.textContent = "Your approved watch time has ended";
      desc.textContent =
        "Need more time to finish? Ask your parent for an extension below.";
    } else if (status === "CONFIG_ERROR" || status === "ERROR") {
      badge.classList.add("ytg-badge-danger");
      badge.textContent = "⚠️ Connection Needed";
      title.textContent =
        status === "CONFIG_ERROR"
          ? "Setup Required"
          : "Could not check approval status";
      desc.textContent =
        status === "CONFIG_ERROR"
          ? "Please ask a parent to open YTGuard Settings and enter the Worker URL and Device Key."
          : "Please check your internet connection or settings and try again.";
    } else {
      badge.textContent = "🔒 Parent Approval Needed";
      title.textContent = "Ask your parent to watch this video";
      desc.textContent =
        "Choose or type a quick reason below, then click the button to send a request.";
    }

    card.append(badge);

    if (status === "PENDING") {
      const spinner = document.createElement("div");
      spinner.className = "ytg-spinner";
      card.appendChild(spinner);
    }

    card.append(title, desc);

    // 영상 제목 및 채널 정보 표시
    if (meta && (meta.title || meta.channelName)) {
      const vBox = document.createElement("div");
      vBox.className = "ytg-video-box";

      const vTitle = document.createElement("div");
      vTitle.className = "ytg-video-title";
      vTitle.textContent = meta.title || `Video ID: ${STATE.videoId}`;

      const vChannel = document.createElement("div");
      vChannel.className = "ytg-video-channel";
      vChannel.textContent = `📺 ${meta.channelName || "Unknown Channel"}${
        meta.channelKey ? ` (${meta.channelKey})` : ""
      }`;

      vBox.append(vTitle, vChannel);
      card.appendChild(vBox);
    }

    const actions = document.createElement("div");
    actions.className = "ytg-actions";

    if (status === "PENDING") {
      const refreshBtn = document.createElement("button");
      refreshBtn.className = "ytg-btn ytg-btn-secondary";
      refreshBtn.type = "button";
      refreshBtn.textContent = "🔄 Check Approval Status Now";
      refreshBtn.addEventListener("click", async () => {
        refreshBtn.disabled = true;
        refreshBtn.textContent = "Checking...";
        const res = await sendBgMessage({
          type: "MANUAL_POLL",
          videoId: STATE.videoId,
          clientMeta: extractClientMetadata()
        });
        applyWatchDecision(res);
      });
      actions.appendChild(refreshBtn);
    } else if (status === "CONFIG_ERROR" || status === "ERROR") {
      if (status === "CONFIG_ERROR") {
        const setupBtn = document.createElement("button");
        setupBtn.className = "ytg-btn ytg-btn-primary";
        setupBtn.type = "button";
        setupBtn.textContent = "⚙️ Open Parent Settings";
        setupBtn.addEventListener("click", () => {
          sendBgMessage({ type: "OPEN_OPTIONS" });
        });
        actions.appendChild(setupBtn);
      }
      const retryBtn = document.createElement("button");
      retryBtn.className =
        status === "CONFIG_ERROR"
          ? "ytg-btn ytg-btn-secondary"
          : "ytg-btn ytg-btn-primary";
      retryBtn.type = "button";
      retryBtn.textContent = "🔄 Try Again";
      retryBtn.addEventListener("click", () => runWatchAccessCheck(true));
      actions.appendChild(retryBtn);
    } else {
      // 빠른 사유 선택 칩 + 직접 입력창
      const reasons = Array.isArray(CONFIG.QUICK_REASONS)
        ? CONFIG.QUICK_REASONS
        : ["Homework", "Class Video"];

      const input = document.createElement("input");
      input.type = "text";
      input.className = "ytg-input";
      input.maxLength = 100;
      input.placeholder = "Why do you want to watch? (e.g., Science homework)";

      if (!IS_IFRAME && reasons.length > 0) {
        const chipsWrap = document.createElement("div");
        chipsWrap.className = "ytg-chips";

        reasons.forEach((label) => {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "ytg-chip";
          chip.textContent = label;
          chip.addEventListener("click", () => {
            chipsWrap
              .querySelectorAll(".ytg-chip")
              .forEach((c) => c.classList.remove("ytg-chip-active"));
            chip.classList.add("ytg-chip-active");
            input.value = label;
          });
          chipsWrap.appendChild(chip);
        });
        card.appendChild(chipsWrap);
      }

      card.appendChild(input);

      const reqBtn = document.createElement("button");
      reqBtn.className = "ytg-btn ytg-btn-primary";
      reqBtn.type = "button";
      reqBtn.textContent =
        status === "EXPIRED"
          ? "📩 Request More Time"
          : "📩 Request Parent Approval";

      reqBtn.addEventListener("click", async () => {
        reqBtn.disabled = true;
        reqBtn.textContent = "Sending request to parent...";

        const res = await sendBgMessage({
          type: "REQUEST_APPROVAL",
          videoId: STATE.videoId,
          clientMeta: extractClientMetadata(),
          reason: input.value.trim()
        });

        if (!res || !res.ok) {
          renderWatchOverlay(
            decision,
            res?.error || "Failed to send approval request."
          );
          return;
        }

        if (res.alreadyAllowed && res.decision) {
          applyWatchDecision(res.decision);
          return;
        }

        STATE.meta = res.meta || STATE.meta;
        applyWatchDecision({
          status: "PENDING",
          pageId: res.pageId,
          meta: STATE.meta
        });
      });

      actions.appendChild(reqBtn);

      if (!IS_IFRAME && CONFIG.ALLOW_SEARCH) {
        const backBtn = document.createElement("button");
        backBtn.className = "ytg-btn ytg-btn-secondary";
        backBtn.type = "button";
        backBtn.textContent = "← Find Another Video";
        backBtn.addEventListener("click", () => {
          if (window.history.length > 1) {
            window.history.back();
          } else {
            window.location.href = "https://www.youtube.com/";
          }
        });
        actions.appendChild(backBtn);
      }
    }

    card.appendChild(actions);

    const errToShow = errorMessage || decision?.error;
    if (errToShow) {
      const errBox = document.createElement("div");
      errBox.className = "ytg-error-box";
      errBox.textContent = errToShow;
      card.appendChild(errBox);
    }

    const teacherBox = buildTeacherNoticeElement();
    if (teacherBox) card.appendChild(teacherBox);
  }

  // ============================================================================
  // 백그라운드 통신 및 상태 적용
  // ============================================================================

  function sendBgMessage(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            resolve({
              status: "ERROR",
              ok: false,
              error: chrome.runtime.lastError.message
            });
          } else {
            resolve(response);
          }
        });
      } catch (err) {
        resolve({ status: "ERROR", ok: false, error: err.message });
      }
    });
  }

  function applyWatchDecision(decision) {
    if (!decision) {
      lockPlayback();
      renderWatchOverlay({ status: "ERROR", error: "응답을 받지 못했습니다." });
      return;
    }

    STATE.decision = decision;
    if (decision.meta) {
      STATE.meta = decision.meta;
    }

    if (decision.status === "ALLOWED") {
      unlockPlayback(decision);
      return;
    }

    lockPlayback();
    renderWatchOverlay(decision);

    if (decision.status === "PENDING") {
      if (isWorkerModeActive()) {
        startWorkerStatusPolling(3000);
      } else {
        connectWaitPort();
      }
    } else {
      disconnectWaitPort();
    }
  }

  async function runWatchAccessCheck(forceRefresh = false) {
    if (STATE.pageType !== "watch" || !STATE.videoId) return;

    const mySeq = ++STATE.checkSeq;
    const targetVideoId = STATE.videoId;

    lockPlayback();
    renderCheckingOverlay();

    const decision = await sendBgMessage({
      type: "CHECK_ACCESS",
      videoId: targetVideoId,
      clientMeta: extractClientMetadata(),
      forceRefresh
    });

    // 응답이 오기 전에 다른 영상으로 이동했다면 무시
    if (mySeq !== STATE.checkSeq || STATE.videoId !== targetVideoId) {
      return;
    }

    applyWatchDecision(decision);
  }

  function handleAccessUpdatedBroadcast(msg) {
    if (STATE.pageType !== "watch" || !STATE.videoId) return;

    const isSameVideo = msg.videoId && msg.videoId === STATE.videoId;
    const isChannelUpdate =
      msg.decision?.scope === "channel" &&
      ((msg.channelKey &&
        STATE.meta?.channelKey &&
        msg.channelKey.toLowerCase() === STATE.meta.channelKey.toLowerCase()) ||
        (msg.channelName &&
          STATE.meta?.channelName &&
          msg.channelName.toLowerCase() === STATE.meta.channelName.toLowerCase()));

    if (isSameVideo || isChannelUpdate) {
      applyWatchDecision({
        ...msg.decision,
        meta: STATE.meta || extractClientMetadata()
      });
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "ACCESS_UPDATED") {
      handleAccessUpdatedBroadcast(msg);
    }
  });

  // ============================================================================
  // 라우팅 및 SPA 내비게이션 감시
  // ============================================================================

  function handleRouteChange(force = false) {
    const href = window.location.href;
    if (!force && href === STATE.currentUrl) return;

    STATE.currentUrl = href;
    const { pageType, videoId } = parsePageContext(href);
    STATE.pageType = pageType;
    STATE.videoId = videoId;
    STATE.meta = null;
    STATE.decision = null;
    STATE.checkSeq++;

    setHtmlPageClasses(pageType);
    disconnectWaitPort();
    clearExpiryTimer();
    removeTimerBadge();
    removeHomeBanner();
    removeOverlay();

    if (pageType === "watch" && videoId) {
      // 영상 페이지: Fail-Closed 잠금 후 Notion 조회
      runWatchAccessCheck(false);
      return;
    }

    if (pageType === "shorts") {
      lockPlayback();
      renderShortsBlockedOverlay();
      return;
    }

    if (pageType === "search") {
      // 검색 결과 페이지: 호버 영상 미리보기 자동 재생은 잠그되 결과 탐색은 허용
      lockPlayback();
      if (!CONFIG.ALLOW_SEARCH) {
        renderSearchBlockedOverlay();
      }
      return;
    }

    if (pageType === "home") {
      lockPlayback();
      renderHomeBanner();
      return;
    }

    if (pageType === "channel") {
      // 교육 채널 영상 목록 탐색 허용 (단, 채널 트레일러 자동재생은 차단)
      lockPlayback();
      return;
    }

    // 기타 페이지(재생목록/구독 등)에서도 미승인 영상 재생은 기본 차단
    lockPlayback();
  }

  function init() {
    // 초기 DOM이 준비되면 저장된 사용자 설정 로드 후 현재 라우트 평가
    const onReady = async () => {
      await loadUserSettings();
      handleRouteChange(true);
    };

    if (document.body) {
      onReady();
    } else {
      const bootObserver = new MutationObserver(() => {
        if (document.body) {
          bootObserver.disconnect();
          onReady();
        }
      });
      bootObserver.observe(ROOT, { childList: true });
    }

    // YouTube SPA 전환 시작 시 즉시 잠금 (다음 영상 오디오 누출 방지)
    window.addEventListener("yt-navigate-start", () => {
      lockPlayback();
    });

    window.addEventListener("yt-navigate-finish", () => {
      handleRouteChange(false);
    });

    window.addEventListener("popstate", () => handleRouteChange(false));
    window.addEventListener("hashchange", () => handleRouteChange(false));

    // 안전망: History API pushState 등으로 이벤트가 누락되는 경우까지 감지
    setInterval(() => {
      if (window.location.href !== STATE.currentUrl) {
        handleRouteChange(false);
      }
    }, 500);
  }

  // document_start 시점부터 즉시 잠금 적용 (깜빡임/소리 누출 방지)
  const initialCtx = parsePageContext(window.location.href);
  setHtmlPageClasses(initialCtx.pageType);
  ROOT.classList.add("ytguard-locked");

  init();
})();
