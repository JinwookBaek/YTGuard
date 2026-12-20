(() => {
  "use strict";

  const USER_SETTINGS_KEY = "ytguard_user_settings";
  const DEFAULT_CFG = globalThis.YTGUARD_CONFIG || {};

  const el = {
    pinGate: document.getElementById("pin-gate"),
    pinUnlockInput: document.getElementById("pin-unlock-input"),
    pinUnlockBtn: document.getElementById("pin-unlock-btn"),
    pinUnlockError: document.getElementById("pin-unlock-error"),
    form: document.getElementById("settings-form"),
    workerUrl: document.getElementById("workerUrl"),
    deviceApiKey: document.getElementById("deviceApiKey"),
    toggleKeyBtn: document.getElementById("toggleKeyBtn"),
    deviceName: document.getElementById("deviceName"),
    allowSearch: document.getElementById("allowSearch"),
    webFilterEnabled: document.getElementById("webFilterEnabled"),
    teacherNoticeEnabled: document.getElementById("teacherNoticeEnabled"),
    teacherContact: document.getElementById("teacherContact"),
    parentPin: document.getElementById("parentPin"),
    testConnBtn: document.getElementById("testConnBtn"),
    testConnStatus: document.getElementById("testConnStatus"),
    saveStatus: document.getElementById("saveStatus")
  };

  function cleanPlaceholder(val) {
    const s = String(val || "").trim();
    return s.includes("YOUR_") ? "" : s;
  }

  async function loadSettings() {
    const data = await chrome.storage.local.get(USER_SETTINGS_KEY);
    const saved = data[USER_SETTINGS_KEY] || {};

    return {
      workerUrl:
        saved.workerUrl !== undefined
          ? saved.workerUrl
          : cleanPlaceholder(DEFAULT_CFG.WORKER_URL),
      deviceApiKey:
        saved.deviceApiKey !== undefined
          ? saved.deviceApiKey
          : cleanPlaceholder(DEFAULT_CFG.DEVICE_API_KEY),
      deviceName:
        saved.deviceName !== undefined
          ? saved.deviceName
          : DEFAULT_CFG.DEVICE_NAME || "Child Laptop",
      allowSearch:
        saved.allowSearch !== undefined
          ? Boolean(saved.allowSearch)
          : DEFAULT_CFG.ALLOW_SEARCH !== false,
      webFilterEnabled:
        saved.webFilterEnabled !== undefined
          ? Boolean(saved.webFilterEnabled)
          : Boolean(DEFAULT_CFG.WEB_FILTER?.ENABLED !== false),
      teacherNoticeEnabled:
        saved.teacherNoticeEnabled !== undefined
          ? Boolean(saved.teacherNoticeEnabled)
          : Boolean(DEFAULT_CFG.TEACHER_NOTICE?.ENABLED !== false),
      teacherContact:
        saved.teacherContact !== undefined
          ? saved.teacherContact
          : DEFAULT_CFG.TEACHER_NOTICE?.CONTACT || "",
      parentPin: saved.parentPin || ""
    };
  }

  function populateForm(s) {
    el.workerUrl.value = s.workerUrl;
    el.deviceApiKey.value = s.deviceApiKey;
    el.deviceName.value = s.deviceName;
    el.allowSearch.checked = s.allowSearch;
    el.webFilterEnabled.checked = s.webFilterEnabled;
    el.teacherNoticeEnabled.checked = s.teacherNoticeEnabled;
    el.teacherContact.value = s.teacherContact;
    el.parentPin.value = s.parentPin;
  }

  function showForm() {
    el.pinGate.classList.add("hidden");
    el.form.classList.remove("hidden");
  }

  function setStatus(target, text, type) {
    target.textContent = text;
    target.className = `status ${type || ""}`.trim();
  }

  async function init() {
    const settings = await loadSettings();
    populateForm(settings);

    if (settings.parentPin) {
      el.pinGate.classList.remove("hidden");
      el.form.classList.add("hidden");
      el.pinUnlockInput.focus();

      const tryUnlock = () => {
        if (el.pinUnlockInput.value === settings.parentPin) {
          el.pinUnlockError.classList.add("hidden");
          showForm();
        } else {
          el.pinUnlockError.textContent = "Incorrect PIN. Please try again.";
          el.pinUnlockError.classList.remove("hidden");
          el.pinUnlockInput.select();
        }
      };

      el.pinUnlockBtn.addEventListener("click", tryUnlock);
      el.pinUnlockInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          tryUnlock();
        }
      });
    } else {
      showForm();
    }

    el.toggleKeyBtn.addEventListener("click", () => {
      const isPwd = el.deviceApiKey.type === "password";
      el.deviceApiKey.type = isPwd ? "text" : "password";
      el.toggleKeyBtn.textContent = isPwd ? "Hide" : "Show";
    });

    el.testConnBtn.addEventListener("click", async () => {
      const url = el.workerUrl.value.trim().replace(/\/+$/, "");
      const key = el.deviceApiKey.value.trim();

      if (!/^https?:\/\//i.test(url)) {
        setStatus(el.testConnStatus, "Please enter a valid https:// Worker URL.", "error");
        return;
      }
      if (!key) {
        setStatus(el.testConnStatus, "Please enter your Device API Key.", "error");
        return;
      }

      setStatus(el.testConnStatus, "Testing connection...", "");
      try {
        const res = await fetch(`${url}/api/keywords`, {
          method: "GET",
          headers: { "X-YTGuard-Key": key }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setStatus(
            el.testConnStatus,
            `Failed (HTTP ${res.status}): ${data.error || "Check Worker URL / Key"}`,
            "error"
          );
          return;
        }
        const count = Array.isArray(data.keywords) ? data.keywords.length : 0;
        setStatus(
          el.testConnStatus,
          `✅ Connected! (${count} active blocked keywords synced)`,
          "ok"
        );
      } catch (err) {
        setStatus(el.testConnStatus, `Connection error: ${err.message}`, "error");
      }
    });

    el.form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const updated = {
        workerUrl: el.workerUrl.value.trim().replace(/\/+$/, ""),
        deviceApiKey: el.deviceApiKey.value.trim(),
        deviceName: el.deviceName.value.trim() || "Child Laptop",
        allowSearch: el.allowSearch.checked,
        webFilterEnabled: el.webFilterEnabled.checked,
        teacherNoticeEnabled: el.teacherNoticeEnabled.checked,
        teacherContact: el.teacherContact.value.trim(),
        parentPin: el.parentPin.value.trim()
      };

      await chrome.storage.local.set({ [USER_SETTINGS_KEY]: updated });
      // 캐시 초기화하여 새 설정 즉시 반영
      await chrome.storage.local.remove([
        "ytguard_access_cache",
        "ytguard_web_access_cache",
        "ytguard_web_keywords_cache"
      ]);
      setStatus(el.saveStatus, "✅ Settings saved! Refresh open tabs to apply.", "ok");
      setTimeout(() => setStatus(el.saveStatus, "", ""), 4000);
    });
  }

  init();
})();
