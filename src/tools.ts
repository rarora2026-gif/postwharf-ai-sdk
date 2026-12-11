/* PostWharf's tools for the AI SDK.

   Each one is a port of the hosted PostWharf MCP server's tool of the same
   job (mcp.postwharf.com): the same REST call, the same parameters, and the
   same descriptions, with the tool names swapped for the ones here, so a model
   behaves the same way whichever way it reaches PostWharf. */
import { tool, type Tool } from 'ai';
import { z } from 'zod';
import { answer, createClient, enc, fail, hintFor, type Client, type PostWharfResult, type PostWharfToolsOptions } from './client.js';

/* ---------------- the sentences several tools share ---------------- */

const MEDIA_ORDER =
  ' The order of this list is the order the files are published in, so put them in the order they should be seen.';

const MEDIA_IDS = 'Media ids from registerMedia.' + MEDIA_ORDER;

/* Said wherever a failure is found, because that is where the wrong fix
   starts: an agent that reads "failed" beside four "live" rows and reaches for
   createPost publishes the post a second time to the four that have it. */
const RETRY_NOT_REPOST =
  ' A delivery that failed is sent again with retryPost, which leaves the networks that have the post alone. Never create the post again to fix one.';

/* A post is published on a network when that network's delivery says so,
   and at no other moment: not when createPost answers, and not when the post
   as a whole stops being "scheduled". */
const PUBLISHED_ONLY_WHEN =
  ' A post has gone out on a network only when that network\'s delivery says so: its status is live, with the post\'s link under url once the network gives one. '
  + 'Right after createPost the deliveries are still pending, so check getPost before telling anyone it went out, and report each network separately.';

const IDEMPOTENT =
  ' Retrying: pass the SAME idempotency_key you used the first time and this returns the post already made rather than making a second. Use a fresh one for a genuinely new post.';

const WHEN = 'When to send it. A bare wall clock — 2026-09-01T09:00 — is read in the workspace\'s own time zone, '
  + 'which is what a calendar wants: call getWorkspace for which zone that is. Add a Z or an offset to name an exact instant instead.';

const PUBLIC =
  ' Publishing is public and cannot be taken back: a post on a social network has been seen whether or not it is later removed, and a scheduled one goes out on its own. '
  + 'So get the person\'s clear yes to the words, the channels and the time before calling this without draft: true. '
  + 'Prefer draft: true whenever you are acting on your own initiative rather than on an explicit instruction to publish: '
  + 'a draft is not queued and nothing is sent until a person sends it from the PostWharf dashboard.';

/* ---------------- the parameters several tools share ---------------- */

/* What a per-channel override may carry: text, files, shape and that
   network's own settings — the shape the API has always accepted. */
const OVERRIDE = z.object({
  text: z.string().optional().describe('A different caption for this network'),
  media: z.array(z.string()).optional()
    .describe('A different set of files for this network — a 9:16 cut here, the stills everywhere else.' + MEDIA_ORDER),
  post_type: z.string().optional()
    .describe('A different shape for this network. Call describeNetworks for the ones it takes.'),
  options: z.record(z.string(), z.any()).optional()
    .describe('That network\'s own settings, under the keys describeNetworks reports — auto_add_music on a TikTok photo post, '
            + 'privacy_status, a Reel\'s share_to_feed. There is deliberately no post-level equivalent: a setting names a field '
            + 'that exists on one network and means nothing on the others, so it is per channel or it is not set.'),
  first_comment: z.string().nullable().optional()
    .describe('A different first comment for this network, or an empty string for none on it. Only on a network describeNetworks marks takes_first_comment.')
});

const OVERRIDES = z.record(z.string(), OVERRIDE).optional()
  .describe('Per-channel changes, keyed by channel id: a shorter caption for X, a vertical cut sent to Instagram as a reel, that network\'s own settings.');

const FIRST_COMMENT = z.string().nullable().optional()
  .describe('A comment PostWharf posts under the post as soon as it goes out — usually the hashtags or the link. '
          + 'Only some networks take one: describeNetworks says which (takes_first_comment). The others get the post without it, '
          + 'and a post none of whose networks take one is refused. On a network marked first_comment_depends_on_account it also depends on the account: '
          + 'listChannels says per channel (first_comment: yes, reconnect or no). Per channel in overrides to differ, or set it to an empty string there to leave one network out.');

