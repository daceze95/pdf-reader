/* Ribbon — PDF read-aloud PWA
   All data stays on-device: IndexedDB holds the PDF blobs and reading
   sessions (page + sentence position, chosen voice, chosen speed). */

pdfjsLib.GlobalWorkerOptions.workerSrc =
  "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

// ---------------------------------------------------------------- storage
const DB_NAME = "ribbon-db";
const DB_VERSION = 1;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("documents")) {
        db.createObjectStore("documents", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("sessions")) {
        db.createObjectStore("sessions", { keyPath: "docId" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(db, store, mode) {
  return db.transaction(store, mode).objectStore(store);
}
function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const Store = {
  async putDocument(doc) {
    const db = await openDB();
    return reqToPromise(tx(db, "documents", "readwrite").put(doc));
  },
  async getDocument(id) {
    const db = await openDB();
    return reqToPromise(tx(db, "documents", "readonly").get(id));
  },
  async allDocuments() {
    const db = await openDB();
    return reqToPromise(tx(db, "documents", "readonly").getAll());
  },
  async deleteDocument(id) {
    const db = await openDB();
    await reqToPromise(tx(db, "documents", "readwrite").delete(id));
    const db2 = await openDB();
    return reqToPromise(tx(db2, "sessions", "readwrite").delete(id));
  },
  async putSession(session) {
    const db = await openDB();
    return reqToPromise(tx(db, "sessions", "readwrite").put(session));
  },
  async getSession(docId) {
    const db = await openDB();
    return reqToPromise(tx(db, "sessions", "readonly").get(docId));
  },
};

function makeId(file) {
  return `${file.name}-${file.size}-${file.lastModified}`;
}

// ---------------------------------------------------------------- sentence split
// Splits extracted page text into speakable chunks. Sentence-level (not
// word-level) chunking is deliberate: the Web Speech API's rate can only be
// set per-utterance, and native pause()/resume() is unreliable across
// browsers, so re-speaking from a stored sentence index is the resumable unit.
function splitSentences(text) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const matches = clean.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g);
  return (matches || [clean]).map((s) => s.trim()).filter(Boolean);
}

// ---------------------------------------------------------------- app state
const el = (id) => document.getElementById(id);

const state = {
  db: null,
  pdf: null,
  docId: null,
  docName: null,
  numPages: 0,
  pageNum: 1,
  sentences: [],
  sentIdx: 0,
  playing: false,
  rate: 1.0,
  voiceURI: null,
  wakeLock: null,
  seekDragging: false,
  saveTimer: null,
  pageTextCache: new Map(),
};

const els = {
  screenLibrary: el("screen-library"),
  screenReader: el("screen-reader"),
  backBtn: el("backBtn"),
  docTitle: el("docTitle"),
  brandLabel: el("brandLabel"),
  addPdfBtn: el("addPdfBtn"),
  fileInput: el("fileInput"),
  docList: el("docList"),
  pageStage: el("pageStage"),
  stageEmpty: el("stageEmpty"),
  canvas: el("pdfCanvas"),
  captionBar: el("captionBar"),
  pageReadout: el("pageReadout"),
  savedIndicator: el("savedIndicator"),
  playBtn: el("playBtn"),
  playIcon: el("playIcon"),
  pauseIcon: el("pauseIcon"),
  prevSentBtn: el("prevSentBtn"),
  nextSentBtn: el("nextSentBtn"),
  speedDown: el("speedDown"),
  speedUp: el("speedUp"),
  speedVal: el("speedVal"),
  voiceSelect: el("voiceSelect"),
  wakeToggle: el("wakeToggle"),
  seekFill: el("seekFill"),
  seekHandle: el("seekHandle"),
  ribbonSeek: el("ribbonSeek"),
  bgBanner: el("bgBanner"),
  bannerDismiss: el("bannerDismiss"),
};

// ---------------------------------------------------------------- library screen
async function refreshLibrary() {
  const docs = await Store.allDocuments();
  docs.sort((a, b) => b.addedAt - a.addedAt);
  els.docList.innerHTML = "";

  if (!docs.length) {
    els.docList.innerHTML = `<div class="empty-state">Nothing here yet. Add a PDF above — lecture notes, a past paper, a textbook chapter — and Ribbon will remember exactly where you left off.</div>`;
    return;
  }

  for (const doc of docs) {
    const session = await Store.getSession(doc.id);
    const pct = session && doc.numPages ? Math.round((session.pageNum / doc.numPages) * 100) : 0;

    const card = document.createElement("button");
    card.className = "doc-card";
    card.innerHTML = `
      <div class="thumb"></div>
      <div class="meta">
        <div class="name">${escapeHtml(doc.name)}</div>
        <div class="sub">${session ? `page ${session.pageNum} of ${doc.numPages} · ${pct}%` : `${doc.numPages} pages`}</div>
      </div>
      <button class="delete-btn" aria-label="Delete ${escapeHtml(doc.name)}">
        <svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>
      </button>`;
    card.addEventListener("click", (e) => {
      if (e.target.closest(".delete-btn")) return;
      openDocument(doc.id);
    });
    card.querySelector(".delete-btn").addEventListener("click", async (e) => {
      e.stopPropagation();
      if (confirm(`Remove "${doc.name}" from your library?`)) {
        await Store.deleteDocument(doc.id);
        refreshLibrary();
      }
    });
    els.docList.appendChild(card);
  }
}

function escapeHtml(s) {
  const d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML;
}

els.addPdfBtn.addEventListener("click", () => els.fileInput.click());
els.fileInput.addEventListener("change", async () => {
  const file = els.fileInput.files[0];
  if (!file) return;
  await addPdf(file);
  els.fileInput.value = "";
});

async function addPdf(file) {
  const id = makeId(file);
  const arrayBuf = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuf.slice(0) });
  const pdf = await loadingTask.promise;
  await Store.putDocument({
    id,
    name: file.name.replace(/\.pdf$/i, ""),
    numPages: pdf.numPages,
    blob: file,
    addedAt: Date.now(),
  });
  await refreshLibrary();
  openDocument(id);
}

