import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';
import * as xfer from './transfer.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

// 日本語など非埋め込みフォントの PDF 用（CMap・標準フォントを同梱）
/* PDF の解析処理（Worker）は 1 つを使い回す（ファイルを開くたびに起動すると切替が遅くなる） */
let pdfWorker = null;
function sharedWorker() {
  if (!pdfWorker || pdfWorker.destroyed) pdfWorker = new pdfjsLib.PDFWorker();
  return pdfWorker;
}

const PDF_OPTIONS = {
  cMapUrl: new URL('../vendor/pdfjs/cmaps/', import.meta.url).href,
  cMapPacked: true,
  standardFontDataUrl: new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href,
  isEvalSupported: false,
  enableXfa: false,
};

/* IndexedDB */
const DB_NAME = 'webpdfviewer';
const DB_VERSION = 3;
const ST_SLOTS = 'slots'; // タブ表示: 0..n-1 → { name, title, blob }、'meta' → { count, mode }
const ST_FOLDERS = 'folders'; // フォルダ表示: id → { id, name, order }
const ST_FILES = 'libfiles'; // id → { id, folderId, name, title, size, pages, thumb, added }
const ST_BLOBS = 'libblobs'; // id → Blob（PDF 本体）
const ST_TEXT = 'libtext'; // id → { id, pages: [ページごとの本文] }（検索用）
const META_KEY = 'meta';

const POS_KEY = 'webpdfviewer.position'; // タブ表示の前回位置
const LIB_POS_KEY = 'webpdfviewer.libposition'; // フォルダ表示の前回位置
const MAX_CANVAS_PIXELS = 4096 * 4096; // iPad のキャンバスメモリ制限対策
const MAX_DPR = 2;
const DEFAULT_MAX_ZOOM = 10; // ピンチで拡大できる最大倍率（config.json の maxZoom で変更可）
const ZOOMED_BASE_PIXELS = 2048 * 2048; // 拡大中のページ全体の下絵（粗くてよい）
const DETAIL_MARGIN = 0.15; // 拡大中に画面外も高精細に描く余白（画面サイズ比）
const TABS_PER_ROW = 3; // これを超えるとタブを複数段に積む
const THUMB_WIDTH = 360;
const MAX_INDEX_PAGES = 1000; // 本文検索用に読み取る最大ページ数

const $ = (sel) => document.querySelector(sel);

const state = {
  config: null,
  mode: 'tabs', // 'tabs' | 'library'
  count: 2, // タブ表示のファイル数
  slots: [], // タブ表示: { name, title, blob } | null
  views: [], // 現在ビューアに表示しているファイル
  active: 0,
  docs: [], // DocView
  tabs: [], // タブ要素
  lib: { folders: [], files: [], folderId: null, fileId: null, query: '', texts: null, gridScroll: 0 },
  adminOpen: false,
  positionReady: false,
};

const naturalCompare = (a, b) => a.localeCompare(b, 'ja', { numeric: true, sensitivity: 'base' });
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
const libraryVisible = () => !$('#library').hidden;

/* ===================================================================
 * 来場者向けの操作制限
 * =================================================================== */
