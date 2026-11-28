import fs from 'node:fs/promises';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { TOOLS, revalidatePickupTime, runTool } from './tools.js';
import { formatDeliveryAddress, missingCheckoutDetails } from './orderState.js';
import { describeLocalTime } from './pickup.js';
import { refreshOrderTotals } from './pricing.js';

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

// The session's current order, so Claude knows what's already saved and asks only for
// what's missing. Rebuilt on every request because tools change it. All money figures
// come from backend/pricing.js; Claude only reads them.
function orderStateBlock(order) {
  const now = describeLocalTime(new Date());
  const totals = order.totals;
  const state = {
    currentShopTime: `${now.weekday} ${now.stamp}`,
    items: order.items.map(({ name, quantity, unitPrice, options }) => ({ name, quantity, unitPrice, options })),
    totals: totals && {
      currency: totals.currency,
      subtotal: totals.subtotal,
      discount: totals.discount && { name: totals.discount.name, amount: totals.discount.amount },
      tax: totals.tax,
      taxRatePercent: totals.taxRatePercent,
      deliveryFee: totals.deliveryFee,
      total: totals.total,
      unavailableItems: totals.unavailableItems?.map(({ name, quantity }) => ({ name, quantity })) ?? [],
    },
    orderType: order.orderType,
    customerName: order.customer.name,
    ...(order.orderType === 'pickup' && {
      pickupTime: order.pickup.time ?? (order.pickup.timeAnswered ? 'any time during opening hours' : null),
    }),
    ...(order.orderType === 'delivery' && {
      phone: order.customer.phone,
      delivery: {
        street: order.delivery.street,
        apartmentOrUnit: order.delivery.unit ?? (order.delivery.unitAnswered ? 'none' : null),
        city: order.delivery.city,
        postalCode: order.delivery.postalCode,
        instructions: order.delivery.instructions ?? (order.delivery.instructionsAnswered ? 'none' : null),
        fullAddress: formatDeliveryAddress(order.delivery),
        addressConfirmed: order.delivery.addressConfirmed,
      },
    }),
    missingBeforeCheckout: missingCheckoutDetails(order),
  };
  return { type: 'text', text: `<order_state>\n${JSON.stringify(state)}\n</order_state>` };
}

// Returns { status: 'ok' | 'refusal' | 'truncated' | 'empty', text }.
// Throws the SDK's typed errors (Anthropic.APIError subclasses) on API failures.
// order is the session's order state, which cart tools update.
export async function getChatReply(message, conversationHistory, order) {
  // Each customer message is a new turn; address confirmation must come in a later turn
  // than the address change, so the customer has seen it read back.
  order.chatTurns += 1;
  // Start from fresh data: a saved pickup time may have passed, and catalog prices,
  // stock or promotions may have changed.
  await revalidatePickupTime(order);
  await refreshOrderTotals(order);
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
    // Run tools one at a time, in order, so a cart change can never interleave with the
    // confirmation gate. customerMessage is the customer's own words for this turn.
    const toolResults = [];
    for (const toolUse of toolUses) {
      toolResults.push(await runTool(toolUse, { order, customerMessage: message }));
    }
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
