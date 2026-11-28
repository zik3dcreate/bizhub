import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluatePromotion, percentOfCents, readActivePromotions, toCents } from './promotions.js';

// The only place order totals are calculated. Prices come from data/catalog.json,
// promotions from the active list, tax and delivery fee from data/pricing.json.
// Claude never calculates money; it only reads these results.

const CATALOG_PATH = path.join(process.cwd(), 'data', 'catalog.json');
const PRICING_PATH = path.join(process.cwd(), 'data', 'pricing.json');
const NO_DISCOUNT = { promotionId: null, amount: 0 };
const AVAILABLE_STATUSES = ['in_stock', 'low_stock'];

const readJson = async (filePath) => JSON.parse(await fs.readFile(filePath, 'utf8'));
const dollars = (cents) => cents / 100;

// Pure calculation, no side effects. Same inputs always give the same result.
// Returns totals in dollars plus any problems found (missing products, dropped promotion).
export function calculateOrderTotals(order, catalog, activePromotions, pricing) {
  // Only products that can be bought now are priced or count toward promotions.
  const productsById = new Map(
    catalog.products
      .filter((product) => AVAILABLE_STATUSES.includes(product.availability))
      .map((product) => [product.id, product]),
  );
  const problems = [];

  const lines = [];
  const unavailableItems = [];
  for (const item of order.items) {
    const product = productsById.get(item.productId);
    if (!product) {
      unavailableItems.push({ productId: item.productId, name: item.name, quantity: item.quantity, options: item.options });
      problems.push(`${item.name} is no longer available, so it isn't in the total. It must be removed before checkout.`);
      continue;
    }
    const unitCents = toCents(product.price);
    lines.push({ productId: product.id, name: product.name, quantity: item.quantity, unitCents, lineCents: unitCents * item.quantity });
  }
  const subtotalCents = lines.reduce((sum, line) => sum + line.lineCents, 0);

  // Re-check the applied promotion against the current cart and catalog prices.
  let discount = null;
  let discountCents = 0;
  if (order.discount.promotionId) {
    const promotion = activePromotions.find((entry) => entry.id === order.discount.promotionId);
    const check = promotion ? evaluatePromotion(promotion, order, productsById) : { eligible: false };
    if (check.eligible) {
      discountCents = check.amountCents;
      discount = { promotionId: promotion.id, name: promotion.name, amount: dollars(discountCents) };
    } else {
      problems.push(`${order.discount.name ?? 'The promotion'} no longer applies to this cart and was removed.`);
    }
  }

  // Tax applies to the items after the discount, not to the delivery fee.
  const taxableCents = Math.max(0, subtotalCents - discountCents);
  const taxCents = percentOfCents(taxableCents, pricing.taxRatePercent ?? 0);

  let deliveryFeeCents = 0;
  if (order.orderType === 'delivery') {
    const freeFrom = pricing.freeDeliveryMinimum;
    const qualifiesForFree = freeFrom !== null && freeFrom !== undefined && taxableCents >= toCents(freeFrom);
    deliveryFeeCents = qualifiesForFree ? 0 : toCents(pricing.deliveryFee ?? 0);
  }

  const totalCents = taxableCents + taxCents + deliveryFeeCents;
  return {
    totals: {
      currency: catalog.currency,
      lines: lines.map(({ productId, name, quantity, unitCents, lineCents }) => ({
        productId, name, quantity, unitPrice: dollars(unitCents), lineTotal: dollars(lineCents),
      })),
      subtotal: dollars(subtotalCents),
      discount,
      taxRatePercent: pricing.taxRatePercent ?? 0,
      tax: dollars(taxCents),
      deliveryFee: order.orderType === 'delivery' ? dollars(deliveryFeeCents) : null,
      total: dollars(totalCents),
      // Cart items that went out of stock or left the catalog. These block checkout.
      unavailableItems,
    },
    problems,
  };
}

// Loads current data, recalculates, and saves the result on the order. Item prices are
// refreshed from the catalog and an invalid promotion is removed. Returns any problems.
export async function refreshOrderTotals(order) {
  const [catalog, activePromotions, pricing] = await Promise.all([
    readJson(CATALOG_PATH),
    readActivePromotions(),
    readJson(PRICING_PATH),
  ]);
  const { totals, problems } = calculateOrderTotals(order, catalog, activePromotions, pricing);

  const pricesById = new Map(totals.lines.map((line) => [line.productId, line.unitPrice]));
  for (const item of order.items) {
    if (pricesById.has(item.productId)) item.unitPrice = pricesById.get(item.productId);
  }
  order.discount = totals.discount ? { ...totals.discount } : { ...NO_DISCOUNT };
  order.totals = totals;
  order.total = totals.total;
  order.updatedAt = new Date().toISOString();
  return problems;
}
