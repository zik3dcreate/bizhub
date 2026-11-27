import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// The confirmation gate. An order is only saved when, all checked in code:
// 1. the order has every required detail,
// 2. the customer was shown the final summary in their previous chat turn,
// 3. nothing in the order changed since that summary was shown, and
// 4. the customer's own latest message, as received by the server, is an explicit "yes".
// Claude's opinion of the reply is never enough on its own.

const ORDERS_PATH = path.join(process.cwd(), 'data', 'orders.json');

// Whole-message patterns that count as explicit confirmation. Anything else, including
// "ok", "sure", "sounds good", questions, or a yes with extra conditions, is ambiguous.
const CONFIRM_CORE = [
  'yes', 'yeah', 'yep',
  'confirm', 'confirmed', 'i confirm',
  'confirm order', 'confirm the order', 'confirm my order',
  'place order', 'place the order', 'place my order',
  'go ahead', 'go ahead and place the order', 'go ahead and place my order',
  'yes confirm', 'yes i confirm', 'yes confirm the order', 'yes confirm my order',
  'yes place the order', 'yes place my order', 'yes go ahead',
  'yes thats correct', 'yes that is correct', 'yes thats right', 'yes that is right',
  'yes everything is correct', 'yes everything looks correct',
  'yes please place the order', 'yes please place my order', 'yes please confirm',
];
const CONFIRM_PATTERN = new RegExp(
  `^(?:${CONFIRM_CORE.join('|')})(?: please)?(?: thanks| thank you)?$`,
);

// Lowercases, turns curly apostrophes and punctuation into spaces, and drops apostrophes,
// so "Yes, place my order!" becomes "yes place my order".
function normalize(text) {
  return String(text)
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[.,!]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// True only for a short, unconditional yes. Questions are never confirmations.
export function isExplicitConfirmation(message) {
  if (typeof message !== 'string' || message.length > 80 || message.includes('?')) return false;
  return CONFIRM_PATTERN.test(normalize(message));
}

// Everything the customer agrees to, as one comparable string. If any of it changes,
// the summary must be shown and confirmed again.
export function summaryFingerprint(summary) {
  const { items, fulfillment, promotion, totals } = summary;
  return JSON.stringify({ items, fulfillment, promotion, totals });
}

// Appends the order to data/orders.json (development-only storage). Writes are queued
// so two orders saved at once can't overwrite each other within this server process.
let writeQueue = Promise.resolve();
export function saveOrder(record) {
  const write = writeQueue.then(async () => {
    const orders = JSON.parse(await fs.readFile(ORDERS_PATH, 'utf8'));
    orders.push(record);
    await fs.writeFile(ORDERS_PATH, `${JSON.stringify(orders, null, 2)}\n`);
  });
  writeQueue = write.catch(() => {});
  return write;
}

// e.g. "BA-20261128-3F9A1C", using the shop's local date.
export function newOrderId(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  return `BA-${date}-${randomUUID().slice(0, 6).toUpperCase()}`;
}
