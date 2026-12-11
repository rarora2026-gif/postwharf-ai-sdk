/* Every tool against a stubbed fetch: the method, path, headers and JSON body
   it sends, what it hands back, and that a refusal comes back as
   { error, hint } rather than a throw. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  postwharfTools, getWorkspace, listChannels, describeNetworks, registerMedia, validatePost,
  createPost, getPost, listPosts, cancelPost, retryPost, explainError, getAnalytics,
  DEFAULT_BASE_URL, VERSION
} from '../dist/index.js';
import { BASE, KEY, json, run, stubFetch } from './helpers.ts';

const opts = { apiKey: KEY, baseUrl: BASE };
let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; });
const stub = (...r: Parameters<typeof stubFetch>) => { const s = stubFetch(...r); restore = s.restore; return s.sent; };

const expectAuth = (h: Record<string, string>) => {
  assert.equal(h.authorization, `Bearer ${KEY}`);
  assert.equal(h['user-agent'], `postwharf-ai-sdk/${VERSION}`);
  assert.equal(h.accept, 'application/json');
};

/* ---------------- the twelve tools ---------------- */

test('getWorkspace: GET /v1/workspace, returns the API JSON', async () => {
  const ws = { id: 'ws_1', name: 'Acme', plan: 'free', timezone: 'Europe/London' };
  const sent = stub(json(200, ws));
  assert.deepEqual(await run(getWorkspace(opts), {}), ws);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'GET');
  assert.equal(sent[0].url, `${BASE}/v1/workspace`);
  expectAuth(sent[0].headers);
  assert.equal(sent[0].headers['content-type'], undefined);
  assert.equal(sent[0].body, undefined);
});

test('listChannels: GET /v1/channels, returns the API JSON whole', async () => {
  const body = { data: [{ id: 'ch_ig', platform: 'instagram', handle: '@acme', connected: true }] };
  const sent = stub(json(200, body));
  assert.deepEqual(await run(listChannels(opts), {}), body);
  assert.equal(sent[0].method, 'GET');
  assert.equal(sent[0].path, '/v1/channels');
  expectAuth(sent[0].headers);
});

const POST_OPTIONS = {
  platforms: { instagram: [{ key: 'share_to_feed', type: 'boolean' }], x: [] },
  post_types: { instagram: ['feed', 'reel', 'story', 'carousel'], x: ['feed', 'long_form'] },
  default_post_type: 'feed',
  media: { instagram: { images: 10, videos: 1, mixed: true }, x: { images: 4, videos: 1, mixed: false } },
  char_limits: { instagram: 2200, x: 280 },
  first_comment: ['instagram', 'x'],
  first_comment_per_account: ['instagram']
};
const PLATFORMS = {
  platforms: [
    { platform: 'instagram', publishes: 'live', media: { max_image_bytes: 8000000 } },
    { platform: 'x', publishes: 'live', media: { max_image_bytes: null } }
  ],
  upload: { available: true, content_types: ['image/jpeg', 'video/mp4'] }
};

test('describeNetworks: reads /v1/post-options and /v1/platforms and merges them per network', async () => {
  const sent = stub(
    s => json(200, s.path === '/v1/post-options' ? POST_OPTIONS : PLATFORMS),
    s => json(200, s.path === '/v1/post-options' ? POST_OPTIONS : PLATFORMS)
  );
  const out = await run(describeNetworks(opts), {});
  assert.deepEqual(sent.map(s => `${s.method} ${s.path}`).sort(), ['GET /v1/platforms', 'GET /v1/post-options']);
  sent.forEach(s => expectAuth(s.headers));
  assert.equal(out.default_post_type, 'feed');
  assert.deepEqual(out.upload, PLATFORMS.upload);
  assert.deepEqual(out.networks.instagram, {
    post_types: ['feed', 'reel', 'story', 'carousel'], images: 10, videos: 1, mixes_images_and_video: true,
    text_limit: 2200, text_limit_with_a_file_attached: 2200, publishes: 'live', max_image_bytes: 8000000,
    takes_first_comment: true, first_comment_depends_on_account: true,
    options: [{ key: 'share_to_feed', type: 'boolean' }]
  });
  assert.equal(out.networks.x.first_comment_depends_on_account, false);
});

