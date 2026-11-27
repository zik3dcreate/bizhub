import fs from 'node:fs/promises';
import path from 'node:path';
import { recalculateTotal } from './orderState.js';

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
];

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
  return {
    currency,
    items: order.items.map(({ name, quantity, unitPrice, options }) => ({ name, quantity, unitPrice, options })),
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

const TOOL_HANDLERS = { getCatalog, addItemToCart, modifyItem };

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
    return toolResult(toolUse, JSON.stringify(result));
  } catch (error) {
    if (error instanceof ToolInputError) {
      return toolResult(toolUse, error.message, true);
    }
    console.error(`Tool ${toolUse.name} failed: ${error.constructor.name}`);
    return toolResult(toolUse, 'The tool failed. Tell the customer this is unavailable right now.', true);
  }
}
