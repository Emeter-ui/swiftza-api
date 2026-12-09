const express = require('express');
const router = express.Router();
const base = require('../../repositories/base');
const { collection } = require('../../services/mongo');
const { finance } = require('../../models/finance');
const guestOrders = require('../../models/guest-orders');
const logger = require('../../services/logger');
const { asyncHandler } = require('../../middleware');
const { validationFailed, AppError } = require('../../models/errors');
const { toIso } = require('../../presenters');
const { askProvider } = require('../../models/provider-requery');

const WALLET = 'WALLETTRANSACTIONS';

// GET /admin/requery -- everything currently held for a human to reconcile.
router.get(
  '/requery',
  asyncHandler(async (req, res) => {
    const { items, nextCursor } = await base.page(
      WALLET,
      { status: 'requery' },
      { limit: req.query.limit, cursor: req.query.cursor }
    );

    // One USERS query for the whole page, never one per row, and only the
    // fields needed to label a row -- no raw user document is read.
    const uids = [...new Set(items.map((r) => r.uid).filter(Boolean))];
    const owners = uids.length
      ? await collection('USERS')
          .find({ _id: { $in: uids } }, { projection: { username: 1, fullname: 1 } })
          .toArray()
      : [];
    const nameByUid = new Map(owners.map((u) => [u._id, u.username ?? u.fullname ?? null]));
    // The customer-facing rows say who the purchase was for and which
    // provider handled it -- what an operator needs to check a dashboard.
    const purchases = items.length
      ? await collection('TRANSACTIONS')
          .find({ _id: { $in: items.map((r) => String(r.transref ?? r.docid)) } }, { projection: { provider: 1, providerRequestId: 1, details: 1 } })
          .toArray()
      : [];
    const txById = new Map(purchases.map((t) => [t._id, t]));
    const txOf = (r) => txById.get(String(r.transref ?? r.docid));

    res.json({
      items: items.map((r) => ({
        reference: r.transref ?? r.docid,
        userId: r.uid ?? null,
        username: nameByUid.get(r.uid) ?? null,
        amount: Number(r.amount) || 0,
        reason: r.requeryReason ?? null,
        providerResponse: r.providerResponse ?? null,
        channel: r.channel ?? null,
        // holdForRequery writes this (finance.js) but the listing never
        // emitted it, so an operator triaging held money could not tell a
        // row held ten minutes ago from one held last week.
        flaggedAt: toIso(r.flaggedAt),
        // Whether /ask can reach the provider at all. The id itself stays on
        // the server -- the console needs to know the question is answerable,
        // not what it would ask. Rows held before this was persisted, swept
        // stale-pending rows, and every husmodata row report false.
        canAsk: Boolean(r.providerRequestId || txOf(r)?.providerRequestId || txOf(r)?.provider === 'paybeta'),
        provider: txOf(r)?.provider ?? null,
        details: r.details ?? txOf(r)?.details ?? null,
      })),
      nextCursor,
    });
  })
);

// POST /admin/requery/:transref/ask -- asks the provider what actually
// happened. This is evidence for the operator, never a money movement: it
// must not touch WALLETTRANSACTIONS, USERS or AUDITLOG. Whatever the provider
// answers (including `pending`, which covers every non-OK transport outcome)
// is passed through as-is, never upgraded to something more definite.
router.post(
  '/requery/:transref/ask',
  asyncHandler(async (req, res) => {
    const row = await collection(WALLET).findOne({ _id: String(req.params.transref) }, { projection: { _id: 1 } });
    if (!row) throw new AppError('NOT_FOUND', 'Held transaction not found', 404, { transref: req.params.transref });
    res.json(await askProvider(req.params.transref));
  })
);

// PUT /admin/requery/:transref -- the operator's ruling, acted on by
// finance.resolveRequery. The acting admin is always req.user.uid (populated
// by requireAdmin from a verified token), never the request body.
router.put(
  '/requery/:transref',
  asyncHandler(async (req, res) => {
    const { decision, reason } = req.body || {};
    const result = await finance.resolveRequery({
      transref: req.params.transref,
      decision,
      reason,
      adminUid: req.user.uid,
    });

    if (!result.changed) {
      throw validationFailed(`Cannot resolve requery: ${result.reason}`, {
        transref: req.params.transref,
        reason: result.reason,
      });
    }

    // A held guest order follows the ruling: delivered, or refunded to the card.
    // Never fails the ruling itself, which has already been recorded.
    await guestOrders.afterRequery(req.params.transref, result.status).catch((err) =>
      logger.error({ transref: req.params.transref, err: err.message }, 'guest order follow-up after requery failed'));

    res.json({ status: result.status });
  })
);

module.exports = router;
