/* 照片隐私清理 — 离线缓存（只缓存工具自身的静态文件，绝不缓存用户照片） */
var CACHE_NAME = 'photo-privacy-v6';
var ASSETS = [
  './',
  'index.html',
  'clean.js',
  'manifest.webmanifest',
  'icon.svg',
  'maskable.svg'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(function (cache) { return cache.addAll(ASSETS); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        // 只清理本工具自己的旧缓存，不动同域名下其它工具的缓存
        return (key.indexOf('photo-privacy-') === 0 && key !== CACHE_NAME)
          ? caches.delete(key) : null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // 页面与代码：优先网络拿最新版，断网时用缓存（工具本身完全离线可用）
  if (request.mode === 'navigate' || /\.(?:html|js)$/.test(url.pathname)) {
    event.respondWith(
      fetch(request).then(function (response) {
        if (response && response.ok) {
          var copy = response.clone();
          caches.open(CACHE_NAME).then(function (cache) { cache.put(request, copy); });
        }
        return response;
      }).catch(function () {
        return caches.match(request, { ignoreSearch: true })
          .then(function (cached) {
            return cached || caches.match('index.html', { ignoreSearch: true });
          });
      })
    );
    return;
  }

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then(function (cached) {
      var network = fetch(request).then(function (response) {
        if (response && response.ok) {
          var copy = response.clone();
          caches.open(CACHE_NAME).then(function (cache) { cache.put(request, copy); });
        }
        return response;
      }).catch(function () { return cached; });
      return cached || network;
    })
  );
});