// ---------------------------------------------------------------- reader screen
function showScreen(name) {
  els.screenLibrary.classList.toggle("active", name === "library");
  els.screenReader.classList.toggle("active", name === "reader");
  els.backBtn.classList.toggle("hidden", name === "library");
  els.brandLabel.classList.toggle("hidden", name === "reader");
  els.docTitle.classList.toggle("hidden", name !== "reader");
}
els.backBtn.addEventListener("click", () => {
  stopSpeaking();
  showScreen("library");
  refreshLibrary();
});

async function openDocument(id) {
  stopSpeaking();
  const doc = await Store.getDocument(id);
  if (!doc) return;

  state.docId = id;
  state.docName = doc.name;
  state.pageTextCache.clear();
  els.docTitle.textContent = doc.name;

  const arrayBuf = await doc.blob.arrayBuffer();
  state.pdf = await pdfjsLib.getDocument({ data: arrayBuf }).promise;
  state.numPages = state.pdf.numPages;

  const session = await Store.getSession(id);
  state.pageNum = session?.pageNum || 1;
  state.sentIdx = session?.sentIdx || 0;
  state.rate = session?.rate || 1.0;
  state.voiceURI = session?.voiceURI || state.voiceURI;
  updateSpeedLabel();

  showScreen("reader");
  await loadPage(state.pageNum, { resumeSentence: state.sentIdx });
}

async function loadPage(pageNum, { resumeSentence = 0 } = {}) {
  if (pageNum < 1 || pageNum > state.numPages) return;
  stopSpeaking();
  state.pageNum = pageNum;
  state.sentIdx = 0;

  els.stageEmpty.classList.remove("hidden");
  els.stageEmpty.textContent = "Loading page…";
  els.canvas.classList.add("hidden");

  const page = await state.pdf.getPage(pageNum);

  // render
  const container = els.pageStage.getBoundingClientRect();
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = Math.min(
    (container.width - 48) / baseViewport.width,
    (container.height - 24) / baseViewport.height,
    2.2
  );
  const viewport = page.getViewport({ scale: Math.max(scale, 0.4) });
  const canvas = els.canvas;
  const ctx = canvas.getContext("2d");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  await page.render({ canvasContext: ctx, viewport }).promise;
  els.stageEmpty.classList.add("hidden");
  els.canvas.classList.remove("hidden");

  // extract text
  let sentences = state.pageTextCache.get(pageNum);
  if (!sentences) {
    const content = await page.getTextContent();
    const text = content.items.map((it) => it.str).join(" ");
    sentences = splitSentences(text);
    state.pageTextCache.set(pageNum, sentences);
  }
  state.sentences = sentences;
  state.sentIdx = Math.min(resumeSentence, Math.max(sentences.length - 1, 0));

  updatePageReadout();
  updateCaption();
  updateSeekUI();
}

function updatePageReadout() {
  els.pageReadout.textContent = `Page ${state.pageNum} / ${state.numPages}`;
}

function updateCaption() {
  if (!state.sentences.length) {
    els.captionBar.textContent = "This page has no extractable text (likely a scanned image).";
    return;
  }
  const cur = state.sentences[state.sentIdx];
  els.captionBar.innerHTML = `<mark>${escapeHtml(cur)}</mark>`;
  const node = els.captionBar.querySelector("mark");
  if (node) node.scrollIntoView({ block: "nearest" });
}

