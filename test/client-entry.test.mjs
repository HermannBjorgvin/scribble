// The injected client entry: route matching, loading the editor only on post
// pages, and the best-effort flush on page reloads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const config = { route: '/notes/[slug]/', body: 'article.prose', fields: [], labels: undefined };

function page(url, html = '<main></main>') {
  const dom = new JSDOM(`<body>${html}</body>`, { url });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  return dom;
}

const { routeSlug, start } = await import('../src/client/index.js');

test('route patterns match only post URLs', () => {
  assert.equal(routeSlug('/blog/[slug]/', '/blog/my-post/'), 'my-post');
  assert.equal(routeSlug('/blog/[slug]/', '/blog/my-post'), 'my-post');
  assert.equal(routeSlug('/blog/[slug]/', '/blog/'), null);
  assert.equal(routeSlug('/blog/[slug]/', '/blog/my-post/assets/index.html'), null);
  assert.equal(routeSlug('/blog/[slug]/', '/blog/My_Post/'), null);
  assert.equal(routeSlug('/a.b/[slug]/', '/aXb/x/'), null, 'route text is literal');
});

test('non-post pages never load the editor or ask for the token', async () => {
  const fetched = [];
  globalThis.fetch = (url) => (fetched.push(url), Promise.reject(new Error('no network')));
  let loaded = 0;
  const load = async () => (loaded++, { boot: async () => ({}) });
  for (const [url, html] of [
    ['http://127.0.0.1/', '<article class="prose"></article>'],
    ['http://127.0.0.1/about/', '<main></main>'],
    ['http://127.0.0.1/notes/a-post/', '<main>no body element</main>'],
  ]) {
    const dom = page(url, html);
    assert.equal(await start(config, { load }), null, url);
    assert.equal(dom.window.document.querySelector('.h-editor-failed'), null, url);
  }
  assert.equal(loaded, 0);
  assert.deepEqual(fetched, []);
});

test('reload checkpoints the draft and only warns when browser storage fails', async () => {
  const dom = page('http://127.0.0.1/notes/a-post/', '<article class="prose"><p>x</p></article>');
  let checkpoints = 0;
  let canStore = true;
  let destroyed = 0;
  let booted = 0;
  const session = { persist: () => { checkpoints++; return canStore; }, destroy: () => { destroyed++; } };
  await start(config, { load: async () => ({ boot: async () => { booted++; return { session, ui: null }; } }) });
  const event = new dom.window.Event('beforeunload', { cancelable: true });
  dom.window.dispatchEvent(event);
  assert.equal(checkpoints, 1);
  assert.equal(event.defaultPrevented, false);
  canStore = false;
  const failed = new dom.window.Event('beforeunload', { cancelable: true });
  dom.window.dispatchEvent(failed);
  assert.equal(failed.defaultPrevented, true);
  dom.window.document.dispatchEvent(new dom.window.Event('astro:page-load'));
  assert.equal(booted, 1, 'initial page-load must not mount twice');
  dom.window.document.dispatchEvent(new dom.window.Event('astro:before-swap'));
  assert.equal(destroyed, 1);
  dom.window.document.body.innerHTML = '<article class="prose"><p>new page</p></article>';
  dom.window.document.dispatchEvent(new dom.window.Event('astro:page-load'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(booted, 2, 'ClientRouter navigation remounts');
});

test('a pending boot cannot mount onto a page that was navigated away from', async () => {
  const dom = page('http://127.0.0.1/notes/a-post/', '<article class="prose"></article>');
  let release;
  let booted = false;
  const pending = start(config, { load: () => new Promise((resolve) => { release = resolve; }) });
  dom.window.document.dispatchEvent(new dom.window.Event('astro:before-swap'));
  release({ boot: async () => { booted = true; } });
  assert.equal(await pending, null);
  assert.equal(booted, false);
});

test('a failing editor boot shows the notice only on the post page', async () => {
  const dom = page('http://127.0.0.1/notes/a-post/', '<article class="prose"></article>');
  const quiet = console.error;
  console.error = () => undefined;
  try {
    assert.equal(await start(config, { load: async () => ({ boot: async () => Promise.reject(new Error('Unexpected Host header')) }) }), null);
  } finally {
    console.error = quiet;
  }
  assert.match(dom.window.document.querySelector('.h-editor-failed').textContent, /Unexpected Host header/);
});


test('preview mode has a checked Preview toggle without loading the editor or its hooks', async () => {
  const dom = page('http://127.0.0.1/notes/a-post/?scribble-preview=1&other=kept#section', '<article class="prose"><button>Play</button></article>');
  let loads = 0;
  await start(config, { load: async () => { loads++; }, loadHooks: async () => { loads++; } });
  assert.equal(loads, 0);
  assert.equal(dom.window.document.querySelector('article').hasAttribute('contenteditable'), false);
  const toggle = dom.window.document.querySelector('.h-preview-controls input');
  assert.equal(toggle.type, 'checkbox');
  assert.equal(toggle.checked, true);
  assert.equal(toggle.getAttribute('aria-label'), 'Preview');
  assert.equal(dom.window.document.querySelector('.h-preview-controls button').disabled, true);
  assert.equal(dom.window.document.querySelector('.h-preview-controls button').hidden, false);
  dom.window.document.dispatchEvent(new dom.window.Event('astro:before-swap'));
  assert.equal(dom.window.document.querySelector('.h-preview-controls'), null);
});
