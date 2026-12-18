/* ===================================================================
 * 他の端末へのコピー
 *  A. 書き出しファイル: PDF 本体・フォルダ構成・設定をまるごと 1 ファイルに（AirDrop などで渡す）
 *  C. QR コード: URL から読み込んだ PDF の構成だけを QR に（受け取り側がインターネットから取り直す）
 * =================================================================== */

/* ---------- A. 書き出しファイル ----------
   形式: MAGIC | ヘッダー長 (uint32 LE) | ヘッダー JSON | データ部（PDF・サムネイル・本文を連結） */
const MAGIC = 'WPVBACKUP1\n';
export const BACKUP_EXT = '.wpvbackup';
const enc = new TextEncoder();
const dec = new TextDecoder();

const byteLength = (v) => (v instanceof Blob ? v.size : v.byteLength);

/* data: { meta, slots: [{ key, name, title, url, data }], folders, files: [{ ...record, blob, text }] } */
export function buildBackup(data) {
  const parts = [];
  let offset = 0;
  const add = (v) => {
    if (v == null) return null;
    const at = offset;
    const len = byteLength(v);
    parts.push(v);
    offset += len;
    return [at, len];
  };
  const header = {
    v: 1,
    app: 'WebPDFViewer',
    created: new Date().toISOString(),
    meta: data.meta,
    slots: data.slots.map((s) => ({ key: s.key, name: s.name, title: s.title, url: s.url ?? null, data: add(s.data) })),
    folders: data.folders,
    files: data.files.map(({ blob, text, thumbData, thumb, ...rec }) => ({
      ...rec,
      thumbData: add(thumbData ?? thumb ?? null),
      blob: add(blob),
      text: text ? add(enc.encode(JSON.stringify(text))) : null,
    })),
  };
  const head = enc.encode(JSON.stringify(header));
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, head.byteLength, true);
  return new Blob([enc.encode(MAGIC), len, head, ...parts], { type: 'application/octet-stream' });
}

/* 書き出しファイルを開く: { header, part([at, len]) → ArrayBuffer, text([at, len]) → 本文 } */
export async function readBackup(file) {
  const top = new Uint8Array(await file.slice(0, MAGIC.length + 4).arrayBuffer());
  if (dec.decode(top.slice(0, MAGIC.length)) !== MAGIC) throw new Error('このアプリで書き出したファイルではありません');
  const len = new DataView(top.buffer).getUint32(MAGIC.length, true);
  const base = MAGIC.length + 4;
  const header = JSON.parse(dec.decode(await file.slice(base, base + len).arrayBuffer()));
  const start = base + len;
  const part = async (p) => (p ? file.slice(start + p[0], start + p[0] + p[1]).arrayBuffer() : null);
  const text = async (p) => (p ? JSON.parse(dec.decode(await part(p))) : []);
  return { header, part, text };
}

/* iPad の共有シート（AirDrop など）で渡す。使えない環境ではファイルとして保存 */
export async function shareFile(file) {
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: file.name });
      return 'shared';
    } catch (err) {
      if (err?.name === 'AbortError') return 'cancelled';
      console.warn('共有に失敗したため保存に切り替え', err);
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return 'downloaded';
}

/* ---------- C. QR コード（構成と URL） ----------
   QR の中身はこのアプリの URL + #cfg=<圧縮した構成>。
   iPad のカメラで読んでも開ける（その場合は Safari 側に取り込まれる） */
const toB64url = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64url = (str) => {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};
async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

export async function encodeConfig(cfg) {
  const raw = enc.encode(JSON.stringify(cfg));
  if (typeof CompressionStream === 'function') {
    try { return `z${toB64url(await pipe(raw, new CompressionStream('deflate-raw')))}`; } catch (_) { /* 非対応 */ }
  }
  return `j${toB64url(raw)}`;
}

export async function decodeConfig(payload) {
  const kind = payload[0];
  let bytes = fromB64url(payload.slice(1));
  if (kind === 'z') {
    if (typeof DecompressionStream !== 'function') throw new Error('この端末のブラウザでは読み取れません（iOS を更新してください）');
    bytes = await pipe(bytes, new DecompressionStream('deflate-raw'));
  } else if (kind !== 'j') {
    throw new Error('読み取れない形式です');
  }
  const cfg = JSON.parse(dec.decode(bytes));
  if (cfg?.v !== 1) throw new Error('読み取れない形式です');
  return cfg;
}

export const configUrl = (payload) => `${location.origin}${location.pathname}#cfg=${payload}`;

/* URL（または #cfg= 部分）から構成の文字列を取り出す */
export function configPayload(text) {
  const m = String(text || '').match(/#cfg=([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

/* ---------- QR の作成・読み取り（ライブラリは使うときだけ読み込む） ---------- */
const loaded = new Map();
function loadScript(src) {
  if (!loaded.has(src)) {
    loaded.set(src, new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => { loaded.delete(src); reject(new Error(`${src} を読み込めません`)); };
      document.head.appendChild(s);
    }));
  }
  return loaded.get(src);
}

/* QR の SVG を作る。収まらない場合は null */
export async function qrSvg(text) {
  await loadScript('vendor/qr/qrcode.js');
  try {
    const qr = window.qrcode(0, 'L');
    qr.addData(text, 'Byte');
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
  } catch (_) {
    return null; // 容量オーバー
  }
}

/* カメラで QR を読み取る。stop() で中断 */
export async function startScan(video, onResult) {
  await loadScript('vendor/qr/jsQR.js');
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
  video.srcObject = stream;
  video.setAttribute('playsinline', '');
  video.muted = true;
  await video.play();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let running = true;
  let raf = 0;
  const stop = () => {
    running = false;
    cancelAnimationFrame(raf);
    for (const t of stream.getTracks()) t.stop();
    video.srcObject = null;
  };
  const tick = () => {
    if (!running) return;
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (w && h) {
      const scale = Math.min(1, 800 / Math.max(w, h));
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
      if (code?.data) {
        stop();
        onResult(code.data);
        return;
      }
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  return stop;
}
