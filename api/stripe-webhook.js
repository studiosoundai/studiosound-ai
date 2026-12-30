// api/stripe-webhook.js
// Receives events from Stripe and updates plans, top-up credits and Label seats in Supabase.
// Authenticity: we re-fetch every event from Stripe's API by its ID before acting on it,
// so forged requests are ignored (they won't exist at Stripe).

import { stripe } from './_billing.js';
import { processBillingEvent } from './_billing-events.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const id = req.body?.id;
  if (typeof id !== 'string' || !/^evt_[A-Za-z0-9]+$/.test(id)) return res.status(400).json({ error: 'Invalid event' });
  try {
    // Retain server-to-server event verification; never trust the posted snapshot.
    const event = await stripe(`events/${id}`);
    await processBillingEvent(event);
    return res.status(200).json({ received: true });
  } catch (error) {
    console.error('Webhook processing failed:', error.message);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
}
