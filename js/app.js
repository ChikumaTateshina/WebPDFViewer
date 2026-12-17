import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const DB_NAME = 'webpdfviewer';
const DB_STORE = 'slots';
const META_KEY = 'meta'; // { count }
const POS_KEY = 'webpdfviewer.position';
const MAX_CANVAS_PIXELS = 4096 * 4096; // iPad のキャンバスメモリ制限対策
const MAX_DPR = 2;
const TABS_PER_ROW = 3; // これを超えるとタブを複数段に積む

const $ = (sel) => document.querySelector(sel);

const state = {
  config: null,
  count: 2, // 表示するファイル数
  slots: [], // { name, title, blob } | null
  active: 0,
  docs: [], // DocView
  tabs: [], // タブ要素
  adminOpen: false,
  positionReady: false,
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
    const allowed = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' '];
    if (e.metaKey || e.ctrlKey || e.altKey || !allowed.includes(e.key)) e.preventDefault();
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
 * PDF 表示（1 ファイル分）
 * =================================================================== */
class DocView {
  constructor(viewer, index) {
    this.viewer = viewer;
    this.index = index;
    this.pagesEl = viewer.querySelector('.pages');
    this.pdf = null;
    this.pages = []; // { el, canvas, page, width, height, rendered, task }
    this.outline = []; // { title, depth, pageIndex, top }
    this.token = 0;
    this.width = 0;

    // 近くのページだけ描画し、遠いページはメモリ解放する
    this.renderObserver = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) this.renderPage(+en.target.dataset.n);
    }, { root: viewer, rootMargin: '150% 0px' });
    this.releaseObserver = new IntersectionObserver((entries) => {
      for (const en of entries) if (!en.isIntersecting) this.releasePage(+en.target.dataset.n);
    }, { root: viewer, rootMargin: '400% 0px' });

    viewer.addEventListener('scroll', () => {
      if (state.active === this.index) updatePageInfo();
      savePosition();
    }, { passive: true });
  }

  /* 表示中のファイルとその両隣だけ描画する（メモリ節約） */
  isNear() {
    return Math.abs(this.index - state.active) <= 1;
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
    await this.loadOutline(token);
  }

  /* PDF のしおり（章構造）を読み込み、各項目のページを解決 */
  async loadOutline(token) {
    let items = null;
    try { items = await this.pdf.getOutline(); } catch (_) { /* noop */ }
    if (!items || token !== this.token) return;
    const flat = [];
    const walk = async (list, depth) => {
      for (const it of list) {
        const pos = await this.resolveDest(it.dest);
        if (token !== this.token) return;
        const title = (it.title || '').trim();
        if (pos && title) flat.push({ title, depth, ...pos });
        if (it.items?.length) await walk(it.items, depth + 1);
      }
    };
    await walk(items, 0);
    if (token === this.token) this.outline = flat;
  }

  async resolveDest(dest) {
    try {
      if (typeof dest === 'string') dest = await this.pdf.getDestination(dest);
      if (!Array.isArray(dest)) return null;
      const ref = dest[0];
      const pageIndex = typeof ref === 'number' ? ref : await this.pdf.getPageIndex(ref);
      // ページ内の位置（PDF 座標の上端）
      const kind = dest[1]?.name;
      let top = null;
      if (kind === 'XYZ') top = dest[3];
      else if (kind === 'FitH' || kind === 'FitBH') top = dest[2];
      else if (kind === 'FitR') top = dest[5];
      return { pageIndex, top: typeof top === 'number' ? top : null };
    } catch (_) {
      return null;
    }
  }

  outlineY(item) {
    const p = this.pages[item.pageIndex];
    if (!p) return null;
    let y = p.el.offsetTop;
    if (item.top != null) {
      const yMax = p.page.view[3]; // [x0, y0, x1, y1]
      y += Math.min(1, Math.max(0, (yMax - item.top) / p.height)) * p.el.offsetHeight;
    }
    return y;
  }

  scrollToOutline(item) {
    const y = this.outlineY(item);
    if (y != null) this.viewer.scrollTop = Math.max(0, y - 8);
  }

  currentPage() {
    const top = this.viewer.scrollTop + this.viewer.clientHeight / 3;
    let n = 0;
    for (let i = 0; i < this.pages.length; i++) {
      if (this.pages[i].el.offsetTop <= top) n = i; else break;
    }
    return n;
  }

  /* 現在位置に対応するしおり項目 */
  currentOutline() {
    const top = this.viewer.scrollTop + this.viewer.clientHeight / 3;
    let found = null;
    let foundY = -Infinity;
    for (const it of this.outline) {
      const y = this.outlineY(it);
      if (y != null && y <= top + 1 && y >= foundY) { found = it; foundY = y; }
    }
    return found;
  }

  clear() {
    this.renderObserver.disconnect();
    this.releaseObserver.disconnect();
    this.releaseAll();
    this.pages = [];
    this.outline = [];
    this.pagesEl.innerHTML = '';
    if (this.pdf) { this.pdf.destroy(); this.pdf = null; }
    this.viewer.scrollTop = 0;
  }

  destroy() {
    this.token++;
    this.clear();
    this.viewer.remove();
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
    this.renderVisible();
  }

  /* 画面付近のページを描画 */
  renderVisible() {
    const top = this.viewer.scrollTop;
    const h = this.viewer.clientHeight;
    for (const p of this.pages) {
      const y = p.el.offsetTop;
      if (y + p.el.offsetHeight > top - h * 1.5 && y < top + h * 2.5) this.renderPage(+p.el.dataset.n);
    }
  }

  async renderPage(i) {
    const p = this.pages[i];
    if (!p || p.rendered === this.width || p.task || !this.isNear()) return;
    const cssW = this.width;
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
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
    if (this.pages[i] !== p || !this.isNear()) { canvas.width = 0; canvas.height = 0; return; }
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

  releaseAll() {
    for (let i = 0; i < this.pages.length; i++) this.releasePage(i);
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
const dbDelete = (key) => dbRun('readwrite', (s) => s.delete(key));

const maxFiles = () => Math.max(1, Number(state.config.maxFiles) || 8);
const clampCount = (n) => Math.min(maxFiles(), Math.max(1, Math.floor(Number(n)) || 1));

async function restoreSlots() {
  let meta = null;
  try { meta = await dbGet(META_KEY); } catch (e) { console.error(e); }
  state.count = clampCount(meta?.count ?? state.config.defaultFileCount ?? 2);
  state.slots = [];
  for (let i = 0; i < state.count; i++) {
    let s = null;
    try { s = (await dbGet(i)) || null; } catch (e) { console.error(e); }
    state.slots.push(s);
  }
}

/* ===================================================================
 * タブとビューアの生成
 * =================================================================== */
function buildViews() {
  const n = state.count;
  const tabsEl = $('#tabs');
  const track = $('#track');

  for (const d of state.docs) d.destroy();
  tabsEl.innerHTML = '';
  track.innerHTML = '';

  // 1 段に最大 3 つ。4 つ以上は段数を増やし、各段の数をなるべく揃える
  const rows = Math.ceil(n / TABS_PER_ROW);
  const cols = Math.ceil(n / rows);
  tabsEl.style.setProperty('--cols', cols);
  document.documentElement.style.setProperty('--count', n);

  state.tabs = [];
  state.docs = [];
  for (let i = 0; i < n; i++) {
    const tab = document.createElement('button');
    tab.className = 'tab';
    tab.setAttribute('role', 'tab');
    const title = document.createElement('span');
    title.className = 'tab-title';
    tab.appendChild(title);
    tab.addEventListener('click', () => setActive(i));
    tabsEl.appendChild(tab);
    state.tabs.push(tab);

    const viewer = document.createElement('div');
    viewer.className = 'viewer';
    const pages = document.createElement('div');
    pages.className = 'pages';
    viewer.appendChild(pages);
    track.appendChild(viewer);
    state.docs.push(new DocView(viewer, i));
  }
  if (state.active >= n) state.active = 0;
}

function setActive(i) {
  const n = state.count;
  i = Math.min(n - 1, Math.max(0, i));
  state.active = i;
  state.tabs.forEach((t, k) => {
    t.classList.toggle('active', k === i);
    t.setAttribute('aria-selected', String(k === i));
  });
  $('#track').style.transform = `translate3d(${(-i * 100) / n}%, 0, 0)`;
  // 遠いファイルの描画を解放し、近いファイルを描画
  for (const d of state.docs) {
    if (d.isNear()) d.renderVisible(); else d.releaseAll();
  }
  updatePageInfo();
  savePosition();
}

/* ===================================================================
 * 前回の表示位置（タブ・スクロール）を保存・復元
 * =================================================================== */
let saveTimer = 0;
function savePosition() {
  if (!state.positionReady || state.config.restoreLastPosition === false) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const scroll = state.docs.map((d) => {
      const h = d.viewer.scrollHeight;
      return h > 0 ? d.viewer.scrollTop / h : 0;
    });
    const names = state.slots.map((s) => s?.name ?? null);
    try { localStorage.setItem(POS_KEY, JSON.stringify({ active: state.active, scroll, names })); } catch (_) { /* noop */ }
  }, 300);
}

