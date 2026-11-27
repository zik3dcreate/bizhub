import fs from 'node:fs/promises';
import path from 'node:path';
import { missingCheckoutDetails, recalculateTotal } from './orderState.js';
import { checkPickupTime, readBusiness } from './pickup.js';
import { evaluatePromotion, readActivePromotions } from './promotions.js';

const CATALOG_PATH = path.join(process.cwd(), 'data', 'catalog.json');
// Items a customer can buy now. "out_of_stock" items are left out.
const AVAILABLE_STATUSES = ['in_stock', 'low_stock'];
const MAX_QUANTITY_PER_ADD = 10;

// Tool definitions sent to Claude.
export const TOOLS = [
  {
    name: 'getCatalog',
    description:
      'Returns every product the shop currently has available, with its id, name, category, description, price, options, specifications and availability (in_stock or low_stock). Prices are in the returned currency. Call this before answering any question about products, prices, options or stock.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'addItemToCart',
    description:
      "Adds a product to the customer's cart. Use only when the customer has clearly asked to add or buy something. Use the product id from getCatalog. Pass only option values the customer actually chose; never pick one for them. If the result has status \"needs_options\", ask the customer to choose from the listed choices, then call again with their answers. Returns the updated cart.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        productId: { type: 'string', description: 'Product id from getCatalog, e.g. "classic-hoodie".' },
        quantity: { type: 'integer', description: `How many to add, from 1 to ${MAX_QUANTITY_PER_ADD}.` },
        options: {
          type: 'array',
          description: 'Options the customer chose, e.g. [{"name": "size", "value": "M"}]. Empty if none were chosen.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              value: { type: 'string' },
            },
            required: ['name', 'value'],
            additionalProperties: false,
          },
        },
      },
      required: ['productId', 'quantity', 'options'],
      additionalProperties: false,
    },
  },
  {
    name: 'modifyItem',
    description:
      "Changes the quantity and/or options (such as size or color) of an item already in the customer's cart. Identify the item by productId; if the cart has that product with different options, also pass currentOptions to say which one. Pass only changes the customer asked for. If the result has status \"needs_clarification\", ask the customer which item they mean. Cannot remove items. Returns the updated cart.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        productId: { type: 'string', description: 'Product id of the cart item, e.g. "classic-hoodie".' },
        currentOptions: {
          type: 'array',
          description: 'Current options of the item to change, used only to tell apart several lines of the same product. Empty if not needed.',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, value: { type: 'string' } },
            required: ['name', 'value'],
            additionalProperties: false,
          },
        },
        newQuantity: {
          anyOf: [{ type: 'integer' }, { type: 'null' }],
          description: `New total quantity for this item, from 1 to ${MAX_QUANTITY_PER_ADD}. null to leave it unchanged.`,
        },
        newOptions: {
          type: 'array',
          description: 'Options to change, e.g. [{"name": "size", "value": "L"}]. Empty to leave options unchanged.',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, value: { type: 'string' } },
            required: ['name', 'value'],
            additionalProperties: false,
          },
        },
      },
      required: ['productId', 'currentOptions', 'newQuantity', 'newOptions'],
      additionalProperties: false,
    },
  },
  {
    name: 'removeItem',
    description:
      "Removes an item from the customer's cart, or reduces its quantity. Identify the item by productId; if the cart has that product with different options, also pass currentOptions to say which one. Pass quantity to remove only that many, or null to remove the item entirely. If the result has status \"needs_clarification\", ask the customer which item they mean. Returns the updated cart.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        productId: { type: 'string', description: 'Product id of the cart item, e.g. "classic-hoodie".' },
        currentOptions: {
          type: 'array',
          description: 'Current options of the item, used only to tell apart several lines of the same product. Empty if not needed.',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, value: { type: 'string' } },
            required: ['name', 'value'],
            additionalProperties: false,
          },
        },
        quantity: {
          anyOf: [{ type: 'integer' }, { type: 'null' }],
          description: 'How many to remove. null removes the whole item.',
        },
      },
      required: ['productId', 'currentOptions', 'quantity'],
      additionalProperties: false,
    },
  },
  {
    name: 'getRecommendations',
    description:
      "Suggests up to 2 available catalog products that go well with the customer's current cart. Each product is only ever suggested once per session, so a suggestion the customer declined will not come back. Returns an empty list when there is nothing new to suggest; then suggest nothing.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'applyPromotion',
    description:
      "Checks or applies the shop's promotions. With promotionId null, returns the promotions the current cart qualifies for (nothing is applied). With a promotionId from that list, applies it to the cart, replacing any promotion already applied; only one promotion applies at a time. Any other id or code the customer gives is not a valid promotion and will be rejected. Returns the updated cart.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        promotionId: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Promotion id to apply, exactly as returned by this tool. null to list eligible promotions.',
        },
      },
      required: ['promotionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'setPickupDetails',
    description:
      "Sets the order up for in-store pickup and saves the customer's pickup details. Pass only what the customer has just told you; use null for anything they didn't give, which leaves it unchanged. Set noPickupTimeNeeded to true when the customer says they don't need a specific pickup time. Returns what is still missing before checkout.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        customerName: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Name for the pickup, exactly as the customer gave it. null if not given now.',
        },
        pickupTime: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Pickup date and 24-hour time in shop-local time, formatted YYYY-MM-DDTHH:MM (for example 2026-11-28T14:30). Work it out from the current date in <order_state>. null if not given now.',
        },
        noPickupTimeNeeded: {
          type: 'boolean',
          description: 'true only when the customer says they do not need a specific pickup time.',
        },
      },
      required: ['customerName', 'pickupTime', 'noPickupTimeNeeded'],
      additionalProperties: false,
    },
  },
];

