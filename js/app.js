import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const DB_NAME = 'webpdfviewer';
const DB_STORE = 'slots';
const MAX_CANVAS_PIXELS = 4096 * 4096; // iPad のキャンバスメモリ制限対策
const MAX_DPR = 2;

const $ = (sel) => document.querySelector(sel);
const tabs = [...document.querySelectorAll('.tab')];
const viewers = [...document.querySelectorAll('.viewer')];

const state = {
  config: null,
  slots: [null, null], // { name, title, blob }
  active: 0,
  docs: [null, null], // DocView
  adminOpen: false,
};

/* ===================================================================
 * 来場者向けの操作制限
 * =================================================================== */
function installLockdown() {
  const prevent = (e) => e.preventDefault();

  // ピンチズーム (iOS Safari 独自イベント)
  document.addEventListener('gesturestart', prevent, { passive: false });
  document.addEventListener('gesturechange', prevent, { passive: false });
  document.addEventListener('gestureend', prevent, { passive: false });

  // 2本指以上の操作を禁止
  document.addEventListener('touchstart', (e) => {
    if (e.touches.length > 1) e.preventDefault();
  }, { passive: false });
  document.addEventListener('touchmove', (e) => {
    if (e.touches.length > 1 || (e.scale !== undefined && e.scale !== 1)) e.preventDefault();
  }, { passive: false });

  // ダブルタップズーム
  let lastTouchEnd = 0;
  document.addEventListener('touchend', (e) => {
    const now = Date.now();
    if (now - lastTouchEnd < 350 && !state.adminOpen) e.preventDefault();
    lastTouchEnd = now;
  }, { passive: false });
  document.addEventListener('dblclick', prevent, { passive: false });

  // 長押しメニュー・選択・ドラッグ・コピー・印刷
  for (const type of ['contextmenu', 'selectstart', 'dragstart', 'copy', 'cut', 'paste', 'beforeprint']) {
    document.addEventListener(type, (e) => {
      if (!state.adminOpen) e.preventDefault();
    }, { passive: false });
  }

  // Ctrl/Cmd + ホイールのズーム（外付けトラックパッド対策）
  document.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) e.preventDefault();
  }, { passive: false });

  // 外付けキーボードのショートカット（ズーム・保存・印刷・検索など）
  document.addEventListener('keydown', (e) => {
    if (state.adminOpen) return;
    const k = e.key;
    const allowed = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '];
    if (e.metaKey || e.ctrlKey || e.altKey || !allowed.includes(k)) e.preventDefault();
  });

  // 戻る操作を無効化（ブラウザ表示時）
  history.pushState(null, '', location.href);
  window.addEventListener('popstate', () => history.pushState(null, '', location.href));
}

/* ===================================================================
 * 全画面
 * =================================================================== */
const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches ||
  window.matchMedia('(display-mode: fullscreen)').matches ||
  window.navigator.standalone === true;

const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
const fsSupported = () => !!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen);

async function enterFullscreen() {
  if (fsElement() || !fsSupported()) return;
  const el = document.documentElement;
  try {
    if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: 'hide' });
    else el.webkitRequestFullscreen();
  } catch (_) { /* ユーザー操作外などで失敗した場合は次のタップで再試行 */ }
}

async function exitFullscreen() {
  try {
    if (document.exitFullscreen) await document.exitFullscreen();
    else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
  } catch (_) { /* noop */ }
}

function setupFullscreen() {
  const overlay = $('#start-overlay');
  const needOverlay = () =>
    state.config.autoFullscreen && !isStandalone() && fsSupported() && !fsElement() && !state.adminOpen;

  const refresh = () => { overlay.hidden = !needOverlay(); };

  overlay.addEventListener('click', async () => {
    await enterFullscreen();
    refresh();
  });
  // 全画面以外のタップでも全画面へ戻す
  document.addEventListener('click', () => {
    if (needOverlay()) enterFullscreen();
  }, true);

  document.addEventListener('fullscreenchange', refresh);
  document.addEventListener('webkitfullscreenchange', refresh);
  state.refreshFullscreenOverlay = refresh;
  refresh();
}

/* ===================================================================
 * PDF 表示
 * =================================================================== */
