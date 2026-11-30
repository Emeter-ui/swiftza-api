// VTpass adapter. https://www.vtpass.com/documentation/
//
// Auth: POST calls send `api-key` + `secret-key` headers; GET calls send
// `api-key` + `public-key`. The three discovery GETs (service-categories,
// services, service-variations) work with no headers at all, so they never
// demand credentials.
//
// Identifiers are VTpass strings, picked by providers/ids.js from the vtpass*
// catalog columns:
//   airtime      serviceID  mtn | glo | airtel | etisalat
//   data         serviceID  mtn-data | glo-data | airtel-data | etisalat-data
//                + variation_code from service-variations
//   cable        serviceID  dstv | gotv | startimes | showmax + variation_code
//   electricity  serviceID  ikeja-electric | eko-electric | ...  (meter type
//                is sent as variation_code: prepaid / postpaid)
//   epin         serviceID  waec | waec-registration + variation_code
//
// request_id must START with the current Lagos time as YYYYMMDDHHmm or VTpass
// rejects it. It is the handle /requery matches on, so every result carries it
// as providerRequestId -- including timeouts, because we chose it ourselves.
//
// Sandbox: set PROVIDER_VTPASS_BASE_URL=https://sandbox.vtpass.com

const { request, OK, FAILED: HTTP_FAILED } = require('../models/http');
const { requireSecret, optional } = require('../config/env');
const { SERVICES, success, failed, pending, extractMessage } = require('./contract');

// Response codes that mean VTpass did NOT process the transaction, so the
// customer can safely be refunded. Anything not listed here (099 processing,
// 089 request in progress, 083 system error, 014 duplicate request id, codes
// we have never seen) is treated as unknown and held for requery: refunding
// on a guess can pay out for a purchase VTpass actually fulfilled.
const NOT_PROCESSED = new Set([
  '011', '012', '013', '015', '016', '017', '018', '019', '021', '022', '023',
  '024', '025', '026', '027', '028', '030', '031', '032', '034', '035', '040',
  '087',
]);

const DELIVERED = new Set(['delivered', 'successful', 'success']);
const NOT_DELIVERED = new Set(['failed', 'reversed']);

const lagosParts = (date) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const g = (t) => parts.find((p) => p.type === t).value;
  // Some ICU builds emit "24" for midnight with hour12:false.
  const hour = g('hour') === '24' ? '00' : g('hour');
  return `${g('year')}${g('month')}${g('day')}${hour}${g('minute')}`;
};

// YYYYMMDDHHmm (Lagos) + our transref with non-alphanumerics removed. The
// transref is unique per purchase, so the request id is too.
function buildRequestId(transref, now = new Date()) {
  const suffix = String(transref ?? '').replace(/[^A-Za-z0-9]/g, '');
  return `${lagosParts(now)}${suffix}`;
}

const numOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const round2 = (n) => Math.round(n * 100) / 100;

// What VTpass actually kept from our wallet versus face value. `commission`
// is VTpass's own claim and is kept separately: it has been observed to
// disagree with the ledger movement (amount - total_amount), so the two are
// never conflated. Absent stays null -- zero is a real rate.
function extractEarning(txn) {
  if (!txn || typeof txn !== 'object') return null;
  const amount = numOrNull(txn.amount ?? txn.unit_price);
  const charged = numOrNull(txn.total_amount);
  return {
    earning: amount !== null && charged !== null ? round2(amount - charged) : null,
    amountCharged: charged,
    reportedEarning: numOrNull(txn.commission),
    rate: numOrNull(txn.commission_details?.rate),
  };
}

const txnOf = (body) => body?.content?.transactions ?? null;
const codeOf = (body) => String(body?.code ?? '').trim();

