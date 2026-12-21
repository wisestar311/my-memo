"use strict";

// 앱 버전. 새 버전을 배포할 때 sw.js 의 VERSION(→ CACHE_NAME)과 같은 값으로 함께 올린다.
const APP_VERSION = "v34";

(() => {
  // ===== Constants =====
  // 새 버전 확인: 이 간격마다 + 화면이 다시 보일 때 sw.js 의 버전 문자열을 읽어 본다
  const VERSION_CHECK_INTERVAL_MS = 30 * 60 * 1000;
  const VERSION_CHECK_MIN_GAP_MS = 60 * 1000;
  // 새 서비스 워커로 자동 새로 고친 시각(무한 새로고침 방지)
  const SW_RELOAD_GUARD_KEY = "mymemo_sw_reload_at";
  const BODY_HEIGHT_KEY_PREFIX = "mymemo_body_height_v1:";
  const STORAGE_KEY = "mymemo_data_v1";
  const SETTINGS_KEY = "mymemo_settings_v1";
  const DIRTY_KEY = "mymemo_dirty_v1";
  const CHANNEL_NAME = "my-memo-local-sync-v1";
  const DEFAULT_RELAY = "https://ntfy.sh";
  const COLORS = ["yellow", "pink", "mint", "sky", "lavender", "peach"];
  const COLOR_LABELS = {
    yellow: "노랑",
    pink: "핑크",
    mint: "민트",
    sky: "스카이",
    lavender: "라벤더",
    peach: "피치"
  };
  // 처음 만드는 안내 메모의 고정 시각(아주 작은 값이라 사용자가 고치면 항상 그쪽이 이긴다)
  const WELCOME_TS = 1;
  // 이 폭 이하에서는 자유 보드도 한 줄로 쌓아서 보여 준다(저장된 좌표는 그대로 둔다)
  const NARROW_QUERY = "(max-width: 640px)";
  // 스냅샷 한 묶음의 최대 크기(바이트). 받는 쪽 chunk 제한(80개×1400자)보다 넉넉히 작게.
  const SNAPSHOT_BATCH_BYTES = 48000;

  // ===== State =====
  let state = loadState();
  let settings = loadSettings();
  let dirtyNoteIds = loadDirtyIds();

  // 설치 앱(홈 화면·바탕화면 아이콘)으로 실행 중인지. iOS Safari 는 navigator.standalone 만 알려 준다.
  function isInstalledApp() {
    try {
      if (window.matchMedia) {
        if (window.matchMedia("(display-mode: standalone)").matches) return true;
        if (window.matchMedia("(display-mode: window-controls-overlay)").matches) return true;
        if (window.matchMedia("(display-mode: minimal-ui)").matches) return true;
      }
    } catch {
      // Ignore
    }
    return window.navigator.standalone === true;
  }

  // 시작 화면 결정: ?widget=... 이 있으면 그 위젯, ?app=board 면 전체 보드.
  // 일반 메모만 남아 있으면 메모 탭으로 시작한다.
  function resolveLaunchWidgetMode() {
    const params = new URLSearchParams(window.location.search);
    const widget = params.get("widget");
    if (widget) return widget;
    if (params.get("app") === "board") return null;
    return null;
  }

  const WIDGET_URL = "index.html?widget=pinned";
  const BOARD_URL = "index.html?app=board";

  let ui = {
    serverVersion: null, // 서버(sw.js)에서 마지막으로 읽은 버전. 모르면 null
    versionNoticeShown: null, // 이미 안내한 버전(같은 안내를 반복하지 않게)
    lastVersionCheckAt: 0,
    search: "",
    colorFilter: "all",
    pinnedOnly: false,
    widgetMode: resolveLaunchWidgetMode(),
    installedApp: isInstalledApp(),
    syncStatus: "local", // local | syncing | connected | offline | error
    lastSyncAt: 0,
    pendingSnapshotNotes: null,
    deferredInstallPrompt: null,
    activePip: null, // { win, noteId, stale }
    // 편집 중이라 다시 그리지 못하고 남겨 둔 카드의 메모 id. 포커스가 그 카드를 떠나면 전체 렌더.
    deferredRenderNoteId: null
  };
  const narrowMedia = window.matchMedia ? window.matchMedia(NARROW_QUERY) : null;

  // Sync runtime
  let syncCreds = null; // { normalized, topic, aesKey }
  let eventSource = null;
  let reconnectTimer = null;
  let debouncePushTimers = new Map();
  let seenRelayIds = new Set();
  let chunkBuffers = new Map();
  let lastPeerReplyAt = new Map();
  let pushQueue = Promise.resolve();
  let broadcastChannel = null;

  // ===== Utilities =====
  function randomId(prefix = "n") {
    const bytes = new Uint8Array(8);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${prefix}_${hex}`;
  }

  function generateSyncCode() {
    // Unambiguous uppercase alphanumeric characters (32 chars -> 5 bits each, 16 chars -> 80 bits entropy)
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    let raw = "";
    for (let i = 0; i < 16; i++) {
      raw += alphabet[bytes[i] % alphabet.length];
    }
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
  }

  function normalizeSyncKey(key) {
    return String(key || "").trim().toUpperCase().replace(/\s+/g, "");
  }

  function getBasePageUrl() {
    return window.location.origin + window.location.pathname;
  }

  function formatRelativeTime(ts) {
    // 고정 시각(WELCOME_TS)을 쓰는 안내 메모는 1970년 날짜 대신 빈칸으로 둔다
    if (!ts || ts < 1000000000000) return "";
    const diff = Date.now() - ts;
    if (diff < 45 * 1000) return "방금 전";
    if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)}분 전`;
    if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)}시간 전`;
    const d = new Date(ts);
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const h = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    return `${m}/${day} ${h}:${min}`;
  }

  function bytesToBase64Url(bytes) {
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function base64UrlToBytes(str) {
    let b64 = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function hasWebCrypto() {
    return Boolean(window.crypto && window.crypto.subtle);
  }

  function sanitizeRelayUrl(url) {
    const trimmed = String(url || "").trim().replace(/\/+$/, "");
    if (!trimmed) return DEFAULT_RELAY;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return DEFAULT_RELAY;
      return parsed.origin + parsed.pathname.replace(/\/+$/, "");
    } catch {
      return DEFAULT_RELAY;
    }
  }

  // ===== Storage =====
  function parseStoredState(raw) {
    const data = JSON.parse(raw);
    if (!data?.notes || typeof data.notes !== "object" || Array.isArray(data.notes)) {
      throw new Error("Invalid note storage");
    }
    for (const [id, note] of Object.entries(data.notes)) {
      if (!note || typeof note !== "object" || Array.isArray(note)) {
        throw new Error("Invalid note");
      }
      note.id ||= id;
    }
    return data;
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw !== null) {
        const parsed = parseStoredState(raw);
        if (!parsed.deviceId) parsed.deviceId = randomId("dev");
        return parsed;
      }
    } catch {
      // 읽지 못한 원본은 그대로 두고 임시로만 편집한다.
      showStorageWarning();
      return { version: 1, deviceId: randomId("dev"), notes: {} };
    }

    const fresh = {
      version: 1,
      deviceId: randomId("dev"),
      notes: {}
    };

    // Only seed starter notes if first visit and not opening a room/snapshot link
    const hash = window.location.hash || "";
    const hasIncomingLink = hash.startsWith("#room=") || hash.startsWith("#snap=");
    if (!hasIncomingLink) {
      // 안내 메모는 모든 기기에서 같은 id·같은 시각으로 만들어서, 동기화로 연결하면
      // 하나로 합쳐지게 한다(사용자가 고친 쪽은 updatedAt 이 더 커서 이긴다).
      const welcomeId = "welcome-intro";
      const todoId = "welcome-quick";
      fresh.notes[welcomeId] = {
        id: welcomeId,
        title: "포스트잇 메모에 오신 걸 환영해요!",
        body: "로그인 없이 Mac · Windows · iOS · Android 어디서나 메모를 동기화하고 포스트잇 위젯으로 띄울 수 있어요.",
        items: [
          { id: "welcome-intro-c1", text: "상단 '로컬 저장' 버튼에서 동기화 코드 만들기", done: false },
          { id: "welcome-intro-c2", text: "포스트잇 위 ⧉ 버튼으로 바탕화면 플로팅 위젯 띄우기", done: false },
          { id: "welcome-intro-c3", text: "메모 탭에서 제목을 눌러 본문 보기", done: false }
        ],
        color: "yellow",
        pinned: true,
        x: 28,
        y: 28,
        w: 300,
        h: 310,
        z: 2,
        createdAt: WELCOME_TS,
        updatedAt: WELCOME_TS,
        deleted: false
      };
      fresh.notes[todoId] = {
        id: todoId,
        title: "빠른 메모",
        body: "색상을 바꾸거나 고정(📌)해두면 위젯에서도 바로 확인할 수 있습니다.\n모든 변경사항은 자동으로 저장됩니다.",
        items: [],
        color: "mint",
        pinned: false,
        x: 356,
        y: 36,
        w: 270,
        h: 240,
        z: 1,
        createdAt: WELCOME_TS,
        updatedAt: WELCOME_TS,
        deleted: false
      };
    }

    saveStateRaw(fresh);
    return fresh;
  }

  function showStorageWarning() {
    const warning = document.getElementById("storage-warning");
    if (warning) warning.classList.remove("hidden");
  }

  function saveStateRaw(data) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch {
      showStorageWarning();
    }
  }

  function loadSettings() {
    const defaults = {
      syncKey: "",
      relayUrl: DEFAULT_RELAY,
      viewMode: "grid",
      theme: "auto",
      appScale: 100,
      appFont: 100,
      widgetFontScale: 100, // 위젯 글자 크기(%), 이 기기에만 저장(동기화하지 않음)
      // 위젯 창 크기(이 기기에만 저장). W/H 는 사용자가 창 가장자리를 끌어 바꾼 크기(0 = 없음, 프리셋 사용)
      widgetWindowSize: "medium",
      widgetWindowW: 0,
      widgetWindowH: 0
    };
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) {
        return { ...defaults, ...JSON.parse(raw) };
      }
    } catch {
      // Ignore corrupt settings
    }
    return defaults;
  }

  function saveSettings(...keys) {
    try {
      const stored = loadSettings();
      for (const key of keys) stored[key] = settings[key];
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(stored));
    } catch {
      // Ignore
    }
  }

  function loadDirtyIds() {
    try {
      const raw = localStorage.getItem(DIRTY_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return new Set(arr);
      }
    } catch {
      // Ignore
    }
    return new Set();
  }

  function saveDirtyIds() {
    try {
      localStorage.setItem(DIRTY_KEY, JSON.stringify(Array.from(dirtyNoteIds)));
    } catch {
      // Ignore
    }
  }

  // ===== 마지막으로 릴레이를 끝까지 읽은 시각 =====
  // hello 에 실어 보내면, 다른 기기는 그 뒤에 바뀐 메모만 답한다(전체 재전송으로 ntfy 요청 한도를 넘지 않게).
  const SYNC_MARK_KEY = "mymemo_sync_mark_v1";
  const SYNC_MARK_MARGIN_MS = 10 * 60 * 1000; // 기기 간 시계 차이 여유
  const HELLO_MAX_AGE_MS = 10 * 60 * 1000;    // 릴레이에 몇 시간씩 남는 옛 hello 에는 답하지 않는다(기기 시계 차이 여유 포함)

  function readSyncMark() {
    try {
      const mark = JSON.parse(localStorage.getItem(SYNC_MARK_KEY));
      return mark && mark.key === normalizeSyncKey(settings.syncKey) ? Number(mark.at) || 0 : 0;
    } catch {
      return 0;
    }
  }

  function writeSyncMark(at) {
    try {
      localStorage.setItem(SYNC_MARK_KEY, JSON.stringify({ key: normalizeSyncKey(settings.syncKey), at }));
    } catch { /* 다음 연결 때 전체를 다시 받는다 */ }
  }

  function markNoteDirty(noteId) {
    if (!settings.syncKey) return;
    dirtyNoteIds.add(noteId);
    saveDirtyIds();
  }

  function clearNoteDirty(noteId) {
    if (dirtyNoteIds.delete(noteId)) {
      saveDirtyIds();
    }
  }

  function readStoredNotes() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw === null ? null : parseStoredState(raw).notes;
    } catch {
      showStorageWarning();
      return undefined;
    }
  }

  // 같은 기기의 다른 탭·위젯 창이 먼저 저장한 더 새 메모를 메모리로 가져온다.
  // (통째로 덮어쓰면 다른 탭이 방금 저장한 변경이 사라질 수 있다)
  function absorbNewerStoredNotes(storedNotes) {
    const changedIds = [];
    if (!storedNotes) return changedIds;
    for (const [id, stored] of Object.entries(storedNotes)) {
      if (!stored || typeof stored !== "object") continue;
      const cur = state.notes[id];
      if (!cur || (stored.updatedAt || 0) > (cur.updatedAt || 0)) {
        state.notes[id] = stored;
        changedIds.push(id);
      }
    }
    return changedIds;
  }

  function persistState({ broadcast = true, changedNoteId = null } = {}) {
    const stored = readStoredNotes();
    if (stored === undefined) return;
    const absorbedIds = absorbNewerStoredNotes(stored);
    saveStateRaw(state);
    if (absorbedIds.length > 0) {
      renderAll({ preserveActiveFocus: true, changedNoteIds: absorbedIds });
      syncPipContent();
    }
    if (broadcast) {
      broadcastLocalChange(changedNoteId);
    }
    if (changedNoteId && ui.activePip && ui.activePip.noteId === changedNoteId) {
      syncPipContent();
    }
  }

  // ===== Same-Device Cross-Tab / Widget Sync =====
  function applyStoredSettings() {
    const previous = settings;
    settings = loadSettings();
    applyTheme();
    applyDisplaySettings();
    applyWidgetFontScale();
    updateWidgetWindowSizeUI();
    if (settings.syncKey !== previous.syncKey || settings.relayUrl !== previous.relayUrl) {
      refreshSyncConnection();
    }
  }

  function initLocalBroadcast() {
    if ("BroadcastChannel" in window) {
      broadcastChannel = new BroadcastChannel(CHANNEL_NAME);
      broadcastChannel.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg || msg.from === state.deviceId + "_" + tabSessionId) return;
        if (msg.type === "state-updated") {
          reloadStateFromStorage();
        } else if (msg.type === "settings-updated") {
          applyStoredSettings();
        }
      };
    }

    window.addEventListener("storage", (ev) => {
      if (ev.key === STORAGE_KEY) {
        reloadStateFromStorage();
      } else if (ev.key?.startsWith(BODY_HEIGHT_KEY_PREFIX)) {
        applyStoredBodyHeight(ev.key.slice(BODY_HEIGHT_KEY_PREFIX.length));
      } else if (ev.key === SETTINGS_KEY) {
        applyStoredSettings();
      }
    });
  }

  const tabSessionId = randomId("tab");

  function broadcastLocalChange(noteId) {
    if (broadcastChannel) {
      broadcastChannel.postMessage({
        type: "state-updated",
        from: state.deviceId + "_" + tabSessionId,
        noteId
      });
    }
  }

  function broadcastSettingsChange() {
    if (broadcastChannel) {
      broadcastChannel.postMessage({
        type: "settings-updated",
        from: state.deviceId + "_" + tabSessionId
      });
    }
  }

  function reloadStateFromStorage() {
    const changedIds = absorbNewerStoredNotes(readStoredNotes());
    if (changedIds.length === 0) return;
    renderAll({ preserveActiveFocus: true, changedNoteIds: changedIds });
    syncPipContent();
  }

  // ===== Theme =====
  function getEffectiveTheme() {
    if (["light", "sepia", "dark"].includes(settings.theme)) return settings.theme;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  const displayControls = [["app-scale", "appScale"], ["app-font", "appFont"]];

  function applyDisplaySettings() {
    if (ui.widgetMode) return;
    for (const [id, key] of displayControls) {
      const select = byId(id);
      select.value = String(settings[key]);
      if (!select.value) select.value = "100";
    }
    document.documentElement.style.zoom = byId("app-scale").value + "%";
    document.documentElement.style.fontSize = byId("app-font").value + "%";
    requestAnimationFrame(() => {
      document.querySelectorAll("#workspace .note-body").forEach(body => {
        if (!body.nextElementSibling?.classList.contains("note-body-divider")) autoResizeTextarea(body);
      });
    });
  }

  function applyTheme() {
    const theme = getEffectiveTheme();
    document.documentElement.dataset.theme = theme;
    document.getElementById("theme-select").value = settings.theme;
    if (ui.activePip && ui.activePip.win && !ui.activePip.win.closed) {
      ui.activePip.win.document.documentElement.dataset.theme = theme;
    }
  }

  function changeTheme(event) {
    settings.theme = event.target.value;
    saveSettings("theme");
    applyTheme();
    broadcastSettingsChange();
  }

  // ===== Widget Font Size =====
  // 위젯(고정 메모·메모 한 장·항상 위에) 글자 크기. 100% = 기본(작은) 위젯 글씨.
  // 값은 settings(이 기기 localStorage)에만 두고, 같은 기기의 다른 탭·창에는 settings-updated 로 알린다.
  const WIDGET_FONT_STEPS = [80, 90, 100, 110, 120, 135, 150];
  let widgetFontPopoverEl = null;
  let widgetFontValueEl = null;
  let widgetFontBtnEl = null;
  let widgetFontMinusEl = null;
  let widgetFontPlusEl = null;

  function getWidgetFontScale() {
    const v = Number(settings.widgetFontScale);
    return WIDGET_FONT_STEPS.includes(v) ? v : 100;
  }

  function applyWidgetFontScale() {
    const pct = getWidgetFontScale();
    const value = String(pct / 100);
    document.documentElement.style.setProperty("--widget-font-scale", value);
    if (ui.activePip && ui.activePip.win && !ui.activePip.win.closed) {
      ui.activePip.win.document.documentElement.style.setProperty("--widget-font-scale", value);
    }
    // 글자 크기가 바뀌면 위젯 본문 칸 높이(줄 수 기준 상한)도 다시 맞춘다
    setTimeout(refreshWidgetBodyHeights, 0);
    updateFontScaleControls(widgetFontValueEl, widgetFontMinusEl, widgetFontPlusEl, pct);
    const pipUi = getPipSizeUi();
    if (pipUi) updateFontScaleControls(pipUi.value, pipUi.minus, pipUi.plus, pct);
  }

  function updateFontScaleControls(valueEl, minusEl, plusEl, pct) {
    if (valueEl) valueEl.textContent = `${pct}%`;
    if (minusEl) minusEl.disabled = pct <= WIDGET_FONT_STEPS[0];
    if (plusEl) plusEl.disabled = pct >= WIDGET_FONT_STEPS[WIDGET_FONT_STEPS.length - 1];
  }

  function changeWidgetFontScale(dir) {
    const idx = WIDGET_FONT_STEPS.indexOf(getWidgetFontScale());
    const next = WIDGET_FONT_STEPS[Math.min(WIDGET_FONT_STEPS.length - 1, Math.max(0, idx + dir))];
    if (next === getWidgetFontScale()) return;
    settings.widgetFontScale = next;
    saveSettings("widgetFontScale");
    applyWidgetFontScale();
    broadcastSettingsChange();
  }

  function setWidgetFontPopoverOpen(open) {
    if (!widgetFontPopoverEl) return;
    widgetFontPopoverEl.classList.toggle("hidden", !open);
    if (widgetFontBtnEl) {
      widgetFontBtnEl.setAttribute("aria-expanded", String(open));
      widgetFontBtnEl.classList.toggle("active", open);
    }
  }

  function isWidgetFontPopoverOpen() {
    return Boolean(widgetFontPopoverEl && !widgetFontPopoverEl.classList.contains("hidden"));
  }

  // ===== Widget Window Size =====
  // 브라우저가 허용하는 경우(설치 앱 창, 스크립트로 연 팝업 창, PiP)에만 창 크기를 바꿀 수 있다.
  // 고른 크기·직접 끌어 바꾼 크기는 settings(이 기기 localStorage)에만 둔다.
  const WIDGET_WINDOW_SIZES = {
    tiny: { w: 240, h: 200, label: "아주 작게" },
    small: { w: 280, h: 300, label: "작게" },
    medium: { w: 340, h: 520, label: "보통" },
    large: { w: 420, h: 640, label: "크게" }
  };
  const WIDGET_POPUP_NAME = "mymemo_pinned_widget";
  const WINDOW_RESIZE_FAIL_MSG = "이 창은 크기를 바꿀 수 없어요. 창 가장자리를 끌어서 조절해 주세요.";
  let widgetSizeButtons = [];
  // 스크립트로 resizeTo 를 부른 직후의 resize 이벤트는 "사용자가 끌어 바꾼 크기"로 저장하지 않는다.
  let programmaticResizeUntil = 0;
  let windowResizeSaveTimer = null;

  function getWidgetWindowSizeKey() {
    return Object.prototype.hasOwnProperty.call(WIDGET_WINDOW_SIZES, settings.widgetWindowSize)
      ? settings.widgetWindowSize
      : "medium";
  }

  function clampWindowDim(v, min, max) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(max, Math.max(min, n));
  }

  // 저장한 위젯 창 크기: 직접 끌어 바꾼 크기가 있으면 그것, 없으면 고른 프리셋.
  function getSavedWidgetWindowSize() {
    const w = clampWindowDim(settings.widgetWindowW, 220, 3000);
    const h = clampWindowDim(settings.widgetWindowH, 180, 3000);
    if (w && h) return { w, h };
    const preset = WIDGET_WINDOW_SIZES[getWidgetWindowSizeKey()];
    return { w: preset.w, h: preset.h };
  }

  function isScriptOpenedWidgetWindow() {
    try {
      return Boolean(window.opener) || window.name === WIDGET_POPUP_NAME;
    } catch {
      return window.name === WIDGET_POPUP_NAME;
    }
  }

  // 휴대폰·태블릿처럼 마우스 없이 터치만 되는 기기(홈 화면 앱은 늘 전체 화면이라 창 크기 개념이 없다)
  function isTouchOnlyDevice() {
    try {
      if (!window.matchMedia) return false;
      return window.matchMedia("(pointer: coarse)").matches && !window.matchMedia("(any-pointer: fine)").matches;
    } catch {
      return false;
    }
  }

  // "row" = 창 크기 버튼 줄, "hint" = 끌어서 바꾸라는 안내, "none" = 숨김(휴대폰 등)
  function getWindowSizeUiMode() {
    if (isTouchOnlyDevice()) return "none";
    if (ui.installedApp || isScriptOpenedWidgetWindow()) return "row";
    return "hint";
  }

  function canRememberWindowResize() {
    // 전체 보드(?app=board)에서 바뀐 크기는 저장하지 않는다(보드는 큰 창이 필요하므로)
    return Boolean(ui.widgetMode) && (ui.installedApp || isScriptOpenedWidgetWindow()) && !isTouchOnlyDevice();
  }

  function tryResizeWindow(win, w, h) {
    try {
      programmaticResizeUntil = Date.now() + 1500;
      win.resizeTo(w, h);
      return true;
    } catch {
      return false;
    }
  }

  // resizeTo 를 시도하고, 잠시 뒤 outerWidth/outerHeight 로 실제로 바뀌었는지 확인한다.
  function resizeWindowAndVerify(win, w, h, { toastOnFail = false } = {}) {
    let beforeW = 0;
    let beforeH = 0;
    try {
      beforeW = win.outerWidth;
      beforeH = win.outerHeight;
    } catch {
      // Ignore
    }
    const alreadyThere = Math.abs(beforeW - w) <= 2 && Math.abs(beforeH - h) <= 2;
    if (alreadyThere) return Promise.resolve(true);
    const called = tryResizeWindow(win, w, h);
    return new Promise((resolve) => {
      setTimeout(() => {
        let ok = false;
        try {
          const changed = Math.abs(win.outerWidth - beforeW) > 2 || Math.abs(win.outerHeight - beforeH) > 2;
          ok = called && changed;
        } catch {
          ok = false;
        }
        if (!ok && toastOnFail) showToast(WINDOW_RESIZE_FAIL_MSG);
        resolve(ok);
      }, 350);
    });
  }

  function chooseWidgetWindowSize(key) {
    const preset = WIDGET_WINDOW_SIZES[key];
    if (!preset) return;
    settings.widgetWindowSize = key;
    settings.widgetWindowW = 0;
    settings.widgetWindowH = 0;
    saveSettings("widgetWindowSize", "widgetWindowW", "widgetWindowH");
    broadcastSettingsChange();
    updateWidgetWindowSizeUI();

    // 열려 있는 "항상 위에"(PiP) 창도 사용자 동작 안에서 맞춰 본다(안 되면 조용히 넘어감)
    if (ui.activePip && ui.activePip.win && !ui.activePip.win.closed) {
      tryResizeWindow(ui.activePip.win, preset.w, preset.h);
    }
    resizeWindowAndVerify(window, preset.w, preset.h, { toastOnFail: true });
  }

  function updateWidgetWindowSizeUI() {
    const custom = clampWindowDim(settings.widgetWindowW, 220, 3000) && clampWindowDim(settings.widgetWindowH, 180, 3000);
    const key = getWidgetWindowSizeKey();
    const pipButtons = getPipSizeUi() ? getPipSizeUi().sizeButtons : [];
    for (const btn of [...widgetSizeButtons, ...pipButtons]) {
      const on = !custom && btn.dataset.size === key;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
    }
  }

  // 설치 앱·위젯 팝업 창에서 사용자가 창 가장자리를 끌어 바꾼 크기를 기억한다(디바운스).
  function initWindowResizeMemory() {
    if (!canRememberWindowResize()) return;
    // 창이 막 열리며 생기는 resize 는 사용자가 끈 것이 아니므로 잠깐 무시
    programmaticResizeUntil = Math.max(programmaticResizeUntil, Date.now() + 1500);
    window.addEventListener("resize", () => {
      clearTimeout(windowResizeSaveTimer);
      windowResizeSaveTimer = setTimeout(() => {
        if (Date.now() < programmaticResizeUntil) return;
        const w = window.outerWidth;
        const h = window.outerHeight;
        if (!w || !h) return;
        // 최대화·전체 화면은 위젯 크기로 기억하지 않는다
        if (window.screen && w >= window.screen.availWidth - 8 && h >= window.screen.availHeight - 8) return;
        const preset = WIDGET_WINDOW_SIZES[getWidgetWindowSizeKey()];
        if (Math.abs(w - preset.w) <= 2 && Math.abs(h - preset.h) <= 2) return;
        if (w === settings.widgetWindowW && h === settings.widgetWindowH) return;
        settings.widgetWindowW = w;
        settings.widgetWindowH = h;
        saveSettings("widgetWindowW", "widgetWindowH");
        broadcastSettingsChange();
        updateWidgetWindowSizeUI();
      }, 600);
    });
  }

  // 설치 앱을 위젯 화면으로 열었을 때 저장한 크기로 한 번 맞춰 본다(안 되면 조용히 넘어감).
  function applySavedWidgetWindowSizeOnLaunch() {
    if (!ui.widgetMode || !ui.installedApp || isTouchOnlyDevice()) return;
    const { w, h } = getSavedWidgetWindowSize();
    resizeWindowAndVerify(window, w, h);
  }

  // ===== Note Operations =====
  function getMaxZ() {
    let maxZ = 1;
    for (const note of Object.values(state.notes)) {
      if (!note.deleted && typeof note.z === "number" && note.z > maxZ) {
        maxZ = note.z;
      }
    }
    return maxZ;
  }

  function getActiveNotes() {
    return Object.values(state.notes).filter((n) => n && !n.deleted);
  }

  function isNarrowScreen() {
    return Boolean(narrowMedia && narrowMedia.matches);
  }

  // 자유 보드에서 다른 카드와 겹치지 않는 첫 빈자리(위→아래, 왼→오른쪽)를 찾는다.
  function findFreeBoardSpot(w, h) {
    const workspace = document.getElementById("workspace");
    const useWorkspace = workspace && settings.viewMode === "board" && !isNarrowScreen() && workspace.clientWidth > 0;
    const availW = Math.max(w + 56, useWorkspace ? workspace.clientWidth - 24 : 1200);
    const gap = 16;
    const step = 24;
    const rects = getActiveNotes().map((n) => ({ x: n.x || 28, y: n.y || 28, w: n.w || 276, h: n.h || 244 }));
    const maxY = rects.reduce((m, r) => Math.max(m, r.y + r.h + gap), 28);
    const overlaps = (x, y) =>
      rects.some((r) => x < r.x + r.w + gap && x + w + gap > r.x && y < r.y + r.h + gap && y + h + gap > r.y);
    for (let y = 28; y <= maxY; y += step) {
      for (let x = 28; x + w <= availW; x += step) {
        if (!overlaps(x, y)) return { x, y };
      }
    }
    return { x: 28, y: maxY };
  }

  function createNote(overrides = {}) {
    const activeCount = getActiveNotes().length;
    const now = Date.now();
    const id = randomId("n");
    const spot = typeof overrides.x === "number" && typeof overrides.y === "number" ? { x: overrides.x, y: overrides.y } : findFreeBoardSpot(276, 244);
    const note = {
      id,
      title: "",
      body: "",
      items: [],
      color: COLORS[activeCount % COLORS.length],
      pinned: false,
      x: spot.x,
      y: spot.y,
      w: 276,
      h: 244,
      z: getMaxZ() + 1,
      createdAt: now,
      updatedAt: now,
      deleted: false,
      ...overrides
    };

    if (!ui.widgetMode) {
      page = note.items.length ? "tasks" : "notes";
      selection[page] = id;
    }
    state.notes[id] = note;
    persistState({ changedNoteId: id });
    scheduleNotePush(id, 400);
    renderAll();

    // Focus the newly created note body
    requestAnimationFrame(() => {
      const card = document.querySelector(`.note-card[data-id="${id}"]`);
      if (card) {
        const input = card.querySelector(".note-body") || card.querySelector(".check-text") || card.querySelector(".note-title");
        input?.focus();
      }
    });
    return note;
  }

  function updateNote(id, patch, { rerender = false, debounceMs = 800 } = {}) {
    const note = state.notes[id];
    if (!note) return;
    // 편집하던 중에 다른 기기에서 이 메모가 삭제됐다면, 나중에 한 편집(더 최근)이 이기도록
    // 삭제를 풀어 준다. 그대로 두면 입력한 글이 삭제된 메모에만 저장돼 화면에서 사라진다.
    const restored = Boolean(note.deleted);
    Object.assign(note, patch, { updatedAt: Date.now(), deleted: false });
    persistState({ changedNoteId: id });
    scheduleNotePush(id, debounceMs);
    if (restored) {
      showToast("다른 기기에서 삭제된 메모였지만, 방금 편집한 내용을 살려 두었습니다.");
    }
    if (rerender) {
      renderAll();
    } else {
      // PiP 창에서 고친 경우 본 창의 같은 카드도 맞춰 둔다(입력 중인 칸은 건드리지 않음)
      document.querySelectorAll(`.note-card[data-id="${id}"]`).forEach((card) => {
        syncCardFields(card, note, document.activeElement);
      });
      updateNoteCount();
      updateNoteFooterTimestamp(id);
    }
  }

  function deleteNote(id) {
    const note = state.notes[id];
    if (!note || note.deleted) return;
    note.deleted = true;
    note.updatedAt = Math.max(Date.now(), (note.updatedAt || 0) + 1);
    persistState({ changedNoteId: id });
    scheduleNotePush(id, 200);
    renderAll();

    if (ui.activePip && ui.activePip.noteId === id) {
      closePipWindow();
    }

    showToast("휴지통으로 옮겼습니다.", {
      actionLabel: "되돌리기",
      onAction: () => restoreNote(id)
    });
  }

  function restoreNote(id) {
    absorbNewerStoredNotes(readStoredNotes());
    const note = state.notes[id];
    if (!note?.deleted || note.missingContent) return;
    note.deleted = false;
    note.updatedAt = Math.max(Date.now(), (note.updatedAt || 0) + 1);
    persistState({ changedNoteId: id });
    scheduleNotePush(id, 200);
    renderAll();
    showToast("복원했습니다.");
  }

  function renderTrash() {
    const list = byId("trash-list");
    const deleted = Object.values(state.notes).filter(n => n.deleted)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    list.replaceChildren();
    for (const note of deleted) {
      const row = document.createElement("div");
      row.className = "trash-row";
      const label = document.createElement("span");
      label.textContent = note.title || note.body || note.items?.[0]?.text || "제목 없음";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-soft";
      button.disabled = Boolean(note.missingContent);
      button.textContent = note.missingContent ? "원본 없음" : "복원";
      button.onclick = () => restoreNote(note.id);
      row.append(label, button);
      list.append(row);
    }
    if (!deleted.length) list.textContent = "휴지통이 비어 있습니다.";
  }

  function duplicateNote(id) {
    const src = state.notes[id];
    if (!src || src.deleted) return;
    createNote({
      title: src.title ? `${src.title} (복사)` : "",
      body: src.body,
      items: normalizeChecklistIndents(
        (src.items || []).map((it) => ({ id: randomId("c"), text: it.text, done: it.done, indent: it.indent, collapsed: it.collapsed }))
      ),
      color: src.color,
      pinned: false,
      x: (src.x || 28) + 28,
      y: (src.y || 28) + 28,
      w: src.w || 276,
      h: src.h || 244
    });
    showToast("포스트잇을 복제했습니다.");
  }


  function mergeNotesList(incomingList) {
    let changed = false;
    let addedCount = 0;
    let updatedCount = 0;
    const changedIds = [];

    for (const raw of incomingList) {
      if (!raw || typeof raw !== "object" || !raw.id) continue;
      const existing = state.notes[raw.id];
      const markerOnly = raw.deleted && (raw.missingContent || !("body" in raw || "items" in raw || "title" in raw));
      const normalized = markerOnly && existing && !existing.missingContent
        ? { ...existing, updatedAt: raw.updatedAt, deleted: true }
        : normalizeIncomingNote(raw);
      if (markerOnly && (!existing || existing.missingContent)) normalized.missingContent = true;
      if (!existing) {
        state.notes[normalized.id] = normalized;
        changed = true;
        changedIds.push(normalized.id);
        if (!normalized.deleted) addedCount++;
      } else if (normalized.updatedAt > (existing.updatedAt || 0) ||
          (existing.missingContent && normalized.deleted && !markerOnly && normalized.updatedAt === existing.updatedAt)) {
        state.notes[normalized.id] = normalized;
        changed = true;
        changedIds.push(normalized.id);
        updatedCount++;
      }
    }

    if (changed) {
      persistState({ broadcast: true });
      renderAll({ preserveActiveFocus: true, changedNoteIds: changedIds });
      syncPipContent();
    }
    return { changed, addedCount, updatedCount };
  }

  function normalizeIncomingNote(raw) {
    return {
      id: String(raw.id),
      title: typeof raw.title === "string" ? raw.title : "",
      body: typeof raw.body === "string" ? raw.body : "",
      items: Array.isArray(raw.items)
        ? normalizeChecklistIndents(
            raw.items.map((it) => ({
              id: String(it.id || randomId("c")),
              text: typeof it.text === "string" ? it.text : "",
              done: Boolean(it.done),
              indent: it.indent,
              collapsed: it.collapsed
            }))
          )
        : [],
      color: COLORS.includes(raw.color) ? raw.color : "yellow",
      pinned: Boolean(raw.pinned),
      x: typeof raw.x === "number" && Number.isFinite(raw.x) ? Math.max(12, raw.x) : 28,
      y: typeof raw.y === "number" && Number.isFinite(raw.y) ? Math.max(12, raw.y) : 28,
      w: typeof raw.w === "number" && Number.isFinite(raw.w) ? Math.max(220, raw.w) : 276,
      h: typeof raw.h === "number" && Number.isFinite(raw.h) ? Math.max(190, raw.h) : 244,
      z: typeof raw.z === "number" && Number.isFinite(raw.z) ? raw.z : 1,
      createdAt: typeof raw.createdAt === "number" ? raw.createdAt : Date.now(),
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
      deleted: Boolean(raw.deleted)
    };
  }

  // ===== E2EE Crypto (Web Crypto API) =====
  async function deriveSyncCredentials(rawKey) {
    const normalized = normalizeSyncKey(rawKey);
    const enc = new TextEncoder();
    const digest = await crypto.subtle.digest("SHA-256", enc.encode("my-memo-room-topic-v1:" + normalized));
    const topicHex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 28);
    const topic = "mmv1_" + topicHex;

    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      enc.encode(normalized),
      "PBKDF2",
      false,
      ["deriveKey"]
    );

    const aesKey = await crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: enc.encode("my-memo-e2ee-salt-v1:" + topicHex),
        iterations: 100000,
        hash: "SHA-256"
      },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );

    return { normalized, topic, aesKey };
  }

  async function encryptPayload(aesKey, text) {
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const plainBytes = new TextEncoder().encode(text);
    const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plainBytes);
    return `v1.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(cipherBuf))}`;
  }

  async function decryptPayload(aesKey, encoded) {
    if (typeof encoded !== "string" || !encoded.startsWith("v1.")) return null;
    const parts = encoded.split(".");
    if (parts.length !== 3) return null;
    const iv = base64UrlToBytes(parts[1]);
    const cipherBytes = base64UrlToBytes(parts[2]);
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, cipherBytes);
    return new TextDecoder().decode(plainBuf);
  }

  // ===== Cloud Relay Sync Engine (ntfy.sh / custom ntfy) =====
  function setSyncStatus(status, labelOverride = null) {
    ui.syncStatus = status;
    const pill = document.getElementById("sync-status-btn");
    const label = document.getElementById("sync-label");
    if (pill) pill.dataset.state = status;

    const labels = {
      local: "로컬 저장",
      syncing: "동기화 중...",
      connected: "실시간 동기화",
      offline: "오프라인",
      error: "동기화 재시도"
    };
    if (label) label.textContent = labelOverride || labels[status] || "로컬 저장";

    const widgetDot = document.getElementById("widget-sync-dot");
    if (widgetDot) {
      widgetDot.dataset.state = status;
      widgetDot.title = labelOverride || labels[status] || "";
    }

    updateSyncModalUI();
  }

  function closeEventSource() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  }

  async function refreshSyncConnection({ isNewJoin = false } = {}) {
    closeEventSource();
    syncCreds = null;

    if (!settings.syncKey) {
      setSyncStatus("local");
      return;
    }

    if (!hasWebCrypto()) {
      setSyncStatus("error", "HTTPS 필요");
      return;
    }

    if (!navigator.onLine) {
      setSyncStatus("offline");
      return;
    }

    setSyncStatus("syncing");
    try {
      syncCreds = await deriveSyncCredentials(settings.syncKey);
    } catch {
      setSyncStatus("error");
      return;
    }

    // 1. Poll recent cached messages from relay
    // (poll 이 기록을 갱신하므로, hello 에 실을 ‘지난번 동기화 시각’은 그 전에 읽어 둔다)
    const previousMark = readSyncMark();
    await pollRelayMessages(true);

    // 2. Open live SSE stream
    openRelayStream();

    // 3. Flush dirty notes or push initial snapshot on new join (if we have local notes)
    if (isNewJoin && Object.keys(state.notes).length > 0) {
      await pushFullSnapshot();
    } else if (dirtyNoteIds.size > 0) {
      await flushDirtyNotes();
    }

    // 4. Ask any currently online peer to share newer state
    enqueueRelayEnvelope({
      type: "hello",
      from: state.deviceId,
      ts: Date.now(),
      since: previousMark ? previousMark - SYNC_MARK_MARGIN_MS : 0
    });

    // 5. 오프라인일 때 저장한 Google 앱 설정도 다시 연결되면 보낸다(받는 쪽이 최신 여부를 판단).
    pushDriveConfig();
  }

  let sseFailures = 0;

  function openRelayStream() {
    if (!syncCreds) return;
    closeEventSource();

    const relay = sanitizeRelayUrl(settings.relayUrl);
    const sseUrl = `${relay}/${syncCreds.topic}/sse?since=all`;

    try {
      const es = new EventSource(sseUrl);
      eventSource = es;

      es.onopen = () => {
        sseFailures = 0;
        ui.lastSyncAt = Date.now();
        setSyncStatus("connected");
        if (dirtyNoteIds.size > 0) flushDirtyNotes();
      };

      es.onmessage = (ev) => {
        if (!ev.data) return;
        try {
          const data = JSON.parse(ev.data);
          if (data && data.event === "message" && data.message) {
            handleIncomingRelayRaw(data.message, data.id);
          }
        } catch {
          // Ignore keepalive or malformed frame
        }
      };

      es.onerror = () => {
        if (!navigator.onLine) {
          setSyncStatus("offline");
          return;
        }
        closeEventSource();
        // 요청 한도에 걸린 동안에는 4초마다 다시 붙지 않는다(그 요청이 한도를 계속 소진한다).
        // 한도 재시도 타이머가 끝나면 poll 뒤 실시간 연결을 다시 연다.
        if (relayRetryTimer) return;
        // 연결이 계속 안 되면(서버가 이 인터넷 주소를 잠시 막은 경우 등) 4초 → 8초 … 최대 5분 간격으로 늦춘다.
        const delay = Math.min(4000 * 2 ** sseFailures, 5 * 60 * 1000);
        sseFailures++;
        setSyncStatus("error", delay >= 60000 ? `연결 안 됨 · ${Math.round(delay / 60000)}분 뒤 재시도` : "재연결 중...");
        reconnectTimer = setTimeout(() => {
          if (syncCreds && navigator.onLine) {
            pollRelayMessages().finally(() => openRelayStream());
          }
        }, delay);
      };
    } catch {
      setSyncStatus("error");
    }
  }

  async function pollRelayMessages(atStartup = false) {
    if (!syncCreds || !navigator.onLine) return;
    const relay = sanitizeRelayUrl(settings.relayUrl);
    // 지난번에 끝까지 읽었으면 그 뒤(여유 10분)만 받는다. 캐시에 쌓인 큰 조각들을 매번 다 받지 않도록.
    const mark = readSyncMark();
    const since = mark ? Math.floor((mark - SYNC_MARK_MARGIN_MS) / 1000) : "all";
    const url = `${relay}/${syncCreds.topic}/json?poll=1&since=${since}`;
    const startedAt = Date.now();

    try {
      const res = await fetch(url, { method: "GET", cache: "no-store", referrerPolicy: "no-referrer" });
      if (res.status === 429) throw relayLimitError(res);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const lines = text.split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (obj && obj.event === "message" && obj.message) {
            await handleIncomingRelayRaw(obj.message, obj.id, atStartup);
          }
        } catch {
          // Ignore single malformed line
        }
      }
      writeSyncMark(startedAt);
      ui.lastSyncAt = Date.now();
      setSyncStatus("connected");
    } catch (error) {
      reportRelayFailure(error);
    }
  }

  // ===== 릴레이 요청 한도(HTTP 429) =====
  // ntfy.sh 는 인터넷 주소마다 요청 수와 하루 메시지 수를 제한한다. 같은 와이파이의 기기들은 한도를 함께 쓴다.
  let relayRetryTimer = null;

  function relayLimitError(res) {
    const error = new Error("relay limit");
    error.limited = true;
    const wait = Number(res.headers.get("Retry-After"));
    error.retryMs = Math.min(Math.max(Number.isFinite(wait) && wait > 0 ? wait * 1000 : 60000, 15000), 30 * 60 * 1000);
    return error;
  }

  let lastRelayFailure = "";
  let lastRelayError = null;

  function describeError(error) {
    return error ? `${error.name || "Error"}: ${error.message || ""}`.trim() : "알 수 없음";
  }

  // ‘지금 동기화’가 응답 없이 실패했을 때: 단계별로 요청을 보내 어느 요청이 끊기는지 가린다.
  async function probe(label, url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const started = Date.now();
    try {
      const res = await fetch(url, { cache: "no-store", referrerPolicy: "no-referrer", ...options, signal: controller.signal });
      const body = await res.text();
      return { ok: res.ok, text: `${label} ${res.status}(${Math.round(body.length / 1024)}KB, ${((Date.now() - started) / 1000).toFixed(1)}초)` };
    } catch (error) {
      return { ok: false, text: `${label} 실패(${describeError(error)}, ${((Date.now() - started) / 1000).toFixed(1)}초)` };
    } finally {
      clearTimeout(timer);
    }
  }

  async function diagnoseRelay() {
    const relay = sanitizeRelayUrl(settings.relayUrl);
    const host = (() => { try { return new URL(relay).host; } catch { return relay; } })();
    const health = await probe("서버", `${relay}/v1/health`);
    if (!health.ok && health.text.includes("실패")) {
      return `이 기기에서 ${host}에 접속할 수 없습니다. 와이파이와 휴대폰 데이터 모두 안 되면 서버 장애이거나 통신망에서 막힌 것입니다. 브라우저 주소창에 ${relay}/v1/health 를 열어 확인해 주세요. [${health.text}]`;
    }
    if (!syncCreds) return `[${health.text}] 동기화 코드가 연결되어 있지 않습니다.`;
    const topicUrl = `${relay}/${syncCreds.topic}`;
    const results = [health.text];
    results.push((await probe("짧은 받기", `${topicUrl}/json?poll=1&since=1m`)).text);
    results.push((await probe("전체 받기", `${topicUrl}/json?poll=1&since=all`)).text);
    results.push((await probe("보내기", `${relay}/${syncCreds.topic}_probe`, { method: "POST", body: "probe" })).text);
    results.push((await probe("보내기(GET)", `${relay}/${syncCreds.topic}_probe/publish?message=probe`)).text);
    try {
      const marker = `probe-${Date.now()}`;
      await publishNoCors(`${relay}/${syncCreds.topic}_probe`, marker, true);
      results.push("응답 안 읽고 보내기 도착함");
    } catch (error) {
      results.push(`응답 안 읽고 보내기 ${error.message === "보낸 메시지가 서버에 도착하지 않았습니다" ? "도착 안 함" : `실패(${describeError(error)})`}`);
    }
    try {
      await publishViaFrame(`${relay}/${syncCreds.topic}_probe`, `probe-frame-${Date.now()}`, true);
      results.push("페이지처럼 열어 보내기 도착함");
    } catch (error) {
      results.push(`페이지처럼 열어 보내기 ${error.message === "보낸 메시지가 서버에 도착하지 않았습니다" ? "도착 안 함" : `실패(${describeError(error)})`}`);
    }
    // 사람이 브라우저로 확인할 수 있도록 고정된 시험 채널에도 네 방식으로 한 번씩 보낸다(내용은 방식 이름과 시각뿐).
    const testTopic = `${relay}/mymemo_test_0002`;
    const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, "");
    await fetch(testTopic, { method: "POST", body: `app-post-${stamp}`, referrerPolicy: "no-referrer" }).catch(() => {});
    await fetch(`${testTopic}/publish?message=app-get-${stamp}`, { cache: "no-store", referrerPolicy: "no-referrer" }).catch(() => {});
    await fetch(`${testTopic}/publish?message=app-nocors-${stamp}`, { mode: "no-cors", cache: "no-store", referrerPolicy: "no-referrer" }).catch(() => {});
    await publishViaFrame(testTopic, `app-frame-${stamp}`, false).catch(() => {});
    results.push(`시험 채널 표시 ${stamp}`);
    results.push(`현재 보내기 방식 ${publishMode}`);
    return `동기화 진단: ${results.join(" · ")} · 마지막 오류: ${describeError(lastRelayError)}`;
  }

  function reportRelayFailure(error) {
    lastRelayError = error || null;
    lastRelayFailure = !navigator.onLine
      ? "인터넷에 연결되어 있지 않습니다."
      : error?.limited
        ? `동기화 서버(ntfy.sh)의 요청 한도를 넘었습니다. ${Math.ceil(error.retryMs / 60000)}분 뒤 자동으로 다시 시도합니다.`
        : error?.message?.startsWith("HTTP")
          ? `동기화 서버가 요청을 거절했습니다. (${error.message})`
          : "동기화 서버(ntfy.sh)에서 응답이 없습니다. 같은 와이파이의 다른 기기도 안 되면, 서버가 요청이 많았던 이 인터넷 주소를 잠시(1~4시간) 막은 것일 수 있습니다. 휴대폰 데이터(LTE)로 바꿔 확인해 보세요.";
    if (!navigator.onLine) {
      setSyncStatus("offline");
      return;
    }
    if (!error?.limited) {
      setSyncStatus("error");
      return;
    }
    const minutes = Math.ceil(error.retryMs / 60000);
    setSyncStatus("error", `요청 한도 초과 · ${minutes}분 뒤 재시도`);
    if (relayRetryTimer) return;
    relayRetryTimer = setTimeout(() => {
      relayRetryTimer = null;
      if (!syncCreds || !navigator.onLine) return;
      pollRelayMessages().finally(() => {
        if (dirtyNoteIds.size > 0) flushDirtyNotes();
        if (!eventSource || eventSource.readyState === EventSource.CLOSED) openRelayStream();
      });
    }, error.retryMs);
  }

  async function handleIncomingRelayRaw(rawMessage, relayMsgId, atStartup = false) {
    if (!syncCreds) return;
    if (relayMsgId && seenRelayIds.has(relayMsgId)) return;
    if (relayMsgId) {
      seenRelayIds.add(relayMsgId);
      if (seenRelayIds.size > 1500) {
        const first = seenRelayIds.values().next().value;
        seenRelayIds.delete(first);
      }
    }

    let decrypted;
    try {
      decrypted = await decryptPayload(syncCreds.aesKey, rawMessage.trim());
    } catch {
      // Wrong key or corrupted payload — safely ignore
      return;
    }
    if (!decrypted) return;

    let envelope;
    try {
      envelope = JSON.parse(decrypted);
    } catch {
      return;
    }
    if (!envelope || typeof envelope !== "object") return;
    if (envelope.from === state.deviceId) return;

    if (envelope.type === "chunk") {
      handleIncomingChunk(envelope);
      return;
    }

    processSyncEnvelope(envelope, atStartup);
  }

  function handleIncomingChunk(env) {
    const { mid, idx, total, data } = env;
    if (!mid || typeof idx !== "number" || typeof total !== "number" || total <= 0 || total > 80) return;

    // Cleanup stale buffers (> 5 min)
    const now = Date.now();
    for (const [k, v] of chunkBuffers.entries()) {
      if (now - v.createdAt > 5 * 60 * 1000) chunkBuffers.delete(k);
    }

    let entry = chunkBuffers.get(mid);
    if (!entry) {
      entry = { parts: new Array(total), received: 0, total, createdAt: now };
      chunkBuffers.set(mid, entry);
    }
    if (entry.parts[idx] === undefined) {
      entry.parts[idx] = data;
      entry.received++;
    }

    if (entry.received === entry.total) {
      chunkBuffers.delete(mid);
      try {
        const bytes = base64UrlToBytes(entry.parts.join(""));
        (env.z ? gunzipBytes(bytes) : Promise.resolve(bytes)).then((plain) => {
          const inner = JSON.parse(new TextDecoder().decode(plain));
          if (inner && inner.from !== state.deviceId) processSyncEnvelope(inner);
        }).catch(() => { /* 깨진 조각 묶음은 무시 */ });
      } catch {
        // Ignore broken reassembly
      }
    }
  }

  function processSyncEnvelope(env, atStartup = false) {
    ui.lastSyncAt = Date.now();

    if (env.type === "note" && env.note) {
      mergeNotesList([env.note]);
      updateSyncModalUI();
    } else if (env.type === "snapshot" && Array.isArray(env.notes)) {
      mergeNotesList(env.notes);
      updateSyncModalUI();
    } else if (env.type === "drive-config") {
      applyIncomingDriveConfig(env);
    } else if (env.type === "hello" && env.from) {
      // 방금 연결한 기기에만 답한다. 릴레이 캐시에 몇 시간씩 남는 옛 hello 에 답하면
      // 앱을 열 때마다 모든 기기가 전체 메모를 다시 보내 요청 한도를 넘긴다.
      // 앱을 열 때 처음 읽어 온 캐시 속 hello 는 지난 연결이다(그 기기가 지금 열려 있으면 우리 hello 에 답한다).
      // 실행 중에는 seenRelayIds 가 이미 본 메시지를 걸러 주므로, 재연결 poll 에서 새로 보이는 hello 에는 답한다.
      if (atStartup) return;
      const sentAt = Number(env.ts) || 0;
      if (Math.abs(Date.now() - sentAt) > HELLO_MAX_AGE_MS) return;
      const prev = lastPeerReplyAt.get(env.from) || 0;
      if (Date.now() - prev > 12000) {
        lastPeerReplyAt.set(env.from, Date.now());
        // 상대가 마지막으로 동기화한 뒤에 바뀐 메모만 보낸다(since 가 없으면 전체).
        const since = Number(env.since) || 0;
        const changed = Object.values(state.notes).filter(n => !since || (n.updatedAt || 0) > since);
        if (changed.length > 0) {
          pushFullSnapshot(changed);
        } else {
          pushDriveConfig();
        }
      }
    }
  }

  function scheduleNotePush(noteId, delayMs = 800) {
    if (!settings.syncKey) return;
    markNoteDirty(noteId);

    const existingTimer = debouncePushTimers.get(noteId);
    if (existingTimer) clearTimeout(existingTimer);

    const timer = setTimeout(() => {
      debouncePushTimers.delete(noteId);
      pushSingleNote(noteId);
    }, delayMs);
    debouncePushTimers.set(noteId, timer);
  }

  async function pushSingleNote(noteId) {
    if (!syncCreds || !navigator.onLine) {
      if (settings.syncKey && !navigator.onLine) setSyncStatus("offline");
      return;
    }
    const note = state.notes[noteId];
    if (!note) {
      clearNoteDirty(noteId);
      return;
    }

    const sentNote = JSON.parse(JSON.stringify(note));
    const ok = await enqueueRelayEnvelope({
      type: "note",
      from: state.deviceId,
      note: sentNote
    });
    if (ok) {
      if (JSON.stringify(state.notes[noteId]) === JSON.stringify(sentNote)) clearNoteDirty(noteId);
      ui.lastSyncAt = Date.now();
      setSyncStatus("connected");
    }
  }

  async function flushDirtyNotes() {
    if (!syncCreds || !navigator.onLine) return;
    const ids = Array.from(dirtyNoteIds);
    for (const id of ids) {
      await pushSingleNote(id);
    }
  }

  async function pushFullSnapshot(subset = null) {
    if (!syncCreds || !navigator.onLine) {
      if (settings.syncKey && !navigator.onLine) setSyncStatus("offline");
      return false;
    }
    setSyncStatus("syncing");
    const allNotes = JSON.parse(JSON.stringify(subset || Object.values(state.notes)));

    // 받는 쪽은 chunk 80개(약 84KB)를 넘는 메시지를 버리므로, 메모가 많아도 전달되도록
    // 휴지통의 내용까지 포함해 스냅샷을 여러 묶음으로 나눈다.
    const encoder = new TextEncoder();
    const batches = [];
    let batch = [];
    let batchBytes = 0;
    for (const note of allNotes) {
      const size = encoder.encode(JSON.stringify(note)).length;
      if (batch.length > 0 && batchBytes + size > SNAPSHOT_BATCH_BYTES) {
        batches.push(batch);
        batch = [];
        batchBytes = 0;
      }
      batch.push(note);
      batchBytes += size;
    }
    if (batch.length > 0) batches.push(batch);

    let ok = true;
    for (const part of batches) {
      const sent = await enqueueRelayEnvelope({
        type: "snapshot",
        from: state.deviceId,
        notes: part
      });
      if (!sent) {
        ok = false;
        break;
      }
      for (const original of part) {
        if (JSON.stringify(state.notes[original.id]) === JSON.stringify(original)) clearNoteDirty(original.id);
      }
    }
    if (ok) {
      await pushDriveConfig();
      ui.lastSyncAt = Date.now();
      setSyncStatus("connected");
    }
    return ok;
  }

  // ===== Google 앱 설정(OAuth 클라이언트 ID·Picker API 키) 동기화 =====
  // drive-upload.js 가 ‘설정 저장’ 또는 Google 연결 성공 때 형식을 검사한 값을 localStorage 에 저장하고
  // "drive-config-saved" 를 알린다.
  // 메모와 같은 종단간 암호화 채널로 보내며, 받은 쪽은 저장 시각이 더 최근일 때만 덮어쓴다.
  const DRIVE_CONFIG_KEYS = { client: "drive-public-client", key: "drive-public-picker-key", updatedAt: "drive-public-updated" };
  const DRIVE_CLIENT_RE = /^\d+-[\w-]+\.apps\.googleusercontent\.com$/;
  const DRIVE_KEY_RE = /^[A-Za-z0-9_-]{20,100}$/;

  function readDriveConfig() {
    try {
      return {
        client: localStorage.getItem(DRIVE_CONFIG_KEYS.client) || "",
        key: localStorage.getItem(DRIVE_CONFIG_KEYS.key) || "",
        updatedAt: Number(localStorage.getItem(DRIVE_CONFIG_KEYS.updatedAt)) || 0
      };
    } catch {
      return { client: "", key: "", updatedAt: 0 };
    }
  }

  async function pushDriveConfig() {
    if (!syncCreds || !navigator.onLine) return false;
    const config = readDriveConfig();
    if (!DRIVE_CLIENT_RE.test(config.client) || !DRIVE_KEY_RE.test(config.key)) return false;
    return enqueueRelayEnvelope({ type: "drive-config", from: state.deviceId, ...config });
  }

  function applyIncomingDriveConfig(env) {
    const client = typeof env.client === "string" ? env.client.trim() : "";
    const key = typeof env.key === "string" ? env.key.trim() : "";
    const updatedAt = Number(env.updatedAt) || 0;
    if (!DRIVE_CLIENT_RE.test(client) || !DRIVE_KEY_RE.test(key) || updatedAt > Date.now() + 86400000) return;
    const local = readDriveConfig();
    if (local.client === client && local.key === key) return;
    const localEmpty = !local.client || !local.key;
    if (!localEmpty && updatedAt <= local.updatedAt) return;
    try {
      localStorage.setItem(DRIVE_CONFIG_KEYS.client, client);
      localStorage.setItem(DRIVE_CONFIG_KEYS.key, key);
      localStorage.setItem(DRIVE_CONFIG_KEYS.updatedAt, String(updatedAt));
    } catch {
      return;
    }
    document.dispatchEvent(new CustomEvent("drive-config-received"));
    showToast("다른 기기의 Google 앱 설정을 받았습니다.");
  }

  document.addEventListener("drive-config-saved", () => { pushDriveConfig(); });

  function enqueueRelayEnvelope(envelope) {
    const task = pushQueue.then(() => sendRelayEnvelope(envelope));
    pushQueue = task.catch(() => {});
    return task;
  }

  async function gzipBytes(bytes) {
    if (!("CompressionStream" in window) || !("DecompressionStream" in window)) return null;
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      return null;
    }
  }

  async function gunzipBytes(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // 일부 환경(iOS Safari 등)에서 ntfy.sh 로 ‘보내기’ 요청만 응답 없이 끊긴다(2026-12 사용자 진단: 받기 200, POST·GET 보내기 Load failed).
  // 순서: POST → GET /<주제>/publish?message=… → 응답을 읽지 않는 no-cors GET.
  // no-cors 는 결과를 알 수 없으므로, 처음 쓸 때 받기(poll)로 그 메시지가 실제로 도착했는지 확인한 뒤에만 계속 쓴다.
  // 메시지는 이미 base64url 암호문이고 4096바이트보다 작다.
  // 동기화 요청에는 어느 페이지에서 왔는지(Referer)를 붙이지 않는다. 주소창 보내기는 되는데 앱 보내기만 막히는 환경 대응이자 개인정보 보호.
  let publishMode = "post"; // "post" | "get" | "nocors"

  async function messageArrived(topicUrl, body, sentAtSec) {
    // 서버가 여러 대로 나뉘어 있으면 보낸 메시지가 받기에 늦게 보일 수 있어 약 15초까지 기다린다.
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      try {
        const res = await fetch(`${topicUrl}/json?poll=1&since=${sentAtSec - 5}`, { cache: "no-store", referrerPolicy: "no-referrer" });
        const text = await res.text();
        if (text.split("\n").some((line) => { try { return JSON.parse(line).message === body; } catch { return false; } })) return true;
      } catch { /* 다음 시도 */ }
    }
    return false;
  }

  async function publishNoCors(postUrl, body, verify) {
    const sentAtSec = Math.floor(Date.now() / 1000);
    await fetch(`${postUrl}/publish?message=${encodeURIComponent(body)}`, { method: "GET", mode: "no-cors", cache: "no-store", referrerPolicy: "no-referrer" });
    if (verify && !(await messageArrived(postUrl, body, sentAtSec))) {
      throw new Error("보낸 메시지가 서버에 도착하지 않았습니다");
    }
    return new Response("{}", { status: 200 });
  }

  // 주소창으로 연 보내기 주소는 성공하는데 fetch 는 모두 막히는 환경(2026-12-21 사용자 확인)을 위해,
  // 숨은 iframe 으로 그 주소를 ‘페이지처럼’ 연다. 결과는 읽을 수 없으므로 처음에는 받기로 도착을 확인한다.
  function publishViaFrame(postUrl, body, verify) {
    const sentAtSec = Math.floor(Date.now() / 1000);
    return new Promise((resolve) => {
      const frame = document.createElement("iframe");
      frame.setAttribute("aria-hidden", "true");
      frame.tabIndex = -1;
      frame.style.cssText = "position:absolute;width:1px;height:1px;border:0;left:-9999px;top:-9999px;";
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        setTimeout(() => frame.remove(), 1000);
        resolve();
      };
      frame.addEventListener("load", finish);
      setTimeout(finish, 8000);
      frame.src = `${postUrl}/publish?message=${encodeURIComponent(body)}`;
      document.body.appendChild(frame);
    }).then(async () => {
      if (verify && !(await messageArrived(postUrl, body, sentAtSec))) {
        throw new Error("보낸 메시지가 서버에 도착하지 않았습니다");
      }
      return new Response("{}", { status: 200 });
    });
  }

  async function publishToRelay(postUrl, body) {
    const viaGet = () => fetch(`${postUrl}/publish?message=${encodeURIComponent(body)}`, { method: "GET", cache: "no-store", referrerPolicy: "no-referrer" });
    if (publishMode === "nocors") return publishNoCors(postUrl, body, false);
    if (publishMode === "frame") return publishViaFrame(postUrl, body, false);
    if (publishMode === "get") {
      try { return await viaGet(); } catch (error) { if (!navigator.onLine) throw error; }
    } else {
      try {
        return await fetch(postUrl, { method: "POST", body, referrerPolicy: "no-referrer" });
      } catch (error) {
        if (!navigator.onLine) throw error;
      }
      try {
        const res = await viaGet();
        publishMode = "get";
        return res;
      } catch (error) {
        if (!navigator.onLine) throw error;
      }
    }
    try {
      const res = await publishNoCors(postUrl, body, true);
      publishMode = "nocors";
      return res;
    } catch (error) {
      if (!navigator.onLine) throw error;
    }
    const res = await publishViaFrame(postUrl, body, true);
    publishMode = "frame";
    return res;
  }

  async function sendRelayEnvelope(envelope) {
    if (!syncCreds || !navigator.onLine) return false;
    const relay = sanitizeRelayUrl(settings.relayUrl);
    const postUrl = `${relay}/${syncCreds.topic}`;
    const rawJson = JSON.stringify(envelope);
    const rawBytes = new TextEncoder().encode(rawJson);

    try {
      // Keep every encrypted ntfy message comfortably under 4096 bytes
      if (rawBytes.length <= 1800) {
        const cipher = await encryptPayload(syncCreds.aesKey, rawJson);
        const res = await publishToRelay(postUrl, cipher);
        if (res.status === 429) throw relayLimitError(res);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return true;
      }

      // 큰 메시지는 gzip 으로 줄여 조각 수(= ntfy 하루 메시지 수)를 줄인다. 받는 쪽은 z 표시로 구분한다.
      const packed = await gzipBytes(rawBytes);
      const b64 = bytesToBase64Url(packed || rawBytes);
      const chunkSize = 1400;
      const total = Math.ceil(b64.length / chunkSize);
      const mid = randomId("m");

      for (let idx = 0; idx < total; idx++) {
        const chunkEnv = {
          type: "chunk",
          from: state.deviceId,
          mid,
          idx,
          total,
          ...(packed ? { z: 1 } : {}),
          data: b64.slice(idx * chunkSize, (idx + 1) * chunkSize)
        };
        const cipher = await encryptPayload(syncCreds.aesKey, JSON.stringify(chunkEnv));
        const res = await publishToRelay(postUrl, cipher);
        if (res.status === 429) throw relayLimitError(res);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (idx + 1 < total) {
          await new Promise((r) => setTimeout(r, 140));
        }
      }
      return true;
    } catch (error) {
      reportRelayFailure(error);
      return false;
    }
  }

  // ===== Snapshot URL Compression (#snap=...) & #room= Handling =====
  async function encodeSnapshotPayload(notes) {
    const compact = notes.map((n) => ({
      id: n.id,
      title: n.title,
      body: n.body,
      items: n.items,
      color: n.color,
      pinned: n.pinned,
      x: n.x,
      y: n.y,
      w: n.w,
      h: n.h,
      z: n.z,
      createdAt: n.createdAt,
      updatedAt: n.updatedAt,
      deleted: false
    }));
    const bytes = new TextEncoder().encode(JSON.stringify(compact));

    if ("CompressionStream" in window) {
      try {
        const cs = new CompressionStream("gzip");
        const writer = cs.writable.getWriter();
        writer.write(bytes);
        writer.close();
        const compressedBuf = await new Response(cs.readable).arrayBuffer();
        return "gz." + bytesToBase64Url(new Uint8Array(compressedBuf));
      } catch {
        // Fallback to raw
      }
    }
    return "raw." + bytesToBase64Url(bytes);
  }

  async function decodeSnapshotPayload(encoded) {
    if (encoded.startsWith("gz.")) {
      if (!("DecompressionStream" in window)) {
        throw new Error("이 브라우저는 압축된 스냅샷 해제를 지원하지 않습니다. JSON 파일을 사용해 주세요.");
      }
      const bytes = base64UrlToBytes(encoded.slice(3));
      const ds = new DecompressionStream("gzip");
      const writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const plainBuf = await new Response(ds.readable).arrayBuffer();
      return JSON.parse(new TextDecoder().decode(plainBuf));
    }
    if (encoded.startsWith("raw.")) {
      const bytes = base64UrlToBytes(encoded.slice(4));
      return JSON.parse(new TextDecoder().decode(bytes));
    }
    throw new Error("알 수 없는 스냅샷 형식입니다.");
  }

  async function processIncomingUrlHash() {
    const hash = window.location.hash || "";
    if (!hash) return;

    if (hash.startsWith("#room=")) {
      const rawKey = decodeURIComponent(hash.slice(6));
      const normalized = normalizeSyncKey(rawKey);
      // Clear secret sync code from address bar after reading
      history.replaceState(null, "", window.location.pathname + window.location.search);

      if (normalized.length >= 6) {
        settings.syncKey = normalized;
        saveSettings("syncKey");
        broadcastSettingsChange();
        showToast("동기화 방에 연결했습니다. 메모를 불러오는 중...");
        await refreshSyncConnection({ isNewJoin: true });
      }
    } else if (hash.startsWith("#snap=")) {
      const payload = hash.slice(6);
      history.replaceState(null, "", window.location.pathname + window.location.search);
      try {
        const list = await decodeSnapshotPayload(payload);
        if (Array.isArray(list) && list.length > 0) {
          ui.pendingSnapshotNotes = list;
          const summary = document.getElementById("snapshot-summary");
          if (summary) {
            summary.textContent = `공유 링크에 포스트잇 ${list.length}개가 들어 있습니다. 현재 메모장에 병합할까요?`;
          }
          openModal("snapshot-modal");
        }
      } catch (err) {
        showToast(err.message || "스냅샷 링크를 읽지 못했습니다.");
      }
    }
  }

  // ===== Filtering & Sorting =====
  function getFilteredNotes({ searchItems = true } = {}) {
    const q = ui.search.trim().toLowerCase();
    return getActiveNotes()
      .filter((n) => {
        if (ui.colorFilter !== "all" && n.color !== ui.colorFilter) return false;
        if (ui.pinnedOnly && !n.pinned) return false;
        if (!q) return true;
        const inTitle = (n.title || "").toLowerCase().includes(q);
        const inBody = (n.body || "").toLowerCase().includes(q);
        const inItems = searchItems && (n.items || []).some((it) => (it.text || "").toLowerCase().includes(q));
        return inTitle || inBody || inItems;
      })
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });
  }

  // ===== Rendering =====
  // 사용자가 지금 입력 중인 카드. 없으면 null.
  // requireWindowFocus: 위젯·PiP 창은 늘 떠 있는 작은 창이라, 그 창에 포커스가 없으면
  // 입력 중이 아닌 것으로 보고 바로 최신 내용으로 다시 그린다.
  function getEditingCard(doc, requireWindowFocus = true) {
    const active = doc.activeElement;
    if (!active || !active.closest) return null;
    // 위젯 도구 버튼(＋·⧉·▦)에 포커스가 있는 것은 "입력 중"이 아니다(첫 카드를 붙잡아 두지 않게).
    if (active.closest(".widget-tools")) return null;
    if (requireWindowFocus && typeof doc.hasFocus === "function" && !doc.hasFocus()) return null;
    return active.closest(".note-card");
  }

  // 편집 중인 카드를 남겨 둘 때, 그 카드를 포커스가 떠날 때 다시 그려야 하는지 기록한다.
  function updateDeferredRender(keepCard, changedNoteIds, forceDefer = false) {
    if (!keepCard) {
      ui.deferredRenderNoteId = null;
      return;
    }
    const id = keepCard.dataset.id;
    const touched = changedNoteIds === null || changedNoteIds.includes(id);
    ui.deferredRenderNoteId = forceDefer || touched || ui.deferredRenderNoteId === id ? id : null;
  }

  // container 의 카드를 notes 순서대로 다시 만든다. keepCard(입력 중인 카드)는 DOM 에서 떼지 않고
  // 그 자리에 두어 커서·입력 중인 글·IME 조합이 유지되게 한다(떼었다 붙이면 포커스가 빠진다).
  function reconcileCards(container, notes, buildCard, keepCard) {
    const keepId = keepCard ? keepCard.dataset.id : null;
    Array.from(container.children).forEach((child) => {
      if (child !== keepCard) child.remove();
    });
    let beforeKeep = Boolean(keepCard);
    for (const note of notes) {
      if (note.id === keepId) {
        beforeKeep = false;
        continue;
      }
      const card = buildCard(note);
      if (beforeKeep) {
        container.insertBefore(card, keepCard);
      } else {
        container.appendChild(card);
      }
    }
  }

  function positionBoardCard(card, note) {
    card.style.left = `${note.x || 28}px`;
    card.style.top = `${note.y || 28}px`;
    card.style.width = `${note.w || 276}px`;
    card.style.height = `${note.h || 244}px`;
    card.style.zIndex = String(note.z || 1);
  }

  function clearBoardPosition(card) {
    card.style.left = "";
    card.style.top = "";
    card.style.width = "";
    card.style.height = "";
    card.style.zIndex = "";
  }

  const byId = id => document.getElementById(id);
  const initialNotes = getActiveNotes();
  let page = initialNotes.length && !initialNotes.some(n => n.items?.length) ? "notes" : "tasks";
  const selection = { tasks: null, notes: null };

  function pageNotes() {
    const all = getFilteredNotes({ searchItems: page !== "notes" });
    if (page === "notes") return all.filter(n => !n.items?.length || String(n.body ?? "").trim());
    return page === "tasks" ? all.filter(n => n.items?.length || n.id === selection.tasks) : all;
  }

  function newEntry() {
    ui.search = "";
    ui.colorFilter = "all";
    ui.pinnedOnly = false;
    byId("search-input").value = "";
    byId("search-clear").classList.add("hidden");
    updateFilterButtonsUI();
    createNote(page === "tasks" ? { items: [{ id: randomId("c"), text: "", done: false, indent: 0 }] } : {});
  }

  function renderTitles(choices) {
    const list = byId("titles");
    const select = byId("task-switch");
    const scroll = list.scrollTop;
    list.replaceChildren();
    select.replaceChildren();
    for (const note of choices) {
      const title = String(note.title ?? "").trim() || String(note.body ?? "").trim().split("\n")[0].slice(0, 60) ||
        note.items?.[0]?.text || "제목 없음";
      if (page === "tasks") {
        select.add(new Option(title, note.id, false, selection.tasks === note.id));
      } else if (page === "notes") {
        const button = document.createElement("button");
        button.textContent = title;
        button.setAttribute("aria-pressed", String(selection.notes === note.id));
        button.onclick = () => {
          selection.notes = note.id;
          renderAll();
          byId("notes-container").querySelector(".note-title")?.focus();
        };
        list.append(button);
      }
    }
    list.scrollTop = scroll;
  }

  function renderNavigation(choices) {
    const files = page === "files";
    byId("app-shell").classList.toggle("files-open", files);
    byId("files").classList.toggle("hidden", !files);
    byId("workspace").classList.toggle("hidden", files);
    byId("workspace").classList.toggle("reading", page === "notes");
    for (const button of byId("sections").children) {
      button.setAttribute("aria-pressed", String(button.dataset.page === page));
    }
    if (files) {
      renderQuickSend();
      return;
    }
    if (!choices.some(n => n.id === selection[page])) {
      selection[page] = choices[0]?.id ?? null;
    }
    byId("task-switch").classList.toggle("hidden", page !== "tasks" || !choices.length);
    renderTitles(choices);
  }


  // ===== 빠른 파일 보내기 (ntfy 첨부, 저장 서버 없음) =====
  // 메모 동기화 토픽과 별개인 파일 전용 토픽을 쓴다. 메모 동기화 스트림에는 아무것도 보내지 않는다.
  const QUICK_MAX_BYTES = 10 * 1024 * 1024;
  const QUICK_CHUNK_BYTES = 1_900_000;
  const QUICK_MESSAGE_LIMIT = 4096;
  const QUICK_LIFETIME_MS = 3 * 60 * 60 * 1000;
  const QUICK_LIMIT_MESSAGE = "ntfy 무료 한도(파일당 약 2MB·하루 총량)를 넘었어요, 잠시 뒤 다시 시도하거나 더 작은 파일로 보내 주세요.";
  const quick = { creds: null, items: new Map(), sending: null, loading: false, busyId: null, noteId: "" };

  class QuickLimitError extends Error {}

  async function quickCredentials() {
    const normalized = normalizeSyncKey(settings.syncKey);
    if (!normalized) return null;
    if (quick.creds?.normalized === normalized) return quick.creds;
    const enc = new TextEncoder();
    const digest = await crypto.subtle.digest("SHA-256", enc.encode("my-memo-file-topic-v1:" + normalized));
    const topicHex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 28);
    const material = await crypto.subtle.importKey("raw", enc.encode(normalized), "PBKDF2", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: enc.encode("my-memo-file-e2ee-salt-v1:" + topicHex), iterations: 100000, hash: "SHA-256" },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    quick.creds = { normalized, topic: "mmf1_" + topicHex, key };
    quick.items.clear();
    return quick.creds;
  }

  function quickChunkCount(size) {
    return Math.max(1, Math.ceil(size / QUICK_CHUNK_BYTES));
  }

  function quickChunkAad(fileId, index) {
    return new TextEncoder().encode(`mmf1:${fileId}:${index}`);
  }

  function quickDeviceName() {
    const ua = navigator.userAgent || "";
    if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
    if (/iPhone|iPod/i.test(ua)) return "iPhone";
    if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? "Android 휴대폰" : "Android 태블릿";
    if (/Windows/i.test(ua)) return "Windows";
    if (/Macintosh|Mac OS/i.test(ua)) return "Mac";
    if (/Linux/i.test(ua)) return "Linux";
    return "다른 기기";
  }

  function formatFileSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function formatRemaining(ms) {
    const minutes = Math.floor(ms / 60000);
    if (minutes < 1) return "곧 사라짐";
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return [h && `${h}시간`, m && `${m}분`, "뒤 사라짐"].filter(Boolean).join(" ");
  }

  function quickStatus(text) {
    byId("quick-status").textContent = text;
  }

  function quickErrorText(error, action) {
    if (error instanceof QuickLimitError) return QUICK_LIMIT_MESSAGE;
    if (error?.name === "OperationError") return `${action} 실패: 파일을 풀 수 없어요. 같은 동기화 코드인지 확인하세요.`;
    if (!navigator.onLine) return `${action} 실패: 인터넷 연결을 확인하세요.`;
    return `${action} 실패: ${error?.message || "알 수 없는 오류"}`;
  }

  async function quickFetch(url, options) {
    const res = await fetch(url, { cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", ...options });
    if (res.status === 413) throw new QuickLimitError();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }

  // 조각이 n개일 때의 목록 메시지 길이(암호화 후 base64 텍스트). URL 길이는 넉넉히 잡아 미리 계산한다.
  function quickMessageLength(entry) {
    const plain = new TextEncoder().encode(JSON.stringify(entry)).length;
    return 3 + 16 + 1 + Math.ceil(((plain + 16) * 4) / 3);
  }

  function renderQuickSend() {
    const connected = Boolean(settings.syncKey) && hasWebCrypto();
    byId("quick-locked").hidden = connected;
    byId("quick-body").hidden = !connected;
    if (!connected) {
      quick.sending?.abort();
      quick.items.clear();
      quick.creds = null;
      return;
    }
    const sending = Boolean(quick.sending);
    byId("quick-pick-btn").disabled = sending;
    byId("quick-progress").hidden = !sending;
    byId("quick-refresh").disabled = quick.loading;
    renderQuickList();
  }

  function renderQuickList() {
    const list = byId("quick-list");
    const now = Date.now();
    const items = [...quick.items.values()]
      .filter((item) => item.expires * 1000 > now)
      .sort((a, b) => b.sentAt - a.sentAt);
    list.replaceChildren();
    for (const item of items) {
      const left = item.expires * 1000 - now;
      const li = document.createElement("li");
      li.className = "quick-item";
      li.classList.toggle("soon", left < 30 * 60 * 1000);
      li.style.setProperty("--left", String(Math.min(1, left / QUICK_LIFETIME_MS)));

      const name = document.createElement("button");
      name.type = "button";
      name.className = "quick-name";
      name.textContent = item.name;
      name.title = `${item.name} 받기`;
      name.disabled = Boolean(quick.busyId);
      if (quick.busyId === item.id) name.setAttribute("aria-busy", "true");
      name.onclick = () => downloadQuickItem(item);

      const meta = document.createElement("p");
      meta.className = "quick-meta";
      const from = item.deviceId === state.deviceId ? "이 기기에서 보냄" : `${item.device}에서 보냄`;
      for (const text of [formatFileSize(item.size), from, formatRemaining(left)]) {
        const span = document.createElement("span");
        span.textContent = text;
        meta.append(span);
      }
      li.append(name, meta);
      list.append(li);
    }
    if (!items.length && !quick.loading && !quick.sending) {
      const empty = document.createElement("li");
      empty.className = "quick-empty";
      empty.textContent = "받은 파일이 없어요. 다른 기기에서 보낸 파일이 여기에 3시간 동안 보여요.";
      list.append(empty);
    }
  }

  function parseQuickItem(text, messageId) {
    const item = JSON.parse(text);
    const parts = item?.parts;
    if (item?.type !== "mmf1-file" || typeof item.name !== "string" || !item.name ||
        !Number.isSafeInteger(item.size) || item.size < 0 || item.size > QUICK_MAX_BYTES ||
        !Number.isFinite(item.expires) || typeof item.id !== "string" || !Array.isArray(parts) ||
        parts.length !== quickChunkCount(item.size) ||
        !parts.every((url) => typeof url === "string" && /^https?:\/\//i.test(url))) return null;
    return {
      id: item.id,
      messageId,
      name: item.name.replace(/[\\/]/g, "_").slice(0, 200),
      size: item.size,
      mime: typeof item.mime === "string" && item.mime ? item.mime : "application/octet-stream",
      parts,
      expires: item.expires,
      device: typeof item.device === "string" && item.device ? item.device.slice(0, 40) : "다른 기기",
      deviceId: typeof item.deviceId === "string" ? item.deviceId : "",
      noteId: typeof item.noteId === "string" ? item.noteId : "",
      sentAt: Number.isFinite(item.sentAt) ? item.sentAt : 0
    };
  }

  async function refreshQuickList({ quiet = false } = {}) {
    if (!settings.syncKey || !hasWebCrypto() || quick.loading || !navigator.onLine) {
      renderQuickSend();
      return;
    }
    quick.loading = true;
    renderQuickSend();
    if (!quiet && !quick.sending) quickStatus("받은 파일 확인 중…");
    try {
      const creds = await quickCredentials();
      const relay = sanitizeRelayUrl(settings.relayUrl);
      const res = await quickFetch(`${relay}/${creds.topic}/json?poll=1&since=all`);
      const lines = (await res.text()).split("\n").filter(Boolean);
      if (quick.creds !== creds) return;
      for (const line of lines) {
        try {
          const msg = JSON.parse(line);
          // 첨부만 있는 메시지(조각 업로드)는 목록이 아니다.
          if (msg?.event !== "message" || msg.attachment || typeof msg.message !== "string") continue;
          if ([...quick.items.values()].some((it) => it.messageId === msg.id)) continue;
          const item = parseQuickItem(await decryptPayload(creds.key, msg.message.trim()), msg.id);
          if (item) quick.items.set(item.id, item);
        } catch {
          // 복호화 실패·형식 오류는 조용히 무시한다.
        }
      }
      if (!quiet && !quick.sending) quickStatus("");
    } catch (error) {
      if (!quick.sending) quickStatus(quickErrorText(error, "목록 확인"));
    } finally {
      quick.loading = false;
      renderQuickSend();
    }
  }

  async function sendQuickFile(file) {
    if (quick.sending || !settings.syncKey) return;
    if (file.size > QUICK_MAX_BYTES) {
      quickStatus(`10MB까지 보낼 수 있어요. 이 파일은 ${formatFileSize(file.size)}예요.`);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    quick.sending = controller;
    const total = quickChunkCount(file.size);
    const bar = byId("quick-bar");
    bar.max = total;
    bar.value = 0;
    renderQuickSend();
    try {
      const creds = await quickCredentials();
      const relay = sanitizeRelayUrl(settings.relayUrl);
      const id = randomId("f");
      const entry = {
        type: "mmf1-file",
        id,
        name: file.name || "파일",
        size: file.size,
        mime: file.type || "application/octet-stream",
        parts: [],
        expires: 0,
        device: quickDeviceName(),
        deviceId: state.deviceId,
        sentAt: Date.now()
      };
      if (quick.noteId && state.notes[quick.noteId]) entry.noteId = quick.noteId;
      const guessUrl = `${relay}/file/${"x".repeat(16)}.bin`;
      if (quickMessageLength({ ...entry, parts: Array(total).fill(guessUrl), expires: 9999999999 }) >= QUICK_MESSAGE_LIMIT) {
        quickStatus("조각이 너무 많거나 이름이 너무 길어 보낼 수 없어요. 더 작은 파일로 보내 주세요.");
        return;
      }

      let expires = Infinity;
      for (let index = 0; index < total; index++) {
        quickStatus(`보내는 중 ${index + 1}/${total} 조각`);
        const plain = await file.slice(index * QUICK_CHUNK_BYTES, (index + 1) * QUICK_CHUNK_BYTES).arrayBuffer();
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const cipher = await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: quickChunkAad(id, index) }, creds.key, plain);
        signal.throwIfAborted();
        const res = await quickFetch(`${relay}/${creds.topic}`, {
          method: "PUT",
          headers: { Filename: `${id}-${index}.bin` },
          body: new Blob([iv, cipher]),
          signal
        });
        const attachment = (await res.json())?.attachment;
        if (!attachment?.url) throw new Error("릴레이가 첨부 주소를 돌려주지 않았어요.");
        entry.parts.push(attachment.url);
        expires = Math.min(expires, Number(attachment.expires) || Math.floor((Date.now() + QUICK_LIFETIME_MS) / 1000));
        bar.value = index + 1;
      }
      entry.expires = expires;

      const body = await encryptPayload(creds.key, JSON.stringify(entry));
      if (new TextEncoder().encode(body).length >= QUICK_MESSAGE_LIMIT) {
        throw new Error("목록 항목이 4096바이트를 넘어요. 더 작은 파일로 보내 주세요.");
      }
      signal.throwIfAborted();
      const res = await quickFetch(`${relay}/${creds.topic}`, { method: "POST", body, signal });
      const posted = await res.json().catch(() => null);
      const item = parseQuickItem(JSON.stringify(entry), posted?.id || "");
      if (item && quick.creds === creds) quick.items.set(item.id, item);
      quickStatus(`${entry.name}을(를) 보냈어요. ${formatRemaining(expires * 1000 - Date.now())}.`);
    } catch (error) {
      quickStatus(signal.aborted ? "보내기를 취소했어요." : quickErrorText(error, "보내기"));
    } finally {
      if (quick.sending === controller) quick.sending = null;
      renderQuickSend();
    }
  }

  async function downloadQuickItem(item) {
    if (quick.busyId) return;
    quick.busyId = item.id;
    renderQuickList();
    try {
      const creds = await quickCredentials();
      const blobs = [];
      for (let index = 0; index < item.parts.length; index++) {
        quickStatus(`받는 중 ${index + 1}/${item.parts.length} 조각`);
        const res = await quickFetch(item.parts[index]);
        const data = new Uint8Array(await res.arrayBuffer());
        const plain = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: data.subarray(0, 12), additionalData: quickChunkAad(item.id, index) },
          creds.key, data.subarray(12));
        blobs.push(new Blob([plain]));
      }
      const blob = new Blob(blobs, { type: item.mime });
      if (blob.size !== item.size) throw new Error("받은 파일 크기가 맞지 않아요.");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = item.name;
      link.rel = "noopener";
      link.hidden = true;
      document.body.append(link);
      link.click();
      link.remove();
      // iOS Safari는 클릭 직후 해제하면 저장이 끊길 수 있어 잠시 뒤 해제한다.
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      quickStatus(`${item.name} 저장을 요청했어요.`);
    } catch (error) {
      quickStatus(error?.message === "HTTP 404" ? "파일이 이미 사라졌어요." : quickErrorText(error, "받기"));
    } finally {
      quick.busyId = null;
      renderQuickList();
    }
  }

  function bindWorkspace() {
    for (const [id, key] of displayControls) {
      byId(id).onchange = event => {
        settings[key] = Number(event.target.value);
        saveSettings(key);
        applyDisplaySettings();
        broadcastSettingsChange();
      };
    }
    for (const button of byId("sections").children) {
      button.onclick = () => {
        if (!state.notes[selection.tasks]?.items?.length) selection.tasks = null;
        if (page !== "files") quick.noteId = selection[page] || "";
        page = button.dataset.page;
        renderAll();
        if (page === "files") {
          refreshQuickList();
        }
      };
    }
    byId("quick-pick-btn").onclick = () => byId("quick-pick").click();
    byId("quick-pick").onchange = e => {
      const file = e.target.files[0];
      e.target.value = "";
      if (file) sendQuickFile(file);
    };
    byId("quick-cancel").onclick = () => quick.sending?.abort();
    byId("quick-refresh").onclick = () => refreshQuickList();
    function pollQuickList() {
      if (page === "files" && !document.hidden) refreshQuickList({ quiet: true });
    }
    document.addEventListener("visibilitychange", pollQuickList);
    byId("task-switch").onchange = e => {
      selection.tasks = e.target.value;
      renderAll();
    };
    setInterval(pollQuickList, 60000);
  }

  function updateNoteCount() {
    const noteCount = document.getElementById("note-count");
    if (noteCount && !ui.widgetMode) {
      const choices = pageNotes();
      noteCount.textContent = choices.length + "개";
      renderTitles(choices);
    }
  }

  function renderAll({ preserveActiveFocus = false, changedNoteIds = null } = {}) {
    if (!byId("trash-modal").classList.contains("hidden")) renderTrash();
    if (ui.widgetMode) {
      renderWidgetMode({ preserveActiveFocus, changedNoteIds });
      return;
    }

    const workspace = document.getElementById("workspace");
    const container = document.getElementById("notes-container");
    const emptyState = document.getElementById("empty-state");
    const emptyMsg = document.getElementById("empty-message");
    const noteCount = document.getElementById("note-count");
    const choices = pageNotes();
    noteCount.textContent = choices.length + "개";
    renderNavigation(choices);
    if (page === "files") return;
    const notes = choices.filter(n => n.id === selection[page]);
    // 입력 중인 카드 하나만 그대로 두고 나머지는 추가·삭제·갱신한다.
    let keepCard = null;
    let layoutChanged = false;
    if (preserveActiveFocus) {
      const editing = getEditingCard(document, false);
      if (editing && editing.parentElement === container) {
        keepCard = editing;
        layoutChanged = Boolean(editing.querySelector(".note-resize-handle"));
      }
    }
    updateDeferredRender(keepCard, changedNoteIds, layoutChanged);

    if (notes.length === 0 && !keepCard) {
      container.innerHTML = "";
      emptyState.classList.remove("hidden");
      const hasFilter = ui.search || ui.colorFilter !== "all" || ui.pinnedOnly;
      emptyMsg.textContent = hasFilter ? "조건에 맞는 포스트잇이 없습니다." : "표시할 항목이 없습니다.";
      container.style.minHeight = "";
      container.style.minWidth = "";
      return;
    }

    emptyState.classList.add("hidden");

    reconcileCards(
      container,
      notes,
      note => createNoteCard(note, { ownerDoc: document, cardView: page }),
      keepCard
    );

    const keptNote = keepCard ? state.notes[keepCard.dataset.id] : null;
    if (keepCard && keptNote) {
      syncCardFields(keepCard, keptNote, document.activeElement);
    }
  }

  // 남겨 둔(입력 중인) 카드에서 입력 중이 아닌 칸만 최신 값으로 맞춘다.
  // 체크리스트 항목 추가·삭제처럼 구조가 바뀌는 것은 포커스가 빠질 때 전체 렌더로 반영한다.
  function syncCardFields(card, note, activeEl) {
    if (!card || !note) return;
    refreshHistoryButtons(card, checklistHistory(note));
    card.dataset.color = note.color || "yellow";
    const titleEl = card.querySelector(".note-title");
    const bodyEl = card.querySelector(".note-body");
    if (titleEl && titleEl !== activeEl && titleEl.value !== (note.title || "")) {
      titleEl.value = note.title || "";
    }
    if (bodyEl && bodyEl !== activeEl && bodyEl.value !== (note.body || "")) {
      bodyEl.value = note.body || "";
      autoResizeTextarea(bodyEl);
    }
    const pinBtn = card.querySelector(".note-pin-btn");
    if (pinBtn) pinBtn.classList.toggle("active", Boolean(note.pinned));
    const timeEl = card.querySelector(".note-time");
    if (timeEl) timeEl.textContent = formatRelativeTime(note.updatedAt);
  }

  // 포커스가 남겨 둔 카드를 떠나면(다른 카드로 옮긴 경우 포함) 미뤄 둔 렌더를 한 번 실행한다.
  function flushDeferredRender() {
    if (ui.deferredRenderNoteId) {
      const editing = getEditingCard(document, Boolean(ui.widgetMode));
      if (!editing || editing.dataset.id !== ui.deferredRenderNoteId) {
        ui.deferredRenderNoteId = null;
        renderAll({ preserveActiveFocus: true, changedNoteIds: [] });
      }
    }
  }

  function updateNoteFooterTimestamp(noteId) {
    const note = state.notes[noteId];
    if (!note) return;
    const targets = [
      ...document.querySelectorAll(`.note-card[data-id="${noteId}"] .note-time`),
      ...(ui.activePip && ui.activePip.win && !ui.activePip.win.closed
        ? Array.from(ui.activePip.win.document.querySelectorAll(`.note-card[data-id="${noteId}"] .note-time`))
        : [])
    ];
    const label = formatRelativeTime(note.updatedAt);
    targets.forEach((el) => {
      el.textContent = label;
    });
  }

  function autoResizeTextarea(el) {
    if (!el) return;
    if (el.parentElement?.classList.contains("has-custom-body-height")) return;
    if (el.closest(".widget-single-wrap, .widget-pinned-list")) {
      // 위젯(고정 메모 · 메모 한 장 · PiP): 글 길이에 맞추되, CSS min/max-height 가
      // 최소 2줄 ~ 최대(6줄 또는 화면 35%)로 묶고 넘치면 칸 안에서 스크롤한다.
      const keepScroll = el.scrollTop;
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
      el.scrollTop = keepScroll;
      return;
    }
    // 전체 보드 그리드: 최소 84px, 글 길이만큼 늘어난다
    el.style.height = "auto";
    el.style.height = `${Math.max(84, el.scrollHeight)}px`;
  }

  // 위젯 본문 칸 높이를 다시 맞춘다(글자 크기 변경 · 화면 회전 · 창 크기 변경 뒤).
  function refreshWidgetBodyHeights() {
    const docs = [document];
    if (ui.activePip && ui.activePip.win && !ui.activePip.win.closed) docs.push(ui.activePip.win.document);
    for (const doc of docs) {
      doc.querySelectorAll(".widget-single-wrap .note-body, .widget-pinned-list .note-body").forEach(autoResizeTextarea);
    }
  }

  let widgetBodyResizeTimer = null;
  function scheduleWidgetBodyRefresh() {
    clearTimeout(widgetBodyResizeTimer);
    widgetBodyResizeTimer = setTimeout(refreshWidgetBodyHeights, 120);
  }

  function loadBodyHeight(noteId) {
    try {
      const height = Number(localStorage.getItem(BODY_HEIGHT_KEY_PREFIX + noteId));
      return Number.isFinite(height) && height > 0 ? height : null;
    } catch {
      return null;
    }
  }

  function setBodyHeight(body, height) {
    const content = body.parentElement;
    content.classList.toggle("has-custom-body-height", height !== null);
    if (height !== null) {
      body.style.height = `${height}px`;
    } else {
      body.style.height = "";
      autoResizeTextarea(body);
    }
  }

  function applyStoredBodyHeight(noteId) {
    const height = loadBodyHeight(noteId);
    const pipWin = ui.activePip?.win;
    const docs = pipWin && !pipWin.closed ? [document, pipWin.document] : [document];
    for (const doc of docs) {
      for (const divider of doc.querySelectorAll(".note-body-divider")) {
        if (divider.closest(".note-card").dataset.id === noteId) {
          const body = divider.previousElementSibling;
          setBodyHeight(body, height);
        }
      }
    }
  }

  function createBodyDivider(noteId, body) {
    const doc = body.ownerDocument;
    const divider = doc.createElement("div");
    divider.className = "note-body-divider";
    divider.tabIndex = 0;
    divider.setAttribute("role", "separator");
    divider.setAttribute("aria-orientation", "horizontal");
    divider.setAttribute("aria-label", "메모 내용과 체크리스트 크기 조절");
    body.id = randomId("note-body");
    divider.setAttribute("aria-controls", body.id);

    const measure = () => Math.round(body.getBoundingClientRect().height);
    const updateAria = () => {
      const style = doc.defaultView.getComputedStyle(body);
      const current = measure();
      divider.setAttribute("aria-valuemin", String(Math.min(current, parseFloat(style.minHeight) || 32)));
      divider.setAttribute("aria-valuemax", String(Math.max(current, parseFloat(style.maxHeight) || doc.defaultView.innerHeight)));
      divider.setAttribute("aria-valuenow", String(current));
    };
    const save = () => {
      try {
        localStorage.setItem(BODY_HEIGHT_KEY_PREFIX + noteId, String(measure()));
      } catch {
        return;
      }
      applyStoredBodyHeight(noteId);
    };

    const savedHeight = loadBodyHeight(noteId);
    if (savedHeight !== null) setBodyHeight(body, savedHeight);
    doc.defaultView.requestAnimationFrame(() => {
      autoResizeTextarea(body);
      updateAria();
    });
    divider.addEventListener("focus", updateAria);
    divider.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 24 : 8;
      const current = measure();
      const heights = { ArrowUp: current - step, ArrowDown: current + step, Home: 0, End: doc.defaultView.innerHeight };
      if (!Object.hasOwn(heights, e.key)) return;
      e.preventDefault();
      setBodyHeight(body, heights[e.key]);
      save();
      updateAria();
    });

    let drag = null;
    divider.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || drag) return;
      e.preventDefault();
      divider.focus({ preventScroll: true });
      divider.setPointerCapture(e.pointerId);
      drag = { pointerId: e.pointerId, y: e.clientY, height: measure(), changed: false };
    });
    divider.addEventListener("pointermove", (e) => {
      if (drag?.pointerId !== e.pointerId || (!drag.changed && drag.y === e.clientY)) return;
      const height = Math.max(0, drag.height + e.clientY - drag.y);
      setBodyHeight(body, height);
      drag.changed = true;
      updateAria();
    });
    divider.addEventListener("pointerup", (e) => {
      if (drag?.pointerId !== e.pointerId) return;
      if (drag.changed) save();
      drag = null;
      updateAria();
    });
    divider.addEventListener("lostpointercapture", (e) => {
      if (drag?.pointerId !== e.pointerId) return;
      if (drag.changed) setBodyHeight(body, loadBodyHeight(noteId));
      drag = null;
      updateAria();
    });
    return divider;
  }

  function createNoteCard(note, { cardView = "full", isWidget = false, isPip = false, showSyncDot = false, ownerDoc = document } = {}) {
    const card = ownerDoc.createElement("article");
    card.className = "note-card";
    card.dataset.id = note.id;
    card.addEventListener("keydown", e => {
      if (e.isComposing || e.altKey || !(e.ctrlKey || e.metaKey) ||
          !e.target.closest(".note-checklist, .check-tools, .note-check-btn")) return;
      const key = e.key.toLowerCase();
      if (key !== "z" && key !== "y") return;
      e.preventDefault();
      restoreChecklist(note.id, key === "y" || e.shiftKey, ownerDoc);
    });
    card.dataset.color = note.color || "yellow";

    // Header
    const header = ownerDoc.createElement("div");
    header.className = "note-header";

    const headerLeft = ownerDoc.createElement("div");
    headerLeft.className = "note-header-left";

    // Pin toggle
    const pinBtn = ownerDoc.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = `note-tool-btn note-pin-btn${note.pinned ? " active" : ""}`;
    pinBtn.title = note.pinned ? "고정 해제" : "상단/위젯에 고정";
    pinBtn.textContent = "📌";
    pinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      // 원격 변경으로 state 의 메모 객체가 바뀌었을 수 있으니 항상 최신 값을 읽는다
      const cur = state.notes[note.id];
      updateNote(note.id, { pinned: !(cur && cur.pinned) }, { rerender: true, debounceMs: 300 });
    });

    // Color picker
    const colorWrap = ownerDoc.createElement("div");
    colorWrap.className = "color-picker-wrap";

    const colorBtn = ownerDoc.createElement("button");
    colorBtn.type = "button";
    colorBtn.className = "note-tool-btn";
    colorBtn.title = "포스트잇 색상 변경";
    colorBtn.textContent = "🎨";

    const popover = ownerDoc.createElement("div");
    popover.className = "color-popover hidden";
    for (const c of COLORS) {
      const sw = ownerDoc.createElement("button");
      sw.type = "button";
      sw.className = `color-swatch${note.color === c ? " selected" : ""}`;
      sw.dataset.color = c;
      sw.title = COLOR_LABELS[c];
      sw.setAttribute("aria-label", COLOR_LABELS[c]);
      sw.addEventListener("click", (e) => {
        e.stopPropagation();
        popover.classList.add("hidden");
        updateNote(note.id, { color: c }, { rerender: true, debounceMs: 250 });
      });
      popover.appendChild(sw);
    }

    colorBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      // Close other open popovers
      ownerDoc.querySelectorAll(".color-popover:not(.hidden)").forEach((p) => {
        if (p !== popover) p.classList.add("hidden");
      });
      popover.classList.toggle("hidden");
    });

    colorWrap.append(colorBtn, popover);

    headerLeft.append(pinBtn, colorWrap);
    if (cardView !== "notes") {
      // Checklist add button
      const checkBtn = ownerDoc.createElement("button");
      checkBtn.type = "button";
      checkBtn.className = "note-tool-btn note-check-btn";
      checkBtn.title = "체크리스트 항목 추가";
      checkBtn.textContent = "☑";
      checkBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        addChecklistItem(note.id, ownerDoc);
      });
      headerLeft.append(checkBtn);
    }

    const headerRight = ownerDoc.createElement("div");
    headerRight.className = "note-header-right";

    if (!isWidget && !isPip) {
      // Pop-out Floating Post-it Widget button
      const popBtn = ownerDoc.createElement("button");
      popBtn.type = "button";
      popBtn.className = "note-tool-btn";
      popBtn.title = "바탕화면 플로팅 포스트잇 위젯으로 띄우기";
      popBtn.textContent = "⧉";
      popBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openFloatingWidget(note.id);
      });

      // Duplicate button
      const dupBtn = ownerDoc.createElement("button");
      dupBtn.type = "button";
      dupBtn.className = "note-tool-btn";
      dupBtn.title = "복제";
      dupBtn.textContent = "❐";
      dupBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        duplicateNote(note.id);
      });

      // Delete button
      const delBtn = ownerDoc.createElement("button");
      delBtn.type = "button";
      delBtn.className = "note-tool-btn danger";
      delBtn.title = "휴지통으로 이동";
      delBtn.textContent = "✕";
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        deleteNote(note.id);
      });

      headerRight.append(popBtn, dupBtn, delBtn);
    } else if (isPip) {
      // ⤡ 창 크기(글자 크기 포함) 버튼. 지금 PiP 창의 컨트롤로 등록해 둔다.
      const pipSize = buildPipSizeControl(ownerDoc);
      if (ui.activePip && ui.activePip.win && ui.activePip.win.document === ownerDoc) {
        ui.activePip.sizeUi = pipSize.sizeUi;
      }
      headerRight.append(pipSize.el);

      const openFullBtn = ownerDoc.createElement("button");
      openFullBtn.type = "button";
      openFullBtn.className = "note-tool-btn";
      openFullBtn.title = "전체 메모장 창으로 이동";
      openFullBtn.textContent = "↗";
      openFullBtn.addEventListener("click", () => {
        window.focus();
      });
      headerRight.append(openFullBtn);
    } else if (isWidget) {
      if (showSyncDot) {
        const syncDot = ownerDoc.createElement("span");
        syncDot.id = "widget-sync-dot";
        syncDot.className = "sync-dot";
        syncDot.dataset.state = ui.syncStatus;
        syncDot.style.marginRight = "6px";
        headerRight.append(syncDot);
      }

      const openMain = ownerDoc.createElement("button");
      openMain.type = "button";
      openMain.className = "note-tool-btn widget-open-main";
      openMain.title = "전체 보드 열기";
      openMain.textContent = "↗";
      openMain.addEventListener("click", () => {
        window.open(BOARD_URL, "_blank");
      });
      headerRight.append(openMain);
    }

    header.append(headerLeft, headerRight);

    // Content area
    const content = ownerDoc.createElement("div");
    content.className = "note-content";

    const titleInput = ownerDoc.createElement("input");
    titleInput.type = "text";
    titleInput.className = "note-title";
    titleInput.placeholder = "제목 (선택)";
    titleInput.value = note.title || "";
    titleInput.setAttribute("aria-label", "메모 제목");
    titleInput.addEventListener("input", () => {
      updateNote(note.id, { title: titleInput.value }, { rerender: false });
    });

    const bodyInput = ownerDoc.createElement("textarea");
    content.append(titleInput);
    const hasChecklist = cardView !== "notes" && Array.isArray(note.items) && note.items.length > 0;
    if (cardView !== "tasks") {
      bodyInput.className = "note-body";
      bodyInput.placeholder = "여기에 메모를 적어보세요...";
      bodyInput.value = note.body || "";
      bodyInput.setAttribute("aria-label", "메모 내용");
      bodyInput.addEventListener("input", () => {
        autoResizeTextarea(bodyInput);
        updateNote(note.id, { body: bodyInput.value }, { rerender: false });
      });
      content.append(bodyInput);
      if (hasChecklist) content.append(createBodyDivider(note.id, bodyInput));
    }
    const history = checklistHistory(note);
    if (cardView !== "notes" && (hasChecklist || history.past.length || history.future.length)) {
      content.append(createChecklistTools(note, ownerDoc, history));
    }
    if (hasChecklist) {
      const listWrap = ownerDoc.createElement("div");
      listWrap.className = "note-checklist";

      let parentCollapsed = false;
      note.items.forEach((item, index) => {
        const row = ownerDoc.createElement("div");
        const isSub = index > 0 && item.indent === 1;
        const canIndent = index > 0 && !isSub;
        row.className = `check-row${item.done ? " done" : ""}${isSub ? " sub" : ""}`;
        row.dataset.itemId = item.id;
        // 접힌 상위 항목의 하위 항목은 지우지 않고 숨긴다(끌기 계산이 행과 항목을 1:1로 맞춰 쓰기 때문)
        if (isSub) row.hidden = parentCollapsed;
        else parentCollapsed = Boolean(item.collapsed);
        const [, blockEnd] = getChecklistBlock(note.items, index);
        const subItems = isSub ? [] : note.items.slice(index + 1, blockEnd);

        // ⠿ 손잡이: 끌어서 순서 이동(터치·마우스). 포커스된 상태에서 ↑/↓ 키로도 이동.
        const handle = ownerDoc.createElement("button");
        handle.type = "button";
        handle.className = "check-handle";
        handle.title = "끌어서 순서 이동";
        handle.setAttribute("aria-label", "순서 이동 (위·아래 화살표 키)");
        handle.textContent = "⠿";
        handle.addEventListener("keydown", (e) => {
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            moveChecklistItem(note.id, item.id, e.key === "ArrowUp" ? -1 : 1, ownerDoc, ".check-handle");
          }
        });
        attachChecklistDrag(handle, listWrap, note.id, item.id);

        const cb = ownerDoc.createElement("input");
        cb.type = "checkbox";
        cb.checked = Boolean(item.done);
        cb.setAttribute("aria-label", "완료 표시");
        cb.addEventListener("change", () => {
          setChecklistDone(note.id, item.id, cb.checked, ownerDoc);
        });

        const textInput = ownerDoc.createElement("input");
        textInput.type = "text";
        textInput.className = "check-text";
        textInput.placeholder = "할 일 입력...";
        textInput.value = item.text || "";
        textInput.dataset.itemId = item.id;
        const typingGroup = Symbol();
        textInput.addEventListener("input", () => {
          const { note: draft, idx } = findChecklistIndex(note.id, item.id);
          if (idx < 0) return;
          draft.items[idx].text = textInput.value;
          recordChecklist(note.id, draft.items, typingGroup);
          updateNote(note.id, { items: draft.items }, { rerender: false });
          refreshHistoryButtons(card, checklistHistory(state.notes[note.id]));
        });
        textInput.addEventListener("blur", () => {
          const history = histories.get(note.id);
          if (history?.typing === typingGroup) history.typing = null;
        });
        textInput.addEventListener("keydown", (e) => {
          if (e.isComposing) return;
          if (e.key === "Enter") {
            e.preventDefault();
            addChecklistItem(note.id, ownerDoc, item.id);
          } else if (e.key === "Backspace" && textInput.value === "") {
            e.preventDefault();
            // 빈 하위 항목은 먼저 바깥으로 빼고, 빈 상위 항목은 지운다
            if (isSub) setChecklistIndent(note.id, item.id, 0, ownerDoc);
            else removeChecklistItem(note.id, item.id, ownerDoc);
          } else if (e.key === "Tab" && (e.shiftKey ? isSub : canIndent)) {
            // 바꿀 수 없을 때(첫 항목의 Tab 등)는 원래대로 포커스를 옮긴다
            e.preventDefault();
            setChecklistIndent(note.id, item.id, e.shiftKey ? 0 : 1, ownerDoc);
          } else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            e.preventDefault();
            moveChecklistItem(note.id, item.id, e.key === "ArrowUp" ? -1 : 1, ownerDoc);
          }
        });

        // ↳ 하위 항목으로 넣기 / ↰ 바깥으로 빼기 (첫 항목은 넣을 상위 항목이 없어 숨김)
        const indentBtn = ownerDoc.createElement("button");
        indentBtn.type = "button";
        indentBtn.className = "check-indent";
        indentBtn.textContent = isSub ? "↰" : "↳";
        indentBtn.title = isSub ? "상위 항목으로 빼기 (Shift+Tab)" : "하위 항목으로 넣기 (Tab)";
        indentBtn.setAttribute("aria-label", indentBtn.title);
        if (index === 0) indentBtn.hidden = true;
        indentBtn.addEventListener("click", () => {
          setChecklistIndent(note.id, item.id, isSub ? 0 : 1, ownerDoc);
        });

        const delItemBtn = ownerDoc.createElement("button");
        delItemBtn.type = "button";
        delItemBtn.className = "check-del";
        delItemBtn.title = "항목 삭제";
        delItemBtn.textContent = "×";
        delItemBtn.addEventListener("click", () => {
          removeChecklistItem(note.id, item.id, ownerDoc);
        });

        row.append(handle);
        if (!isSub) {
          // ▾/▸ 하위 항목 접기·펼치기. 하위 항목이 없으면 자리만 차지해 체크 칸 줄을 맞춘다.
          const foldBtn = ownerDoc.createElement("button");
          foldBtn.type = "button";
          foldBtn.className = "check-fold";
          foldBtn.textContent = item.collapsed ? "▸" : "▾";
          foldBtn.title = item.collapsed ? "하위 항목 펼치기" : "하위 항목 접기";
          foldBtn.setAttribute("aria-label", foldBtn.title);
          foldBtn.setAttribute("aria-expanded", String(!item.collapsed));
          if (subItems.length === 0) {
            foldBtn.classList.add("is-empty");
            foldBtn.tabIndex = -1;
            foldBtn.setAttribute("aria-hidden", "true");
          }
          foldBtn.addEventListener("click", () => {
            toggleChecklistCollapse(note.id, item.id, ownerDoc);
          });
          row.append(foldBtn);
        }
        row.append(cb, textInput);
        if (item.collapsed) {
          // 접혀 있을 때 숨은 하위 항목의 진행 상황(완료/전체)
          const foldCount = ownerDoc.createElement("span");
          foldCount.className = "check-fold-count";
          foldCount.textContent = `${subItems.filter((it) => it.done).length}/${subItems.length}`;
          foldCount.title = "숨은 하위 항목 (완료/전체)";
          row.append(foldCount);
        }
        row.append(indentBtn, delItemBtn);
        listWrap.appendChild(row);
      });

      const addMoreBtn = ownerDoc.createElement("button");
      addMoreBtn.type = "button";
      addMoreBtn.className = "add-check-btn";
      addMoreBtn.textContent = "+ 항목 추가";
      addMoreBtn.addEventListener("click", () => {
        addChecklistItem(note.id, ownerDoc);
      });
      listWrap.appendChild(addMoreBtn);

      content.append(listWrap);
    }

    // Footer
    const footer = ownerDoc.createElement("div");
    footer.className = "note-footer";
    const timeEl = ownerDoc.createElement("span");
    timeEl.className = "note-time";
    timeEl.textContent = formatRelativeTime(note.updatedAt);

    const badgeEl = ownerDoc.createElement("span");
    badgeEl.className = "note-badge";
    if (hasChecklist) {
      const doneCount = note.items.filter((i) => i.done).length;
      badgeEl.textContent = `${doneCount}/${note.items.length}`;
    } else if (note.pinned) {
      badgeEl.textContent = "고정됨";
    }
    footer.append(timeEl, badgeEl);

    card.append(header, content, footer);


    // 붙인 뒤 본문 높이 맞추기: 그리드(끝없이 늘어남)와 위젯·PiP(상한 있음).
    // PiP 카드는 그 창의 requestAnimationFrame 을 쓴다(본 창이 가려져 멈춰 있어도 동작).
    if (cardView !== "tasks" && !hasChecklist) {
      (ownerDoc.defaultView || window).requestAnimationFrame(() => autoResizeTextarea(bodyInput));
    }

    return card;
  }

  // ===== Checklist (순서 이동 · 하위 항목) =====
  // 항목은 평평한 배열이고 indent(0=상위, 1=하위)로 단계를 나타낸다.
  // 하위 항목은 바로 앞의 상위 항목에 속한다. 첫 항목은 항상 상위 항목이다.
  // collapsed(하위 항목 접힘)는 하위 항목이 딸린 상위 항목에만 남긴다.
  function normalizeChecklistIndents(items) {
    items.forEach((it, i) => {
      it.indent = i > 0 && it.indent === 1 ? 1 : 0;
    });
    items.forEach((it, i) => {
      const hasSubs = it.indent === 0 && items[i + 1] && items[i + 1].indent === 1;
      if (!hasSubs || it.collapsed !== true) delete it.collapsed;
    });
    return items;
  }

  // 항목이 접힌 상위 항목 밑에 있으면 펼쳐서 보이게 한다(추가·이동·들여쓰기 직후).
  function revealChecklistItem(items, itemId) {
    let idx = items.findIndex((it) => it.id === itemId);
    if (idx < 0 || items[idx].indent !== 1) return;
    while (idx > 0 && items[idx].indent === 1) idx--;
    delete items[idx].collapsed;
  }

  // items[idx] 와 함께 움직이는 범위 [start, end): 상위 항목이면 딸린 하위 항목까지.
  function getChecklistBlock(items, idx) {
    let end = idx + 1;
    if (items[idx].indent !== 1) {
      while (end < items.length && items[end].indent === 1) end++;
    }
    return [idx, end];
  }

  // [start, end) 묶음을 떼어 낸 나머지 배열의 pos 위치에 다시 끼운 새 배열.
  function moveChecklistBlock(items, start, end, pos) {
    const rest = items.slice(0, start).concat(items.slice(end));
    return rest.slice(0, pos).concat(items.slice(start, end), rest.slice(pos));
  }

  function focusChecklistItem(ownerDoc, itemId, selector = ".check-text") {
    (ownerDoc.defaultView || window).requestAnimationFrame(() => {
      const targetDoc = ui.activePip && ownerDoc === ui.activePip.win.document ? ui.activePip.win.document : document;
      const el = targetDoc.querySelector(`.check-row[data-item-id="${itemId}"] ${selector}`);
      if (el) el.focus();
    });
  }

  // 목록 수정은 복사본에서만 수행한다. 외부에서 목록이 교체되면 이전 기록을 폐기한다.
  const histories = new Map();
  const copyItems = items => items.map(item => ({ ...item }));

  function checklistHistory(note) {
    let history = histories.get(note.id);
    const current = note.items || [];
    if (!history || (history.current !== current &&
        JSON.stringify(history.current) !== JSON.stringify(current))) {
      history = { past: [], future: [], current, typing: null };
      histories.set(note.id, history);
    }
    return history;
  }

  function recordChecklist(noteId, items, typing = null) {
    const history = checklistHistory(state.notes[noteId]);
    if (JSON.stringify(history.current) === JSON.stringify(items)) return;
    if (!typing || history.typing !== typing) {
      history.past.push(history.current);
      if (history.past.length > 50) history.past.shift();
    }
    history.current = items;
    history.typing = typing;
    history.future.length = 0;
  }

  function refreshHistoryButtons(root, history) {
    const undo = root.querySelector(".check-undo");
    const redo = root.querySelector(".check-redo");
    if (undo) undo.disabled = !history.past.length;
    if (redo) redo.disabled = !history.future.length;
  }

  function restoreChecklist(noteId, redo, ownerDoc) {
    const note = state.notes[noteId];
    if (!note || note.deleted) return;
    const history = checklistHistory(note);
    const from = redo ? history.future : history.past;
    if (!from.length) return;
    const active = ownerDoc.activeElement;
    const itemId = active?.closest(".check-row")?.dataset.itemId;
    (redo ? history.past : history.future).push(history.current);
    history.typing = null;
    history.current = from.pop();
    updateNote(noteId, { items: copyItems(history.current) }, { rerender: true, debounceMs: 400 });
    syncPipContent({ force: true });
    const card = ownerDoc.querySelector(`.note-card[data-id="${noteId}"]`);
    if (!card) return;
    const row = Array.from(card.querySelectorAll(".check-row")).find(r => !r.hidden && r.dataset.itemId === itemId);
    const field = row?.querySelector(".check-text");
    if (field) {
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    } else {
      card.querySelector(".check-tools button:enabled")?.focus();
    }
  }

  function moveToParent(noteId, itemId, parentId, ownerDoc) {
    const { note, idx } = findChecklistIndex(noteId, itemId);
    if (idx < 0 || itemId === parentId) return;
    const items = note.items;
    const [, end] = getChecklistBlock(items, idx);
    const block = items.splice(idx, end - idx);
    const parent = items.findIndex(it => it.id === parentId && it.indent !== 1);
    if (parent < 0) return;
    block[0].indent = 1;
    items.splice(getChecklistBlock(items, parent)[1], 0, ...block);
    commitChecklist(noteId, items, ownerDoc, itemId);
  }

  function createChecklistTools(note, doc, history) {
    const tools = doc.createElement("div");
    tools.className = "check-tools";
    function button(label, name, action) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = name;
      btn.textContent = label;
      btn.addEventListener("click", action);
      tools.append(btn);
      return btn;
    }
    button("↶ 실행 취소", "check-undo", () => restoreChecklist(note.id, false, doc));
    button("↷ 다시 실행", "check-redo", () => restoreChecklist(note.id, true, doc));
    refreshHistoryButtons(tools, history);
    if (note.items?.length > 1) {
      const move = button("항목 이동", "check-move", () => {
        const open = panel.hidden;
        panel.hidden = !open;
        move.setAttribute("aria-expanded", String(open));
        if (!open) return;
        const items = state.notes[note.id].items;
        const source = doc.createElement("select");
        const target = doc.createElement("select");
        source.setAttribute("aria-label", "옮길 항목");
        target.setAttribute("aria-label", "새 상위 항목");
        function fill(select, placeholder, filter) {
          select.replaceChildren();
          const first = doc.createElement("option");
          first.value = "";
          first.textContent = placeholder;
          select.append(first);
          items.forEach((item, i) => {
            if (!filter(item)) return;
            const option = doc.createElement("option");
            option.value = item.id;
            option.textContent = `${i + 1}. ${item.indent ? "↳ " : ""}${item.text || "(빈 항목)"}`;
            select.append(option);
          });
        }
        const parents = items.filter(it => !it.indent);
        fill(source, "옮길 항목 선택", it => it.indent || parents.length > 1);
        const apply = doc.createElement("button");
        apply.type = "button";
        apply.textContent = "하위로 이동";
        const updateTargets = () => {
          fill(target, "새 상위 항목 선택", it => !it.indent && it.id !== source.value);
          target.disabled = !source.value;
          apply.disabled = true;
        };
        source.onchange = updateTargets;
        target.onchange = () => { apply.disabled = !target.value; };
        apply.onclick = () => moveToParent(note.id, source.value, target.value, doc);
        updateTargets();
        panel.replaceChildren(source, target, "딸린 항목도 같은 단계로 함께 이동합니다.", apply);
        source.focus();
      });
      move.setAttribute("aria-expanded", "false");
      const panel = doc.createElement("div");
      panel.className = "check-move-panel";
      panel.hidden = true;
      tools.append(panel);
    }
    return tools;
  }

  function commitChecklist(noteId, items, ownerDoc, focusItemId = null, focusSelector) {
    normalizeChecklistIndents(items);
    if (focusItemId) revealChecklistItem(items, focusItemId);
    recordChecklist(noteId, items);
    updateNote(noteId, { items }, { rerender: true, debounceMs: 400 });
    syncPipContent({ force: true });
    if (focusItemId) focusChecklistItem(ownerDoc, focusItemId, focusSelector);
    else ownerDoc.querySelector(`.note-card[data-id="${noteId}"] .check-undo`)?.focus();
  }

  function findChecklistIndex(noteId, itemId) {
    const note = state.notes[noteId];
    if (!note || !Array.isArray(note.items)) return { note: null, idx: -1 };
    return { note: { items: copyItems(note.items) }, idx: note.items.findIndex((it) => it.id === itemId) };
  }

  // afterItemId 가 있으면 그 바로 뒤에 넣는다. 하위 항목 뒤이거나 하위 항목이 딸린 (펼친) 상위 항목 뒤면 하위 항목으로.
  function addChecklistItem(noteId, ownerDoc = document, afterItemId = null) {
    const current = state.notes[noteId];
    if (!current) return;
    const note = { items: copyItems(current.items || []) };
    const newItem = { id: randomId("c"), text: "", done: false, indent: 0 };
    const idx = afterItemId ? note.items.findIndex((it) => it.id === afterItemId) : -1;
    if (idx >= 0 && note.items[idx].collapsed) {
      // 접힌 상위 항목 뒤에서는 펼치지 않고, 접힌 묶음 다음에 새 상위 항목으로
      note.items.splice(getChecklistBlock(note.items, idx)[1], 0, newItem);
    } else if (idx >= 0) {
      const next = note.items[idx + 1];
      newItem.indent = note.items[idx].indent === 1 || (next && next.indent === 1) ? 1 : 0;
      note.items.splice(idx + 1, 0, newItem);
    } else {
      note.items.push(newItem);
    }
    commitChecklist(noteId, note.items, ownerDoc, newItem.id);
  }

  // 상위 항목을 지우면 딸린 하위 항목은 지우지 않고 상위 항목으로 올린다.
  function removeChecklistItem(noteId, itemId, ownerDoc = document) {
    const { note, idx } = findChecklistIndex(noteId, itemId);
    if (idx < 0) return;
    const items = note.items;
    if (items[idx].indent !== 1) {
      for (let j = idx + 1; j < items.length && items[j].indent === 1; j++) items[j].indent = 0;
    }
    items.splice(idx, 1);
    const focusId = items.length > 0 ? items[Math.max(0, idx - 1)].id : null;
    commitChecklist(noteId, items, ownerDoc, focusId);
  }

  // 상위 항목을 체크·해제하면 딸린 하위 항목도 같은 상태로 바꾼다.
  function setChecklistDone(noteId, itemId, done, ownerDoc = document) {
    const { note, idx } = findChecklistIndex(noteId, itemId);
    if (idx < 0) return;
    const [start, end] = getChecklistBlock(note.items, idx);
    for (let j = start; j < end; j++) note.items[j].done = done;
    commitChecklist(noteId, note.items, ownerDoc, itemId, 'input[type="checkbox"]');
  }

  function toggleChecklistCollapse(noteId, itemId, ownerDoc = document) {
    const { note, idx } = findChecklistIndex(noteId, itemId);
    if (idx < 0) return;
    note.items[idx].collapsed = !note.items[idx].collapsed;
    commitChecklist(noteId, note.items, ownerDoc, itemId, ".check-fold");
  }

  function setChecklistIndent(noteId, itemId, indent, ownerDoc = document) {
    const { note, idx } = findChecklistIndex(noteId, itemId);
    if (idx < 0 || (indent === 1 && idx === 0)) return;
    if ((note.items[idx].indent === 1 ? 1 : 0) === indent) return;
    note.items[idx].indent = indent;
    commitChecklist(noteId, note.items, ownerDoc, itemId);
  }

  // dir: -1 위로, +1 아래로. 상위 항목은 하위 항목과 함께 이웃 묶음과 자리를 바꾸고,
  // 하위 항목은 한 칸씩 움직인다(상위 항목을 넘어가면 다른 상위 항목 밑으로 들어간다).
  function moveChecklistItem(noteId, itemId, dir, ownerDoc = document, focusSelector = ".check-text") {
    const { note, idx } = findChecklistIndex(noteId, itemId);
    if (idx < 0) return;
    const items = note.items;
    const [start, end] = getChecklistBlock(items, idx);
    let pos;
    if (items[idx].indent === 1) {
      pos = idx + dir;
      if (pos < 1 || pos > items.length - 1) return;
    } else if (dir < 0) {
      if (start === 0) return;
      pos = start - 1;
      while (pos > 0 && items[pos].indent === 1) pos--;
    } else {
      if (end >= items.length) return;
      const [, nextEnd] = getChecklistBlock(items, end);
      pos = start + (nextEnd - end);
    }
    commitChecklist(noteId, moveChecklistBlock(items, start, end, pos), ownerDoc, itemId, focusSelector);
  }

  // ⠿ 손잡이를 끌어서 순서를 바꾼다(Pointer Events: 마우스·터치·펜 공통).
  function attachChecklistDrag(handle, listWrap, noteId, itemId) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const { note, idx } = findChecklistIndex(noteId, itemId);
      if (idx < 0) return;
      const items = note.items.slice();
      const idsAtStart = items.map((it) => it.id).join();
      const rows = Array.from(listWrap.querySelectorAll(".check-row"));
      if (rows.length !== items.length || rows.some((r, i) => r.dataset.itemId !== items[i].id)) return;
      e.preventDefault();

      const [start, end] = getChecklistBlock(items, idx);
      const isSub = items[idx].indent === 1;
      const draggedRows = rows.slice(start, end);
      const restItems = items.slice(0, start).concat(items.slice(end));
      const restRows = rows.slice(0, start).concat(rows.slice(end));
      // 접혀 숨은 행은 크기가 0이므로, 바로 앞의 보이는 행(접힌 상위 항목) 위치를 대신 쓴다
      const restRects = [];
      restRows.forEach((r, i) => {
        restRects.push(r.hidden && i > 0 ? restRects[i - 1] : r.getBoundingClientRect());
      });
      const listTop = listWrap.getBoundingClientRect().top;

      // 놓을 수 있는 자리(나머지 배열 기준 위치)와 그 경계선 높이.
      // 숨은 행 바로 앞자리는 빼서, 접힌 묶음 안에는 끝(묶음 바로 뒤)으로만 들어가게 한다.
      const slots = [];
      for (let pos = 0; pos <= restItems.length; pos++) {
        const allowed = isSub ? pos >= 1 : pos === restItems.length || restItems[pos].indent !== 1;
        if (!allowed || (pos < restRows.length && restRows[pos].hidden)) continue;
        const prev = pos > 0 ? restRects[pos - 1].bottom : null;
        const next = pos < restItems.length ? restRects[pos].top : null;
        // 위·아래 항목 사이의 가운데. 맨 앞·맨 뒤는 이웃한 한쪽 경계.
        let y;
        if (prev === null) y = next;
        else if (next === null) y = prev;
        else y = (prev + next) / 2;
        slots.push({ pos, y });
      }
      if (slots.length === 0) return;

      const ownerDoc = handle.ownerDocument;
      const line = ownerDoc.createElement("div");
      line.className = "check-drop-line";
      line.hidden = true;
      const startY = e.clientY;
      let active = false;
      let target = start;

      const onMove = (ev) => {
        const dy = ev.clientY - startY;
        if (!active) {
          if (Math.abs(dy) < 4) return;
          active = true;
          listWrap.classList.add("is-dragging");
          listWrap.appendChild(line);
          draggedRows.forEach((r) => r.classList.add("dragging"));
        }
        draggedRows.forEach((r) => {
          r.style.transform = `translateY(${dy}px)`;
        });
        let best = slots[0];
        for (const s of slots) {
          if (Math.abs(s.y - ev.clientY) < Math.abs(best.y - ev.clientY)) best = s;
        }
        target = best.pos;
        line.hidden = target === start;
        line.style.top = `${best.y - listTop}px`;
      };

      const finish = (commit) => {
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("pointercancel", onCancel);
        listWrap.classList.remove("is-dragging");
        line.remove();
        draggedRows.forEach((r) => {
          r.classList.remove("dragging");
          r.style.transform = "";
        });
        if (!commit || !active || target === start) return;
        // 끄는 동안 다른 기기에서 목록이 바뀌었으면 적용하지 않는다
        const cur = state.notes[noteId];
        if (!cur || !Array.isArray(cur.items) || cur.items.map((it) => it.id).join() !== idsAtStart) return;
        commitChecklist(noteId, moveChecklistBlock(copyItems(cur.items), start, end, target), ownerDoc, itemId, ".check-handle");
      };
      const onUp = () => finish(true);
      const onCancel = () => finish(false);

      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        // 캡처를 못 해도 손잡이 위에서는 동작한다
      }
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onCancel);
    });
  }


  // ===== Standalone Widget Mode (?widget=<id> or ?widget=pinned) =====
  // 고정(📌)한 메모가 있으면 그것만, 없으면 최근 수정한 메모 3개(안내 문구와 함께)를 보여 준다.
  function getPinnedWidgetNotes() {
    const allActive = getActiveNotes().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const pinned = allActive.filter((n) => n.pinned);
    return pinned.length > 0 ? pinned : allActive.slice(0, 3);
  }

  function hasPinnedNotes() {
    return getActiveNotes().some((n) => n.pinned);
  }

  // 안내 문구·도구 묶음은 한 번 만들어 두고, 렌더할 때마다 지금의 첫 카드로 옮겨 붙인다.
  // (원격 변경으로 첫 카드가 바뀌거나 입력 중인 카드만 남아도 사라지거나 두 번 생기지 않게)
  let widgetHintEl = null;
  let widgetToolsEl = null;

  function getWidgetHint() {
    if (!widgetHintEl) {
      widgetHintEl = document.createElement("p");
      widgetHintEl.className = "widget-hint";
    }
    return widgetHintEl;
  }

  function updateWidgetHint() {
    const hint = getWidgetHint();
    hint.classList.toggle("hidden", hasPinnedNotes());
    hint.textContent = getActiveNotes().length === 0
      ? "📌을 누른 메모가 여기에 떠요. ＋ 버튼으로 첫 메모를 만들어 보세요."
      : "📌을 누른 메모가 여기에 떠요. 지금은 최근에 고친 메모 3개를 보여 줘요.";
  }

  // 창 배경색을 포스트잇 색과 맞춘다(회색 바탕이 보이지 않게). 실제 색은 CSS 변수라 테마를 따라간다.
  function applyWidgetBackground(doc, color) {
    if (!doc || !doc.documentElement) return;
    doc.documentElement.dataset.widgetBg = COLORS.includes(color) ? color : "yellow";
  }

  function goToBoard() {
    // 같은 창(설치 앱 창 안)에서 이동. 동기화 코드는 localStorage 에 있으니 주소에 붙이지 않는다.
    window.location.href = BOARD_URL;
  }

  function goToWidget() {
    // 설치 앱 창이면 저장한 위젯 크기로 맞춰 본다(사용자 동작 안. 안 되면 조용히 넘어가고, 위젯 화면이 뜰 때 한 번 더 시도)
    if (ui.installedApp && !isTouchOnlyDevice()) {
      const { w, h } = getSavedWidgetWindowSize();
      tryResizeWindow(window, w, h);
    }
    window.location.href = WIDGET_URL;
  }

  function makeWidgetToolButton(icon, label, onClick, doc = document) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "note-tool-btn widget-tool-btn";
    btn.textContent = icon;
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  // 크기 팝오버의 글자 크기 줄(가− · 100% · 가+). 위젯 화면과 PiP 창이 같이 쓴다.
  function buildFontScaleRow(doc) {
    const row = doc.createElement("div");
    row.className = "widget-size-row";
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "글자 크기");
    const minus = makeWidgetToolButton("가−", "글자 작게", () => changeWidgetFontScale(-1), doc);
    const plus = makeWidgetToolButton("가+", "글자 크게", () => changeWidgetFontScale(1), doc);
    minus.classList.add("widget-font-step");
    plus.classList.add("widget-font-step");
    const value = doc.createElement("span");
    value.className = "widget-font-value";
    value.setAttribute("aria-live", "polite");
    row.append(minus, value, plus);
    return { row, minus, plus, value };
  }

  // 크기 팝오버의 창 크기 줄(아주 작게 · 작게 · 보통 · 크게). onChoose(key) 는 클릭 핸들러 안에서
  // 바로(동기로) 불리므로 그 안에서 resizeTo 를 부르면 사용자 동작으로 인정된다.
  function buildWindowSizeRow(doc, onChoose) {
    const row = doc.createElement("div");
    row.className = "widget-size-row widget-window-row";
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "창 크기");
    const label = doc.createElement("span");
    label.className = "widget-window-label";
    label.textContent = "창";
    label.setAttribute("aria-hidden", "true");
    row.append(label);
    const buttons = [];
    for (const [key, preset] of Object.entries(WIDGET_WINDOW_SIZES)) {
      const b = makeWidgetToolButton(
        preset.label,
        `창 크기 ${preset.label} (${preset.w}×${preset.h})`,
        () => onChoose(key),
        doc
      );
      b.classList.add("widget-font-step", "widget-window-btn");
      b.dataset.size = key;
      buttons.push(b);
      row.append(b);
    }
    return { row, buttons };
  }

  // ===== PiP(항상 위에) 창의 크기 버튼(⤡) =====
  // PiP 카드는 원격 변경 때마다 다시 그려지므로, 지금 붙어 있는 컨트롤의 요소들을 ui.activePip.sizeUi 에 둔다.
  const PIP_RESIZE_FAIL_MSG = "이 브라우저에서는 창 가장자리를 끌어서 크기를 바꿔 주세요";

  function getPipSizeUi() {
    if (!ui.activePip || !ui.activePip.win || ui.activePip.win.closed) return null;
    return ui.activePip.sizeUi || null;
  }

  function isPipSizePopoverOpen() {
    const s = getPipSizeUi();
    return Boolean(s && !s.pop.classList.contains("hidden"));
  }

  function setPipSizePopoverOpen(open) {
    const s = getPipSizeUi();
    if (!s) return;
    s.pop.classList.toggle("hidden", !open);
    s.btn.setAttribute("aria-expanded", String(open));
    s.btn.classList.toggle("active", open);
    if (!open) s.msg.classList.add("hidden");
  }

  function showPipResizeMessage() {
    const s = getPipSizeUi();
    if (!s) return;
    s.msg.classList.remove("hidden");
    clearTimeout(s.msgTimer);
    s.msgTimer = setTimeout(() => s.msg.classList.add("hidden"), 4500);
  }

  // PiP 창 안의 창 크기 버튼. 클릭 핸들러 안에서 await 없이 바로 resizeTo 를 불러야
  // Chrome 이 사용자 동작으로 인정한다(아니면 NotAllowedError).
  function choosePipWindowSize(key) {
    const preset = WIDGET_WINDOW_SIZES[key];
    const pip = ui.activePip;
    if (!preset || !pip || !pip.win || pip.win.closed) return;
    let resized = false;
    try {
      if (typeof pip.win.resizeTo === "function") {
        pip.win.resizeTo(preset.w, preset.h);
        resized = true;
      }
    } catch {
      resized = false;
    }
    // 다음에 PiP·위젯을 열 때도 이 크기로 연다
    settings.widgetWindowSize = key;
    settings.widgetWindowW = 0;
    settings.widgetWindowH = 0;
    saveSettings("widgetWindowSize", "widgetWindowW", "widgetWindowH");
    broadcastSettingsChange();
    updateWidgetWindowSizeUI();
    if (!resized) showPipResizeMessage();
  }

  // PiP 카드 머리 줄의 ⤡ 버튼 + 팝오버(글자 크기 · 창 크기 · 안내). 위젯 팝오버와 같은 CSS 를 쓴다.
  function buildPipSizeControl(doc) {
    const tools = doc.createElement("div");
    tools.className = "widget-tools pip-size-tools";
    const wrap = doc.createElement("div");
    wrap.className = "widget-font-wrap pip-size-wrap";

    const btn = makeWidgetToolButton("⤡", "창 크기", () => {
      setPipSizePopoverOpen(!isPipSizePopoverOpen());
    }, doc);
    btn.classList.add("pip-size-btn");
    btn.setAttribute("aria-haspopup", "true");
    btn.setAttribute("aria-expanded", "false");

    const pop = doc.createElement("div");
    pop.className = "widget-font-popover hidden";
    pop.setAttribute("role", "group");
    pop.setAttribute("aria-label", "크기");

    const font = buildFontScaleRow(doc);
    const size = buildWindowSizeRow(doc, choosePipWindowSize);
    const msg = doc.createElement("p");
    msg.className = "widget-window-hint pip-resize-msg hidden";
    msg.setAttribute("role", "status");
    msg.textContent = PIP_RESIZE_FAIL_MSG;
    pop.append(font.row, size.row, msg, buildVersionLine(doc));
    wrap.append(btn, pop);
    tools.append(wrap);

    return {
      el: tools,
      sizeUi: { pop, btn, msg, value: font.value, minus: font.minus, plus: font.plus, sizeButtons: size.buttons, msgTimer: null }
    };
  }

  // 팝오버 맨 아래의 작고 흐린 버전 표시(예: "v11")
  function buildVersionLine(doc) {
    const line = doc.createElement("p");
    line.className = "app-version";
    line.textContent = APP_VERSION;
    line.title = `앱 버전 ${APP_VERSION}`;
    return line;
  }

  // "가" 버튼 + 크기 팝오버. 위: 글자 크기(가− · 100% · 가+), 아래: 창 크기(아주 작게 · 작게 · 보통 · 크게)
  // 또는 안내 문구. 팝오버 밖을 누르거나 Esc 로 닫힌다.
  function buildWidgetFontControl() {
    const wrap = document.createElement("div");
    wrap.className = "widget-font-wrap";

    const btn = makeWidgetToolButton("가", "크기 (글자·창)", () => {
      setWidgetFontPopoverOpen(!isWidgetFontPopoverOpen());
    });
    btn.setAttribute("aria-haspopup", "true");
    btn.setAttribute("aria-expanded", "false");

    const pop = document.createElement("div");
    pop.className = "widget-font-popover hidden";
    pop.setAttribute("role", "group");
    pop.setAttribute("aria-label", "크기");

    const { row: fontRow, minus, plus, value } = buildFontScaleRow(document);
    pop.append(fontRow);

    const sizeMode = getWindowSizeUiMode();
    widgetSizeButtons = [];
    if (sizeMode === "row") {
      const { row: sizeRow, buttons } = buildWindowSizeRow(document, chooseWidgetWindowSize);
      widgetSizeButtons = buttons;
      pop.append(sizeRow);
    } else if (sizeMode === "hint") {
      const hint = document.createElement("p");
      hint.className = "widget-window-hint";
      hint.textContent = "창 가장자리를 끌어서 크기를 바꿀 수 있어요";
      pop.append(hint);
    }
    pop.append(buildVersionLine(document));
    wrap.append(btn, pop);
    updateWidgetWindowSizeUI();

    widgetFontPopoverEl = pop;
    widgetFontValueEl = value;
    widgetFontBtnEl = btn;
    widgetFontMinusEl = minus;
    widgetFontPlusEl = plus;
    applyWidgetFontScale();
    return wrap;
  }

  // 첫 포스트잇 머리 줄 오른쪽에 붙는 작은 도구 묶음: 동기화 점 · ＋ · ⧉ · 가 · ▦
  function getWidgetTools() {
    if (widgetToolsEl) return widgetToolsEl;
    const tools = document.createElement("div");
    tools.className = "widget-tools";

    const dot = document.createElement("span");
    dot.id = "widget-sync-dot";
    dot.className = "sync-dot";
    dot.dataset.state = ui.syncStatus;
    dot.title = "동기화 상태";
    dot.setAttribute("role", "img");
    dot.setAttribute("aria-label", "동기화 상태");
    tools.append(dot);

    tools.append(makeWidgetToolButton("＋", "고정된 새 메모 만들기", () => {
      createNote({ pinned: true });
    }));

    if ("documentPictureInPicture" in window) {
      tools.append(makeWidgetToolButton("⧉", "항상 위에 띄우기 (다른 창 위에 떠 있는 포스트잇)", () => {
        const first = getPinnedWidgetNotes()[0];
        openFloatingWidget(first ? first.id : null);
      }));
    }

    tools.append(buildWidgetFontControl());

    tools.append(makeWidgetToolButton("▦", "전체 보드로 이동", goToBoard));

    widgetToolsEl = tools;
    return tools;
  }

  // 메모가 하나도 없을 때 보여 줄 빈 포스트잇(머리 줄에 도구, 안에 안내 문구)
  function buildEmptyWidgetCard() {
    const card = document.createElement("article");
    card.className = "note-card widget-empty-card";
    card.dataset.color = "yellow";
    const header = document.createElement("div");
    header.className = "note-header";
    const left = document.createElement("div");
    left.className = "note-header-left";
    const label = document.createElement("span");
    label.className = "widget-empty-label";
    label.textContent = "📌";
    left.append(label);
    const right = document.createElement("div");
    right.className = "note-header-right";
    header.append(left, right);
    card.append(header);
    return card;
  }

  // 지금의 첫 카드 머리 줄 오른쪽에 도구 묶음을, 머리 줄 바로 아래에 안내 문구를 옮겨 붙인다.
  function placeWidgetTools(list) {
    if (!list) return;
    const emptyCard = list.querySelector(":scope > .widget-empty-card");
    let first = list.querySelector(":scope > .note-card:not(.widget-empty-card)");
    if (first && emptyCard) emptyCard.remove();
    if (!first) first = emptyCard || list.appendChild(buildEmptyWidgetCard());

    const header = first.querySelector(".note-header");
    const right = header && header.querySelector(".note-header-right");
    const tools = getWidgetTools();
    if (right && tools.parentElement !== right) right.appendChild(tools);
    const hint = getWidgetHint();
    if (header && header.nextElementSibling !== hint) header.after(hint);
    updateWidgetHint();

    // 첫 카드에는 ▦ 가 있으니 카드의 ↗ 는 숨긴다(폭이 좁아도 머리 줄이 한 줄에 들어가게)
    list.querySelectorAll(".widget-open-main").forEach((btn) => {
      btn.classList.toggle("hidden", btn.closest(".note-card") === first);
    });
    applyWidgetBackground(document, first.dataset.color);
  }

  function renderWidgetMode({ preserveActiveFocus = false, changedNoteIds = null } = {}) {
    document.getElementById("app-shell").classList.add("hidden");
    const widgetShell = document.getElementById("widget-shell");
    const container = document.getElementById("widget-content");
    widgetShell.classList.remove("hidden");

    // 본 보드와 같은 방식: 입력 중인 카드만 남기고 나머지는 다시 그린다.
    const editing = preserveActiveFocus ? getEditingCard(document) : null;
    const keepCard = editing && container.contains(editing) ? editing : null;
    updateDeferredRender(keepCard, changedNoteIds);

    const mode = ui.widgetMode;
    if (keepCard) {
      const keptNote = state.notes[keepCard.dataset.id];
      if (keptNote) syncCardFields(keepCard, keptNote, document.activeElement);
      if (mode !== "pinned") {
        // 단일 위젯은 그 카드 하나뿐
        applyWidgetBackground(document, keepCard.dataset.color);
        return;
      }
      const list = container.querySelector(".widget-pinned-list");
      if (list && keepCard.parentElement === list) {
        reconcileCards(list, getPinnedWidgetNotes(), (n) => createNoteCard(n, { isWidget: true, ownerDoc: document }), keepCard);
        placeWidgetTools(list);
        return;
      }
    }
    container.innerHTML = "";

    if (mode === "pinned") {
      document.title = "📌 포스트잇 위젯";
      const list = document.createElement("div");
      list.className = "widget-pinned-list";
      for (const n of getPinnedWidgetNotes()) {
        list.appendChild(createNoteCard(n, { isWidget: true, ownerDoc: document }));
      }
      container.appendChild(list);
      placeWidgetTools(list);
      return;
    }

    // Single Note Widget (?widget=<noteId>)
    const note = state.notes[mode];
    const wrap = document.createElement("div");
    wrap.className = "widget-single-wrap";

    if (note && !note.deleted) {
      document.title = note.title ? `${note.title} — 포스트잇` : "포스트잇 위젯";
      wrap.appendChild(createNoteCard(note, { isWidget: true, showSyncDot: true, ownerDoc: document }));
      applyWidgetBackground(document, note.color);
    } else {
      applyWidgetBackground(document, "yellow");
      const fallback = document.createElement("div");
      fallback.className = "empty-state";
      fallback.innerHTML = `<p class="empty-message">해당 포스트잇을 찾을 수 없거나 동기화를 기다리는 중입니다.</p>`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-primary";
      btn.textContent = "전체 포스트잇 보드 열기";
      btn.addEventListener("click", goToBoard);
      fallback.appendChild(btn);
      wrap.appendChild(fallback);
    }

    container.appendChild(wrap);
  }

  // ===== Document Picture-in-Picture Floating Post-it (Always-on-Top!) =====
  async function openFloatingWidget(noteId) {
    // PiP 창은 이 창의 CSS 를 복사해 가므로, 이 창이 예전 버전이면 PiP 도 예전 모양이 된다.
    // 서버에 새 버전이 있다고 이미 알고 있으면 열지 않고 새로고침을 먼저 권한다(자동 새로고침은 하지 않음).
    if ("documentPictureInPicture" in window && hasNewerVersion()) {
      showToast(`새 버전(${ui.serverVersion})이 있어 새로 고친 뒤 열어 주세요.`, {
        actionLabel: "새로고침",
        onAction: reloadForNewVersion,
        duration: 10000
      });
      return;
    }

    let targetId = noteId;
    if (!targetId) {
      const notes = getFilteredNotes();
      if (notes.length > 0) {
        targetId = notes[0].id;
      } else {
        targetId = createNote({ pinned: true }).id;
      }
    }

    const note = state.notes[targetId];
    if (!note || note.deleted) return;

    // 1. Prefer Document Picture-in-Picture API (Chrome / Edge on Mac & Windows -> true always-on-top!)
    if ("documentPictureInPicture" in window) {
      try {
        closePipWindow();
        const pipSize = getSavedWidgetWindowSize();
        const pipWin = await window.documentPictureInPicture.requestWindow({
          width: pipSize.w,
          height: pipSize.h
        });

        // Copy styles into PiP window so it renders identically and instantaneously
        const styleEl = pipWin.document.createElement("style");
        let cssText = "";
        for (const sheet of Array.from(document.styleSheets)) {
          try {
            for (const rule of Array.from(sheet.cssRules)) {
              cssText += rule.cssText + "\n";
            }
          } catch {
            // Skip unreadable sheets
          }
        }
        styleEl.textContent = cssText + "\nbody { margin: 0; overflow: hidden; }";
        pipWin.document.head.appendChild(styleEl);
        pipWin.document.title = note.title ? `${note.title} — 포스트잇` : "포스트잇 위젯";
        pipWin.document.documentElement.dataset.theme = getEffectiveTheme();
        pipWin.document.documentElement.dataset.appVersion = APP_VERSION;
        pipWin.document.documentElement.style.setProperty("--widget-font-scale", String(getWidgetFontScale() / 100));

        const wrap = pipWin.document.createElement("div");
        wrap.className = "widget-single-wrap";
        wrap.id = "pip-root";
        pipWin.document.body.appendChild(wrap);

        ui.activePip = { win: pipWin, noteId: targetId };
        renderPipBody();
        // PiP 창 크기를 바꾸면 본문 칸 상한(화면 35%)이 달라지므로 다시 맞춘다
        pipWin.addEventListener("resize", scheduleWidgetBodyRefresh);

        pipWin.addEventListener("pagehide", () => {
          ui.activePip = null;
        });

        // 입력하는 동안 미뤄 둔 원격 변경을, 포커스가 카드 밖으로 나가면(창 전환 포함) 반영
        pipWin.document.addEventListener("focusout", () => {
          setTimeout(() => {
            if (!ui.activePip || ui.activePip.win !== pipWin || !ui.activePip.stale) return;
            if (getEditingCard(pipWin.document)) return;
            syncPipContent();
          }, 0);
        });

        // Close color popovers when clicking outside in PiP
        pipWin.document.addEventListener("click", () => {
          pipWin.document.querySelectorAll(".color-popover:not(.hidden)").forEach((p) => p.classList.add("hidden"));
        });

        // ⤡ 크기 팝오버: 밖을 누르면 닫는다(카드 버튼들이 전파를 막아도 놓치지 않게 캡처 단계)
        pipWin.document.addEventListener("click", (e) => {
          if (!isPipSizePopoverOpen()) return;
          if (e.target && e.target.closest && e.target.closest(".pip-size-wrap")) return;
          setPipSizePopoverOpen(false);
        }, true);
        pipWin.document.addEventListener("keydown", (e) => {
          if (e.key !== "Escape" || !isPipSizePopoverOpen()) return;
          const s = getPipSizeUi();
          const focusWasInside = s && s.pop.contains(pipWin.document.activeElement);
          setPipSizePopoverOpen(false);
          if (focusWasInside) s.btn.focus();
        });

        showToast("항상 위 플로팅 포스트잇 위젯이 열렸습니다.");
        return;
      } catch {
        // Fall through to popup window fallback
      }
    }

    // 2. Fallback: clean compact popup window (?widget=<id>)
    const widgetUrl = `${getBasePageUrl()}?widget=${encodeURIComponent(targetId)}`;
    const popup = window.open(
      widgetUrl,
      `mymemo_widget_${targetId}`,
      "width=340,height=370,menubar=no,toolbar=no,location=no,status=no,resizable=yes"
    );
    if (!popup) {
      await copyText(widgetUrl);
      showToast("팝업이 차단되었습니다. 위젯 주소를 복사했으니 새 창에서 열어주세요.");
    }
  }

  function closePipWindow() {
    if (ui.activePip && ui.activePip.win && !ui.activePip.win.closed) {
      try {
        ui.activePip.win.close();
      } catch {
        // Ignore
      }
    }
    ui.activePip = null;
  }

  function renderPipBody() {
    if (!ui.activePip || !ui.activePip.win || ui.activePip.win.closed) return;
    const note = state.notes[ui.activePip.noteId];
    const root = ui.activePip.win.document.getElementById("pip-root");
    if (!root) return;
    if (!note || note.deleted) {
      closePipWindow();
      return;
    }
    // 원격 변경으로 다시 그려도 열려 있던 크기 팝오버는 열린 채로 둔다
    const sizePopWasOpen = isPipSizePopoverOpen();
    root.innerHTML = "";
    root.appendChild(createNoteCard(note, { isPip: true, ownerDoc: ui.activePip.win.document }));
    applyWidgetBackground(ui.activePip.win.document, note.color);
    const pipUi = getPipSizeUi();
    if (pipUi) {
      updateFontScaleControls(pipUi.value, pipUi.minus, pipUi.plus, getWidgetFontScale());
      updateWidgetWindowSizeUI();
      if (sizePopWasOpen) setPipSizePopoverOpen(true);
    }
  }

  function syncPipContent({ force = false } = {}) {
    if (!ui.activePip || !ui.activePip.win || ui.activePip.win.closed) return;
    const pipDoc = ui.activePip.win.document;
    const note = state.notes[ui.activePip.noteId];
    const editingCard = force ? null : getEditingCard(pipDoc);

    // 입력 중이면 창을 닫거나 다시 그리지 않고(입력 중인 글 보호), 포커스가 빠질 때 반영한다.
    if (editingCard) {
      if (note) {
        syncCardFields(editingCard, note, pipDoc.activeElement);
        applyWidgetBackground(pipDoc, note.color);
      }
      ui.activePip.stale = true;
      return;
    }
    ui.activePip.stale = false;
    if (!note || note.deleted) {
      closePipWindow();
      return;
    }
    renderPipBody();
  }

  // ===== Modals & Clipboard & Toast =====
  function openModal(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove("hidden");
    if (id === "trash-modal") renderTrash();
    if (id === "sync-modal") updateSyncModalUI();
    if (id === "widget-modal") updateWidgetModalUI();
  }

  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.add("hidden");
  }

  function updateSyncModalUI() {
    const activePanel = document.getElementById("sync-active-panel");
    const setupPanel = document.getElementById("sync-setup-panel");
    const cryptoWarn = document.getElementById("crypto-warning");
    const codeEl = document.getElementById("active-sync-code");
    const lastTimeEl = document.getElementById("sync-last-time");
    const badgeEl = document.getElementById("sync-modal-badge");
    const shareBtn = document.getElementById("share-invite-btn");
    const relayInput = document.getElementById("relay-url-input");

    if (!activePanel) return;

    cryptoWarn.classList.toggle("hidden", hasWebCrypto());
    relayInput.value = settings.relayUrl || DEFAULT_RELAY;

    if (settings.syncKey) {
      activePanel.classList.remove("hidden");
      setupPanel.classList.add("hidden");
      codeEl.textContent = settings.syncKey;
      lastTimeEl.textContent = ui.lastSyncAt ? `최근 동기화: ${formatRelativeTime(ui.lastSyncAt)}` : "";
      shareBtn.classList.toggle("hidden", !navigator.share);

      const statusMap = {
        connected: "실시간 암호화 동기화 중",
        syncing: "동기화 중...",
        offline: "오프라인 (연결 시 자동 동기화)",
        error: "릴레이 재연결 대기 중",
        local: "연결 준비 중"
      };
      badgeEl.textContent = statusMap[ui.syncStatus] || "동기화 설정됨";
    } else {
      activePanel.classList.add("hidden");
      setupPanel.classList.remove("hidden");
    }
  }

  function updateWidgetModalUI() {
    const urlInput = document.getElementById("widget-url-display");
    const pipNote = document.getElementById("pip-support-note");
    const installBtn = document.getElementById("install-pwa-btn");

    const roomPart = settings.syncKey ? `#room=${encodeURIComponent(settings.syncKey)}` : "";
    const widgetUrl = `${getBasePageUrl()}?widget=pinned${roomPart}`;
    if (urlInput) urlInput.value = widgetUrl;

    const hasPip = "documentPictureInPicture" in window;
    const pipBtn = document.getElementById("launch-pip-btn");
    if (pipBtn) pipBtn.textContent = hasPip ? "⧉ 항상 위에 띄우기" : "⧉ 작은 창으로 띄우기";

    if (pipNote) {
      const parts = [];
      if (ui.installedApp) parts.push("지금 설치한 앱으로 실행 중이에요. 아이콘으로 열면 위젯 화면이 떠요.");
      parts.push(hasPip
        ? "이 브라우저는 '항상 위에 띄우기'를 지원해요. 다른 앱 위에도 포스트잇이 계속 떠 있어요."
        : "항상 위에 띄우기는 PC의 Chrome·Edge에서만 돼요. 여기서는 작은 창으로 열려요.");
      pipNote.textContent = parts.join(" ");
    }

    if (installBtn) {
      installBtn.classList.toggle("hidden", !ui.deferredInstallPrompt);
    }

    // Auto-select current OS tab
    const ua = navigator.userAgent || "";
    let os = "mac";
    if (/Android/i.test(ua)) os = "android";
    else if (/iPhone|iPad|iPod/i.test(ua)) os = "ios";
    else if (/Windows/i.test(ua)) os = "win";
    selectOsTab(os);
  }

  function selectOsTab(os) {
    document.querySelectorAll(".os-tab").forEach((tab) => {
      const active = tab.dataset.os === os;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
    });
    ["mac", "win", "ios", "android"].forEach((key) => {
      const panel = document.getElementById(`os-panel-${key}`);
      if (panel) panel.classList.toggle("hidden", key !== os);
    });
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  function showToast(message, { actionLabel = null, onAction = null, duration = 3600 } = {}) {
    const container = document.getElementById("toast-container");
    if (!container) return;

    const toast = document.createElement("div");
    toast.className = "toast";

    const textSpan = document.createElement("span");
    textSpan.textContent = message;
    toast.appendChild(textSpan);

    if (actionLabel && typeof onAction === "function") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-action";
      btn.textContent = actionLabel;
      btn.addEventListener("click", () => {
        onAction();
        toast.remove();
      });
      toast.appendChild(btn);
    }

    container.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, duration);
  }

  // ===== Event Bindings =====
  function bindEvents() {
    // Close color popovers when clicking anywhere outside
    document.addEventListener("click", () => {
      document.querySelectorAll(".color-popover:not(.hidden)").forEach((p) => p.classList.add("hidden"));
    });

    // 위젯 글자 크기 팝오버: 밖을 누르면 닫는다. 카드 버튼들이 전파를 막아도 놓치지 않게 캡처 단계에서 본다.
    document.addEventListener("click", (e) => {
      if (!isWidgetFontPopoverOpen()) return;
      if (e.target && e.target.closest && e.target.closest(".widget-font-wrap")) return;
      setWidgetFontPopoverOpen(false);
    }, true);

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (isWidgetFontPopoverOpen()) {
          const focusWasInside = widgetFontPopoverEl.contains(document.activeElement);
          setWidgetFontPopoverOpen(false);
          if (focusWasInside && widgetFontBtnEl) widgetFontBtnEl.focus();
        }
        ["sync-modal", "widget-modal", "snapshot-modal", "trash-modal"].forEach(closeModal);
      }
    });

    // Modal close buttons & backdrop click
    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) backdrop.classList.add("hidden");
      });
    });

    bindWorkspace();
    byId("open-trash").onclick = () => openModal("trash-modal");
    // Header actions
    document.getElementById("new-note-btn").addEventListener("click", newEntry);
    document.getElementById("mobile-fab").addEventListener("click", newEntry);
    document.getElementById("empty-add-btn").addEventListener("click", newEntry);

    document.getElementById("theme-select").addEventListener("change", changeTheme);
    document.getElementById("sync-status-btn").addEventListener("click", () => openModal("sync-modal"));
    document.getElementById("widget-guide-btn").addEventListener("click", () => openModal("widget-modal"));
    document.getElementById("widget-guide-open").addEventListener("click", () => openModal("widget-modal"));
    document.getElementById("back-to-widget-btn").addEventListener("click", goToWidget);

    // Search
    const searchInput = document.getElementById("search-input");
    const searchClear = document.getElementById("search-clear");
    searchInput.addEventListener("input", () => {
      ui.search = searchInput.value;
      searchClear.classList.toggle("hidden", !ui.search);
      renderAll();
    });
    searchClear.addEventListener("click", () => {
      ui.search = "";
      searchInput.value = "";
      searchClear.classList.add("hidden");
      renderAll();
      searchInput.focus();
    });

    // Filters
    document.getElementById("color-filters").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-color]");
      if (!btn) return;
      ui.colorFilter = btn.dataset.color;
      updateFilterButtonsUI();
      renderAll();
    });

    document.getElementById("pin-filter-btn").addEventListener("click", () => {
      ui.pinnedOnly = !ui.pinnedOnly;
      updateFilterButtonsUI();
      renderAll();
    });

    // ===== Sync Modal Events =====
    document.getElementById("create-room-btn").addEventListener("click", async () => {
      if (!hasWebCrypto()) {
        showToast("HTTPS 환경(예: GitHub Pages)에서 사용할 수 있습니다.");
        return;
      }
      settings.syncKey = generateSyncCode();
      saveSettings("syncKey");
      broadcastSettingsChange();
      updateSyncModalUI();
      showToast("새 동기화 코드를 만들었습니다!");
      await refreshSyncConnection({ isNewJoin: true });
    });

    const joinRoom = async () => {
      if (!hasWebCrypto()) {
        showToast("HTTPS 환경(예: GitHub Pages)에서 사용할 수 있습니다.");
        return;
      }
      const input = document.getElementById("join-code-input");
      const code = normalizeSyncKey(input.value);
      if (code.length < 6) {
        showToast("동기화 코드를 6자 이상 입력해 주세요.");
        input.focus();
        return;
      }
      settings.syncKey = code;
      input.value = "";
      saveSettings("syncKey");
      broadcastSettingsChange();
      updateSyncModalUI();
      showToast("동기화 방에 연결했습니다.");
      await refreshSyncConnection({ isNewJoin: true });
    };

    document.getElementById("join-room-btn").addEventListener("click", joinRoom);
    document.getElementById("join-code-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") joinRoom();
    });

    document.getElementById("copy-code-btn").addEventListener("click", async () => {
      if (!settings.syncKey) return;
      await copyText(settings.syncKey);
      showToast("동기화 코드를 복사했습니다.");
    });

    document.getElementById("copy-invite-btn").addEventListener("click", async () => {
      if (!settings.syncKey) return;
      const inviteUrl = `${getBasePageUrl()}#room=${encodeURIComponent(settings.syncKey)}`;
      await copyText(inviteUrl);
      showToast("초대 링크를 복사했습니다. 다른 기기에서 열어보세요!");
    });

    document.getElementById("share-invite-btn").addEventListener("click", async () => {
      if (!settings.syncKey || !navigator.share) return;
      const inviteUrl = `${getBasePageUrl()}#room=${encodeURIComponent(settings.syncKey)}`;
      try {
        await navigator.share({
          title: "포스트잇 메모 동기화 링크",
          text: `동기화 코드: ${settings.syncKey}`,
          url: inviteUrl
        });
      } catch {
        // User cancelled share
      }
    });

    document.getElementById("sync-now-btn").addEventListener("click", async () => {
      if (!syncCreds) {
        await refreshSyncConnection();
        return;
      }
      // 전체 재전송은 메시지 수십 개를 써서 ntfy 하루 한도를 빨리 소진한다.
      // 받기 → 보내지 못한 메모 보내기 → 다른 기기에 ‘그 뒤 바뀐 것’ 요청 순으로 맞춘다.
      setSyncStatus("syncing");
      lastRelayFailure = "";
      lastRelayError = null;
      const previousMark = readSyncMark();
      await pollRelayMessages();
      await flushDirtyNotes();
      const ok = !lastRelayFailure && await enqueueRelayEnvelope({
        type: "hello",
        from: state.deviceId,
        ts: Date.now(),
        since: previousMark ? previousMark - SYNC_MARK_MARGIN_MS : 0
      });
      if (ok) setSyncStatus("connected");
      if (ok) {
        showToast("동기화를 요청했습니다. 다른 기기가 열려 있으면 바뀐 메모가 곧 들어옵니다.");
      } else if (lastRelayError && !lastRelayError.limited && navigator.onLine && !String(lastRelayError.message).startsWith("HTTP")) {
        showToast("보내기가 실패해 원인을 확인하는 중입니다. 30초쯤 걸립니다…", { duration: 6000 });
        showToast(await diagnoseRelay(), { duration: 60000 });
      } else {
        showToast(lastRelayFailure || "동기화 서버에 연결할 수 없습니다.", { duration: 8000 });
      }
    });

    document.getElementById("disconnect-sync-btn").addEventListener("click", () => {
      settings.syncKey = "";
      saveSettings("syncKey");
      dirtyNoteIds.clear();
      saveDirtyIds();
      closeEventSource();
      syncCreds = null;
      broadcastSettingsChange();
      setSyncStatus("local");
      showToast("동기화를 해제했습니다. 메모는 이 기기에 안전하게 남아 있습니다.");
    });

    // Offline Snapshot & JSON Export/Import
    document.getElementById("copy-snapshot-btn").addEventListener("click", async () => {
      const active = getActiveNotes();
      if (active.length === 0) {
        showToast("복사할 포스트잇이 없습니다.");
        return;
      }
      try {
        const encoded = await encodeSnapshotPayload(active);
        const snapUrl = `${getBasePageUrl()}#snap=${encoded}`;
        if (snapUrl.length > 30000) {
          showToast("메모가 많아 링크가 깁니다. 'JSON 내보내기'를 권장합니다.");
          return;
        }
        await copyText(snapUrl);
        showToast(`포스트잇 ${active.length}개가 담긴 스냅샷 링크를 복사했습니다.`);
      } catch {
        showToast("스냅샷 링크 생성에 실패했습니다.");
      }
    });

    document.getElementById("export-json-btn").addEventListener("click", () => {
      const payload = {
        app: "my-memo",
        exportedAt: new Date().toISOString(),
        notes: getActiveNotes()
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      a.href = url;
      a.download = `my-memo-backup-${stamp}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("JSON 백업 파일을 다운로드했습니다.");
    });

    document.getElementById("import-json-input").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.notes) ? parsed.notes : null;
        if (!list) throw new Error("형식 오류");
        const { addedCount, updatedCount } = mergeNotesList(list);
        if (syncCreds) pushFullSnapshot();
        showToast(`가져오기 완료: 새 메모 ${addedCount}개, 업데이트 ${updatedCount}개`);
      } catch {
        showToast("올바른 my-memo JSON 백업 파일이 아닙니다.");
      }
    });

    document.getElementById("save-relay-btn").addEventListener("click", async () => {
      const input = document.getElementById("relay-url-input");
      settings.relayUrl = sanitizeRelayUrl(input.value);
      input.value = settings.relayUrl;
      saveSettings("relayUrl");
      broadcastSettingsChange();
      showToast(`릴레이 서버를 ${settings.relayUrl}로 저장했습니다.`);
      if (settings.syncKey) {
        await refreshSyncConnection();
      }
    });

    // Snapshot Import Confirm
    document.getElementById("confirm-snapshot-btn").addEventListener("click", () => {
      if (Array.isArray(ui.pendingSnapshotNotes)) {
        const { addedCount, updatedCount } = mergeNotesList(ui.pendingSnapshotNotes);
        ui.pendingSnapshotNotes = null;
        if (syncCreds) pushFullSnapshot();
        showToast(`병합 완료: 새 메모 ${addedCount}개, 업데이트 ${updatedCount}개`);
      }
      closeModal("snapshot-modal");
    });

    // ===== Widget Modal Events =====
    document.getElementById("launch-pip-btn").addEventListener("click", () => {
      closeModal("widget-modal");
      openFloatingWidget(null);
    });

    document.getElementById("open-pinned-widget-btn").addEventListener("click", () => {
      const roomPart = settings.syncKey ? `#room=${encodeURIComponent(settings.syncKey)}` : "";
      const url = `${getBasePageUrl()}?widget=pinned${roomPart}`;
      const { w, h } = getSavedWidgetWindowSize();
      window.open(url, WIDGET_POPUP_NAME, `width=${w},height=${h},menubar=no,toolbar=no,location=no,status=no,resizable=yes`);
      closeModal("widget-modal");
    });

    document.getElementById("copy-widget-url-btn").addEventListener("click", async () => {
      const input = document.getElementById("widget-url-display");
      if (!input || !input.value) return;
      await copyText(input.value);
      showToast("위젯 전용 주소를 복사했습니다.");
    });

    document.querySelectorAll(".os-tab").forEach((tab) => {
      tab.addEventListener("click", () => selectOsTab(tab.dataset.os));
    });

    document.getElementById("install-pwa-btn").addEventListener("click", async () => {
      if (!ui.deferredInstallPrompt) return;
      ui.deferredInstallPrompt.prompt();
      try {
        await ui.deferredInstallPrompt.userChoice;
      } catch {
        // Ignore
      }
      ui.deferredInstallPrompt = null;
      updateWidgetModalUI();
    });

    // Network & App Foreground Lifecycle (Critical for iOS Safari / Android Chrome!)
    window.addEventListener("online", () => {
      if (settings.syncKey) {
        refreshSyncConnection();
      }
    });
    window.addEventListener("offline", () => {
      if (settings.syncKey) {
        closeEventSource();
        setSyncStatus("offline");
      }
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && settings.syncKey && navigator.onLine) {
        if (!syncCreds) {
          refreshSyncConnection();
        } else {
          pollRelayMessages().finally(() => {
            if (!eventSource || eventSource.readyState === EventSource.CLOSED) {
              openRelayStream();
            }
            if (dirtyNoteIds.size > 0) flushDirtyNotes();
          });
        }
      }
    });

    // PWA Install Prompt
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      ui.deferredInstallPrompt = e;
      updateWidgetModalUI();
    });

    // System theme change
    if (window.matchMedia) {
      window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
        if (settings.theme === "auto") applyTheme();
      });
    }

    // Handle #room= or #snap= pasted while page is already open
    window.addEventListener("hashchange", () => {
      processIncomingUrlHash();
    });

    // 편집 중에 미뤄 둔 원격 변경: 포커스가 그 카드 밖으로 나가면(다른 카드로 옮기지 않았을 때,
    // 또는 창 전환 시) 전체 렌더를 한 번 실행한다. focusout 직후에는 새 포커스가 아직 없어서 한 틱 뒤에 확인.
    document.addEventListener("focusout", () => {
      setTimeout(flushDeferredRender, 0);
    });

    // 좁은 화면 ↔ 넓은 화면을 오갈 때(회전 등) 자유 보드 배치를 다시 계산
    if (narrowMedia) {
      const onNarrowChange = () => renderAll({ preserveActiveFocus: true, changedNoteIds: [] });
      if (narrowMedia.addEventListener) narrowMedia.addEventListener("change", onNarrowChange);
      else if (narrowMedia.addListener) narrowMedia.addListener(onNarrowChange);
    }

    // Update relative timestamps every minute
    setInterval(() => {
      for (const note of getActiveNotes()) {
        updateNoteFooterTimestamp(note.id);
      }
    }, 60000);
  }

  function updateFilterButtonsUI() {
    document.querySelectorAll("#color-filters [data-color]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.color === ui.colorFilter);
    });
    const pinBtn = document.getElementById("pin-filter-btn");
    if (pinBtn) pinBtn.setAttribute("aria-pressed", String(ui.pinnedOnly));
  }

  // ===== Service Worker Registration =====
  function canUseServiceWorker() {
    return "serviceWorker" in navigator && (window.location.protocol === "https:" || window.location.hostname === "localhost");
  }

  function registerServiceWorker() {
    if (!canUseServiceWorker()) return;
    navigator.serviceWorker.register("sw.js").catch(() => {});

    // 새 서비스 워커가 자리를 잡으면(=새 버전 배포) 입력 중이 아닐 때 한 번만 자동으로 새로 고친다.
    // 처음 설치될 때(원래 컨트롤러가 없던 경우)는 새로 고칠 필요가 없다.
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || ui.reloadingForVersion) return;
      if (isUserBusyForReload() || !takeSwReloadSlot()) {
        // 입력 중이거나 방금 자동으로 새로 고쳤으면 안내만 띄운다
        checkForNewVersion({ force: true });
        return;
      }
      ui.reloadingForVersion = true;
      window.location.reload();
    });
  }

  // 자동 새로고침은 5분에 한 번까지만(sessionStorage 를 못 쓰면 자동 새로고침을 하지 않는다)
  function takeSwReloadSlot() {
    try {
      const last = Number(sessionStorage.getItem(SW_RELOAD_GUARD_KEY)) || 0;
      if (Date.now() - last < 5 * 60 * 1000) return false;
      sessionStorage.setItem(SW_RELOAD_GUARD_KEY, String(Date.now()));
      return true;
    } catch {
      return false;
    }
  }

  // 새로 고치면 쓰던 글·열린 항상 위에(PiP) 창이 사라질 수 있는 상태인지
  function isUserBusyForReload() {
    if (byId("drive-storage").getAttribute("aria-busy") === "true") return true;
    if (ui.activePip && ui.activePip.win && !ui.activePip.win.closed) return true;
    const active = document.activeElement;
    if (active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))) return true;
    return !!getEditingCard(document, false);
  }

  // ===== 새 버전 확인 =====
  function hasNewerVersion() {
    return !!ui.serverVersion && ui.serverVersion !== APP_VERSION;
  }

  // 서버의 sw.js 를 캐시 없이 받아 VERSION 문자열을 읽는다. 실패하면 null(조용히 넘어감).
  async function fetchServerVersion() {
    if (window.location.protocol === "file:" || navigator.onLine === false) return null;
    try {
      const res = await fetch("./sw.js", { cache: "no-store" });
      if (!res.ok) return null;
      const text = await res.text();
      const m = text.match(/const\s+VERSION\s*=\s*["']([^"'\s]+)["']/);
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  let versionCheckPromise = null;
  function checkForNewVersion({ force = false } = {}) {
    if (versionCheckPromise) return versionCheckPromise;
    if (!force && Date.now() - ui.lastVersionCheckAt < VERSION_CHECK_MIN_GAP_MS) return Promise.resolve();
    ui.lastVersionCheckAt = Date.now();
    versionCheckPromise = fetchServerVersion()
      .then((v) => {
        if (!v) return;
        ui.serverVersion = v;
        if (v !== APP_VERSION) showNewVersionNotice(v);
      })
      .finally(() => {
        versionCheckPromise = null;
      });
    return versionCheckPromise;
  }

  function showNewVersionNotice(version) {
    if (ui.versionNoticeShown === version) return;
    ui.versionNoticeShown = version;
    showToast(`새 버전(${version})이 있어요`, {
      actionLabel: "새로고침",
      onAction: reloadForNewVersion,
      duration: 30000
    });
  }

  // 서비스 워커를 먼저 새로 받아 두고(최대 3초 기다림) 새로 고친다.
  async function reloadForNewVersion() {
    if (byId("drive-storage").getAttribute("aria-busy") === "true") {
      showToast("Google Drive 작업이 끝난 뒤 업데이트하세요.");
      ui.versionNoticeShown = "";
      return;
    }
    ui.reloadingForVersion = true;
    try {
      if (canUseServiceWorker()) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) {
          await reg.update();
          if (reg.installing || reg.waiting) {
            await new Promise((resolve) => {
              navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
              setTimeout(resolve, 3000);
            });
          }
        }
      }
    } catch {
      // 오프라인 등: 그냥 새로 고친다
    }
    window.location.reload();
  }

  function initVersionCheck() {
    document.querySelectorAll(".modal-version").forEach((el) => {
      el.textContent = `버전 ${APP_VERSION}`;
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") checkForNewVersion();
    });
    window.addEventListener("focus", () => checkForNewVersion());
    setTimeout(() => checkForNewVersion({ force: true }), 3000);
    setInterval(() => checkForNewVersion({ force: true }), VERSION_CHECK_INTERVAL_MS);
  }

  // ===== Init =====
  async function init() {
    // 전체 보드의 "위젯으로" 버튼은 설치 앱으로 실행 중일 때만 보인다.
    const backToWidgetBtn = document.getElementById("back-to-widget-btn");
    if (backToWidgetBtn) backToWidgetBtn.classList.toggle("hidden", !(ui.installedApp && !ui.widgetMode));
    applyTheme();
    applyDisplaySettings();
    applyWidgetFontScale();
    applySavedWidgetWindowSizeOnLaunch();
    initWindowResizeMemory();
    // 화면 회전 · 창 크기 변경 뒤 위젯 본문 칸 높이를 다시 맞춘다(전체 보드에는 해당 칸이 없어 영향 없음)
    window.addEventListener("resize", scheduleWidgetBodyRefresh);
    window.addEventListener("orientationchange", scheduleWidgetBodyRefresh);
    initLocalBroadcast();
    bindEvents();
    renderAll();
    registerServiceWorker();
    initVersionCheck();

    await processIncomingUrlHash();
    if (settings.syncKey && !syncCreds) {
      await refreshSyncConnection();
    }
  }

  init();
})();