const MAX_NAME_LENGTH = 80;

const MAX_RECOMMENDATIONS = 2;
// Which categories pair well with each category, best match first.
const RELATED_CATEGORIES = {
  Clothing: ['Accessories', 'Clothing'],
  Accessories: ['Clothing', 'Accessories'],
  Kitchen: ['Kitchen', 'Desk'],
  Desk: ['Desk', 'Kitchen'],
  Home: ['Home', 'Kitchen'],
};

// Thrown for bad tool input; the message is sent back to Claude.
class ToolInputError extends Error {}

async function readCatalog() {
  return JSON.parse(await fs.readFile(CATALOG_PATH, 'utf8'));
}

function findCaseInsensitive(values, wanted) {
  const target = String(wanted).trim().toLowerCase();
  return values.find((value) => value.toLowerCase() === target);
}

async function getCatalog() {
  const catalog = await readCatalog();
  const products = catalog.products.filter((product) =>
    AVAILABLE_STATUSES.includes(product.availability),
  );
  return { currency: catalog.currency, products };
}

// Matches chosen options to the catalog. Options with one possible value are filled in;
// options with several values must be chosen by the customer.
function resolveOptions(product, chosenOptions) {
  const optionNames = Object.keys(product.options);
  const resolved = {};

  for (const { name, value } of chosenOptions) {
    const optionName = findCaseInsensitive(optionNames, name);
    if (!optionName) {
      throw new ToolInputError(`${product.name} has no option "${name}". Its options are: ${optionNames.join(', ') || 'none'}.`);
    }
    const optionValue = findCaseInsensitive(product.options[optionName], value);
    if (!optionValue) {
      throw new ToolInputError(`"${value}" is not a valid ${optionName} for ${product.name}. Choices: ${product.options[optionName].join(', ')}.`);
    }
    resolved[optionName] = optionValue;
  }

  const missing = [];
  for (const optionName of optionNames) {
    if (resolved[optionName]) continue;
    const choices = product.options[optionName];
    if (choices.length === 1) {
      resolved[optionName] = choices[0];
    } else {
      missing.push({ name: optionName, choices });
    }
  }
  return { resolved, missing };
}

function sameOptions(a, b) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function cartSummary(order, currency) {
  const subtotal = order.items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const { promotionId, name, amount } = order.discount;
  return {
    currency,
    items: order.items.map(({ name: itemName, quantity, unitPrice, options }) => ({ name: itemName, quantity, unitPrice, options })),
    subtotal: Math.round(subtotal * 100) / 100,
    discount: promotionId ? { promotionId, name, amount } : null,
    total: order.total,
  };
}

const NO_DISCOUNT = { promotionId: null, amount: 0 };