function interpret(res, successMessage, requestId) {
  const tag = (result) => ({ ...result, providerRequestId: requestId ?? null });

  if (res.outcome !== OK) {
    if (res.outcome === HTTP_FAILED) {
      return tag(failed(
        extractMessage(res.body?.response_description ?? res.body, 'Provider rejected the request'),
        { raw: res.body ?? res.raw ?? null }
      ));
    }
    return tag(pending('Awaiting confirmation from provider', {
      reason: res.reason,
      raw: res.body ?? res.raw ?? null,
    }));
  }

  const body = res.body || {};
  const code = codeOf(body);
  const txn = txnOf(body);
  const status = String(txn?.status ?? '').toLowerCase();

  if (code === '000') {
    if (DELIVERED.has(status)) {
      return tag(success(successMessage, {
        reference: txn?.transactionId ?? body.requestId ?? null,
        raw: body,
        earning: extractEarning(txn),
      }));
    }
    if (NOT_DELIVERED.has(status)) {
      return tag(failed(extractMessage(body.response_description, 'Transaction failed'), { raw: body }));
    }
    return tag(pending('Transaction is being processed by the provider', {
      reason: `provider-${status || 'processing'}`,
      raw: body,
    }));
  }

  if (NOT_PROCESSED.has(code)) {
    return tag(failed(
      extractMessage(body.response_description ?? body.content?.errors ?? body, 'Transaction failed'),
      { raw: body }
    ));
  }

  return tag(pending(`Provider returned code ${code || 'none'}`, {
    reason: code ? `provider-code-${code}` : 'unrecognised-shape',
    raw: body,
  }));
}

