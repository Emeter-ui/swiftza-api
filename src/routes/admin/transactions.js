const express = require('express');
const router = express.Router();
const { collection } = require('../../services/mongo');
// CREDIT_MODES is shared with the presenters module rather than redeclared
// here, so the wallet-credit whitelist has one source of truth instead of two
// hand-synchronised copies drifting apart.
const { toIso, CREDIT_MODES } = require('../../presenters');
const { asyncHandler } = require('../../middleware');
const { finance } = require('../../models/finance');
const { AppError, validationFailed } = require('../../models/errors');
const { askProvider } = require('../../models/provider-requery');
const { detailsFor } = require('../../presenters');

const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;

// The page's tabs are a fixed set. Matching against a whitelist rather than
// building a regex from the query string means a caller cannot pass `.*` (or a
// catastrophically backtracking pattern) and have it run against the collection.
const PURCHASE_KINDS = ['airtime', 'data', 'cable', 'electricity', 'epin'];

// Shared with admin/requery.js via models/provider-requery.js.
const { purchaseKind } = require('../../models/provider-requery');

// The admin feed spans two collections whose ids are unrelated, so the cursor
// cannot be an _id. It is the compound {CreatedAt, _id} of the last row, with
// _id breaking ties between rows written in the same millisecond.
function encodeCursor(row) {
  const at = row.CreatedAt instanceof Date ? row.CreatedAt : null;
  // A row with an unusable CreatedAt must not take down the whole feed. Returning
  // null ends pagination here rather than throwing out of the request.
  if (!at || Number.isNaN(at.getTime())) {
    console.warn('[admin/transactions] row %s has an unusable CreatedAt; feed truncated here', row._id);
    return null;
  }
  return Buffer.from(JSON.stringify({ t: at.toISOString(), i: row._id })).toString('base64url');
}

function decodeCursor(raw) {
  try {
    const { t, i } = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    return { at: new Date(t), id: i };
  } catch {
    return null;
  }
}

router.get(
  '/transactions',
  asyncHandler(async (req, res) => {
    const parsed = Number(req.query.limit);
    const size = Math.min(Math.max(Number.isFinite(parsed) ? parsed : DEFAULT_PAGE, 1), MAX_PAGE);

    const kind = req.query.kind ? String(req.query.kind).trim().toLowerCase() : null;
    const wantsWallet = kind === 'wallet';

    const cursor = req.query.cursor ? decodeCursor(req.query.cursor) : null;
    const range = cursor
      ? {
          $or: [
            { CreatedAt: { $lt: cursor.at } },
            { CreatedAt: cursor.at, _id: { $lt: cursor.id } },
          ],
        }
      : {};

    const project = (source) => ({
      $project: {
        _id: 1, uid: 1, amount: 1, status: 1, CreatedAt: 1,
        transType: 1, transref: 1, message: 1, mode: 1, channel: 1,
        source: { $literal: source },
      },
    });

    // One pipeline: the database merges and sorts, so a page is correct without
    // reading both collections into memory.
    // An unknown kind matches nothing rather than silently returning everything.
    const purchaseMatch = wantsWallet
      // The wallet feed comes entirely from the $unionWith branch below. Matching
      // nothing here is what stops the pipeline scanning all of TRANSACTIONS only
      // to discard every row at the trailing $match.
      ? { _id: { $exists: false } }
      : kind
        ? PURCHASE_KINDS.includes(kind)
          ? { ...range, transType: { $regex: `^${kind}`, $options: 'i' } }
          : { _id: { $exists: false } }
        : range;

    const pipeline = [{ $match: purchaseMatch }, project('purchase')];

    if (!kind || wantsWallet) {
      pipeline.push({
        $unionWith: {
          coll: 'WALLETTRANSACTIONS',
          pipeline: [{ $match: range }, project('wallet')],
        },
      });
    }

    if (wantsWallet) {
      pipeline.push({ $match: { source: 'wallet' } });
    }

    pipeline.push({ $sort: { CreatedAt: -1, _id: -1 } }, { $limit: size + 1 });

    const rows = await collection('TRANSACTIONS').aggregate(pipeline).toArray();

    const hasMore = rows.length > size;
    const pageRows = hasMore ? rows.slice(0, size) : rows;

    // One USERS query for the whole page, never one per row.
    const uids = [...new Set(pageRows.map((r) => r.uid).filter(Boolean))];
    const owners = uids.length
      ? await collection('USERS')
          .find({ _id: { $in: uids } }, { projection: { username: 1, fullname: 1 } })
          .toArray()
      : [];
    const nameByUid = new Map(owners.map((u) => [u._id, u.username ?? u.fullname ?? null]));

    const transactions = pageRows.map((r) => ({
      id: String(r._id),
      userId: r.uid ?? null,
      username: nameByUid.get(r.uid) ?? null,
      kind: r.source === 'wallet' ? 'wallet' : purchaseKind(r.transType),
      label: r.source === 'wallet' ? r.channel ?? null : r.transType ?? null,
      type:
        r.source === 'wallet' && CREDIT_MODES.includes(r.mode) ? 'credit' : 'debit',
      amount: Number(r.amount) || 0,
      status: r.status ?? null,
      message: r.message ?? null,
      reference: r.transref ?? null,
      createdAt: toIso(r.CreatedAt),
    }));

    res.json({
      transactions,
      nextCursor: hasMore ? encodeCursor(pageRows[pageRows.length - 1]) : null,
    });
  })
);

const parse = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
};

