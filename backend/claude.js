import fs from 'node:fs/promises';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { TOOLS, runTool } from './tools.js';
import { missingCheckoutDetails } from './orderState.js';
import { describeLocalTime } from './pickup.js';

// Current recommended model; override with CLAUDE_MODEL in .env.
const DEFAULT_MODEL = 'claude-opus-5-5';
const MAX_TOKENS = 4096;
const EFFORT = 'low';
const REQUEST_TIMEOUT_MS = 30_000;
// Upper bound on Claude requests per chat message, so a tool loop can't run forever.
// Raised from 4: one message can now involve cart, suggestion, promotion and pickup tools.
const MAX_REQUESTS_PER_MESSAGE = 6;
// Models that accept server-side refusal fallbacks with the "default" routing.
const FALLBACK_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'];
const SYSTEM_PROMPT_PATH = path.join(process.cwd(), 'prompts', 'system-prompt.md');
const BUSINESS_PATH = path.join(process.cwd(), 'data', 'business.json');

// Reads ANTHROPIC_API_KEY from the environment.
const client = new Anthropic({ timeout: REQUEST_TIMEOUT_MS, maxRetries: 1 });

let systemPromptCache = null;

// Re-serializes JSON compactly, which also checks the file is valid.
async function readCompactJson(filePath) {
  return JSON.stringify(JSON.parse(await fs.readFile(filePath, 'utf8')));
}

// System prompt plus business details. Products come from the getCatalog tool.
// The files are read-only, so this is built once.
export async function buildSystemPrompt() {
  if (systemPromptCache === null) {
    const [instructions, business] = await Promise.all([
      fs.readFile(SYSTEM_PROMPT_PATH, 'utf8'),
      readCompactJson(BUSINESS_PATH),
    ]);
    systemPromptCache = `${instructions.trim()}\n\n<business>\n${business}\n</business>`;
  }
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
// The session's current order, so Claude knows what's already saved and asks only for
// what's missing. Rebuilt on every request because tools change it.
function orderStateBlock(order) {
  const now = describeLocalTime(new Date());
  const state = {
    currentShopTime: `${now.weekday} ${now.stamp}`,
    items: order.items.map(({ name, quantity, unitPrice, options }) => ({ name, quantity, unitPrice, options })),
    discount: order.discount.promotionId ? { name: order.discount.name, amount: order.discount.amount } : null,
    total: order.total,
    orderType: order.orderType,
    customerName: order.customer.name,
    pickupTime: order.pickup.time ?? (order.pickup.timeAnswered ? 'any time during opening hours' : null),
    missingBeforeCheckout: missingCheckoutDetails(order),
  };
  return { type: 'text', text: `<order_state>\n${JSON.stringify(state)}\n</order_state>` };
}

// Throws the SDK's typed errors (Anthropic.APIError subclasses) on API failures.
// order is the session's order state, which cart tools update.
export async function getChatReply(message, conversationHistory, order) {
  const model = process.env.CLAUDE_MODEL || DEFAULT_MODEL;
  const fallbackOptions = FALLBACK_MODELS.includes(model)
    ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }
    : {};

  // Tools and the system prompt are identical on every request, so they are cached.
  // The order state changes, so it goes after the cache breakpoint.
  const staticSystem = { type: 'text', text: await buildSystemPrompt(), cache_control: { type: 'ephemeral' } };
  const messages = buildMessages(conversationHistory, message);
  let response;

  // Tool-call loop: run requested tools, send results back, repeat until Claude answers.
  for (let request = 1; request <= MAX_REQUESTS_PER_MESSAGE; request += 1) {
    response = await client.beta.messages.create({
      model,
      max_tokens: MAX_TOKENS,
      system: [staticSystem, orderStateBlock(order)],
      tools: TOOLS,
      messages,
      output_config: { effort: EFFORT },
      ...fallbackOptions,
    });

    if (response.stop_reason !== 'tool_use') {
      break;
    }
    if (request === MAX_REQUESTS_PER_MESSAGE) {
      console.error('Tool loop stopped: request limit reached');
      return { status: 'empty', text: '' };
    }

    // Send back the full assistant content (thinking blocks included) unchanged.
    messages.push({ role: 'assistant', content: response.content });
    const toolUses = response.content.filter((block) => block.type === 'tool_use');
    const toolResults = await Promise.all(toolUses.map((toolUse) => runTool(toolUse, { order })));
    messages.push({ role: 'user', content: toolResults });
  }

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
