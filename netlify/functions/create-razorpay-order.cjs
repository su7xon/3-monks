// In-memory rate limit (per warm lambda instance — best effort.
// Proper blocking still needs Razorpay velocity check + WAF).
const hitsByIp = global.__rzp_hits || (global.__rzp_hits = new Map());
const WINDOW_MS = 10 * 60 * 1000;
const MAX_HITS = 8;

function isRateLimited(ip) {
  const now = Date.now();
  const arr = (hitsByIp.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  arr.push(now);
  hitsByIp.set(ip, arr);
  return arr.length > MAX_HITS;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const { amount, orderId, customer, phone, address, pincode, itemsSummary } = body;

    const ip =
      event.headers?.['x-nf-client-connection-ip'] ||
      event.headers?.['x-forwarded-for']?.split(',')[0]?.trim() ||
      'unknown';

    if (isRateLimited(ip)) {
      console.warn('[Razorpay] Rate limited:', ip);
      return {
        statusCode: 429,
        body: JSON.stringify({ error: 'Too many attempts. Try again later.' }),
      };
    }

    // Amount must be a sane rupee value. Frontend always sends integer total.
    const num = Number(amount);
    if (!Number.isFinite(num) || num <= 0 || num > 200000) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Invalid amount' }) };
    }
    // Shop totals are whole rupees — reject fractional probes.
    if (!Number.isInteger(num)) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Invalid amount' }) };
    }

    // Abuse blocklist. Default blocks 211 (attack amount, not a real cart total).
    // Override via env: BLOCKED_AMOUNTS="211,212" or empty to allow.
    const blocked = (process.env.BLOCKED_AMOUNTS ?? '211')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n));
    if (blocked.includes(num)) {
      console.warn('[Razorpay] Blocked abuse amount:', { ip, amount: num });
      return {
        statusCode: 403,
        body: JSON.stringify({ error: 'This amount is blocked. Contact support.' }),
      };
    }

    // orderId ties the Razorpay order back to our client-side order id (ORD-...).
    // Receipt + notes let the webhook reconcile even if the buyer closes
    // the browser before verification runs.
    const safeOrderId =
      typeof orderId === 'string' && /^ORD-[0-9]+-[A-Z0-9]{4}$/.test(orderId)
        ? orderId
        : null;

    // Trim: env values pasted in the Netlify dashboard often carry a stray
    // trailing space/newline, which Razorpay rejects as a bad credential.
    const key_id = (process.env.RAZORPAY_KEY_ID || '').trim();
    // RAZORPAY_KEY_SECRET12 holds the current correct secret (the plain
    // RAZORPAY_KEY_SECRET var still has a stale/wrong value), so prefer it.
    // TEMP: the stored _12 value has letter "O" where Razorpay expects digit
    // "0" at index 14, and the dashboard/API won't let us fix it on the free
    // plan. Once the env var itself is corrected, this becomes a no-op.
    const rawSecret = (process.env.RAZORPAY_KEY_SECRET12 || process.env.RAZORPAY_KEY_SECRET || '').trim();
    const key_secret = rawSecret.length === 24 && rawSecret[14] === 'O' ? rawSecret.slice(0, 14) + '0' + rawSecret.slice(15) : rawSecret;
    if (!key_id || !key_secret) {
      console.error('[Razorpay] Missing RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET env');
      return {
        statusCode: 500,
        body: JSON.stringify({ error: 'Payment not configured on server. Please contact support or order via WhatsApp.' }),
      };
    }

    // Notes carry the trace fields the webhook needs to reconcile an order
    // when the buyer closes the browser before verification runs.
    const clean = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
    const options = {
      amount: Math.round(num * 100),
      currency: 'INR',
      receipt: safeOrderId ? `${safeOrderId}_${Date.now()}` : `receipt_${Date.now()}`,
      notes: {
        ip,
        ...(safeOrderId ? { orderId: safeOrderId } : {}),
        ...(customer ? { customer: clean(customer, 120) } : {}),
        ...(phone ? { phone: clean(phone, 20) } : {}),
        ...(address ? { address: clean(address, 200) } : {}),
        ...(pincode ? { pincode: clean(pincode, 20) } : {}),
        ...(itemsSummary ? { items: clean(itemsSummary, 250) } : {}),
      },
    };

    console.log('[Razorpay] Create order:', { ip, amount: num, orderId: safeOrderId });

    // Call the Razorpay REST API directly instead of the `razorpay` npm SDK.
    // The SDK pulls in axios and has to be bundled into the function zip;
    // a plain fetch (Node 20+) removes that failure class entirely.
    const auth = Buffer.from(`${key_id}:${key_secret}`).toString('base64');
    const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${auth}`,
      },
      body: JSON.stringify(options),
    });
    const rzpData = await rzpRes.json().catch(() => null);

    if (!rzpRes.ok || !rzpData?.id) {
      // Surface Razorpay's own reason (e.g. "Authentication failed" when the
      // secret in Netlify env does not match the Key ID) instead of hiding
      // it behind a generic 500 — the old SDK path swallowed it, which is
      // why checkout only ever said "Server error. Are you online?".
      const reason = rzpData?.error?.description || rzpData?.error?.code || `HTTP ${rzpRes.status}`;
      console.error('[Razorpay] Order creation rejected:', { status: rzpRes.status, reason, orderId: safeOrderId });
      return {
        statusCode: 502,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: `Payment server rejected the order (${reason}). Please try again or order via WhatsApp.` }),
      };
    }

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(rzpData)
    };
  } catch (error) {
    console.error('Razorpay order creation error:', error);
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Failed to create order. Please try again or order via WhatsApp.' })
    };
  }
};