// GET /admin/transactions/:transref -- everything known about one purchase or
// wallet movement: both ledger rows, who and what it was for, the provider's
// answers, and the audit trail. Read-only.
router.get(
  '/transactions/:transref',
  asyncHandler(async (req, res) => {
    const transref = String(req.params.transref);
    const [wallet, tx] = await Promise.all([
      collection('WALLETTRANSACTIONS').findOne({ _id: transref }),
      collection('TRANSACTIONS').findOne({ _id: transref }),
    ]);
    if (!wallet && !tx) throw new AppError('NOT_FOUND', 'Transaction not found', 404, { transref });

    const uid = wallet?.uid ?? tx?.uid ?? null;
    const [owner, trail] = await Promise.all([
      uid
        ? collection('USERS').findOne({ _id: uid }, { projection: { username: 1, fullname: 1, email: 1, phone: 1, balance: 1 } })
        : null,
      collection('AUDITLOG').find({ transref }).sort({ CreatedAt: 1 }).limit(50).toArray(),
    ]);

    const isPurchase = wallet?.mode === 'debit' || wallet?.mode === 'credit-reversal' || Boolean(tx);
    const walletStatus = wallet?.status ?? null;

    res.json({
      reference: transref,
      kind: tx ? purchaseKind(tx.transType) : purchaseKind(wallet?.channel) || 'wallet',
      label: tx?.transType ?? wallet?.channel ?? null,
      amount: Number(wallet?.amount ?? tx?.amount) || 0,
      // The wallet row is the money; the purchase row is what the customer sees.
      status: walletStatus ?? tx?.status ?? null,
      purchaseStatus: tx?.status ?? null,
      message: tx?.message ?? null,
      createdAt: toIso(wallet?.CreatedAt ?? tx?.CreatedAt),
      user: uid ? {
        id: uid,
        username: owner?.username ?? null,
        fullname: owner?.fullname ?? null,
        email: owner?.email ?? wallet?.email ?? null,
        phone: owner?.phone ?? null,
        balance: owner ? Number(owner.balance) || 0 : null,
      } : null,
      details: detailsFor(tx, wallet),
      provider: tx?.provider ?? null,
      providerReference: tx?.providerReference ?? null,
      earning: tx?.providerEarning ?? null,
      wallet: wallet ? {
        mode: wallet.mode ?? null,
        prevBal: Number(wallet.prevBal) || 0,
        newBal: Number(wallet.newBal) || 0,
        settledAt: toIso(wallet.settledAt),
        flaggedAt: toIso(wallet.flaggedAt),
        requeryReason: wallet.requeryReason ?? null,
        reversedAt: toIso(wallet.reversedAt),
        reversalReason: wallet.reversalReason ?? null,
        reversedBy: wallet.reversedBy ?? null,
        resolvedReason: wallet.resolvedReason ?? null,
      } : null,
      providerResponse: parse(tx?.raw) ?? parse(wallet?.providerResponse),
      audit: trail.map((a) => ({
        action: a.action, adminUid: a.adminUid ?? null, reason: a.reason ?? null,
        decision: a.decision ?? null, at: toIso(a.CreatedAt),
      })),
      actions: {
        requery: isPurchase && Boolean(tx?.provider || wallet?.providerRequestId),
        reverse: wallet?.mode === 'debit' && (walletStatus === 'success' || walletStatus === 'requery'),
        settle: walletStatus === 'requery',
      },
    });
  })
);

// POST /admin/transactions/:transref/requery -- asks the provider that handled
// the purchase what became of it, whatever our own status says. Evidence
// only: writes nothing, moves no money.
router.post(
  '/transactions/:transref/requery',
  asyncHandler(async (req, res) => {
    res.json(await askProvider(req.params.transref));
  })
);

// POST /admin/transactions/:transref/reverse -- refunds a settled or held
// purchase to the customer's wallet, e.g. when the provider reversed it after
// we recorded it as delivered. The acting admin is req.user.uid, never the body.
router.post(
  '/transactions/:transref/reverse',
  asyncHandler(async (req, res) => {
    const transref = String(req.params.transref);
    const { reason, providerStatus } = req.body || {};

    // A guest checkout's money belongs on the guest's card, not in a temp
    // wallet nobody can spend; those are refunded through the guest-order flow.
    const guest = await collection('GUESTORDERS').findOne({ purchaseRef: transref }, { projection: { _id: 1 } });
    if (guest) {
      throw validationFailed('This purchase was a guest checkout. Refund it from Guest orders instead.', { transref });
    }

    const result = await finance.adminReverse({
      transref,
      reason,
      adminUid: req.user.uid,
      providerStatus: typeof providerStatus === 'string' ? providerStatus.slice(0, 40) : null,
    });
    if (!result.changed) {
      const messages = {
        'not-found': 'Transaction not found',
        'already-reversed': 'This transaction has already been reversed',
        'not-a-purchase': 'Only a purchase can be reversed here',
        'still-in-flight': 'This purchase is still in progress. Try again in a few minutes.',
      };
      throw validationFailed(messages[result.reason] || `Cannot reverse: ${result.reason}`, { transref, reason: result.reason });
    }
    res.json({ status: result.status, restored: result.restored, from: result.from });
  })
);

// purchaseKind is also the service-name mapper admin/requery.js needs to turn a
// WALLETTRANSACTIONS row's `channel` into a provider service -- exported here so
// the two routes share one mapping instead of drifting apart by hand.
module.exports = router;
module.exports.purchaseKind = purchaseKind;
