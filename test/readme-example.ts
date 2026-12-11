/* The README's examples, type-checked against the current AI SDK by
   `npm run typecheck`. Never run: they need a real model and a real key. */
import { generateText, gateway, isStepCount } from 'ai';
import { postwharfTools, listChannels, createPost } from '../dist/index.js';

export async function registryExample() {
  const { text } = await generateText({
    model: gateway('openai/gpt-5-mini'),
    prompt: 'Write a post announcing our spring sale for every connected channel and save it as a draft. Do not publish it.',
    tools: { ...postwharfTools() },
    stopWhen: isStepCount(5),
  });
  return text;
}

export async function someToolsExample() {
  const { text } = await generateText({
    model: gateway('openai/gpt-5-mini'),
    prompt: 'Which channels can I post to?',
    tools: { listChannels: listChannels(), createPost: createPost({ apiKey: process.env.ACME_POSTWHARF_KEY }) },
    stopWhen: isStepCount(3),
  });
  return text;
}

export async function approvalExample() {
  return generateText({
    model: gateway('openai/gpt-5-mini'),
    prompt: 'Post "Doors open at 9." to Instagram.',
    tools: postwharfTools(),
    toolApproval: { createPost: input => (input.draft ? 'not-applicable' : 'user-approval') },
    stopWhen: isStepCount(5),
  });
}
