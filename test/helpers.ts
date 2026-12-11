/* A stand-in for fetch: records every request a tool makes and answers from
   a script, so no test touches the network or needs a real key. */
import type { z } from 'zod';

export const BASE = 'https://api.example.test';
export const KEY = 'wf_test_0123456789';

export type Sent = {
  url: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  body: any;
};

type Reply = Response | ((sent: Sent) => Response | Promise<Response>);

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export function stubFetch(...replies: Reply[]) {
  const sent: Sent[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const u = new URL(url);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const one: Sent = {
      url,
      path: u.pathname + u.search,
      method: init?.method ?? 'GET',
      headers,
      body: init?.body == null ? undefined : JSON.parse(String(init.body))
    };
    sent.push(one);
    const r = replies.shift();
    if (!r) throw new Error(`unexpected request: ${one.method} ${one.path}`);
    return typeof r === 'function' ? r(one) : r;
  }) as typeof fetch;
  return { sent, restore: () => { globalThis.fetch = real; } };
}

/* Runs a tool the way the AI SDK does: the model's input is parsed by the
   tool's own schema (defaults filled in, bad input refused), then executed. */
export async function run(t: any, input: unknown) {
  const parsed = (t.inputSchema as z.ZodType).parse(input);
  return t.execute(parsed, { toolCallId: 'call-test', messages: [], context: {} });
}