function installLockdown() {
  const prevent = (e) => e.preventDefault();
  const editable = (e) => !!e.target?.closest?.('input, textarea'); // 検索欄などの入力は許可

  // ブラウザ自体のピンチズーム (iOS Safari 独自イベント)。PDF の拡大縮小はビューア内で独自に処理する
  document.addEventListener('gesturestart', prevent, { passive: false });
  document.addEventListener('gesturechange', prevent, { passive: false });
  document.addEventListener('gestureend', prevent, { passive: false });

  // 2本指以上の操作でブラウザがズーム・スクロールしないようにする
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
      if (!state.adminOpen && !editable(e)) e.preventDefault();
    }, { passive: false });
  }

  // Ctrl/Cmd + ホイールのズーム（外付けトラックパッド対策）
  document.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) e.preventDefault();
  }, { passive: false });

  // 外付けキーボードのショートカット（ズーム・保存・印刷・検索など）
  document.addEventListener('keydown', (e) => {
    if (state.adminOpen || editable(e)) return;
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
    this.texts = null; // 検索用本文（初回検索時に読み取り）
    this.token = 0;
    this.width = 0;
    this.zoom = 1; // ピンチによる拡大率
    this.loading = Promise.resolve(); // 2 ページ目以降と目次の読み込み
    this.detailToken = 0;
    this.detailTimer = 0;

    // 近くのページだけ描画し、遠いページはメモリ解放する
    this.renderObserver = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) this.renderPage(+en.target.dataset.n);
    }, { root: viewer, rootMargin: '150% 0px' });
    this.releaseObserver = new IntersectionObserver((entries) => {
      for (const en of entries) if (!en.isIntersecting) this.releasePage(+en.target.dataset.n);
    }, { root: viewer, rootMargin: '400% 0px' });

    viewer.addEventListener('scroll', () => {
      if (this.zoom > 1) this.scheduleDetail();
      if (state.active === this.index) updatePageInfo();
      savePosition();
    }, { passive: true });
  }

  /* PDF 本体が無いときの表示 */
  showMissing(name) {
    const el = document.createElement('div');
    el.className = 'missing';
    el.textContent = `ファイルが見つかりません\n${name}`;
    this.pagesEl.appendChild(el);
  }

  /* 表示中のファイルとその両隣だけ描画する（メモリ節約） */
  isNear() {
    return Math.abs(this.index - state.active) <= 1;
  }

  async load(blob) {
    const token = ++this.token;
    this.clear();
    if (!blob) return;

    const data = new Uint8Array(await blob.arrayBuffer());
    const pdf = await pdfjsLib.getDocument({ ...PDF_OPTIONS, data, worker: sharedWorker() }).promise;
    if (token !== this.token) { pdf.destroy(); return; }
    this.pdf = pdf;

    // 1 ページ目が読めた時点で表示する（全ページの寸法は 1 ページ目と同じと仮定し、後から補正）
    const first = await pdf.getPage(1);
    if (token !== this.token) return;
    const vp = first.getViewport({ scale: 1 });
    for (let n = 1; n <= pdf.numPages; n++) {
      const el = document.createElement('div');
      el.className = 'page';
      el.dataset.n = String(n - 1);
      this.pagesEl.appendChild(el);
      this.pages.push({ el, canvas: null, page: n === 1 ? first : null, width: vp.width, height: vp.height, rendered: 0, task: null, detail: null, detailTask: null });
    }
    this.layout();
    for (const p of this.pages) {
      this.renderObserver.observe(p.el);
      this.releaseObserver.observe(p.el);
    }
    // 残りのページと目次は裏で読み込む（大きな PDF でもすぐ表示・スワイプできるように）
    this.loading = this.loadRest(token);
  }

  async loadRest(token) {
    try {
      for (let i = 1; i < this.pages.length; i++) {
        const page = await this.pdf.getPage(i + 1);
        if (token !== this.token) return;
        const p = this.pages[i];
        p.page = page;
        const vp = page.getViewport({ scale: 1 });
        if (Math.abs(vp.width - p.width) > 0.5 || Math.abs(vp.height - p.height) > 0.5) {
          p.width = vp.width;
          p.height = vp.height;
          p.el.style.height = `${Math.round(this.width * p.height / p.width)}px`;
          p.rendered = 0;
        }
        this.renderIfVisible(i);
      }
      await this.loadOutline(token);
      if (token === this.token && state.docs[state.active] === this) updatePageInfo();
    } catch (err) {
      if (token === this.token) console.error(err);
    }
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

  /* 検索用に各ページの本文を読み取る（結果はキャッシュ） */
  async getTexts() {
    if (this.texts) return this.texts;
    await this.loading;
    const token = this.token;
    const pages = [];
    for (const p of this.pages.slice(0, MAX_INDEX_PAGES)) {
      try {
        const tc = await p.page.getTextContent();
        pages.push(cleanText(tc.items.map((it) => (it.str ?? '') + (it.hasEOL ? ' ' : '')).join('')));
      } catch (_) {
        pages.push('');
      }
      if (token !== this.token) return { pages: [], folded: [] };
    }
    this.texts = { pages, folded: pages.map(fold) };
    return this.texts;
  }

  scrollToPage(i) {
    const p = this.pages[i];
    if (p) this.viewer.scrollTop = Math.max(0, p.el.offsetTop - 8);
  }

  scrollRatio() {
    const h = this.viewer.scrollHeight;
    return h > 0 ? this.viewer.scrollTop / h : 0;
  }

  clear() {
    clearTimeout(this.detailTimer);
    this.detailToken++;
    this.renderObserver.disconnect();
    this.releaseObserver.disconnect();
    this.releaseAll();
    this.pages = [];
    this.outline = [];
    this.texts = null;
    this.pagesEl.innerHTML = '';
    if (this.pdf) { this.pdf.destroy(); this.pdf = null; }
    this.zoom = 1;
    this.viewer.classList.remove('zoomed');
    this.pagesEl.style.transform = '';
    this.viewer.scrollTop = 0;
    this.viewer.scrollLeft = 0;
  }

  destroy() {
    this.token++;
    this.clear();
    this.viewer.remove();
  }

  targetWidth() {
    const avail = this.viewer.clientWidth - 24;
    const max = state.config.maxPageWidth || Infinity;
    return Math.max(100, Math.min(avail, max)) * this.zoom;
  }

  /* 拡大率を変更。画面上の (ax, ay) にあった位置が (tx, ty) に来るようにスクロールを合わせる（座標はビューア内） */
  setZoom(z, ax = this.viewer.clientWidth / 2, ay = this.viewer.clientHeight / 2, tx = ax, ty = ay) {
    z = Math.min(maxZoom(), Math.max(1, z));
    if (z < 1.02) z = 1;
    this.pagesEl.style.transform = '';
    if (z === this.zoom || !this.pages.length) {
      this.zoom = z;
      this.viewer.classList.toggle('zoomed', z > 1);
      return;
    }
    const x = this.viewer.scrollLeft + ax;
    const y = this.viewer.scrollTop + ay;
    let anchor = null;
    for (const p of this.pages) {
      if (p.el.offsetTop + p.el.offsetHeight >= y) {
        anchor = { p, rx: (x - p.el.offsetLeft) / p.el.offsetWidth, ry: (y - p.el.offsetTop) / p.el.offsetHeight };
        break;
      }
    }
    this.zoom = z;
    this.viewer.classList.toggle('zoomed', z > 1);
    this.layout();
    if (anchor) {
      const el = anchor.p.el;
      this.viewer.scrollLeft = z > 1 ? el.offsetLeft + anchor.rx * el.offsetWidth - tx : 0;
      this.viewer.scrollTop = el.offsetTop + anchor.ry * el.offsetHeight - ty;
    }
    this.renderVisible();
  }

  layout() {
    const w = this.targetWidth();
    if (!this.pages.length) { this.width = w; return; }
    // 幅変更時はスクロール位置を比率で維持
    const ratio = this.scrollRatio();
    this.width = w;
    this.clearDetails(); // 位置が変わるので拡大部分の描画はやり直す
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
    this.scheduleDetail();
  }

  renderIfVisible(i) {
    const p = this.pages[i];
    const top = this.viewer.scrollTop;
    const h = this.viewer.clientHeight;
    const y = p.el.offsetTop;
    if (y + p.el.offsetHeight > top - h * 1.5 && y < top + h * 2.5) {
      this.renderPage(i);
      if (this.zoom > 1) this.scheduleDetail();
    }
  }

  /* ---- 拡大中の高精細描画 ----
     PDF はベクターなので、拡大中は画面に見えている範囲だけを画面の解像度で描き直す
     （ページ全体を高解像度で描くと iPad のメモリ上限を超えるため） */
  scheduleDetail() {
    clearTimeout(this.detailTimer);
    if (this.zoom <= 1) { this.clearDetails(); return; }
    this.detailTimer = setTimeout(() => this.renderDetails(), 120);
  }

  clearDetails() {
    this.detailToken++;
    for (const p of this.pages) this.dropDetail(p);
  }

  dropDetail(p) {
    if (p.detailTask) { p.detailTask.cancel(); p.detailTask = null; }
    if (p.detail) {
      p.detail.width = 0; p.detail.height = 0;
      p.detail.remove();
      p.detail = null;
    }
  }

  async renderDetails() {
    const token = ++this.detailToken;
    if (this.zoom <= 1 || !this.isNear() || !this.pages.length) return;
    const v = this.viewer;
    const mx = v.clientWidth * DETAIL_MARGIN;
    const my = v.clientHeight * DETAIL_MARGIN;
    const rx0 = v.scrollLeft - mx;
    const ry0 = v.scrollTop - my;
    const rx1 = v.scrollLeft + v.clientWidth + mx;
    const ry1 = v.scrollTop + v.clientHeight + my;
    const jobs = [];
    for (const p of this.pages) {
      const el = p.el;
      const x0 = Math.max(0, rx0 - el.offsetLeft);
      const y0 = Math.max(0, ry0 - el.offsetTop);
      const x1 = Math.min(el.offsetWidth, rx1 - el.offsetLeft);
      const y1 = Math.min(el.offsetHeight, ry1 - el.offsetTop);
      if (x1 <= x0 || y1 <= y0 || !p.page) { this.dropDetail(p); continue; }
      jobs.push({ p, x0: Math.floor(x0), y0: Math.floor(y0), x1: Math.ceil(x1), y1: Math.ceil(y1) });
    }
    for (const j of jobs) {
      if (token !== this.detailToken) return;
      await this.renderDetail(j, token);
    }
  }

  async renderDetail({ p, x0, y0, x1, y1 }, token) {
    const w = x1 - x0;
    const h = y1 - y0;
    let k = Math.min(window.devicePixelRatio || 1, MAX_DPR); // 画面 1px あたりの描画ピクセル
    if (w * h * k * k > MAX_CANVAS_PIXELS) k = Math.sqrt(MAX_CANVAS_PIXELS / (w * h));
    // 下絵で十分な解像度なら不要
    if (p.canvas && p.canvas.width >= p.el.offsetWidth * k * 0.95) { this.dropDetail(p); return; }
    const vp = p.page.getViewport({ scale: (this.width / p.width) * k });
    const canvas = document.createElement('canvas');
    canvas.className = 'detail';
    canvas.width = Math.round(w * k);
    canvas.height = Math.round(h * k);
    const ctx = canvas.getContext('2d', { alpha: false });
    if (p.detailTask) p.detailTask.cancel();
    const task = p.page.render({
      canvasContext: ctx,
      viewport: vp,
      transform: [1, 0, 0, 1, -x0 * k, -y0 * k],
      annotationMode: pdfjsLib.AnnotationMode.ENABLE,
    });
    p.detailTask = task;
    try {
      await task.promise;
    } catch (_) {
      canvas.width = 0; canvas.height = 0;
      if (p.detailTask === task) p.detailTask = null;
      return;
    }
    if (p.detailTask === task) p.detailTask = null;
    if (token !== this.detailToken || !this.pages.includes(p) || !this.isNear()) {
      canvas.width = 0; canvas.height = 0;
      return;
    }
    if (p.detail) { p.detail.width = 0; p.detail.height = 0; p.detail.remove(); }
    Object.assign(canvas.style, { left: `${x0}px`, top: `${y0}px`, width: `${w}px`, height: `${h}px` });
    p.el.appendChild(canvas);
    p.detail = canvas;
  }

  async renderPage(i) {
    const p = this.pages[i];
    if (!p || !p.page || p.rendered === this.width || p.task || !this.isNear()) return;
    const cssW = this.width;
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    let scale = (cssW / p.width) * dpr;
    const pixels = p.width * scale * p.height * scale;
    const cap = this.zoom > 1 ? ZOOMED_BASE_PIXELS : MAX_CANVAS_PIXELS; // 拡大中の細部は renderDetail で描く
    if (pixels > cap) scale *= Math.sqrt(cap / pixels);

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
    p.el.insertBefore(canvas, p.el.firstChild); // 高精細部分（detail）より下に置く
    p.rendered = cssW;
    if (cssW !== this.width) this.renderPage(i); // 描画中に回転した場合
  }

  releasePage(i) {
    const p = this.pages[i];
    if (!p) return;
    if (p.task) { p.task.cancel(); p.task = null; }
    this.dropDetail(p);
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
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of [ST_SLOTS, ST_FOLDERS, ST_FILES, ST_BLOBS, ST_TEXT]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbRun(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => { db.close(); resolve(req?.result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
    tx.onabort = () => { db.close(); reject(tx.error); };
  });
}

const idb = {
  get: (store, key) => dbRun(store, 'readonly', (s) => s.get(key)),
  put: (store, key, val) => dbRun(store, 'readwrite', (s) => s.put(val, key)),
  del: (store, key) => dbRun(store, 'readwrite', (s) => s.delete(key)),
  all: (store) => dbRun(store, 'readonly', (s) => s.getAll()),
  clear: (store) => dbRun(store, 'readwrite', (s) => s.clear()),
};

/* Safari（特に iPad・プライベートブラウズ）は IndexedDB への Blob 保存に失敗することがあるため、
   PDF もサムネイルも ArrayBuffer で保存し、使うときに Blob に戻す（旧形式の Blob もそのまま読める） */
const asBlob = (v, type) => (v == null ? null : v instanceof Blob ? v : new Blob([v], { type }));
const pdfBlob = (v) => asBlob(v, 'application/pdf');
const thumbBlob = (file) => asBlob(file.thumbData ?? file.thumb, 'image/jpeg');

const maxFiles = () => Math.max(1, Number(state.config.maxFiles) || 9);
const clampCount = (n) => Math.min(maxFiles(), Math.max(1, Math.floor(Number(n)) || 1));

/* ---- 画面の明るさ（system: 端末の設定に合わせる / light / dark） ---- */
const THEME_KEY = 'webpdfviewer.theme';
const THEMES = ['system', 'light', 'dark'];
const lightMedia = matchMedia('(prefers-color-scheme: light)');
function applyTheme() {
  const pref = state.theme ?? 'system';
  const light = pref === 'light' || (pref === 'system' && lightMedia.matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', light ? '#f4f4f4' : '#111111');
  try { localStorage.setItem(THEME_KEY, pref); } catch (_) { /* noop */ } // 次回起動時の最初の描画用
}
lightMedia.addEventListener?.('change', () => { if ((state.theme ?? 'system') === 'system') applyTheme(); });

async function loadMeta() {
  let meta = null;
  try { meta = await idb.get(ST_SLOTS, META_KEY); } catch (e) { console.error(e); }
  state.count = clampCount(meta?.count ?? state.config.defaultFileCount ?? 2);
  state.mode = (meta?.mode ?? state.config.defaultMode) === 'library' ? 'library' : 'tabs';
  const theme = meta?.theme ?? state.config.defaultTheme;
  state.theme = THEMES.includes(theme) ? theme : 'system';
  applyTheme();
}

const saveMeta = () => idb.put(ST_SLOTS, META_KEY, { count: state.count, mode: state.mode, theme: state.theme ?? 'system' });

async function restoreSlots() {
  state.slots = [];
  for (let i = 0; i < state.count; i++) {
    let s = null;
    try { s = (await idb.get(ST_SLOTS, i)) || null; } catch (e) { console.error(e); }
    if (s) s = { name: s.name, title: s.title, url: s.url, blob: pdfBlob(s.data ?? s.blob) }; // blob が無い = ファイルが見つからない
    state.slots.push(s);
  }
}

/* ===================================================================
 * タブとビューアの生成
 * =================================================================== */
function clearViews() {
  for (const d of state.docs) d.destroy();
  state.docs = [];
  state.tabs = [];
  state.views = [];
  $('#tabs').innerHTML = '';
  $('#track').innerHTML = '';
  updatePageInfo();
}

function buildViews(views) {
  clearViews();
  state.views = views;
  const n = Math.max(1, views.length);
  const tabsEl = $('#tabs');
  const track = $('#track');

  // 1 段に最大 3 つ。4 つ以上は段数を増やし、各段の数をなるべく揃える
  const rows = Math.ceil(n / TABS_PER_ROW);
  const cols = Math.ceil(n / rows);
  tabsEl.style.setProperty('--cols', cols);
  document.documentElement.style.setProperty('--count', n);

  for (let i = 0; i < n; i++) {
    const tab = document.createElement('button');
    tab.className = 'tab';
    tab.setAttribute('role', 'tab');
    const title = document.createElement('span');
    title.className = 'tab-title';
    title.textContent = views[i] ? views[i].title : '（未設定）';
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

/* views: [{ name, title, blob } | null] を表示 */
async function loadViews(views) {
  closeToc();
  buildViews(views);
  const docs = state.docs;
  showMessage('読み込み中…');
  const errors = [];
  await Promise.all(views.map(async (v, i) => {
    try {
      await docs[i].load(v?.blob);
      if (v && !v.blob) docs[i].showMissing(v.name); // QR で名前だけ受け取った PDF など
    } catch (err) {
      console.error(err);
      errors.push(`${v?.name ?? ''} を表示できません`);
    }
  }));
  if (docs !== state.docs) return; // 読み込み中に別のファイルへ切り替わった
  showMessage(errors.join('\n'));
  setActive(state.active);
}

function setActive(i) {
  const n = Math.max(1, state.docs.length);
  i = Math.min(n - 1, Math.max(0, i));
  state.active = i;
  state.tabs.forEach((t, k) => {
    t.classList.toggle('active', k === i);
    t.setAttribute('aria-selected', String(k === i));
  });
  // 他のファイルの拡大は解除する
  for (const d of state.docs) if (d.index !== i && d.zoom !== 1) d.setZoom(1);
  const track = $('#track');
  if (!navBusy) resetSlideStyle(track); // 中断したスワイプの半透明などを残さない
  track.style.transform = `translate3d(${(-i * 100) / n}%, 0, 0)`;
  // 遠いファイルの描画を解放し、近いファイルを描画
  for (const d of state.docs) {
    if (d.isNear()) d.renderVisible(); else d.releaseAll();
  }
  updatePageInfo();
  savePosition();
}

/* ===================================================================
 * 前回の表示位置を保存・復元
 * =================================================================== */
let saveTimer = 0;
function savePosition() {
  if (!state.positionReady || state.config.restoreLastPosition === false) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      if (state.mode === 'tabs') {
        const scroll = state.docs.map((d) => d.scrollRatio());
        const names = state.slots.map((s) => s?.name ?? null);
        localStorage.setItem(POS_KEY, JSON.stringify({ active: state.active, scroll, names }));
      } else {
        const { folderId, fileId } = state.lib;
        const scroll = fileId && state.docs[0] ? state.docs[0].scrollRatio() : 0;
        localStorage.setItem(LIB_POS_KEY, JSON.stringify({ folderId, fileId, scroll }));
      }
    } catch (_) { /* noop */ }
  }, 300);
}

function readPosition(key) {
  if (state.config.restoreLastPosition === false) return null;
  try { return JSON.parse(localStorage.getItem(key)); } catch (_) { return null; }
}

function restoreTabsPosition() {
  const pos = readPosition(POS_KEY);
  if (!pos) return;
  state.docs.forEach((d, i) => {
    // 同じファイルのときだけスクロール位置を戻す
    if (pos.names?.[i] && pos.names[i] === state.slots[i]?.name && pos.scroll?.[i] > 0) {
      d.viewer.scrollTop = pos.scroll[i] * d.viewer.scrollHeight;
    }
  });
  setActive(Number.isInteger(pos.active) ? pos.active : 0);
}

async function restoreLibraryPosition() {
  const pos = readPosition(LIB_POS_KEY);
  const file = pos?.fileId && state.lib.files.find((f) => f.id === pos.fileId);
  if (file) {
    await openLibFile(file.id);
    const d = state.docs[0];
    await d?.loading;
    if (d && d === state.docs[0] && pos.scroll > 0) d.viewer.scrollTop = pos.scroll * d.viewer.scrollHeight;
    return;
  }
  await showLibrary(pos?.folderId ?? null);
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
    const hasPages = !!doc && doc.pages.length > 0 && !libraryVisible() && $('#tab-search').hidden;
    info.hidden = !hasPages;
    $('#toc-btn').hidden = !(hasPages && doc.outline.length && state.config.showOutline !== false);
    if (!hasPages) return;
    $('#page-num').textContent = `${doc.currentPage() + 1} / ${doc.pages.length}`;
    const ch = state.config.showOutline !== false ? doc.currentOutline() : null;
    $('#page-chapter').textContent = ch ? ch.title : '';
  });
}

/* ===================================================================
 * 横スワイプでファイルを移動（タブ表示）
 * =================================================================== */
