import express from 'express';
import { fileURLToPath } from 'node:url';

const STRIPE_API_VERSION = '2020-03-02';

export function createApp({ stripe, apiKey }) {
  const app = express();

  // Browsers require that external servers enable CORS when the server is at a different origin than the website.
  // https://developer.mozilla.org/en-US/docs/Web/HTTP/CORS
  // This enables the required CORS headers to allow the browser to make the requests from the JS Example App.
  app.use((req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.set('Allow', 'GET, POST, OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, X-User-Email, X-Auth-Token');
      return res.sendStatus(200);
    }
    next();
  });

  // Every endpoint accepts either JSON or form-encoded parameters.
  // Form-encoded nested keys (e.g. `address[line1]`) are parsed into objects.
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    if (req.is('application/json') && req.body !== undefined && !isPlainObject(req.body)) {
      return sendError(res, 400, 'Error parsing JSON request body! Expected a JSON object.');
    }
    next();
  });

  app.get('/', (req, res) => {
    res.sendFile(fileURLToPath(new URL('index.html', import.meta.url)));
  });

  const validateApiKey = (req, res, next) => {
    const error = apiKeyError(apiKey);
    if (error) {
      return sendError(res, 400, error);
    }
    next();
  };

  // This endpoint registers a Verifone P400 reader to your Stripe account.
  // https://stripe.com/docs/terminal/readers/connecting/verifone-p400#register-reader
  app.post('/register_reader', validateApiKey, requireParams('registration_code'), async (req, res) => {
    const { registration_code, label, location } = requestParams(req);
    const reader = await callStripe(res, 'Error registering reader!', () =>
      stripe.terminal.readers.create({ registration_code, label, location }),
    );
    if (!reader) return;

    logInfo(`Reader registered: ${reader.id}`);
    // Note that returning the Stripe reader object directly creates a dependency between your
    // backend's Stripe API version and your clients, making future upgrades more complicated.
    // All clients must also be ready for backwards-compatible changes at any time:
    // https://stripe.com/docs/upgrades#what-changes-does-stripe-consider-to-be-backwards-compatible
    res.json(reader);
  });

  // This endpoint creates a ConnectionToken, which gives the SDK permission
  // to use a reader with your Stripe account.
  // https://stripe.com/docs/terminal/sdk/js#connection-token
  // https://stripe.com/docs/terminal/sdk/ios#connection-token
  // https://stripe.com/docs/terminal/sdk/android#connection-token
  //
  // The example backend does not currently support connected accounts.
  // To create a ConnectionToken for a connected account, see
  // https://stripe.com/docs/terminal/features/connect#direct-connection-tokens
  app.post('/connection_token', validateApiKey, async (req, res) => {
    const token = await callStripe(res, 'Error creating ConnectionToken!', () =>
      stripe.terminal.connectionTokens.create(),
    );
    if (!token) return;

    res.json({ secret: token.secret });
  });

  // This endpoint creates a PaymentIntent.
  // https://stripe.com/docs/terminal/payments#create
  //
  // The example backend does not currently support connected accounts.
  // To create a PaymentIntent for a connected account, see
  // https://stripe.com/docs/terminal/features/connect#direct-payment-intents-server-side
  app.post('/create_payment_intent', validateApiKey, requireParams('amount'), async (req, res) => {
    const params = requestParams(req);
    const paymentIntent = await callStripe(res, 'Error creating PaymentIntent!', () =>
      stripe.paymentIntents.create({
        allowed_payment_method_types: params.payment_method_types ?? ['card_present'],
        capture_method: params.capture_method ?? 'manual',
        amount: params.amount,
        currency: params.currency ?? 'usd',
        description: params.description ?? 'Example PaymentIntent',
        payment_method_options: params.payment_method_options,
        receipt_email: params.receipt_email,
      }),
    );
    if (!paymentIntent) return;

    logInfo(`PaymentIntent successfully created: ${paymentIntent.id}`);
    res.json(intentResponse(paymentIntent));
  });

  // This endpoint captures a PaymentIntent.
  // https://stripe.com/docs/terminal/payments#capture
  app.post('/capture_payment_intent', validateApiKey, requireParams('payment_intent_id'), async (req, res) => {
    const { payment_intent_id: id, amount_to_capture } = requestParams(req);
    const captureParams = amount_to_capture === undefined ? {} : { amount_to_capture };
    const paymentIntent = await callStripe(res, 'Error capturing PaymentIntent!', () =>
      stripe.paymentIntents.capture(id, captureParams),
    );
    if (!paymentIntent) return;

    logInfo(`PaymentIntent successfully captured: ${id}`);
    // Optionally reconcile the PaymentIntent with your internal order system.
    res.json(intentResponse(paymentIntent));
  });

  // This endpoint cancels a PaymentIntent.
  // https://stripe.com/docs/api/payment_intents/cancel
  app.post('/cancel_payment_intent', validateApiKey, requireParams('payment_intent_id'), async (req, res) => {
    const id = requestParams(req).payment_intent_id;
    const paymentIntent = await callStripe(res, 'Error canceling PaymentIntent!', () =>
      stripe.paymentIntents.cancel(id),
    );
    if (!paymentIntent) return;

    logInfo(`PaymentIntent successfully canceled: ${id}`);
    // Optionally reconcile the PaymentIntent with your internal order system.
    res.json(intentResponse(paymentIntent));
  });

  // This endpoint creates a SetupIntent.
  // https://stripe.com/docs/api/setup_intents/create
  app.post('/create_setup_intent', validateApiKey, async (req, res) => {
    const { payment_method_types, customer, description, on_behalf_of } = requestParams(req);
    const setupIntent = await callStripe(res, 'Error creating SetupIntent!', () =>
      stripe.setupIntents.create({
        allowed_payment_method_types: payment_method_types ?? ['card_present'],
        customer,
        description,
        on_behalf_of,
      }),
    );
    if (!setupIntent) return;

    logInfo(`SetupIntent successfully created: ${setupIntent.id}`);
    res.json(intentResponse(setupIntent));
  });

  // Looks up or creates a Customer on your stripe account
  // with email "example@test.com".
  const lookupOrCreateExampleCustomer = async () => {
    const email = 'example@test.com';
    const customers = await stripe.customers.list({ email, limit: 1 });
    return customers.data[0] ?? stripe.customers.create({ email });
  };

  // This endpoint attaches a PaymentMethod to a Customer.
  // https://stripe.com/docs/terminal/payments/saving-cards#read-reusable-card
  app.post(
    '/attach_payment_method_to_customer',
    validateApiKey,
    requireParams('payment_method_id'),
    async (req, res) => {
      const paymentMethod = await callStripe(res, 'Error attaching PaymentMethod to Customer!', async () => {
        const customer = await lookupOrCreateExampleCustomer();
        return stripe.paymentMethods.attach(requestParams(req).payment_method_id, {
          customer: customer.id,
          expand: ['customer'],
        });
      });
      if (!paymentMethod) return;

      logInfo(`Attached PaymentMethod to Customer: ${paymentMethod.customer.id}`);
      // Note that returning the Stripe payment_method object directly creates a dependency between your
      // backend's Stripe API version and your clients, making future upgrades more complicated.
      // All clients must also be ready for backwards-compatible changes at any time:
      // https://stripe.com/docs/upgrades#what-changes-does-stripe-consider-to-be-backwards-compatible
      res.json(paymentMethod);
    },
  );

  // This endpoint updates the PaymentIntent represented by 'payment_intent_id'.
  // It currently only supports updating the 'receipt_email' property.
  //
  // https://stripe.com/docs/api/payment_intents/update
  app.post('/update_payment_intent', validateApiKey, requireParams('payment_intent_id'), async (req, res) => {
    const { payment_intent_id: id, receipt_email } = requestParams(req);
    const paymentIntent = await callStripe(res, `Error updating PaymentIntent ${id}.`, () =>
      stripe.paymentIntents.update(id, { receipt_email }),
    );
    if (!paymentIntent) return;

    logInfo(`Updated PaymentIntent ${id}`);
    res.json(intentResponse(paymentIntent));
  });

  // This endpoint lists the first 100 Locations. If you will have more than 100
  // Locations, you'll likely want to implement pagination in your application so that
  // you can efficiently fetch Locations as needed.
  // https://stripe.com/docs/api/terminal/locations
  app.get('/list_locations', validateApiKey, async (req, res) => {
    const locations = await callStripe(res, 'Error fetching Locations!', () =>
      stripe.terminal.locations.list({ limit: 100 }),
    );
    if (!locations) return;

    logInfo(`${locations.data.length} Locations successfully fetched`);
    res.json(locations.data);
  });

  // This endpoint creates a Location.
  // https://stripe.com/docs/api/terminal/locations
  app.post('/create_location', validateApiKey, requireParams('display_name', 'address'), async (req, res) => {
    const { display_name, address } = requestParams(req);
    const location = await callStripe(res, 'Error creating Location!', () =>
      stripe.terminal.locations.create({ display_name, address }),
    );
    if (!location) return;

    logInfo(`Location successfully created: ${location.id}`);
    res.json(location);
  });

  app.use((req, res) => {
    sendError(res, 404, `Not found: ${req.method} ${req.path}`);
  });

  // Body parser failures carry a 4xx `status`; anything else is an unexpected 500.
  app.use((err, req, res, next) => {
    const status = err.status ?? err.statusCode ?? 500;
    if (status >= 500) {
      console.error(err);
    }
    const message = err.type === 'entity.parse.failed' ? `Error parsing JSON request body! ${err.message}` : err.message;
    sendError(res, status, message);
  });

  return app;
}

