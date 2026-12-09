const { collection } = require('../services/mongo');
const providers = require('../providers');
const { PENDING, SERVICES } = require('../providers/contract');
const { AppError } = require('./errors');

const WALLET = 'WALLETTRANSACTIONS';
const TRANSACTIONS = 'TRANSACTIONS';

// /buyepin (still mounted) writes transType 'Epins' while /purchases writes
// 'Epin', so without this the older rows land under a kind no tab renders.
const KIND_ALIASES = Object.assign(Object.create(null), { epins: 'epin' });

// 'Data', 'Data-Reversed' and 'Data-Pending' all fold to 'data'. Shared by
// the admin feed and the requery routes so the mapping cannot drift.
function purchaseKind(transType) {
  const raw = String(transType ?? '').split('-')[0].trim().toLowerCase() || null;
  return raw ? KIND_ALIASES[raw] ?? raw : null;
}

const KNOWN_SERVICES = new Set(Object.values(SERVICES));

function serviceFor(channel) {
  const kind = purchaseKind(channel);
  return kind && KNOWN_SERVICES.has(kind) ? kind : null;
}

// Adapters that send OUR transref as their own reference, so the transref
// is the requery handle even on rows written before providerRequestId was
// stored for every outcome.
const TRANSREF_IS_REQUEST_ID = new Set(['paybeta']);

const answer = (status, message, extra = {}) => ({ status, message, provider: null, details: null, raw: null, ...extra });

/**
 * Asks the provider that actually handled a purchase what became of it.
 * Evidence only: writes nothing, moves no money. Whatever the provider
 * answers (including `pending` for every transport failure) is passed through
 * as-is, never upgraded to something more definite.
 *
 * Asks the provider recorded on the purchase, not whichever one is active
 * now -- after a routing switch the active provider has never heard of the
 * reference and can only say "not found".
 */
async function askProvider(transref) {
  transref = String(transref);
  const [wallet, tx] = await Promise.all([
    collection(WALLET).findOne({ _id: transref }),
    collection(TRANSACTIONS).findOne({ _id: transref }),
  ]);
  if (!wallet && !tx) throw new AppError('NOT_FOUND', 'Transaction not found', 404, { transref });

  const service = serviceFor(wallet?.channel ?? tx?.transType);
  if (!service) {
    return answer(PENDING, `Could not determine a provider service from "${wallet?.channel ?? tx?.transType}"`);
  }

  const providerName = tx?.provider ?? null;
  const requestId = wallet?.providerRequestId
    || tx?.providerRequestId
    || (TRANSREF_IS_REQUEST_ID.has(providerName) ? transref : null);

  if (!requestId) {
    return answer(
      PENDING,
      'No provider request id was recorded for this purchase, so it cannot '
        + 'be queried automatically. Check the provider dashboard for '
        + `reference ${tx?.providerReference || wallet?.providerReference || transref}.`,
      { provider: providerName }
    );
  }

  let provider;
  try {
    provider = providerName ? await providers.describe(providerName) : await providers.getProvider(service);
  } catch (err) {
    return answer(PENDING, `Could not load provider "${providerName ?? service}": ${err.message}`, { provider: providerName });
  }
  if (typeof provider.requery !== 'function') {
    return answer(PENDING, `${provider.name} does not support requery`, { provider: provider.name });
  }

  const result = await provider.requery(requestId);
  return answer(result.status, result.message, {
    provider: provider.name,
    details: result.details ?? null,
    raw: result.raw ? JSON.stringify(result.raw).slice(0, 3000) : null,
  });
}

module.exports = { askProvider, purchaseKind, serviceFor };
