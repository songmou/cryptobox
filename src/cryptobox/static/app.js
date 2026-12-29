const $ = (selector) => document.querySelector(selector);
const DIRECTORY_VIEW_STORAGE_KEY = "cryptobox.directory-view.v1";
const DIRECTORY_SORT_STORAGE_KEY = "cryptobox.directory-sort.v1";
const DIRECTORY_SORT_FIELDS = ["name", "modified", "type", "size"];
const MOBILE_LAYOUT = matchMedia("(max-width: 900px), (max-height: 520px) and (orientation: landscape) and (pointer: coarse)");

function validDirectorySort(sortBy, sortOrder) {
  return DIRECTORY_SORT_FIELDS.includes(sortBy) && ["asc", "desc"].includes(sortOrder);
}

function loadDirectorySortPreference() {
  try {
    const { sortBy, sortOrder } = JSON.parse(localStorage.getItem(DIRECTORY_SORT_STORAGE_KEY)) || {};
    if (validDirectorySort(sortBy, sortOrder)) return { directorySortBy: sortBy, directorySortOrder: sortOrder };
  } catch (_) {}
  return { directorySortBy: "name", directorySortOrder: "asc" };
}

function loadDirectoryLayoutPreference() {
  try {
    const value = localStorage.getItem(DIRECTORY_VIEW_STORAGE_KEY);
    return value === "grid" || value === "list" ? value : "list";
  } catch (_) {
    return "list";
  }
}

const state = {
  csrf: "",
  auth: null,
  status: null,
  settings: { auto_lock_minutes: 3, theme: "system" },
  selected: null,
  selectedDirectory: "",
  treeNodes: new Map(),
  directoryEntries: [],
  directoryBreadcrumbs: [],
  directoryQuery: "",
  directoryOffset: 0,
  directoryHasMore: false,
  directoryTotal: 0,
  directoryLoading: false,
  directoryError: "",
  directoryRequest: 0,
  directoryController: null,
  directoryObserver: null,
  directoryThumbnailObserver: null,
  directoryThumbnailCleanup: [],
  ...loadDirectorySortPreference(),
  directoryLayout: loadDirectoryLayoutPreference(),
  directoryReturnScrollTop: 0,
  directoryReturnScrollLeft: 0,
  directoryReturnFocusId: "",
  viewMode: "empty",
  previewEntry: null,
  previewNeighbors: null,
  previewNeighborController: null,
  poll: null,
  previewController: null,
  previewCleanup: null,
  previewRequest: 0,
  fullscreenTransition: null,
  operationFinishedAt: null,
  drawerOpen: false,
  autoLockDeadlineMs: null,
  lastActivityReportAt: 0,
  activityRequest: null,
  checkingAutoLock: false,
  activityTimer: null,
  mediaHeartbeat: null,
  mediaPlaying: false,
  locking: false,
  lockReason: "",
};

const TEXT_PREVIEW_LIMIT = 5 * 1024 * 1024;
const DOCUMENT_PREVIEW_LIMIT = 50 * 1024 * 1024;
const SANDBOX_KINDS = new Set(["text", "unknown", "markdown", "table", "html", "svg", "word", "spreadsheet", "presentation", "ebook", "archive"]);
const ZOOM_MIN = 0.1;
const ZOOM_MAX = 8;
const ACTIVITY_REPORT_INTERVAL = 5000;
const MEDIA_HEARTBEAT_INTERVAL = 30000;
const TREE_CHEVRON = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m8 5 5 5-5 5"/></svg>';

function formatBytes(value = 0) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0, number = Number(value);
  while (number >= 1024 && index < units.length - 1) { number /= 1024; index++; }
  return `${number.toFixed(index ? 1 : 0)} ${units[index]}`;
}

function formatModified(value) {
  if (!Number.isFinite(Number(value))) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(Number(value) * 1000));
}

