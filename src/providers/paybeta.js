// PayBeta adapter. https://docs.paybeta.ng/
//
// Auth: `P-API-KEY` header on every call. Live: https://api.paybeta.ng,
// sandbox: https://api.sandbox.paybeta.ng (set PROVIDER_PAYBETA_BASE_URL).
//
// UNVERIFIED against a live account: written from the published docs, which
// show only success examples. Make one small purchase per service before
// routing real traffic to it.
//
// Identifiers are PayBeta strings, picked by providers/ids.js from the
// paybeta* catalog columns:
//   airtime      service  mtn_vtu | glo_vtu | airtel_vtu | 9mobile_vtu
//   data         service  mtn_data | ...  + package `code` from /data-bundle/list
//   cable        service  dstv | gotv | startimes  + package `code` from /cable/bouquet
//   electricity  service  ikeja-electric | ... (from /electricity/providers)
//   betting      service  sportybet | bet9ja | ... (from /gaming/providers);
//                customerId is the punter's betting account id
//   epin         service  waec  + examCode 5501 (result checker) / 7701
//                (registration) from /education/list
//
// E-pins: PayBeta sells one PIN per purchase (no quantity), so routes refuse
// quantity > 1 before any money moves (maxEpinQuantity). Their docs do not
// say where the PIN sits in the purchase response; pinsFrom() looks in the
// likely places, and a successful purchase with no PIN found is HELD for an
// admin (the raw response is kept on the transaction) rather than settled as
// a success the customer cannot use or refunded after PayBeta charged us.
// JAMB is not offered: it needs the candidate's profile id validated first,
// which the exam page does not collect.
//
// Every purchase body takes our own `reference`, so the transref itself is
// the requery handle -- available even when the purchase call timed out.
//
// Quirks the adapter absorbs so routes do not have to:
//  - data and cable purchases require the package `amount`, which is
//    PayBeta's price, not ours. It is read from their package list (cached).
//  - cable and electricity purchases require the customer name (and address
//    for electricity) from a validate call, so buy validates first.

const { request, OK, FAILED: HTTP_FAILED } = require('../models/http');
const { requireSecret, optional } = require('../config/env');
const { SERVICES, success, failed, pending, extractMessage } = require('./contract');

const PACKAGE_TTL_MS = 10 * 60 * 1000;
const packageCache = new Map();

const numOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const round2 = (n) => Math.round(n * 100) / 100;

function extractEarning(data) {
  if (!data || typeof data !== 'object') return null;
  const amount = numOrNull(data.amount);
  const charged = numOrNull(data.chargedAmount);
  return {
    earning: amount !== null && charged !== null ? round2(amount - charged) : null,
    amountCharged: charged,
    reportedEarning: numOrNull(data.commission),
    rate: null,
  };
}

// Every plausible PIN location; normalised to { pin, serial } entries.
function pinsFrom(data) {
  if (!data || typeof data !== 'object') return [];
  const list = data.pins ?? data.cards ?? data.tokens ?? data.pin ?? data.token ?? data.Pin ?? null;
  const arr = Array.isArray(list) ? list : list ? [list] : [];
  return arr
    .map((e) => (typeof e === 'string' || typeof e === 'number'
      ? { pin: String(e).trim(), serial: data.serial ?? data.serialNumber ?? null }
      : { pin: String(e?.pin ?? e?.Pin ?? e?.token ?? '').trim(), serial: e?.serial ?? e?.Serial ?? e?.serialNumber ?? null }))
    .filter((e) => e.pin);
}

const statusOf = (body) => String(body?.status ?? '').trim().toLowerCase();

function interpret(res, successMessage, reference) {
  const tag = (result) => ({ ...result, providerRequestId: reference ? String(reference) : null });

  if (res.outcome !== OK) {
    if (res.outcome === HTTP_FAILED) {
      return tag(failed(
        extractMessage(res.body?.message ?? res.body, 'Provider rejected the request'),
        { raw: res.body ?? res.raw ?? null }
      ));
    }
    return tag(pending('Awaiting confirmation from provider', {
      reason: res.reason,
      raw: res.body ?? res.raw ?? null,
    }));
  }

  const body = res.body || {};
  const status = statusOf(body);
  const data = body.data && typeof body.data === 'object' ? body.data : {};

  if (status === 'successful' || status === 'success') {
    return tag(success(successMessage, {
      reference: data.transactionId ?? data.reference ?? null,
      raw: body,
      earning: extractEarning(data),
    }));
  }
  if (status === 'failed') {
    return tag(failed(extractMessage(body.message, 'Transaction failed'), { raw: body }));
  }
  if (status === 'pending') {
    return tag(pending('Transaction is being processed by the provider', {
      reason: 'provider-pending',
      raw: body,
    }));
  }
  // A 200 we do not recognise. Failing it could refund a fulfilled purchase.
  return tag(pending('Unrecognised provider response', { reason: 'unrecognised-shape', raw: body }));
}

