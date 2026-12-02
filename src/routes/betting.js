const express = require('express');
const router = express.Router();
const { asyncHandler } = require('../middleware');
const { resolveBetting } = require('../models/resolve');
const { getProvider } = require('../providers');
const { validationFailed } = require('../models/errors');
const { SERVICES } = require('../providers/contract');
const { validateIdFor } = require('../providers/ids');

// GET /betting/validate?bookmaker=SportyBet&customerId=123 -- shows the
// account holder's name before the customer pays.
router.get(
  '/validate',
  asyncHandler(async (req, res) => {
    const customerId = String(req.query.customerId ?? '').trim();
    const bookmaker = req.query.bookmaker;
    if (!customerId || !bookmaker) throw validationFailed('Bookmaker and account ID are required');

    const provider = await getProvider(SERVICES.BETTING);
    if (typeof provider.validateBetting !== 'function') {
      throw validationFailed(`${provider.name} cannot verify betting accounts`);
    }
    const { doc } = await resolveBetting(bookmaker);
    const result = await provider.validateBetting({
      customerId,
      serviceId: validateIdFor(provider.name, 'betting', doc),
    });
    res.status(result.valid ? 200 : 422).json({
      valid: Boolean(result.valid),
      message: result.message ?? null,
      customerName: result.data?.name ?? null,
      minimumAmount: result.data?.minimumAmount ?? null,
    });
  })
);

module.exports = router;
