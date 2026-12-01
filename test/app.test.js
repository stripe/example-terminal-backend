import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createApp } from '../app.js';

class FakeStripeError extends Error {
  type = 'StripeInvalidRequestError';
}

const calls = [];
let nextError = null;

function fake(name, result) {
  return async (...args) => {
    calls.push({ name, args });
    if (nextError) {
      throw nextError;
    }
    return typeof result === 'function' ? result(...args) : result;
  };
}

const intent = { id: 'pi_123', client_secret: 'pi_123_secret' };
const stripe = {
  terminal: {
    connectionTokens: { create: fake('connectionTokens.create', { secret: 'pst_test_123' }) },
    readers: { create: fake('readers.create', { id: 'tmr_123', object: 'terminal.reader' }) },
    locations: {
      list: fake('locations.list', { data: [{ id: 'tml_1' }, { id: 'tml_2' }] }),
      create: fake('locations.create', (params) => ({ id: 'tml_123', ...params })),
    },
  },
  paymentIntents: {
    create: fake('paymentIntents.create', intent),
    capture: fake('paymentIntents.capture', intent),
    cancel: fake('paymentIntents.cancel', intent),
    update: fake('paymentIntents.update', intent),
  },
  setupIntents: { create: fake('setupIntents.create', { id: 'seti_123', client_secret: 'seti_123_secret' }) },
  customers: {
    list: fake('customers.list', { data: [] }),
    create: fake('customers.create', { id: 'cus_123' }),
  },
  paymentMethods: {
    attach: fake('paymentMethods.attach', { id: 'pm_123', customer: { id: 'cus_123' } }),
  },
};

let server;
let baseUrl;

