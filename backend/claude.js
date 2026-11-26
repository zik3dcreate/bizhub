import fs from 'node:fs/promises';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';

// Current recommended model; override with CLAUDE_MODEL in .env.
const DEFAULT_MODEL = 'claude-opus-5-5';
const MAX_TOKENS = 4096;
const EFFORT = 'low';
const REQUEST_TIMEOUT_MS = 30_000;
// Models that accept server-side refusal fallbacks with the "default" routing.
const FALLBACK_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'];
const SYSTEM_PROMPT_PATH = path.join(process.cwd(), 'prompts', 'system-prompt.md');

// Reads ANTHROPIC_API_KEY from the environment.
const client = new Anthropic({ timeout: REQUEST_TIMEOUT_MS, maxRetries: 1 });

let systemPromptCache = null;

async function loadSystemPrompt() {
  systemPromptCache ??= (await fs.readFile(SYSTEM_PROMPT_PATH, 'utf8')).trim();
  return systemPromptCache;
}

// The conversation must start with a user turn, so drop any leading assistant turns.
function buildMessages(conversationHistory, message) {
  const firstUserIndex = conversationHistory.findIndex((item) => item.role === 'user');
  const history = firstUserIndex === -1 ? [] : conversationHistory.slice(firstUserIndex);
  return [
    ...history.map(({ role, content }) => ({ role, content })),
    { role: 'user', content: message },
  ];
}

function extractText(response) {
  return response.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim();
}

// Returns { status: 'ok' | 'refusal' | 'truncated' | 'empty', text }.
// Throws the SDK's typed errors (Anthropic.APIError subclasses) on API failures.
export async function getChatReply(message, conversationHistory) {
  const model = process.env.CLAUDE_MODEL || DEFAULT_MODEL;
  const fallbackOptions = FALLBACK_MODELS.includes(model)
    ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }
    : {};

  const response = await client.beta.messages.create({
    model,
    max_tokens: MAX_TOKENS,
    system: await loadSystemPrompt(),
    messages: buildMessages(conversationHistory, message),
    output_config: { effort: EFFORT },
    ...fallbackOptions,
  });

  if (response.stop_reason === 'refusal') {
    return { status: 'refusal', text: '' };
  }
  const text = extractText(response);
  if (!text) {
    return { status: 'empty', text: '' };
  }
  return { status: response.stop_reason === 'max_tokens' ? 'truncated' : 'ok', text };
}

export { Anthropic };
