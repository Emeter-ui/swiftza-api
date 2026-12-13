const { collection } = require('../services/mongo');
const { validationFailed } = require('./errors');

// Promo codes set a fixed price for chosen catalog plans. The price always
// comes from here, never from the request, and the code is checked again when
// the purchase is made, so a code cannot be stretched to another plan or used
// after it is switched off.
//
//   PROMOCODES { _id: 'TESTING-PROMO', active: true, service: 'data',
//                prices: { '<DATAPACKS _id>': 280 },
//                expiresAt?: Date, maxUses?: number, uses: number, note? }

const PROMOCODES = 'PROMOCODES';

const normalize = (code) => String(code ?? '').trim().toUpperCase();

async function find(code) {
  const id = normalize(code);
  if (!/^[A-Z0-9_-]{3,40}$/.test(id)) return null;
  return collection(PROMOCODES).findOne({ _id: id });
}

/**
 * The price a promo code gives for one plan, or a 422 that says why not.
 * Returns { code, price, listPrice, discount }.
 */
async function quote({ code, service, planId, listPrice }) {
  const promo = await find(code);
  if (!promo || promo.active === false) throw validationFailed('That promo code is not valid.');
  if (promo.expiresAt && new Date(promo.expiresAt) <= new Date()) throw validationFailed('That promo code has expired.');
  if (promo.maxUses != null && (promo.uses || 0) >= promo.maxUses) throw validationFailed('That promo code has been used up.');
  if (promo.service && promo.service !== service) throw validationFailed("That promo code doesn't apply to this purchase.");

  const price = Number(promo.prices?.[String(planId)]);
  if (!Number.isInteger(price) || price <= 0) throw validationFailed("That promo code doesn't apply to this plan.");
  // Never more than the normal price.
  const final = Math.min(price, listPrice);
  return { code: promo._id, price: final, listPrice, discount: listPrice - final };
}

// Counts a use. With a limit, the count is checked and raised in one step so
// two purchases cannot both take the last use.
async function claim(code) {
  const id = normalize(code);
  const res = await collection(PROMOCODES).updateOne(
    { _id: id, $or: [{ maxUses: null }, { maxUses: { $exists: false } }, { $expr: { $lt: [{ $ifNull: ['$uses', 0] }, '$maxUses'] } }] },
    { $inc: { uses: 1 }, $set: { lastUsedAt: new Date() } }
  );
  if (!res.modifiedCount) throw validationFailed('That promo code has been used up.');
}

async function release(code) {
  await collection(PROMOCODES).updateOne({ _id: normalize(code), uses: { $gt: 0 } }, { $inc: { uses: -1 } });
}

module.exports = { quote, claim, release, normalize, PROMOCODES };