function formatFileType(entry) {
  if (entry.kind === "directory") return "文件夹";
  const value = String(entry.file_type || "file");
  return value === "file" ? "文件" : value.toUpperCase();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (char) => ({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"}[char]));
}

function releasePreviewResources() {
  if (state.previewController) state.previewController.abort();
  if (state.previewCleanup) state.previewCleanup();
  state.previewController = null;
  state.previewCleanup = null;
  setMediaPlaying(false);
}

function clearActivePreview() {
  state.previewRequest += 1;
  state.previewNeighborController?.abort();
  state.previewNeighborController = null;
  state.previewNeighbors = null;
  releasePreviewResources();
}

function clearDirectoryThumbnails() {
  if (state.directoryThumbnailObserver) state.directoryThumbnailObserver.disconnect();
  state.directoryThumbnailObserver = null;
  for (const cleanup of state.directoryThumbnailCleanup.splice(0)) cleanup();
}

function stopDirectoryLoading() {
  state.directoryRequest += 1;
  if (state.directoryController) state.directoryController.abort();
  if (state.directoryObserver) state.directoryObserver.disconnect();
  state.directoryController = null;
  state.directoryObserver = null;
  state.directoryLoading = false;
}

function setMediaPlaying(playing) {
  state.mediaPlaying = playing;
  clearInterval(state.mediaHeartbeat);
  state.mediaHeartbeat = null;
  if (playing) {
    reportActivity(true);
    state.mediaHeartbeat = setInterval(() => reportActivity(true), MEDIA_HEARTBEAT_INTERVAL);
  } else if (state.status?.unlocked && !state.locking) reportActivity(true);
  updateAutoLockCountdown();
}

function previewMessage(message, symbol = "⇩", kind = "", action = null) {
  const target = $("#preview");
  const box = document.createElement("div");
  box.className = `empty-state${kind ? ` ${kind}` : ""}`;
  const icon = document.createElement("span");
  const text = document.createElement("p");
  icon.textContent = symbol;
  text.textContent = message;
  box.append(icon, text);
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary preview-action";
    button.textContent = action.label;
    button.addEventListener("click", action.handler);
    box.appendChild(button);
  }
  target.replaceChildren(box);
}

function showMediaDecodeError() {
  releasePreviewResources();
  previewMessage("浏览器无法解码此文件或媒体编码，可使用下载按钮保存后查看。", "!", "preview-warning");
}

const FILE_ICONS = {
  directory: '<svg viewBox="0 0 24 24"><path d="M3 6.5h6l2 2h10v9.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  image: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9" r="1.5"/><path d="m5 18 5-5 3 3 2-2 4 4"/></svg>',
  audio: '<svg viewBox="0 0 24 24"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>',
  video: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="14" height="14" rx="2"/><path d="m17 10 4-2v8l-4-2z"/></svg>',
  pdf: '<svg viewBox="0 0 24 24"><path d="M6 2h8l4 4v16H6z"/><path d="M14 2v5h5M8 16c3-1 5-4 6-7 0 4 1 6 3 7-3-1-6-1-9 0z"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path d="M6 2h8l4 4v16H6z"/><path d="M14 2v5h5M9 12h6M9 16h6"/></svg>',
  document: '<svg viewBox="0 0 24 24"><path d="M6 2h8l4 4v16H6z"/><path d="M14 2v5h5M9 12h6M9 16h4"/></svg>',
  spreadsheet: '<svg viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M4 9h16M4 15h16M10 9v12"/></svg>',
  presentation: '<svg viewBox="0 0 24 24"><path d="M4 4h16v12H4zM12 16v5M8 21h8"/><path d="m8 13 3-3 2 2 3-4"/></svg>',
  archive: '<svg viewBox="0 0 24 24"><path d="M5 3h14v18H5zM9 3v3h3V3m-3 6h3v3H9m0 3h3v3H9"/></svg>',
  generic: '<svg viewBox="0 0 24 24"><path d="M6 2h8l4 4v16H6z"/><path d="M14 2v5h5"/></svg>',
};

function fileIcon(entry) {
  if (entry.kind === "directory") return FILE_ICONS.directory;
  const kind = entry.preview_kind;
  const extension = entry.name.includes(".") ? entry.name.split(".").pop().toLowerCase() : "";
  if (extension === "doc") return FILE_ICONS.document;
  if (extension === "xls") return FILE_ICONS.spreadsheet;
  if (extension === "ppt") return FILE_ICONS.presentation;
  if (["image", "svg"].includes(kind)) return FILE_ICONS.image;
  if (["audio", "video", "pdf"].includes(kind)) return FILE_ICONS[kind];
  if (["text", "unknown", "markdown", "html"].includes(kind)) return FILE_ICONS.text;
  if (kind === "table" || kind === "spreadsheet") return FILE_ICONS.spreadsheet;
  if (kind === "presentation") return FILE_ICONS.presentation;
  if (["archive", "ebook"].includes(kind)) return FILE_ICONS.archive;
  if (kind === "word") return FILE_ICONS.document;
  return FILE_ICONS.generic;
}

function contentUrl(entry) {
  return `/api/content/${encodeURIComponent(entry.id)}`;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function updateDirectoryLayoutControls() {
  const isList = state.directoryLayout === "list";
  $("#listViewButton").setAttribute("aria-pressed", String(isList));
  $("#gridViewButton").setAttribute("aria-pressed", String(!isList));
}

function setDirectoryLayout(layout) {
  if (state.viewMode !== "directory" || !["list", "grid"].includes(layout) || state.directoryLayout === layout) return;
  const target = $("#preview");
  const scrollTop = target.scrollTop;
  state.directoryLayout = layout;
  try { localStorage.setItem(DIRECTORY_VIEW_STORAGE_KEY, layout); } catch (_) {}
  renderDirectoryList();
  target.scrollTop = scrollTop;
}

function updatePreviewNavigationControls() {
  const active = state.viewMode === "file" && Boolean(state.previewEntry);
  const unavailable = !active || Boolean(state.previewNeighborController);
  $("#previewPreviousButton").disabled = unavailable || state.previewNeighbors?.previous === null;
  $("#previewNextButton").disabled = unavailable || state.previewNeighbors?.next === null;
}

function updateContentControls() {
  const directoryMode = state.viewMode === "directory";
  const fileMode = state.viewMode === "file";
  $("#contentViewToolbar").classList.toggle("hidden", !directoryMode && !fileMode);
  $("#directoryNavigation").classList.toggle("hidden", !directoryMode);
  $("#directorySearch").classList.toggle("hidden", !directoryMode);
  $("#directoryViewSwitcher").classList.toggle("hidden", !directoryMode);
  $("#directorySortControls").classList.toggle("hidden", !directoryMode);
  $("#driveActions").classList.toggle("hidden", !directoryMode);
  $("#previewCloseButton").classList.toggle("hidden", !fileMode);
  document.body.classList.toggle("file-preview-open", fileMode);
  $("#directorySortField").value = state.directorySortBy;
  $("#directorySortDirection").value = state.directorySortOrder;
  updateDirectoryLayoutControls();
  updatePreviewNavigationControls();
  updatePreviewFullscreenControls();
}

function captureDirectoryReturnState(entryId) {
  const target = $("#preview");
  state.directoryReturnScrollTop = target.scrollTop;
  state.directoryReturnScrollLeft = target.scrollLeft;
  state.directoryReturnFocusId = entryId;
}

function restoreDirectoryReturnState() {
  const target = $("#preview");
  target.scrollTop = state.directoryReturnScrollTop;
  target.scrollLeft = state.directoryReturnScrollLeft;
  if (!state.directoryReturnFocusId) return;
  const item = [...target.querySelectorAll("[data-id]")]
    .find((candidate) => candidate.dataset.id === state.directoryReturnFocusId);
  (item || $("#directorySearchInput")).focus({ preventScroll: true });
}

function previewIsFullscreen() {
  const panel = $("#previewPanel");
  return document.fullscreenElement === panel || panel.classList.contains("viewport-fullscreen");
}

function updatePreviewFullscreenControls(event) {
  const active = previewIsFullscreen();
  if (event && !active) $("#previewToast").classList.add("hidden");
  const entry = state.previewEntry;
  const available = entry?.encrypted && ["image", "video"].includes(entry.preview_kind);
  const button = $("#previewFullscreenButton");
  const label = active ? "退出全屏" : "全屏";
  button.classList.toggle("hidden", state.viewMode !== "file" || (!active && !available));
  button.textContent = label;
  button.setAttribute("aria-label", label);
}

function exitPreviewFullscreen() {
  const panel = $("#previewPanel");
  if (state.fullscreenTransition) state.fullscreenTransition.cancelled = true;
  panel.classList.remove("viewport-fullscreen");
  updatePreviewFullscreenControls();
  if (document.fullscreenElement === panel) {
    return document.exitFullscreen().catch(() => {
      if (state.viewMode === "file" && !state.locking) toast("无法退出全屏预览");
    });
  }
}

async function togglePreviewFullscreen() {
  if (state.viewMode !== "file" || state.locking) return;
  if (previewIsFullscreen()) {
    exitPreviewFullscreen();
    return;
  }
  if (state.fullscreenTransition) return;
  const panel = $("#previewPanel");
  const transition = { cancelled: false };
  state.fullscreenTransition = transition;
  try {
    if (document.fullscreenEnabled && panel.requestFullscreen) {
      await panel.requestFullscreen();
      if (transition.cancelled && document.fullscreenElement === panel) {
        await document.exitFullscreen();
      }
    } else {
      panel.classList.add("viewport-fullscreen");
    }
  } catch (_) {
    if (!transition.cancelled) panel.classList.add("viewport-fullscreen");
  } finally {
    state.fullscreenTransition = null;
    updatePreviewFullscreenControls();
  }
}

function formatPlaybackTime(seconds) {
  if (!Number.isFinite(seconds)) return "0:00";
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}` : `${minutes}:${remainder}`;
}

function createVideoControls(video, signal) {
  const controls = document.createElement("div");
  controls.className = "video-controls";
  controls.innerHTML = `
    <button type="button" data-play aria-label="播放" disabled>▶</button>
    <div class="video-progress">
      <input type="range" aria-label="播放进度" min="0" max="0" value="0" step="0.1" disabled>
      <span aria-hidden="true" data-time>0:00 / 0:00</span>
    </div>
    <button type="button" data-mute aria-label="静音" aria-pressed="false">静音</button>
    <input class="video-volume" type="range" aria-label="音量" min="0" max="1" value="1" step="0.05">
    <select aria-label="播放倍速">
      <option value="0.5">0.5×</option><option value="0.75">0.75×</option>
      <option value="1" selected>1×</option><option value="1.25">1.25×</option>
      <option value="1.5">1.5×</option><option value="2">2×</option>
    </select>`;
  const play = controls.querySelector("[data-play]");
  const mute = controls.querySelector("[data-mute]");
  const progress = controls.querySelector(".video-progress input");
  const volume = controls.querySelector(".video-volume");
  const time = controls.querySelector("[data-time]");
  const speed = controls.querySelector("select");

  const updatePlayback = () => {
    const playing = !video.paused && !video.ended;
    play.disabled = video.readyState < HTMLMediaElement.HAVE_METADATA;
    play.textContent = playing ? "❚❚" : "▶";
    play.setAttribute("aria-label", playing ? "暂停" : "播放");
  };
  const updateProgress = () => {
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const elapsed = formatPlaybackTime(video.currentTime);
    const total = formatPlaybackTime(duration);
    progress.disabled = duration <= 0;
    progress.max = String(duration);
    progress.value = String(video.currentTime);
    progress.setAttribute("aria-valuetext", `${elapsed} / ${total}`);
    time.textContent = `${elapsed} / ${total}`;
  };
  for (const event of ["loadedmetadata", "play", "pause", "ended"]) {
    video.addEventListener(event, updatePlayback, { signal });
  }
  for (const event of ["loadedmetadata", "durationchange", "timeupdate", "seeking", "ended"]) {
    video.addEventListener(event, updateProgress, { signal });
  }
  video.addEventListener("volumechange", () => {
    mute.textContent = video.muted ? "取消静音" : "静音";
    mute.setAttribute("aria-label", mute.textContent);
    mute.setAttribute("aria-pressed", String(video.muted));
    volume.value = String(video.volume);
  }, { signal });
  video.addEventListener("ratechange", () => { speed.value = String(video.playbackRate); }, { signal });
  play.addEventListener("click", () => {
    if (!video.paused) video.pause();
    else video.play().catch(() => {
      if (!signal.aborted && !video.error) toast("无法播放此视频");
    });
  }, { signal });
  mute.addEventListener("click", () => { video.muted = !video.muted; }, { signal });
  volume.addEventListener("input", () => { video.volume = volume.valueAsNumber; }, { signal });
  speed.addEventListener("change", () => { video.playbackRate = Number(speed.value); }, { signal });
  progress.addEventListener("input", () => {
    video.currentTime = progress.valueAsNumber;
    updateProgress();
  }, { signal });
  return controls;
}

function showMediaPreview(entry, kind) {
  const target = $("#preview");
  const shell = document.createElement("section");
  shell.className = "media-shell";
  const toolbar = document.createElement("div");
  toolbar.className = "media-toolbar";
  toolbar.innerHTML = `
    <button type="button" data-action="out" aria-label="缩小">−</button>
    <button type="button" data-action="in" aria-label="放大">＋</button>
    <button type="button" data-action="fit">适应窗口</button>
    <button type="button" data-action="actual" aria-label="原始大小">100%</button>
    <span class="zoom-label" aria-live="polite">100%</span>`;
  const stage = document.createElement("div");
  stage.className = "media-stage";
  const isVideo = kind === "video";
  const media = document.createElement(isVideo ? "video" : "img");
  media.className = "zoom-media";
  media.draggable = false;
  const listeners = new AbortController();
  const { signal } = listeners;
  const holdHint = document.createElement("span");
  holdHint.className = "hold-speed-hint hidden";
  holdHint.textContent = "2× 播放中";
  stage.appendChild(media);
  shell.append(toolbar, stage);
  if (isVideo) {
    media.preload = "metadata";
    media.playsInline = true;
    media.setAttribute("aria-label", entry.name);
    holdHint.setAttribute("role", "status");
    stage.appendChild(holdHint);
    shell.appendChild(createVideoControls(media, signal));
  } else media.alt = entry.name;
  target.replaceChildren(shell);

  let naturalWidth = 0, naturalHeight = 0, scale = 1, fitScale = 1, panX = 0, panY = 0;
  const pointers = new Map();
  let dragStart = null, pinchStart = null, holdTimer = null, previousRate = null;
  const label = toolbar.querySelector(".zoom-label");
  const canPan = () => scale > fitScale + 0.001;
  const atFit = () => Math.abs(scale - fitScale) < 0.001;
  const zoomScale = (value) => clamp(value, Math.min(fitScale, ZOOM_MIN), ZOOM_MAX);

  const applyTransform = () => {
    media.style.transform = `translate(-50%, -50%) translate(${panX}px, ${panY}px) scale(${scale})`;
    label.textContent = `${Math.round(scale * 100)}%`;
    stage.classList.toggle("can-pan", canPan());
  };
  const updateFit = (resetZoom) => {
    const { width, height } = stage.getBoundingClientRect();
    if (!width || !height || !naturalWidth || !naturalHeight) return;
    fitScale = clamp(Math.min((width - 8) / naturalWidth, (height - 8) / naturalHeight), 0.001, 1);
    if (resetZoom) {
      scale = fitScale;
      panX = panY = 0;
    }
    applyTransform();
  };
  const zoomBy = (factor) => {
    scale = zoomScale(scale * factor);
    if (!canPan()) panX = panY = 0;
    applyTransform();
  };
  const ready = () => {
    naturalWidth = isVideo ? media.videoWidth : media.naturalWidth;
    naturalHeight = isVideo ? media.videoHeight : media.naturalHeight;
    updateFit(true);
  };
  const stopHold = () => {
    clearTimeout(holdTimer);
    holdTimer = null;
    if (previousRate === null) return;
    media.playbackRate = previousRate;
    previousRate = null;
    holdHint.classList.add("hidden");
  };
  const cancelGesture = () => {
    stopHold();
    const captured = [...pointers.keys()];
    pointers.clear();
    dragStart = pinchStart = null;
    for (const pointerId of captured) {
      if (stage.hasPointerCapture(pointerId)) stage.releasePointerCapture(pointerId);
    }
  };

  media.addEventListener(isVideo ? "loadedmetadata" : "load", ready, { once: true, signal });
  media.addEventListener("error", showMediaDecodeError, { once: true, signal });
  if (isVideo) {
    media.addEventListener("play", () => setMediaPlaying(true), { signal });
    media.addEventListener("timeupdate", recordActivity, { signal });
    for (const event of ["pause", "ended", "emptied"]) {
      media.addEventListener(event, () => {
        stopHold();
        setMediaPlaying(false);
      }, { signal });
    }
  }

  toolbar.addEventListener("click", (event) => {
    const action = event.target.closest("button")?.dataset.action;
    if (action === "out") zoomBy(0.8);
    if (action === "in") zoomBy(1.25);
    if (action === "fit") updateFit(true);
    if (action === "actual") { scale = 1; panX = panY = 0; applyTransform(); }
  }, { signal });
  stage.addEventListener("wheel", (event) => {
    event.preventDefault();
    zoomBy(event.deltaY < 0 ? 1.12 : 1 / 1.12);
  }, { passive: false, signal });

  stage.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || (pointers.size && event.pointerType !== "touch")) return;
    const { pointerId, clientX: x, clientY: y } = event;
    pointers.set(pointerId, { x, y });
    stage.setPointerCapture(pointerId);
    if (pointers.size === 1) {
      const touch = event.pointerType === "touch";
      dragStart = { x, y, panX, panY, pan: canPan(), swipe: touch && atFit() && MOBILE_LAYOUT.matches, held: false };
      if (touch && isVideo && event.target === media && !media.paused && !media.ended) {
        holdTimer = setTimeout(() => {
          holdTimer = null;
          if (media.paused || media.ended) return;
          dragStart.held = true;
          previousRate = media.playbackRate;
          media.playbackRate = 2;
          holdHint.classList.remove("hidden");
        }, 500);
      }
    } else {
      const held = dragStart?.held;
      stopHold();
      dragStart = null;
      if (pointers.size === 2 && !held) {
        const [a, b] = [...pointers.values()];
        pinchStart = { distance: Math.hypot(a.x - b.x, a.y - b.y), scale };
      } else pinchStart = null;
    }
  }, { signal });
  stage.addEventListener("pointermove", (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 2 && pinchStart) {
      const [a, b] = [...pointers.values()];
      scale = zoomScale(pinchStart.scale * Math.hypot(a.x - b.x, a.y - b.y) / Math.max(1, pinchStart.distance));
      if (!canPan()) panX = panY = 0;
      applyTransform();
    } else if (pointers.size === 1 && dragStart && !dragStart.held) {
      const dx = event.clientX - dragStart.x;
      const dy = event.clientY - dragStart.y;
      if (Math.hypot(dx, dy) > 12) stopHold();
      if (dragStart.pan && holdTimer === null) {
        panX = dragStart.panX + dx;
        panY = dragStart.panY + dy;
        applyTransform();
      }
    }
  }, { signal });
  stage.addEventListener("pointerup", (event) => {
    if (!pointers.delete(event.pointerId)) return;
    const start = dragStart;
    dragStart = pinchStart = null;
    stopHold();
    if (start?.swipe && !start.held && atFit()) {
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (Math.abs(dx) >= 56 && Math.abs(dx) > Math.abs(dy) * 1.5) navigatePreview(dx < 0 ? 1 : -1);
    }
  }, { signal });
  for (const eventName of ["pointercancel", "lostpointercapture"]) {
    stage.addEventListener(eventName, (event) => {
      if (pointers.has(event.pointerId)) cancelGesture();
    }, { signal });
  }
  window.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "touch" && pointers.size && !stage.contains(event.target)) cancelGesture();
  }, { capture: true, signal });
  window.addEventListener("blur", cancelGesture, { signal });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancelGesture();
  }, { signal });
  stage.addEventListener("contextmenu", (event) => {
    if (event.pointerType === "touch" || (MOBILE_LAYOUT.matches && pointers.size)) event.preventDefault();
  }, { signal });

  const resizeObserver = new ResizeObserver(() => updateFit(atFit()));
  resizeObserver.observe(stage);
  state.previewCleanup = () => {
    cancelGesture();
    listeners.abort();
    resizeObserver.disconnect();
    media.pause?.();
    media.removeAttribute("src");
    media.load?.();
  };
  media.src = contentUrl(entry);
}

function showNativePreview(entry, kind) {
  if (["image", "video"].includes(kind)) return showMediaPreview(entry, kind);
  const target = $("#preview");
  const node = document.createElement(kind === "audio" ? "audio" : "iframe");
  const listeners = new AbortController();
  const { signal } = listeners;
  if (kind === "audio") {
    node.controls = true;
    node.preload = "metadata";
    node.addEventListener("play", () => setMediaPlaying(true), { signal });
    node.addEventListener("timeupdate", recordActivity, { signal });
    for (const event of ["pause", "ended", "emptied"]) node.addEventListener(event, () => setMediaPlaying(false), { signal });
  } else node.title = entry.name;
  node.addEventListener("error", showMediaDecodeError, { once: true, signal });
  node.src = contentUrl(entry);
  target.replaceChildren(node);
  state.previewCleanup = () => {
    listeners.abort();
    if (kind === "audio") { node.pause(); node.removeAttribute("src"); node.load(); }
    else node.src = "about:blank";
  };
}

function createSandboxFrame(requestId, errorPrefix = "无法预览") {
  const target = $("#preview");
  const frame = document.createElement("iframe");
  frame.title = "安全文件预览";
  frame.className = "sandbox-preview";
  frame.setAttribute("sandbox", "allow-scripts");
  frame.src = "/static/preview-host.html";
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const timeout = setTimeout(() => readyReject(new Error("安全预览器加载超时")), 20000);
  const onMessage = (event) => {
    if (requestId !== state.previewRequest || event.source !== frame.contentWindow) return;
    if (event.data?.type === "cryptobox-preview-ready") { clearTimeout(timeout); readyResolve(); }
    else if (event.data?.requestId === requestId && event.data?.type === "cryptobox-preview-error") {
      releasePreviewResources();
      previewMessage(`${errorPrefix}：${event.data.message || "文件解析失败"}`, "!", "preview-warning");
    }
  };
  window.addEventListener("message", onMessage);
  state.previewCleanup = () => {
    clearTimeout(timeout);
    readyReject(new DOMException("预览已关闭", "AbortError"));
    window.removeEventListener("message", onMessage);
    frame.src = "about:blank";
  };
  target.replaceChildren(frame);
  return { frame, ready };
}

async function showSandboxPreview(entry, kind, requestId, errorPrefix = "无法预览") {
  const limit = ["text", "unknown", "markdown", "table", "html", "svg"].includes(kind) ? TEXT_PREVIEW_LIMIT : DOCUMENT_PREVIEW_LIMIT;
  if (entry.size > limit) {
    previewMessage(`文件超过 ${limit === TEXT_PREVIEW_LIMIT ? "5 MB" : "50 MB"} 的安全预览上限，可使用下载按钮保存。`, "⇩", "preview-warning");
    return;
  }
  const { frame, ready } = createSandboxFrame(requestId, errorPrefix);
  state.previewController = new AbortController();
  const responsePromise = fetch(contentUrl(entry), { credentials: "same-origin", signal: state.previewController.signal }).then(async (response) => {
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try { message = (await response.json()).detail || message; } catch (_) {}
      throw new Error(message);
    }
    return response.arrayBuffer();
  });
  try {
    const [buffer] = await Promise.all([responsePromise, ready]);
    if (requestId !== state.previewRequest || !frame.contentWindow) return;
    frame.contentWindow.postMessage({
      type: "cryptobox-preview", requestId, kind, name: entry.name,
      mediaType: entry.media_type || "application/octet-stream", buffer,
      theme: resolvedTheme(),
    }, "*", [buffer]);
  } catch (error) {
    if (error.name === "AbortError" || requestId !== state.previewRequest) return;
    releasePreviewResources();
    previewMessage(`${errorPrefix}：${error.message}`, "!", "preview-warning");
  }
}

async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.status?.workspace && options.method && options.method !== "GET") {
    headers["X-Cryptobox-Workspace"] = state.status.workspace;
  }
  if (state.csrf && options.method && options.method !== "GET") headers["X-Cryptobox-CSRF"] = state.csrf;
  if (options.body && !(options.body instanceof Blob) && typeof options.body !== "string") { headers["Content-Type"] = "application/json"; options.body = JSON.stringify(options.body); }
  const response = await fetch(url, { credentials: "same-origin", ...options, headers });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try { message = (await response.json()).detail || message; } catch (_) {}
    const error = new Error(message);
    error.status = response.status;
    error.retryAfter = response.headers.get("Retry-After");
    throw error;
  }
  const type = response.headers.get("content-type") || "";
  return type.includes("application/json") ? response.json() : response;
}

let toastTimer;
function toast(message) {
  const node = document.fullscreenElement === $("#previewPanel") ? $("#previewToast") : $("#toast");
  $("#toast").classList.add("hidden");
  $("#previewToast").classList.add("hidden");
  node.textContent = message;
  node.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.add("hidden"), 3600);
}

function showError(message) {
  const node = $("#accessError");
  node.textContent = message;
  node.classList.remove("hidden");
}

function setStatusPill(label, kind = "") {
  const node = $("#vaultState");
  node.className = `status-pill ${kind}`;
  node.querySelector("span").textContent = label;
  $("#mobileState").textContent = label;
}

function resolvedTheme() {
  if (state.settings.theme !== "system") return state.settings.theme;
  return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyTheme(theme = state.settings.theme) {
  state.settings.theme = theme;
  document.documentElement.dataset.theme = resolvedTheme();
  const frame = document.querySelector("#preview iframe.sandbox-preview");
  if (frame?.contentWindow) frame.contentWindow.postMessage({ type: "cryptobox-preview-theme", theme: resolvedTheme() }, "*");
}

async function loadSettings() {
  try {
    const settings = await api("/api/settings");
    state.settings = settings;
    applyTheme(settings.theme);
    $("#settingsRoot").textContent = settings.root;
    $("#autoLockMinutes").value = settings.auto_lock_minutes;
    const radio = document.querySelector(`input[name="theme"][value="${settings.theme}"]`);
    if (radio) radio.checked = true;
  } catch (_) { applyTheme(); return false; }
  return true;
}

async function refreshStatus() {
  try {
    const wasUnlocked = Boolean(state.status?.unlocked);
    const info = await api("/api/status");
    if (state.status?.workspace && info.workspace !== state.status.workspace) {
      resetWorkspace();
      await loadSettings();
    }
    state.status = info;
    state.csrf = info.csrf;
    syncAutoLockDeadline(info.auto_lock_remaining_seconds);
    if (info.initialized) $("#rootPath").value = info.root;
    $("#rootLabel").textContent = info.root;
    $("#settingsRoot").textContent = info.root;
    if (state.locking) return info;
    if (wasUnlocked && !info.unlocked) state.lockReason = `已因连续 ${state.settings.auto_lock_minutes} 分钟无操作而自动锁定。`;
    if (!info.initialized) showInit();
    else if (!info.unlocked) showUnlock();
    else showWorkspace(info);
    renderOperation(info.operation);
    return info;
  } catch (error) {
    if (error.status === 401) { state.lockReason = "登录已失效，请重新解锁。"; return refreshAccess(); }
    showError(error.message);
    setStatusPill("访问链接无效", "error");
  }
}

async function refreshAccess() {
  try {
    const info = await api("/api/auth/status");
    state.auth = info;
    state.csrf = info.csrf;
    if (info.authenticated) { await loadSettings(); return refreshStatus(); }
    state.status = { initialized: info.initialized, unlocked: false, operation: { phase: "locked" } };
    resetWorkspace();
    if (!info.initialized && info.setup_authorized) showInit();
    else if (!info.initialized) showInitializationRequired();
    else showUnlock();
    return info;
  } catch (error) {
    showError(error.message);
    setStatusPill("无法连接", "error");
  }
}

function stopStatusPolling() {
  if (state.poll) clearInterval(state.poll);
  state.poll = null;
}

function showInit() {
  stopStatusPolling();
  hideAutoLockCountdown();
  closeDrawer();
  closeSettings();
  $(".topbar").classList.remove("workspace-visible");
  document.querySelectorAll(".workspace-header-control").forEach((node) => node.classList.add("hidden"));
  $("#settingsButton").classList.add("hidden");
  $("#workspace").classList.add("hidden");
  $("#accessView").classList.remove("hidden");
  $("#unlockForm").classList.add("hidden");
  $("#initForm").classList.remove("hidden");
  $("#lockNotice").classList.add("hidden");
  $("#accessTitle").textContent = "创建本机保险库";
  $("#accessDescription").textContent = "确认目录后，Cryptobox 会原子加密其中的普通文件。";
  setStatusPill("等待初始化");
  loadPreview();
}

function showInitializationRequired() {
  stopStatusPolling();
  hideAutoLockCountdown();
  closeDrawer();
  closeSettings();
  $(".topbar").classList.remove("workspace-visible");
  document.querySelectorAll(".workspace-header-control").forEach((node) => node.classList.add("hidden"));
  $("#settingsButton").classList.add("hidden");
  $("#workspace").classList.add("hidden");
  $("#accessView").classList.remove("hidden");
  $("#unlockForm").classList.add("hidden");
  $("#initForm").classList.add("hidden");
  $("#accessTitle").textContent = "需要初始化授权";
  $("#accessDescription").textContent = "请使用 Cryptobox 控制台打印的一次性初始化链接。";
  $("#accessError").classList.add("hidden");
  setStatusPill("等待授权");
}

function showUnlock() {
  if (state.viewMode !== "empty") resetWorkspace();
  stopStatusPolling();
  hideAutoLockCountdown();
  closeDrawer();
  closeSettings();
  $(".topbar").classList.remove("workspace-visible");
  document.querySelectorAll(".workspace-header-control").forEach((node) => node.classList.add("hidden"));
  $("#settingsButton").classList.add("hidden");
  $("#workspace").classList.add("hidden");
  $("#accessView").classList.remove("hidden");
  $("#initForm").classList.add("hidden");
  $("#unlockForm").classList.remove("hidden");
  $("#accessTitle").textContent = "解锁你的文件";
  $("#accessDescription").textContent = "输入密码以解锁当前保险箱。";
  const notice = $("#lockNotice");
  if (state.lockReason) { notice.textContent = state.lockReason; notice.classList.remove("hidden"); state.lockReason = ""; }
  else notice.classList.add("hidden");
  setStatusPill("已锁定");
}

function showWorkspace(info) {
  $("#accessView").classList.add("hidden");
  $("#workspace").classList.remove("hidden");
  $(".topbar").classList.add("workspace-visible");
  document.querySelectorAll(".workspace-header-control").forEach((node) => node.classList.remove("hidden"));
  $("#settingsButton").classList.toggle("hidden", !info.unlocked);
  const phase = info.operation.phase;
  setStatusPill(phase === "ready" ? "已保护" : phase === "error" ? "需要处理" : "正在处理", phase === "ready" ? "ready" : phase === "error" ? "error" : "");
  const finishedAt = info.operation.finished_at || null;
  if (!state.treeNodes.size || (finishedAt && finishedAt !== state.operationFinishedAt)) {
    state.operationFinishedAt = finishedAt;
    refreshTreePreservingExpansion();
  }
  if (!state.poll) { state.poll = setInterval(refreshStatus, 1000); window.drive?.syncJobs().catch(err => toast(err.message)); }
  updateAutoLockCountdown();
}

let confirmedRoot = null;
function invalidateRoot() {
  confirmedRoot = null;
  $("#verifiedRoot").textContent = "请先应用目录并核对路径";
  $("#initForm [type=submit]").disabled = true;
  $("#rootSummary").textContent = "等待确认";
}
$("#rootPath").addEventListener("input", invalidateRoot);

async function loadPreview() {
  invalidateRoot();
  $("#rootPath").disabled = true;
  try {
    const summary = await api("/api/init/preview");
    confirmedRoot = summary;
    $("#rootPath").value = summary.root;
    $("#verifiedRoot").textContent = "将加密此目录及其子目录：" + summary.root;
    $("#initForm [type=submit]").disabled = false;
    $("#rootSummary").innerHTML = `<span>文件 ${summary.files.toLocaleString()}</span><span>容量 ${formatBytes(summary.bytes)}</span>`;
  } catch (error) { showError(error.message); }
  finally { $("#rootPath").disabled = false; }
}

function renderOperation(operation) {
  const panel = $("#operationPanel");
  if (!state.locking && !["scanning", "encrypting", "verifying", "error"].includes(operation.phase)) { panel.classList.add("hidden"); return; }
  panel.classList.remove("hidden");
  const labels = { scanning: "正在扫描目录", encrypting: "正在原子加密", verifying: "正在完整校验", error: "处理完成，但存在错误" };
  const encrypting = operation.phase === "encrypting";
  const processed = encrypting ? (operation.encrypted_files || 0) : (operation.processed_files || 0);
  const total = encrypting ? (operation.pending_files || 0) : (operation.total_files || 0);
  $("#operationText").textContent = state.locking ? "正在安全锁定，请稍候" : (labels[operation.phase] || operation.phase);
  $("#operationCount").textContent = encrypting ? `${processed} / ${total} 个新增文件` : `${processed} / ${total}`;
  const ratio = total ? (processed / total) * 100 : 0;
  $("#progressBar").style.width = `${Math.min(100, ratio)}%`;
  const progress = $("#operationProgress");
  progress.setAttribute("aria-valuemax", String(total));
  progress.setAttribute("aria-valuenow", String(processed));
  progress.setAttribute("aria-valuetext", encrypting ? `已加密 ${processed}，共 ${total} 个新增文件` : `${processed} / ${total}`);
  $("#operationErrors").innerHTML = (operation.errors || []).slice(-5).map((item) => `<div>${escapeHtml(item)}</div>`).join("");
}

function makeTreeNode(id, name, parentId = null, depth = 0) {
  return { id, name, parentId, depth, expanded: id === "", loaded: false, loading: false, entries: [], nextOffset: 0, hasMore: false, error: "" };
}

async function fetchTreeNode(nodes, id = "", append = false) {
  let node = nodes.get(id);
  if (!node) {
    node = makeTreeNode(id, id ? "文件夹" : "根目录");
    nodes.set(id, node);
  }
  if (node.loading) return;
  node.loading = true;
  node.error = "";
  try {
    const offset = append ? node.nextOffset : 0;
    const data = await api(`/api/tree?path_id=${encodeURIComponent(id)}&offset=${offset}&limit=500&directories_only=true&sort_by=name&sort_order=asc`);
    node.entries = append
      ? [...new Map([...node.entries, ...data.entries].map(item => [item.id, item])).values()]
      : data.entries;
    node.nextOffset = data.next_offset;
    node.hasMore = data.has_more;
    node.loaded = true;
    for (const entry of data.entries) {
      if (entry.kind === "directory") {
        const existing = nodes.get(entry.id);
        if (existing) { existing.name = entry.name; existing.parentId = id; existing.depth = node.depth + 1; }
        else nodes.set(entry.id, makeTreeNode(entry.id, entry.name, id, node.depth + 1));
      }
    }
  } catch (error) { node.error = error.message; }
  finally { node.loading = false; }
}

async function loadTreeNode(id = "", append = false) {
  let node = state.treeNodes.get(id);
  if (!node) {
    node = makeTreeNode(id, id ? "文件夹" : "根目录");
    state.treeNodes.set(id, node);
  }
  if (node.loading) return;
  node.loading = true;
  renderTree();
  node.loading = false;
  await fetchTreeNode(state.treeNodes, id, append);
  renderTree();
}

function renderTreeEntries(node, container) {
  for (const entry of node.entries) {
    const row = document.createElement("div");
    row.className = `tree-row${state.selectedDirectory === entry.id ? " active" : ""}`;
    row.style.setProperty("--depth", node.depth + 1);
    row.setAttribute("role", "treeitem");
    row.tabIndex = 0;
    row.dataset.id = entry.id;
    row.dataset.kind = entry.kind;
    const child = state.treeNodes.get(entry.id);
    row.setAttribute("aria-expanded", String(Boolean(child?.expanded)));
    row.innerHTML = `<button class="tree-toggle" type="button" aria-expanded="${Boolean(child?.expanded)}" aria-label="${child?.expanded ? "收起" : "展开"} ${escapeHtml(entry.name)}">${TREE_CHEVRON}</button><span class="file-icon" aria-hidden="true">${fileIcon(entry)}</span><button class="tree-name" type="button">${escapeHtml(entry.name)}</button><span></span>`;
    row.querySelector(".tree-toggle").addEventListener("click", () => toggleDirectory(entry.id));
    row.querySelector(".tree-name").addEventListener("click", () => selectDirectory(entry.id));
    row.addEventListener("keydown", (event) => handleTreeKey(event, entry));
    container.appendChild(row);
    if (child?.expanded) {
      if (child.loading) appendTreeMessage(container, child.depth + 1, "正在加载…");
      else if (child.error) appendTreeMessage(container, child.depth + 1, child.error, true);
      else if (child.loaded && !child.entries.length) appendTreeMessage(container, child.depth + 1, "没有子文件夹");
      if (child.loaded) renderTreeEntries(child, container);
    }
  }
  if (node.hasMore) {
    const more = document.createElement("button");
    more.className = "secondary tree-more";
    more.style.setProperty("--depth", node.depth + 1);
    more.textContent = "加载更多";
    more.addEventListener("click", () => loadTreeNode(node.id, true));
    container.appendChild(more);
  }
}

function appendTreeMessage(container, depth, message, error = false) {
  const row = document.createElement("div");
  row.className = `tree-message${error ? " error-text" : ""}`;
  row.style.setProperty("--depth", depth);
  row.textContent = message;
  container.appendChild(row);
}

function captureTreeViewState() {
  const tree = $("#fileTree");
  const active = document.activeElement;
  const row = active?.closest?.(".tree-row");
  let focusTarget = "";
  if (active?.classList?.contains("tree-toggle")) focusTarget = "toggle";
  else if (active?.classList?.contains("tree-name")) focusTarget = "name";
  else if (row === active) focusTarget = "row";
  return {
    scrollTop: tree?.scrollTop || 0,
    focusId: row?.dataset.id ?? null,
    focusTarget,
  };
}

function restoreTreeViewState(viewState) {
  const tree = $("#fileTree");
  if (!tree || !viewState) return;
  tree.scrollTop = viewState.scrollTop;
  if (viewState.focusId === null) return;
  const row = [...tree.querySelectorAll(".tree-row")].find((candidate) => candidate.dataset.id === viewState.focusId);
  if (!row) return;
  const target = viewState.focusTarget === "toggle" ? row.querySelector(".tree-toggle")
    : viewState.focusTarget === "name" ? row.querySelector(".tree-name") : row;
  target?.focus({ preventScroll: true });
}

function renderTree() {
  const tree = $("#fileTree");
  const viewState = captureTreeViewState();
  tree.replaceChildren();
  const root = state.treeNodes.get("");
  if (!root) return;
  const rootRow = document.createElement("div");
  rootRow.className = `tree-row root-row${state.selectedDirectory === "" ? " active" : ""}`;
  rootRow.setAttribute("role", "treeitem");
  rootRow.setAttribute("aria-expanded", "true");
  rootRow.tabIndex = 0;
  rootRow.dataset.id = "";
  rootRow.dataset.kind = "directory";
  rootRow.innerHTML = `<span class="tree-toggle fixed" aria-hidden="true">${TREE_CHEVRON}</span><span class="file-icon">${FILE_ICONS.directory}</span><button class="tree-name" type="button">根目录</button><span></span>`;
  rootRow.querySelector(".tree-name").addEventListener("click", () => selectDirectory(""));
  tree.appendChild(rootRow);
  if (root.loading) appendTreeMessage(tree, 1, "正在加载…");
  else if (root.error) appendTreeMessage(tree, 1, root.error, true);
  else if (root.loaded && !root.entries.length) appendTreeMessage(tree, 1, "没有子文件夹");
  if (root.loaded) renderTreeEntries(root, tree);
  restoreTreeViewState(viewState);
}

async function toggleDirectory(id, force = null) {
  const node = state.treeNodes.get(id);
  if (!node) return;
  node.expanded = force === null ? !node.expanded : force;
  renderTree();
  if (node.expanded && !node.loaded) await loadTreeNode(id);
}

function directoryDisplayName(id) {
  if (!id) return "根目录";
  const breadcrumb = state.directoryBreadcrumbs.find((entry) => entry.id === id);
  if (breadcrumb) return breadcrumb.name;
  return state.treeNodes.get(id)?.name || findTreeEntry(state.treeNodes, id, "directory")?.entry.name || "文件夹";
}

function renderDirectoryBreadcrumbs() {
  const container = $("#directoryBreadcrumbs");
  const crumbs = state.directoryBreadcrumbs.length ? state.directoryBreadcrumbs : [{ id: "", name: "根目录" }];
  $("#directoryUpButton").disabled = crumbs.length < 2;
  container.replaceChildren(...crumbs.map((crumb, index) => {
    const item = document.createElement("li");
    if (index > 0) {
      const separator = document.createElement("span");
      separator.className = "breadcrumb-separator";
      separator.setAttribute("aria-hidden", "true");
      separator.textContent = "›";
      item.appendChild(separator);
    }
    const current = crumb.id === state.selectedDirectory;
    const label = document.createElement(current ? "span" : "button");
    label.textContent = crumb.name;
    label.title = crumb.name;
    if (current) label.setAttribute("aria-current", "page");
    else {
      label.type = "button";
      label.addEventListener("click", () => selectDirectory(crumb.id));
    }
    item.appendChild(label);
    return item;
  }));
  container.scrollLeft = container.scrollWidth;
}

function resetDirectorySearch() {
  state.directoryQuery = "";
  $("#directorySearchInput").value = "";
  $("#directorySearchClear").classList.add("hidden");
}

function changeDirectorySearch(delay = 0) {
  const { value } = $("#directorySearchInput");
  $("#directorySearchClear").classList.toggle("hidden", !value);
  const query = value.trim();
  if (query === state.directoryQuery || state.viewMode !== "directory") return;
  window.drive?.clearSelection();
  state.directoryQuery = query;
  loadDirectoryEntries(false, delay);
}

function sortLabel(sortBy) {
  return { name: "名称", modified: "修改时间", type: "类型", size: "大小" }[sortBy];
}

function openDirectoryEntry(entry) {
  if (entry.kind === "directory") {
    enterDirectoryFromList(entry);
    return;
  }
  captureDirectoryReturnState(entry.id);
  previewFile(entry);
}

function prepareDirectoryTarget() {
  const target = $("#preview");
  if (state.directoryObserver) state.directoryObserver.disconnect();
  state.directoryObserver = null;
  clearDirectoryThumbnails();
  target.classList.remove("empty");
  target.classList.add("directory-mode");
  return target;
}

function createDirectoryStatus() {
  const status = document.createElement("div");
  status.className = "directory-list-status";
  if (state.directoryQuery) status.setAttribute("role", "status");
  if (state.directoryError) {
    status.classList.add("error-text");
    status.textContent = `加载失败：${state.directoryError}`;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "secondary";
    retry.textContent = "重试";
    retry.addEventListener("click", () => loadDirectoryEntries(Boolean(state.directoryEntries.length)));
    status.appendChild(retry);
  } else if (state.directoryLoading && !state.directoryEntries.length) {
    status.textContent = "正在加载文件列表…";
  } else if (!state.directoryEntries.length) {
    status.textContent = state.directoryQuery ? "没有匹配的文件或文件夹" : "此文件夹为空";
  } else if (state.directoryLoading) {
    status.textContent = `正在加载更多… 已显示 ${state.directoryEntries.length} / ${state.directoryTotal}`;
  } else if (state.directoryHasMore) {
    status.textContent = `已显示 ${state.directoryEntries.length} / ${state.directoryTotal}`;
  } else {
    status.textContent = `已显示全部 ${state.directoryTotal} 项`;
  }
  return status;
}

function finishDirectoryRender(target, shell) {
  const mounted = target.firstElementChild === shell;
  shell.querySelector(".directory-list-status")?.remove();
  shell.querySelector(".directory-list-sentinel")?.remove();
  shell.appendChild(createDirectoryStatus());
  const sentinel = document.createElement("div");
  sentinel.className = "directory-list-sentinel";
  sentinel.setAttribute("aria-hidden", "true");
  shell.appendChild(sentinel);
  if (!mounted) target.replaceChildren(shell);

  if (state.directoryHasMore && !state.directoryLoading && !state.directoryError) {
    state.directoryObserver = new IntersectionObserver((entries, observer) => {
      if (observer === state.directoryObserver && state.viewMode === "directory" && entries.some((entry) => entry.isIntersecting)) {
        loadDirectoryEntries(true);
      }
    }, { root: target, rootMargin: "240px 0px" });
    state.directoryObserver.observe(sentinel);
  }
}

function renderDirectoryTable(start = 0) {
  const target = prepareDirectoryTarget();

  const shell = start ? target.firstElementChild : document.createElement("section");
  shell.className = "directory-list-shell";
  shell.setAttribute("aria-label", `${directoryDisplayName(state.selectedDirectory)}的内容`);

  const table = start ? shell.querySelector(".directory-list") : document.createElement("div");
  table.className = "directory-list";
  table.setAttribute("role", "table");
  const header = document.createElement("div");
  header.className = "directory-list-header";
  header.setAttribute("role", "row");
  for (const column of DIRECTORY_SORT_FIELDS) {
    const cell = document.createElement("div");
    cell.className = `directory-column directory-column-${column}`;
    cell.setAttribute("role", "columnheader");
    const active = state.directorySortBy === column;
    cell.setAttribute("aria-sort", active ? (state.directorySortOrder === "asc" ? "ascending" : "descending") : "none");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${sortLabel(column)}${active ? (state.directorySortOrder === "asc" ? " ↑" : " ↓") : ""}`;
    button.addEventListener("click", () => changeDirectorySort(column));
    cell.appendChild(button);
    header.appendChild(cell);
  }
  if (!start) table.appendChild(header);

  for (const entry of state.directoryEntries.slice(start)) {
    const row = document.createElement("div");
    row.className = `directory-list-row${entry.kind === "file" && !entry.encrypted ? " unencrypted" : ""}`;
    row.setAttribute("role", "row");
    row.tabIndex = 0;
    row.dataset.id = entry.id;
    const status = entry.kind === "file" && !entry.encrypted ? '<span class="file-status plain">未加密</span>' : "";
    row.innerHTML = `
      <div class="directory-name-cell" role="cell"><span class="file-icon" aria-hidden="true">${fileIcon(entry)}</span><span class="directory-entry-name">${escapeHtml(entry.name)}</span>${status}</div>
      <div role="cell">${escapeHtml(formatModified(entry.modified))}</div>
      <div role="cell">${escapeHtml(formatFileType(entry))}</div>
      <div role="cell">${entry.kind === "file" ? escapeHtml(formatBytes(entry.size)) : "—"}</div>`;
    window.drive.decorate(row, entry);
    const open = () => window.drive.open(entry);
    row.addEventListener("click", open);
    row.addEventListener("keydown", (event) => {
      if (event.target === row && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); open(); }
    });
    table.appendChild(row);
  }
  if (!start) shell.appendChild(table);
  finishDirectoryRender(target, shell);
}

