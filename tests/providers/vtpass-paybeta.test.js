import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
const vtpass = require('../../src/providers/vtpass');
const paybeta = require('../../src/providers/paybeta');
const { serviceIdFor, planIdFor, optionalPlanIdFor } = require('../../src/providers/ids');
const captured = require('../fixtures/vtpass/airtime-success.json');

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });

describe('vtpass adapter', () => {
  afterEach(() => vi.restoreAllMocks());

  it('builds a request_id that starts with the Lagos minute', () => {
    // 2026-01-01T23:30Z is 00:30 on 2 Jan in Lagos (UTC+1).
    const id = vtpass.buildRequestId('pur_ab12', new Date('2026-01-01T23:30:00Z'));
    expect(id).toBe('202601020030purab12');
  });

  it('settles a delivered purchase and tags it with the request id', async () => {
    let sent;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      sent = { url, headers: init.headers, body: JSON.parse(init.body) };
      return reply(captured);
    });
    const out = await vtpass.create({}).buyAirtime({ networkId: 'mtn', phone: '08011111111', amount: 100, transref: 'pur_x1' });
    expect(out.status).toBe('success');
    expect(out.providerRequestId).toBe(sent.body.request_id);
    expect(sent.url).toMatch(/\/api\/pay$/);
    expect(sent.headers['api-key']).toBeTruthy();
    expect(sent.headers['secret-key']).toBeTruthy();
    expect(out.earning.earning).toBe(3.5);
  });

  it('refunds only on codes that mean "not processed"', () => {
    const ok = (body) => vtpass.interpret({ outcome: 'ok', body }, 'm', 'r').status;
    expect(ok({ code: '016' })).toBe('failed');
    expect(ok({ code: '018' })).toBe('failed');
    expect(ok({ code: '099' })).toBe('pending');
    expect(ok({ code: '014' })).toBe('pending');
    expect(ok({ code: '000', content: { transactions: { status: 'pending' } } })).toBe('pending');
    expect(ok({ code: '000', content: { transactions: { status: 'reversed' } } })).toBe('failed');
    expect(vtpass.interpret({ outcome: 'unknown', reason: 'timeout' }, 'm', 'r').providerRequestId).toBe('r');
  });

  it('verifies a meter and exposes the customer name as data.name', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply({ code: '000', content: { Customer_Name: 'JOHN DOE' } }));
    const out = await vtpass.create({}).validateMeter({ meterNumber: '123', discoId: 'ikeja-electric', meterType: 'prepaid' });
    expect(out).toMatchObject({ valid: true, data: { name: 'JOHN DOE' } });
  });

  it('treats a verify with content.error as invalid', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply({ code: '000', content: { error: 'Invalid meter' } }));
    const out = await vtpass.create({}).validateMeter({ meterNumber: '1', discoId: 'ikeja-electric' });
    expect(out).toMatchObject({ valid: false, message: 'Invalid meter' });
  });
});