function create(config = {}) {
  const baseUrl = String(
    config.baseUrl || optional('PROVIDER_PAYBETA_BASE_URL', 'https://api.paybeta.ng')
  ).replace(/\/+$/, '');

  const headers = () => ({ 'P-API-KEY': requireSecret('PROVIDER_PAYBETA_API_KEY') });

  const call = (path, body) =>
    request(`${baseUrl}/v2/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: headers(),
      ...(body ? { body } : {}),
    });

  // Package lists, normalised to { code, description, amount }. PayBeta's
  // docs show `data.packages` (data, cable) and `products` (education).
  async function packages(kind, service) {
    const path = { cable: 'cable/bouquet', data: 'data-bundle/list', epin: 'education/list' }[kind];
    const res = await call(path, { service: String(service) });
    const raw = res.body?.data?.packages ?? res.body?.products ?? res.body?.data ?? res.body?.packages ?? null;
    if (res.outcome !== OK || !Array.isArray(raw)) {
      return {
        ok: false,
        message: extractMessage(
          res.body?.message ?? res.error ?? null,
          res.reason === 'timeout' ? 'PayBeta did not respond in time' : 'Could not load PayBeta packages'
        ),
      };
    }
    return {
      ok: true,
      items: raw.map((p) => ({
        code: p.code ?? null,
        description: p.description ?? p.name ?? null,
        amount: numOrNull(p.price ?? p.amount),
      })),
    };
  }

  async function packagePrice(kind, service, code) {
    const key = `${kind}:${service}`;
    const hit = packageCache.get(key);
    let items = hit && hit.expiresAt > Date.now() ? hit.items : null;
    if (!items) {
      const out = await packages(kind, service);
      if (!out.ok) return { ok: false, message: out.message };
      items = out.items;
      packageCache.set(key, { items, expiresAt: Date.now() + PACKAGE_TTL_MS });
    }
    const match = items.find((p) => String(p.code) === String(code));
    if (!match || match.amount === null) {
      return { ok: false, message: `PayBeta has no ${kind} package "${code}" for ${service}` };
    }
    return { ok: true, amount: Math.ceil(match.amount) };
  }

  function validated(res, failMessage) {
    const data = res.body?.data;
    const valid = res.outcome === OK && statusOf(res.body) === 'successful' && data && typeof data === 'object';
    if (valid) return { valid: true, data: { ...data, name: data.customerName ?? null } };
    return {
      valid: false,
      message: extractMessage(res.body?.message ?? res.body, failMessage),
      raw: res.body ?? res.raw ?? null,
    };
  }

  const validateIuc = async ({ smartCard, cableId }) =>
    validated(
      await call('cable/validate', { service: String(cableId), smartCardNumber: String(smartCard) }),
      'Unable to validate smart card'
    );

  const validateMeter = async ({ meterNumber, discoId, meterType }) =>
    validated(
      await call('electricity/validate', {
        service: String(discoId),
        meterNumber: String(meterNumber),
        meterType: String(meterType || 'prepaid').toLowerCase(),
      }),
      'Unable to validate meter'
    );

  // PayBeta answers an unknown betting ID with a bare "Request failed" (or
  // "Merchant account not found"), which customers read as a system fault.
  // Translated here so the page can show it as-is.
  async function validateBetting({ customerId, serviceId }) {
    const res = await call('gaming/validate', { service: String(serviceId), customerId: String(customerId) });
    const out = validated(res, 'Unable to verify betting account');
    if (out.valid) return out;
    const said = String(res.body?.message ?? '').toLowerCase();
    let message;
    if (res.outcome !== OK && res.outcome !== HTTP_FAILED) {
      message = 'We could not reach the bookmaker right now. Please try again in a moment.';
    } else if (said.includes('invalid service')) {
      message = 'This bookmaker is temporarily unavailable.';
    } else {
      message = 'We could not find a betting account with that ID. Check the ID and try again.';
    }
    return { ...out, message };
  }

  // A pre-purchase step failed before anything was sent to the purchase
  // endpoint, so nothing was charged upstream and a refund is safe.
  const notSent = (message, transref) => ({ ...failed(message), providerRequestId: String(transref) });

  return {
    name: 'paybeta',
    supports: [SERVICES.DATA, SERVICES.AIRTIME, SERVICES.CABLE, SERVICES.ELECTRICITY, SERVICES.EPIN, SERVICES.BETTING],
    maxEpinQuantity: 1,

    assertConfigured() {
      requireSecret('PROVIDER_PAYBETA_API_KEY');
    },

    async buyAirtime({ networkId, phone, amount, transref }) {
      const res = await call('airtime/purchase', {
        service: String(networkId),
        phoneNumber: String(phone),
        amount: Number(amount),
        reference: String(transref),
      });
      return interpret(res, 'Airtime purchased successfully', transref);
    },

    async buyData({ networkId, phone, planId, transref }) {
      const price = await packagePrice('data', networkId, planId);
      if (!price.ok) return notSent(price.message, transref);
      const res = await call('data-bundle/purchase', {
        service: String(networkId),
        phoneNumber: String(phone),
        code: String(planId),
        amount: price.amount,
        reference: String(transref),
      });
      return interpret(res, 'Data purchased successfully', transref);
    },

    async buyCable({ cableId, planId, smartCard, transref }) {
      const check = await validateIuc({ smartCard, cableId });
      if (!check.valid) return notSent(check.message, transref);
      const price = await packagePrice('cable', cableId, planId);
      if (!price.ok) return notSent(price.message, transref);
      const res = await call('cable/purchase', {
        service: String(cableId),
        smartCardNumber: String(smartCard),
        packageCode: String(planId),
        amount: price.amount,
        customerName: String(check.data.customerName ?? ''),
        reference: String(transref),
      });
      return interpret(res, 'Cable subscription successful', transref);
    },

    async buyElectricity({ discoId, meterNumber, meterType, amount, transref }) {
      const type = String(meterType || 'prepaid').toLowerCase();
      const check = await validateMeter({ meterNumber, discoId, meterType: type });
      if (!check.valid) return notSent(check.message, transref);
      const res = await call('electricity/purchase', {
        service: String(discoId),
        meterNumber: String(meterNumber),
        meterType: type,
        amount: Number(amount),
        customerName: String(check.data.customerName ?? ''),
        customerAddress: String(check.data.customerAddress ?? ''),
        reference: String(transref),
      });
      return interpret(res, 'Electricity top-up successful', transref);
    },

    // examName carries the EPIN row's paybetaService ("waec"), variationCode
    // its paybetaPackageCode ("5501"). customerId is the buyer's phone, or the
    // business phone when the purchase collects none.
    async buyEpin({ examName, variationCode, quantity, phone, transref }) {
      if (Number(quantity) !== 1) return notSent('PayBeta sells one exam PIN per purchase', transref);
      const customerId = String(phone || optional('PROVIDER_PAYBETA_PHONE', ''));
      if (!customerId) return notSent('PROVIDER_PAYBETA_PHONE is not set', transref);
      const price = await packagePrice('epin', examName, variationCode);
      if (!price.ok) return notSent(price.message, transref);
      const res = await call('education/purchase', {
        service: String(examName),
        examCode: String(variationCode),
        customerId,
        amount: price.amount,
        reference: String(transref),
      });
      const result = interpret(res, 'E-pin purchased successfully', transref);
      if (result.status !== 'success') return result;
      const pins = pinsFrom(res.body?.data);
      if (!pins.length) {
        return {
          ...pending('Paid, but the PIN was not found in the provider response', {
            reason: 'pin-not-found', raw: result.raw,
          }),
          providerRequestId: String(transref),
        };
      }
      // Surfaced where buy.js toPinStrings reads (raw.pins).
      return { ...result, raw: { ...result.raw, pins } };
    },

    validateIuc,
    validateMeter,
    validateBetting,

    // Validates first: the purchase requires the account holder's name, and
    // the bookmaker's minimum is only known from the validate response.
    async buyBetting({ serviceId, customerId, amount, transref }) {
      const check = await validateBetting({ customerId, serviceId });
      if (!check.valid) return notSent(check.message, transref);
      const min = numOrNull(check.data.minimumAmount);
      if (min !== null && Number(amount) < min) {
        return notSent(`The minimum for this bookmaker is ₦${min}`, transref);
      }
      const res = await call('gaming/purchase', {
        service: String(serviceId),
        customerId: String(customerId),
        amount: Number(amount),
        customerName: String(check.data.customerName ?? ''),
        reference: String(transref),
      });
      return interpret(res, 'Betting wallet funded successfully', transref);
    },

    // code "00" delivered, "02" failed; "01" pending and "99" not found stay
    // pending -- an unanswered question is not evidence of failure.
    //
    // Two things a plain code check missed, both seen with a reversed airtime:
    //  - PayBeta answers a failed or reversed transaction with a 4xx whose
    //    body still carries code/status. Treating every non-200 as "could not
    //    confirm" made such a purchase un-requeryable. A 4xx/2xx body that
    //    says failed is believed; a 5xx or transport error is not.
    //  - paymentStatus ("Delivered" on success) can say Reversed/Refunded/
    //    Failed. That is PayBeta telling us they gave the money back, so it
    //    outranks a top-level "00".
    async requery(reference) {
      const res = await call('transaction/query', { reference: String(reference) });
      const body = res.body && typeof res.body === 'object' ? res.body : null;
      const readable = body && (res.outcome === OK || res.outcome === HTTP_FAILED);
      if (!readable) {
        return pending('Unable to confirm transaction status with provider', {
          reason: res.reason ?? 'transport-failed',
          raw: res.body ?? res.raw ?? null,
        });
      }
      const code = String(body.code ?? '').trim();
      const status = statusOf(body);
      const data = body.data && typeof body.data === 'object' ? body.data : {};
      const paymentStatus = data.paymentStatus != null ? String(data.paymentStatus) : null;
      const details = {
        paymentStatus,
        product: data.product ?? null,
        customerId: data.customerId ?? null,
        amount: numOrNull(data.amount),
        amountPaid: numOrNull(data.amountPaid),
        token: data.token && String(data.token) !== '0' ? String(data.token) : null,
        transactionId: data.transactionId ?? null,
        transactionDate: data.transactionDate ?? null,
        code: code || null,
      };
      const extra = { details };

      if (/revers|refund|fail|declin|cancel/i.test(paymentStatus ?? '')) {
        return failed(`PayBeta reports this transaction as ${paymentStatus}`, { raw: body, extra });
      }
      if (code === '02' || status === 'failed') {
        return failed(extractMessage(body.message, 'Transaction failed'), { raw: body, extra });
      }
      if (code === '00' && res.outcome === OK) {
        return success('Transaction confirmed as delivered by provider', {
          reference: data.transactionId ?? null,
          raw: body,
          extra,
        });
      }
      return pending('Unable to positively confirm transaction status with provider', {
        reason: code === '99' ? 'not-found' : code === '01' || status === 'pending' ? 'provider-pending' : 'unconfirmed',
        raw: body,
        extra,
      });
    },

    // ── Discovery (for the admin catalog picker) ──────────────────
    async listProviders(kind) {
      const path = { airtime: 'airtime/providers', data: 'data-bundle/providers',
        cable: 'cable/providers', electricity: 'electricity/providers', epin: 'education/providers', betting: 'gaming/providers' }[kind];
      if (!path) return { ok: false, message: `Unknown PayBeta service "${kind}"` };
      const res = await call(path);
      const list = res.body?.data;
      if (res.outcome !== OK || !Array.isArray(list)) {
        return { ok: false, message: extractMessage(res.body?.message ?? res.error ?? null, 'Could not reach PayBeta') };
      }
      return {
        ok: true,
        items: list.map((p) => ({
          service: p.slug ?? p.category ?? null,
          name: p.name ?? null,
          status: p.status ?? null,
        })),
      };
    },

    listPackages: (kind, service) => packages(kind, service),
  };
}

const clearPackageCache = () => packageCache.clear();

module.exports = { create, interpret, extractEarning, clearPackageCache, pinsFrom };