class DocView {
  constructor(viewer, index) {
    this.viewer = viewer;
    this.index = index;
    this.pagesEl = viewer.querySelector('.pages');
    this.pdf = null;
    this.pages = []; // { el, canvas, page, width, height, rendered, task }
    this.token = 0;
    this.width = 0;

    // 近くのページだけ描画し、遠いページはメモリ解放する
    this.renderObserver = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) this.renderPage(+en.target.dataset.n);
    }, { root: viewer, rootMargin: '150% 0px' });
    this.releaseObserver = new IntersectionObserver((entries) => {
      for (const en of entries) if (!en.isIntersecting) this.releasePage(+en.target.dataset.n);
    }, { root: viewer, rootMargin: '400% 0px' });

  }

  async load(slot) {
    const token = ++this.token;
    this.clear();
    if (!slot || !slot.blob) return;

    const data = new Uint8Array(await slot.blob.arrayBuffer());
    const pdf = await pdfjsLib.getDocument({
      data,
      isEvalSupported: false,
      enableXfa: false,
    }).promise;
    if (token !== this.token) { pdf.destroy(); return; }
    this.pdf = pdf;

    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      if (token !== this.token) return;
      const vp = page.getViewport({ scale: 1 });
      const el = document.createElement('div');
      el.className = 'page';
      el.dataset.n = String(n - 1);
      this.pagesEl.appendChild(el);
      this.pages.push({ el, canvas: null, page, width: vp.width, height: vp.height, rendered: 0, task: null });
    }
    this.layout();
    for (const p of this.pages) {
      this.renderObserver.observe(p.el);
      this.releaseObserver.observe(p.el);
    }
  }

  clear() {
    this.renderObserver.disconnect();
    this.releaseObserver.disconnect();
    for (const p of this.pages) {
      if (p.task) p.task.cancel();
      if (p.canvas) { p.canvas.width = 0; p.canvas.height = 0; }
    }
    this.pages = [];
    this.pagesEl.innerHTML = '';
    if (this.pdf) { this.pdf.destroy(); this.pdf = null; }
    this.viewer.scrollTop = 0;
  }

  targetWidth() {
    const avail = this.viewer.clientWidth - 24;
    const max = state.config.maxPageWidth || Infinity;
    return Math.max(100, Math.min(avail, max));
  }

  layout() {
    const w = this.targetWidth();
    if (!this.pages.length) { this.width = w; return; }
    // 幅変更時はスクロール位置を比率で維持
    const ratio = this.viewer.scrollHeight > 0 ? this.viewer.scrollTop / this.viewer.scrollHeight : 0;
    this.width = w;
    for (const p of this.pages) {
      p.el.style.width = `${w}px`;
      p.el.style.height = `${Math.round(w * p.height / p.width)}px`;
      p.rendered = 0; // 再描画が必要
    }
    this.viewer.scrollTop = ratio * this.viewer.scrollHeight;
    // 表示中のページを描き直す
    for (const p of this.pages) {
      const r = p.el.getBoundingClientRect();
      const vr = this.viewer.getBoundingClientRect();
      if (r.bottom > vr.top - vr.height * 1.5 && r.top < vr.bottom + vr.height * 1.5) {
        this.renderPage(+p.el.dataset.n);
      }
    }
  }

  async renderPage(i) {
    const p = this.pages[i];
    if (!p || p.rendered === this.width || p.task) return;
    const cssW = this.width;
    let dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    let scale = (cssW / p.width) * dpr;
    const pixels = p.width * scale * p.height * scale;
    if (pixels > MAX_CANVAS_PIXELS) scale *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);

    const vp = p.page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    const ctx = canvas.getContext('2d', { alpha: false });

    p.task = p.page.render({ canvasContext: ctx, viewport: vp, annotationMode: pdfjsLib.AnnotationMode.ENABLE });
    try {
      await p.task.promise;
    } catch (err) {
      p.task = null;
      canvas.width = 0; canvas.height = 0;
      return;
    }
    p.task = null;
    if (this.pages[i] !== p) return; // 別ファイルに切替済み
    if (p.canvas) { p.canvas.width = 0; p.canvas.height = 0; p.canvas.remove(); }
    p.canvas = canvas;
    p.el.appendChild(canvas);
    p.rendered = cssW;
    if (cssW !== this.width) this.renderPage(i); // 描画中に回転した場合
  }

  releasePage(i) {
    const p = this.pages[i];
    if (!p) return;
    if (p.task) { p.task.cancel(); p.task = null; }
    if (p.canvas) {
      p.canvas.width = 0; p.canvas.height = 0;
      p.canvas.remove();
      p.canvas = null;
    }
    p.rendered = 0;
  }
}

function showMessage(text) {
  const m = $('#message');
  if (!text) { m.hidden = true; return; }
  m.textContent = text;
  m.hidden = false;
}