describe('paybeta adapter', () => {
  beforeEach(() => {
    process.env.PROVIDER_PAYBETA_API_KEY = 'pb-key';
    paybeta.clearPackageCache();
  });
  afterEach(() => vi.restoreAllMocks());

  it('buys airtime with our transref as the reference', async () => {
    let sent;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      sent = { url, headers: init.headers, body: JSON.parse(init.body) };
      return reply({ status: 'successful', data: { amount: 100, chargedAmount: 97, commission: 3, transactionId: 'T1' } });
    });
    const out = await paybeta.create({}).buyAirtime({ networkId: 'mtn_vtu', phone: '08011111111', amount: 100, transref: 'pur_a1' });
    expect(sent.url).toMatch(/\/v2\/airtime\/purchase$/);
    expect(sent.headers['P-API-KEY']).toBe('pb-key');
    expect(sent.body).toEqual({ service: 'mtn_vtu', phoneNumber: '08011111111', amount: 100, reference: 'pur_a1' });
    expect(out).toMatchObject({ status: 'success', providerRequestId: 'pur_a1', reference: 'T1' });
    expect(out.earning).toMatchObject({ earning: 3, amountCharged: 97, reportedEarning: 3 });
  });

  it('prices a data purchase from the PayBeta package list', async () => {
    const calls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (url.endsWith('/data-bundle/list')) {
        return reply({ status: 'successful', data: { packages: [{ code: 'MTN1GB', description: '1GB', price: '295' }] } });
      }
      return reply({ status: 'successful', data: {} });
    });
    const out = await paybeta.create({}).buyData({ networkId: 'mtn_data', phone: '08011111111', planId: 'MTN1GB', transref: 'pur_d1' });
    expect(out.status).toBe('success');
    expect(calls[1].body).toMatchObject({ service: 'mtn_data', code: 'MTN1GB', amount: 295, reference: 'pur_d1' });
  });

  it('fails (refundable) without calling purchase when the package is unknown', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      reply({ status: 'successful', data: { packages: [] } })
    );
    const out = await paybeta.create({}).buyData({ networkId: 'mtn_data', phone: '0801', planId: 'NOPE', transref: 'pur_d2' });
    expect(out.status).toBe('failed');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('validates before buying electricity and passes name + address through', async () => {
    const calls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (url.endsWith('/electricity/validate')) {
        return reply({ status: 'successful', data: { customerName: 'JANE', customerAddress: '1 Road' } });
      }
      return reply({ status: 'successful', data: { token: '1111-2222' } });
    });
    const out = await paybeta.create({}).buyElectricity({
      discoId: 'ikeja-electric', meterNumber: '123', meterType: 'Prepaid', amount: 1000, transref: 'pur_e1',
    });
    expect(out.status).toBe('success');
    expect(calls[1].body).toMatchObject({ customerName: 'JANE', customerAddress: '1 Road', meterType: 'prepaid', amount: 1000 });
  });

  it('keeps pending and unrecognised responses pending', () => {
    const st = (body) => paybeta.interpret({ outcome: 'ok', body }, 'm', 'r').status;
    expect(st({ status: 'pending' })).toBe('pending');
    expect(st({ status: 'weird' })).toBe('pending');
    expect(st({ status: 'failed' })).toBe('failed');
  });

  it('requery maps 00 / 02 / 99', async () => {
    const p = paybeta.create({});
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ code: '00', data: {} }));
    expect((await p.requery('pur_1')).status).toBe('success');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ code: '02' }));
    expect((await p.requery('pur_1')).status).toBe('failed');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ code: '99' }));
    expect((await p.requery('pur_1')).status).toBe('pending');
  });

  it('requery believes a reversal: paymentStatus, a 4xx failed body, never a 5xx', async () => {
    const p = paybeta.create({});
    // "00" at the top but the payment itself was reversed: money came back.
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({
      status: 'successful', code: '00',
      data: { paymentStatus: 'Reversed', customerId: '08012345678', product: 'MTN AIRTIME', amount: 100 },
    }));
    const reversed = await p.requery('pur_1');
    expect(reversed.status).toBe('failed');
    expect(reversed.message).toMatch(/Reversed/);
    expect(reversed.details).toMatchObject({ paymentStatus: 'Reversed', customerId: '08012345678' });

    // PayBeta answers a failed transaction with a 4xx whose body says so.
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ status: 'failed', code: '02', message: 'Transaction failed' }, 400));
    expect((await p.requery('pur_1')).status).toBe('failed');

    // A 4xx with no verdict in it is still "could not confirm".
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ message: 'bad key' }, 401));
    expect((await p.requery('pur_1')).status).toBe('pending');

    // A 5xx is never evidence, whatever its body says.
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ code: '02' }, 502));
    expect((await p.requery('pur_1')).status).toBe('pending');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ status: 'successful', code: '00', data: { paymentStatus: 'Delivered' } }));
    expect((await p.requery('pur_1')).status).toBe('success');
  });

  it('buys a WAEC pin priced from the education list and surfaces the pin', async () => {
    process.env.PROVIDER_PAYBETA_PHONE = '08000000000';
    const calls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (url.endsWith('/education/list')) {
        return reply({ status: 'successful', products: [{ code: '5501', description: 'WAEC Result Checker PIN', price: '3400.00' }] });
      }
      return reply({ status: 'successful', data: { pin: '1234567890', serial: 'WRN1' } });
    });
    const out = await paybeta.create({}).buyEpin({ examName: 'waec', variationCode: '5501', quantity: 1, transref: 'pur_w1' });
    expect(calls[1].body).toEqual({ service: 'waec', examCode: '5501', customerId: '08000000000', amount: 3400, reference: 'pur_w1' });
    expect(out.status).toBe('success');
    expect(out.raw.pins).toEqual([{ pin: '1234567890', serial: 'WRN1' }]);
  });

  it('holds a paid exam purchase whose pin cannot be found, never refunds it', async () => {
    process.env.PROVIDER_PAYBETA_PHONE = '08000000000';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      url.endsWith('/education/list')
        ? reply({ status: 'successful', products: [{ code: '5501', price: '3400' }] })
        : reply({ status: 'successful', data: { reference: 'pur_w2' } }));
    const out = await paybeta.create({}).buyEpin({ examName: 'waec', variationCode: '5501', quantity: 1, transref: 'pur_w2' });
    expect(out.status).toBe('pending');
    expect(out.reason).toBe('pin-not-found');
    expect(out.providerRequestId).toBe('pur_w2');
  });

  it('funds a betting wallet after validating the account', async () => {
    const calls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (url.endsWith('/gaming/validate')) {
        return reply({ status: 'successful', data: { customerName: 'DAVID S', customerId: '144', minimumAmount: 100 } });
      }
      return reply({ status: 'successful', data: { amount: 500, chargedAmount: 499, commission: 1 } });
    });
    const out = await paybeta.create({}).buyBetting({ serviceId: 'sportybet', customerId: '144', amount: 500, transref: 'pur_b1' });
    expect(calls[1].url).toMatch(/\/v2\/gaming\/purchase$/);
    expect(calls[1].body).toEqual({ service: 'sportybet', customerId: '144', amount: 500, customerName: 'DAVID S', reference: 'pur_b1' });
    expect(out.status).toBe('success');
  });

  it('turns PayBeta\'s bare "Request failed" into a clear wrong-ID message', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply({ status: 'failed', message: 'Request failed', data: null }, 404));
    const out = await paybeta.create({}).validateBetting({ customerId: '1', serviceId: 'bet9ja' });
    expect(out.valid).toBe(false);
    expect(out.message).toMatch(/could not find a betting account/);
  });

  it('refuses a betting amount under the bookmaker minimum without paying', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      reply({ status: 'successful', data: { customerName: 'X', minimumAmount: 200 } })
    );
    const out = await paybeta.create({}).buyBetting({ serviceId: 'bet9ja', customerId: '1', amount: 100, transref: 'pur_b2' });
    expect(out.status).toBe('failed');
    expect(out.message).toMatch(/minimum/);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('declares one pin per purchase', () => {
    const { assertEpinQuantity } = require('../../src/models/buy');
    const p = paybeta.create({});
    expect(() => assertEpinQuantity(p, 2)).toThrow(/1 at a time/);
    expect(() => assertEpinQuantity(p, 1)).not.toThrow();
  });
});

describe('catalog columns for vtpass / paybeta', () => {
  const network = { vtpassAirtimeServiceId: 'mtn', vtpassDataServiceId: 'mtn-data', paybetaAirtimeService: 'mtn_vtu', paybetaDataService: 'mtn_data' };

  it('uses separate network columns for airtime and data', () => {
    expect(serviceIdFor('vtpass', 'airtime', network)).toBe('mtn');
    expect(serviceIdFor('vtpass', 'data', network)).toBe('mtn-data');
    expect(serviceIdFor('paybeta', 'airtime', network)).toBe('mtn_vtu');
    expect(serviceIdFor('paybeta', 'data', network)).toBe('mtn_data');
  });

  it('needs a variation code for vtpass e-pins only', () => {
    const exam = { vtpassServiceId: 'waec', vtpassVariationCode: 'waecdirect', smeapiExamProviderId: 1 };
    expect(optionalPlanIdFor('vtpass', 'epin', exam)).toBe('waecdirect');
    expect(optionalPlanIdFor('smeapi', 'epin', exam)).toBeUndefined();
    expect(() => planIdFor('vtpass', 'epin', { vtpassServiceId: 'waec' })).toThrow(/vtpassVariationCode/);
  });
});