function installThumbnail(container, entry) {
  if (entry.kind !== "file" || !entry.encrypted || !["image", "svg", "video"].includes(entry.preview_kind)) return;
  let cancelled = false;
  let objectUrl = "";
  let controller = null;
  let media = null;

  const reveal = () => {
    if (!cancelled) container.classList.add("thumbnail-ready");
  };
  const fail = () => {
    if (!cancelled) container.classList.add("thumbnail-failed");
  };
  const load = async () => {
    if (media || cancelled) return;
    if (entry.preview_kind === "video") {
      media = document.createElement("video");
      media.muted = true;
      media.preload = "metadata";
      media.playsInline = true;
      media.tabIndex = -1;
      media.setAttribute("aria-hidden", "true");
      media.addEventListener("loadedmetadata", () => {
        try { media.currentTime = Math.min(0.1, Math.max(0, Number(media.duration || 0) / 2)); }
        catch (_) { reveal(); }
      }, { once: true });
      media.addEventListener("loadeddata", reveal, { once: true });
      media.addEventListener("seeked", reveal, { once: true });
      media.addEventListener("error", fail, { once: true });
      container.appendChild(media);
      media.src = contentUrl(entry);
      return;
    }

    media = document.createElement("img");
    media.alt = "";
    media.decoding = "async";
    media.addEventListener("load", reveal, { once: true });
    media.addEventListener("error", fail, { once: true });
    container.appendChild(media);
    if (entry.preview_kind === "image") {
      media.src = contentUrl(entry);
      return;
    }
    if (entry.size > TEXT_PREVIEW_LIMIT) { fail(); return; }
    controller = new AbortController();
    try {
      const response = await fetch(contentUrl(entry), { credentials: "same-origin", signal: controller.signal });
      if (!response.ok) throw new Error(String(response.status));
      const buffer = await response.arrayBuffer();
      if (cancelled) return;
      objectUrl = URL.createObjectURL(new Blob([buffer], { type: "image/svg+xml" }));
      media.src = objectUrl;
    } catch (error) {
      if (error.name !== "AbortError") fail();
    }
  };

  container._loadThumbnail = load;
  state.directoryThumbnailCleanup.push(() => {
    cancelled = true;
    controller?.abort();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    if (media?.tagName === "VIDEO") {
      media.pause();
      media.removeAttribute("src");
      media.load();
    } else media?.removeAttribute("src");
  });
}

