const crypto = require('crypto');

const FLW_BASE = 'https://api.flutterwave.com/v3';

// Ticket price in naira. Set TICKET_PRICE_NGN in your env vars to change it.
// The server decides the amount — never the browser.
const TICKET_PRICE = Number(process.env.TICKET_PRICE_NGN || 200);

async function flw(path, options = {}) {
  const res = await fetch(FLW_BASE + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

function siteUrl(req) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'https';
  return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
}

// A fresh reference per payment attempt. It starts with the ticket code so we
// can always find the registration it belongs to: BTC-XXXXXXXX-a1b2c3d4
function newTxRef(ticketCode) {
  return `${ticketCode}-${crypto.randomBytes(4).toString('hex')}`;
}

function ticketCodeFromTxRef(txRef) {
  const m = /^(BTC-[A-Z0-9]{8})-/.exec(txRef || '');
  return m ? m[1] : null;
}

// Creates the Flutterwave hosted-checkout link. The customer is sent here to pay.
async function createPaymentLink({ req, registration, editionName, txRef }) {
  const { ok, body } = await flw('/payments', {
    method: 'POST',
    body: JSON.stringify({
      tx_ref: txRef,
      amount: TICKET_PRICE,
      currency: 'NGN',
      redirect_url: `${siteUrl(req)}/payment-complete.html`,
      payment_options: 'card,banktransfer,ussd',
      customer: {
        email: registration.email,
        name: registration.full_name,
        phonenumber: registration.phone
      },
      customizations: {
        title: 'Beyond The Classroom with MayorCity',
        description: `${editionName || 'Monthly edition'} — event ticket`
      },
      // Checkout closes after 15 min, inside our 20-minute spot hold.
      configurations: { session_duration: 15, max_retry_attempt: 3 }
    })
  });
  if (!ok || !body.data || !body.data.link) {
    throw new Error((body && body.message) || 'Could not create payment link');
  }
  return body.data.link;
}

// Asks Flutterwave directly whether a payment really succeeded.
// Use transactionId when you have it (redirect / webhook), otherwise txRef.
async function verifyTransaction({ transactionId, txRef }) {
  const path = transactionId
    ? `/transactions/${encodeURIComponent(transactionId)}/verify`
    : `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`;
  const { ok, body } = await flw(path);
  if (!ok || !body.data) return null;
  return body.data;
}

// Verify with Flutterwave, check amount + currency, then mark the
// registration as paid. Safe to call many times for the same payment.
async function confirmFromFlutterwave(supabase, { transactionId, txRef }) {
  const data = await verifyTransaction({ transactionId, txRef });
  if (!data) return { ok: false, reason: 'NOT_FOUND' };
  if (data.status !== 'successful') return { ok: false, reason: 'NOT_SUCCESSFUL' };
  if (data.currency !== 'NGN' || Number(data.amount) < TICKET_PRICE) {
    return { ok: false, reason: 'AMOUNT_MISMATCH' };
  }

  // Trust Flutterwave's tx_ref, not whatever was in the URL.
  const code = ticketCodeFromTxRef(data.tx_ref);
  if (!code) return { ok: false, reason: 'UNKNOWN_REFERENCE' };

  const { data: registration, error } = await supabase
    .rpc('confirm_payment', {
      p_ticket_code: code,
      p_flw_id: String(data.id),
      p_amount: Number(data.amount),
      p_tx_ref: data.tx_ref
    })
    .single();

  if (error) {
    console.error('confirm_payment failed', { tx_ref: data.tx_ref, flw_id: data.id, error: error.message });
    return { ok: false, reason: 'CONFIRM_FAILED', paidButUnconfirmed: true, flwId: data.id, txRef: data.tx_ref };
  }
  return { ok: true, registration };
}

module.exports = { TICKET_PRICE, newTxRef, createPaymentLink, confirmFromFlutterwave };
