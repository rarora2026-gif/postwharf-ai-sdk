/* The one way these tools reach PostWharf: a fetch against the REST API with
   the workspace key as a bearer token. Every tool is a thin call onto it, so
   the queue, the retries and the receipts all stay in the API. */

export const VERSION = '0.1.0';
export const DEFAULT_BASE_URL = 'https://api.postwharf.com';

export interface PostWharfToolsOptions {
  /** A PostWharf workspace key. Defaults to `process.env.POSTWHARF_API_KEY`. */
  apiKey?: string;
  /** The API to talk to. Defaults to `process.env.POSTWHARF_API_BASE`, then https://api.postwharf.com. */
  baseUrl?: string;
  /** A fetch implementation to use instead of the global one. */
  fetch?: typeof globalThis.fetch;
}

/** What a tool returns when PostWharf refuses a call or cannot be reached. */
export interface PostWharfError {
  /** The machine code, e.g. `unknown_channel` or `plan_limit_reached`. */
  error: string;
  /** What happened and what to do, in plain words for the model to pass on. */
  hint: string;
  [key: string]: unknown;
}

/** A tool's answer: the API's own JSON, or a `PostWharfError`. */
export type PostWharfResult = Record<string, any>;

/** One call's outcome: the API's JSON, or the refusal in words. */
export type Outcome = { ok: true; data: PostWharfResult } | { ok: false; error: PostWharfError };

export interface Client {
  call(method: string, path: string, init?: { body?: unknown; idempotencyKey?: string; signal?: AbortSignal }): Promise<Outcome>;
}

/** What a tool hands back to the model: the API's JSON, or `{ error, hint }`. */
export const answer = (o: Outcome): PostWharfResult => (o.ok ? o.data : o.error);
export const fail = (error: string, hint: string): Outcome => ({ ok: false, error: { error, hint } });

const env = (name: string): string | undefined => {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const v = proc?.env?.[name];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
};

export const MISSING_KEY =
  'PostWharf API key missing. Pass { apiKey } to the tool, or set POSTWHARF_API_KEY. '
  + 'Create a workspace key under API keys in the PostWharf dashboard (https://postwharf.com/app).';

/* Resolved once, when the tool is made, so a missing key is the developer's
   error at startup rather than the model's error in the middle of a run. */
