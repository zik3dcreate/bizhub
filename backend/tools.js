import fs from 'node:fs/promises';
import path from 'node:path';
import { formatDeliveryAddress, missingCheckoutDetails } from './orderState.js';
import { checkPickupTime, readBusiness } from './pickup.js';
import { evaluatePromotion, readActivePromotions } from './promotions.js';
import { refreshOrderTotals } from './pricing.js';
import { buildOrderSummary } from './orderSummary.js';
import { isExplicitConfirmation, saveConfirmedOrder, summaryFingerprint } from './checkout.js';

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
  {
    name: 'setDeliveryDetails',
    description:
      "Sets the order up for delivery and saves the customer's delivery details. Pass each value exactly as the customer gave it; use null for anything they didn't give, which leaves it unchanged. Never fill in or guess a value, such as a city from a postal code. Set noUnit to true only if the customer says there is no apartment or unit, and noInstructions to true only if they say they have no delivery instructions. Returns what is still missing before checkout.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        customerName: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Name for the delivery. null if not given now.' },
        phone: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Phone number. null if not given now.' },
        street: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Street address with house or building number, e.g. "42 Elm Street". null if not given now.' },
        unit: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Apartment, unit or suite. null if not given now.' },
        city: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'City or town. null if not given now.' },
        postalCode: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Postal or ZIP code. null if not given now.' },
        instructions: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Delivery instructions, e.g. "Leave at the side door". null if not given now.' },
        noUnit: { type: 'boolean', description: 'true only when the customer says there is no apartment or unit.' },
        noInstructions: { type: 'boolean', description: 'true only when the customer says they have no delivery instructions.' },
      },
      required: ['customerName', 'phone', 'street', 'unit', 'city', 'postalCode', 'instructions', 'noUnit', 'noInstructions'],
      additionalProperties: false,
    },
  },
  {
    name: 'confirmDeliveryAddress',
    description:
      "Records that the customer explicitly confirmed their delivery address. Call it only when the customer's latest message clearly says the address you read back is correct (for example \"yes, that's right\"). Never call it on your own, on an unclear reply, or in the same reply where you read the address back. Pass the address exactly as you read it back. If the customer corrects anything, save the correction with setDeliveryDetails instead and read the new address back.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'The full address exactly as read back to the customer.' },
      },
      required: ['address'],
      additionalProperties: false,
    },
  },
  {
    name: 'getOrderSummary',
    description:
      'Returns the complete order summary before checkout: items with quantities and customizations, fulfillment details, the applied promotion, and the calculated subtotal, tax, delivery fee and total. Includes summaryText, which must be shown to the customer exactly as written, and readyForCheckout with anything still missing.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'placeOrder',
    description:
      "Places and saves the order. Call it only when the customer's latest message explicitly confirms the final summary you showed in your previous reply, such as \"yes, place my order\". The server checks the customer's actual message and rejects anything ambiguous, so never call it on a maybe, a question, or a yes with changes. If it is rejected, follow the reason it gives. Returns the order number.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
];