test('describeNetworks: one platform, and still answers when /v1/platforms fails', async () => {
  stub(
    s => s.path === '/v1/post-options' ? json(200, POST_OPTIONS) : json(500, { error: 'boom' }),
    s => s.path === '/v1/post-options' ? json(200, POST_OPTIONS) : json(500, { error: 'boom' })
  );
  const out = await run(describeNetworks(opts), { platform: 'X' });
  assert.deepEqual(Object.keys(out.networks), ['x']);
  assert.equal(out.networks.x.text_limit, 280);
  assert.equal(out.networks.x.publishes, undefined);
});

test('describeNetworks: an unknown network is { error, hint }, not a throw', async () => {
  stub(json(200, POST_OPTIONS), json(200, PLATFORMS));
  const out = await run(describeNetworks(opts), { platform: 'myspace' });
  assert.equal(out.error, 'unknown_platform');
  assert.match(out.hint, /no network called myspace.*instagram, x/);
});

test('registerMedia: POST /v1/media with url, kind, alt and verify on by default', async () => {
  const media = { id: 'med_1', url: 'https://cdn.example.com/a.jpg', kind: 'image' };
  const sent = stub(json(201, media));
  const out = await run(registerMedia(opts), { url: 'https://cdn.example.com/a.jpg', alt: 'A red kite over a beach' });
  assert.deepEqual(out, media);
  assert.equal(sent[0].method, 'POST');
  assert.equal(sent[0].path, '/v1/media');
  expectAuth(sent[0].headers);
  assert.equal(sent[0].headers['content-type'], 'application/json');
  assert.deepEqual(sent[0].body, { url: 'https://cdn.example.com/a.jpg', kind: 'image', alt: 'A red kite over a beach', verify: true });
});

test('registerMedia: video, verify false, no alt key when none is given', async () => {
  const sent = stub(json(201, { id: 'med_2' }));
  await run(registerMedia(opts), { url: 'https://cdn.example.com/v.mp4', kind: 'video', verify: false });
  assert.deepEqual(sent[0].body, { url: 'https://cdn.example.com/v.mp4', kind: 'video', verify: false });
});

test('validatePost: POST /v1/posts/validate, channels de-duplicated, and a refused channel told the override that fixes it', async () => {
  const sent = stub(json(200, {
    ok: false,
    channels: [
      { channel: 'ch_ig', platform: 'instagram', ok: true },
      { channel: 'ch_x', platform: 'x', ok: false, reason: 'X takes 4 pictures.',
        detail: { error: 'too_many_images', hint: 'X takes at most 4 pictures. Send fewer files, or leave that network off this post.',
                  channel: 'ch_x', platform: 'x', limit: 4 } }
    ],
    problem: null
  }));
  const out = await run(validatePost(opts), {
    text: 'Six photos from the launch', channels: ['ch_ig', 'ch_x', 'ch_ig'],
    media: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'], overrides: { ch_ig: { post_type: 'carousel' } }
  });
  assert.equal(sent[0].method, 'POST');
  assert.equal(sent[0].path, '/v1/posts/validate');
  expectAuth(sent[0].headers);
  assert.deepEqual(sent[0].body, {
    text: 'Six photos from the launch', channels: ['ch_ig', 'ch_x'],
    media: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'], overrides: { ch_ig: { post_type: 'carousel' } }, apply_defaults: true
  });
  assert.equal(out.channels[0].ok, true);
  assert.match(out.channels[1].reason, /send the first 4 as overrides\["ch_x"\]\.media/);
  assert.equal(out.problem, null);
});