/* フォルダ表示で開いている PDF と同じフォルダの PDF 一覧 */
function libSiblings() {
  const cur = state.lib.files.find((f) => f.id === state.lib.fileId);
  return cur ? filesIn(folderKey(cur)).filter((f) => !f.missing || f.id === cur.id) : []; // 見つからない PDF はスワイプで飛ばす
}
const SWIPE_DIST = 60; // ゆっくり動かしてもこの距離（px）で切替
const MIN_FLICK = 25; // 素早く払った場合はこの距離（px）で切替
const FLICK_SPEED = 0.3; // 素早く払った判定の速さ（px/ms）
/* 横スワイプの判定: 1 = 左へ払った（次へ）, -1 = 右へ払った（前へ）, 0 = 切替なし */
function swipeDir(dx, v) {
  if (dx <= -SWIPE_DIST || (dx <= -MIN_FLICK && v <= -FLICK_SPEED)) return 1;
  if (dx >= SWIPE_DIST || (dx >= MIN_FLICK && v >= FLICK_SPEED)) return -1;
  return 0;
}
const EDGE_WIDTH = 32; // 画面の左右端からこの幅で始めた内向きのスワイプは「戻る」
const libFileOpen = () => state.mode === 'library' && !!state.lib.fileId && !libraryVisible();
const libFileSwipe = () => state.mode === 'library' && !!state.lib.fileId && !libraryVisible() && libSiblings().length > 1;

/* ---- 画面切替アニメーションの共通処理 ----
   切替は同時に 1 つだけ実行し、終了時は必ず表示状態を元に戻す（白画面・半透明のまま残るのを防ぐ） */
let navBusy = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resetSlideStyle(el) {
  el.classList.remove('dragging');
  el.style.transition = '';
  el.style.opacity = '';
}

/* el を dir 方向へ送り出し → change() → 反対側から戻す
   （#track はタブ表示で表示中のファイルの位置 -active*幅 を基準にする） */
async function slideChange(el, dir, change) {
  if (navBusy) return;
  navBusy = true;
  const w = $('#viewers').clientWidth;
  const isTrack = el === $('#track');
  const base = () => (isTrack ? -state.active * w : 0);
  try {
    el.style.transition = 'transform 0.16s ease-in, opacity 0.16s';
    el.style.transform = `translate3d(${base() - dir * w * 0.5}px, 0, 0)`;
    el.style.opacity = '0';
    await sleep(160);
    await change();
    el.style.transition = 'none';
    el.style.transform = `translate3d(${base() + dir * w * 0.3}px, 0, 0)`;
    void el.offsetWidth; // 反映させてからアニメーション
    el.style.transition = 'transform 0.2s ease-out, opacity 0.2s';
    el.style.transform = isTrack ? `translate3d(${base()}px, 0, 0)` : '';
    el.style.opacity = '';
    await sleep(200);
  } catch (e) {
    console.error(e);
  } finally {
    resetSlideStyle(el);
    if (isTrack) el.style.transform = `translate3d(${(-state.active * 100) / Math.max(1, state.docs.length)}%, 0, 0)`;
    else el.style.transform = '';
    navBusy = false;
  }
}

/* フォルダ表示: 開いている PDF からフォルダ内の次／前の PDF へ（最後の次は最初へ） */
function slideToFile(dir) {
  const files = libSiblings();
  const n = files.length;
  if (n < 2) return;
  const idx = Math.max(0, files.findIndex((f) => f.id === state.lib.fileId));
  const next = files[(idx + dir + n) % n];
  return slideChange($('#track'), dir, () => openLibFile(next.id));
}

/* 画面端からのスワイプで一覧へ戻る（side: 'left' は右へ、'right' は左へ送り出す） */
async function edgeBack(side) {
  if (navBusy) return;
  navBusy = true;
  const track = $('#track');
  const w = $('#viewers').clientWidth;
  try {
    track.style.transition = 'transform 0.16s ease-in, opacity 0.16s';
    track.style.transform = `translate3d(${side === 'left' ? w : -w}px, 0, 0)`;
    track.style.opacity = '0';
    await sleep(160);
    await libraryBack();
  } catch (e) {
    console.error(e);
  } finally {
    resetSlideStyle(track);
    track.style.transform = 'translate3d(0, 0, 0)';
    navBusy = false;
  }
}

/* タブ表示: 次／前のファイルへ（最後の次は最初、最初の前は最後へ。巡回時は短いフェードで切替） */
function tabsGo(dir) {
  const n = state.docs.length;
  if (state.mode !== 'tabs' || n < 2 || navBusy) return;
  const i = state.active + dir;
  if (i >= 0 && i < n) return setActive(i);
  return slideChange($('#track'), dir, () => setActive((i + n) % n));
}

/* ---- 横スワイプの共通処理 ----
   指の操作は touch イベントで扱い、横方向と判定した時点で縦スクロールを止める。
   （pointer イベントだと、iPad が途中で縦スクロールと判断した瞬間に pointercancel となり、
     次のファイルが見えかけてから元に戻ってしまう）。マウス・ペンは pointer イベントで扱う。
   handlers: start(target, x, y) → 開始するなら true / lock() 横方向に確定 / move(dx) / end(dx, v, cancelled) */
const LOCK_DIST = 8; // 方向を判定する移動量（px）

function horizontalGesture(area, handlers) {
  let g = null; // { id, touch, sx, sy, dx, mode, samples }
  const begin = (id, touch, x, y, target) => {
    if (g || !handlers.start(target, x, y)) return;
    g = { id, touch, sx: x, sy: y, dx: 0, mode: null, samples: [[performance.now(), x]] };
  };
  // 直近 100ms の速さ（ゆっくり動かしてから払った場合も払ったと判定）
  const velocity = () => {
    const now = performance.now();
    const s = g.samples.filter(([t]) => now - t <= 100);
    if (s.length < 2) return 0;
    return (s[s.length - 1][1] - s[0][1]) / Math.max(1, s[s.length - 1][0] - s[0][0]);
  };
  const step = (x, y, e) => {
    const mx = x - g.sx;
    const my = y - g.sy;
    if (!g.mode) {
      if (Math.abs(mx) < LOCK_DIST && Math.abs(my) < LOCK_DIST) return false;
      // 斜めの場合は横を優先（縦スクロールは縦にはっきり動かしたときだけ）
      g.mode = Math.abs(mx) >= Math.abs(my) * 0.8 ? 'h' : 'v';
      if (g.mode === 'v') { g = null; return false; }
      handlers.lock();
    }
    if (g.touch && e.cancelable) e.preventDefault(); // 縦スクロールさせない
    g.dx = mx;
    g.samples.push([performance.now(), x]);
    if (g.samples.length > 12) g.samples.shift();
    handlers.move(mx);
    return true;
  };
  const finish = (cancelled) => {
    const cur = g;
    if (!cur) return;
    const v = velocity();
    g = null;
    if (cur.mode === 'h') handlers.end(cur.dx, v, cancelled);
  };

  // 指（touch）
  area.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { finish(true); return; } // 2 本目の指（ピンチ）で取り消し
    const t = e.changedTouches[0];
    begin(t.identifier, true, t.clientX, t.clientY, e.target);
  }, { passive: true });
  area.addEventListener('touchmove', (e) => {
    if (!g?.touch) return;
    const t = [...e.changedTouches].find((c) => c.identifier === g.id);
    if (t) step(t.clientX, t.clientY, e);
  }, { passive: false });
  area.addEventListener('touchend', (e) => {
    if (g?.touch && [...e.changedTouches].some((c) => c.identifier === g.id)) finish(false);
  });
  area.addEventListener('touchcancel', () => { if (g?.touch) finish(true); });

  // マウス・ペン
  area.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch' || (e.pointerType === 'mouse' && e.button !== 0)) return;
    begin(e.pointerId, false, e.clientX, e.clientY, e.target);
  });
  area.addEventListener('pointermove', (e) => {
    if (!g || g.touch || e.pointerId !== g.id) return;
    const locked = !!g.mode;
    if (step(e.clientX, e.clientY, e) && !locked) {
      try { area.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
    }
  });
  area.addEventListener('pointerup', (e) => { if (g && !g.touch && e.pointerId === g.id) finish(false); });
  area.addEventListener('pointercancel', (e) => { if (g && !g.touch && e.pointerId === g.id) finish(true); });

  return { cancel: () => finish(true) };
}

function setupSwipe() {
  const area = $('#viewers');
  const track = $('#track');
  let kind = null; // 'tabs': タブ切替 / 'file': フォルダ内の PDF 切替 / 'edge-left' 'edge-right': 一覧へ戻る

  const snapBack = () => {
    resetSlideStyle(track);
    track.style.transform = `translate3d(${(-state.active * 100) / Math.max(1, state.docs.length)}%, 0, 0)`;
  };

  const gesture = horizontalGesture(area, {
    start(target, x) {
      if (target.closest('#toc-btn, #tab-search') || libraryVisible() || navBusy || pinching) return false;
      if (state.docs[state.active]?.zoom > 1) return false; // 拡大中は横スワイプで表示位置を動かす
      const rect = area.getBoundingClientRect();
      if (libFileOpen() && x - rect.left <= EDGE_WIDTH) kind = 'edge-left';
      else if (libFileOpen() && rect.right - x <= EDGE_WIDTH) kind = 'edge-right';
      else if (libFileSwipe()) kind = 'file';
      else if (state.mode === 'tabs' && state.docs.length > 1) kind = 'tabs';
      else return false;
      return true;
    },
    lock() {
      track.classList.add('dragging');
    },
    move(dx) {
      const w = area.clientWidth;
      if (kind === 'tabs') {
        // 最初と最後のファイルの外側は巡回するので抵抗はつけない
        track.style.transform = `translate3d(${-state.active * w + dx}px, 0, 0)`;
        return;
      }
      let x = dx;
      if (kind === 'edge-left') x = Math.max(0, dx);
      if (kind === 'edge-right') x = Math.min(0, dx);
      track.style.transform = `translate3d(${x}px, 0, 0)`;
      track.style.opacity = String(1 - Math.min(0.6, Math.abs(x) / w));
    },
    end(dx, v, cancelled) {
      // 中断（ピンチ開始など）は確定せず元に戻す
      if (cancelled) { snapBack(); return; }
      track.classList.remove('dragging');
      // 一定距離動かすか、短くても素早く払ったら確定
      const dir = swipeDir(dx, v);
      const toNext = dir === 1;
      const toPrev = dir === -1;
      if (kind === 'edge-left') {
        if (toPrev) edgeBack('left'); else snapBack();
      } else if (kind === 'edge-right') {
        if (toNext) edgeBack('right'); else snapBack();
      } else if (kind === 'file') {
        if (toNext) slideToFile(1);
        else if (toPrev) slideToFile(-1);
        else snapBack();
      } else if (toNext) tabsGo(1);
      else if (toPrev) tabsGo(-1);
      else snapBack();
    },
  });
  // ピンチが始まったらスワイプを取り消す
  cancelSwipe = gesture.cancel;

  // 外付けキーボードの左右キー
  document.addEventListener('keydown', (e) => {
    if (state.adminOpen || e.target.closest?.('input')) return;
    if (state.docs[state.active]?.zoom > 1) return;
    if (libFileSwipe()) {
      if (e.key === 'ArrowLeft') slideToFile(-1);
      else if (e.key === 'ArrowRight') slideToFile(1);
      return;
    }
    if (state.mode !== 'tabs') return;
    if (e.key === 'ArrowLeft') tabsGo(-1);
    else if (e.key === 'ArrowRight') tabsGo(1);
  });
}

/* ===================================================================
 * ピンチで拡大縮小（表示中のファイルのみ）
 * =================================================================== */
let cancelSwipe = () => {};
let pinching = false;
const maxZoom = () => Math.max(1, Number(state.config.maxZoom) || DEFAULT_MAX_ZOOM);

