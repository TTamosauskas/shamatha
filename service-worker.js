const CACHE = 'shamatha-shell-v31';
const SHELL = [
  './',
  './index.html?v=20260825-1135',
  './app.html?v=20261111-cleanup1',
  './assets/app-loading.css?v=20260916-1',
  './assets/app-loading.js?v=20260916-1',
  './assets/app.css?v=20261008-1',
  './assets/app-cleanup.css?v=20260827-1450',
  './assets/practice-flow.css?v=20260827-1450',
  './assets/previous-lucidity.css?v=20260907-2',
  './assets/header-reminder.css?v=20260827-1450',
  './assets/objective-preview.css?v=20260827-1450',
  './assets/dynamic-journey.css?v=20260827-1450',
  './assets/child-stages.css?v=20260828-1640',
  './assets/journey-layer-order.css?v=20260916-1',
  './assets/config.js?v=20260827-1450',
  './assets/supabase-backend.js?v=20260827-1450',
  './assets/shamatha-extensions.js?v=20260827-1450',
  './assets/stage-identity.js?v=20261006-1',
  './assets/child-stages-backend.js?v=20260827-1450',
  './assets/fast-app-data.js?v=20260915-2',
  './assets/editor-test-progress.js?v=20260916-1',
  './assets/child-practice-context.js?v=20260915-2',
  './assets/runtime-v3.js?v=20260915-2',
  './assets/practice-ux.js?v=20260827-1450',
  './assets/journey-replay.js?v=20260827-1450',
  './assets/objective-preview.js?v=20260827-1450',
  './assets/app.js?v=20261111-cleanup1',
  './assets/previous-lucidity-family.js?v=20260915-1',
  './assets/child-stages.js?v=20260915-2',
  './assets/manual-child-position.js?v=20260916-1',
  './assets/practice-audio-polish.js?v=20260827-1450',
  './assets/pwa.js?v=20260827-1450',
  './assets/header-reminder.js?v=20260827-1450'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).catch(() => null));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

// Navegações sempre tentam a rede primeiro. Isso evita que uma PWA instalada
// continue abrindo HTML antigo depois de uma atualização.
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.mode !== 'navigate') return;

  event.respondWith((async () => {
    try {
      return await fetch(request, { cache:'no-store' });
    } catch (_) {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/app.html')) {
        return (await caches.match('./app.html?v=20261111-cleanup1')) || Response.error();
      }
      if (url.pathname.endsWith('/shamatha/') || url.pathname.endsWith('/index.html')) {
        return (await caches.match('./index.html?v=20260825-1135')) || Response.error();
      }
      return (await caches.match(request)) || (await caches.match('./index.html?v=20260825-1135')) || Response.error();
    }
  })());
});

self.addEventListener('push', event => {
  let data = {};
  try { data = event.data?.json?.() || {}; }
  catch (_) { data = { body: event.data?.text?.() || '' }; }
  const title = data.title || 'Centro Pineal';
  const options = {
    body: data.body || 'Há uma atualização no seu caminho.',
    icon: './app-icon.svg',
    badge: './app-icon.svg',
    tag: data.tag || 'shamatha-notification',
    renotify: true,
    data: { url: data.url || './app.html' }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || './app.html', self.location.origin + self.registration.scope).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type:'window', includeUncontrolled:true });
    for (const client of windows) {
      if ('focus' in client) {
        if ('navigate' in client) await client.navigate(target);
        return client.focus();
      }
    }
    return self.clients.openWindow(target);
  })());
});
