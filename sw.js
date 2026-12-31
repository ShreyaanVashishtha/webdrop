// WebDrop Service Worker with PWA Web Share Target & Offline Shell support
const CACHE_NAME = 'webdrop-cache-v4';
const OFFLINE_SHELL_URLS = ['/', '/index.html', '/manifest.json', '/icon.svg'];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(OFFLINE_SHELL_URLS))
            .catch(() => {})
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
        ).then(() => self.clients.claim())
    );
});

// IndexedDB Helper for Storing Shared Data in Service Worker
function openShareDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open('webdrop_pwa_share', 1);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains('shared_items')) {
                db.createObjectStore('shared_items', { keyPath: 'id', autoIncrement: true });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function storeSharedPayload(item) {
    const db = await openShareDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction('shared_items', 'readwrite');
        const store = tx.objectStore('shared_items');
        store.add(item);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    // NEVER intercept cross-origin requests (Firestore streams, PeerJS signaling, IP APIs, CDNs)
    // or /api/* serverless endpoints (ephemeral TURN credentials must always be fresh).
    if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
        return;
    }

    // Intercept Web Share Target POST requests
    if (event.request.method === 'POST' && url.searchParams.has('share-target')) {
        event.respondWith((async () => {
            try {
                const formData = await event.request.formData();
                const rawFiles = formData.getAll('files') || [];
                const files = rawFiles.filter((f) => f && typeof f === 'object' && (f.size > 0 || f.name));
                const title = formData.get('title') || '';
                const text = formData.get('text') || '';
                const shareUrl = formData.get('url') || '';

                if (files.length > 0 || title || text || shareUrl) {
                    await storeSharedPayload({
                        title,
                        text,
                        url: shareUrl,
                        files,
                        timestamp: Date.now()
                    });
                }
            } catch (err) {
                console.error('[WebDrop SW] Failed to process share target formData:', err);
            }

            // Redirect back to main WebDrop interface with query param
            return Response.redirect('/?shared=true', 303);
        })());
        return;
    }

    // Only apply network-first caching to same-origin GET requests
    if (event.request.method !== 'GET') {
        return;
    }

    event.respondWith((async () => {
        try {
            const response = await fetch(event.request);
            if (response && response.ok && response.type === 'basic') {
                const clone = response.clone();
                caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
            }
            return response;
        } catch (err) {
            const cached = await caches.match(event.request);
            if (cached) return cached;
            if (event.request.mode === 'navigate') {
                const fallback = await caches.match('/index.html') || await caches.match('/');
                if (fallback) return fallback;
            }
            throw err;
        }
    })());
});