// Re-checks the applied promotion against the current cart. Removes it if it is no
// longer active or eligible, otherwise updates the amount. Returns the removed name, if any.
async function refreshAppliedPromotion(order) {
  const { promotionId, name } = order.discount;
  if (!promotionId) return null;

  const [promotions, catalog] = await Promise.all([readActivePromotions(), readCatalog()]);
  const promotion = promotions.find((entry) => entry.id === promotionId);
  const productsById = new Map(catalog.products.map((product) => [product.id, product]));
  const check = promotion ? evaluatePromotion(promotion, order, productsById) : { eligible: false };

  if (check.eligible) {
    order.discount = { promotionId, name: promotion.name, amount: check.amount };
    recalculateTotal(order);
    return null;
  }
  order.discount = { ...NO_DISCOUNT };
  recalculateTotal(order);
  return name;
}

async function addItemToCart({ productId, quantity, options = [] }, { order }) {
  if (order.status !== 'draft') {
    throw new ToolInputError('This order can no longer be changed.');
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY_PER_ADD) {
    throw new ToolInputError(`Quantity must be a whole number from 1 to ${MAX_QUANTITY_PER_ADD}.`);
  }

  const catalog = await readCatalog();
  const product = catalog.products.find((item) => item.id === productId);
  if (!product) {
    throw new ToolInputError(`No product with id "${productId}". Use an id from getCatalog.`);
  }
  if (!AVAILABLE_STATUSES.includes(product.availability)) {
    throw new ToolInputError(`${product.name} is not currently available.`);
  }

  const { resolved, missing } = resolveOptions(product, options);
  if (missing.length > 0) {
    return {
      status: 'needs_options',
      product: product.name,
      missing,
      instruction: 'Nothing was added. Ask the customer to choose these options; do not choose for them.',
    };
  }

  const existing = order.items.find((item) => item.productId === product.id && sameOptions(item.options, resolved));
  if (existing) {
    existing.quantity += quantity;
  } else {
    order.items.push({ productId: product.id, name: product.name, unitPrice: product.price, quantity, options: resolved });
  }
  recalculateTotal(order);

  return {
    status: 'added',
    added: { name: product.name, quantity, options: resolved },
    cart: cartSummary(order, catalog.currency),
  };
}

// True when every given { name, value } matches the item's options (ignoring case).
function matchesOptions(item, givenOptions) {
  return givenOptions.every(({ name, value }) => {
    const optionName = findCaseInsensitive(Object.keys(item.options), name);
    return optionName && item.options[optionName].toLowerCase() === String(value).trim().toLowerCase();
  });
}

async function modifyItem({ productId, currentOptions = [], newQuantity = null, newOptions = [] }, { order }) {
  if (order.status !== 'draft') {
    throw new ToolInputError('This order can no longer be changed.');
  }
  if (newQuantity === null && newOptions.length === 0) {
    throw new ToolInputError('No change given. Pass a newQuantity, newOptions, or both.');
  }
  if (newQuantity !== null && (!Number.isInteger(newQuantity) || newQuantity < 1 || newQuantity > MAX_QUANTITY_PER_ADD)) {
    throw new ToolInputError(`Quantity must be a whole number from 1 to ${MAX_QUANTITY_PER_ADD}. Removing items is not available.`);
  }

  const matches = order.items.filter((item) => item.productId === productId && matchesOptions(item, currentOptions));
  if (matches.length === 0) {
    throw new ToolInputError(`No matching "${productId}" item is in the cart.`);
  }
  if (matches.length > 1) {
    return {
      status: 'needs_clarification',
      instruction: 'Nothing was changed. Ask the customer which of these items they mean, then call again with currentOptions.',
      matchingItems: matches.map(({ name, quantity, options }) => ({ name, quantity, options })),
    };
  }

  const item = matches[0];
  const catalog = await readCatalog();
  const product = catalog.products.find((entry) => entry.id === productId);
  if (!product || !AVAILABLE_STATUSES.includes(product.availability)) {
    throw new ToolInputError(`${item.name} is not currently available, so it can't be changed.`);
  }

  // Current options with the requested changes applied, checked against the catalog.
  const changedNames = newOptions.map(({ name }) => String(name).trim().toLowerCase());
  const keptOptions = Object.entries(item.options)
    .filter(([name]) => !changedNames.includes(name.toLowerCase()))
    .map(([name, value]) => ({ name, value }));
  const { resolved } = resolveOptions(product, [...keptOptions, ...newOptions]);

  const before = { quantity: item.quantity, options: { ...item.options } };
  item.options = resolved;
  item.quantity = newQuantity ?? item.quantity;
  item.unitPrice = product.price;

  // If the change makes this item identical to another line, combine them.
  const duplicate = order.items.find((other) => other !== item && other.productId === item.productId && sameOptions(other.options, item.options));
  if (duplicate) {
    duplicate.quantity += item.quantity;
    order.items.splice(order.items.indexOf(item), 1);
  }
  recalculateTotal(order);

  return {
    status: 'modified',
    item: product.name,
    before,
    after: { quantity: (duplicate ?? item).quantity, options: resolved },
    combinedWithExistingLine: Boolean(duplicate),
    cart: cartSummary(order, catalog.currency),
  };
}