function renderDirectoryGrid(start = 0) {
  const target = start ? $("#preview") : prepareDirectoryTarget();
  const shell = start ? target.firstElementChild : document.createElement("section");
  shell.className = "directory-grid-shell";
  shell.setAttribute("aria-label", `${directoryDisplayName(state.selectedDirectory)}的内容`);
  const grid = start ? shell.querySelector(".directory-grid") : document.createElement("div");
  grid.className = "directory-grid";
  grid.setAttribute("role", "list");

  for (const entry of state.directoryEntries.slice(start)) {
    const item = document.createElement("div");
    item.className = "directory-grid-item";
    item.setAttribute("role", "listitem");
    const card = document.createElement("button");
    card.type = "button";
    card.className = `directory-card${entry.kind === "file" && !entry.encrypted ? " unencrypted" : ""}`;
    card.dataset.id = entry.id;
    card.setAttribute("aria-label", `${entry.kind === "directory" ? "打开文件夹" : "预览文件"} ${entry.name}`);
    const thumb = document.createElement("span");
    thumb.className = "directory-thumbnail";
    thumb.innerHTML = `<span class="directory-thumbnail-icon file-icon" aria-hidden="true">${fileIcon(entry)}</span>`;
    installThumbnail(thumb, entry);
    const name = document.createElement("span");
    name.className = "directory-card-name";
    name.textContent = entry.name;
    const meta = document.createElement("span");
    meta.className = "directory-card-meta";
    meta.textContent = entry.kind === "file" ? `${formatFileType(entry)} · ${formatBytes(entry.size)}` : "文件夹";
    card.append(thumb, name, meta);
    if (entry.kind === "file" && !entry.encrypted) {
      const status = document.createElement("span");
      status.className = "file-status plain";
      status.textContent = "未加密";
      card.appendChild(status);
    }
    card.addEventListener("click", () => window.drive.open(entry));
    window.drive.decorate(item, entry);
    item.appendChild(card);
    grid.appendChild(item);
    if (start && thumb._loadThumbnail) state.directoryThumbnailObserver.observe(thumb);
  }
  if (!start) shell.appendChild(grid);
  finishDirectoryRender(target, shell);
  if (start) return;

  state.directoryThumbnailObserver = new IntersectionObserver((entries) => {
    for (const observed of entries) {
      if (!observed.isIntersecting) continue;
      state.directoryThumbnailObserver?.unobserve(observed.target);
      observed.target._loadThumbnail?.();
    }
  }, { root: target, rootMargin: "160px 0px" });
  for (const thumbnail of grid.querySelectorAll(".directory-thumbnail")) {
    if (thumbnail._loadThumbnail) state.directoryThumbnailObserver.observe(thumbnail);
  }
}

