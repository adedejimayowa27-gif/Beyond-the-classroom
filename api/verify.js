const { createClient } = require('@supabase/supabase-js');
const { generateTicketPdf } = require('../lib/generateTicket');
const { confirmFromFlutterwave } = require('../lib/flutterwave');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Step 2 of 2. Flutterwave sends the customer back to /payment-complete.html
// with ?status=...&tx_ref=...&transaction_id=...; that page calls this route.
// We never trust the URL — we ask Flutterwave whether the payment is real.
module.exports = async (req, res) => {
  const { status, tx_ref, transaction_id } = req.query || {};

  if (status === 'cancelled') {
    return res.status(200).json({ cancelled: true });
  }
  if (!tx_ref && !transaction_id) {
    return res.status(400).json({ error: 'Missing payment reference.' });
  }

  const result = await confirmFromFlutterwave(supabase, {
    transactionId: transaction_id,
    txRef: tx_ref
  });

  if (!result.ok) {
    if (result.paidButUnconfirmed) {
      return res.status(500).json({
        error: `Your payment went through but we couldn't issue the ticket automatically. Please contact us with this reference: ${result.txRef}`
      });
    }
    const messages = {
      NOT_SUCCESSFUL: 'This payment was not completed. You have not been charged for a ticket — please go back and try again.',
      AMOUNT_MISMATCH: 'The amount paid does not match the ticket price. Please contact us with your payment reference.',
      NOT_FOUND: 'We could not find that payment yet. If you were charged, wait a minute and refresh this page.'
    };
    return res.status(402).json({ error: messages[result.reason] || 'We could not confirm this payment.' });
  }

  const registration = result.registration;
  const { data: edition } = await supabase
    .from('editions')
    .select('*')
    .eq('id', registration.edition_id)
    .single();

  try {
    const pdfBytes = await generateTicketPdf({ edition, registration });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="ticket-${registration.ticket_code}.pdf"`);
    res.setHeader('X-Ticket-Code', registration.ticket_code);
    return res.status(200).send(Buffer.from(pdfBytes));
  } catch (pdfErr) {
    return res.status(200).json({
      warning: 'Payment confirmed, but the ticket could not be rendered right now. Use your ticket code on the Re-download page.',
      ticket_code: registration.ticket_code
    });
  }
};