async function removeItem({ productId, currentOptions = [], quantity = null }, { order }) {
  if (order.status !== 'draft') {
    throw new ToolInputError('This order can no longer be changed.');
  }
  if (quantity !== null && (!Number.isInteger(quantity) || quantity < 1)) {
    throw new ToolInputError('Quantity to remove must be a whole number of 1 or more, or null to remove the whole item.');
  }

  const matches = order.items.filter((item) => item.productId === productId && matchesOptions(item, currentOptions));
  if (matches.length === 0) {
    throw new ToolInputError(`No matching "${productId}" item is in the cart.`);
  }
  if (matches.length > 1) {
    return {
      status: 'needs_clarification',
      instruction: 'Nothing was removed. Ask the customer which of these items they mean, then call again with currentOptions.',
      matchingItems: matches.map(({ name, quantity: qty, options }) => ({ name, quantity: qty, options })),
    };
  }

  const item = matches[0];
  const removedQuantity = quantity === null ? item.quantity : Math.min(quantity, item.quantity);
  const removedEntirely = removedQuantity === item.quantity;
  if (removedEntirely) {
    order.items.splice(order.items.indexOf(item), 1);
  } else {
    item.quantity -= removedQuantity;
  }
  recalculateTotal(order);

  const { currency } = await readCatalog();
  return {
    status: removedEntirely ? 'removed' : 'reduced',
    item: item.name,
    options: item.options,
    removedQuantity,
    remainingQuantity: removedEntirely ? 0 : item.quantity,
    cart: cartSummary(order, currency),
  };
}

// Picks real, available catalog products related to the cart's categories,
// skipping anything already in the cart or suggested before in this session.
async function getRecommendations(_input, { order }) {
  if (order.items.length === 0) {
    return { recommendations: [], reason: 'The cart is empty.' };
  }

  const catalog = await readCatalog();
  const productsById = new Map(catalog.products.map((product) => [product.id, product]));
  const cartIds = new Set(order.items.map((item) => item.productId));
  const excluded = new Set([...cartIds, ...order.suggestedProductIds]);

  // Related categories in order of relevance, starting from the most recently added item.
  const categoryRank = [];
  for (const item of [...order.items].reverse()) {
    const category = productsById.get(item.productId)?.category;
    for (const related of RELATED_CATEGORIES[category] ?? [category]) {
      if (related && !categoryRank.includes(related)) categoryRank.push(related);
    }
  }

  const candidates = catalog.products.filter(
    (product) =>
      AVAILABLE_STATUSES.includes(product.availability) &&
      !excluded.has(product.id) &&
      categoryRank.includes(product.category),
  );
  candidates.sort((a, b) => categoryRank.indexOf(a.category) - categoryRank.indexOf(b.category));
  const picks = candidates.slice(0, MAX_RECOMMENDATIONS);

  order.suggestedProductIds.push(...picks.map((product) => product.id));

  return {
    currency: catalog.currency,
    recommendations: picks.map(({ id, name, category, description, price, options, availability }) => ({
      id, name, category, description, price, options, availability,
    })),
  };
}