test('createPost: publish now — POST /v1/posts, no publish_at, Idempotency-Key in the header and not the body', async () => {
  const post = { id: 'post_1', status: 'publishing', deliveries: [{ id: 'd1', channel: 'ch_ig', status: 'pending', url: null }] };
  const sent = stub(json(201, post));
  const out = await run(createPost(opts), {
    text: 'We are live', channels: ['ch_ig', 'ch_x'], idempotency_key: ' launch-2026-12-11 ',
    first_comment: '#launch', tags: ['launch'], overrides: { ch_x: { text: 'Live.' } }
  });
  assert.deepEqual(out, post);
  assert.equal(sent[0].method, 'POST');
  assert.equal(sent[0].path, '/v1/posts');
  expectAuth(sent[0].headers);
  assert.equal(sent[0].headers['content-type'], 'application/json');
  assert.equal(sent[0].headers['idempotency-key'], 'launch-2026-12-11');
  assert.deepEqual(sent[0].body, {
    text: 'We are live', channels: ['ch_ig', 'ch_x'], first_comment: '#launch',
    overrides: { ch_x: { text: 'Live.' } }, tags: ['launch'], apply_defaults: true
  });
  assert.equal('publish_at' in sent[0].body, false);
  assert.equal('idempotency_key' in sent[0].body, false);
});

test('createPost: schedule with publish_at, per-channel shape, and apply_defaults false is kept', async () => {
  const sent = stub(json(201, { id: 'post_2', status: 'scheduled' }));
  await run(createPost(opts), {
    text: 'Tomorrow', channels: ['ch_ig'], media: ['med_1'], publish_at: '2026-12-12T09:00',
    overrides: { ch_ig: { post_type: 'reel', options: { share_to_feed: true } } }, apply_defaults: false
  });
  assert.equal(sent[0].headers['idempotency-key'], undefined);
  assert.deepEqual(sent[0].body, {
    text: 'Tomorrow', channels: ['ch_ig'], media: ['med_1'], publish_at: '2026-12-12T09:00',
    overrides: { ch_ig: { post_type: 'reel', options: { share_to_feed: true } } }, apply_defaults: false
  });
});

test('createPost: draft true saves without sending, and may leave channels out', async () => {
  const sent = stub(json(201, { id: 'post_3', status: 'draft' }));
  const out = await run(createPost(opts), { text: 'An idea for next week', draft: true });
  assert.equal(out.status, 'draft');
  assert.deepEqual(sent[0].body, { text: 'An idea for next week', draft: true, apply_defaults: true });
});

test('createPost: a time that is not a time is refused by the schema before anything is sent', async () => {
  const sent = stub();
  await assert.rejects(run(createPost(opts), { text: 'x', channels: ['ch_ig'], publish_at: 'next tuesday-ish' }), /publish_at must be a date and time/);
  assert.equal(sent.length, 0);
});

test('createPost: a 4xx comes back as { error, hint } with the API body kept and no status number', async () => {
  stub(json(422, {
    error: 'too_many_images', hint: 'X takes at most 4 pictures. Send fewer files, or leave that network off this post.',
    over: [{ error: 'too_many_images', channel: 'ch_x', platform: 'x', limit: 4 },
           { error: 'too_many_images', channel: 'ch_yt', platform: 'youtube', limit: 0 }]
  }));
  const out = await run(createPost(opts), { text: 'six', channels: ['ch_x', 'ch_yt'], media: ['1', '2', '3', '4', '5', '6'] });
  assert.equal(out.error, 'too_many_images');
  assert.match(out.hint, /^X takes at most 4 pictures\./);
  assert.match(out.hint, /x: send the first 4 as overrides\["ch_x"\]\.media/);
  assert.match(out.hint, /youtube: make one video out of the pictures, register it with registerMedia/);
  assert.equal(out.over.length, 2);
  assert.equal(JSON.stringify(out).includes('422'), false);
});

test('createPost: the post shape refused per network names the per-channel fix', async () => {
  stub(json(422, {
    error: 'post_type_unsupported', hint: 'X has no carousel.',
    unsupported: [{ channel: 'ch_x', platform: 'x', allowed: ['feed', 'long_form'] }]
  }));
  const out = await run(createPost(opts), { text: 't', channels: ['ch_x'], post_type: 'carousel' });
  assert.match(out.hint, /overrides\["ch_x"\]\.post_type to one of feed, long_form/);
});