/* ===================================================================
 * 端末内保存 (IndexedDB)
 * =================================================================== */
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbRun(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, mode);
    const req = fn(tx.objectStore(DB_STORE));
    tx.oncomplete = () => { db.close(); resolve(req?.result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
    tx.onabort = () => { db.close(); reject(tx.error); };
  });
}

const dbGet = (key) => dbRun('readonly', (s) => s.get(key));
const dbPut = (key, val) => dbRun('readwrite', (s) => s.put(val, key));

async function restoreSlots() {
  for (const i of [0, 1]) {
    try { state.slots[i] = (await dbGet(i)) || null; } catch (e) { console.error(e); }
  }
}

function setActive(i) {
  state.active = i;
  tabs.forEach((t, k) => {
    t.classList.toggle('active', k === i);
    t.setAttribute('aria-selected', String(k === i));
  });
  viewers.forEach((v, k) => v.classList.toggle('active', k === i));
}

async function loadSelection() {
  showMessage('読み込み中…');
  const errors = [];
  await Promise.all(state.slots.map(async (slot, i) => {
    tabs[i].querySelector('.tab-title').textContent = slot ? slot.title : '（未設定）';
    try {
      await state.docs[i].load(slot);
    } catch (err) {
      console.error(err);
      errors.push(`${slot?.name ?? ''} を表示できません`);
    }
  }));
  if (!state.slots[0] && !state.slots[1]) {
    showMessage('PDF が未設定です。\n管理者メニューから PDF を選択してください。');
  } else {
    showMessage(errors.length ? errors.join('\n') : '');
  }
  setActive(state.active);
}

/* ===================================================================
 * 一定時間操作がなければ最初の状態へ戻す
 * =================================================================== */
function setupIdleReset() {
  const sec = Number(state.config.idleResetSeconds) || 0;
  if (sec <= 0) return;
  let timer = 0;
  const reset = () => {
    if (state.adminOpen) return arm();
    for (const d of state.docs) d.viewer.scrollTo({ top: 0 });
    setActive(0);
  };
  const arm = () => { clearTimeout(timer); timer = setTimeout(reset, sec * 1000); };
  for (const type of ['touchstart', 'pointerdown', 'wheel', 'keydown']) {
    document.addEventListener(type, arm, { passive: true, capture: true });
  }
  for (const v of viewers) v.addEventListener('scroll', arm, { passive: true });
  arm();
}

