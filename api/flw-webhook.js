const { createClient } = require('@supabase/supabase-js');
const { confirmFromFlutterwave } = require('../lib/flutterwave');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Backup path: Flutterwave calls this server-to-server when a payment completes,
// so a guest who pays and then closes the tab still gets their ticket confirmed.
// Dashboard setting: Settings > Webhooks > URL = https://YOUR-SITE/api/flw-webhook
// and "Secret hash" = the same value as your FLW_SECRET_HASH env var.
module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).end();
  }

  const signature = req.headers['verif-hash'];
  if (!process.env.FLW_SECRET_HASH || !signature || signature !== process.env.FLW_SECRET_HASH) {
    return res.status(401).end();
  }

  let event = req.body;
  if (typeof event === 'string') {
    try { event = JSON.parse(event); } catch { return res.status(400).end(); }
  }

  try {
    if (event && event.event === 'charge.completed' && event.data && event.data.id) {
      // Re-verify with Flutterwave rather than trusting the webhook body.
      await confirmFromFlutterwave(supabase, { transactionId: event.data.id });
    }
    return res.status(200).end();
  } catch (err) {
    console.error('webhook error', err.message);
    return res.status(500).end(); // Flutterwave will retry
  }
};