function updateSeekUI() {
  const pct = state.numPages > 1 ? (state.pageNum - 1) / (state.numPages - 1) : 0;
  els.seekFill.style.height = `${(1 - pct) * 100}%`;
  els.seekHandle.style.top = `${pct * 100}%`;
  els.seekHandle.setAttribute("aria-valuenow", state.pageNum);
  els.seekHandle.setAttribute("aria-valuemax", state.numPages);
  els.seekHandle.setAttribute("aria-valuetext", `Page ${state.pageNum} of ${state.numPages}`);
}

// ---------------------------------------------------------------- ribbon seek (drag to jump pages)
function seekFromClientY(clientY) {
  const rect = els.ribbonSeek.querySelector(".track").getBoundingClientRect();
  let pct = (clientY - rect.top) / rect.height;
  pct = Math.max(0, Math.min(1, pct));
  const page = Math.round(pct * (state.numPages - 1)) + 1;
  return page;
}
function bindDrag() {
  const handle = els.seekHandle;
  const onMove = (clientY) => {
    const page = seekFromClientY(clientY);
    if (page !== state.pageNum) loadPage(page).then(saveSession);
  };
  handle.addEventListener("pointerdown", (e) => {
    state.seekDragging = true;
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener("pointermove", (e) => {
    if (state.seekDragging) onMove(e.clientY);
  });
  handle.addEventListener("pointerup", (e) => {
    state.seekDragging = false;
    handle.releasePointerCapture(e.pointerId);
  });
  handle.addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp") { loadPage(state.pageNum - 1).then(saveSession); }
    if (e.key === "ArrowDown") { loadPage(state.pageNum + 1).then(saveSession); }
  });
  els.ribbonSeek.querySelector(".track").addEventListener("click", (e) => {
    const page = seekFromClientY(e.clientY);
    loadPage(page).then(saveSession);
  });
}
bindDrag();

window.addEventListener("resize", () => {
  if (state.pdf && els.screenReader.classList.contains("active")) {
    loadPage(state.pageNum, { resumeSentence: state.sentIdx });
  }
});

// ---------------------------------------------------------------- TTS engine
const synth = window.speechSynthesis;
let currentUtterance = null;
let voicesReady = false;

function populateVoices() {
  const voices = synth.getVoices().filter((v) => v.lang.startsWith("en") || v.default);
  const list = voices.length ? voices : synth.getVoices();
  els.voiceSelect.innerHTML = "";
  list.forEach((v) => {
    const opt = document.createElement("option");
    opt.value = v.voiceURI;
    opt.textContent = `${v.name} (${v.lang})${v.localService ? "" : " · online"}`;
    els.voiceSelect.appendChild(opt);
  });
  if (state.voiceURI && list.some((v) => v.voiceURI === state.voiceURI)) {
    els.voiceSelect.value = state.voiceURI;
  } else if (list.length) {
    // Prefer a voice that sounds least robotic by name heuristic, else first.
    const preferred = list.find((v) => /natural|neural|enhanced|premium/i.test(v.name)) || list[0];
    els.voiceSelect.value = preferred.voiceURI;
    state.voiceURI = preferred.voiceURI;
  }
  voicesReady = true;
}
populateVoices();
if (typeof synth.onvoiceschanged !== "undefined") {
  synth.onvoiceschanged = populateVoices;
}

els.voiceSelect.addEventListener("change", () => {
  state.voiceURI = els.voiceSelect.value;
  saveSession();
  if (state.playing) speakCurrentSentence();
});

function getSelectedVoice() {
  return synth.getVoices().find((v) => v.voiceURI === state.voiceURI) || null;
}

function speakCurrentSentence() {
  synth.cancel();
  const text = state.sentences[state.sentIdx];
  if (!text) {
    advancePage(1);
    return;
  }
  const utt = new SpeechSynthesisUtterance(text);
  utt.rate = state.rate;
  const voice = getSelectedVoice();
  if (voice) utt.voice = voice;
  utt.onend = () => {
    if (!state.playing) return;
    if (state.sentIdx < state.sentences.length - 1) {
      state.sentIdx += 1;
      updateCaption();
      queueSave();
      speakCurrentSentence();
    } else {
      advancePage(1, { autoplay: true });
    }
  };
  utt.onerror = () => {
    if (state.playing) setPlaying(false);
  };
  currentUtterance = utt;
  synth.speak(utt);
  updateMediaSession();
}

async function advancePage(delta, { autoplay = false } = {}) {
  const next = state.pageNum + delta;
  if (next < 1 || next > state.numPages) {
    setPlaying(false);
    return;
  }
  await loadPage(next);
  saveSession();
  if (autoplay) {
    setPlaying(true);
  }
}