// Lists eligible active promotions, or applies one. Unknown, inactive and ineligible
// promotions are all rejected; customer-supplied codes are never accepted on their own.
async function applyPromotion({ promotionId = null }, { order }) {
  const [promotions, catalog] = await Promise.all([readActivePromotions(), readCatalog()]);
  const productsById = new Map(catalog.products.map((product) => [product.id, product]));

  if (promotionId === null) {
    const eligible = promotions
      .map((promotion) => ({ promotion, check: evaluatePromotion(promotion, order, productsById) }))
      .filter(({ check }) => check.eligible)
      .map(({ promotion, check }) => ({ promotionId: promotion.id, name: promotion.name, rule: promotion.rule, discountAmount: check.amount }));
    return {
      currency: catalog.currency,
      eligiblePromotions: eligible,
      applied: order.discount.promotionId ? { promotionId: order.discount.promotionId, name: order.discount.name } : null,
    };
  }

  if (order.status !== 'draft') {
    throw new ToolInputError('This order can no longer be changed.');
  }
  // The same answer for unknown and inactive ids, so inactive promotions are never revealed.
  const promotion = promotions.find((entry) => entry.id === String(promotionId).trim());
  if (!promotion) {
    throw new ToolInputError(`"${promotionId}" is not a valid promotion or code. Do not apply any discount for it.`);
  }
  const check = evaluatePromotion(promotion, order, productsById);
  if (!check.eligible) {
    throw new ToolInputError(`The cart doesn't qualify for ${promotion.name} yet. ${check.reason}`);
  }

  const replaced = order.discount.promotionId && order.discount.promotionId !== promotion.id ? order.discount.name : null;
  order.discount = { promotionId: promotion.id, name: promotion.name, amount: check.amount };
  recalculateTotal(order);
  return {
    status: 'applied',
    promotion: { promotionId: promotion.id, name: promotion.name, rule: promotion.rule, discountAmount: check.amount },
    replaced,
    cart: cartSummary(order, catalog.currency),
  };
}

// Chooses pickup and saves the name and optional pickup time. null leaves a field unchanged.
async function setPickupDetails({ customerName = null, pickupTime = null, noPickupTimeNeeded = false }, { order }) {
  if (order.status !== 'draft') {
    throw new ToolInputError('This order can no longer be changed.');
  }

  let name = null;
  if (customerName !== null) {
    name = String(customerName).trim().replace(/\s+/g, ' ');
    if (name.length === 0 || name.length > MAX_NAME_LENGTH || /[\p{Cc}<>]/u.test(name)) {
      throw new ToolInputError(`The name must be 1 to ${MAX_NAME_LENGTH} characters of plain text. Ask the customer for it again.`);
    }
  }

  let time = null;
  if (pickupTime !== null) {
    const business = await readBusiness();
    const problem = checkPickupTime(String(pickupTime).trim(), business);
    if (problem) {
      throw new ToolInputError(`${problem} Nothing was saved. Ask the customer for a different time.`);
    }
    time = String(pickupTime).trim();
  }

  // Validation passed for everything given, so save it all together.
  order.orderType = 'pickup';
  if (name !== null) order.customer.name = name;
  if (time !== null) {
    order.pickup = { time, timeAnswered: true };
  } else if (noPickupTimeNeeded) {
    order.pickup = { time: null, timeAnswered: true };
  }
  order.updatedAt = new Date().toISOString();

  return {
    status: 'saved',
    orderType: order.orderType,
    customerName: order.customer.name,
    pickupTime: order.pickup.time ?? (order.pickup.timeAnswered ? 'any time during opening hours' : null),
    stillMissing: missingCheckoutDetails(order),
  };
}

const TOOL_HANDLERS = { getCatalog, addItemToCart, modifyItem, removeItem, getRecommendations, applyPromotion, setPickupDetails };

function toolResult(toolUse, content, isError = false) {
  return { type: 'tool_result', tool_use_id: toolUse.id, content, ...(isError && { is_error: true }) };
}

// Runs one tool call and returns a tool_result block for the next request.
// context.order is the session's order state.
export async function runTool(toolUse, context) {
  const handler = TOOL_HANDLERS[toolUse.name];
  if (!handler) {
    return toolResult(toolUse, `Unknown tool: ${toolUse.name}`, true);
  }
  try {
    const result = await handler(toolUse.input, context);
    // Any cart change can make an applied promotion invalid, so re-check it every time.
    const removedPromotion = context?.order ? await refreshAppliedPromotion(context.order) : null;
    if (result.cart) {
      result.cart = cartSummary(context.order, result.cart.currency);
    }
    if (removedPromotion) {
      result.promotionRemoved = `${removedPromotion} no longer applies to this cart and was removed.`;
    }
    return toolResult(toolUse, JSON.stringify(result));
  } catch (error) {
    if (error instanceof ToolInputError) {
      return toolResult(toolUse, error.message, true);
    }
    console.error(`Tool ${toolUse.name} failed: ${error.constructor.name}`);
    return toolResult(toolUse, 'The tool failed. Tell the customer this is unavailable right now.', true);
  }
}