function setupPinch() {
  const area = $('#viewers');
  let p = null;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const mid = (t) => ({ x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 });

  area.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 2 || p || maxZoom() <= 1) return;
    if (libraryVisible() || navBusy || state.adminOpen || e.target.closest('#tab-search, #toc-btn')) return;
    const doc = state.docs[state.active];
    if (!doc || !doc.pages.length || !doc.viewer.contains(e.target)) return;
    cancelSwipe();
    pinching = true;
    const rect = doc.viewer.getBoundingClientRect();
    const m = mid(e.touches);
    p = { doc, rect, d0: Math.max(1, dist(e.touches)), m0: m, m, z: doc.zoom };
    // 指の中心を基準に拡大（.pages 内の座標）
    const ox = doc.viewer.scrollLeft + m.x - rect.left - doc.pagesEl.offsetLeft;
    const oy = doc.viewer.scrollTop + m.y - rect.top - doc.pagesEl.offsetTop;
    doc.pagesEl.style.transformOrigin = `${ox}px ${oy}px`;
  }, { passive: true });

  area.addEventListener('touchmove', (e) => {
    if (!p || e.touches.length < 2) return;
    const max = maxZoom();
    p.z = Math.min(max * 1.2, Math.max(0.8, p.doc.zoom * dist(e.touches) / p.d0));
    p.m = mid(e.touches);
    const r = p.z / p.doc.zoom;
    p.doc.pagesEl.style.transform = `translate(${p.m.x - p.m0.x}px, ${p.m.y - p.m0.y}px) scale(${r})`;
  }, { passive: true });

  const end = (e) => {
    if (!p || e.touches.length >= 2) return;
    const { doc, rect, m0, m, z } = p;
    p = null;
    doc.setZoom(z, m0.x - rect.left, m0.y - rect.top, m.x - rect.left, m.y - rect.top);
    updatePageInfo();
    savePosition();
  };
  area.addEventListener('touchend', end);
  area.addEventListener('touchcancel', end);

  // ダブルタップで通常の倍率に戻す（タップした位置を基準に）
  const resetAt = (x, y, target) => {
    const doc = state.docs[state.active];
    if (!doc || doc.zoom <= 1 || libraryVisible() || navBusy || state.adminOpen) return;
    if (!doc.viewer.contains(target)) return;
    const rect = doc.viewer.getBoundingClientRect();
    doc.setZoom(1, x - rect.left, y - rect.top);
    updatePageInfo();
    savePosition();
  };
  let tap = null;
  let lastTap = null;
  area.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    tap = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, t: performance.now() } : null;
    if (e.touches.length > 1) lastTap = null;
  }, { passive: true });
  area.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (tap && t && Math.hypot(t.clientX - tap.x, t.clientY - tap.y) > 10) tap = null;
  }, { passive: true });
  area.addEventListener('touchend', (e) => {
    const now = performance.now();
    const cur = tap;
    tap = null;
    if (!cur || e.touches.length || now - cur.t > 300) { lastTap = null; return; }
    if (lastTap && now - lastTap.t < 400 && Math.hypot(cur.x - lastTap.x, cur.y - lastTap.y) < 40) {
      lastTap = null;
      resetAt(cur.x, cur.y, e.target);
    } else {
      lastTap = { ...cur, t: now };
    }
  });
  area.addEventListener('dblclick', (e) => resetAt(e.clientX, e.clientY, e.target)); // マウス操作時

  // 指がすべて離れるまでスワイプは始めない
  const release = (e) => { if (!p && !e.touches.length) pinching = false; };
  document.addEventListener('touchend', release);
  document.addEventListener('touchcancel', release);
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
  $('#toc-title').textContent = (state.views[state.active]?.title ?? '目次').replace(/\n/g, ' ');
  $('#toc').hidden = false;
  if (curEl) curEl.scrollIntoView({ block: 'center' });
}

function closeToc() {
  $('#toc').hidden = true;
}

/* ===================================================================
 * タブ表示の検索（虫めがねで展開）
 * =================================================================== */
function makeSnippet(src, idx, len) {
  const from = Math.max(0, idx - 24);
  const to = Math.min(src.length, idx + len + 40);
  return {
    before: (from > 0 ? '…' : '') + src.slice(from, idx),
    match: src.slice(idx, idx + len),
    after: src.slice(idx + len, to) + (to < src.length ? '…' : ''),
  };
}

const TS_MAX_RESULTS = 200;

function openTabSearch() {
  closeToc();
  $('#tab-search').hidden = false;
  $('#search-btn').classList.add('open');
  updatePageInfo();
  $('#ts-input').focus();
}

function closeTabSearch(clear = false) {
  $('#tab-search').hidden = true;
  $('#search-btn').classList.remove('open');
  $('#ts-input').blur();
  if (clear) {
    $('#ts-input').value = '';
    $('#ts-results').innerHTML = '';
    $('#ts-count').textContent = '';
  }
  updatePageInfo();
}

let tsToken = 0;
async function runTabSearch() {
  const token = ++tsToken;
  const list = $('#ts-results');
  const count = $('#ts-count');
  const q = cleanText($('#ts-input').value);
  if (!q) { list.innerHTML = ''; count.textContent = ''; return; }
  const fq = fold(q);
  count.textContent = '検索中…';
  const results = [];
  for (const [i, doc] of state.docs.entries()) {
    const t = await doc.getTexts();
    if (token !== tsToken) return;
    t.folded.forEach((pg, n) => {
      const idx = pg.indexOf(fq);
      if (idx >= 0) results.push({ tab: i, page: n, snippet: makeSnippet(t.pages[n], idx, fq.length) });
    });
  }
  list.innerHTML = '';
  count.textContent = results.length
    ? `${results.length} 件${results.length > TS_MAX_RESULTS ? `（先頭 ${TS_MAX_RESULTS} 件を表示）` : ''}`
    : '見つかりませんでした';
  for (const res of results.slice(0, TS_MAX_RESULTS)) {
    const li = document.createElement('li');
    const head = document.createElement('div');
    head.className = 'ts-head';
    const title = (state.views[res.tab]?.title ?? '').replace(/\n/g, ' ');
    head.textContent = state.docs.length > 1 ? `${title} · p.${res.page + 1}` : `p.${res.page + 1}`;
    const snip = document.createElement('div');
    snip.className = 'ts-snip';
    const mark = document.createElement('mark');
    mark.textContent = res.snippet.match;
    snip.append(res.snippet.before, mark, res.snippet.after);
    li.append(head, snip);
    li.addEventListener('click', () => {
      setActive(res.tab);
      state.docs[res.tab].scrollToPage(res.page);
      closeTabSearch();
    });
    list.appendChild(li);
  }
  list.scrollTop = 0;
}

function setupTabSearch() {
  const input = $('#ts-input');
  let timer = 0;
  $('#search-btn').addEventListener('click', () => {
    if ($('#tab-search').hidden) openTabSearch(); else closeTabSearch();
  });
  $('#ts-close').addEventListener('click', () => closeTabSearch());
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(runTabSearch, 250);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur(); // キーボードを閉じる
  });
}

/* ===================================================================
 * フォルダ表示（来場者画面）: 上部タブでフォルダ切替 + 検索
 * =================================================================== */
async function refreshLibrary() {
  try {
    state.lib.folders = (await idb.all(ST_FOLDERS)).sort((a, b) => a.order - b.order);
    const order = new Map(state.lib.folders.map((f, i) => [f.id, i]));
    state.lib.files = (await idb.all(ST_FILES)).sort((a, b) =>
      (order.get(a.folderId) ?? -1) - (order.get(b.folderId) ?? -1) || naturalCompare(a.title, b.title));
  } catch (e) {
    console.error(e);
    state.lib.folders = [];
    state.lib.files = [];
  }
  state.lib.texts = null; // 検索用本文は必要になったら読み込む
}

/* フォルダに入っていない PDF は、来場者には最後の「未分類」フォルダとして見せる */
const UNSORTED_ID = '__unsorted__';
const UNSORTED_NAME = '未分類';
const inFolder = (file) => state.lib.folders.some((d) => d.id === file.folderId);
const folderKey = (file) => (inFolder(file) ? file.folderId : UNSORTED_ID);
function visibleFolders() {
  const list = state.lib.folders;
  return state.lib.files.some((f) => !inFolder(f)) ? [...list, { id: UNSORTED_ID, name: UNSORTED_NAME }] : list;
}
const filesIn = (folderId) => state.lib.files.filter((f) => (folderId === UNSORTED_ID ? !inFolder(f) : f.folderId === folderId));
const firstFolderId = () => visibleFolders()[0]?.id ?? null;
const folderName = (id) => visibleFolders().find((f) => f.id === id)?.name ?? '';

/* ---- 検索用の文字列処理 ---- */
// 全角半角を統一し、空白を整理（日本語の文字間に入る余分な空白は除去）
const cleanText = (s) => String(s || '').normalize('NFKC').replace(/\s+/g, ' ')
  .replace(/([^\x00-\x7F]) (?=[^\x00-\x7F])/g, '$1').trim();
// 大文字小文字・カタカナひらがなを区別しない比較用（文字位置は cleanText と一致）
function fold(s) {
  let out = '';
  for (const ch of s) {
    let c = ch.toLowerCase();
    if (c.length !== ch.length) c = ch;
    const code = c.charCodeAt(0);
    if (code >= 0x30a1 && code <= 0x30f6) c = String.fromCharCode(code - 0x60);
    out += c;
  }
  return out;
}

async function loadTexts() {
  if (state.lib.texts) return state.lib.texts;
  const map = new Map();
  try {
    for (const t of await idb.all(ST_TEXT)) {
      if (t?.id && Array.isArray(t.pages)) map.set(t.id, { pages: t.pages, folded: t.pages.map(fold) });
    }
  } catch (e) { console.error(e); }
  state.lib.texts = map;
  return map;
}

async function searchLibrary(query) {
  const q = cleanText(query);
  const fq = fold(q);
  const texts = await loadTexts();
  const titleHits = [];
  const bodyHits = [];
  for (const file of state.lib.files) {
    if (fold(cleanText(`${file.title} ${file.name}`)).includes(fq)) {
      titleHits.push({ file });
      continue;
    }
    const t = texts.get(file.id);
    if (!t) continue;
    let first = -1;
    let n = 0;
    t.folded.forEach((pg, i) => {
      if (pg.includes(fq)) { n++; if (first < 0) first = i; }
    });
    if (first < 0) continue;
    const idx = t.folded[first].indexOf(fq);
    const src = t.pages[first];
    const from = Math.max(0, idx - 24);
    const to = Math.min(src.length, idx + fq.length + 40);
    bodyHits.push({
      file,
      page: first,
      hits: n,
      snippet: {
        before: (from > 0 ? '…' : '') + src.slice(from, idx),
        match: src.slice(idx, idx + fq.length),
        after: src.slice(idx + fq.length, to) + (to < src.length ? '…' : ''),
      },
    });
  }
  return [...titleHits, ...bodyHits];
}

/* ---- サムネイル ---- */
let thumbUrls = [];
function revokeThumbs() {
  for (const u of thumbUrls) URL.revokeObjectURL(u);
  thumbUrls = [];
}
function thumbUrl(blob) {
  const u = URL.createObjectURL(blob);
  thumbUrls.push(u);
  return u;
}

/* ---- フォルダタブ ---- */
function buildLibTabs() {
  const el = $('#libtabs');
  el.innerHTML = '';
  const folders = visibleFolders();
  const n = folders.length;
  el.hidden = n === 0;
  if (!n) return;
  const rows = Math.ceil(n / TABS_PER_ROW);
  el.style.setProperty('--cols', Math.ceil(n / rows));
  for (const folder of folders) {
    const tab = document.createElement('button');
    tab.className = 'tab';
    tab.setAttribute('role', 'tab');
    tab.dataset.id = folder.id;
    const title = document.createElement('span');
    title.className = 'tab-title';
    title.textContent = folder.name;
    tab.appendChild(title);
    tab.addEventListener('click', () => {
      setQuery('');
      showLibrary(folder.id);
    });
    el.appendChild(tab);
  }
}

function markLibTabs() {
  // 検索中は全フォルダが対象なのでタブの選択表示を外す
  for (const t of $('#libtabs').children) {
    t.classList.toggle('active', !state.lib.query && t.dataset.id === state.lib.folderId);
  }
}

function setQuery(q) {
  state.lib.query = q;
  $('#lib-search').value = q;
}

function fileCard({ file, page, hits, snippet }, searching) {
  const card = document.createElement('button');
  card.className = 'lib-card';
  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  if (thumbBlob(file)) {
    const img = document.createElement('img');
    img.src = thumbUrl(thumbBlob(file));
    img.alt = '';
    thumb.appendChild(img);
  } else if (file.missing) {
    thumb.classList.add('missing');
    thumb.textContent = 'ファイルが\n見つかりません';
  }
  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = file.title;
  const sub = document.createElement('div');
  sub.className = 'sub';
  if (searching) {
    let head = folderName(folderKey(file));
    if (page != null) head += ` · p.${page + 1}${hits > 1 ? ` ほか ${hits - 1} ページ` : ''}`;
    sub.append(head);
    if (snippet) {
      const mark = document.createElement('mark');
      mark.textContent = snippet.match;
      sub.append(document.createElement('br'), snippet.before, mark, snippet.after);
    }
  } else if (file.pages) {
    sub.textContent = `${file.pages} ページ`;
  }
  card.append(thumb, name, sub);
  card.addEventListener('click', () => openLibFile(file.id, page ?? null));
  return card;
}

