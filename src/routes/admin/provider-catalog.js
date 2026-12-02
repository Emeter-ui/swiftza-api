// Read-only SME API discovery, for an operator populating smeapiDataPlanId on
// DATAPACKS rows. Same separation the requery console uses: what an upstream
// says is EVIDENCE for an operator, never an automatic change to our own
// records. Nothing in this file writes a catalog document.
//
// SME API has a flat dataplans list rather than a tiered service/variation
// hierarchy, so discovery is a single GET against /api/dataplans/. There is no
// equivalent audit endpoint (no catalog of cable/electricity/epin IDs to
// compare against), so those are entered manually in the admin CRUD.
const express = require('express');
const router = express.Router();
const providers = require('../../providers');
const { asyncHandler } = require('../../middleware');
const { providerUnavailable } = require('../../models/errors');

const upstreamFailed = (message) =>
  providerUnavailable(message || 'Could not reach SME API');

// Returns the full flat list of data plans from SME API. Used by the import
// preview and by an operator browsing plan IDs to fill in manually.
// describe(), not getProvider(): an operator must be able to inspect SME API
// while it is serving nothing, which is exactly the state they are in when
// filling the ids that would let it serve something.
router.get(
  '/providers/smeapi/dataplans',
  asyncHandler(async (req, res) => {
    const smeapi = await providers.describe('smeapi');
    const out = await smeapi.listDataPlans();
    if (!out.ok) throw upstreamFailed(out.message);
    res.json({ items: out.items });
  })
);

// ── VTpass / PayBeta discovery ─────────────────────────────────────
// Read-only lookups so an operator can copy the right service ids and
// variation / package codes into the catalog. Nothing here writes.
const { validationFailed } = require('../../models/errors');

const VTPASS_IDENTIFIERS = new Set(['airtime', 'data', 'tv-subscription', 'electricity-bill', 'education']);
const PAYBETA_KINDS = new Set(['airtime', 'data', 'cable', 'electricity', 'epin', 'betting']);
const SLUG = /^[A-Za-z0-9_-]{1,64}$/;

const requireSlug = (value, field) => {
  const v = String(value ?? '').trim();
  if (!SLUG.test(v)) throw validationFailed(`${field} is required`, { field });
  return v;
};

router.get(
  '/providers/vtpass/services',
  asyncHandler(async (req, res) => {
    const identifier = String(req.query.identifier ?? '').trim();
    if (!VTPASS_IDENTIFIERS.has(identifier)) {
      throw validationFailed(`identifier must be one of: ${[...VTPASS_IDENTIFIERS].join(', ')}`);
    }
    const out = await (await providers.describe('vtpass')).listServices(identifier);
    if (!out.ok) throw providerUnavailable(out.message);
    res.json({ items: out.items });
  })
);

router.get(
  '/providers/vtpass/variations',
  asyncHandler(async (req, res) => {
    const serviceID = requireSlug(req.query.serviceID, 'serviceID');
    const out = await (await providers.describe('vtpass')).listVariations(serviceID);
    if (!out.ok) throw providerUnavailable(out.message);
    res.json({ items: out.items });
  })
);

router.get(
  '/providers/paybeta/providers',
  asyncHandler(async (req, res) => {
    const kind = String(req.query.kind ?? '').trim();
    if (!PAYBETA_KINDS.has(kind)) {
      throw validationFailed(`kind must be one of: ${[...PAYBETA_KINDS].join(', ')}`);
    }
    const out = await (await providers.describe('paybeta')).listProviders(kind);
    if (!out.ok) throw providerUnavailable(out.message);
    res.json({ items: out.items });
  })
);

router.get(
  '/providers/paybeta/packages',
  asyncHandler(async (req, res) => {
    const kind = String(req.query.kind ?? '').trim();
    if (!['data', 'cable', 'epin'].includes(kind)) throw validationFailed('kind must be data, cable or epin');
    const service = requireSlug(req.query.service, 'service');
    const out = await (await providers.describe('paybeta')).listPackages(kind, service);
    if (!out.ok) throw providerUnavailable(out.message);
    res.json({ items: out.items });
  })
);

module.exports = router;