const POST_TYPE = z.string().optional()
  .describe('The shape it goes out as: feed, reel, short, story, carousel or long_form. Left out it is a feed post. '
          + 'This one applies to EVERY channel on the post, and a network with no such shape refuses the post — '
          + 'so when the channels are on different networks leave it out and set post_type per channel in overrides: '
          + 'carousel for several pictures where describeNetworks lists one, reel or short for a vertical video. '
          + 'The one exception is TikTok, where pictures alone are a photo post whether or not you say so.');

const APPLY_DEFAULTS = z.boolean().optional()
  .describe('On unless you set false. Fills in each channel\'s saved shape and settings (the Pinterest board, a YouTube upload\'s privacy) '
          + 'wherever this post does not set them, as the dashboard does. Anything you set yourself wins. '
          + 'The answer lists what was filled in under defaults_applied. Set false to send only what you wrote.');

const TAGS = z.array(z.string().max(40)).max(10).optional()
  .describe('The workspace\'s own labels for this post: a campaign, a client, a theme. Names, not ids; a name not in use yet becomes a new tag. '
          + 'Reuse the names already in use (every post from listPosts carries its tags) so one campaign is not split across two spellings. '
          + 'Tags change nothing about what is published.');

const PUBLISH_AT = z.string()
  .refine(v => !Number.isNaN(Date.parse(v)),
          'publish_at must be a date and time, like 2026-09-01T09:00 or 2026-09-01T08:00Z');

const IDEMPOTENCY_KEY = z.string().max(255).optional()
  .describe('Send the SAME value if you retry this call and it returns the post already made instead of making a second. A fresh value for a genuinely new post.');

const POST_ID = z.string().min(1).describe('The post id, from createPost or listPosts');

/** A post's state, as `GET /v1/posts?status=` takes it. */
export type PostStatus = 'draft' | 'scheduled' | 'publishing' | 'published' | 'partial' | 'failed' | 'cancelled';
const POST_STATUSES = ['draft', 'scheduled', 'publishing', 'published', 'partial', 'failed', 'cancelled'] as const satisfies readonly PostStatus[];

/* ---------------- what each tool takes ----------------
   Written out rather than inferred, so the published types read as plain
   TypeScript. Each tool's zod schema is checked against its type here. */

/** A per-channel change, keyed by channel id under `overrides`. */
export interface PostOverride {
  text?: string;
  media?: string[];
  post_type?: string;
  options?: Record<string, any>;
  first_comment?: string | null;
}

/** The fields `POST /v1/posts` reads. */
export interface PostFields {
  text?: string;
  channels?: string[];
  media?: string[];
  publish_at?: string;
  draft?: boolean;
  post_type?: string;
  first_comment?: string | null;
  overrides?: Record<string, PostOverride>;
  tags?: string[];
  apply_defaults?: boolean;
}

export type NoInput = Record<string, never>;
export interface DescribeNetworksInput { platform?: string }
export interface RegisterMediaInput { url: string; kind: 'image' | 'video'; alt?: string; verify: boolean }
export interface ValidatePostInput extends PostFields { channels: string[] }
export interface CreatePostInput extends PostFields { idempotency_key?: string }
export interface PostIdInput { post_id: string }
export interface ListPostsInput { limit: number; status?: PostStatus; tag?: string }
export interface ExplainErrorInput { post_id?: string; delivery_id?: string; code?: string; platform?: string }
export interface GetAnalyticsInput {
  by: 'network' | 'post';
  days: 7 | 30 | 90 | 365;
  compare: boolean;
  sort: 'published' | 'views' | 'reach' | 'likes' | 'comments' | 'shares' | 'saves';
  limit: number;
  tag?: string;
}

/* ---------------- helpers ---------------- */

/* One entry per channel, in the order given. The API collapses repeats too,
   but an agent assembling channels from two lists is the caller most likely
   to build an array with one in it. */
const dedupe = (channels: string[] | undefined) => (channels ? [...new Set(channels)] : channels);

