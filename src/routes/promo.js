const express = require('express');
const router = express.Router();
const { asyncHandler } = require('../middleware');
const { getDataPlan } = require('../models/catalog');
const promo = require('../models/promo');
const { validationFailed } = require('../models/errors');

// POST /promo/check { code, service: 'data', planId } -- what the confirm
// screen shows before paying. The purchase checks the code again itself.
router.post('/check', asyncHandler(async (req, res) => {
  const { code, service = 'data', planId } = req.body || {};
  if (!String(code || '').trim()) throw validationFailed('Enter a promo code.');
  if (service !== 'data') throw validationFailed("That promo code doesn't apply to this purchase.");
  const plan = await getDataPlan({ docid: planId });
  const q = await promo.quote({ code, service, planId: plan.raw.docid ?? planId, listPrice: plan.price });
  res.json({ ...q, message: `Promo applied. You pay ₦${q.price.toLocaleString('en-NG')}.` });
}));

module.exports = router;