test('getPost: GET /v1/posts/:id, and an id is one escaped path segment', async () => {
  const sent = stub(json(200, { id: 'post_1' }), json(404, { error: 'not_found' }));
  assert.deepEqual(await run(getPost(opts), { post_id: 'post_1' }), { id: 'post_1' });
  assert.equal(sent[0].method, 'GET');
  assert.equal(sent[0].path, '/v1/posts/post_1');
  expectAuth(sent[0].headers);
  const out = await run(getPost(opts), { post_id: '../channels/ch_live' });
  assert.equal(sent[1].path, '/v1/posts/..%2Fchannels%2Fch_live');
  assert.deepEqual(out, { error: 'not_found', hint: 'Nothing here by that id. Call listPosts for current ids.' });
});

test('listPosts: GET /v1/posts with limit 25 by default, then status and tag', async () => {
  const body = { data: [{ id: 'post_1', status: 'scheduled' }], next: null };
  const sent = stub(json(200, body), json(200, { data: [] }));
  assert.deepEqual(await run(listPosts(opts), {}), body);
  assert.equal(sent[0].path, '/v1/posts?limit=25');
  await run(listPosts(opts), { limit: 5, status: 'draft', tag: 'Spring launch' });
  assert.equal(sent[1].path, '/v1/posts?limit=5&status=draft&tag=Spring+launch');
  sent.forEach(s => { assert.equal(s.method, 'GET'); expectAuth(s.headers); });
});

test('listPosts: an unknown status is refused by the schema', async () => {
  stub();
  await assert.rejects(run(listPosts(opts), { status: 'live' }));
});

test('cancelPost: DELETE /v1/posts/:id', async () => {
  const sent = stub(json(200, { id: 'post_1', status: 'cancelled' }));
  assert.equal((await run(cancelPost(opts), { post_id: 'post_1' })).status, 'cancelled');
  assert.equal(sent[0].method, 'DELETE');
  assert.equal(sent[0].path, '/v1/posts/post_1');
  assert.equal(sent[0].body, undefined);
  expectAuth(sent[0].headers);
});

test('cancelPost: a 409 keeps the API hint', async () => {
  stub(json(409, { error: 'already_published', hint: 'That post has already gone out, so there is nothing to cancel.' }));
  assert.deepEqual(await run(cancelPost(opts), { post_id: 'post_1' }),
    { error: 'already_published', hint: 'That post has already gone out, so there is nothing to cancel.' });
});

test('retryPost: POST /v1/posts/:id/retry with no body', async () => {
  const sent = stub(json(200, { id: 'post_1', retried: 1 }));
  await run(retryPost(opts), { post_id: 'post_1' });
  assert.equal(sent[0].method, 'POST');
  assert.equal(sent[0].path, '/v1/posts/post_1/retry');
  assert.equal(sent[0].body, undefined);
  expectAuth(sent[0].headers);
});

test('explainError: GET /v1/explain by post, by delivery, by code and platform', async () => {
  const sent = stub(json(200, { deliveries: [] }), json(200, {}), json(200, { action: 'reconnect' }));
  await run(explainError(opts), { post_id: 'post_1' });
  await run(explainError(opts), { delivery_id: 'del_9' });
  const out = await run(explainError(opts), { code: 'token_expired', platform: 'instagram', post_id: 'ignored' });
  assert.deepEqual(sent.map(s => `${s.method} ${s.path}`), [
    'GET /v1/explain?post=post_1', 'GET /v1/explain?delivery=del_9', 'GET /v1/explain?code=token_expired&platform=instagram'
  ]);
  assert.equal(out.action, 'reconnect');
});

test('explainError: nothing to explain is { error, hint } with no request', async () => {
  const sent = stub();
  const out = await run(explainError(opts), {});
  assert.equal(out.error, 'nothing_to_explain');
  assert.equal(typeof out.hint, 'string');
  assert.equal(sent.length, 0);
});

test('getAnalytics: GET /v1/analytics by network, with compare, and by post', async () => {
  const sent = stub(json(200, { rows: [] }), json(200, {}), json(200, {}));
  await run(getAnalytics(opts), {});
  await run(getAnalytics(opts), { days: 7, compare: true, tag: 'launch' });
  await run(getAnalytics(opts), { by: 'post', sort: 'views', limit: 10 });
  assert.deepEqual(sent.map(s => s.path), [
    '/v1/analytics?days=30&by=network',
    '/v1/analytics?days=7&by=network&compare=previous&tag=launch',
    '/v1/analytics?days=30&by=post&sort=views&limit=10'
  ]);
  sent.forEach(s => { assert.equal(s.method, 'GET'); expectAuth(s.headers); });
});