before(async () => {
  server = createApp({ stripe, apiKey: 'sk_test_123' }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});

after(() => server.close());

beforeEach(() => {
  calls.length = 0;
  nextError = null;
});

function postJson(path, body) {
  return fetch(baseUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function postForm(path, body) {
  return fetch(baseUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
}

async function expectJson(response, status, body) {
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(await response.json(), body);
}

function lastCall() {
  return calls.at(-1);
}

describe('request encodings', () => {
  it('accepts JSON bodies', async () => {
    const response = await postJson('/create_payment_intent', {
      amount: 1000,
      currency: 'eur',
      payment_method_types: ['card_present', 'interac_present'],
      payment_method_options: { card_present: { request_extended_authorization: true } },
    });

    await expectJson(response, 200, { intent: 'pi_123', secret: 'pi_123_secret' });
    assert.deepEqual(lastCall().args[0], {
      allowed_payment_method_types: ['card_present', 'interac_present'],
      capture_method: 'manual',
      amount: 1000,
      currency: 'eur',
      description: 'Example PaymentIntent',
      payment_method_options: { card_present: { request_extended_authorization: true } },
      receipt_email: undefined,
    });
  });

  it('accepts form-encoded bodies with nested and array keys', async () => {
    const response = await postForm(
      '/create_payment_intent',
      'amount=1000&payment_method_types[]=card_present&payment_method_options[card_present][request_extended_authorization]=true',
    );

    await expectJson(response, 200, { intent: 'pi_123', secret: 'pi_123_secret' });
    const params = lastCall().args[0];
    assert.equal(params.amount, '1000');
    assert.deepEqual(params.allowed_payment_method_types, ['card_present']);
    assert.deepEqual(params.payment_method_options, { card_present: { request_extended_authorization: 'true' } });
  });

  it('accepts an empty body', async () => {
    const response = await fetch(`${baseUrl}/connection_token`, { method: 'POST' });

    await expectJson(response, 200, { secret: 'pst_test_123' });
  });

  it('rejects malformed JSON with a JSON error', async () => {
    const response = await postJson('/connection_token', '{"amount":');

    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /^Error parsing JSON request body!/);
  });

  it('rejects a JSON body that is not an object', async () => {
    const response = await postJson('/connection_token', [1, 2]);

    await expectJson(response, 400, { error: 'Error parsing JSON request body! Expected a JSON object.' });
  });
});

describe('endpoints', () => {
  it('registers a reader', async () => {
    const response = await postForm('/register_reader', 'registration_code=simulated-wpe&label=Front&location=tml_1');

    await expectJson(response, 200, { id: 'tmr_123', object: 'terminal.reader' });
    assert.deepEqual(lastCall().args[0], { registration_code: 'simulated-wpe', label: 'Front', location: 'tml_1' });
  });

  it('captures a PaymentIntent with an optional amount', async () => {
    await expectJson(await postJson('/capture_payment_intent', { payment_intent_id: 'pi_123' }), 200, {
      intent: 'pi_123',
      secret: 'pi_123_secret',
    });
    assert.deepEqual(lastCall().args, ['pi_123', {}]);

    await postJson('/capture_payment_intent', { payment_intent_id: 'pi_123', amount_to_capture: 500 });
    assert.deepEqual(lastCall().args, ['pi_123', { amount_to_capture: 500 }]);
  });

  it('cancels a PaymentIntent', async () => {
    const response = await postForm('/cancel_payment_intent', 'payment_intent_id=pi_123');

    await expectJson(response, 200, { intent: 'pi_123', secret: 'pi_123_secret' });
    assert.deepEqual(lastCall(), { name: 'paymentIntents.cancel', args: ['pi_123'] });
  });

  it('updates only the receipt email of a PaymentIntent', async () => {
    const response = await postJson('/update_payment_intent', {
      payment_intent_id: 'pi_123',
      receipt_email: 'jenny@example.com',
      amount: 1,
    });

    await expectJson(response, 200, { intent: 'pi_123', secret: 'pi_123_secret' });
    assert.deepEqual(lastCall().args, ['pi_123', { receipt_email: 'jenny@example.com' }]);
  });

  it('creates a SetupIntent', async () => {
    const response = await postJson('/create_setup_intent', { customer: 'cus_123' });

    await expectJson(response, 200, { intent: 'seti_123', secret: 'seti_123_secret' });
    assert.deepEqual(lastCall().args[0], {
      allowed_payment_method_types: ['card_present'],
      customer: 'cus_123',
      description: undefined,
      on_behalf_of: undefined,
    });
  });

  it('attaches a PaymentMethod to the example customer', async () => {
    const response = await postJson('/attach_payment_method_to_customer', { payment_method_id: 'pm_123' });

    await expectJson(response, 200, { id: 'pm_123', customer: { id: 'cus_123' } });
    assert.deepEqual(
      calls.map((call) => call.name),
      ['customers.list', 'customers.create', 'paymentMethods.attach'],
    );
    assert.deepEqual(lastCall().args, ['pm_123', { customer: 'cus_123', expand: ['customer'] }]);
  });

  it('lists Locations', async () => {
    const response = await fetch(`${baseUrl}/list_locations`);

    await expectJson(response, 200, [{ id: 'tml_1' }, { id: 'tml_2' }]);
  });

  it('creates a Location from a form-encoded address', async () => {
    const response = await postForm('/create_location', 'display_name=HQ&address[line1]=1 Main St&address[country]=US');

    await expectJson(response, 200, { id: 'tml_123', display_name: 'HQ', address: { line1: '1 Main St', country: 'US' } });
  });

  it('serves the landing page', async () => {
    const response = await fetch(baseUrl);

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/html/);
  });

  it('answers CORS preflight requests', async () => {
    const response = await fetch(`${baseUrl}/connection_token`, { method: 'OPTIONS' });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(response.headers.get('allow'), 'GET, POST, OPTIONS');
  });
});

describe('errors', () => {
  for (const [path, param] of [
    ['/register_reader', 'registration_code'],
    ['/create_payment_intent', 'amount'],
    ['/capture_payment_intent', 'payment_intent_id'],
    ['/cancel_payment_intent', 'payment_intent_id'],
    ['/update_payment_intent', 'payment_intent_id'],
    ['/attach_payment_method_to_customer', 'payment_method_id'],
  ]) {
    it(`returns 400 when ${path} is missing ${param}`, async () => {
      await expectJson(await postJson(path, {}), 400, { error: `Missing required parameter(s): '${param}'` });
      assert.equal(calls.length, 0);
    });
  }

  it('lists every missing parameter', async () => {
    await expectJson(await postJson('/create_location', {}), 400, {
      error: "Missing required parameter(s): 'display_name', 'address'",
    });
  });

  it('returns Stripe errors as 402', async () => {
    nextError = new FakeStripeError('No such payment_intent');

    await expectJson(await postJson('/capture_payment_intent', { payment_intent_id: 'pi_missing' }), 402, {
      error: 'Error capturing PaymentIntent! No such payment_intent',
    });
  });

  it('returns unexpected errors as 500', async () => {
    nextError = new Error('boom');

    await expectJson(await postJson('/connection_token', {}), 500, { error: 'boom' });
  });

  it('returns 404 for unknown routes', async () => {
    await expectJson(await postJson('/nope', {}), 404, { error: 'Not found: POST /nope' });
  });

  for (const [apiKey, message] of [
    [undefined, /empty secret key/],
    ['pk_test_123', /publishable key/],
    ['sk_live_123', /live mode secret key/],
  ]) {
    it(`rejects ${apiKey ?? 'a missing'} API key`, async () => {
      const app = createApp({ stripe: null, apiKey }).listen(0);
      await new Promise((resolve) => app.once('listening', resolve));
      try {
        const response = await fetch(`http://localhost:${app.address().port}/connection_token`, { method: 'POST' });

        assert.equal(response.status, 400);
        assert.match((await response.json()).error, message);
      } finally {
        app.close();
      }
    });
  }
});
