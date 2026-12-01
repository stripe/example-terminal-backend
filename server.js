import { existsSync } from 'node:fs';
import Stripe from 'stripe';
import { createApp, createStripeClient } from './app.js';

if (existsSync('.env')) {
  process.loadEnvFile();
}

const apiKey = process.env.STRIPE_ENV === 'production' ? process.env.STRIPE_SECRET_KEY : process.env.STRIPE_TEST_SECRET_KEY;
const port = process.env.PORT ?? 4567;

createApp({ stripe: createStripeClient(Stripe, apiKey), apiKey }).listen(port, () => {
  console.log(`Example Terminal backend listening on http://localhost:${port}`);
});