function restorePosition() {
  state.positionReady = true;
  if (state.config.restoreLastPosition === false) return;
  let pos = null;
  try { pos = JSON.parse(localStorage.getItem(POS_KEY)); } catch (_) { /* noop */ }
  if (!pos) return;
  state.docs.forEach((d, i) => {
    // 同じファイルのときだけスクロール位置を戻す
    if (pos.names?.[i] && pos.names[i] === state.slots[i]?.name && pos.scroll?.[i] > 0) {
      d.viewer.scrollTop = pos.scroll[i] * d.viewer.scrollHeight;
    }
  });
  setActive(Number.isInteger(pos.active) ? pos.active : 0);
}

/* ===================================================================
 * ページ数・章名の表示
 * =================================================================== */
let pageInfoRaf = 0;
function updatePageInfo() {
  cancelAnimationFrame(pageInfoRaf);
  pageInfoRaf = requestAnimationFrame(() => {
    const doc = state.docs[state.active];
    const info = $('#page-info');
    const hasPages = !!doc && doc.pages.length > 0;
    info.hidden = !hasPages;
    $('#toc-btn').hidden = !(hasPages && doc.outline.length && state.config.showOutline !== false);
    if (!hasPages) return;
    $('#page-num').textContent = `${doc.currentPage() + 1} / ${doc.pages.length}`;
    const ch = state.config.showOutline !== false ? doc.currentOutline() : null;
    $('#page-chapter').textContent = ch ? ch.title : '';
  });
}