let gridToken = 0;
async function renderLibGrid() {
  const token = ++gridToken;
  const grid = $('#lib-grid');
  const count = $('#lib-count');
  const search = $('#lib-search');
  markLibTabs();

  if (!visibleFolders().length) {
    revokeThumbs();
    search.hidden = true;
    count.textContent = '';
    grid.innerHTML = '<div class="lib-empty">PDF が未登録です。<br>管理者メニューからフォルダと PDF を追加してください。</div>';
    return;
  }
  search.hidden = false;

  const searching = !!cleanText(state.lib.query);
  const items = searching
    ? await searchLibrary(state.lib.query)
    : filesIn(state.lib.folderId).map((file) => ({ file }));
  if (token !== gridToken) return;

  revokeThumbs();
  grid.innerHTML = '';
  count.textContent = searching ? `全フォルダの検索結果 ${items.length} 件` : '';
  for (const it of items) grid.appendChild(fileCard(it, searching));
  if (!items.length) {
    grid.innerHTML = `<div class="lib-empty">${searching ? '見つかりませんでした。' : 'このフォルダには PDF がありません。'}</div>`;
  }
}

/* 一覧画面を表示（keepScroll: 閲覧から戻ったときに位置を保つ） */
async function showLibrary(folderId, keepScroll = false) {
  closeToc();
  clearViews(); // 開いていた PDF のメモリを解放
  const valid = visibleFolders().some((f) => f.id === folderId);
  state.lib.folderId = valid ? folderId : firstFolderId();
  state.lib.fileId = null;
  $('#libbar').hidden = true;
  buildLibTabs();
  $('#library').hidden = false;
  showMessage('');
  await renderLibGrid();
  $('#library').scrollTop = keepScroll ? state.lib.gridScroll : 0;
  updatePageInfo();
  savePosition();
}

let openSeq = 0;
async function openLibFile(fileId, page = null) {
  const file = state.lib.files.find((f) => f.id === fileId);
  if (!file) return;
  const seq = ++openSeq;
  let blob = null;
  try { blob = pdfBlob(await idb.get(ST_BLOBS, fileId)); } catch (e) { console.error(e); }
  if (seq !== openSeq) return; // 続けて別のファイルが開かれた
  if (!blob) {
    showMessage(`ファイルが見つかりません\n${file.title}（${file.name}）`);
    setTimeout(() => showMessage(''), 4000);
    return;
  }
  $('#lib-search').blur();
  if (libraryVisible()) state.lib.gridScroll = $('#library').scrollTop; // 一覧から開いたときだけ記録
  if (!state.lib.query) state.lib.folderId = folderKey(file);
  state.lib.fileId = fileId;
  revokeThumbs();
  $('#library').hidden = true;
  $('#libtabs').hidden = true;
  $('#libbar').hidden = false;
  $('#lib-title').textContent = file.title;
  state.active = 0;
  await loadViews([{ name: file.name, title: file.title, blob }]);
  // 検索でヒットしたページから表示
  const d = state.docs[0];
  if (page != null) await d?.loading;
  if (page != null && d === state.docs[0] && d?.pages[page]) d.viewer.scrollTop = Math.max(0, d.pages[page].el.offsetTop - 8);
}

function libraryBack() {
  if (state.lib.fileId) return showLibrary(state.lib.folderId, true);
}

/* ---- 一覧画面の横スワイプでフォルダを巡回（最後の次は最初へ） ---- */
function slideToFolder(dir) {
  const folders = visibleFolders();
  const n = folders.length;
  if (n < 2) return;
  const idx = Math.max(0, folders.findIndex((f) => f.id === state.lib.folderId));
  const next = folders[(idx + dir + n) % n];
  return slideChange($('#lib-grid'), dir, () => showLibrary(next.id));
}

function setupLibrarySwipe() {
  const area = $('#library');
  const grid = $('#lib-grid');
  let suppressClick = false;

  horizontalGesture(area, {
    // 検索中は結果が全フォルダにまたがるのでスワイプ切替しない
    start: (target) => !(navBusy || target.closest('#lib-search') || cleanText(state.lib.query) || visibleFolders().length < 2),
    lock() {
      grid.style.transition = 'none';
    },
    move(dx) {
      grid.style.transform = `translate3d(${dx}px, 0, 0)`;
      grid.style.opacity = String(1 - Math.min(0.6, Math.abs(dx) / area.clientWidth));
    },
    end(dx, v, cancelled) {
      suppressClick = true; // スワイプ後のタップでカードが開かないように
      setTimeout(() => { suppressClick = false; }, 400);
      const dir = cancelled ? 0 : swipeDir(dx, v);
      if (dir) slideToFolder(dir);
      else {
        grid.style.transition = 'transform 0.2s ease-out, opacity 0.2s';
        grid.style.transform = '';
        grid.style.opacity = '';
        setTimeout(() => { if (!navBusy) resetSlideStyle(grid); }, 220);
      }
    },
  });
  area.addEventListener('click', (e) => {
    if (suppressClick) { e.stopPropagation(); e.preventDefault(); }
  }, true);

  // 外付けキーボードの左右キー
  document.addEventListener('keydown', (e) => {
    if (state.adminOpen || state.mode !== 'library' || !libraryVisible() || e.target.closest?.('input')) return;
    if (cleanText(state.lib.query)) return;
    if (e.key === 'ArrowLeft') slideToFolder(-1);
    else if (e.key === 'ArrowRight') slideToFolder(1);
  });
}

function setupLibrarySearch() {
  const input = $('#lib-search');
  let timer = 0;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.lib.query = input.value;
      $('#library').scrollTop = 0;
      renderLibGrid();
    }, 200);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur(); // キーボードを閉じる
  });
}

/* ===================================================================
 * モードの開始
 * =================================================================== */