function renderDirectoryList(start = 0) {
  const target = $("#preview");
  const activeItem = target.contains(document.activeElement) ? document.activeElement.dataset.id : null;
  if (state.directoryLayout === "grid") renderDirectoryGrid(start);
  else renderDirectoryTable(start);
  if (activeItem) {
    const item = [...target.querySelectorAll("[data-id]")].find((candidate) => candidate.dataset.id === activeItem);
    item?.focus({ preventScroll: true });
  }
  updateContentControls();
}

async function loadDirectoryEntries(append = false, delay = 0, limit = 50) {
  if (append && state.directoryLoading) return;
  if (!append) {
    state.directoryDirty = false;
    stopDirectoryLoading();
    state.directoryEntries = [];
    state.directoryOffset = 0;
    state.directoryHasMore = false;
    state.directoryTotal = 0;
    $("#preview").scrollTo(0, 0);
  } else if (state.directoryObserver) {
    state.directoryObserver.disconnect();
    state.directoryObserver = null;
  }
  state.directoryLoading = true;
  state.directoryError = "";
  const requestId = ++state.directoryRequest;
  const pathId = state.selectedDirectory;
  const sortBy = state.directorySortBy;
  const sortOrder = state.directorySortOrder;
  const searchTerm = state.directoryQuery;
  const offset = append ? state.directoryOffset : 0;
  const controller = new AbortController();
  state.directoryController = controller;
  if (!append && state.viewMode === "directory") renderDirectoryList();
  try {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (controller.signal.aborted) return;
    const query = new URLSearchParams({
      path_id: pathId,
      offset: String(offset),
      limit: String(limit),
      directories_only: "false",
      sort_by: sortBy,
      sort_order: sortOrder,
    });
    if (searchTerm) query.set("query", searchTerm);
    const data = await api(`/api/tree?${query}`, { signal: controller.signal });
    if (requestId !== state.directoryRequest || pathId !== state.selectedDirectory
      || sortBy !== state.directorySortBy || sortOrder !== state.directorySortOrder
      || searchTerm !== state.directoryQuery) return;
    const breadcrumbs = data.breadcrumbs;
    if (breadcrumbs.length !== state.directoryBreadcrumbs.length || breadcrumbs.some((crumb, index) =>
      crumb.id !== state.directoryBreadcrumbs[index].id || crumb.name !== state.directoryBreadcrumbs[index].name)) {
      state.directoryBreadcrumbs = breadcrumbs;
      renderDirectoryBreadcrumbs();
      if (state.viewMode === "directory") $("#previewTitle").textContent = directoryDisplayName(pathId);
    }
    state.directoryEntries = append ? state.directoryEntries.concat(data.entries) : data.entries;
    state.directoryOffset = data.next_offset;
    state.directoryHasMore = data.has_more;
    state.directoryTotal = data.total_entries;
  } catch (error) {
    if (error.name === "AbortError" || requestId !== state.directoryRequest) return;
    state.directoryError = error.message;
  } finally {
    if (requestId === state.directoryRequest) {
      state.directoryLoading = false;
      state.directoryController = null;
      if (state.viewMode === "directory") {
        if (append && offset && $("#preview [data-id]")) renderDirectoryList(offset);
        else renderDirectoryList();
      } else updatePreviewNavigationControls();
    }
  }
}