const compact = <T extends Record<string, unknown>>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/* The body createPost and validatePost send, exactly as POST /v1/posts reads it. */
const postBody = (a: PostFields) => compact({
  text: a.text,
  channels: dedupe(a.channels),
  media: a.media,
  publish_at: a.publish_at,
  draft: a.draft,
  post_type: a.post_type,
  first_comment: a.first_comment,
  overrides: a.overrides,
  tags: a.tags,
  /* On unless said otherwise, as the CLI and the MCP tools send it: the
     channel's saved board, privacy and shape apply to posts made here too. */
  apply_defaults: a.apply_defaults !== false
});

/* ---------------- the tools, each built on one client ---------------- */

const build = {
  getWorkspace: (c: Client): Tool<NoInput, PostWharfResult> => tool({
    description: 'Which workspace this key reaches, the plan it is on and the time zone it schedules in. '
      + 'A key reaches exactly one workspace and a workspace is one brand, so the channels you can see are that brand\'s and no other. '
      + 'Call this before scheduling: the zone is what a bare wall-clock publish_at is read against.',
    inputSchema: z.object({}),
    execute: async (_input, { abortSignal }) => answer(await c.call('GET', '/v1/workspace', { signal: abortSignal }))
  }),

  listChannels: (c: Client): Tool<NoInput, PostWharfResult> => tool({
    description: 'Every channel in this workspace. Call this first — post targets are channel ids from here. '
      + 'Each row carries `connected`: a channel with `connected: false` has no live authorisation and will publish nothing, '
      + 'so leave it off the post and tell the person to reconnect it under Channels in the PostWharf dashboard. '
      + 'Rows also carry `default_post_type` and `default_options`, the shape and settings the owner saved for that channel; createPost fills those in wherever a post does not set them. '
      + 'Only a person can connect a new account, from Channels in the PostWharf dashboard.',
    inputSchema: z.object({}),
    execute: async (_input, { abortSignal }) => answer(await c.call('GET', '/v1/channels', { signal: abortSignal }))
  }),

  describeNetworks: (c: Client): Tool<DescribeNetworksInput, PostWharfResult> => tool({
    description: 'What every network will accept, before you build anything for it: the shapes it takes (feed, reel, carousel and the rest), '
      + 'how many pictures and videos, whether it mixes them, how much text — with a file attached and without — and its own settings, '
      + 'under the exact keys to put in a per-channel override. Also whether a post there is really published (publishes: live) and whether it takes a first comment. '
      + 'Read this before attaching files or planning a batch: it is cheaper than thirty refusals.',
    inputSchema: z.object({
      platform: z.string().optional().describe('One network, e.g. instagram. Leave it out for all of them.')
    }),
    execute: async ({ platform }, { abortSignal }) => {
      /* Two routes, as the MCP tool reads them: /v1/post-options has the
         settings and their keys, /v1/platforms whether a network really
         publishes and how big a file it takes. The second may fail without
         taking the answer down with it. */
      const [d, p] = await Promise.all([
        c.call('GET', '/v1/post-options', { signal: abortSignal }),
        c.call('GET', '/v1/platforms', { signal: abortSignal })
      ]);
      if (!d.ok) return d.error;
      const opts: any = d.data;
      const plat: any = p.ok ? p.data : null;
      const row = (k: string) => (plat?.platforms ?? []).find((r: any) => r.platform === k);
      const all: string[] = Object.keys(opts.platforms ?? {});
      const want = platform ? String(platform).trim().toLowerCase() : null;
      if (want && !all.includes(want))
        return answer(fail('unknown_platform', `PostWharf has no network called ${want}. It knows: ${all.join(', ')}.`));
      const networks: Record<string, unknown> = {};
      for (const k of want ? [want] : all) {
        const m: any = opts.media?.[k] ?? {};
        const r = row(k);
        networks[k] = {
          post_types: opts.post_types?.[k] ?? [],
          images: m.images,
          videos: m.videos,
          mixes_images_and_video: m.mixed === true,
          text_limit: opts.char_limits?.[k],
          /* Absent means the ordinary ceiling still applies, so it is filled
             in rather than left null, which would read as "no limit". */
          text_limit_with_a_file_attached: m.captionWithMedia ?? opts.char_limits?.[k],
          /* live, simulated or unsupported. Only `live` is a post somebody will see. */
          ...(r ? {
            publishes: r.publishes,
            ...(r.media?.max_image_bytes ? { max_image_bytes: r.media.max_image_bytes } : {})
          } : {}),
          takes_first_comment: Array.isArray(opts.first_comment) ? opts.first_comment.includes(k) : r?.first_comment === true,
          first_comment_depends_on_account: Array.isArray(opts.first_comment_per_account)
            ? opts.first_comment_per_account.includes(k) : r?.first_comment_per_account === true,
          options: opts.platforms?.[k] ?? []
        };
      }
      return {
        default_post_type: opts.default_post_type,
        ...(plat?.upload ? { upload: plat.upload } : {}),
        networks
      };
    }
  }),

  registerMedia: (c: Client): Tool<RegisterMediaInput, PostWharfResult> => tool({
    description: 'Register a picture or video by its public https URL and get a media id to attach to a post. '
      + 'Write the alt text here: it describes the picture for people who cannot see it, PostWharf publishes it on Bluesky today and not yet on the other networks, '
      + 'and it is far easier to write now than to come back for. '
      + 'PostWharf keeps no copy of a file registered this way and never re-encodes it — what you register is what publishes, so finish the file before registering it.',
    inputSchema: z.object({
      url: z.string().min(1).describe('Publicly reachable https URL of the image or video. A Google Drive or Dropbox share link works too, if the file is shared with anyone who has the link: PostWharf rewrites it to the file itself, checks it, and decides image or video from the file.'),
      kind: z.enum(['image', 'video']).default('image'),
      alt: z.string().max(2000).optional()
        .describe('A short description of what is IN the image, for someone who cannot see it. Say what matters about the picture, not that it is a picture. Leave it out for video.'),
      verify: z.boolean().default(true)
        .describe('Checks once, now, that the file is really at that address, so a dead link is refused today rather than failing when the post goes out. Set false only for a link that is not live yet.')
    }),
    execute: async ({ url, kind, alt, verify }, { abortSignal }) => answer(await c.call('POST', '/v1/media', {
      body: compact({ url, kind: kind ?? 'image', alt, verify: verify !== false }),
      signal: abortSignal
    }))
  }),

  validatePost: (c: Client): Tool<ValidatePostInput, PostWharfResult> => tool({
    description: 'Check a post without creating it: for every channel, whether it would be accepted and, if not, why, in plain words. '
      + 'Covers the text limit for each network (with a file and without), files a network requires, the shape, how many files it takes, '
      + 'a time already past, the plan\'s allowance, and channels whose sign-in has expired. Takes exactly what createPost takes. '
      + 'Call it before scheduling anything you built yourself, and before a batch: one call here is cheaper than one refusal per channel. '
      + 'Each channel row says ok, a reason when it is not, the characters it carries against its limit, and any warnings. '
      + 'Nothing is created and nothing is sent.',
    inputSchema: z.object({
      text: z.string().optional(),
      channels: z.array(z.string()).min(1).describe('Channel ids from listChannels'),
      media: z.array(z.string()).optional().describe(MEDIA_IDS),
      publish_at: PUBLISH_AT.optional().describe('When it would go out. Leave it out to check it as an immediate post.'),
      post_type: POST_TYPE,
      first_comment: FIRST_COMMENT,
      overrides: OVERRIDES,
      tags: TAGS,
      draft: z.boolean().optional().describe('Check it as a draft rather than a post that goes out.'),
      apply_defaults: APPLY_DEFAULTS
    }),
    execute: async (input, { abortSignal }) => {
      const r = await c.call('POST', '/v1/posts/validate', { body: postBody(input), signal: abortSignal });
      if (!r.ok) return r.error;
      /* The API's sentence is written for a person at a composer; this
         version of the same refusal also names the override that fixes it,
         per channel, with the id in it. */
      const v: any = r.data;
      const channels = (v.channels ?? []).map((ch: any) => ch?.ok || !ch?.detail ? ch
        : { ...ch, reason: hintFor(422, ch.detail) });
      return { ...v, channels, problem: v.problem ? hintFor(422, v.problem) : null };
    }
  }),

  createPost: (c: Client): Tool<CreatePostInput, PostWharfResult> => tool({
    description: 'Create a post on the given channels. Leave publish_at out to publish now, set publish_at to schedule it, '
      + 'or set draft: true to save it for a person to approve without sending anything.'
      + PUBLIC
      + ' Say the shape: several pictures is a carousel, a vertical video is a reel or a short, and the default is a plain feed post — '
      + 'per channel in overrides when the channels are on different networks, because not every network has every shape. '
      + 'A per-channel override carries a different caption, a different set of files, a different shape, and that network\'s own settings, '
      + 'which is also how a network that cannot take the post\'s files gets a set it can: the first few pictures, or a video made from them. '
      + 'Run validatePost first on anything you built yourself. '
      + 'The answer is the post, with one delivery per channel.'
      + PUBLISHED_ONLY_WHEN + RETRY_NOT_REPOST + IDEMPOTENT,
    inputSchema: z.object({
      text: z.string().optional().describe('The post\'s text. Needed unless media is given.'),
      channels: z.array(z.string()).optional()
        .describe('Channel ids from listChannels. Needed unless draft is true: a draft may leave them for a person to choose.'),
      media: z.array(z.string()).optional().describe(MEDIA_IDS),
      publish_at: PUBLISH_AT.optional()
        .describe(WHEN + ' Leave it out to publish now. On a draft it is only a suggested time; nothing goes out until a person sends the draft.'),
      draft: z.boolean().optional()
        .describe('true saves the post as a draft: not queued, nothing sent, until a person approves it. Use this whenever you have not been told to publish.'),
      post_type: POST_TYPE,
      first_comment: FIRST_COMMENT,
      overrides: OVERRIDES,
      tags: TAGS,
      apply_defaults: APPLY_DEFAULTS,
      idempotency_key: IDEMPOTENCY_KEY
    }),
    execute: async ({ idempotency_key, ...input }, { abortSignal }) => {
      /* Onto the header, out of the body: POST /v1/posts reads Idempotency-Key,
         and an unknown field in the JSON would be ignored silently. */
      const key = idempotency_key == null ? undefined : String(idempotency_key).trim() || undefined;
      return answer(await c.call('POST', '/v1/posts', { body: postBody(input), idempotencyKey: key, signal: abortSignal }));
    }
  }),

  getPost: (c: Client): Tool<PostIdInput, PostWharfResult> => tool({
    description: 'One post and its delivery state per channel, including the link once published and the error text when a delivery failed. '
      + 'A delivery whose status is live has gone out; pending, claimed and retrying have not yet.'
      + RETRY_NOT_REPOST,
    inputSchema: z.object({ post_id: POST_ID }),
    execute: async ({ post_id }, { abortSignal }) =>
      answer(await c.call('GET', `/v1/posts/${enc(post_id)}`, { signal: abortSignal }))
  }),

  listPosts: (c: Client): Tool<ListPostsInput, PostWharfResult> => tool({
    description: 'Recent posts, newest first, with their per-channel delivery state and their tags. '
      + 'Use to answer "what is scheduled", "did anything fail" and "what is in this campaign". '
      + 'status: "draft" lists the drafts instead: saved, not queued, nothing sent. Look there before writing a new draft so the same idea is not left twice.',
    inputSchema: z.object({
      limit: z.number().int().min(1).max(100).default(25),
      status: z.enum(POST_STATUSES).optional()
        .describe('Only posts in this state. draft is the drawer of unsent drafts; the rest are the queue and its history.'),
      tag: z.string().optional()
        .describe('Only posts carrying this tag, by its name. A name not in use is refused, not answered with nothing.')
    }),
    execute: async ({ limit, status, tag }, { abortSignal }) => {
      const qs = new URLSearchParams({ limit: String(limit ?? 25) });
      if (status) qs.set('status', status);
      if (tag) qs.set('tag', tag);
      return answer(await c.call('GET', `/v1/posts?${qs}`, { signal: abortSignal }));
    }
  }),

  cancelPost: (c: Client): Tool<PostIdInput, PostWharfResult> => tool({
    description: 'Pull a scheduled post out of the queue, or throw a draft away. A draft is removed outright, because nothing ever happened to it; '
      + 'a queued post keeps a cancelled receipt. Fails if it has already finished publishing.',
    inputSchema: z.object({ post_id: POST_ID }),
    execute: async ({ post_id }, { abortSignal }) =>
      answer(await c.call('DELETE', `/v1/posts/${enc(post_id)}`, { signal: abortSignal }))
  }),

  retryPost: (c: Client): Tool<PostIdInput, PostWharfResult> => tool({
    description: 'Send a post again to the networks where it failed or was taken down, and only those: every network that already has it is left alone, '
      + 'and it does not use another post from the month. '
      + 'Use this rather than creating the post again, which would publish a second copy to the accounts that already have it. '
      + 'With nothing failed it changes nothing and says so. It sends the same text and files, so when a network refused the post because of its files, '
      + 'a retry fails the same way: tell the person what the error says instead. Call explainError first.',
    inputSchema: z.object({ post_id: z.string().min(1).describe('The post id from getPost or listPosts') }),
    execute: async ({ post_id }, { abortSignal }) =>
      answer(await c.call('POST', `/v1/posts/${enc(post_id)}/retry`, { signal: abortSignal }))
  }),

  explainError: (c: Client): Tool<ExplainErrorInput, PostWharfResult> => tool({
    description: 'Explain a failed or stopped delivery in plain words and say what fixes it. Pass a post_id (every network on it), '
      + 'a delivery_id (one network), or an error code from a receipt with its platform. Each row has `explanation`, the sentence the '
      + 'PostWharf dashboard shows for it, and `action`: reconnect (a person signs in to that network again under Channels in the dashboard, then retryPost), '
      + 'change_files or shorten (the network refused these files or this text, so a retry fails the same way: tell the person), '
      + 'retry (retryPost), wait (PostWharf is already trying again; check getPost in a few minutes), '
      + 'billing (a person sorts out the plan in the dashboard), contact (the person emails hello@postwharf.com) or none. '
      + 'Tell the person the explanation, never the code. Use this before retryPost: retrying a sign-in that has expired fails the same way.'
      + RETRY_NOT_REPOST,
    inputSchema: z.object({
      post_id: z.string().optional(),
      delivery_id: z.string().optional(),
      code: z.string().optional().describe('An error code from a delivery, e.g. token_expired'),
      platform: z.string().optional().describe('The network the code came from, e.g. instagram')
    }),
    execute: async ({ post_id, delivery_id, code, platform }, { abortSignal }) => {
      const qs = new URLSearchParams();
      if (code) { qs.set('code', code); if (platform) qs.set('platform', platform); }
      else if (delivery_id) qs.set('delivery', delivery_id);
      else if (post_id) qs.set('post', post_id);
      else return answer(fail('nothing_to_explain', 'Pass a post_id, a delivery_id, or a code with its platform.'));
      return answer(await c.call('GET', `/v1/explain?${qs}`, { signal: abortSignal }));
    }
  }),

  getAnalytics: (c: Client): Tool<GetAnalyticsInput, PostWharfResult> => tool({
    description: 'What each network reported about the posts that went out: views, reach, likes, comments, shares and saves. '
      + 'by="network" (the default) gives one row per network, with an engagement rate where the network reports what it needs, '
      + 'posts and views by the day they went out, and a breakdown by post type; compare=true adds the same figures for the period before, to say what changed. '
      + 'by="post" gives one row per post with each network\'s own figures underneath, newest first or highest first on a figure. '
      + 'Never add figures across networks, here or in what you tell a person: the same post on two networks is two audiences and two counts. '
      + 'A figure that is absent or null was not reported by that network, which is not zero, and some networks report nothing at all (they are missing from `measures`). '
      + 'A post older than about 30 days is `settled`: its figures are the last ones read and will not change. '
      + 'tag narrows every figure to the posts carrying that tag, which is how a campaign\'s results are read: still per network, still never added together.',
    inputSchema: z.object({
      by: z.enum(['network', 'post']).default('network')
        .describe('network: one row per network. post: one row per post, each network underneath'),
      days: z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(365)]).default(30)
        .describe('The window: the last 7, 30, 90 or 365 days'),
      compare: z.boolean().default(false)
        .describe('By network only: also return the same figures for the period of the same length before this one'),
      sort: z.enum(['published', 'views', 'reach', 'likes', 'comments', 'shares', 'saves']).default('published')
        .describe('By post only: newest first, or highest first on a figure (a post is ranked by its best network)'),
      limit: z.number().int().min(1).max(200).default(25)
        .describe('By post only: how many posts. `total` in the answer says how many the range holds'),
      tag: z.string().optional()
        .describe('Only the posts carrying this tag, by name: a campaign\'s figures')
    }),
    execute: async (a, { abortSignal }) => {
      const by = a.by ?? 'network';
      /* Refused rather than dropped: an answer that quietly ignored compare
         would be read as one that had compared. */
      if (by === 'post' && a.compare)
        return answer(fail('compare_is_per_network',
          'Comparison is per network. Ask with by="network" and compare=true, then by="post" for the posts themselves.'));
      const qs = new URLSearchParams({ days: String(a.days ?? 30), by });
      if (by === 'network' && a.compare) qs.set('compare', 'previous');
      if (by === 'post') { qs.set('sort', a.sort ?? 'published'); qs.set('limit', String(a.limit ?? 25)); }
      if (a.tag) qs.set('tag', a.tag);
      return answer(await c.call('GET', `/v1/analytics?${qs}`, { signal: abortSignal }));
    }
  })
};