async function startMode() {
  state.positionReady = false;
  closeToc();
  showMessage('');
  const tabsMode = state.mode === 'tabs';
  closeTabSearch(true);
  $('#search-btn').hidden = !tabsMode || state.config.showSearch === false;
  $('#tabs').hidden = !tabsMode;
  $('#libbar').hidden = true;
  $('#libtabs').hidden = true;
  $('#library').hidden = true;

  if (tabsMode) {
    await restoreSlots();
    state.active = 0;
    await loadViews(state.slots);
    if (!state.slots.some(Boolean)) showMessage('PDF が未設定です。\n管理者メニューから PDF を選択してください。');
    await Promise.all(state.docs.map((d) => d.loading)); // 全ページの寸法がそろってから位置を戻す
    restoreTabsPosition();
  } else {
    clearViews();
    setQuery('');
    await refreshLibrary();
    await restoreLibraryPosition();
  }
  state.positionReady = true;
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
    if (state.mode === 'tabs') {
      closeTabSearch(true);
      for (const d of state.docs) { d.setZoom(1); d.viewer.scrollTo({ top: 0 }); }
      setActive(0);
    } else if (state.lib.fileId || state.lib.query || state.lib.folderId !== firstFolderId()) {
      $('#lib-search').blur();
      setQuery('');
      showLibrary(firstFolderId());
    }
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

const sizeText = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/* 1 ページ目のサムネイル・ページ数・検索用本文 */
/* インターネット上の PDF を取得（取得した PDF は端末に保存するのでオフラインでも表示できる） */
async function fetchPdf(input) {
  let url;
  try { url = new URL(input.trim(), location.href); } catch (_) { throw new Error('URL の形式が正しくありません'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('http:// または https:// の URL を指定してください');
  let res;
  try {
    res = await fetch(url.href, { cache: 'no-store' });
  } catch (_) {
    throw new Error(navigator.onLine === false
      ? 'オフラインのため取得できません'
      : '取得できません（相手のサーバーが他サイトからの読み込みを許可していない可能性があります）');
  }
  if (!res.ok) throw new Error(`取得できません（HTTP ${res.status}）`);
  const buf = await res.arrayBuffer();
  const head = new TextDecoder('latin1').decode(new Uint8Array(buf, 0, Math.min(1024, buf.byteLength)));
  if (!head.includes('%PDF')) throw new Error('PDF ではありません');
  // ファイル名: Content-Disposition（読める場合）→ URL の末尾
  let name = '';
  const cd = res.headers.get('content-disposition') || '';
  const m = cd.match(/filename\*=UTF-8''([^;]+)/i) || cd.match(/filename="?([^";]+)"?/i);
  if (m) { try { name = decodeURIComponent(m[1]); } catch (_) { name = m[1]; } }
  if (!name) {
    const last = url.pathname.split('/').filter(Boolean).pop() || '';
    try { name = decodeURIComponent(last); } catch (_) { name = last; }
  }
  name = name.trim() || url.hostname;
  if (!/\.pdf$/i.test(name)) name += '.pdf';
  return { file: new File([buf], name, { type: 'application/pdf' }), url: url.href };
}

async function analyzePdf(buf, onPage) {
  const pdf = await pdfjsLib.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(buf.slice(0)) }).promise;
  try {
    const page = await pdf.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: THUMB_WIDTH / vp1.width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    await page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport: vp }).promise;
    const thumbBlobData = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.8));
    const thumbData = thumbBlobData ? await thumbBlobData.arrayBuffer() : null;
    canvas.width = 0; canvas.height = 0;

    const texts = [];
    const n = Math.min(pdf.numPages, MAX_INDEX_PAGES);
    for (let i = 1; i <= n; i++) {
      onPage?.(i, n);
      try {
        const pg = i === 1 ? page : await pdf.getPage(i);
        const tc = await pg.getTextContent();
        texts.push(cleanText(tc.items.map((it) => (it.str ?? '') + (it.hasEOL ? ' ' : '')).join('')));
      } catch (_) {
        texts.push('');
      }
    }
    return { thumbData, pages: pdf.numPages, texts };
  } finally {
    pdf.destroy();
  }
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
  const modeRadios = [...panel.querySelectorAll('input[name=mode]')];
  const selectedMode = () => modeRadios.find((r) => r.checked)?.value ?? 'tabs';
  // 画面の明るさはすぐ反映・保存
  const themeRadios = [...panel.querySelectorAll('input[name=theme]')];
  themeRadios.forEach((r) => r.addEventListener('change', async () => {
    state.theme = r.value;
    applyTheme();
    try { await saveMeta(); } catch (e) { console.error(e); }
  }));
  let libChanged = false;

  function showModeSection() {
    const m = selectedMode();
    $('#admin-tabs').hidden = m !== 'tabs';
    $('#admin-library').hidden = m !== 'library';
    $('#mode-note').textContent = m === 'tabs'
      ? '選んだ数個のファイルを上部のタブ／横スワイプで切り替えて閲覧します。'
      : 'フォルダ（例: 年度ごと）に分けた多数の PDF を、上部のフォルダタブと検索から選んで閲覧します。';
  }
  modeRadios.forEach((r) => r.addEventListener('change', () => {
    showModeSection();
    if (selectedMode() === 'library') renderLibAdmin();
  }));

  // ---- タブ表示の設定 ----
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
        <div class="slot-head"><span>タブ ${i + 1}</span></div>
        <div class="slot-file"></div>
        <textarea class="slot-title" rows="2" placeholder="タブに表示する名前（改行可）"></textarea>
        <label class="file-btn">PDF を選択<input type="file" accept="application/pdf,.pdf" hidden></label>
        <div class="url-row"><input class="slot-url" type="url" inputmode="url" placeholder="または PDF の URL"><button class="small-btn slot-url-btn">URL から取得</button></div>`;
      el.querySelector('.slot-file').textContent = s ? `${s.name}（${s.blob ? sizeText(s.blob.size) : 'ファイルが見つかりません'}）` : '未選択';
      // 並べ替え・削除（削除するとタブが 1 つ減り、後ろのタブが詰まる）
      const head = el.querySelector('.slot-head');
      const up = smallBtn('↑', () => moveSlot(i, -1));
      const down = smallBtn('↓', () => moveSlot(i, 1));
      up.disabled = i === 0;
      down.disabled = i === n - 1;
      head.append(up, down, smallBtn('削除', () => deleteSlot(i), 'danger'));
      el.querySelector('.slot-title').value = s ? s.title : '';
      el.querySelector('.slot-url').value = s?.url ?? '';
      el.querySelector('.slot-url-btn').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const input = el.querySelector('.slot-url');
        if (!input.value.trim()) { input.focus(); return; }
        const fileEl = el.querySelector('.slot-file');
        btn.disabled = true;
        fileEl.textContent = '取得中…';
        try {
          const { file: f, url } = await fetchPdf(input.value);
          const title = f.name.replace(/\.pdf$/i, '');
          pending[i] = { name: f.name, title, url, blob: new Blob([f], { type: 'application/pdf' }) };
          fileEl.textContent = `${f.name}（${sizeText(f.size)}）`;
          el.querySelector('.slot-title').value = title;
        } catch (err) {
          const cur = pending[i];
          fileEl.textContent = cur ? `${cur.name}（${cur.blob ? sizeText(cur.blob.size) : 'ファイルが見つかりません'}）` : '未選択';
          alert(err.message);
        } finally {
          btn.disabled = false;
        }
      });
      el.querySelector('input[type=file]').addEventListener('change', (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        const title = f.name.replace(/\.pdf$/i, '');
        // File は一時参照のため Blob にコピーして保持
        pending[i] = { name: f.name, title, blob: new Blob([f], { type: 'application/pdf' }) };
        el.querySelector('.slot-url').value = '';
        el.querySelector('.slot-file').textContent = `${f.name}（${sizeText(f.size)}）`;
        el.querySelector('.slot-title').value = title;
      });
      slotsEl.appendChild(el);
    }
  }

  countSel.addEventListener('change', () => {
    collectTitles();
    renderSlots();
  });

  function moveSlot(i, d) {
    const j = i + d;
    const n = clampCount(countSel.value);
    if (j < 0 || j >= n) return;
    collectTitles();
    [pending[i], pending[j]] = [pending[j] ?? null, pending[i] ?? null];
    renderSlots();
  }

  function deleteSlot(i) {
    collectTitles();
    const n = clampCount(countSel.value);
    const s = pending[i];
    if (s && !confirm(`タブ ${i + 1}「${s.title.replace(/\n/g, ' ') || s.name}」を削除しますか？\n（「保存して表示」を押すまで確定しません）`)) return;
    pending.splice(i, 1);
    if (n > 1) countSel.value = String(n - 1);
    else pending[0] = null; // 最後の 1 つは空にするだけ
    renderSlots();
  }

  async function saveTabs() {
    collectTitles();
    const n = clampCount(countSel.value);
    const next = [];
    for (let i = 0; i < n; i++) {
      const s = pending[i];
      next.push(s ? { ...s, title: s.title.trim() || s.name.replace(/\.pdf$/i, '') } : null);
    }
    for (let i = 0; i < maxFiles(); i++) {
      if (next[i]) {
        await idb.put(ST_SLOTS, i, { name: next[i].name, title: next[i].title, url: next[i].url ?? null, data: next[i].blob ? await next[i].blob.arrayBuffer() : null });
      } else {
        await idb.del(ST_SLOTS, i); // 使わない枠は削除して容量を空ける
      }
    }
    state.count = n;
  }

  // ---- フォルダ表示の設定（変更はすぐ保存） ----
  const libAdmin = $('#lib-admin');
  const selected = new Set(); // 選択中のファイル id
  let adminThumbUrls = [];
  const UNSORTED = ''; // select 上の「未分類」の値（保存時は null）

  // フォルダごとの読み込みに対応したブラウザのみボタンを表示（iPad の Safari は非対応）
  const isIOS = /iP(ad|hone|od)/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
  $('#lib-import-dir-btn').hidden = isIOS || !('webkitdirectory' in document.createElement('input'));

  async function updateUsage() {
    const el = $('#lib-usage');
    const total = state.lib.files.reduce((a, f) => a + (f.size || 0), 0);
    let text = `フォルダ ${state.lib.folders.length} 個 / PDF ${state.lib.files.length} 件（${sizeText(total)}）`;
    try {
      const est = await navigator.storage?.estimate?.();
      if (est?.quota) text += `\n端末の使用量: ${sizeText(est.usage)} / 上限 ${sizeText(est.quota)}`;
    } catch (_) { /* noop */ }
    el.textContent = text;
  }

  function smallBtn(label, onClick, cls = '') {
    const b = document.createElement('button');
    b.className = `small-btn ${cls}`.trim();
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  function folderSelect(value, withPlaceholder = false) {
    const sel = document.createElement('select');
    if (withPlaceholder) sel.add(new Option('移動先…', '__none__'));
    sel.add(new Option('未分類', UNSORTED));
    for (const f of state.lib.folders) sel.add(new Option(f.name, f.id));
    sel.value = value ?? UNSORTED;
    return sel;
  }

  function updateBulk() {
    // 削除済みの id を選択から外す
    for (const id of [...selected]) if (!state.lib.files.some((f) => f.id === id)) selected.delete(id);
    // バーは常に表示し、選択の有無で下の一覧が動かないようにする
    const none = selected.size === 0;
    $('#lib-sel-count').textContent = none ? '選択: なし' : `${selected.size} 件選択中`;
    for (const b of ['#btn-lib-move', '#btn-lib-delete', '#btn-lib-selnone']) $(b).disabled = none;
    const target = $('#lib-move-target');
    const prev = target.value;
    target.replaceWith(Object.assign(folderSelect(null, true), { id: 'lib-move-target' }));
    if (prev) $('#lib-move-target').value = prev;
    if (!$('#lib-move-target').value) $('#lib-move-target').value = '__none__';
    $('#lib-move-target').disabled = none;
    libAdmin.querySelectorAll('.lib-check[data-id]').forEach((c) => { c.checked = selected.has(c.dataset.id); });
    libAdmin.querySelectorAll('.lib-check[data-group]').forEach((c) => {
      const ids = [...libAdmin.querySelectorAll(`.lib-check[data-id][data-folder="${c.dataset.group}"]`)].map((x) => x.dataset.id);
      c.checked = ids.length > 0 && ids.every((id) => selected.has(id));
    });
  }

  // 見つからない PDF（フォルダ表示）に端末の PDF を割り当てる
  async function assignLibFile(file, f) {
    const buf = await f.arrayBuffer();
    let info = { thumbData: null, pages: 0, texts: [] };
    try { info = await analyzePdf(buf); } catch (e) { console.warn('PDF の解析に失敗', f.name, e); }
    await idb.put(ST_BLOBS, file.id, buf);
    await idb.put(ST_TEXT, file.id, { id: file.id, pages: info.texts });
    await idb.put(ST_FILES, file.id, { ...file, name: f.name, size: f.size, pages: info.pages, thumbData: info.thumbData, missing: false });
    libChanged = true;
  }

  function fileRow(file) {
    const row = document.createElement('div');
    row.className = 'lib-file';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'lib-check';
    check.dataset.id = file.id;
    check.dataset.folder = file.folderId ?? UNSORTED;
    check.addEventListener('change', () => {
      if (check.checked) selected.add(file.id); else selected.delete(file.id);
      updateBulk();
    });
    const img = document.createElement('img');
    img.alt = '';
    if (thumbBlob(file)) {
      const u = URL.createObjectURL(thumbBlob(file));
      adminThumbUrls.push(u);
      img.src = u;
    }
    const title = document.createElement('textarea');
    title.className = 'lib-file-title';
    title.rows = 1;
    title.value = file.title;
    title.addEventListener('change', async () => {
      const t = title.value.trim() || file.name.replace(/\.pdf$/i, '');
      await idb.put(ST_FILES, file.id, { ...file, title: t });
      libChanged = true;
      await refreshLibrary();
    });
    // 1 件だけの移動はここから
    const sel = folderSelect(file.folderId);
    sel.addEventListener('change', () => moveFiles([file.id], sel.value));
    row.append(check, img, title, sel);
    if (file.missing) {
      // QR で名前だけ受け取った PDF: ここで端末の PDF を選ぶと差し替わる
      row.classList.add('missing');
      const note = document.createElement('div');
      note.className = 'lib-missing';
      const label = document.createElement('label');
      label.className = 'small-btn';
      label.textContent = 'PDF を選択';
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'application/pdf,.pdf';
      input.hidden = true;
      input.addEventListener('change', async () => {
        const f = input.files?.[0];
        if (!f) return;
        try {
          await assignLibFile(file, f);
          await renderLibAdmin();
          await updateMissingBox();
        } catch (err) {
          console.error(err);
          alert('読み込めませんでした。端末の空き容量を確認してください。');
        }
      });
      label.appendChild(input);
      note.append(`ファイルが見つかりません（${file.name}）`, label);
      row.appendChild(note);
    }
    return row;
  }

  function groupBox(folder, files, idx) {
    const box = document.createElement('div');
    box.className = folder ? 'lib-folder' : 'lib-folder unsorted';
    const key = folder ? folder.id : UNSORTED;

    const head = document.createElement('div');
    head.className = 'lib-folder-head';
    const all = document.createElement('input');
    all.type = 'checkbox';
    all.className = 'lib-check';
    all.dataset.group = key;
    all.title = 'このフォルダのファイルをすべて選択';
    all.addEventListener('change', () => {
      for (const f of files) { if (all.checked) selected.add(f.id); else selected.delete(f.id); }
      updateBulk();
    });
    head.appendChild(all);

    if (folder) {
      const nameInput = document.createElement('input');
      nameInput.className = 'lib-folder-name';
      nameInput.value = folder.name;
      nameInput.addEventListener('change', async () => {
        const name = nameInput.value.trim();
        if (!name) { nameInput.value = folder.name; return; }
        await idb.put(ST_FOLDERS, folder.id, { ...folder, name });
        libChanged = true;
        await renderLibAdmin();
      });
      head.append(
        nameInput,
        smallBtn('↑', () => moveFolder(idx, -1)),
        smallBtn('↓', () => moveFolder(idx, 1)),
        smallBtn('削除', () => deleteFolder(folder), 'danger'),
      );
    } else {
      const label = document.createElement('span');
      label.className = 'lib-folder-label';
      label.textContent = `未分類（${files.length} 件）`;
      head.appendChild(label);
    }
    box.appendChild(head);
    for (const file of files) box.appendChild(fileRow(file));
    if (!files.length) {
      const empty = document.createElement('p');
      empty.className = 'note';
      empty.textContent = 'PDF がありません';
      box.appendChild(empty);
    }
    return box;
  }

  async function renderLibAdmin() {
    await refreshLibrary();
    for (const u of adminThumbUrls) URL.revokeObjectURL(u);
    adminThumbUrls = [];
    libAdmin.innerHTML = '';
    const unsorted = state.lib.files.filter((f) => !state.lib.folders.some((d) => d.id === f.folderId));
    if (unsorted.length) libAdmin.appendChild(groupBox(null, unsorted));
    state.lib.folders.forEach((folder, idx) => libAdmin.appendChild(groupBox(folder, filesIn(folder.id), idx)));
    if (!state.lib.folders.length && !unsorted.length) {
      libAdmin.innerHTML = '<p class="note">まだ PDF もフォルダもありません。</p>';
    }
    updateBulk();
    updateUsage();
  }

  async function moveFiles(ids, target) {
    if (target === '__none__') return;
    const folderId = target === UNSORTED ? null : target;
    for (const id of ids) {
      const f = state.lib.files.find((x) => x.id === id);
      if (f && f.folderId !== folderId) await idb.put(ST_FILES, id, { ...f, folderId });
    }
    libChanged = true;
    await renderLibAdmin();
  }

  async function deleteFiles(ids) {
    for (const id of ids) {
      await idb.del(ST_BLOBS, id);
      await idb.del(ST_TEXT, id);
      await idb.del(ST_FILES, id);
      selected.delete(id);
    }
    libChanged = true;
    await renderLibAdmin();
  }

  async function moveFolder(idx, dir) {
    const folders = state.lib.folders;
    const j = idx + dir;
    if (j < 0 || j >= folders.length) return;
    [folders[idx], folders[j]] = [folders[j], folders[idx]];
    for (let k = 0; k < folders.length; k++) await idb.put(ST_FOLDERS, folders[k].id, { ...folders[k], order: k });
    libChanged = true;
    await renderLibAdmin();
  }

  // フォルダを削除しても中の PDF は消さずに未分類へ戻す
  async function deleteFolder(folder) {
    const files = filesIn(folder.id);
    const msg = files.length
      ? `フォルダ「${folder.name}」を削除しますか？\n中の PDF ${files.length} 件は「未分類」に移動します。`
      : `フォルダ「${folder.name}」を削除しますか？`;
    if (!confirm(msg)) return;
    for (const f of files) await idb.put(ST_FILES, f.id, { ...f, folderId: null });
    await idb.del(ST_FOLDERS, folder.id);
    libChanged = true;
    await renderLibAdmin();
  }

  async function addFolder(name) {
    const order = state.lib.folders.reduce((m, f) => Math.max(m, f.order), -1) + 1;
    const id = newId();
    const folder = { id, name, order };
    await idb.put(ST_FOLDERS, id, folder);
    state.lib.folders.push(folder);
    libChanged = true;
    return folder;
  }

  /* files: [{ file, folderId }] */
  async function importFiles(items) {
    const prog = $('#lib-import-prog');
    const pdfs = items.filter(({ file }) => /\.pdf$/i.test(file.name) || file.type === 'application/pdf');
    if (!pdfs.length) { alert('PDF が選択されていません。'); return; }
    const failed = [];
    for (let i = 0; i < pdfs.length; i++) {
      const { file: f, folderId, url, title } = pdfs[i];
      prog.textContent = `読み込み中… ${i + 1} / ${pdfs.length}`;
      try {
        const buf = await f.arrayBuffer();
        let info = { thumbData: null, pages: 0, texts: [] };
        try {
          info = await analyzePdf(buf, (pg, total) => {
            if (total >= 20) prog.textContent = `読み込み中… ${i + 1} / ${pdfs.length}（本文読み取り ${pg} / ${total} ページ）`;
          });
        } catch (e) { console.warn('PDF の解析に失敗', f.name, e); }
        const id = newId();
        await idb.put(ST_BLOBS, id, buf);
        await idb.put(ST_TEXT, id, { id, pages: info.texts });
        await idb.put(ST_FILES, id, {
          id,
          folderId: folderId ?? null,
          name: f.name,
          title: title || f.name.replace(/\.pdf$/i, ''),
          size: f.size,
          url: url ?? null, // URL から取得した場合の取得元
          pages: info.pages,
          thumbData: info.thumbData,
          added: Date.now(),
        });
        libChanged = true;
      } catch (e) {
        console.error(e);
        failed.push(f.name);
      }
    }
    prog.textContent = `${pdfs.length - failed.length} 件を読み込みました`;
    setTimeout(() => { prog.textContent = ''; }, 4000);
    if (failed.length) alert(`読み込めなかったファイル:\n${failed.join('\n')}\n端末の空き容量を確認してください。`);
    await renderLibAdmin();
  }

  // 個別・一括選択 → 未分類へ
  $('#lib-import-files').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    await importFiles(files.map((file) => ({ file, folderId: null })));
  });

  // URL から読み込み（1 行に 1 つ）→ 未分類へ
  $('#btn-lib-url').addEventListener('click', async (e) => {
    const box = $('#lib-url');
    const urls = box.value.split(/\n+/).map((u) => u.trim()).filter(Boolean);
    if (!urls.length) { box.focus(); return; }
    const btn = e.currentTarget;
    const prog = $('#lib-import-prog');
    btn.disabled = true;
    const items = [];
    const failed = [];
    for (let i = 0; i < urls.length; i++) {
      prog.textContent = `取得中… ${i + 1} / ${urls.length}`;
      try {
        const { file, url } = await fetchPdf(urls[i]);
        items.push({ file, url, folderId: null });
      } catch (err) {
        failed.push(`${urls[i]}\n  → ${err.message}`);
      }
    }
    btn.disabled = false;
    prog.textContent = '';
    box.value = failed.length ? urls.filter((u) => failed.some((f) => f.startsWith(u))).join('\n') : '';
    if (failed.length) alert(`取得できなかった URL:\n${failed.join('\n')}`);
    if (items.length) await importFiles(items);
  });

  // フォルダごと読み込み → PDF が入っていたフォルダ名で分類（同名フォルダがあればそこへ）
  $('#lib-import-dir').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    await refreshLibrary();
    const byName = new Map(state.lib.folders.map((f) => [f.name, f.id]));
    const items = [];
    for (const file of files) {
      const parts = (file.webkitRelativePath || '').split('/');
      const dirName = parts.length >= 2 ? parts[parts.length - 2] : '';
      let folderId = null;
      if (dirName && /\.pdf$/i.test(file.name)) {
        if (!byName.has(dirName)) byName.set(dirName, (await addFolder(dirName)).id);
        folderId = byName.get(dirName);
      }
      items.push({ file, folderId });
    }
    await importFiles(items);
  });

  $('#btn-add-folder').addEventListener('click', async () => {
    const input = $('#new-folder');
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    await addFolder(name);
    input.value = '';
    await renderLibAdmin();
  });

  $('#btn-lib-move').addEventListener('click', () => {
    const target = $('#lib-move-target').value;
    if (target === '__none__') { alert('移動先を選んでください。'); return; }
    const ids = [...selected];
    selected.clear();
    moveFiles(ids, target);
  });
  $('#btn-lib-delete').addEventListener('click', () => {
    if (!confirm(`選択した PDF ${selected.size} 件を削除しますか？`)) return;
    deleteFiles([...selected]);
  });
  $('#btn-lib-selnone').addEventListener('click', () => {
    selected.clear();
    updateBulk();
  });

  // ---- 共通 ----
  function updateStatus() {
    const lines = [
      `表示モード: ${isStandalone() ? 'ホーム画面アプリ' : 'ブラウザ'}${fsElement() ? '（全画面）' : ''}`,
      state.mode === 'tabs'
        ? `タブ表示: 保存済み PDF ${state.slots.filter(Boolean).length} / ${state.count}`
        : `フォルダ表示: フォルダ ${state.lib.folders.length} 個 / PDF ${state.lib.files.length} 件`,
      `自動リセット: ${Number(state.config.idleResetSeconds) > 0 ? `${state.config.idleResetSeconds} 秒` : '無効'}`,
      `オフラインキャッシュ: ${'serviceWorker' in navigator && navigator.serviceWorker.controller ? '有効' : '未有効'}`,
    ];
    $('#status').textContent = lines.join('\n');
  }

  async function openPanel() {
    state.adminOpen = true;
    libChanged = false;
    modeRadios.forEach((r) => { r.checked = r.value === state.mode; });
    themeRadios.forEach((r) => { r.checked = r.value === (state.theme ?? 'system'); });
    if (state.mode !== 'tabs') await restoreSlots(); // タブ設定欄用に読み込み
    pending = state.slots.map((s) => (s ? { ...s } : null));
    countSel.value = String(state.count);
    renderSlots();
    showModeSection();
    if (state.mode === 'library') await renderLibAdmin();
    updateStatus();
    await updateMissingBox();
    panel.hidden = false;
    // QR のリンク（#cfg=）から開かれていたら取り込みを確認
    if (pendingConfig) {
      const payload = pendingConfig;
      pendingConfig = null;
      await applyConfigPayload(payload);
    }
  }
  async function closePanel() {
    panel.hidden = true;
    state.adminOpen = false;
    state.refreshFullscreenOverlay();
    // フォルダ表示の内容（や見つからない PDF の割り当て）を変えていたら表示を更新
    if (libChanged) {
      libChanged = false;
      await startMode();
    }
  }

  $('#btn-apply').addEventListener('click', async () => {
    const mode = selectedMode();
    try {
      if (mode === 'tabs') await saveTabs();
      state.mode = mode;
      await saveMeta();
    } catch (err) {
      console.error(err);
      alert('保存に失敗しました。端末の空き容量を確認してください。');
      return;
    }
    libChanged = false;
    panel.hidden = true;
    state.adminOpen = false;
    state.refreshFullscreenOverlay();
    // 設定を変えたので前回位置は使わず最初から表示
    try {
      localStorage.removeItem(mode === 'tabs' ? POS_KEY : LIB_POS_KEY);
    } catch (_) { /* noop */ }
    await startMode();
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
  // 画面下部のボタンは上部のアイコンと同じ動作
  $('#btn-apply-bottom').addEventListener('click', () => $('#btn-apply').click());
  $('#btn-reload-bottom').addEventListener('click', () => $('#btn-reload').click());

  /* ---------------- 他の端末へコピー ---------------- */
  const xferProg = $('#xfer-prog');
  const dialog = $('#xfer-dialog');
  let stopScan = null;
  let shareAction = null;

  function openDialog(title, { body = '', note = '', share = '' } = {}) {
    $('#xfer-title').textContent = title;
    $('#xfer-body').innerHTML = body;
    $('#xfer-note').textContent = note;
    $('#xfer-share').textContent = share;
    $('#xfer-share').hidden = !share;
    $('#xfer-video').hidden = true;
    dialog.hidden = false;
  }
  function closeDialog() {
    if (stopScan) { stopScan(); stopScan = null; }
    dialog.hidden = true;
    $('#xfer-body').innerHTML = '';
    shareAction = null;
  }
  $('#xfer-close').addEventListener('click', closeDialog);
  // 共有はボタンを押した直後に呼ぶ必要がある（Safari の制限）ため、ファイルは先に作っておく
  $('#xfer-share').addEventListener('click', () => shareAction?.());

  const timestamp = () => {
    const d = new Date();
    const z = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}`;
  };

  // 端末に保存されている内容（保存済みのもの）を読み出す
  async function savedSlots() {
    const list = [];
    for (let i = 0; i < maxFiles(); i++) {
      const s = await idb.get(ST_SLOTS, i);
      if (s) list.push({ key: i, ...s });
    }
    return list;
  }

  /* ---- A. 書き出し → 共有シート ---- */
  $('#btn-export').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      xferProg.textContent = '書き出し中…';
      const meta = (await idb.get(ST_SLOTS, META_KEY)) ?? { count: state.count, mode: state.mode };
      const slots = (await savedSlots()).map((s) => ({ ...s, data: s.data ?? s.blob }));
      const folders = await idb.all(ST_FOLDERS);
      const recs = await idb.all(ST_FILES);
      const files = [];
      for (let i = 0; i < recs.length; i++) {
        xferProg.textContent = `書き出し中… ${i + 1} / ${recs.length}`;
        const blob = (await idb.get(ST_BLOBS, recs[i].id)) ?? null; // 見つからない PDF は名前だけ
        const text = (await idb.get(ST_TEXT, recs[i].id))?.pages ?? null;
        files.push({ ...recs[i], blob, text });
      }
      if (!slots.length && !recs.length) { alert('書き出す PDF がありません。'); return; }
      const backup = xfer.buildBackup({ meta, slots, folders, files });
      const file = new File([backup], `pdfviewer-${timestamp()}${xfer.BACKUP_EXT}`, { type: 'application/octet-stream' });
      const canShare = !!navigator.canShare?.({ files: [file] });
      openDialog('書き出しました', {
        note: `タブ表示の PDF ${slots.length} 件・フォルダ ${folders.length} 個・フォルダ表示の PDF ${files.length} 件（${sizeText(file.size)}）\n\n`
          + (canShare
            ? '「共有」から AirDrop で相手の iPad を選んでください（ファイル App への保存も可）。\n受け取った iPad の管理者メニュー →「共有されたファイルを読み込む」で選ぶと同じ内容になります。'
            : 'ファイルとして保存します。AirDrop やファイル App で相手の iPad に渡し、管理者メニュー →「共有されたファイルを読み込む」で選んでください。'),
        share: canShare ? '共有（AirDrop など）' : 'ファイルに保存',
      });
      shareAction = async () => {
        const r = await xfer.shareFile(file);
        if (r === 'downloaded') $('#xfer-note').textContent += '\n\n保存しました（ダウンロード／ファイル App を確認してください）。';
      };
    } catch (err) {
      console.error(err);
      alert(`書き出しに失敗しました。\n${err.message || err}`);
    } finally {
      xferProg.textContent = '';
      btn.disabled = false;
    }
  });

  // この端末の PDF と設定をすべて消す（取り込み前）
  async function clearAll() {
    for (const st of [ST_SLOTS, ST_FOLDERS, ST_FILES, ST_BLOBS, ST_TEXT]) await idb.clear(st);
    try { localStorage.removeItem(POS_KEY); localStorage.removeItem(LIB_POS_KEY); } catch (_) { /* noop */ }
  }

  async function enoughSpace(bytes) {
    try {
      const est = await navigator.storage?.estimate?.();
      if (est?.quota && est.quota - (est.usage ?? 0) < bytes * 1.2) {
        return confirm(`端末の空き容量が足りない可能性があります（必要: 約 ${sizeText(bytes)}）。続けますか？`);
      }
    } catch (_) { /* noop */ }
    return true;
  }

  const finishImport = (msg) => {
    alert(`${msg}\n画面を読み込み直します。`);
    location.reload();
  };

  /* ---- A. 共有されたファイルを読み込む ---- */
  $('#import-backup').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    let bk;
    try {
      bk = await xfer.readBackup(file);
    } catch (err) {
      alert(err.message || '読み込めないファイルです。');
      return;
    }
    const { header, part, text } = bk;
    const nSlots = header.slots.length;
    const nFiles = header.files.length;
    if (!confirm(`この端末の内容をすべて置き換えます。\n\n読み込む内容: タブ表示の PDF ${nSlots} 件・フォルダ ${header.folders.length} 個・フォルダ表示の PDF ${nFiles} 件（${sizeText(file.size)}）\n書き出し日時: ${new Date(header.created).toLocaleString()}\n\nよろしいですか？`)) return;
    if (!(await enoughSpace(file.size))) return;
    try {
      xferProg.textContent = '読み込み中…';
      await clearAll();
      for (const s of header.slots) {
        await idb.put(ST_SLOTS, s.key, { name: s.name, title: s.title, url: s.url ?? null, data: await part(s.data) });
      }
      for (const f of header.folders) await idb.put(ST_FOLDERS, f.id, f);
      for (let i = 0; i < nFiles; i++) {
        const { blob, text: t, thumbData, ...rec } = header.files[i];
        xferProg.textContent = `読み込み中… ${i + 1} / ${nFiles}`;
        if (blob) await idb.put(ST_BLOBS, rec.id, await part(blob));
        await idb.put(ST_TEXT, rec.id, { id: rec.id, pages: await text(t) });
        await idb.put(ST_FILES, rec.id, { ...rec, thumbData: await part(thumbData) });
      }
      await idb.put(ST_SLOTS, META_KEY, header.meta ?? { count: state.count, mode: state.mode });
      finishImport('読み込みました。');
    } catch (err) {
      console.error(err);
      xferProg.textContent = '';
      alert(`読み込みに失敗しました。端末の空き容量を確認し、もう一度お試しください。\n${err.message || err}`);
    }
  });

  /* ---- 見つからない PDF をまとめて割り当て（ファイル名が一致するものを自動で） ---- */
  const normName = (n) => String(n || '').normalize('NFC').trim().toLowerCase();

  async function missingLib() {
    return (await idb.all(ST_FILES)).filter((f) => f.missing);
  }
  function missingTabs() {
    const n = clampCount(countSel.value);
    const list = [];
    for (let i = 0; i < n; i++) if (pending[i] && !pending[i].blob) list.push(i);
    return list;
  }

  async function updateMissingBox() {
    const n = missingTabs().length + (await missingLib()).length;
    $('#missing-box').hidden = n === 0;
    $('#missing-text').textContent = `ファイルが見つからない PDF が ${n} 件あります。同じファイル名の PDF をまとめて選ぶと自動で割り当てます。`;
  }

  $('#missing-files').addEventListener('change', async (e) => {
    const picked = [...e.target.files];
    e.target.value = '';
    if (!picked.length) return;
    const byName = new Map(picked.map((f) => [normName(f.name), f]));
    const used = new Set();
    const prog = $('#missing-prog');
    let assigned = 0;
    try {
      // タブ表示（編集中の内容と、保存済みの内容の両方に反映）
      for (const i of missingTabs()) {
        const s = pending[i];
        const f = byName.get(normName(s.name));
        if (!f) continue;
        const buf = await f.arrayBuffer();
        pending[i] = { ...s, name: f.name, blob: new Blob([buf], { type: 'application/pdf' }) };
        const saved = await idb.get(ST_SLOTS, i);
        if (saved && !(saved.data ?? saved.blob) && normName(saved.name) === normName(s.name)) {
          await idb.put(ST_SLOTS, i, { ...saved, name: f.name, data: buf });
        }
        used.add(f);
        assigned++;
        libChanged = true;
      }
      // フォルダ表示
      const recs = await missingLib();
      for (let k = 0; k < recs.length; k++) {
        const f = byName.get(normName(recs[k].name));
        if (!f) continue;
        prog.textContent = `割り当て中… ${k + 1} / ${recs.length}`;
        await assignLibFile(recs[k], f);
        used.add(f);
        assigned++;
      }
    } catch (err) {
      console.error(err);
      alert(`割り当て中にエラーが発生しました。端末の空き容量を確認してください。\n${err.message || err}`);
    }
    prog.textContent = '';
    renderSlots();
    await renderLibAdmin();
    await updateMissingBox();
    const rest = [...missingTabs().map((i) => pending[i].name), ...(await missingLib()).map((f) => f.name)];
    const unused = picked.filter((f) => !used.has(f)).map((f) => f.name);
    const list = (a) => a.slice(0, 8).join('\n') + (a.length > 8 ? `\n…ほか ${a.length - 8} 件` : '');
    alert(`${assigned} 件を割り当てました。`
      + (rest.length ? `\n\nまだ見つからない PDF（${rest.length} 件）:\n${list(rest)}` : '\n\n見つからない PDF はありません。')
      + (unused.length ? `\n\n名前が一致しなかったファイル（${unused.length} 件）:\n${list(unused)}` : ''));
  });

  /* ---- C. QR コードを表示（構成。URL の PDF は URL、端末の PDF は名前だけ） ---- */
  $('#btn-qr-show').addEventListener('click', async () => {
    try {
      const meta = (await idb.get(ST_SLOTS, META_KEY)) ?? { count: state.count, mode: state.mode };
      const slots = await savedSlots();
      const folders = (await idb.all(ST_FOLDERS)).sort((a, b) => a.order - b.order);
      const recs = (await idb.all(ST_FILES)).sort((a, b) => (a.added ?? 0) - (b.added ?? 0));
      const folderIdx = new Map(folders.map((f, i) => [f.id, i]));
      const tabs = [];
      for (let i = 0; i < (meta.count ?? 0); i++) {
        const s = slots.find((x) => x.key === i);
        // URL の PDF は URL、端末から選んだ PDF は名前だけ（0 = URL なし）
        tabs.push(s ? (s.url ? [s.url, s.title] : [0, s.title, s.name]) : null);
      }
      const files = recs.map((r) => {
        const fi = folderIdx.get(r.folderId) ?? -1;
        return r.url ? [r.url, r.title, fi] : [0, r.title, fi, r.name];
      });
      const local = tabs.filter((t) => t && !t[0]).length + files.filter((f) => !f[0]).length;
      const remote = tabs.filter((t) => t && t[0]).length + files.filter((f) => f[0]).length;
      if (!files.length && !tabs.some(Boolean)) {
        alert('送る PDF がありません。');
        return;
      }
      const cfg = { v: 1, m: meta.mode, c: meta.count, th: meta.theme ?? 'system', t: tabs, d: folders.map((f) => f.name), f: files };
      const link = xfer.configUrl(await xfer.encodeConfig(cfg));
      const svg = await xfer.qrSvg(link);
      if (!svg) {
        alert('PDF の数が多く QR コードに収まりません。\n「書き出して共有（AirDrop など）」を使ってください。');
        return;
      }
      openDialog('QR コード', {
        body: svg,
        note: `受け取る iPad の管理者メニュー →「QR コードを読み取る」でこのコードを読み取ってください${remote ? '（URL の PDF を取得するためインターネット接続が必要です）' : ''}。`
          + (local ? `\n\n端末から選んだ PDF ${local} 件は、名前と分類だけが送られます。受け取った iPad では「ファイルが見つかりません」と表示されるので、その管理者メニューで PDF を選び直してください（PDF ごと送るには「書き出して共有」を使ってください）。` : ''),
        share: navigator.share ? 'リンクを共有（AirDrop など）' : '',
      });
      shareAction = () => navigator.share({ url: link, title: 'PDF Viewer の構成' }).catch(() => {});
    } catch (err) {
      console.error(err);
      alert(`QR コードを作れませんでした。\n${err.message || err}`);
    }
  });

  /* ---- C. QR コードを読み取る ---- */
  $('#btn-qr-scan').addEventListener('click', async () => {
    openDialog('QR コードを読み取る', { note: 'もう一方の iPad に表示した QR コードをカメラに映してください。' });
    const video = $('#xfer-video');
    video.hidden = false;
    try {
      stopScan = await xfer.startScan(video, async (text) => {
        stopScan = null;
        closeDialog();
        const payload = xfer.configPayload(text);
        if (!payload) { alert('このアプリの QR コードではありません。'); return; }
        await applyConfigPayload(payload);
      });
    } catch (err) {
      console.error(err);
      closeDialog();
      alert('カメラを使えません。設定でこのアプリ（Safari）のカメラを許可してください。');
    }
  });

  /* 構成を取り込む: PDF をすべて取得できてから、この端末の内容を置き換える */
  async function applyConfigPayload(payload) {
    let cfg;
    try { cfg = await xfer.decodeConfig(payload); } catch (err) { alert(err.message); return; }
    const tabs = (cfg.t ?? []).filter(Boolean);
    const files = cfg.f ?? [];
    const remote = tabs.filter((t) => t[0]).length + files.filter((f) => f[0]).length;
    if (!confirm(`QR コードの構成で、この端末の内容をすべて置き換えます。\n\nタブ表示の PDF ${tabs.length} 件・フォルダ ${(cfg.d ?? []).length} 個・フォルダ表示の PDF ${files.length} 件${remote ? `（うち ${remote} 件をインターネットから取得）` : ''}\n\nよろしいですか？`)) return;
    let n = 0;
    let failed = 0;
    // URL の PDF を取得（取得できなければ「ファイルが見つかりません」として名前だけ登録）
    const get = async (url) => {
      if (!url) return null;
      xferProg.textContent = `取得中… ${++n} / ${remote}`;
      try { return (await fetchPdf(url)).file; } catch (err) { console.warn(url, err); failed++; return null; }
    };
    const nameOf = (url, name, title) => {
      if (name) return name;
      try { const last = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || ''); if (last) return last; } catch (_) { /* noop */ }
      return `${title || 'PDF'}.pdf`;
    };
    const tabFiles = [];
    for (const t of cfg.t ?? []) tabFiles.push(t ? { url: t[0] || null, title: t[1], name: nameOf(t[0], t[2], t[1]), file: await get(t[0]) } : null);
    const libFiles = [];
    for (const [url, title, fi, name] of files) libFiles.push({ url: url || null, title, fi, name: nameOf(url, name, title), file: await get(url) });
    xferProg.textContent = '';
    let missing = 0;
    try {
      await clearAll();
      for (let i = 0; i < tabFiles.length; i++) {
        const t = tabFiles[i];
        if (!t) continue;
        if (t.file) {
          await idb.put(ST_SLOTS, i, { name: t.file.name, title: t.title, url: t.url, data: await t.file.arrayBuffer() });
        } else {
          missing++;
          await idb.put(ST_SLOTS, i, { name: t.name, title: t.title, url: t.url, data: null });
        }
      }
      await refreshLibrary();
      const ids = [];
      for (const name of cfg.d ?? []) ids.push((await addFolder(name)).id);
      const added = Date.now();
      for (let i = 0; i < libFiles.length; i++) {
        const x = libFiles[i];
        if (x.file) continue;
        missing++;
        const id = newId();
        await idb.put(ST_FILES, id, {
          id, folderId: ids[x.fi] ?? null, name: x.name, title: x.title, size: 0, url: x.url,
          pages: 0, thumbData: null, added: added + i, missing: true,
        });
      }
      const items = libFiles.filter((x) => x.file).map((x) => ({ file: x.file, url: x.url, title: x.title, folderId: ids[x.fi] ?? null }));
      if (items.length) await importFiles(items);
      await idb.put(ST_SLOTS, META_KEY, {
        count: clampCount(cfg.c ?? tabFiles.length),
        mode: cfg.m === 'library' ? 'library' : 'tabs',
        theme: THEMES.includes(cfg.th) ? cfg.th : (state.theme ?? 'system'),
      });
      finishImport('QR コードの構成を取り込みました。'
        + (missing ? `\n\nPDF ${missing} 件は「ファイルが見つかりません」と表示されます${failed ? `（うち ${failed} 件は URL から取得できませんでした）` : ''}。管理者メニューでその PDF を選び直してください。` : ''));
    } catch (err) {
      console.error(err);
      alert(`取り込みに失敗しました。\n${err.message || err}`);
    }
  }
}