async function changeDirectorySort(sortBy, sortOrder = state.directorySortBy === sortBy && state.directorySortOrder === "asc" ? "desc" : "asc") {
  if (state.viewMode !== "directory" || !validDirectorySort(sortBy, sortOrder)) return;
  if (sortBy === state.directorySortBy && sortOrder === state.directorySortOrder) return;
  state.directorySortBy = sortBy;
  state.directorySortOrder = sortOrder;
  try { localStorage.setItem(DIRECTORY_SORT_STORAGE_KEY, JSON.stringify({ sortBy, sortOrder })); } catch (_) {}
  await loadDirectoryEntries(false);
}

async function selectDirectory(id) {
  if (state.locking) return;
  exitPreviewFullscreen();
  clearActivePreview();
  clearDirectoryThumbnails();
  stopDirectoryLoading();
  state.selected = null;
  state.previewEntry = null;
  if (history.state?.preview) history.replaceState(null, "");
  if (id !== state.selectedDirectory) {
    window.drive?.clearSelection();
    resetDirectorySearch();
    state.directoryBreadcrumbs = [];
  }
  state.selectedDirectory = id;
  state.viewMode = "directory";
  state.directoryReturnScrollTop = 0;
  state.directoryReturnScrollLeft = 0;
  state.directoryReturnFocusId = "";
  $("#downloadButton").disabled = true;
  $("#previewTitle").textContent = directoryDisplayName(id);
  renderDirectoryBreadcrumbs();
  updateContentControls();
  renderTree();
  closeDrawerOnMobile();
  await loadDirectoryEntries(false);
}

function enterDirectoryFromList(entry) {
  const parent = state.treeNodes.get(state.selectedDirectory);
  if (parent) {
    parent.expanded = true;
    if (!parent.entries.some((candidate) => candidate.id === entry.id)) parent.entries.push(entry);
    if (!state.treeNodes.has(entry.id)) {
      state.treeNodes.set(entry.id, makeTreeNode(entry.id, entry.name, parent.id, parent.depth + 1));
    }
  }
  selectDirectory(entry.id);
}

function handleTreeKey(event, entry) {
  const rows = [...document.querySelectorAll("#fileTree .tree-row")];
  const index = rows.indexOf(event.currentTarget);
  if (event.key === "ArrowDown") { event.preventDefault(); rows[index + 1]?.focus(); }
  else if (event.key === "ArrowUp") { event.preventDefault(); rows[index - 1]?.focus(); }
  else if (event.key === "ArrowRight") { event.preventDefault(); toggleDirectory(entry.id, true); }
  else if (event.key === "ArrowLeft") { event.preventDefault(); toggleDirectory(entry.id, false); }
  else if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    selectDirectory(entry.id);
  }
}

function findTreeEntry(nodes, id, kind = null) {
  for (const node of nodes.values()) {
    const entry = node.entries.find((candidate) => candidate.id === id && (!kind || candidate.kind === kind));
    if (entry) return { entry, parentId: node.id };
  }
  return null;
}

