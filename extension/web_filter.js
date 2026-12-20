(() => {
  "use strict";

  const BASE_CONFIG = globalThis.YTGUARD_CONFIG || {};
  let CONFIG = {
    ...BASE_CONFIG,
    TEACHER_NOTICE: { ...(BASE_CONFIG.TEACHER_NOTICE || {}) },
    WEB_FILTER: { ...(BASE_CONFIG.WEB_FILTER || {}) }
  };
  let WF = CONFIG.WEB_FILTER;
  if (WF.ENABLED === false) return;

  const ROOT = document.documentElement;
  const CURRENT_HOST = window.location.hostname.toLowerCase().replace(/^www\./, "");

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
        },
        WEB_FILTER: {
          ...(BASE_CONFIG.WEB_FILTER || {}),
          ENABLED:
            saved.webFilterEnabled !== undefined
              ? Boolean(saved.webFilterEnabled)
              : BASE_CONFIG.WEB_FILTER?.ENABLED !== false
        }
      };
      WF = CONFIG.WEB_FILTER;
    } catch {
      // ignore
    }
  }

  // 안전 학습 도메인 체크 (하위 도메인 포함)
  function isSafeDomain(host) {
    const list = Array.isArray(WF.SAFE_DOMAINS) ? WF.SAFE_DOMAINS : [];
    return list.some((d) => {
      const clean = String(d || "").toLowerCase().replace(/^www\./, "").trim();
      return clean && (host === clean || host.endsWith(`.${clean}`));
    });
  }

  function isGoogleSearchHost(host) {
    return /^google\.[a-z.]{2,}$/.test(host);
  }

  function isGoogleSearchPage() {
    return (
      isGoogleSearchHost(CURRENT_HOST) &&
      window.location.pathname.startsWith("/search")
    );
  }

  if (isSafeDomain(CURRENT_HOST)) return;

  const STATE = {
    keywords: Array.isArray(WF.BLOCKED_KEYWORDS) ? [...WF.BLOCKED_KEYWORDS] : [],
    matchers: [],
    isBlocked: false,
    decision: null,
    matchedKeywords: [],
    hiddenGoogleCount: 0,
    waitPort: null,
    waitPingTimer: null,
    waitReconnectTimer: null,
    workerPollTimer: null,
    expiryTimer: null,
    badgeHideTimer: null,
    lastCheckedUrl: ""
  };

  // ============================================================================
  // 키워드 매처 컴파일 (영어는 단어 경계 매칭으로 오탐 방지, 한국어는 부분 매칭)
  // ============================================================================

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function compileMatchers(keywords) {
    const result = [];
    for (const raw of keywords) {
      const kw = String(raw || "").trim();
      if (!kw) continue;

      const isAsciiWord = /^[a-z0-9\s\-_]+$/i.test(kw);
      try {
        const pattern = isAsciiWord
          ? new RegExp(`(?<![a-z0-9])${escapeRegex(kw)}(?![a-z0-9])`, "gi")
          : new RegExp(escapeRegex(kw), "gi");
        result.push({ keyword: kw, regex: pattern });
      } catch {
        // Fallback if lookbehind unsupported
        const pattern = new RegExp(escapeRegex(kw), "gi");
        result.push({ keyword: kw, regex: pattern });
      }
    }
    return result;
  }

  function findMatchedKeywords(text) {
    if (!text) return [];
    const found = [];
    for (const m of STATE.matchers) {
      m.regex.lastIndex = 0;
      if (m.regex.test(text)) {
        found.push(m.keyword);
      }
    }
    return found;
  }

  function countMatches(text, regex, cap = 5) {
    if (!text) return 0;
    regex.lastIndex = 0;
    let count = 0;
    while (regex.exec(text) !== null) {
      count++;
      if (count >= cap) break;
    }
    return count;
  }

  STATE.matchers = compileMatchers(STATE.keywords);

  // ============================================================================
  // 백그라운드 통신 및 실시간 포트
  // ============================================================================

  function sendBgMessage(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, status: "BLOCKED", error: chrome.runtime.lastError.message });
          } else {
            resolve(response);
          }
        });
      } catch (err) {
        resolve({ ok: false, status: "BLOCKED", error: err.message });
      }
    });
  }

  function connectWaitPort() {
    if (STATE.waitPort || !chrome?.runtime?.connect) return;
    try {
      const port = chrome.runtime.connect({ name: "ytguard-wait" });
      STATE.waitPort = port;

      port.onMessage.addListener((msg) => {
        if (msg?.type === "WEB_ACCESS_UPDATED") {
          handleWebAccessBroadcast(msg);
        }
      });

      port.onDisconnect.addListener(() => {
        STATE.waitPort = null;
        if (STATE.waitPingTimer) {
          clearInterval(STATE.waitPingTimer);
          STATE.waitPingTimer = null;
        }
        if (
          STATE.decision?.status === "PENDING" ||
          STATE.decision?.status === "ALLOWED"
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
    } catch {
      // ignore
    }
  }

  function stopWorkerWebPolling() {
    if (STATE.workerPollTimer) {
      clearInterval(STATE.workerPollTimer);
      STATE.workerPollTimer = null;
    }
  }

  function startWorkerWebPolling(intervalMs) {
    stopWorkerWebPolling();
    if (!isWorkerModeActive()) return;

    STATE.workerPollTimer = setInterval(async () => {
      const res = await sendBgMessage({
        type: "CHECK_WEB_ACCESS",
        hostname: CURRENT_HOST,
        forceRefresh: true
      });
      if (!res) return;

      const prev = STATE.decision?.status;
      if (res.status === "ALLOWED" && prev !== "ALLOWED") {
        applyWebDecision(res);
      } else if (prev === "ALLOWED" && res.status !== "ALLOWED") {
        applyWebDecision(res);
      } else if (prev === "PENDING" && res.status !== "PENDING") {
        applyWebDecision(res);
      }
    }, intervalMs);
  }

  function disconnectWaitPort() {
    stopWorkerWebPolling();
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

  function handleWebAccessBroadcast(msg) {
    const targetHost = String(msg.hostname || "").toLowerCase().replace(/^www\./, "");
    if (!targetHost) return;
    if (CURRENT_HOST !== targetHost && !CURRENT_HOST.endsWith(`.${targetHost}`)) {
      return;
    }
    applyWebDecision(msg.decision);
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "WEB_ACCESS_UPDATED") {
      handleWebAccessBroadcast(msg);
    } else if (msg?.type === "KEYWORDS_UPDATED" && Array.isArray(msg.keywords)) {
      STATE.keywords = msg.keywords;
      STATE.matchers = compileMatchers(STATE.keywords);
      if (isGoogleSearchPage()) {
        document
          .querySelectorAll("[data-ytguard-checked='1']")
          .forEach((el) => delete el.dataset.ytguardChecked);
        filterGoogleSearchResults();
      } else if (STATE.decision?.status !== "ALLOWED") {
        scanGeneralWebpage();
      }
    }
  });

  // ============================================================================
  // UI 헬퍼 (선생님 안내, 타이머, 차단 오버레이)
  // ============================================================================

  function buildTeacherNoticeElement() {
    const notice = CONFIG.TEACHER_NOTICE;
    if (!notice || !notice.ENABLED) return null;

    const box = document.createElement("div");
    box.className = "ytgw-teacher-notice";

    const title = document.createElement("div");
    title.className = "ytgw-teacher-title";
    title.textContent = `👩‍🏫 ${notice.TITLE || "For Teachers"}`;
    box.appendChild(title);

    if (notice.MESSAGE) {
      const msg = document.createElement("p");
      msg.className = "ytgw-teacher-msg";
      msg.textContent = notice.MESSAGE;
      box.appendChild(msg);
    }

    if (notice.CONTACT) {
      const contact = document.createElement("p");
      contact.className = "ytgw-teacher-contact";
      contact.textContent = `✉️ ${notice.CONTACT}`;
      box.appendChild(contact);
    }

    return box;
  }

  function removeWebOverlay() {
    const el = document.getElementById("ytguard-web-overlay");
    if (el) el.remove();
  }

  function clearExpiryTimer() {
    if (STATE.expiryTimer) {
      clearInterval(STATE.expiryTimer);
      STATE.expiryTimer = null;
    }
    if (STATE.badgeHideTimer) {
      clearTimeout(STATE.badgeHideTimer);
      STATE.badgeHideTimer = null;
    }
    const badge = document.getElementById("ytguard-web-badge");
    if (badge) badge.remove();
  }

  function formatRemaining(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  function showWebPermanentBadge() {
    clearExpiryTimer();
    if (!document.body) return;
    const badge = document.createElement("div");
    badge.id = "ytguard-web-badge";
    badge.className = "ytgw-timer-permanent";
    badge.textContent = "🌐 Approved Website";
    document.body.appendChild(badge);

    STATE.badgeHideTimer = setTimeout(() => {
      badge.classList.add("ytgw-fade-out");
      setTimeout(() => badge.remove(), 450);
    }, 3500);
  }

  function startWebExpiryTimer(expiresAtMs) {
    clearExpiryTimer();
    if (!document.body) return;
    const badge = document.createElement("div");
    badge.id = "ytguard-web-badge";
    document.body.appendChild(badge);

    const tick = () => {
      const remaining = expiresAtMs - Date.now();
      if (remaining <= 0) {
        clearExpiryTimer();
        lockWebpage();
        renderWebpageBlockedOverlay({ status: "EXPIRED" });
        return;
      }
      badge.textContent = `⏱ Time left ${formatRemaining(remaining)}`;
      if (remaining <= 2 * 60 * 1000) {
        badge.classList.add("ytgw-timer-warning");
      }
    };
    tick();
    STATE.expiryTimer = setInterval(tick, 1000);
  }

  function lockWebpage() {
    STATE.isBlocked = true;
    ROOT.classList.add("ytguard-web-blocked");
    clearExpiryTimer();
    document.querySelectorAll("video, audio").forEach((m) => {
      try {
        m.pause();
        m.muted = true;
      } catch {
        // ignore
      }
    });
  }

  function unlockWebpage(decision) {
    STATE.isBlocked = false;
    STATE.decision = decision;
    ROOT.classList.remove("ytguard-web-blocked");
    removeWebOverlay();
    if (isWorkerModeActive()) {
      startWorkerWebPolling(12000);
    } else {
      connectWaitPort();
    }

    if (decision && !decision.permanent && decision.expiresAt) {
      startWebExpiryTimer(decision.expiresAt);
    } else if (decision && decision.permanent) {
      showWebPermanentBadge();
    }
  }

  function applyWebDecision(decision) {
    if (!decision) return;
    STATE.decision = decision;

    if (decision.status === "ALLOWED") {
      unlockWebpage(decision);
      return;
    }

    lockWebpage();
    renderWebpageBlockedOverlay(decision);

    if (decision.status === "PENDING") {
      if (isWorkerModeActive()) {
        startWorkerWebPolling(3000);
      } else {
        connectWaitPort();
      }
    } else {
      disconnectWaitPort();
    }
  }

  function renderGoogleQueryBlockedOverlay() {
    lockWebpage();
    removeWebOverlay();
    if (!document.body) return;

    const overlay = document.createElement("div");
    overlay.id = "ytguard-web-overlay";

    const card = document.createElement("div");
    card.className = "ytgw-card";

    const badge = document.createElement("div");
    badge.className = "ytgw-badge";
    badge.textContent = "🛡️ Search Restricted";

    const title = document.createElement("h2");
    title.className = "ytgw-title";
    title.textContent = "This search topic is restricted";

    const desc = document.createElement("p");
    desc.className = "ytgw-desc";
    desc.textContent =
      "This search contains topics filtered for your safety. Please search for another topic or ask your parent if you need help with schoolwork.";

    const actions = document.createElement("div");
    actions.className = "ytgw-actions";

    const homeBtn = document.createElement("button");
    homeBtn.type = "button";
    homeBtn.className = "ytgw-btn ytgw-btn-primary";
    homeBtn.textContent = "🔍 Back to Google Search";
    homeBtn.addEventListener("click", () => {
      window.location.href = `https://${window.location.hostname}/`;
    });

    actions.appendChild(homeBtn);
    card.append(badge, title, desc, actions);

    const teacherBox = buildTeacherNoticeElement();
    if (teacherBox) card.appendChild(teacherBox);

    overlay.appendChild(card);
    document.body.appendChild(overlay);
  }

  function renderWebpageBlockedOverlay(decision, errorMessage = "") {
    removeWebOverlay();
    if (!document.body) return;

    const status = decision?.status || "BLOCKED";
    const overlay = document.createElement("div");
    overlay.id = "ytguard-web-overlay";

    const card = document.createElement("div");
    card.className = "ytgw-card";

    const badge = document.createElement("div");
    badge.className = "ytgw-badge";

    const title = document.createElement("h2");
    title.className = "ytgw-title";

    const desc = document.createElement("p");
    desc.className = "ytgw-desc";

    if (status === "PENDING") {
      badge.classList.add("ytgw-badge-warn");
      badge.textContent = "⏳ Waiting for Approval";
      title.textContent = "Approval request sent!";
      desc.textContent =
        "Once your parent approves on Telegram, this website will unlock automatically.";
    } else if (status === "REVOKED") {
      badge.textContent = "🔒 Access Revoked";
      title.textContent = "Access to this website was ended";
      desc.textContent =
        "Your parent turned off access for this site. Please go back or send a new request if needed for class.";
    } else if (status === "REJECTED") {
      badge.textContent = "❌ Request Declined";
      title.textContent = "Your parent declined this website";
      desc.textContent =
        "Please visit another learning site, or add a clear reason if this page is needed for schoolwork.";
    } else if (status === "EXPIRED") {
      badge.classList.add("ytgw-badge-warn");
      badge.textContent = "⏰ Time's Up";
      title.textContent = "Your approved browsing time has ended";
      desc.textContent =
        "Need more time on this site? Ask your parent for an extension below.";
    } else {
      badge.textContent = "🛡️ Content Filtered";
      title.textContent = "This page may contain restricted content";
      desc.textContent =
        "YTGuard filtered this page for your safety. If you need this site for schoolwork, you can ask your parent to approve it.";
    }

    card.appendChild(badge);

    if (status === "PENDING") {
      const spinner = document.createElement("div");
      spinner.className = "ytgw-spinner";
      card.appendChild(spinner);
    }

    card.append(title, desc);

    const infoBox = document.createElement("div");
    infoBox.className = "ytgw-info-box";

    const pageTitle = document.createElement("div");
    pageTitle.className = "ytgw-page-title";
    pageTitle.textContent = document.title || CURRENT_HOST;

    const domainLine = document.createElement("div");
    domainLine.className = "ytgw-domain";
    domainLine.textContent = `🌐 ${CURRENT_HOST}`;

    infoBox.append(pageTitle, domainLine);
    card.appendChild(infoBox);

    const actions = document.createElement("div");
    actions.className = "ytgw-actions";

    if (status === "PENDING") {
      const checkBtn = document.createElement("button");
      checkBtn.type = "button";
      checkBtn.className = "ytgw-btn ytgw-btn-secondary";
      checkBtn.textContent = "🔄 Check Approval Status Now";
      checkBtn.addEventListener("click", async () => {
        checkBtn.disabled = true;
        checkBtn.textContent = "Checking...";
        const res = await sendBgMessage({
          type: "MANUAL_WEB_POLL",
          hostname: CURRENT_HOST
        });
        applyWebDecision(res);
      });
      actions.appendChild(checkBtn);
    } else {
      const reasons = ["Homework", "Class Reading", "Research"];
      const chipsWrap = document.createElement("div");
      chipsWrap.className = "ytgw-chips";

      const input = document.createElement("input");
      input.type = "text";
      input.className = "ytgw-input";
      input.maxLength = 100;
      input.placeholder = "Why do you need this page? (e.g., History report)";

      reasons.forEach((label) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "ytgw-chip";
        chip.textContent = label;
        chip.addEventListener("click", () => {
          chipsWrap
            .querySelectorAll(".ytgw-chip")
            .forEach((c) => c.classList.remove("ytgw-chip-active"));
          chip.classList.add("ytgw-chip-active");
          input.value = label;
        });
        chipsWrap.appendChild(chip);
      });

      card.append(chipsWrap, input);

      const reqBtn = document.createElement("button");
      reqBtn.type = "button";
      reqBtn.className = "ytgw-btn ytgw-btn-primary";
      reqBtn.textContent =
        status === "EXPIRED"
          ? "📩 Request More Time"
          : "📩 Request Parent Approval";

      reqBtn.addEventListener("click", async () => {
        reqBtn.disabled = true;
        reqBtn.textContent = "Sending request to parent...";
        const res = await sendBgMessage({
          type: "REQUEST_WEB_APPROVAL",
          hostname: CURRENT_HOST,
          url: window.location.href,
          title: document.title || CURRENT_HOST,
          matchedKeywords: STATE.matchedKeywords,
          reason: input.value.trim()
        });

        if (!res || !res.ok) {
          renderWebpageBlockedOverlay(
            decision,
            res?.error || "Could not send request."
          );
          return;
        }
        if (res.alreadyAllowed && res.decision) {
          applyWebDecision(res.decision);
          return;
        }
        applyWebDecision({ status: "PENDING", pageId: res.pageId });
      });

      actions.appendChild(reqBtn);

      const backBtn = document.createElement("button");
      backBtn.type = "button";
      backBtn.className = "ytgw-btn ytgw-btn-secondary";
      backBtn.textContent = "← Go Back";
      backBtn.addEventListener("click", () => {
        if (window.history.length > 1) {
          window.history.back();
        } else {
          window.location.href = "https://www.google.com/";
        }
      });
      actions.appendChild(backBtn);
    }

    card.appendChild(actions);

    if (errorMessage) {
      const errBox = document.createElement("div");
      errBox.className = "ytgw-error-box";
      errBox.textContent = errorMessage;
      card.appendChild(errBox);
    }

    const teacherBox = buildTeacherNoticeElement();
    if (teacherBox) card.appendChild(teacherBox);

    overlay.appendChild(card);
    document.body.appendChild(overlay);
  }

  // ============================================================================
  // 구글 검색 결과 필터 (검색어 차단 + 개별 결과/이미지 카드 숨김)
  // ============================================================================

  function updateGoogleFilterPill() {
    if (STATE.hiddenGoogleCount <= 0 || !document.body) return;
    let pill = document.getElementById("ytguard-search-pill");
    if (!pill) {
      pill = document.createElement("div");
      pill.id = "ytguard-search-pill";
      document.body.appendChild(pill);
    }
    pill.textContent = `🛡️ YTGuard hid ${STATE.hiddenGoogleCount} filtered result${
      STATE.hiddenGoogleCount === 1 ? "" : "s"
    }`;
  }

  function filterGoogleSearchResults() {
    if (!isGoogleSearchPage() || STATE.isBlocked) return;

    // 1) 검색어 자체가 금지 키워드 포함 시 전체 차단
    const params = new URLSearchParams(window.location.search);
    const query = params.get("q") || "";
    const queryMatches = findMatchedKeywords(query);
    if (queryMatches.length > 0) {
      STATE.matchedKeywords = queryMatches;
      renderGoogleQueryBlockedOverlay();
      return;
    }

    // 2) 일반 검색 결과 카드 및 구글 이미지 카드에서 유해 항목 개별 숨김
    const selectors = [
      "#search .MjjYud",
      "#search div.g",
      "div[data-ri]",
      "div.isv-r",
      "div[data-attrid='images universal']"
    ];

    const nodes = document.querySelectorAll(selectors.join(", "));
    for (const el of nodes) {
      if (el.dataset.ytguardChecked === "1") continue;
      // 상위 카드가 이미 숨겨졌다면 중복 카운트 방지
      if (el.closest(".ytguard-hidden-result")) continue;

      let combined = el.innerText || "";
      el.querySelectorAll("img").forEach((img) => {
        combined += " " + (img.alt || "") + " " + (img.title || "");
      });
      el.querySelectorAll("a[href]").forEach((a) => {
        combined += " " + (a.getAttribute("href") || "");
      });

      const hits = findMatchedKeywords(combined);
      el.dataset.ytguardChecked = "1";
      if (hits.length > 0) {
        el.classList.add("ytguard-hidden-result");
        STATE.hiddenGoogleCount++;
      }
    }

    updateGoogleFilterPill();
  }

  // ============================================================================
  // 일반 웹페이지 텍스트 점수 기반 콘텐츠 검사
  // ============================================================================

  function evaluateWebpageScore() {
    let score = 0;
    const matchedSet = new Set();

    // 1) 제목 및 대표 h1 (+3점)
    const h1Text = document.querySelector("h1")?.innerText || "";
    const titleText = `${document.title || ""} ${h1Text}`;
    for (const kw of findMatchedKeywords(titleText)) {
      score += 3;
      matchedSet.add(kw);
    }

    // 2) 메타 설명 / OpenGraph / URL 경로 (+2점)
    const metaTexts = [
      document.querySelector("meta[name='description']")?.getAttribute("content") || "",
      document.querySelector("meta[property='og:title']")?.getAttribute("content") || "",
      document.querySelector("meta[property='og:description']")?.getAttribute("content") || "",
      decodeURIComponent(window.location.pathname + " " + window.location.search)
    ].join(" ");

    for (const kw of findMatchedKeywords(metaTexts)) {
      score += 2;
      matchedSet.add(kw);
    }

    // 3) 이미지 alt / title / 파일명 (+2점)
    let imgMeta = "";
    const imgs = document.querySelectorAll("img");
    const imgLimit = Math.min(imgs.length, 80);
    for (let i = 0; i < imgLimit; i++) {
      const img = imgs[i];
      imgMeta += ` ${img.alt || ""} ${img.title || ""} ${(img.getAttribute("src") || "").slice(-80)}`;
    }
    for (const kw of findMatchedKeywords(imgMeta)) {
      score += 2;
      matchedSet.add(kw);
    }

    // 4) 본문 텍스트 등장 횟수 (키워드당 최대 +5점)
    const bodyText = (document.body?.innerText || "").slice(0, 25000);
    for (const m of STATE.matchers) {
      const hits = countMatches(bodyText, m.regex, 5);
      if (hits > 0) {
        score += hits;
        matchedSet.add(m.keyword);
      }
    }

    return { score, matchedKeywords: Array.from(matchedSet) };
  }

  async function scanGeneralWebpage() {
    if (isGoogleSearchHost(CURRENT_HOST) || !document.body) return;
    if (STATE.decision?.status === "ALLOWED") return;

    const threshold = Number(WF.BLOCK_SCORE_THRESHOLD || 3);
    const { score, matchedKeywords } = evaluateWebpageScore();

    if (score < threshold) return;

    STATE.matchedKeywords = matchedKeywords;
    // 즉시 블러 처리 후 Notion 승인 여부 확인
    lockWebpage();

    const decision = await sendBgMessage({
      type: "CHECK_WEB_ACCESS",
      hostname: CURRENT_HOST,
      forceRefresh: false
    });

    applyWebDecision(decision || { status: "BLOCKED" });
  }

  // ============================================================================
  // 초기화 및 실행
  // ============================================================================

  async function syncCustomKeywordsAndScan() {
    const res = await sendBgMessage({ type: "GET_BLOCKED_KEYWORDS" });
    if (res?.ok && Array.isArray(res.keywords) && res.keywords.length > 0) {
      STATE.keywords = res.keywords;
      STATE.matchers = compileMatchers(STATE.keywords);
    }

    if (isGoogleSearchPage()) {
      // 새 키워드로 기존 결과 재스캔
      document
        .querySelectorAll("[data-ytguard-checked='1']")
        .forEach((el) => delete el.dataset.ytguardChecked);
      filterGoogleSearchResults();
    } else {
      await scanGeneralWebpage();
    }
  }

  function start() {
    // 1) 구글 검색어 즉시 선제 차단 (document_start 직후)
    if (isGoogleSearchPage()) {
      const q = new URLSearchParams(window.location.search).get("q") || "";
      const hits = findMatchedKeywords(q);
      if (hits.length > 0) {
        STATE.matchedKeywords = hits;
        ROOT.classList.add("ytguard-web-blocked");
      }
    }

    const onDomReady = async () => {
      await loadUserSettings();
      if (!WF.ENABLED) {
        ROOT.classList.remove("ytguard-web-blocked");
        removeWebOverlay();
        return;
      }

      if (isGoogleSearchPage()) {
        filterGoogleSearchResults();

        let debounceTimer = null;
        const observer = new MutationObserver(() => {
          clearTimeout(debounceTimer);
          debounceTimer = setTimeout(filterGoogleSearchResults, 220);
        });
        observer.observe(document.body, { childList: true, subtree: true });
      } else {
        scanGeneralWebpage();
        // SPA / 지연 로딩 페이지 대비 1.5초 후 1회 재검사
        setTimeout(scanGeneralWebpage, 1500);
      }

      // 백그라운드에서 Notion 커스텀 금지어 동기화 후 재확인
      syncCustomKeywordsAndScan();
    };

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", onDomReady, { once: true });
    } else {
      onDomReady();
    }

    // SPA 페이지 이동 감지
    STATE.lastCheckedUrl = window.location.href;
    setInterval(() => {
      if (window.location.href !== STATE.lastCheckedUrl) {
        STATE.lastCheckedUrl = window.location.href;
        if (isGoogleSearchPage()) {
          filterGoogleSearchResults();
        } else if (STATE.decision?.status !== "ALLOWED") {
          scanGeneralWebpage();
        }
      }
    }, 1000);
  }

  start();
})();