function setPlaying(playing) {
  state.playing = playing;
  els.playIcon.classList.toggle("hidden", playing);
  els.pauseIcon.classList.toggle("hidden", !playing);
  els.playBtn.setAttribute("aria-label", playing ? "Pause" : "Play");
  if (playing) {
    if (!state.sentences.length) {
      state.playing = false;
      els.playIcon.classList.remove("hidden");
      els.pauseIcon.classList.add("hidden");
      return;
    }
    speakCurrentSentence();
    requestWakeLockIfEnabled();
  } else {
    synth.cancel();
    releaseWakeLock();
    saveSession();
  }
  updateMediaSession();
}

function stopSpeaking() {
  state.playing = false;
  synth.cancel();
  releaseWakeLock();
  if (els.playIcon) {
    els.playIcon.classList.remove("hidden");
    els.pauseIcon.classList.add("hidden");
  }
}

els.playBtn.addEventListener("click", () => setPlaying(!state.playing));

els.prevSentBtn.addEventListener("click", () => {
  if (state.sentIdx > 0) {
    state.sentIdx -= 1;
    updateCaption();
    queueSave();
    if (state.playing) speakCurrentSentence();
  } else if (state.pageNum > 1) {
    loadPage(state.pageNum - 1).then(() => {
      state.sentIdx = Math.max(state.sentences.length - 1, 0);
      updateCaption();
      if (state.playing) speakCurrentSentence();
    });
  }
});
els.nextSentBtn.addEventListener("click", () => {
  if (state.sentIdx < state.sentences.length - 1) {
    state.sentIdx += 1;
    updateCaption();
    queueSave();
    if (state.playing) speakCurrentSentence();
  } else {
    advancePage(1, { autoplay: state.playing });
  }
});

// ---------------------------------------------------------------- speed
const SPEEDS = [0.5, 0.6, 0.75, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5];
function updateSpeedLabel() {
  els.speedVal.textContent = `${state.rate.toFixed(2).replace(/0$/, "").replace(/\.$/, ".0")}×`;
}
function stepSpeed(dir) {
  const idx = SPEEDS.reduce((best, v, i) => (Math.abs(v - state.rate) < Math.abs(SPEEDS[best] - state.rate) ? i : best), 0);
  const newIdx = Math.max(0, Math.min(SPEEDS.length - 1, idx + dir));
  state.rate = SPEEDS[newIdx];
  updateSpeedLabel();
  saveSession();
  if (state.playing) speakCurrentSentence();
}
els.speedUp.addEventListener("click", () => stepSpeed(1));
els.speedDown.addEventListener("click", () => stepSpeed(-1));

// ---------------------------------------------------------------- session persistence
function queueSave() {
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveSession, 600);
}
async function saveSession() {
  if (!state.docId) return;
  await Store.putSession({
    docId: state.docId,
    pageNum: state.pageNum,
    sentIdx: state.sentIdx,
    rate: state.rate,
    voiceURI: state.voiceURI,
    updatedAt: Date.now(),
  });
  els.savedIndicator.classList.add("show");
  clearTimeout(saveSession._t);
  saveSession._t = setTimeout(() => els.savedIndicator.classList.remove("show"), 1400);
}
window.addEventListener("beforeunload", saveSession);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveSession();
});

// ---------------------------------------------------------------- Media Session (lock-screen / OS controls)
function updateMediaSession() {
  if (!("mediaSession" in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: state.docName || "Ribbon",
    artist: `Page ${state.pageNum} of ${state.numPages}`,
    album: "Ribbon — PDF Read-Aloud",
  });
  navigator.mediaSession.playbackState = state.playing ? "playing" : "paused";
  navigator.mediaSession.setActionHandler("play", () => setPlaying(true));
  navigator.mediaSession.setActionHandler("pause", () => setPlaying(false));
  navigator.mediaSession.setActionHandler("previoustrack", () => els.prevSentBtn.click());
  navigator.mediaSession.setActionHandler("nexttrack", () => els.nextSentBtn.click());
}

// ---------------------------------------------------------------- wake lock
async function requestWakeLockIfEnabled() {
  if (!els.wakeToggle.checked || !("wakeLock" in navigator)) return;
  try {
    state.wakeLock = await navigator.wakeLock.request("screen");
  } catch (_) {
    /* ignore — e.g. denied or unsupported */
  }
}
function releaseWakeLock() {
  if (state.wakeLock) {
    state.wakeLock.release().catch(() => {});
    state.wakeLock = null;
  }
}
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible" && state.playing && els.wakeToggle.checked) {
    requestWakeLockIfEnabled();
  }
});

// ---------------------------------------------------------------- background banner
const BANNER_KEY = "ribbon-banner-dismissed";
if (!localStorage.getItem(BANNER_KEY)) {
  els.bgBanner.classList.add("show");
}
els.bannerDismiss.addEventListener("click", () => {
  els.bgBanner.classList.remove("show");
  localStorage.setItem(BANNER_KEY, "1");
});

// ---------------------------------------------------------------- service worker
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  });
}

// ---------------------------------------------------------------- boot
refreshLibrary();