test('getAnalytics: compare by post is refused without a request', async () => {
  const sent = stub();
  const out = await run(getAnalytics(opts), { by: 'post', compare: true });
  assert.equal(out.error, 'compare_is_per_network');
  assert.equal(sent.length, 0);
});

/* ---------------- every tool, refused ---------------- */

const ONE_CALL: Array<[string, unknown]> = [
  ['getWorkspace', {}], ['listChannels', {}], ['registerMedia', { url: 'https://x.example/a.jpg' }],
  ['validatePost', { text: 't', channels: ['c'] }], ['createPost', { text: 't', channels: ['c'] }],
  ['getPost', { post_id: 'p' }], ['listPosts', {}], ['cancelPost', { post_id: 'p' }], ['retryPost', { post_id: 'p' }],
  ['explainError', { post_id: 'p' }], ['getAnalytics', {}]
];

for (const [name, input] of ONE_CALL) {
  test(`${name}: a 4xx returns { error, hint } and does not throw`, async () => {
    stub(json(422, { error: 'something_wrong', hint: 'Plain words about it.' }));
    const out = await run((postwharfTools(opts) as any)[name], input);
    assert.deepEqual(out, { error: 'something_wrong', hint: 'Plain words about it.' });
  });
}

test('describeNetworks: a 4xx returns { error, hint } and does not throw', async () => {
  stub(json(401, { error: 'invalid_api_key' }), json(401, { error: 'invalid_api_key' }));
  const out = await run(describeNetworks(opts), {});
  assert.equal(out.error, 'invalid_api_key');
  assert.match(out.hint, /was not accepted\. Nothing was sent\./);
});

/* ---------------- refusals the API gives no sentence for ---------------- */

test('a 401 with no hint says the key was refused, without naming an env var', async () => {
  stub(json(401, {}));
  const out = await run(getWorkspace(opts), {});
  assert.equal(out.error, 'invalid_api_key');
  assert.doesNotMatch(out.hint, /POSTWHARF_API_KEY|401/);
});

test('plan_limit_reached carries the counts and the API hint', async () => {
  stub(json(402, { error: 'plan_limit_reached', used: 20, allowed: 20, limit: 'posts', plan: 'free', hint: 'Upgrade under Billing.' }));
  const out = await run(createPost(opts), { text: 't', channels: ['c'] });
  assert.equal(out.hint, 'This workspace has used 20 of 20 posts on the free plan. Nothing was posted. Upgrade under Billing.');
  assert.equal(out.used, 20);
});

test('a *_not_configured refusal never passes the server setting on', async () => {
  stub(json(503, { error: 'storage_not_configured', hint: 'Set R2_ENDPOINT and R2_BUCKET.' }));
  const out = await run(registerMedia(opts), { url: 'https://x.example/a.jpg' });
  assert.equal(out.error, 'storage_not_configured');
  assert.equal(out.hint, 'That part of PostWharf is not switched on yet. Ask the person who runs it to finish the setup.');
});

test('a 5xx error page from a proxy becomes server_error with a do-not-double-post hint', async () => {
  stub(new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }));
  const out = await run(createPost(opts), { text: 't', channels: ['c'] });
  assert.deepEqual(Object.keys(out).sort(), ['error', 'hint']);
  assert.equal(out.error, 'server_error');
  assert.match(out.hint, /check listPosts before sending it again/);
});

test('a name that does not resolve: nothing was sent, safe to retry', async () => {
  stub(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); });
  const out = await run(createPost(opts), { text: 't', channels: ['c'] });
  assert.equal(out.error, 'unreachable');
  assert.match(out.hint, /Nothing was sent/);
});

test('a socket that dies mid-request: it may have landed, so check before sending again', async () => {
  stub(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } }); });
  const out = await run(createPost(opts), { text: 't', channels: ['c'] });
  assert.equal(out.error, 'connection_lost');
  assert.match(out.hint, /may or may not have gone through.*same key is safe/s);
});

