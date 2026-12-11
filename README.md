# postwharf-ai-sdk

[PostWharf](https://postwharf.com) tools for the [Vercel AI SDK](https://ai-sdk.dev). Give an agent one set of tools that publishes a post to Instagram, TikTok, X, LinkedIn, YouTube, Facebook, Threads, Pinterest, Bluesky and Telegram, schedules it or saves it as a draft, and reads back a delivery receipt for each network.

Each tool calls the [PostWharf REST API](https://postwharf.com/docs/api/reference) directly with `fetch`. The names, parameters and descriptions follow the [hosted PostWharf MCP server](https://postwharf.com/mcp), so a model behaves the same way whichever one it uses.

## Install

```bash
npm install postwharf-ai-sdk ai zod
```

You need AI SDK 7 (`ai@^7`), zod 4 and Node 22 or later, which is what AI SDK 7 itself requires.

## Set your key

Create a workspace key in the [PostWharf dashboard](https://postwharf.com/app) under **API keys**, then set it:

```bash
export POSTWHARF_API_KEY=wf_live_...
```

A key reaches one workspace, and a workspace is one brand. To use a different key, pass `{ apiKey }` to `postwharfTools()` or to any single tool. If no key is found, the tools throw an error when you create them, before the model runs.

## Use it

```ts
import { generateText, gateway, isStepCount } from 'ai';
import { postwharfTools } from 'postwharf-ai-sdk';

const { text } = await generateText({
  model: gateway('openai/gpt-5-mini'),
  prompt: 'Write a post announcing our spring sale for every connected channel and save it as a draft. Do not publish it.',
  tools: { ...postwharfTools() },
  stopWhen: isStepCount(5),
});

console.log(text);
```

`gateway()` goes through the Vercel AI Gateway, which needs `AI_GATEWAY_API_KEY`. Any AI SDK model works in its place.

You can also pick single tools. Each one is a factory that takes the same options:

```ts
import { listChannels, createPost } from 'postwharf-ai-sdk';

const tools = {
  listChannels: listChannels(),
  createPost: createPost({ apiKey: process.env.ACME_POSTWHARF_KEY }),
};
```

The options are `apiKey` (default `process.env.POSTWHARF_API_KEY`), `baseUrl` (default `process.env.POSTWHARF_API_BASE`, then `https://api.postwharf.com`) and `fetch`, if you want to use your own.

### Have a person approve each publish

The tool descriptions tell the model that publishing is public and that it needs the person's clear yes before it calls `createPost` without `draft: true`. To enforce that in code, use the AI SDK's `toolApproval`:

```ts
const result = await generateText({
  model,
  prompt,
  tools: postwharfTools(),
  toolApproval: { createPost: input => (input.draft ? 'not-applicable' : 'user-approval') },
  stopWhen: isStepCount(5),
});
```

With this setting, drafts are saved straight away. A post that would publish or be scheduled stops at a `tool-approval-request` until a person approves it.

## Tools

| Tool | What it does | REST call |
| --- | --- | --- |
| `getWorkspace` | The brand this key reaches, its plan and the time zone it schedules in | `GET /v1/workspace` |
| `listChannels` | Every channel, and whether each one is connected | `GET /v1/channels` |
| `describeNetworks` | What each network accepts: shapes, how many files, text limits, its own settings | `GET /v1/post-options` and `GET /v1/platforms` |
| `registerMedia` | Register a picture or video by its public https URL, with alt text | `POST /v1/media` |
| `validatePost` | Check a post channel by channel without creating it | `POST /v1/posts/validate` |
| `createPost` | Publish now, schedule (`publish_at`), or save a draft (`draft: true`) | `POST /v1/posts` |
| `getPost` | One post and its delivery on each network | `GET /v1/posts/:id` |
| `listPosts` | Recent, queued or draft posts | `GET /v1/posts` |
| `cancelPost` | Take a scheduled post out of the queue, or delete a draft | `DELETE /v1/posts/:id` |
| `retryPost` | Resend a post only to the networks where it failed | `POST /v1/posts/:id/retry` |
| `explainError` | Why a delivery did not go out, and what to do about it | `GET /v1/explain` |
| `getAnalytics` | Views, reach and engagement for each network | `GET /v1/analytics` |

`createPost` accepts `overrides` for per-channel text, files, shape and settings, a `post_type`, a `first_comment`, `tags`, and an `idempotency_key`. The key is sent as the `Idempotency-Key` header, so if a call is retried with the same key, PostWharf returns the post it already made instead of making a second one.

## What the tools return

Each tool returns the API's JSON unchanged. `describeNetworks` is the one exception: it merges its two calls into one answer per network, the same way the MCP tool does.

When PostWharf refuses a call, the tool returns an object instead of throwing, so the model can explain what went wrong:

```json
{ "error": "unknown_channel", "hint": "No channel in this workspace has the id ch_123. Call listChannels for the ids that exist.", "channel": "ch_123" }
```

`error` is the API's code. `hint` describes the problem in plain words and is always present. Any other fields from the API body are kept. The HTTP status is not included.

A post has gone out on a network only when that network's delivery says so: its `status` is `live`, and `url` holds the link once the network provides one. Right after `createPost`, deliveries are still `pending`, so call `getPost` before you tell anyone a post is live.

## About PostWharf

PostWharf publishes one post to Instagram, TikTok, X, LinkedIn, YouTube, Facebook, Threads, Pinterest, Bluesky and Telegram, and reports a delivery receipt for each network. The free plan includes 20 posts a month and needs no card. Paid plans start at $15 a month per brand.

- Website: https://postwharf.com
- API reference: https://postwharf.com/docs/api/reference
- MCP server: https://postwharf.com/mcp
- Developers: https://postwharf.com/developers

## Development

```bash
npm install
npm test   # builds, type-checks, then runs the tests with node --test
```

The tests stub `fetch` and drive `generateText` with the AI SDK's own `MockLanguageModelV4`. They make no network calls and need no key. They need Node 22.18 or later, which runs the TypeScript test files directly.

## License

MIT
