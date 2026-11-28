const { createClient } = require('@supabase/supabase-js');
const { newTxRef, createPaymentLink, TICKET_PRICE } = require('../lib/flutterwave');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Step 1 of 2. This no longer issues a ticket. It reserves a spot, asks
// Flutterwave for a payment link, and sends that link back to the browser.
// The ticket is issued by /api/verify (or /api/flw-webhook) once paid.
module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  let payload = req.body;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); }
    catch { return res.status(400).json({ error: 'Invalid request body' }); }
  }
  if (!payload || typeof payload !== 'object') {
    return res.status(400).json({ error: 'Invalid request body' });
  }

  const { edition_id, full_name, email, phone, department, photo_url, website } = payload;

  // Honeypot: bots fill the hidden field. Pretend it worked, touch nothing.
  if (website) {
    return res.status(200).json({ warning: 'Registered.', ticket_code: 'BTC-00000000' });
  }

  if (!edition_id || !full_name || !email || !phone || !department) {
    return res.status(400).json({ error: 'Please fill in all required fields.' });
  }

  // Reserve the spot (status = pending, held for 20 minutes).
  const { data: registration, error } = await supabase
    .rpc('register_applicant', {
      p_edition_id: edition_id,
      p_full_name: full_name,
      p_email: email,
      p_phone: phone,
      p_photo_url: photo_url || null,
      p_department: department
    })
    .single();

  if (error) {
    let message = 'Registration could not be completed. Please try again.';
    if (error.message.includes('BATCH_CLOSED')) {
      message = 'This batch just filled up. Please check back when the next batch opens.';
    } else if (error.message.includes('EDITION_COMPLETED')) {
      message = 'Registration for this edition is complete — all spots have been filled.';
    } else if (error.message.includes('EDITION_NOT_FOUND')) {
      message = 'This program is not open for registration right now.';
    } else if (error.message.includes('DUPLICATE_EMAIL')) {
      message = 'That email address is already registered and paid for this edition. Use /lookup.html to re-download your ticket.';
    }
    return res.status(400).json({ error: message });
  }

  const { data: edition } = await supabase
    .from('editions')
    .select('name')
    .eq('id', edition_id)
    .single();

  try {
    const txRef = newTxRef(registration.ticket_code);
    const link = await createPaymentLink({
      req,
      registration,
      editionName: edition && edition.name,
      txRef
    });

    // Remember the latest reference (handy for the lookup-page fallback).
    await supabase.from('registrations').update({ tx_ref: txRef }).eq('id', registration.id);

    return res.status(200).json({ payment_link: link, amount: TICKET_PRICE });
  } catch (err) {
    console.error('Flutterwave init failed:', err.message);
    return res.status(502).json({
      error: 'We could not start the payment. Your spot is held for a few minutes — please try again.'
    });
  }
};
