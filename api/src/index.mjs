import { DurableObject } from 'cloudflare:workers';

const utf8 = new TextEncoder();
async function tokenMatches(candidate, expected) {
  if (!candidate || !expected) return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', utf8.encode(candidate)),
    crypto.subtle.digest('SHA-256', utf8.encode(expected)),
  ]);
  const left = new Uint8Array(a), right = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

function response(status, body, origin) {
  return Response.json(body, { status, headers: cors(origin) });
}
function cors(origin) {
  return {
    'access-control-allow-origin': origin || 'null',
    'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
    'access-control-allow-headers': 'Authorization, Content-Type',
    'access-control-max-age': '600',
    'cache-control': 'no-store',
    vary: 'Origin',
    'x-content-type-options': 'nosniff',
  };
}

export class BackupContainer extends DurableObject {
  starting;

  async fetch(request) {
    this.starting ??= this.startAndWait().finally(() => { this.starting = undefined; });
    await this.starting;
    const url = new URL(request.url);
    url.protocol = 'http:';
    url.host = 'container';
    const forwarded = new Request(url, request);
    forwarded.headers.delete('host');
    forwarded.headers.delete('authorization');
    return this.ctx.container.getTcpPort(8080).fetch(forwarded);
  }

  async startAndWait() {
    const container = this.ctx.container;
    if (!container.running) container.start({ image: container.images.base, instance: 'standard-3', enableInternet: true });
    await container.setInactivityTimeout(12 * 60 * 60 * 1000);
    const port = container.getTcpPort(8080);
    let lastError;
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        const res = await port.fetch('http://container/health', { signal: AbortSignal.timeout(1000) });
        if (!res.ok) throw new Error(`Container health check returned ${res.status}`);
        await res.body?.cancel();
        return;
      } catch (error) {
        lastError = error;
        await scheduler.wait(250);
      }
    }
    throw new Error('Backup container did not become ready.', { cause: lastError });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const allowedOrigin = env.ALLOWED_ORIGIN;
    if (origin && allowedOrigin && origin !== allowedOrigin) return response(403, { error: 'Origin is not allowed.' }, allowedOrigin);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(allowedOrigin) });
    if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) return response(404, { error: 'Not found.' }, allowedOrigin);

    // Download tickets are random, short-lived, single-use capabilities. All other API calls require the secret token.
    const ticketDownload = request.method === 'GET' && /^\/api\/download\/[A-Za-z0-9_-]{40,60}$/.test(url.pathname);
    if (!ticketDownload) {
      const auth = request.headers.get('Authorization') || '';
      const candidate = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (!(await tokenMatches(candidate, env.API_TOKEN))) return response(401, { error: 'Invalid API token.' }, allowedOrigin);
    }
    try {
      return await env.BACKEND.getByName('neon-vault-singleton').fetch(request);
    } catch (error) {
      return response(503, { error: 'Backup service is temporarily unavailable.' }, allowedOrigin);
    }
  },
};