async function refreshTreePreservingExpansion() {
  const previousNodes = state.treeNodes;
  const expanded = [...previousNodes.values()]
    .filter((node) => node.expanded && node.id)
    .sort((a, b) => a.depth - b.depth)
    .map((node) => node.id);
  const nodesToLoad = new Set(expanded);
  for (let id = state.selectedDirectory; id; id = previousNodes.get(id)?.parentId || "") nodesToLoad.add(id);

  const refreshed = new Map([["", makeTreeNode("", "根目录")]]);
  await fetchTreeNode(refreshed, "");
  const orderedIds = [...nodesToLoad].sort((a, b) => (previousNodes.get(a)?.depth || 0) - (previousNodes.get(b)?.depth || 0));
  for (const id of orderedIds) {
    const node = refreshed.get(id);
    if (!node) continue;
    node.expanded = expanded.includes(id);
    await fetchTreeNode(refreshed, id);
  }
  if (state.locking || !state.status?.unlocked || state.treeNodes !== previousNodes) return;
  const failedNode = [...refreshed.values()].find((node) => node.error);
  if (failedNode) {
    toast(`文件列表刷新失败：${failedNode.error}`);
    return;
  }

  const selectedDirectory = state.selectedDirectory;
  let selectedDirectoryMissing = false;
  if (selectedDirectory && !refreshed.has(selectedDirectory)) {
    // The selected path can be beyond the sidebar's loaded pages.
    try {
      const params = new URLSearchParams({ path_id: selectedDirectory, directories_only: "true", limit: "1" });
      await api(`/api/tree?${params}`);
    } catch (error) {
      selectedDirectoryMissing = error.status === 404 || error.status === 400;
      if (!selectedDirectoryMissing) {
        toast(`文件列表刷新失败：${error.message}`);
        return;
      }
    }
    if (state.locking || !state.status?.unlocked || state.treeNodes !== previousNodes) return;
  }
  const viewState = captureTreeViewState();
  state.treeNodes = refreshed;
  renderTree();
  restoreTreeViewState(viewState);
  if (selectedDirectoryMissing && selectedDirectory === state.selectedDirectory) {
    toast("此前选择的文件夹已不存在，已返回根目录。");
    await selectDirectory("");
  } else if (state.viewMode === "empty") {
    await selectDirectory(state.selectedDirectory);
  } else if (state.viewMode === "directory") {
    await refreshVisibleDirectory();
  } else if (state.previewEntry) {
    state.directoryDirty = true;
    const requestId = state.previewRequest;
    try {
      const response = await fetch(contentUrl(state.previewEntry), { method: "HEAD", credentials: "same-origin" });
      if (requestId !== state.previewRequest) return;
      if (!response.ok) {
        toast("此前选择的文件已不存在或已发生变化。");
        await selectDirectory(state.selectedDirectory);
      } else if (!state.previewNeighborController) loadPreviewNeighbors();
    } catch (_) {
      if (requestId !== state.previewRequest) return;
      toast("无法确认当前预览文件状态，文件列表已刷新。");
      await selectDirectory(state.selectedDirectory);
    }
  } else if (state.viewMode === "file") {
    await selectDirectory(state.selectedDirectory);
  }
}

async function previewFile(entry) {
  if (state.locking) return;
  const fromList = state.viewMode === "directory";
  clearActivePreview();
  clearDirectoryThumbnails();
  stopDirectoryLoading();
  state.viewMode = "file";
  state.previewEntry = entry;
  state.selected = entry.encrypted ? entry : null;
  $("#previewTitle").textContent = entry.name;
  $("#downloadButton").disabled = !entry.encrypted;
  $("#preview").classList.remove("empty", "directory-mode");
  $("#preview").scrollTo(0, 0);
  updateContentControls();
  if (fromList) {
    history.pushState({ preview: true }, "");
    $("#previewCloseButton").focus({ preventScroll: true });
  }
  renderTree();
  loadPreviewNeighbors();
  if (!entry.encrypted) {
    previewMessage("此文件尚未加密或加密未成功，完成重新扫描前不能预览或下载。", "!", "preview-warning");
    return;
  }
  const kind = entry.preview_kind || "unsupported";
  if (["image", "video", "audio", "pdf"].includes(kind)) showNativePreview(entry, kind);
  else if (SANDBOX_KINDS.has(kind)) {
    previewMessage("正在解密并准备安全预览…", "◇");
    await showSandboxPreview(entry, kind, state.previewRequest);
  } else {
    const legacy = ["doc", "xls", "ppt"].includes(entry.name.split(".").pop().toLowerCase());
    previewMessage(legacy ? "旧版 Office 格式暂不支持网页解析，可使用下载按钮保存。" : "此格式没有可用的安全网页预览器，可使用下载按钮保存。", "⇩", "", {
      label: "尝试以文本打开", handler: async () => {
        clearActivePreview();
        previewMessage("正在解密并尝试以 UTF-8 文本打开…", "◇");
        await showSandboxPreview(entry, "text", state.previewRequest, "无法作为 UTF-8 文本打开");
      },
    });
  }
}

window.addEventListener("popstate", () => {
  if (state.viewMode !== "file") return;
  if (previewIsFullscreen()) {
    exitPreviewFullscreen();
    history.pushState({ preview: true }, "");
  } else closeFilePreview(true);
});

async function refreshVisibleDirectory() {
  const count = state.directoryEntries.length;
  const scroll = $("#preview").scrollTop;
  const version = state.directoryRequest;
  const dir = state.selectedDirectory;
  await loadDirectoryEntries(false, 0, Math.max(50, Math.min(count, 1000)));
  if (state.viewMode === "directory" && version + 1 === state.directoryRequest && dir === state.selectedDirectory) {
    $("#preview").scrollTop = scroll;
  }
}

function closeFilePreview(fromHistory = false) {
  if (state.viewMode !== "file") return;
  if (fromHistory !== true && history.state?.preview) history.back();
  const fullscreenExit = exitPreviewFullscreen();
  clearActivePreview();
  state.selected = null;
  state.previewEntry = null;
  state.viewMode = "directory";
  $("#downloadButton").disabled = true;
  $("#previewTitle").textContent = directoryDisplayName(state.selectedDirectory);
  renderDirectoryList();
  restoreDirectoryReturnState();
  if (state.directoryDirty) {
    state.directoryDirty = false;
    refreshVisibleDirectory().then(() => {
      if (state.viewMode === "directory") restoreDirectoryReturnState();
    });
  }
  if (fullscreenExit) {
    const requestId = state.previewRequest;
    fullscreenExit.then(() => {
      if (state.viewMode === "directory" && state.previewRequest === requestId) restoreDirectoryReturnState();
    });
  }
}

async function loadPreviewNeighbors() {
  const controller = new AbortController();
  state.previewNeighborController = controller;
  updatePreviewNavigationControls();
  const params = new URLSearchParams({
    file_id: state.previewEntry.id,
    query: state.directoryQuery,
    path_id: state.selectedDirectory,
    sort_by: state.directorySortBy,
    sort_order: state.directorySortOrder,
  });
  try {
    const neighbors = await api(`/api/tree/neighbors?${params}`, { signal: controller.signal });
    if (state.previewNeighborController === controller) state.previewNeighbors = neighbors;
  } catch (error) {
    if (state.previewNeighborController === controller && error.name !== "AbortError") {
      state.previewNeighbors = null;
      toast(`无法加载相邻文件：${error.message}`);
    }
  } finally {
    if (state.previewNeighborController === controller) {
      state.previewNeighborController = null;
      updatePreviewNavigationControls();
    }
  }
}

async function navigatePreview(direction) {
  if (state.viewMode !== "file" || !state.previewEntry || state.previewNeighborController || state.locking) return;
  const requestId = state.previewRequest;
  if (!state.previewNeighbors) await loadPreviewNeighbors();
  if (requestId !== state.previewRequest || state.locking) return;
  const target = state.previewNeighbors?.[direction < 0 ? "previous" : "next"];
  if (target) await previewFile(target);
}

function resetWorkspace() {
  window.drive?.reset();
  $("#toast").classList.add("hidden");
  state.directoryDirty = false;
  exitPreviewFullscreen();
  clearActivePreview();
  clearDirectoryThumbnails();
  stopDirectoryLoading();
  state.selected = null;
  state.previewEntry = null;
  state.selectedDirectory = "";
  state.treeNodes = new Map();
  state.directoryEntries = [];
  state.directoryBreadcrumbs = [];
  resetDirectorySearch();
  state.directoryOffset = 0;
  state.directoryHasMore = false;
  state.directoryTotal = 0;
  state.directoryError = "";
  state.directoryReturnScrollTop = 0;
  state.directoryReturnScrollLeft = 0;
  state.directoryReturnFocusId = "";
  state.viewMode = "empty";
  state.operationFinishedAt = null;
  $("#downloadButton").disabled = true;
  $("#previewTitle").textContent = "选择文件夹";
  $("#preview").classList.remove("directory-mode");
  previewMessage("从左侧选择文件夹以浏览文件", "◇");
  updateContentControls();
  $("#fileTree").replaceChildren();
}

function syncAutoLockDeadline(remainingSeconds) {
  state.autoLockDeadlineMs = Number.isFinite(remainingSeconds) ? Date.now() + Number(remainingSeconds) * 1000 : null;
}

function hideAutoLockCountdown() {
  state.autoLockDeadlineMs = null;
  $("#autoLockCountdown").classList.add("hidden");
  $("#footerDivider").classList.add("hidden");
}

