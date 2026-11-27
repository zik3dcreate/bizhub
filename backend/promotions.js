import fs from 'node:fs/promises';
import path from 'node:path';

const PROMOTIONS_PATH = path.join(process.cwd(), 'data', 'promotions.json');
const DISCOUNT_TYPES = ['percent', 'fixed_amount'];

const roundCents = (amount) => Math.round(amount * 100) / 100;

// The only way promotions are loaded. Inactive promotions (anything without
// "active": true) are dropped here, before any code or Claude can see them.
export async function readActivePromotions() {
  const { promotions } = JSON.parse(await fs.readFile(PROMOTIONS_PATH, 'utf8'));
  return promotions.filter(
    (promotion) => promotion.active === true && DISCOUNT_TYPES.includes(promotion.discount?.type),
  );
}

// Dollars to whole cents, and a percentage applied to cents with half-up rounding.
// All money math uses integers so results are exact and repeatable.
export const toCents = (dollars) => Math.round(Number(dollars) * 100);
export function percentOfCents(cents, percent) {
  const basisPoints = Math.round(Number(percent) * 100);
  return Math.floor((cents * basisPoints + 5000) / 10000);
}

// Checks one promotion against the order using catalog prices. productsById maps catalog
// ids to products. Returns { eligible, amountCents, amount, reason }.
export function evaluatePromotion(promotion, order, productsById) {
  const { categories, productIds, minQuantity, minOrderTotal } = promotion.eligibility;
  const appliesToAll = categories.length === 0 && productIds.length === 0;
  const priced = order.items
    .map((item) => ({ item, product: productsById.get(item.productId) }))
    .filter(({ product }) => product);
  const qualifying = priced.filter(
    ({ item, product }) => appliesToAll || productIds.includes(item.productId) || categories.includes(product.category),
  );

  const lineCents = ({ item, product }) => toCents(product.price) * item.quantity;
  const qualifyingQuantity = qualifying.reduce((sum, { item }) => sum + item.quantity, 0);
  const qualifyingCents = qualifying.reduce((sum, line) => sum + lineCents(line), 0);
  const orderCents = priced.reduce((sum, line) => sum + lineCents(line), 0);
  const notEligible = (reason) => ({ eligible: false, amountCents: 0, amount: 0, reason });

  if (qualifyingQuantity === 0 || qualifyingQuantity < (minQuantity ?? 1)) {
    return notEligible(`Needs at least ${minQuantity ?? 1} qualifying item(s); the cart has ${qualifyingQuantity}.`);
  }
  if (minOrderTotal !== null && orderCents < toCents(minOrderTotal)) {
    return notEligible(`Needs an order subtotal of at least ${minOrderTotal}; the cart is ${roundCents(orderCents / 100)}.`);
  }

  const { type, value } = promotion.discount;
  const rawCents = type === 'percent' ? percentOfCents(qualifyingCents, value) : toCents(value);
  // Never discount more than the qualifying items cost.
  const amountCents = Math.min(rawCents, qualifyingCents);
  return { eligible: true, amountCents, amount: amountCents / 100, reason: null };
}
