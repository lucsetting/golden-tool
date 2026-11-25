// Pages come from the network first, so a new release shows on the next visit; the cache is only what the app falls back to offline.
// Files under assets/ carry a hash in their name and never change, so those are answered from the cache.
const C = 'golden-tool-v4'
const scope = self.registration.scope
self.addEventListener('install', e => { e.waitUntil(caches.open(C).then(c => c.addAll(['./', 'logo-192.png', 'logo-512.png', 'apple-touch-icon.png', 'manifest.webmanifest'].map(p => new URL(p, scope).href)))); self.skipWaiting() })
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const old = (await caches.keys()).filter(k => k !== C)
    await Promise.all(old.map(k => caches.delete(k)))
    await self.clients.claim()
    // A browser that still held an older cache may be showing a page built from it, possibly a blank one: load it again from the network.
    if (old.length) for (const c of await self.clients.matchAll({ type: 'window' })) c.navigate(c.url).catch(() => {})
  })())
})
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url)
  if (r.method !== 'GET' || u.origin !== location.origin) return
  const keep = res => { if (res.ok) { const copy = res.clone(); caches.open(C).then(c => c.put(r, copy)) } return res }
  if (u.pathname.includes('/assets/')) e.respondWith(caches.match(r).then(hit => hit || fetch(r).then(keep)))
  else e.respondWith(fetch(r).then(keep).catch(() => caches.match(r).then(hit => hit || caches.match(new URL('./', scope).href))))
})
