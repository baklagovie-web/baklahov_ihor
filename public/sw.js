// Минимальный service worker — нужен, чтобы приложение можно было установить на телефон.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