/* ===================================================================
 * 横スワイプでファイルを移動
 * =================================================================== */
function setupSwipe() {
  const area = $('#viewers');
  const track = $('#track');
  let id = null;
  let sx = 0;
  let sy = 0;
  let dx = 0;
  let t0 = 0;
  let mode = null; // 'h' | 'v'

  area.addEventListener('pointerdown', (e) => {
    if (id !== null || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.target.closest('#toc-btn')) return;
    id = e.pointerId;
    sx = e.clientX;
    sy = e.clientY;
    dx = 0;
    t0 = performance.now();
    mode = null;
  });

  area.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    const mx = e.clientX - sx;
    const my = e.clientY - sy;
    if (!mode) {
      if (Math.abs(mx) < 10 && Math.abs(my) < 10) return;
      mode = Math.abs(mx) > Math.abs(my) * 1.2 ? 'h' : 'v';
      if (mode === 'h') {
        track.classList.add('dragging');
        try { area.setPointerCapture(id); } catch (_) { /* noop */ }
      }
    }
    if (mode !== 'h') return;
    dx = mx;
    const w = area.clientWidth;
    // 端では抵抗をつける
    const atEdge = (state.active === 0 && dx > 0) || (state.active === state.count - 1 && dx < 0);
    const off = atEdge ? dx / 4 : dx;
    track.style.transform = `translate3d(${-state.active * w + off}px, 0, 0)`;
  });

  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null;
    if (mode !== 'h') return;
    track.classList.remove('dragging');
    const w = area.clientWidth;
    const v = dx / Math.max(1, performance.now() - t0); // px/ms
    let next = state.active;
    if (dx < -w * 0.2 || v < -0.4) next += 1;
    else if (dx > w * 0.2 || v > 0.4) next -= 1;
    setActive(next);
  };
  area.addEventListener('pointerup', end);
  area.addEventListener('pointercancel', end);

  // 外付けキーボードの左右キー
  document.addEventListener('keydown', (e) => {
    if (state.adminOpen) return;
    if (e.key === 'ArrowLeft') setActive(state.active - 1);
    else if (e.key === 'ArrowRight') setActive(state.active + 1);
  });
}