test('an aborted run throws rather than reporting a refusal', async () => {
  stub(() => { throw new DOMException('The operation was aborted.', 'AbortError'); });
  const ac = new AbortController();
  ac.abort();
  const t = getWorkspace(opts) as any;
  await assert.rejects(t.execute({}, { toolCallId: 'c', messages: [], context: {}, abortSignal: ac.signal }), { name: 'AbortError' });
});

/* ---------------- the key and the address ---------------- */

test('a missing key throws a clear error when the tools are made', () => {
  const saved = process.env.POSTWHARF_API_KEY;
  delete process.env.POSTWHARF_API_KEY;
  try {
    assert.throws(() => postwharfTools(), /PostWharf API key missing.*POSTWHARF_API_KEY/);
    assert.throws(() => createPost(), /PostWharf API key missing/);
    assert.throws(() => createPost({ apiKey: '   ' }), /PostWharf API key missing/);
  } finally {
    if (saved !== undefined) process.env.POSTWHARF_API_KEY = saved;
  }
});

test('the key and base default to POSTWHARF_API_KEY and https://api.postwharf.com', async () => {
  const saved = { key: process.env.POSTWHARF_API_KEY, base: process.env.POSTWHARF_API_BASE };
  process.env.POSTWHARF_API_KEY = 'wf_from_env';
  delete process.env.POSTWHARF_API_BASE;
  try {
    const sent = stub(json(200, {}));
    await run(createPost(), { text: 't', channels: ['c'] });
    assert.equal(sent[0].url, `${DEFAULT_BASE_URL}/v1/posts`);
    assert.equal(DEFAULT_BASE_URL, 'https://api.postwharf.com');
    assert.equal(sent[0].headers.authorization, 'Bearer wf_from_env');
  } finally {
    for (const [k, v] of [['POSTWHARF_API_KEY', saved.key], ['POSTWHARF_API_BASE', saved.base]] as const)
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test('POSTWHARF_API_BASE is read, an explicit baseUrl wins, and a trailing slash is dropped', async () => {
  const saved = process.env.POSTWHARF_API_BASE;
  process.env.POSTWHARF_API_BASE = 'https://env.example.test/';
  try {
    const sent = stub(json(200, {}), json(200, {}));
    await run(getWorkspace({ apiKey: KEY }), {});
    await run(getWorkspace({ apiKey: KEY, baseUrl: 'https://explicit.example.test//' }), {});
    assert.deepEqual(sent.map(s => s.url), ['https://env.example.test/v1/workspace', 'https://explicit.example.test/v1/workspace']);
  } finally {
    if (saved === undefined) delete process.env.POSTWHARF_API_BASE; else process.env.POSTWHARF_API_BASE = saved;
  }
});

test('a fetch passed in options is used instead of the global one', async () => {
  const seen: string[] = [];
  const t = getWorkspace({ ...opts, fetch: (async (url: any) => { seen.push(String(url)); return json(200, { id: 'ws_9' }); }) as typeof fetch });
  assert.deepEqual(await run(t, {}), { id: 'ws_9' });
  assert.deepEqual(seen, [`${BASE}/v1/workspace`]);
});

test('postwharfTools returns all twelve tools, each with a description and a schema', () => {
  const tools = postwharfTools(opts) as Record<string, any>;
  assert.deepEqual(Object.keys(tools), [
    'getWorkspace', 'listChannels', 'describeNetworks', 'registerMedia', 'validatePost', 'createPost',
    'getPost', 'listPosts', 'cancelPost', 'retryPost', 'explainError', 'getAnalytics'
  ]);
  for (const [name, t] of Object.entries(tools)) {
    assert.equal(typeof t.description, 'string', name);
    assert.ok(t.description.length > 40, name);
    assert.equal(typeof t.execute, 'function', name);
    assert.ok(t.inputSchema, name);
  }
  /* The safety wording the model needs before it publishes. */
  assert.match(tools.createPost.description, /Publishing is public/);
  assert.match(tools.createPost.description, /clear yes/);
  assert.match(tools.createPost.description, /only when that network's delivery says so: its status is live/);
  assert.match(tools.createPost.description, /SAME idempotency_key/);
});

test('VERSION matches package.json', async () => {
  const { readFile } = await import('node:fs/promises');
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
});