function create(config = {}) {
  const baseUrl = String(
    config.baseUrl || optional('PROVIDER_VTPASS_BASE_URL', 'https://vtpass.com')
  ).replace(/\/+$/, '');

  const postHeaders = () => ({
    'api-key': requireSecret('PROVIDER_VTPASS_API_KEY'),
    'secret-key': requireSecret('PROVIDER_VTPASS_SECRET_KEY'),
  });

  // VTpass requires `phone` on every pay call. Purchases that collect no phone
  // (cable via the legacy route, exam pins) fall back to the business phone.
  const phoneOr = (phone) => String(phone || optional('PROVIDER_VTPASS_PHONE', ''));

  async function pay(body, successMessage, transref) {
    const requestId = buildRequestId(transref);
    const res = await request(`${baseUrl}/api/pay`, {
      method: 'POST',
      headers: postHeaders(),
      body: { request_id: requestId, ...body },
    });
    return interpret(res, successMessage, requestId);
  }

  async function verify(body, failMessage) {
    const res = await request(`${baseUrl}/api/merchant-verify`, {
      method: 'POST',
      headers: postHeaders(),
      body,
    });
    const content = res.body?.content;
    const valid = res.outcome === OK && codeOf(res.body) === '000'
      && content && typeof content === 'object' && !content.error && !content.WrongBillersCode;
    if (valid) {
      return { valid: true, data: { ...content, name: content.Customer_Name ?? content.name ?? null } };
    }
    return {
      valid: false,
      message: extractMessage(content?.error ?? res.body?.response_description ?? res.body, failMessage),
      raw: res.body ?? res.raw ?? null,
    };
  }

  async function discover(path, failMessage) {
    const res = await request(`${baseUrl}/api/${path}`);
    if (res.outcome !== OK || !res.body?.content) {
      return {
        ok: false,
        message: extractMessage(
          res.body?.response_description ?? res.error ?? null,
          res.reason === 'timeout' ? 'VTpass did not respond in time' : failMessage
        ),
      };
    }
    return { ok: true, content: res.body.content };
  }

  return {
    name: 'vtpass',
    supports: [
      SERVICES.DATA,
      SERVICES.AIRTIME,
      SERVICES.CABLE,
      SERVICES.ELECTRICITY,
      SERVICES.EPIN,
    ],

    assertConfigured() {
      requireSecret('PROVIDER_VTPASS_API_KEY');
      requireSecret('PROVIDER_VTPASS_SECRET_KEY');
    },

    async buyAirtime({ networkId, phone, amount, transref }) {
      return pay(
        { serviceID: String(networkId), amount: Number(amount), phone: String(phone) },
        'Airtime purchased successfully',
        transref
      );
    },

    async buyData({ networkId, phone, planId, transref }) {
      return pay(
        {
          serviceID: String(networkId),
          billersCode: String(phone),
          variation_code: String(planId),
          phone: String(phone),
        },
        'Data purchased successfully',
        transref
      );
    },

    // subscription_type 'change' buys exactly the bouquet named by
    // variation_code, which is what the customer picked. ('renew' would renew
    // whatever bouquet the card currently has, at a price we did not quote.)
    async buyCable({ cableId, planId, smartCard, phone, transref }) {
      return pay(
        {
          serviceID: String(cableId),
          billersCode: String(smartCard),
          variation_code: String(planId),
          phone: phoneOr(phone),
          subscription_type: 'change',
          quantity: 1,
        },
        'Cable subscription successful',
        transref
      );
    },

    async buyElectricity({ discoId, meterNumber, meterType, amount, phone, transref }) {
      return pay(
        {
          serviceID: String(discoId),
          billersCode: String(meterNumber),
          variation_code: String(meterType || 'prepaid').toLowerCase(),
          amount: Number(amount),
          phone: phoneOr(phone),
        },
        'Electricity top-up successful',
        transref
      );
    },

    // examName carries the vtpassServiceId (e.g. "waec"); variationCode the
    // vtpassVariationCode (e.g. "waecdirect").
    async buyEpin({ examName, variationCode, quantity, phone, transref }) {
      return pay(
        {
          serviceID: String(examName),
          variation_code: String(variationCode ?? ''),
          quantity: Number(quantity),
          phone: phoneOr(phone),
        },
        'E-pin purchased successfully',
        transref
      );
    },

    async validateIuc({ smartCard, cableId }) {
      return verify(
        { billersCode: String(smartCard), serviceID: String(cableId) },
        'Unable to validate smart card'
      );
    },

    async validateMeter({ meterNumber, discoId, meterType }) {
      return verify(
        {
          billersCode: String(meterNumber),
          serviceID: String(discoId),
          type: String(meterType || 'prepaid').toLowerCase(),
        },
        'Unable to validate meter'
      );
    },

    // Asked with the request_id we sent (stored as providerRequestId). Only a
    // positively stated status is trusted; everything else stays pending.
    async requery(requestId) {
      const res = await request(`${baseUrl}/api/requery`, {
        method: 'POST',
        headers: postHeaders(),
        body: { request_id: String(requestId) },
      });
      if (res.outcome !== OK) {
        return pending('Unable to confirm transaction status with provider', {
          reason: res.reason ?? 'transport-failed',
          raw: res.body ?? res.raw ?? null,
        });
      }
      const body = res.body || {};
      const txn = txnOf(body);
      const status = String(txn?.status ?? '').toLowerCase();
      if (codeOf(body) === '000' && DELIVERED.has(status)) {
        return success('Transaction confirmed as delivered by provider', {
          reference: txn?.transactionId ?? null,
          raw: body,
          earning: extractEarning(txn),
        });
      }
      if (codeOf(body) === '000' && NOT_DELIVERED.has(status)) {
        return failed(extractMessage(body.response_description, 'Transaction failed'), { raw: body });
      }
      return pending('Unable to positively confirm transaction status with provider', {
        reason: 'unconfirmed',
        raw: body,
      });
    },

    // ── Discovery (no credentials needed) ─────────────────────────
    async listCategories() {
      const out = await discover('service-categories', 'Could not reach VTpass');
      if (!out.ok) return out;
      const list = Array.isArray(out.content) ? out.content : [];
      return { ok: true, items: list.map((c) => ({ identifier: c.identifier, name: c.name })) };
    },

    async listServices(identifier) {
      const out = await discover(
        `services?identifier=${encodeURIComponent(identifier)}`,
        'Could not reach VTpass'
      );
      if (!out.ok) return out;
      const list = Array.isArray(out.content) ? out.content : [];
      return {
        ok: true,
        items: list.map((s) => ({
          serviceID: s.serviceID,
          name: s.name,
          minimumAmount: numOrNull(s.minimium_amount ?? s.minimum_amount),
          maximumAmount: numOrNull(s.maximum_amount),
          image: s.image ?? null,
        })),
      };
    },

    // Amounts come off the wire, never from the code name: VTpass variation
    // codes do not reliably describe the plan they sell.
    async listVariations(serviceID) {
      const out = await discover(
        `service-variations?serviceID=${encodeURIComponent(serviceID)}`,
        'Could not reach VTpass'
      );
      if (!out.ok) return out;
      const list = out.content.variations ?? out.content.varations ?? [];
      return {
        ok: true,
        items: list.map((v) => ({
          variationCode: v.variation_code,
          name: v.name,
          amount: Number(v.variation_amount),
          fixedPrice: String(v.fixedPrice ?? '').toLowerCase() === 'yes',
        })),
      };
    },
  };
}

module.exports = { create, interpret, extractEarning, buildRequestId, NOT_PROCESSED };