/* ===================================================================
 * 目次（しおり）
 * =================================================================== */
function openToc() {
  const doc = state.docs[state.active];
  if (!doc || !doc.outline.length) return;
  const list = $('#toc-list');
  list.innerHTML = '';
  const cur = doc.currentOutline();
  let curEl = null;
  for (const it of doc.outline) {
    const li = document.createElement('li');
    li.style.setProperty('--depth', Math.min(it.depth, 4));
    const text = document.createElement('span');
    text.className = 'toc-text';
    text.textContent = it.title;
    const pg = document.createElement('span');
    pg.className = 'toc-page';
    pg.textContent = String(it.pageIndex + 1);
    li.append(text, pg);
    if (it === cur) { li.classList.add('current'); curEl = li; }
    li.addEventListener('click', () => {
      doc.scrollToOutline(it);
      closeToc();
    });
    list.appendChild(li);
  }
  $('#toc-title').textContent = state.tabs[state.active].textContent.replace(/\n/g, ' ');
  $('#toc').hidden = false;
  if (curEl) curEl.scrollIntoView({ block: 'center' });
}

function closeToc() {
  $('#toc').hidden = true;
}

/* ===================================================================
 * 読み込み
 * =================================================================== */
async function loadSelection() {
  closeToc();
  buildViews();
  showMessage('読み込み中…');
  const errors = [];
  await Promise.all(state.slots.map(async (slot, i) => {
    state.tabs[i].querySelector('.tab-title').textContent = slot ? slot.title : '（未設定）';
    try {
      await state.docs[i].load(slot);
    } catch (err) {
      console.error(err);
      errors.push(`${slot?.name ?? ''} を表示できません`);
    }
  }));
  if (!state.slots.some(Boolean)) {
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
    closeToc();
    for (const d of state.docs) d.viewer.scrollTo({ top: 0 });
    setActive(0);
  };
  const arm = () => { clearTimeout(timer); timer = setTimeout(reset, sec * 1000); };
  for (const type of ['touchstart', 'pointerdown', 'wheel', 'keydown']) {
    document.addEventListener(type, arm, { passive: true, capture: true });
  }
  document.addEventListener('scroll', arm, { passive: true, capture: true });
  arm();
}

