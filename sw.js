// オフライン用キャッシュ（アプリ本体のみ。PDF は IndexedDB に保存）
importScripts('./vendor/pdfjs/asset-list.js');

const CACHE = 'webpdfviewer-v18';
const ASSETS = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/transfer.js',
  './vendor/qr/qrcode.js',
  './vendor/qr/jsQR.js',
  './config.json',
  './manifest.webmanifest',
  './vendor/pdfjs/pdf.min.mjs',
  './vendor/pdfjs/pdf.worker.min.mjs',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './vendor/pdfjs/asset-list.js',
  ...self.PDFJS_ASSETS,
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// ネットワーク優先、失敗時（オフライン）はキャッシュを使用
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./index.html')))
  );
});
