const crypto = require('crypto');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = JSON.parse(event.body || '{}');

    // Must match create-razorpay-order: the correct secret is in the _12 var.
    const secret = (process.env.RAZORPAY_KEY_SECRET12 || process.env.RAZORPAY_KEY_SECRET || '').trim();
    if (!secret) {
      console.error('[Razorpay] Missing RAZORPAY_KEY_SECRET env variable');
      return {
        statusCode: 500,
        body: JSON.stringify({ success: false, message: 'Payment not configured on server' })
      };
    }

    const cleanSecret = secret.trim();
    const hmac = crypto.createHmac('sha256', cleanSecret);
    hmac.update(razorpay_order_id + '|' + razorpay_payment_id);
    const generated_signature = hmac.digest('hex');

    if (generated_signature === razorpay_signature) {
      console.log('[Razorpay] Payment verified successfully for order:', razorpay_order_id);
      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ success: true, message: 'Payment verified successfully' })
      };
    } else {
      console.warn('[Razorpay] Invalid signature:', { generated_signature, razorpay_signature });
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ success: false, message: 'Invalid signature' })
      };
    }
  } catch (error) {
    console.error('Razorpay verification error:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({ success: false, message: 'Verification failed' })
    };
  }
};