/* ===================================================================
 * 管理者モード
 * =================================================================== */
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const sizeText = (blob) => `${(blob.size / 1024 / 1024).toFixed(1)} MB`;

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
  const countSel = $('#file-count');
  const slotsEl = $('#slots');
  let pending = []; // パネルで編集中の内容（ファイル数を減らしても保存までは保持）

  for (let n = 1; n <= maxFiles(); n++) {
    const o = document.createElement('option');
    o.value = String(n);
    o.textContent = String(n);
    countSel.appendChild(o);
  }

  // 表示中のタイトル入力を pending に反映
  function collectTitles() {
    slotsEl.querySelectorAll('.slot').forEach((el, i) => {
      if (pending[i]) pending[i].title = el.querySelector('.slot-title').value;
    });
  }

  function renderSlots() {
    const n = clampCount(countSel.value);
    slotsEl.innerHTML = '';
    for (let i = 0; i < n; i++) {
      const s = pending[i];
      const el = document.createElement('div');
      el.className = 'slot';
      el.innerHTML = `
        <div class="slot-head">タブ ${i + 1}</div>
        <div class="slot-file"></div>
        <textarea class="slot-title" rows="2" placeholder="タブに表示する名前（改行可）"></textarea>
        <label class="file-btn">PDF を選択<input type="file" accept="application/pdf,.pdf" hidden></label>`;
      el.querySelector('.slot-file').textContent = s ? `${s.name}（${sizeText(s.blob)}）` : '未選択';
      el.querySelector('.slot-title').value = s ? s.title : '';
      el.querySelector('input[type=file]').addEventListener('change', (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        const title = f.name.replace(/\.pdf$/i, '');
        // File は一時参照のため Blob にコピーして保持
        pending[i] = { name: f.name, title, blob: new Blob([f], { type: 'application/pdf' }) };
        el.querySelector('.slot-file').textContent = `${f.name}（${sizeText(f)}）`;
        el.querySelector('.slot-title').value = title;
      });
      slotsEl.appendChild(el);
    }
  }

  countSel.addEventListener('change', () => {
    collectTitles();
    renderSlots();
  });

  function updateStatus() {
    const lines = [
      `表示モード: ${isStandalone() ? 'ホーム画面アプリ' : 'ブラウザ'}${fsElement() ? '（全画面）' : ''}`,
      `保存済み PDF: ${state.slots.filter(Boolean).length} / ${state.count}`,
      `自動リセット: ${Number(state.config.idleResetSeconds) > 0 ? `${state.config.idleResetSeconds} 秒` : '無効'}`,
      `オフラインキャッシュ: ${'serviceWorker' in navigator && navigator.serviceWorker.controller ? '有効' : '未有効'}`,
    ];
    $('#status').textContent = lines.join('\n');
  }

  function openPanel() {
    state.adminOpen = true;
    pending = state.slots.map((s) => (s ? { ...s } : null));
    countSel.value = String(state.count);
    renderSlots();
    updateStatus();
    panel.hidden = false;
  }
  function closePanel() {
    panel.hidden = true;
    state.adminOpen = false;
    state.refreshFullscreenOverlay();
  }

  $('#btn-apply').addEventListener('click', async () => {
    collectTitles();
    const n = clampCount(countSel.value);
    const next = [];
    for (let i = 0; i < n; i++) {
      const s = pending[i];
      next.push(s ? { ...s, title: s.title.trim() || s.name.replace(/\.pdf$/i, '') } : null);
    }
    try {
      for (let i = 0; i < maxFiles(); i++) {
        if (next[i]) {
          // Blob を ArrayBuffer 経由で保存（iOS の IndexedDB Blob 不具合対策）
          const buf = await next[i].blob.arrayBuffer();
          await dbPut(i, { name: next[i].name, title: next[i].title, blob: new Blob([buf], { type: 'application/pdf' }) });
        } else {
          await dbDelete(i); // 使わない枠は削除して容量を空ける
        }
      }
      await dbPut(META_KEY, { count: n });
    } catch (err) {
      console.error(err);
      alert('保存に失敗しました。端末の空き容量を確認してください。');
      return;
    }
    state.count = n;
    state.slots = next;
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
    defaultFileCount: 2,
    maxFiles: 8,
    ...state.config,
  };
  if (state.config.title) document.title = state.config.title;

  $('#toc-btn').addEventListener('click', openToc);
  $('#toc-backdrop').addEventListener('click', closeToc);
  setupSwipe();

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      state.docs.forEach((d) => d.layout());
      updatePageInfo();
    }, 200);
  });

  setupFullscreen();
  setupAdmin();
  setupIdleReset();

  // ブラウザによる保存データの自動削除を避ける
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  await restoreSlots();
  await loadSelection();
  restorePosition();
}

main();