/* QR コードのリンク（…#cfg=…）で開かれた場合は、管理者メニューを開いたときに取り込みを確認する */
let pendingConfig = null;
function takeConfigFromUrl() {
  const payload = xfer.configPayload(location.hash);
  if (!payload) return;
  pendingConfig = payload;
  history.replaceState(history.state, '', location.pathname + location.search);
}
function notifyConfig() {
  if (!pendingConfig) return;
  showMessage('PDF の構成を受け取りました。\n管理者メニューを開くと取り込めます。');
  setTimeout(() => showMessage(''), 6000);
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
    defaultMode: 'tabs',
    defaultTheme: 'system',
    defaultFileCount: 2,
    maxFiles: 9,
    ...state.config,
  };
  if (state.config.title) document.title = state.config.title;

  $('#toc-btn').addEventListener('click', openToc);
  $('#toc-backdrop').addEventListener('click', closeToc);
  $('#lib-back').addEventListener('click', libraryBack);
  setupLibrarySearch();
  setupLibrarySwipe();
  setupTabSearch();
  setupSwipe();
  setupPinch();

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      state.docs.forEach((d) => d.layout());
      updatePageInfo();
    }, 200);
  });

  takeConfigFromUrl();
  setupFullscreen();
  setupAdmin();
  setupIdleReset();

  // ブラウザによる保存データの自動削除を避ける
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  await loadMeta();
  await startMode();
  notifyConfig();
  // 開いたままのアプリで QR のリンクを開いた場合
  window.addEventListener('hashchange', () => { takeConfigFromUrl(); notifyConfig(); });
}

main();
