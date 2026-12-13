const express = require('express');
const router = express.Router();
const { collection } = require('../../services/mongo');
const { asyncHandler } = require('../../middleware');
const { request, OK, FAILED } = require('../../models/http');
const { paystack } = require('../../config/env');
const funding = require('../../models/funding');
const feeRepo = require('../../repositories/fees');
const guestOrders = require('../../models/guest-orders');
const audit = require('../../models/audit');
const { validationFailed, providerUnavailable } = require('../../models/errors');
const logger = require('../../services/logger');

// Wallet top-ups only reach the wallet when the Paystack webhook or the app's
// own check after the popup sees them. If both miss (webhook pointed at the
// wrong server, customer closed the app too early), the money sits on Paystack
// with the top-up still "pending" here. These routes let an admin ask Paystack
// about one and credit it through the same path, so it can never be credited
// twice.

const REFERENCE = /^[A-Za-z0-9_.=-]{6,100}$/;

// GET /admin/funding/pending?limit=50 -- top-ups never credited, newest first.
// Most are abandoned popups; the re-check tells them apart.
router.get('/funding/pending', asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const rows = await collection(feeRepo.INTENTS)
    .find({ status: 'pending' })
    .sort({ CreatedAt: -1 })
    .limit(limit)
    .toArray();
  const uids = [...new Set(rows.map((r) => r.uid).filter(Boolean))];
  const owners = uids.length
    ? await collection('USERS').find({ _id: { $in: uids } }, { projection: { fullname: 1, username: 1 } }).toArray()
    : [];
  const nameOf = new Map(owners.map((u) => [String(u._id), u.fullname || u.username || null]));
  res.json({
    items: rows.map((r) => ({
      reference: String(r._id),
      uid: r.uid || null,
      name: nameOf.get(String(r.uid)) || null,
      email: r.email || null,
      amount: Number(r.amount) || 0,
      charge: r.quote?.chargeKobo != null ? r.quote.chargeKobo / 100 : null,
      createdAt: r.CreatedAt instanceof Date ? r.CreatedAt.toISOString() : r.CreatedAt || null,
      lastCheck: r.lastCheck || null,
    })),
  });
}));

// POST /admin/funding/:reference/recheck -- ask Paystack, credit if paid.
// result: credited | already_credited | not_paid | not_found
router.post('/funding/:reference/recheck', asyncHandler(async (req, res) => {
  const reference = String(req.params.reference || '').trim();
  if (!REFERENCE.test(reference)) throw validationFailed('Enter a valid Paystack reference');
  if (guestOrders.isGuestReference(reference)) {
    throw validationFailed('This is a guest order. Check it under Guest orders instead.');
  }

  const intent = await feeRepo.findIntent(reference);
  const check = await request(
    `${paystack.baseUrl}/transaction/verify/${encodeURIComponent(reference)}`,
    { method: 'GET', headers: { Authorization: `Bearer ${paystack.secretKey()}` } }
  );

  // Paystack answers 400/404 for a reference it has never seen.
  if (check.outcome === FAILED && [400, 404].includes(check.httpStatus)) {
    if (intent) await feeRepo.markIntent(reference, { lastCheck: { at: new Date(), paystackStatus: 'not_found' } });
    return res.json({ result: 'not_found', reference, message: 'Paystack has no payment with this reference. The customer never paid.' });
  }
  if (check.outcome !== OK) throw providerUnavailable('Could not reach Paystack. Please try again.');

  const data = check.body?.data;
  if (!data || data.status !== 'success') {
    const status = data?.status || 'unknown';
    if (intent) await feeRepo.markIntent(reference, { lastCheck: { at: new Date(), paystackStatus: status } });
    return res.json({
      result: 'not_paid', reference, paystackStatus: status,
      message: `Paystack says this payment is "${status}". Nothing was credited.`,
    });
  }

  const outcome = await funding.creditFromPaystack({ data, sessionUid: null, source: 'admin-recheck' });
  const user = await collection('USERS').findOne({ _id: outcome.uid }, { projection: { fullname: 1, username: 1, balance: 1 } });

  // Credited earlier by a path that did not close the top-up: take it off the pending list.
  if (!outcome.changed && intent?.status === 'pending') {
    await feeRepo.markIntent(reference, { status: 'credited', creditedBy: 'earlier' });
  }

  if (outcome.changed) {
    await audit.record({
      action: 'funding.recheck-credit',
      adminUid: req.user?.uid,
      targetUid: outcome.uid,
      details: { reference, credited: outcome.credit, paid: Number(data.amount) / 100 },
    }).catch((err) => logger.error({ err: err.message, reference }, 'could not audit funding recheck'));
  }

  res.json({
    result: outcome.changed ? 'credited' : 'already_credited',
    reference,
    uid: outcome.uid,
    name: user?.fullname || user?.username || null,
    paid: Number(data.amount) / 100,
    credited: outcome.credit,
    fee: outcome.breakdown?.totalFee ?? 0,
    balance: Number(user?.balance) || 0,
    message: outcome.changed
      ? 'Payment confirmed by Paystack and credited to the wallet.'
      : 'This payment was already credited. Nothing more was added.',
  });
}));

module.exports = router;
