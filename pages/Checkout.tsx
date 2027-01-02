
import React, { useState } from 'react';
import { useShop } from '../store';
import { useNavigate, Link } from 'react-router-dom';
import { Order, OrderStatus } from '../types';

type PaymentMethod = 'razorpay' | 'cod' | 'whatsapp';

function loadScript(src: string) {
  return new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

const Checkout: React.FC = () => {
  const { cart, clearCart, addOrder, reduceStock, deleteOrder, siteConfig, codEnabled } = useShop();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('razorpay');
  const [form, setForm] = useState({
    name: '',
    email: '',
    phone: '',
    address: '',
    city: '',
    pincode: '',
  });

  React.useEffect(() => {
    if (!codEnabled && paymentMethod === 'cod') {
      setPaymentMethod('razorpay');
    }
  }, [codEnabled, paymentMethod]);

  const total = cart.reduce((acc, item) => acc + (item.salePrice || item.price) * item.quantity, 0);
  const EXTRA_SHIPPING = 60;
  const getItemShipping = (item: { shippingCost?: number; quantity: number }) =>
    (item.shippingCost ?? 99) + Math.max(0, item.quantity - 1) * EXTRA_SHIPPING;
  const computedShipping = cart.reduce((acc, item) => acc + getItemShipping(item), 0);
  const isPrepaid = paymentMethod === 'razorpay';
  const shippingCost = isPrepaid ? 0 : computedShipping;
  const finalTotal = isPrepaid ? total : total + computedShipping;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!paymentMethod) {
      alert('Please select a payment method');
      return;
    }

    const phoneRegex = /^[0-9]{10}$/;
    if (!phoneRegex.test(form.phone.replace(/[^0-9]/g, '').slice(-10))) {
      alert('Please enter a valid 10-digit phone number');
      return;
    }

    const pincodeRegex = /^[0-9]{6}$/;
    if (!pincodeRegex.test(form.pincode)) {
      alert('Please enter a valid 6-digit pincode');
      return;
    }

    setLoading(true);

    const order: Order = {
      id: `ORD-${Date.now()}-${Math.random().toString(36).substr(2, 4).toUpperCase()}`,
      date: new Date().toISOString(),
      items: [...cart],
      total: finalTotal,
      status: OrderStatus.PENDING,
      customer: {
        name: form.name.trim(),
        email: form.email.trim(),
        phone: form.phone.trim(),
        address: `${form.address.trim()}, ${form.city.trim()}`,
        pincode: form.pincode.trim(),
      },
      paymentMethod,
    };

    // Pre-save order to Firestore before opening Razorpay so it is NEVER lost,
    // even if mobile UPI switches apps, user closes the tab, or browser reloads.
    try {
      await addOrder(order);
      try {
        localStorage.setItem('iii_monks_pending_order', JSON.stringify(order));
      } catch {}
    } catch (saveErr) {
      console.error('Failed to create initial order in Firestore:', saveErr);
      alert('Could not save order details. Please check your internet connection and try again.');
      setLoading(false);
      return;
    }

    // WhatsApp orders are manual: order is already saved above, now send the
    // full order details to the store on WhatsApp for confirmation.
    // No Razorpay charge and no stock reduction until the admin confirms.
    if (paymentMethod === 'whatsapp') {
      const itemsList = cart.map(item =>
        `• ${item.name} (${item.selectedSize}) x${item.quantity} - ₹${(item.salePrice || item.price) * item.quantity}`
      ).join('\n');

      const text = `Hyyy! 👋 I would like to make a purchase from the store.\n\n` +
        `*Order ID:* ${order.id}\n\n` +
        `*Customer Details:*\n` +
        `Name: ${form.name.trim()}\n` +
        `Phone: ${form.phone.trim()}\n` +
        `Email: ${form.email.trim()}\n` +
        `Address: ${form.address.trim()}, ${form.city.trim()} - ${form.pincode.trim()}\n\n` +
        `*Order Summary:*\n${itemsList}\n\n` +
        `*Subtotal:* ₹${total}\n` +
        `*Shipping:* ₹${computedShipping}\n` +
        `*Total Amount:* ₹${finalTotal}\n\n` +
        `*Payment Method:* Order via WhatsApp\n\n` +
        `--------------------------------\n` +
        `Please confirm my order! ✨`;

      window.open(`https://wa.me/917451861370?text=${encodeURIComponent(text)}`, '_blank');
      clearCart();
      try { localStorage.removeItem('iii_monks_pending_order'); } catch {}
      setLoading(false);
      navigate('/order-success', { state: { order, paymentMethod } });
      return;
    }

    const amountToPay = paymentMethod === 'razorpay' ? finalTotal : shippingCost;

    if (amountToPay > 0) {
      const res = await loadScript('https://checkout.razorpay.com/v1/checkout.js');
      if (!res) {
        alert('Razorpay SDK failed to load. Are you online?');
        setLoading(false);
        return;
      }

      try {
        const result = await fetch('/.netlify/functions/create-razorpay-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            amount: amountToPay,
            orderId: order.id,
            customer: form.name,
            phone: form.phone,
            address: `${form.address}, ${form.city}`,
            pincode: form.pincode,
            itemsSummary: cart.map((i) => `${i.name} (${i.selectedSize || ''}) x${i.quantity}`).join(', '),
          }),
        });

        if (result.status === 429) {
          alert('Too many attempts. Thodi der ruk ke try karo.');
          setLoading(false);
          return;
        }
        
        const data = await result.json().catch(() => null);

        if (!data || !data.id) {
          // Show the server's actual reason (e.g. Razorpay auth/config error)
          // instead of a misleading "are you online?" — the customer is
          // usually online; the payment server is what failed.
          alert(data?.error || `Payment server error (HTTP ${result.status}). Please try again in a few minutes, or order via WhatsApp.`);
          setLoading(false);
          return;
        }

        const options = {
          key: (import.meta as any).env?.VITE_RAZORPAY_KEY_ID || 'rzp_live_Ssl5rJRZ72IKfZ',
          amount: data.amount,
          currency: data.currency,
          name: 'The III Monks',
          description: paymentMethod === 'cod' ? 'Shipping & COD Charges' : 'Premium Streetwear',
          order_id: data.id,
          handler: async function (response: any) {
            try {
              const verify = await fetch('/.netlify/functions/verify-razorpay-payment', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  razorpay_payment_id: response.razorpay_payment_id,
                  razorpay_order_id: response.razorpay_order_id,
                  razorpay_signature: response.razorpay_signature,
                }),
              });
              const verifyData = await verify.json();
              
              if (verifyData.success) {
                const confirmedOrder: Order = {
                  ...order,
                  status: OrderStatus.CONFIRMED,
                  paymentId: response.razorpay_payment_id,
                  razorpayOrderId: response.razorpay_order_id,
                };
                await addOrder(confirmedOrder);
                try {
                  await reduceStock(confirmedOrder);
                } catch (stockErr) {
                  console.warn('Stock reduce warning:', stockErr);
                }
                clearCart();
                try { localStorage.removeItem('iii_monks_pending_order'); } catch {}
                setLoading(false);
                navigate('/order-success', { state: { order: confirmedOrder, paymentMethod } });
              } else {
                // Payment was captured or doubtful — update order with payment IDs
                const doubtfulOrder: Order = {
                  ...order,
                  status: OrderStatus.PENDING,
                  paymentId: response.razorpay_payment_id,
                  razorpayOrderId: response.razorpay_order_id,
                };
                await addOrder(doubtfulOrder);
                clearCart();
                try { localStorage.removeItem('iii_monks_pending_order'); } catch {}
                setLoading(false);
                navigate('/order-success', { state: { order: doubtfulOrder, paymentMethod } });
              }
            } catch (err) {
              console.error('Payment verification failed:', err);
              const doubtfulOrder: Order = {
                ...order,
                status: OrderStatus.PENDING,
                paymentId: response.razorpay_payment_id,
                razorpayOrderId: response.razorpay_order_id,
              };
              try { await addOrder(doubtfulOrder); } catch {}
              clearCart();
              try { localStorage.removeItem('iii_monks_pending_order'); } catch {}
              setLoading(false);
              navigate('/order-success', { state: { order: doubtfulOrder, paymentMethod } });
            }
          },
          prefill: {
            name: form.name,
            email: form.email,
            contact: form.phone,
          },
          theme: {
            color: '#000000',
          },
          modal: {
            ondismiss: function () {
              setLoading(false);
            },
          },
        };

        const paymentObject = new (window as any).Razorpay(options);
        paymentObject.on('payment.failed', async function (response: any) {
          alert('Payment Failed: ' + (response.error?.description || 'Unknown error'));
          setLoading(false);
        });
        paymentObject.open();
      } catch (err) {
        console.error(err);
        alert('Could not initiate payment. Please try again.');
        setLoading(false);
      }
    } else {
      const freeOrder: Order = { ...order, status: OrderStatus.CONFIRMED };
      await addOrder(freeOrder);
      await reduceStock(freeOrder);
      clearCart();
      setLoading(false);
      navigate('/order-success', { state: { order: freeOrder, paymentMethod } });
    }
  };

  if (cart.length === 0) {
    navigate('/cart');
    return null;
  }

  return (
    <div className="pt-28 md:pt-36 pb-24 bg-white min-h-screen text-black">
      <div className="max-w-7xl mx-auto px-4 md:px-6 lg:px-12">
        <h1 className="text-2xl md:text-4xl lg:text-5xl font-oswald font-bold uppercase tracking-tighter mb-6 md:mb-12 border-b-2 border-black pb-3 md:pb-4">
          Checkout
        </h1>

        <div className="flex flex-col lg:grid lg:grid-cols-12 gap-8 lg:gap-16">
          <div className="lg:col-span-7 space-y-12">

            <form id="checkout-form" onSubmit={handleSubmit} className="space-y-5">
              <div>
                <h2 className="text-sm md:text-lg font-oswald font-bold uppercase tracking-widest mb-3 md:mb-5 flex items-center gap-2">
                  <span className="w-5 h-5 bg-black text-white rounded-full flex items-center justify-center text-[10px]">1</span>
                  Shipping
                </h2>
                <div className="grid grid-cols-2 gap-x-3 md:gap-x-6 gap-y-3 md:gap-y-5">
                  <div className="col-span-2">
                    <label className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1 block">Name</label>
                    <input
                      required
                      value={form.name}
                      onChange={e => setForm({ ...form, name: e.target.value })}
                      className="w-full bg-transparent border-b border-gray-300 py-2 focus:border-black transition-colors outline-none text-sm placeholder-gray-300"
                      placeholder="Your full name"
                    />
                  </div>
                  <div className="col-span-2 md:col-span-1">
                    <label className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1 block">Email (Optional)</label>
                    <input
                      type="email"
                      value={form.email}
                      onChange={e => setForm({ ...form, email: e.target.value })}
                      className="w-full bg-transparent border-b border-gray-300 py-2 focus:border-black transition-colors outline-none text-sm placeholder-gray-300"
                      placeholder="email@example.com (Optional)"
                    />
                  </div>
                  <div className="col-span-2 md:col-span-1">
                    <label className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1 block">Phone</label>
                    <input
                      required
                      type="tel"
                      pattern="[0-9]{10}"
                      maxLength={10}
                      minLength={10}
                      title="Please enter exactly 10 digits"
                      value={form.phone}
                      onChange={e => {
                        const val = e.target.value.replace(/[^0-9]/g, '');
                        if (val.length <= 10) setForm({ ...form, phone: val });
                      }}
                      className="w-full bg-transparent border-b border-gray-300 py-2 focus:border-black transition-colors outline-none text-sm placeholder-gray-300"
                      placeholder="9XXXXXXXXX"
                    />
                  </div>
                  <div className="col-span-2">
                    <label className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1 block">Address</label>
                    <input
                      required
                      value={form.address}
                      onChange={e => setForm({ ...form, address: e.target.value })}
                      className="w-full bg-transparent border-b border-gray-300 py-2 focus:border-black transition-colors outline-none text-sm placeholder-gray-300"
                      placeholder="Street, House No."
                    />
                  </div>
                  <div className="col-span-1">
                    <label className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1 block">City</label>
                    <input
                      required
                      value={form.city}
                      onChange={e => setForm({ ...form, city: e.target.value })}
                      className="w-full bg-transparent border-b border-gray-300 py-2 focus:border-black transition-colors outline-none text-sm placeholder-gray-300"
                      placeholder="City"
                    />
                  </div>
                  <div className="col-span-1">
                    <label className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1 block">Pincode</label>
                    <input
                      required
                      type="text"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      minLength={6}
                      title="Please enter exactly 6 digits"
                      value={form.pincode}
                      onChange={e => {
                        const val = e.target.value.replace(/[^0-9]/g, '');
                        if (val.length <= 6) setForm({ ...form, pincode: val });
                      }}
                      className="w-full bg-transparent border-b border-gray-300 py-2 focus:border-black transition-colors outline-none text-sm placeholder-gray-300"
                      placeholder="6 Digit Pincode"
                    />
                  </div>
                </div>
              </div>

              <div>
                <h2 className="text-sm md:text-lg font-oswald font-bold uppercase tracking-widest mb-3 md:mb-5 flex items-center gap-2">
                  <span className="w-5 h-5 bg-black text-white rounded-full flex items-center justify-center text-[10px]">2</span>
                  Payment
                </h2>

                <div className="space-y-3">
                  <label
                    className={`block cursor-pointer border-2 transition-all duration-200 px-3 md:px-5 py-3 md:py-4 ${paymentMethod === 'razorpay' ? 'border-black bg-gray-50' : 'border-gray-200 bg-white hover:border-gray-400'}`}
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-4 h-4 border-2 border-black rounded-full flex items-center justify-center transition-all">
                        <div className={`w-2 h-2 bg-black rounded-full transition-opacity ${paymentMethod === 'razorpay' ? 'opacity-100' : 'opacity-0'}`} />
                      </div>
                      <div className="flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-oswald font-medium uppercase tracking-wider text-xs md:text-sm">Online Payment (Prepaid)</span>
                          <span className="text-[9px] font-bold uppercase tracking-wider bg-green-100 text-green-700 px-1.5 py-0.5 rounded">Free Shipping</span>
                        </div>
                        <p className="text-[10px] text-gray-400 mt-0.5">UPI, Cards, NetBanking (via Razorpay)</p>
                      </div>
                      <input
                        type="radio"
                        name="payment"
                        value="razorpay"
                        checked={paymentMethod === 'razorpay'}
                        onChange={() => setPaymentMethod('razorpay')}
                        className="hidden"
                      />
                    </div>
                  </label>

                  {codEnabled && (
                    <label
                      className={`block cursor-pointer border-2 transition-all duration-200 px-3 md:px-5 py-3 md:py-4 rounded-sm ${paymentMethod === 'cod' ? 'border-black bg-gray-50' : 'border-gray-200 bg-white hover:border-gray-400'}`}
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-4 h-4 border-2 border-black rounded-full flex items-center justify-center transition-all">
                          <div className={`w-2 h-2 bg-black rounded-full transition-opacity ${paymentMethod === 'cod' ? 'opacity-100' : 'opacity-0'}`} />
                        </div>
                        <div className="flex-1">
                          <div className="flex items-center gap-2">
                            <span className="font-oswald font-semibold uppercase tracking-wider text-xs md:text-sm">Cash on Delivery (COD)</span>
                            <span className="text-[9px] font-bold uppercase tracking-wider bg-gray-200 text-gray-700 px-1.5 py-0.5 rounded">+₹{computedShipping} Shipping</span>
                          </div>
                          <p className="text-[10px] text-gray-400 mt-0.5">Pay ₹{computedShipping} shipping now, pay remaining ₹{total} on delivery</p>
                        </div>
                        <input
                          type="radio"
                          name="payment"
                          value="cod"
                          checked={paymentMethod === 'cod'}
                          onChange={() => setPaymentMethod('cod')}
                          className="hidden"
                        />
                      </div>
                    </label>
                  )}

                  <label
                    className={`block cursor-pointer border-2 transition-all duration-200 px-3 md:px-5 py-3 md:py-4 rounded-sm ${paymentMethod === 'whatsapp' ? 'border-[#25D366] bg-green-50' : 'border-gray-200 bg-white hover:border-gray-400'}`}
                  >
                    <div className="flex items-center gap-3">
                      <div className={`w-4 h-4 border-2 rounded-full flex items-center justify-center transition-all ${paymentMethod === 'whatsapp' ? 'border-[#25D366]' : 'border-black'}`}>
                        <div className={`w-2 h-2 bg-[#25D366] rounded-full transition-opacity ${paymentMethod === 'whatsapp' ? 'opacity-100' : 'opacity-0'}`} />
                      </div>
                      <div className="flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-oswald font-semibold uppercase tracking-wider text-xs md:text-sm">Order via WhatsApp</span>
                          <span className="text-[9px] font-bold uppercase tracking-wider bg-[#25D366] text-white px-1.5 py-0.5 rounded">Chat to Confirm</span>
                        </div>
                        <p className="text-[10px] text-gray-400 mt-0.5">Your order details will be sent to us on WhatsApp</p>
                      </div>
                      <input
                        type="radio"
                        name="payment"
                        value="whatsapp"
                        checked={paymentMethod === 'whatsapp'}
                        onChange={() => setPaymentMethod('whatsapp')}
                        className="hidden"
                      />
                    </div>
                  </label>
                </div>
              </div>
            </form>
          </div>

          <div className="lg:col-span-5">
            <div className="bg-gray-50 p-4 md:p-6 lg:p-8 border border-gray-100 lg:sticky lg:top-24">
              <h2 className="text-base md:text-xl font-oswald font-bold uppercase tracking-widest mb-4 md:mb-6 border-b border-gray-200 pb-3 md:pb-4">
                Order Summary
              </h2>

              <div className="space-y-4 mb-6 max-h-[30vh] lg:max-h-[40vh] overflow-y-auto pr-1">
                {cart.map((item) => (
                  <div key={`${item.id}-${item.selectedSize}`} className="flex gap-3">
                    <div className="w-14 h-16 md:w-16 md:h-20 bg-gray-200 flex-shrink-0 overflow-hidden">
                      <img
                        src={item.images?.[0] || 'https://via.placeholder.com/64x80?text=No+Image'}
                        alt={item.name}
                        className="w-full h-full object-cover"
                      />
                    </div>
                    <div className="flex-1 min-w-0">
                      <h3 className="font-bold text-xs md:text-sm uppercase tracking-wide truncate">{item.name}</h3>
                      <p className="text-[10px] md:text-xs text-gray-500 mt-1 uppercase">Size: {item.selectedSize} | Qty: {item.quantity}</p>
                      {isPrepaid ? (
                        <p className="text-[10px] md:text-xs text-green-600 font-semibold mt-0.5">Free Shipping</p>
                      ) : (
                        <p className="text-[10px] md:text-xs text-gray-600 font-semibold mt-0.5">Shipping: ₹{getItemShipping(item)}</p>
                      )}
                      <p className="text-xs md:text-sm font-semibold mt-1 md:mt-2">₹{(item.salePrice || item.price) * item.quantity}</p>
                    </div>
                  </div>
                ))}
              </div>

              <div className="space-y-3 border-t border-gray-200 pt-4 mb-6">
                <div className="flex justify-between text-xs md:text-sm uppercase tracking-wide text-gray-600">
                  <span>Subtotal</span>
                  <span>₹{total}</span>
                </div>
                <div className="flex justify-between text-xs md:text-sm uppercase tracking-wide text-gray-600">
                  <span>Shipping</span>
                  <span className={shippingCost === 0 ? 'text-green-600 font-bold' : 'text-gray-600 font-bold'}>
                    {shippingCost === 0 ? 'FREE' : `₹${shippingCost}`}
                  </span>
                </div>
                <div className="flex justify-between text-base md:text-lg font-bold uppercase tracking-wide pt-3 border-t border-gray-200 mt-3">
                  <span>Total</span>
                  <span>₹{finalTotal}</span>
                </div>
              </div>

              <button
                type="submit"
                form="checkout-form"
                disabled={loading}
                className="w-full bg-black text-white py-3 md:py-4 font-oswald font-bold uppercase tracking-widest text-sm md:text-lg hover:bg-gray-900 transition-colors disabled:opacity-70 disabled:cursor-not-allowed"
              >
                {loading
                  ? 'PROCESSING...'
                  : paymentMethod === 'whatsapp'
                    ? 'ORDER ON WHATSAPP'
                    : paymentMethod === 'cod'
                      ? `PAY ₹${shippingCost} NOW`
                      : `PAY ₹${finalTotal}`}
              </button>

              {paymentMethod === 'whatsapp' && (
                <p className="mt-3 text-center text-[11px] md:text-xs text-gray-500">
                  We'll open WhatsApp with your order details — just press send to confirm. Total <span className="font-bold text-black">₹{finalTotal}</span> (incl. ₹{computedShipping} shipping) to be paid as guided on chat
                </p>
              )}

              {paymentMethod === 'cod' && (
                <p className="mt-3 text-center text-[11px] md:text-xs text-gray-500">
                  Pay <span className="font-bold text-black">₹{shippingCost}</span> now (Shipping), pay remaining balance <span className="font-bold text-black">₹{total}</span> when your order arrives
                </p>
              )}

              <div className="mt-6 text-center">
                <p className="text-[10px] uppercase tracking-widest text-gray-400">
                  By placing this order you agree to our terms
                </p>
                {}
                <div className="mt-8 pt-6 border-t border-gray-200 text-left">
                  <div className="bg-white border border-gray-200 rounded-lg p-4 md:p-5 shadow-sm">
                    <div className="flex justify-between items-center mb-3">
                      <div className="flex items-center gap-2 text-black">
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5 text-[#e60000]">
                          <path fillRule="evenodd" d="M9.401 3.003c1.155-2 4.043-2 5.197 0l7.355 12.748c1.154 2-.29 4.5-2.599 4.5H4.645c-2.309 0-3.752-2.5-2.598-4.5L9.4 3.003zM12 8.25a.75.75 0 01.75.75v3.75a.75.75 0 01-1.5 0V9a.75.75 0 01.75-.75zm0 8.25a.75.75 0 100-1.5.75.75 0 000 1.5z" clipRule="evenodd" />
                        </svg>
                        <span className="font-bold text-xs uppercase tracking-widest">No Returns</span>
                      </div>
                      <span className="text-[9px] font-bold uppercase tracking-widest border border-gray-300 text-gray-500 px-2 py-1 rounded-sm">
                        T&C Apply
                      </span>
                    </div>
                    <p className="text-[11px] md:text-xs text-gray-500 leading-relaxed text-left">
                      All sales are final — <strong className="text-black">no returns</strong>. Exchange is applicable only if a <strong className="text-black">damaged or incorrect product</strong> is received. <span className="text-black font-semibold">( SHIPPING FEE WILL NOT BE REFUNDED )</span> <Link to="/policy" className="text-black underline underline-offset-2 cursor-pointer hover:text-gray-700 transition-colors">Read full policy</Link>
                    </p>
                  </div>
                </div>
              </div>

            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Checkout;
