const DEFAULT_STUN_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
];

function isAllowedOrigin(request) {
    const origin = request.headers.get('origin');
    if (!origin) return true; // Same-origin GET or direct fetch
    try {
        const reqHost = new URL(request.url).host;
        const originUrl = new URL(origin);
        if (originUrl.host === reqHost) return true;
        if (originUrl.hostname === 'air.sv7.dev' || originUrl.hostname === 'sv7.dev' || originUrl.hostname.endsWith('.sv7.dev')) return true;
        if (originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1') return true;
        if (/^webdrop(?:-[a-z0-9-]+)?\.vercel\.app$/i.test(originUrl.hostname)) return true;
        return false;
    } catch {
        return false;
    }
}

async function fetchCloudflareTurn() {
    const keyId = process.env.CLOUDFLARE_TURN_KEY_ID || process.env.TURN_KEY_ID;
    const apiToken = process.env.CLOUDFLARE_TURN_API_TOKEN || process.env.TURN_KEY_API_TOKEN;
    if (!keyId || !apiToken) return null;

    const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${apiToken}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ ttl: 86400 }),
        signal: AbortSignal.timeout(5000)
    });

    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Cloudflare TURN HTTP ${res.status}: ${body.slice(0, 200)}`);
    }

    const data = await res.json();
    const list = Array.isArray(data?.iceServers) ? data.iceServers : (data?.iceServers ? [data.iceServers] : []);
    return list.length > 0 ? { provider: 'cloudflare', iceServers: list } : null;
}

async function fetchMeteredTurn() {
    let apiUrl = (process.env.METERED_TURN_API_URL || '').trim();
    if (!apiUrl && process.env.METERED_APP_NAME && process.env.METERED_API_KEY) {
        const appName = process.env.METERED_APP_NAME.replace(/^https?:\/\//, '').replace(/\.metered\.live.*$/, '').trim();
        if (!/^[a-zA-Z0-9-]+$/.test(appName)) {
            throw new Error('Invalid METERED_APP_NAME format');
        }
        apiUrl = `https://${appName}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(process.env.METERED_API_KEY)}`;
    }
    if (!apiUrl) return null;

    const res = await fetch(apiUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(5000)
    });

    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Metered TURN HTTP ${res.status}: ${body.slice(0, 200)}`);
    }

    const data = await res.json();
    const list = Array.isArray(data) ? data : (Array.isArray(data?.iceServers) ? data.iceServers : []);
    return list.length > 0 ? { provider: 'metered', iceServers: list } : null;
}

function getStaticTurnFromEnv() {
    const rawUrls = (process.env.TURN_URLS || '').trim();
    if (!rawUrls) return null;

    const urls = rawUrls.split(',').map(s => s.trim()).filter(Boolean);
    if (urls.length === 0) return null;

    const entry = { urls: urls.length === 1 ? urls[0] : urls };
    if (process.env.TURN_USERNAME) entry.username = process.env.TURN_USERNAME;
    if (process.env.TURN_CREDENTIAL) entry.credential = process.env.TURN_CREDENTIAL;

    return { provider: 'custom', iceServers: [entry] };
}

export async function GET(request) {
    if (!isAllowedOrigin(request)) {
        return Response.json({ error: 'Forbidden origin' }, { status: 403 });
    }

    const combined = [...DEFAULT_STUN_SERVERS];
    const providers = [];

    // 1. Try Cloudflare Realtime TURN (if configured)
    try {
        const cf = await fetchCloudflareTurn();
        if (cf) {
            combined.push(...cf.iceServers);
            providers.push(cf.provider);
        }
    } catch (err) {
        console.error('[api/turn] Cloudflare TURN error:', err.message);
    }

    // 2. Try Metered.ca Open Relay TURN (if configured)
    try {
        const metered = await fetchMeteredTurn();
        if (metered) {
            combined.push(...metered.iceServers);
            providers.push(metered.provider);
        }
    } catch (err) {
        console.error('[api/turn] Metered TURN error:', err.message);
    }

    // 3. Add static TURN server from env vars (if configured)
    const staticTurn = getStaticTurnFromEnv();
    if (staticTurn) {
        combined.push(...staticTurn.iceServers);
        providers.push(staticTurn.provider);
    }

    // Sanitize & deduplicate identical STUN entries while keeping TURN entries intact
    const seenStun = new Set();
    const iceServers = [];
    for (const entry of combined) {
        if (!entry || !entry.urls) continue;
        const cleanUrls = Array.isArray(entry.urls)
            ? entry.urls.map(u => String(u || '').trim()).filter(Boolean)
            : String(entry.urls).trim();
        if (!cleanUrls || (Array.isArray(cleanUrls) && cleanUrls.length === 0)) continue;

        if (!entry.username && !entry.credential) {
            const key = Array.isArray(cleanUrls) ? cleanUrls.join(',') : cleanUrls;
            if (seenStun.has(key)) continue;
            seenStun.add(key);
        }
        const normalized = { urls: cleanUrls };
        if (entry.username) normalized.username = String(entry.username);
        if (entry.credential) normalized.credential = String(entry.credential);
        iceServers.push(normalized);
    }

    return Response.json(
        {
            iceServers,
            turnConfigured: providers.length > 0,
            provider: providers.join('+') || 'stun-only'
        },
        {
            status: 200,
            headers: {
                'Cache-Control': 'private, no-store, max-age=0',
                'Vary': 'Origin'
            }
        }
    );
}