/* ---------------- what the package exports ---------------- */

/** Which workspace (brand) the key reaches, its plan and its time zone. `GET /v1/workspace` */
export const getWorkspace = (options?: PostWharfToolsOptions) => build.getWorkspace(createClient(options));
/** Every channel in the workspace, with whether it is connected. `GET /v1/channels` */
export const listChannels = (options?: PostWharfToolsOptions) => build.listChannels(createClient(options));
/** What each network accepts: shapes, file counts, text limits, settings. `GET /v1/post-options` + `GET /v1/platforms` */
export const describeNetworks = (options?: PostWharfToolsOptions) => build.describeNetworks(createClient(options));
/** Register a picture or video by public URL, with alt text. `POST /v1/media` */
export const registerMedia = (options?: PostWharfToolsOptions) => build.registerMedia(createClient(options));
/** Check a post per channel without creating it. `POST /v1/posts/validate` */
export const validatePost = (options?: PostWharfToolsOptions) => build.validatePost(createClient(options));
/** Publish now, schedule, or save a draft. `POST /v1/posts` */
export const createPost = (options?: PostWharfToolsOptions) => build.createPost(createClient(options));
/** One post and its delivery per network. `GET /v1/posts/:id` */
export const getPost = (options?: PostWharfToolsOptions) => build.getPost(createClient(options));
/** Recent, queued or draft posts. `GET /v1/posts` */
export const listPosts = (options?: PostWharfToolsOptions) => build.listPosts(createClient(options));
/** Cancel a queued post or discard a draft. `DELETE /v1/posts/:id` */
export const cancelPost = (options?: PostWharfToolsOptions) => build.cancelPost(createClient(options));
/** Resend a post to only the networks where it failed. `POST /v1/posts/:id/retry` */
export const retryPost = (options?: PostWharfToolsOptions) => build.retryPost(createClient(options));
/** Why a delivery did not go out, and what to do. `GET /v1/explain` */
export const explainError = (options?: PostWharfToolsOptions) => build.explainError(createClient(options));
/** What each network reported about the posts. `GET /v1/analytics` */
export const getAnalytics = (options?: PostWharfToolsOptions) => build.getAnalytics(createClient(options));

/**
 * Every PostWharf tool, keyed by name, for `tools: { ...postwharfTools() }`.
 * The key defaults to `process.env.POSTWHARF_API_KEY`; a missing key throws here.
 */
export function postwharfTools(options?: PostWharfToolsOptions) {
  const c = createClient(options);
  return {
    getWorkspace: build.getWorkspace(c),
    listChannels: build.listChannels(c),
    describeNetworks: build.describeNetworks(c),
    registerMedia: build.registerMedia(c),
    validatePost: build.validatePost(c),
    createPost: build.createPost(c),
    getPost: build.getPost(c),
    listPosts: build.listPosts(c),
    cancelPost: build.cancelPost(c),
    retryPost: build.retryPost(c),
    explainError: build.explainError(c),
    getAnalytics: build.getAnalytics(c)
  };
}
