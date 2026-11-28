// Same-origin calls to the dev server's editor API. The page token comes from
// `/session`, which only answers the dev server's own pages; after a server
// restart it is fetched again.
const prefix = '/__editor/api';
let token = '';

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error || `Editor request failed (${status})`);
    this.status = status;
    this.body = body || {};
  }
}

export async function session() {
  const response = await fetch(`${prefix}/session`, { credentials: 'same-origin', cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, data);
  token = data.token;
  return data;
}

export async function call(method, path, body, { keepalive = false, retried = false } = {}) {
  const response = await fetch(prefix + path, {
    method,
    keepalive,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'x-h-editor-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && !retried) {
    const fresh = await session().then(
      () => true,
      () => false
    );
    if (fresh) return call(method, path, body, { keepalive, retried: true });
  }
  if (!response.ok) throw new ApiError(response.status, data);
  return data;
}

export const api = {
  session,
  post: (slug) => call('GET', `/post?slug=${encodeURIComponent(slug)}`),
  save: (body, options) => call('POST', '/save', body, options),
  preview: () => call('POST', '/preview', {}),
  agent: () => call('GET', '/agent'),
  requests: (slug, before) => call('GET', `/agent/requests?slug=${encodeURIComponent(slug)}${before ? `&before=${encodeURIComponent(before)}` : ''}`),
  proposals: (slug) => call('GET', `/agent/proposals?slug=${encodeURIComponent(slug)}`),
  setDestination: (provider, id) => call('POST', '/agent/destination', { provider, id }),
  check: () => call('POST', '/agent/check', {}),
  handshake: (slug) => call('POST', '/agent/handshake', { slug }),
  ask: (body) => call('POST', '/agent/ask', body),
  submission: (id, slug) => call('GET', `/agent/submission?id=${encodeURIComponent(id)}&slug=${encodeURIComponent(slug)}`),
  request: (id) => call('GET', `/agent/request?id=${encodeURIComponent(id)}`),
  decide: (id, decision) => call('POST', '/agent/proposal', { id, decision }),
};