// Rules for each delivery text field: [max length, extra check or null, error hint].
const DELIVERY_FIELD_RULES = {
  street: [120, (value) => /\p{L}/u.test(value) && /\d/.test(value), 'a street address with a house or building number'],
  unit: [20, null, 'an apartment or unit of up to 20 characters'],
  city: [60, (value) => /^[\p{L}][\p{L}\s.'-]*$/u.test(value), 'a city name'],
  postalCode: [12, (value) => /^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(value), 'a postal code of letters, numbers, spaces or hyphens'],
  instructions: [300, null, 'instructions of up to 300 characters'],
};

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

// Cart contents plus the money figures from backend/pricing.js. runTool rebuilds this
// after refreshOrderTotals, so the figures Claude sees are always freshly calculated.
function cartSummary(order, currency) {
  const totals = order.totals;
  return {
    currency: totals?.currency ?? currency,
    items: order.items.map(({ name, quantity, unitPrice, options }) => ({ name, quantity, unitPrice, options })),
    subtotal: totals?.subtotal ?? null,
    discount: totals?.discount ?? null,
    tax: totals?.tax ?? null,
    deliveryFee: totals?.deliveryFee ?? null,
    total: order.total,
  };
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
  if (existing && existing.quantity + quantity > MAX_QUANTITY_PER_ADD) {
    throw new ToolInputError(`Nothing was added. The cart already has ${existing.quantity} of this ${product.name}, and the most per item is ${MAX_QUANTITY_PER_ADD}.`);
  }
  if (existing) {
    existing.quantity += quantity;
  } else {
    order.items.push({ productId: product.id, name: product.name, unitPrice: product.price, quantity, options: resolved });
  }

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

  // If the change makes this item identical to another line, they will be combined;
  // check the combined quantity before changing anything.
  const finalQuantity = newQuantity ?? item.quantity;
  const duplicate = order.items.find((other) => other !== item && other.productId === item.productId && sameOptions(other.options, resolved));
  if (duplicate && duplicate.quantity + finalQuantity > MAX_QUANTITY_PER_ADD) {
    throw new ToolInputError(`Nothing was changed. That would combine with another ${product.name} line to make ${duplicate.quantity + finalQuantity}, and the most per item is ${MAX_QUANTITY_PER_ADD}.`);
  }

  const before = { quantity: item.quantity, options: { ...item.options } };
  item.options = resolved;
  item.quantity = finalQuantity;
  item.unitPrice = product.price;

  if (duplicate) {
    duplicate.quantity += item.quantity;
    order.items.splice(order.items.indexOf(item), 1);
  }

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

// Trims and collapses spaces; rejects control characters and angle brackets.
function cleanText(value, label, maxLength, extraCheck, hint) {
  const text = String(value).trim().replace(/\s+/g, ' ');
  const plain = !/[\p{Cc}<>]/u.test(text);
  if (text.length === 0 || text.length > maxLength || !plain || (extraCheck && !extraCheck(text))) {
    throw new ToolInputError(`That ${label} entry doesn't look right; it should be ${hint}. Nothing was saved. Ask the customer for it again.`);
  }
  return text;
}

// A phone number with 7 to 15 digits, allowing +, spaces, dots, hyphens and brackets.
function cleanPhone(value) {
  const text = String(value).trim().replace(/\s+/g, ' ');
  const digits = text.replace(/\D/g, '');
  if (!/^\+?[\d\s().-]+$/.test(text) || digits.length < 7 || digits.length > 15) {
    throw new ToolInputError("The phone number doesn't look right; it should have 7 to 15 digits. Nothing was saved. Ask the customer for it again.");
  }
  return text;
}

// Chooses delivery and saves the details given. null leaves a field unchanged.
async function setDeliveryDetails(input, { order }) {
  if (order.status !== 'draft') {
    throw new ToolInputError('This order can no longer be changed.');
  }
  const { customerName = null, phone = null, noUnit = false, noInstructions = false } = input;

  // Validate everything first, so nothing is saved if any value is wrong.
  const updates = {};
  if (customerName !== null) {
    updates.name = cleanText(customerName, 'name', MAX_NAME_LENGTH, null, `1 to ${MAX_NAME_LENGTH} characters of plain text`);
  }
  if (phone !== null) updates.phone = cleanPhone(phone);
  for (const [field, [maxLength, check, hint]] of Object.entries(DELIVERY_FIELD_RULES)) {
    if (input[field] !== null && input[field] !== undefined) {
      updates[field] = cleanText(input[field], field === 'postalCode' ? 'postal code' : field, maxLength, check, hint);
    }
  }

  order.orderType = 'delivery';
  if (updates.name) order.customer.name = updates.name;
  if (updates.phone) order.customer.phone = updates.phone;
  const { delivery } = order;
  const addressBefore = JSON.stringify([delivery.street, delivery.unit, delivery.unitAnswered, delivery.city, delivery.postalCode]);
  for (const field of ['street', 'city', 'postalCode']) {
    if (updates[field]) delivery[field] = updates[field];
  }
  if (updates.unit) Object.assign(delivery, { unit: updates.unit, unitAnswered: true });
  else if (noUnit) Object.assign(delivery, { unit: null, unitAnswered: true });
  if (updates.instructions) Object.assign(delivery, { instructions: updates.instructions, instructionsAnswered: true });
  else if (noInstructions) Object.assign(delivery, { instructions: null, instructionsAnswered: true });

  // Any change to the address needs a fresh confirmation from the customer.
  const addressAfter = JSON.stringify([delivery.street, delivery.unit, delivery.unitAnswered, delivery.city, delivery.postalCode]);
  if (addressAfter !== addressBefore) {
    delivery.addressConfirmed = false;
    delivery.addressChangedAtTurn = order.chatTurns;
  }
  order.customer.address = formatDeliveryAddress(delivery);
  order.updatedAt = new Date().toISOString();

  const addressToConfirm = delivery.addressConfirmed ? null : formatDeliveryAddress(delivery);
  return {
    status: 'saved',
    orderType: order.orderType,
    customerName: order.customer.name,
    phone: order.customer.phone,
    delivery: {
      street: delivery.street,
      unit: delivery.unit ?? (delivery.unitAnswered ? 'none' : null),
      city: delivery.city,
      postalCode: delivery.postalCode,
      instructions: delivery.instructions ?? (delivery.instructionsAnswered ? 'none' : null),
    },
    addressConfirmed: delivery.addressConfirmed,
    ...(addressToConfirm && {
      addressToConfirm,
      instruction: 'Read this address back to the customer exactly as written and ask them to confirm it or correct it. Do not confirm it yourself.',
    }),
    stillMissing: missingCheckoutDetails(order),
  };
}

// Records the customer's explicit confirmation of the delivery address. Only accepted
// in a later message than the last address change, so the customer has seen it read back,
// and only for the exact address currently saved.
async function confirmDeliveryAddress({ address }, { order }) {
  if (order.status !== 'draft') {
    throw new ToolInputError('This order can no longer be changed.');
  }
  const { delivery } = order;
  if (order.orderType !== 'delivery') {
    throw new ToolInputError('This is not a delivery order.');
  }
  const current = formatDeliveryAddress(delivery);
  if (!current) {
    throw new ToolInputError('The delivery address is not complete yet. Collect the missing parts first.');
  }
  if (delivery.addressConfirmed) {
    return { status: 'already_confirmed', address: current };
  }
  if (delivery.addressChangedAtTurn !== null && order.chatTurns <= delivery.addressChangedAtTurn) {
    throw new ToolInputError(`Not confirmed. The customer has not seen the address yet. Read it back exactly ("${current}") and wait for their reply.`);
  }
  if (String(address).trim() !== current) {
    throw new ToolInputError(`Not confirmed. The saved address is "${current}". Read that back to the customer and ask them to confirm it.`);
  }

  delivery.addressConfirmed = true;
  order.updatedAt = new Date().toISOString();
  return { status: 'confirmed', address: current, stillMissing: missingCheckoutDetails(order) };
}

// Read-only: recalculates totals in code, then builds the summary from saved order state.
// A saved pickup time can pass, or fall outside opening hours if they change, before
// checkout. Re-check it; if it's no longer valid, clear it so the customer is asked again.
// Returns a notice for Claude, or null when nothing changed.
export async function revalidatePickupTime(order) {
  if (order.status !== 'draft' || order.orderType !== 'pickup' || !order.pickup.time) return null;
  const problem = checkPickupTime(order.pickup.time, await readBusiness());
  if (!problem) return null;
  order.pickup = { time: null, timeAnswered: false };
  order.updatedAt = new Date().toISOString();
  return `The saved pickup time is no longer valid (${problem}) and was cleared. Ask the customer for a new pickup time, or whether they don't need one.`;
}

async function getOrderSummary(_input, { order }) {
  if (order.status !== 'draft') {
    throw new ToolInputError(`This order has already been placed (order number ${order.orderId}).`);
  }
  const pickupNotice = await revalidatePickupTime(order);
  if (pickupNotice) {
    throw new ToolInputError(`No summary yet. ${pickupNotice}`);
  }
  await refreshOrderTotals(order);
  const { text, ...summary } = await buildOrderSummary(order);

  // Remember that this exact final summary was shown in this turn. A different summary
  // starts a fresh record, so an earlier confirmation can't carry over to it.
  if (summary.readyForCheckout) {
    const fingerprint = summaryFingerprint(summary);
    const review = order.summaryReview;
    if (review.fingerprint !== fingerprint) {
      order.summaryReview = { fingerprint, shownAtTurns: [] };
    }
    if (!order.summaryReview.shownAtTurns.includes(order.chatTurns)) {
      order.summaryReview.shownAtTurns.push(order.chatTurns);
    }
  }

  return {
    ...summary,
    summaryText: text,
    instruction: summary.readyForCheckout
      ? 'Show summaryText to the customer exactly as written. Then ask them to reply "yes, place my order" to confirm, or tell you what to change. Do not place the order in this reply.'
      : 'Required details are missing (see missing). Collect them before showing the summary as final.',
  };
}

// The confirmation gate (see backend/checkout.js). Saves and finalizes the order only when
// every check passes; otherwise nothing is saved.
async function placeOrder(_input, { order, customerMessage }) {
  if (order.status !== 'draft') {
    throw new ToolInputError(`This order has already been placed (order number ${order.orderId}).`);
  }
  const pickupNotice = await revalidatePickupTime(order);
  if (pickupNotice) {
    throw new ToolInputError(`Not placed. ${pickupNotice}`);
  }
  await refreshOrderTotals(order);
  const { text, ...summary } = await buildOrderSummary(order);

  if (!summary.readyForCheckout) {
    throw new ToolInputError('Not placed. Required details are still missing; collect them first.');
  }
  const review = order.summaryReview;
  if (review.fingerprint !== summaryFingerprint(summary)) {
    throw new ToolInputError('Not placed. The order changed since the customer last saw the summary, or no final summary was shown. Call getOrderSummary, show it, and ask them to confirm.');
  }
  if (!review.shownAtTurns.includes(order.chatTurns - 1)) {
    throw new ToolInputError('Not placed. The customer must confirm in the message right after seeing the final summary. Show the summary again with getOrderSummary and ask them to confirm.');
  }
  if (!isExplicitConfirmation(customerMessage)) {
    throw new ToolInputError('Not placed. The customer\'s reply is not an explicit confirmation. Ask them to reply "yes, place my order" if everything in the summary is correct, or to tell you what to change.');
  }

  // Every check passed. Save the structured order; saveConfirmedOrder re-checks it too.
  const saved = await saveConfirmedOrder({
    summary,
    summaryText: text,
    confirmation: { message: customerMessage, receivedAt: new Date().toISOString() },
  });

  // Saved successfully, so finalize the session's order. It can no longer be changed.
  order.orderId = saved.orderId;
  order.confirmed = true;
  order.status = 'confirmed';
  order.updatedAt = saved.timestamp;
  return { status: 'placed', orderId: saved.orderId, total: saved.totals.total, currency: saved.totals.currency };
}

const TOOL_HANDLERS = {
  getCatalog,
  addItemToCart,
  modifyItem,
  removeItem,
  getRecommendations,
  applyPromotion,
  setPickupDetails,
  setDeliveryDetails,
  confirmDeliveryAddress,
  getOrderSummary,
  placeOrder,
};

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
    // Recalculate totals in code after every tool call. This also re-checks the promotion,
    // since any cart change can make it invalid.
    const problems = context?.order ? await refreshOrderTotals(context.order) : [];
    if (result.cart) {
      result.cart = cartSummary(context.order, result.cart.currency);
    }
    if (problems.length > 0) {
      result.totalsNotice = problems.join(' ');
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
