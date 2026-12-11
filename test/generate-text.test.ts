/* The tools inside the current AI SDK, end to end: generateText with the
   SDK's own mock model, which calls listChannels and then createPost. Nothing
   here reaches a network or a real model; fetch is stubbed as in the tool tests. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateText, isStepCount } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { postwharfTools } from '../dist/index.js';
import { BASE, KEY, json, stubFetch } from './helpers.ts';

let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; });

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined }
};
const toolCall = (id: string, toolName: string, input: unknown) => ({
  content: [{ type: 'tool-call' as const, toolCallId: id, toolName, input: JSON.stringify(input) }],
  finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' },
  usage, warnings: []
});
const say = (text: string) => ({
  content: [{ type: 'text' as const, text }],
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage, warnings: []
});

const CHANNELS = {
  data: [
    { id: 'ch_ig', platform: 'instagram', handle: '@acme', connected: true },
    { id: 'ch_x', platform: 'x', handle: '@acme', connected: true }
  ]
};
const POST = {
  id: 'post_1', status: 'publishing', text: 'Doors open at 9.',
  deliveries: [
    { id: 'del_1', channel: 'ch_ig', platform: 'instagram', status: 'pending', url: null },
    { id: 'del_2', channel: 'ch_x', platform: 'x', status: 'pending', url: null }
  ]
};

test('generateText: the mock model calls listChannels, then createPost, then answers', async () => {
  const sent = stubFetch(json(200, CHANNELS), json(201, POST));
  restore = sent.restore;

  const model = new MockLanguageModelV4({
    doGenerate: [
      toolCall('call-1', 'listChannels', {}),
      toolCall('call-2', 'createPost', { text: 'Doors open at 9.', channels: ['ch_ig', 'ch_x'], idempotency_key: 'doors-9' }),
      say('Sent to Instagram and X. Both deliveries are still pending.')
    ]
  });

  const { text, steps } = await generateText({
    model,
    prompt: 'Post "Doors open at 9." to every connected channel. I approve publishing it now.',
    tools: { ...postwharfTools({ apiKey: KEY, baseUrl: BASE }) },
    stopWhen: isStepCount(5)
  });

  assert.equal(text, 'Sent to Instagram and X. Both deliveries are still pending.');
  assert.equal(steps.length, 3);

  /* What reached PostWharf, in order. */
  assert.deepEqual(sent.sent.map(s => `${s.method} ${s.path}`), ['GET /v1/channels', 'POST /v1/posts']);
  assert.equal(sent.sent[1].headers.authorization, `Bearer ${KEY}`);
  assert.equal(sent.sent[1].headers['idempotency-key'], 'doors-9');
  assert.deepEqual(sent.sent[1].body, { text: 'Doors open at 9.', channels: ['ch_ig', 'ch_x'], apply_defaults: true });

  /* What the SDK recorded as each tool's result: the API's own JSON. */
  assert.equal(steps[0].toolResults[0].toolName, 'listChannels');
  assert.deepEqual(steps[0].toolResults[0].output, CHANNELS);
  assert.equal(steps[1].toolResults[0].toolName, 'createPost');
  assert.deepEqual(steps[1].toolResults[0].output, POST);

  /* What the model was offered: all twelve tools, as JSON schemas. */
  const offered = model.doGenerateCalls[0].tools ?? [];
  assert.deepEqual(offered.map((t: any) => t.name).sort(), [
    'cancelPost', 'createPost', 'describeNetworks', 'explainError', 'getAnalytics', 'getPost',
    'getWorkspace', 'listChannels', 'listPosts', 'registerMedia', 'retryPost', 'validatePost'
  ]);
  const create: any = offered.find((t: any) => t.name === 'createPost');
  assert.equal(create.type, 'function');
  assert.match(create.description, /clear yes/);
  for (const k of ['text', 'channels', 'media', 'publish_at', 'draft', 'post_type', 'overrides', 'idempotency_key'])
    assert.ok(k in create.inputSchema.properties, `createPost schema has ${k}`);

  /* And the channel list went back to the model before it wrote the post. */
  const second = JSON.stringify(model.doGenerateCalls[1].prompt);
  assert.match(second, /ch_ig/);
  assert.match(second, /"connected":true/);
});

test('generateText: a refusal reaches the model as { error, hint }, not as a crash', async () => {
  const sent = stubFetch(json(200, CHANNELS), json(422, {
    error: 'unknown_channel', channel: 'ch_tiktok'
  }));
  restore = sent.restore;

  const model = new MockLanguageModelV4({
    doGenerate: [
      toolCall('call-1', 'listChannels', {}),
      toolCall('call-2', 'createPost', { text: 'Hello', channels: ['ch_tiktok'] }),
      say('There is no TikTok channel in this workspace.')
    ]
  });

  const { steps } = await generateText({
    model, prompt: 'Post Hello to TikTok now.',
    tools: postwharfTools({ apiKey: KEY, baseUrl: BASE }),
    stopWhen: isStepCount(5)
  });

  assert.equal(steps.length, 3);
  assert.deepEqual(steps[1].toolResults[0].output, {
    error: 'unknown_channel', channel: 'ch_tiktok',
    hint: 'No channel in this workspace has the id ch_tiktok. Call listChannels for the ids that exist.'
  });
  assert.match(JSON.stringify(model.doGenerateCalls[2].prompt), /No channel in this workspace has the id ch_tiktok/);
});

test('generateText: toolApproval holds createPost for a person, and nothing is published', async () => {
  const sent = stubFetch(json(200, CHANNELS));
  restore = sent.restore;

  const model = new MockLanguageModelV4({
    doGenerate: [
      toolCall('call-1', 'listChannels', {}),
      toolCall('call-2', 'createPost', { text: 'Doors open at 9.', channels: ['ch_ig'] }),
      say('unreachable')
    ]
  });

  const result = await generateText({
    model, prompt: 'Post "Doors open at 9." to Instagram.',
    tools: postwharfTools({ apiKey: KEY, baseUrl: BASE }),
    toolApproval: { createPost: input => (input.draft ? 'not-applicable' : 'user-approval') },
    stopWhen: isStepCount(5)
  });

  assert.deepEqual(sent.sent.map(s => `${s.method} ${s.path}`), ['GET /v1/channels']);
  assert.ok(result.content.some((p: any) => p.type === 'tool-approval-request' && p.toolCall?.toolName === 'createPost'));
});