export function createStripeClient(Stripe, apiKey) {
  return apiKey ? new Stripe(apiKey, { apiVersion: STRIPE_API_VERSION }) : null;
}

function apiKeyError(apiKey) {
  if (!apiKey) {
    return 'Error: you provided an empty secret key. Please provide your test mode secret key. For more information, see https://stripe.com/docs/keys';
  }
  if (apiKey.startsWith('pk')) {
    return 'Error: you used a publishable key to set up the example backend. Please use your test mode secret key. For more information, see https://stripe.com/docs/keys';
  }
  if (apiKey.startsWith('sk_live')) {
    return 'Error: you used a live mode secret key to set up the example backend. Please use your test mode secret key. For more information, see https://stripe.com/docs/keys#test-live-modes';
  }
  return null;
}

function requireParams(...names) {
  return (req, res, next) => {
    const params = requestParams(req);
    const missing = names.filter((name) => params[name] === undefined || params[name] === '');
    if (missing.length > 0) {
      return sendError(res, 400, `Missing required parameter(s): ${missing.map((name) => `'${name}'`).join(', ')}`);
    }
    next();
  };
}

// Stripe errors are returned as 402 so clients can show the Stripe error message.
// Any other error is rethrown and handled by the app's error handler.
async function callStripe(res, errorPrefix, request) {
  try {
    return await request();
  } catch (err) {
    if (err?.type?.startsWith('Stripe')) {
      sendError(res, 402, `${errorPrefix} ${err.message}`);
      return null;
    }
    throw err;
  }
}

// Query string and body parameters, with body values taking precedence.
function requestParams(req) {
  return { ...req.query, ...req.body };
}

function intentResponse(intent) {
  return { intent: intent.id, secret: intent.client_secret };
}

function sendError(res, status, message) {
  res.status(status).json({ error: logInfo(message) });
}

function logInfo(message) {
  console.log(`\n${message}\n`);
  return message;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