function updateAutoLockCountdown() {
  const node = $("#autoLockCountdown");
  if (!state.status?.unlocked && !state.locking) { hideAutoLockCountdown(); return; }
  node.className = "footer-countdown";
  node.classList.remove("hidden");
  $("#footerDivider").classList.remove("hidden");
  if (state.locking) {
    node.textContent = "正在锁定…";
    node.classList.add("locking");
    return;
  }
  if (state.mediaPlaying) {
    node.textContent = "播放中 · 自动锁定已暂停";
    node.classList.add("paused");
    return;
  }
  const remaining = Math.max(0, Math.ceil(((state.autoLockDeadlineMs || Date.now()) - Date.now()) / 1000));
  const minutes = Math.floor(remaining / 60);
  const seconds = remaining % 60;
  node.textContent = `自动锁定 ${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

async function reportActivity(force = false) {
  if (!state.status?.unlocked || state.locking || state.checkingAutoLock) return;
  const now = Date.now();
  if (!force && (state.activityRequest || now - state.lastActivityReportAt < ACTIVITY_REPORT_INTERVAL)) return;
  state.lastActivityReportAt = now;
  const request = api("/api/activity", { method: "POST" });
  state.activityRequest = request;
  try {
    const result = await request;
    syncAutoLockDeadline(result.auto_lock_remaining_seconds);
    updateAutoLockCountdown();
  } catch (_) {
    await refreshAccess();
  } finally {
    if (state.activityRequest === request) state.activityRequest = null;
  }
}

function recordActivity() {
  reportActivity(false);
}

async function autoLockCheck() {
  updateAutoLockCountdown();
  if (!state.status?.unlocked || state.locking || state.mediaPlaying || state.autoLockDeadlineMs === null) return;
  if (Date.now() >= state.autoLockDeadlineMs) {
    state.checkingAutoLock = true;
    try { await refreshStatus(); }
    finally { state.checkingAutoLock = false; }
  }
}

async function lockVault(automatic = false) {
  if (state.locking || !state.status?.unlocked) return;
  state.locking = true;
  $("#settingsButton").classList.add("hidden");
  updateAutoLockCountdown();
  closeDrawer();
  closeSettings();
  const fullscreenExit = exitPreviewFullscreen();
  clearActivePreview();
  setStatusPill("正在安全锁定");
  renderOperation(state.status.operation || {});
  try {
    await api("/api/lock", { method: "POST" });
    await fullscreenExit;
    resetWorkspace();
    state.status.unlocked = false;
    if (automatic) state.lockReason = `已因连续 ${state.settings.auto_lock_minutes} 分钟无操作而自动锁定。`;
  } catch (error) { toast(error.message); }
  finally { state.locking = false; await refreshAccess(); }
}

function openDrawer() {
  if (MOBILE_LAYOUT.matches) {
    state.drawerOpen = true;
    $("#sidebar").classList.add("open");
    $("#drawerScrim").classList.remove("hidden");
    $("#drawerButton").setAttribute("aria-expanded", "true");
    document.body.classList.add("drawer-open");
  }
}

function closeDrawer() {
  state.drawerOpen = false;
  $("#sidebar")?.classList.remove("open");
  $("#drawerScrim")?.classList.add("hidden");
  $("#drawerButton")?.setAttribute("aria-expanded", "false");
  document.body.classList.remove("drawer-open");
}

function closeDrawerOnMobile() { if (MOBILE_LAYOUT.matches) closeDrawer(); }

async function openSettings() {
  if (!state.status?.unlocked || state.locking) return;
  if (!await loadSettings()) return toast("设置读取失败，请重试");
  if (!state.status?.unlocked || state.locking) return;
  $("#settingsError").classList.add("hidden");
  $("#settingsRoot").textContent = state.status?.root || state.settings.root || "";
  $("#autoLockMinutes").value = state.settings.auto_lock_minutes;
  const radio = document.querySelector(`input[name="theme"][value="${state.settings.theme}"]`);
  if (radio) radio.checked = true;
  $("#modalBackdrop").classList.remove("hidden");
  setTimeout(() => $("#autoLockMinutes").focus(), 0);
}

function closeSettings() {
  $("#modalBackdrop").classList.add("hidden");
  applyTheme(state.settings.theme);
}

async function switchRoot() {
  const path = prompt("当前目录：" + state.status.root + "\n输入运行服务的电脑上的绝对路径", state.status?.root || "");
  if (!path || path === state.status?.root) return;
  if (!confirm("将锁定当前保险箱并切换到：" + path)) return;
  try {
    await api("/api/root", { method: "PUT", body: { path } });
    resetWorkspace();
    closeSettings();
    await refreshAccess();
  } catch (error) { toast(error.message); }
}

$("#unlockForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#accessError").classList.add("hidden");
  try {
    await api("/api/unlock", { method: "POST", body: { password: $("#unlockPassword").value } });
    $("#unlockPassword").value = "";
    await refreshAccess();
  } catch (error) { showError(error.message); }
});

$("#initForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#accessError").classList.add("hidden");
  try {
    if (!confirmedRoot || $("#rootPath").value !== confirmedRoot.root) return invalidateRoot();
    $("#initForm [type=submit]").disabled = true;
    await api("/api/init", { method: "POST", body: { confirmation: confirmedRoot.confirmation, password: $("#initPassword").value, password_confirmation: $("#initConfirmation").value } });
    $("#initPassword").value = $("#initConfirmation").value = "";
    await refreshAccess();
  } catch (error) {
    if (/already initialized/i.test(error.message)) await refreshAccess();
    else { showError(error.message); if (error.status === 409) invalidateRoot(); else $("#initForm [type=submit]").disabled = false; }
  }
});

$("#applyRoot").addEventListener("click", async () => {
  invalidateRoot();
  try { await api("/api/root", { method: "PUT", body: { path: $("#rootPath").value } }); await refreshAccess(); }
  catch (error) { showError(error.message); }
});
$("#switchRootButton").addEventListener("click", switchRoot);
$("#settingsSwitchRoot").addEventListener("click", switchRoot);
$("#rescanButton").addEventListener("click", async () => { try { await api("/api/rescan", { method: "POST" }); } catch (error) { toast(error.message); } });
$("#verifyButton").addEventListener("click", async () => { closeSettings(); try { await api("/api/verify", { method: "POST" }); toast("完整校验已开始"); } catch (error) { toast(error.message); } });
$("#lockButton").addEventListener("click", () => lockVault(false));
$("#shutdownButton").addEventListener("click", async () => {
  closeSettings();
  if (confirm("确定退出 Cryptobox？")) {
    try { await api("/api/shutdown", { method: "POST" }); document.body.innerHTML = '<div class="access-card"><h1>Cryptobox 已安全退出</h1><p>现在可以关闭此页面。</p></div>'; }
    catch (error) { toast(error.message); }
  }
});
$("#downloadButton").addEventListener("click", () => { if (state.selected) window.location.href = `/api/download/${encodeURIComponent(state.selected.id)}`; });
$("#listViewButton").addEventListener("click", () => setDirectoryLayout("list"));
$("#gridViewButton").addEventListener("click", () => setDirectoryLayout("grid"));
$("#directoryUpButton").addEventListener("click", () => {
  const parent = state.directoryBreadcrumbs.at(-2);
  if (parent) selectDirectory(parent.id);
});
$("#directorySearch").addEventListener("submit", (event) => {
  event.preventDefault();
  changeDirectorySearch();
});
$("#directorySearchInput").addEventListener("input", (event) => {
  if (!event.isComposing) changeDirectorySearch(180);
});
$("#directorySearchInput").addEventListener("compositionend", () => changeDirectorySearch(180));
$("#directorySearchClear").addEventListener("click", () => {
  const input = $("#directorySearchInput");
  input.value = "";
  input.focus();
  changeDirectorySearch();
});
$("#directorySortField").addEventListener("change", (event) => changeDirectorySort(event.target.value, state.directorySortOrder));
$("#directorySortDirection").addEventListener("change", (event) => changeDirectorySort(state.directorySortBy, event.target.value));
$("#previewCloseButton").addEventListener("click", closeFilePreview);
$("#previewPreviousButton").addEventListener("click", () => navigatePreview(-1));
$("#previewNextButton").addEventListener("click", () => navigatePreview(1));
$("#previewFullscreenButton").addEventListener("click", togglePreviewFullscreen);
document.addEventListener("fullscreenchange", updatePreviewFullscreenControls);
$("#exportFolderButton").addEventListener("click", async () => {
  try {
    const result = await api("/api/export-ticket", { method: "POST", body: { ids: [state.selectedDirectory] } });
    window.location.href = result.url;
  } catch (error) { toast(error.message); }
});
$("#passwordButton").addEventListener("click", () => { closeSettings(); window.drive.password(); });

$("#settingsButton").addEventListener("click", openSettings);
$("#settingsCloseButton").addEventListener("click", closeSettings);
$("#settingsCancelButton").addEventListener("click", closeSettings);
$("#modalBackdrop").addEventListener("click", (event) => { if (event.target === $("#modalBackdrop")) closeSettings(); });
$("#settingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const autoLock = Number($("#autoLockMinutes").value);
  const theme = document.querySelector('input[name="theme"]:checked')?.value || "system";
  const errorNode = $("#settingsError");
  errorNode.classList.add("hidden");
  try {
    const settings = await api("/api/settings", { method: "PUT", body: { auto_lock_minutes: autoLock, theme } });
    state.settings = settings;
    applyTheme(theme);
    syncAutoLockDeadline(autoLock * 60);
    updateAutoLockCountdown();
    closeSettings();
    toast("设置已保存");
  } catch (error) { errorNode.textContent = error.message; errorNode.classList.remove("hidden"); }
});
document.querySelectorAll('input[name="theme"]').forEach((input) => input.addEventListener("change", () => {
  document.documentElement.dataset.theme = input.value === "system"
    ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark")
    : input.value;
}));

$("#drawerButton").addEventListener("click", openDrawer);
$("#drawerCloseButton").addEventListener("click", closeDrawer);
$("#drawerScrim").addEventListener("click", closeDrawer);
document.addEventListener("keydown", (event) => {
  if (event.repeat) return;
  const settingsOpen = !$("#modalBackdrop").classList.contains("hidden");
  if ($("#driveDialog").open) return;
  if (event.key === "Escape") {
    if (previewIsFullscreen() || state.fullscreenTransition) exitPreviewFullscreen();
    else if (settingsOpen) closeSettings();
    else if (state.drawerOpen) closeDrawer();
    else closeFilePreview();
    return;
  }
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  if (state.viewMode !== "file" || state.locking || settingsOpen || state.drawerOpen || event.defaultPrevented
    || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const target = event.target;
  if (target.closest?.("input, select, textarea, audio, video, iframe, .media-toolbar, .video-controls")
    || target.isContentEditable) return;
  if (target !== document.body && !$("#previewPanel").contains(target)) return;
  event.preventDefault();
  navigatePreview(event.key === "ArrowUp" ? -1 : 1);
});

const systemTheme = matchMedia("(prefers-color-scheme: light)");
systemTheme.addEventListener("change", () => { if (state.settings.theme === "system") applyTheme("system"); });
for (const eventName of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"]) {
  window.addEventListener(eventName, recordActivity, { passive: true });
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) autoLockCheck(); });
window.addEventListener("focus", autoLockCheck, true);
state.activityTimer = setInterval(autoLockCheck, 1000);

async function loadVersion() {
  try {
    const info = await api("/api/version");
    if ($("#appVersion") && info.version) $("#appVersion").textContent = `Cryptobox v${info.version}`;
  } catch (_) {}
}

applyTheme("system");
updateDirectoryLayoutControls();
refreshAccess();
loadVersion();