export function createClient(options: PostWharfToolsOptions = {}): Client {
  const key = (options.apiKey ?? env('POSTWHARF_API_KEY') ?? '').trim();
  if (!key) throw new Error(MISSING_KEY);
  const base = (options.baseUrl ?? env('POSTWHARF_API_BASE') ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const doFetch = options.fetch ?? globalThis.fetch;
  if (typeof doFetch !== 'function')
    throw new Error('postwharf-ai-sdk needs fetch. Use Node 22 or later, or pass { fetch }.');

  return {
    async call(method, path, init = {}) {
      let res: Response;
      try {
        res = await doFetch(base + path, {
          method,
          headers: {
            Accept: 'application/json',
            ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            Authorization: `Bearer ${key}`,
            'User-Agent': `postwharf-ai-sdk/${VERSION}`,
            ...(init.idempotencyKey ? { 'Idempotency-Key': init.idempotencyKey } : {})
          },
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
          signal: init.signal
        });
      } catch (e: any) {
        /* A cancelled run is the caller's decision, not PostWharf's refusal. */
        if (e?.name === 'AbortError' || init.signal?.aborted) throw e;
        /* WHICH SIDE OF THE WIRE IT FAILED ON DECIDES WHETHER RETRYING IS SAFE.
           A name that does not resolve never sent anything. A socket that died
           after the body was written may have created the post, so telling the
           model to "try again" there publishes it twice. */
        const code = String(e?.cause?.code ?? e?.code ?? '');
        const neverLeft = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ERR_INVALID_URL'].includes(code);
        return neverLeft
          ? fail('unreachable', 'Could not reach PostWharf. Nothing was sent. Try the same call again in a moment.')
          : fail('connection_lost',
              'The connection to PostWharf dropped before it answered, so this may or may not have gone through. '
              + 'If it was a post, check listPosts before sending it again, because it may already be there. '
              + 'If it was sent with an idempotency_key, sending it again with the same key is safe.');
      }
      const text = await res.text();
      let json: any;
      let parsed = true;
      try { json = text ? JSON.parse(text) : {}; } catch { parsed = false; }
      const isObject = parsed && json !== null && typeof json === 'object' && !Array.isArray(json);
      if (res.ok) return { ok: true, data: isObject ? json : parsed ? { data: json } : { raw: text } };
      /* An error page from a proxy is not the API's answer: only its status is kept. */
      return { ok: false, error: refusal(res.status, isObject ? json : {}) };
    }
  };
}

/* ------------------------------------------------------------------------
   WHAT THE MODEL IS TOLD WHEN THE API REFUSES.

   The API's body is kept whole — the counts, the channel, the `over` list —
   and `hint` is always filled in. Where the API wrote a hint it is used, since
   the API writes it knowing the numbers; where it did not, the sentence the
   hosted MCP server uses for the same code is used instead. The HTTP status is
   left out on purpose: it is the one part of a refusal a model cannot act on,
   and a model that has it will relay "422" to a person.
   ------------------------------------------------------------------------ */

const FILE_REFUSALS = new Set([
  'too_many_images', 'too_many_videos', 'mixed_media_not_supported', 'image_too_large', 'media_not_supported'
]);

/* Six pictures to five networks is refused for the networks that cannot take
   six. The API's sentence says "send fewer files, or leave that network off",
   and both are the wrong move for an agent: one takes pictures away from the
   networks that could carry them, the other drops a network the person asked
   for. A per-channel override gives that one network files of its own. */
function fileFix(d: any): string {
  const rows: any[] = Array.isArray(d?.over) && d.over.length ? d.over : [d];
  const fixes = rows.filter(b => b?.channel).map(b => {
    const own = `overrides["${b.channel}"].media`;
    const limit = Number(b.limit ?? 0);
    if (b.error === 'too_many_images')
      return limit === 0
        ? `${b.platform}: make one video out of the pictures, register it with registerMedia, and send it as ${own}`
        : `${b.platform}: send the first ${limit} as ${own}, in the same order`;
    if (b.error === 'too_many_videos')
      return limit === 0
        ? `${b.platform}: send a still as ${own} instead, such as a frame taken from the video, or an empty list to send the text alone`
        : `${b.platform}: send ${limit === 1 ? 'one video' : `${limit} videos`} as ${own}`;
    if (b.error === 'mixed_media_not_supported')
      return `${b.platform}: send the pictures or the video as ${own}, not both`;
    if (b.error === 'image_too_large')
      return `${b.platform}: re-encode that picture under ${(limit / 1_000_000).toFixed(limit % 1_000_000 === 0 ? 0 : 1)} MB, register the smaller file, and send it as ${own}`;
    return `${b.platform}: send an empty list as ${own} and it goes out as text alone`;
  });
  return fixes.length
    ? ' Neither is needed: a channel can carry files of its own, and the rest of the post is untouched. '
      + fixes.join('; ') + '. Then tell the person what you changed.'
    : '';
}

function needsFileFix(d: any): string {
  const rows: any[] = Array.isArray(d?.over) && d.over.length ? d.over : [d];
  const fixes = rows.filter(b => b?.channel).map(b =>
    `${b.platform}: registerMedia ${b.needs ?? 'a file'} and send its id in media, `
    + `or as overrides["${b.channel}"].media for that channel alone`);
  return fixes.length
    ? ' To keep it on the post: ' + fixes.join('; ')
      + '. Only leave a channel out if the person agrees, and tell them which one.'
    : '';
}

/* A shape named on the whole post applies to every channel on it, so
   `carousel` for six pictures is refused the moment X or Bluesky is on the
   list. Per channel is the form that survives a mixed list. */
function shapeFix(d: any): string {
  const rows: any[] = Array.isArray(d?.unsupported) ? d.unsupported : [];
  const fixes = rows.filter(b => b?.channel && Array.isArray(b.allowed) && b.allowed.length)
    .map(b => `overrides["${b.channel}"].post_type to one of ${b.allowed.join(', ')}`);
  return fixes.length
    ? ' A shape set on the post applies to every channel on it, so when the channels are on different networks set it per channel instead: '
      + fixes.join('; ') + '.'
    : '';
}

export function hintFor(status: number, d: any): string {
  const code = String(d?.error ?? '');
  if (code === 'plan_limit_reached')
    return `This workspace has used ${d.used} of ${d.allowed} ${String(d.limit ?? 'posts').replace(/_/g, ' ')} on the ${d.plan} plan.`
      + ` Nothing was posted.${d.hint ? ' ' + d.hint : ' A person has to change the plan before this will go through.'}`;
  /* These name a server setting an operator still has to add. A model cannot
     add it and would pass the setting's name on, so the hint is replaced. */
  if (code.endsWith('_not_configured'))
    return 'That part of PostWharf is not switched on yet. Ask the person who runs it to finish the setup.';
  if (d?.hint && FILE_REFUSALS.has(code)) return String(d.hint) + fileFix(d);
  if (d?.hint && code === 'media_required') return String(d.hint) + needsFileFix(d);
  if (d?.hint && code === 'post_type_unsupported') return String(d.hint) + shapeFix(d);
  if (d?.hint && code === 'first_comment_unsupported')
    return String(d.hint) + (d.channel
      ? ` Set overrides["${d.channel}"].first_comment to an empty string, or leave it out for that channel.`
      : ' Leave first_comment out, or add a channel on a network describeNetworks marks takes_first_comment.');
  if (d?.hint && code === 'first_comment_needs_reconnect')
    return String(d.hint) + (d.channel
      ? ` Until a person reconnects it, set overrides["${d.channel}"].first_comment to an empty string, or leave first_comment out.`
      : ' Until a person reconnects it, leave first_comment out. listChannels says which channels take one (first_comment).');
  if (d?.hint) return String(d.hint);
  if (code === 'invalid_api_key' || status === 401)
    return 'The PostWharf workspace key this agent uses was not accepted. Nothing was sent. '
      + 'Whoever set up this agent has to give it a valid key, from API keys in the PostWharf dashboard.';
  if (code === 'not_a_member' || code === 'no_workspace')
    return 'That key does not reach this workspace. Nothing was sent.';
  if (code === 'rate_limited' || status === 429)
    return 'Too many requests just now. Nothing was sent. Wait a minute and try the same call again.';
  if (code === 'not_found' || (!code && status === 404))
    return 'Nothing here by that id. Call listPosts for current ids.';
  if (code === 'channels_required')
    return 'That post has no channels on it, so there is nowhere to send it. Call listChannels and pass channels.';
  if (code === 'text_or_media_required')
    return 'A post needs text or at least one file. Nothing was saved.';
  if (code === 'unknown_channel')
    return `No channel in this workspace has the id ${d.channel}. Call listChannels for the ids that exist.`;
  if (code === 'unknown_media')
    return `No file in this workspace has the id ${d.media}. Register it with registerMedia first.`;
  if (code === 'too_many_channels')
    return `A post takes at most ${d.allowed} channels and this one names ${d.given}. Send it in more than one post.`;
  if (code === 'too_many_media_per_post')
    return `A post takes at most ${d.allowed} files and this one attaches ${d.given}.`;
  if (code === 'too_many_media')
    return `This workspace is already holding ${d.allowed} files, which is the ceiling. A person has to delete some before more can be added.`;
  if (code === 'alt_too_long')
    return `That description is ${d.chars} characters and the limit is ${d.limit}. Shorten it.`;
  if (code === 'unknown_platform')
    return `PostWharf has no network called ${d.platform}. It supports: ${(d.supported ?? []).join(', ')}.`;
  /* A 5xx on a write is the one refusal where retrying can double-post: the
     request may have landed before it failed. */
  if (status >= 500)
    return 'PostWharf could not finish that. If it was a post, check listPosts before sending it again, because it may have gone through.';
  return code ? `That was refused: ${code.replace(/_/g, ' ')}.` : 'That request was refused.';
}

export function refusal(status: number, body: Record<string, any>): PostWharfError {
  const code = typeof body.error === 'string' && body.error
    ? body.error
    : status >= 500 ? 'server_error' : status === 404 ? 'not_found' : status === 401 ? 'invalid_api_key' : 'request_refused';
  return { ...body, error: code, hint: hintFor(status, { ...body, error: code }) };
}

/* An id is one path segment, so it is escaped: an id of "../channels/x" must
   not turn cancelPost into a different route. */
export const enc = (v: unknown) => encodeURIComponent(String(v ?? ''));