/* ===================================================================
 * 管理者モード
 * =================================================================== */
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function setupAdmin() {
  const hotspot = $('#admin-hotspot');
  const progress = $('#hold-progress');
  const holdMs = (Number(state.config.adminHoldSeconds) || 3) * 1000;
  let start = 0;
  let raf = 0;

  const cancelHold = () => {
    cancelAnimationFrame(raf);
    start = 0;
    progress.hidden = true;
  };
  const tick = () => {
    if (!start) return;
    const p = Math.min(1, (performance.now() - start) / holdMs);
    progress.style.setProperty('--p', p);
    if (p >= 1) { cancelHold(); openPin(); return; }
    raf = requestAnimationFrame(tick);
  };
  hotspot.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    start = performance.now();
    progress.hidden = false;
    progress.style.setProperty('--p', 0);
    raf = requestAnimationFrame(tick);
  });
  for (const t of ['pointerup', 'pointercancel', 'pointerleave']) hotspot.addEventListener(t, cancelHold);

  // ---- PIN ----
  const pinDialog = $('#pin-dialog');
  const dots = $('#pin-dots');
  let pin = '';
  const drawDots = () => { dots.innerHTML = '<span></span>'.repeat(pin.length); };

  function openPin() {
    pin = '';
    drawDots();
    dots.classList.remove('error');
    state.adminOpen = true;
    pinDialog.hidden = false;
  }
  function closePin() {
    pinDialog.hidden = true;
    state.adminOpen = false;
    state.refreshFullscreenOverlay();
  }

  $('#pin-pad').addEventListener('click', async (e) => {
    const key = e.target.closest('button')?.dataset.key;
    if (!key) return;
    dots.classList.remove('error');
    if (key === 'cancel') return closePin();
    if (key === 'back') { pin = pin.slice(0, -1); return drawDots(); }
    if (pin.length >= 12) return;
    pin += key;
    drawDots();
    const expected = String(state.config.adminPinSha256 || '').toLowerCase();
    if (pin.length >= 4 && (await sha256Hex(pin)) === expected) {
      pinDialog.hidden = true;
      openPanel();
    } else if (pin.length >= 12) {
      dots.classList.add('error');
      pin = '';
      setTimeout(drawDots, 400);
    }
  });

  // ---- パネル ----
  const panel = $('#admin-panel');
  const slotEls = [...panel.querySelectorAll('.slot')];
  let pending = [null, null]; // パネルで編集中の内容

  function fillSlots() {
    pending = state.slots.map((s) => (s ? { ...s } : null));
    slotEls.forEach((el, i) => {
      const s = pending[i];
      el.querySelector('.slot-file').textContent = s
        ? `${s.name}（${(s.blob.size / 1024 / 1024).toFixed(1)} MB）`
        : '未選択';
      el.querySelector('.slot-title').value = s ? s.title : '';
      el.querySelector('input[type=file]').value = '';
    });
  }

  slotEls.forEach((el, i) => {
    el.querySelector('input[type=file]').addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const title = f.name.replace(/\.pdf$/i, '');
      // File は一時参照のため Blob にコピーして保持
      pending[i] = { name: f.name, title, blob: new Blob([f], { type: 'application/pdf' }) };
      el.querySelector('.slot-file').textContent = `${f.name}（${(f.size / 1024 / 1024).toFixed(1)} MB）`;
      el.querySelector('.slot-title').value = title;
    });
  });

  function updateStatus() {
    const lines = [
      `表示モード: ${isStandalone() ? 'ホーム画面アプリ' : 'ブラウザ'}${fsElement() ? '（全画面）' : ''}`,
      `保存済み PDF: ${state.slots.filter(Boolean).length} / 2`,
      `自動リセット: ${Number(state.config.idleResetSeconds) > 0 ? `${state.config.idleResetSeconds} 秒` : '無効'}`,
      `オフラインキャッシュ: ${'serviceWorker' in navigator && navigator.serviceWorker.controller ? '有効' : '未有効'}`,
    ];
    $('#status').textContent = lines.join('\n');
  }

  function openPanel() {
    state.adminOpen = true;
    fillSlots();
    updateStatus();
    panel.hidden = false;
  }
  function closePanel() {
    panel.hidden = true;
    state.adminOpen = false;
    state.refreshFullscreenOverlay();
  }

  $('#btn-apply').addEventListener('click', async () => {
    slotEls.forEach((el, i) => {
      if (pending[i]) pending[i].title = el.querySelector('.slot-title').value.trim() || pending[i].name;
    });
    try {
      for (const i of [0, 1]) {
        if (pending[i]) {
          // Blob を ArrayBuffer にして保存（iOS の IndexedDB Blob 不具合対策）
          const buf = await pending[i].blob.arrayBuffer();
          await dbPut(i, { name: pending[i].name, title: pending[i].title, blob: new Blob([buf], { type: 'application/pdf' }) });
        }
      }
    } catch (err) {
      console.error(err);
      alert('保存に失敗しました。端末の空き容量を確認してください。');
      return;
    }
    state.slots = pending.map((s) => (s ? { ...s } : null));
    closePanel();
    state.active = 0;
    await loadSelection();
  });
  $('#btn-fullscreen').addEventListener('click', async () => { await enterFullscreen(); updateStatus(); });
  $('#btn-exit-fullscreen').addEventListener('click', async () => { await exitFullscreen(); updateStatus(); });
  $('#btn-reload').addEventListener('click', async () => {
    // アプリ本体のキャッシュのみ削除（保存済み PDF は残る）
    if (navigator.onLine && 'caches' in window) {
      for (const k of await caches.keys()) await caches.delete(k);
    }
    location.reload();
  });
  $('#btn-close').addEventListener('click', closePanel);
}

/* ===================================================================
 * 起動
 * =================================================================== */
async function main() {
  installLockdown();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW 登録失敗', e));
  }

  try {
    const res = await fetch('config.json', { cache: 'no-cache' });
    state.config = await res.json();
  } catch (err) {
    console.warn('config.json を読み込めないため既定値を使用', err);
    state.config = {};
  }
  state.config = {
    autoFullscreen: true,
    idleResetSeconds: 0,
    adminHoldSeconds: 3,
    adminPinSha256: '03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4', // 1234
    ...state.config,
  };
  if (state.config.title) document.title = state.config.title;

  state.docs = viewers.map((v, i) => new DocView(v, i));
  tabs.forEach((t, i) => t.addEventListener('click', () => setActive(i)));

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => state.docs.forEach((d) => d.layout()), 200);
  });

  setupFullscreen();
  setupAdmin();
  setupIdleReset();

  // ブラウザによる保存データの自動削除を避ける
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  await restoreSlots();
  await loadSelection();
}

main();
