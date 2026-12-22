import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiRequest } from '../api/client.js';
import { getSocket } from '../api/socket.js';
import { ROLE_LABELS, useAuth } from '../context/AuthContext.jsx';
import { CATEGORY_LABELS, STATUS_LABELS, formatETB } from '../utils/format.js';
import { ChangeDiffBox } from '../components/ChangeDiffBox.jsx';

const CATEGORY_TABS = [
  { key: 'all', label: 'All' },
  { key: 'breakfast', label: 'Breakfast' },
  { key: 'lunch', label: 'Lunch' },
  { key: 'hot_drinks', label: 'Hot Drinks' },
  { key: 'snacks', label: 'Snacks' },
];

export function WaiterOrderPage({ role }) {
  const { user, logout } = useAuth();

  const [tab, setTab] = useState('new'); // 'new' | 'orders'
  const [category, setCategory] = useState('all');
  const [menuItems, setMenuItems] = useState([]);
  const [menuLoading, setMenuLoading] = useState(true);
  const [menuError, setMenuError] = useState('');

  // cart: { [menu_item_id]: quantity }
  const [cart, setCart] = useState({});
  const [note, setNote] = useState('');
  const [cartOpen, setCartOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [lastOrderMessage, setLastOrderMessage] = useState('');

  const [myOrders, setMyOrders] = useState([]);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersError, setOrdersError] = useState('');
  const [readyAlertOrderIds, setReadyAlertOrderIds] = useState([]);

  // Change / cancellation request modal state
  const [editingOrder, setEditingOrder] = useState(null);
  const [changeCart, setChangeCart] = useState({});
  const [cancelOrderFlag, setCancelOrderFlag] = useState(false);
  const [changeNote, setChangeNote] = useState('');
  const [changeError, setChangeError] = useState('');
  const [changeSubmitting, setChangeSubmitting] = useState(false);

  const playReadyChime = useCallback(() => {
    try {
      if (navigator.vibrate) {
        navigator.vibrate([200, 100, 200]);
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, ctx.currentTime);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.14);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.42);
    } catch {
      // Browser may block autoplay sound before interaction; visual alert still shows
    }
  }, []);

  const loadMenu = useCallback(async () => {
    setMenuLoading(true);
    setMenuError('');
    try {
      const data = await apiRequest('/menu');
      setMenuItems(data.items);
    } catch (err) {
      setMenuError(err.message);
    } finally {
      setMenuLoading(false);
    }
  }, []);

  const loadMyOrders = useCallback(async () => {
    setOrdersLoading(true);
    setOrdersError('');
    try {
      const data = await apiRequest('/orders/mine');
      setMyOrders(data.orders);
    } catch (err) {
      setOrdersError(err.message);
    } finally {
      setOrdersLoading(false);
    }
  }, []);

  useEffect(() => {
    loadMenu();
    loadMyOrders();
  }, [loadMenu, loadMyOrders]);

  useEffect(() => {
    if (tab === 'orders') {
      loadMyOrders();
    }
  }, [tab, loadMyOrders]);

  useEffect(() => {
    const socket = getSocket();

    const onPaid = (payload) => {
      if (payload?.waiter_id === user.id) loadMyOrders();
    };
    const onReady = (payload) => {
      if (payload?.waiter_id === user.id) {
        setReadyAlertOrderIds((prev) =>
          prev.includes(payload.id) ? prev : [...prev, payload.id]
        );
        playReadyChime();
        loadMyOrders();
      }
    };
    const onDelivered = (payload) => {
      if (payload?.waiter_id === user.id) {
        setReadyAlertOrderIds((prev) => prev.filter((id) => id !== payload.id));
        loadMyOrders();
      }
    };
    const refreshIfMine = (payload) => {
      if (payload?.waiter_id === user.id) loadMyOrders();
    };

    socket.on('order:paid', onPaid);
    socket.on('order:ready', onReady);
    socket.on('order:delivered', onDelivered);
    socket.on('order:change_requested', refreshIfMine);
    socket.on('order:change_reviewed', refreshIfMine);
    socket.on('order:change_confirmed', refreshIfMine);
    socket.on('order:change_seen', refreshIfMine);

    // Only remove THIS component's listeners on cleanup — keep the socket alive.
    return () => {
      socket.off('order:paid', onPaid);
      socket.off('order:ready', onReady);
      socket.off('order:delivered', onDelivered);
      socket.off('order:change_requested', refreshIfMine);
      socket.off('order:change_reviewed', refreshIfMine);
      socket.off('order:change_confirmed', refreshIfMine);
      socket.off('order:change_seen', refreshIfMine);
    };
  }, [user.id, loadMyOrders, playReadyChime]);

  const readyOrdersCount = useMemo(
    () => myOrders.filter((o) => o.status === 'ready').length,
    [myOrders]
  );

  const menuById = useMemo(() => {
    const map = new Map();
    for (const item of menuItems) {
      map.set(item.id, item);
    }
    return map;
  }, [menuItems]);

  const filteredMenu = useMemo(() => {
    if (category === 'all') return menuItems;
    return menuItems.filter((item) => item.category === category);
  }, [menuItems, category]);

  const cartLines = useMemo(() => {
    return Object.entries(cart)
      .filter(([, qty]) => qty > 0)
      .map(([idStr, qty]) => {
        const item = menuById.get(Number(idStr));
        if (!item) return null;
        return { item, quantity: qty, lineTotal: item.price * qty };
      })
      .filter(Boolean);
  }, [cart, menuById]);

  const cartCount = useMemo(
    () => cartLines.reduce((sum, line) => sum + line.quantity, 0),
    [cartLines]
  );

  const cartTotal = useMemo(
    () => cartLines.reduce((sum, line) => sum + line.lineTotal, 0),
    [cartLines]
  );

  const updateQty = (item, delta) => {
    if (!item.available && delta > 0) return;
    setLastOrderMessage('');
    setSubmitError('');
    setCart((prev) => {
      const current = prev[item.id] || 0;
      const next = Math.max(0, Math.min(99, current + delta));
      if (next === 0) {
        const copy = { ...prev };
        delete copy[item.id];
        return copy;
      }
      return { ...prev, [item.id]: next };
    });
  };

  const openChangeModal = (order) => {
    const initial = {};
    for (const line of order.items) {
      initial[line.menu_item_id] = line.quantity;
    }
    setEditingOrder(order);
    setChangeCart(initial);
    setCancelOrderFlag(false);
    setChangeNote('');
    setChangeError('');
  };

  const closeChangeModal = () => {
    if (changeSubmitting) return;
    setEditingOrder(null);
    setChangeCart({});
    setCancelOrderFlag(false);
    setChangeNote('');
    setChangeError('');
  };

  const updateChangeQty = (menuItem, delta) => {
    const current = changeCart[menuItem.id] || 0;
    const isExistingOnOrder = editingOrder?.items.some((i) => i.menu_item_id === menuItem.id);
    if (!menuItem.available && !isExistingOnOrder && delta > 0) return;

    setCancelOrderFlag(false);
    setChangeError('');
    setChangeCart((prev) => {
      const next = Math.max(0, Math.min(99, current + delta));
      if (next === 0) {
        const copy = { ...prev };
        delete copy[menuItem.id];
        return copy;
      }
      return { ...prev, [menuItem.id]: next };
    });
  };

  const changePreviewTotal = useMemo(() => {
    if (!editingOrder || cancelOrderFlag) return 0;
    const existingPriceMap = new Map(
      editingOrder.items.map((i) => [i.menu_item_id, i.unit_price])
    );
    let total = 0;
    for (const [idStr, qty] of Object.entries(changeCart)) {
      if (qty <= 0) continue;
      const id = Number(idStr);
      const price = existingPriceMap.has(id)
        ? existingPriceMap.get(id)
        : menuById.get(id)?.price || 0;
      total += price * qty;
    }
    return total;
  }, [editingOrder, cancelOrderFlag, changeCart, menuById]);

  const handleSubmitChange = async () => {
    if (!editingOrder) return;
    const items = Object.entries(changeCart)
      .filter(([, qty]) => qty > 0)
      .map(([idStr, qty]) => ({ menu_item_id: Number(idStr), quantity: qty }));

    if (!cancelOrderFlag && items.length === 0) {
      setChangeError('Keep at least 1 item or select "Request Full Cancellation".');
      return;
    }

    setChangeSubmitting(true);
    setChangeError('');
    setLastOrderMessage('');

    try {
      await apiRequest(`/orders/${editingOrder.id}/changes`, {
        method: 'POST',
        body: JSON.stringify({
          cancel_order: cancelOrderFlag,
          items: cancelOrderFlag ? [] : items,
          note: changeNote.trim() || undefined,
        }),
      });
      setLastOrderMessage(
        cancelOrderFlag
          ? `Full cancellation requested for Order #${editingOrder.id}. Waiting for order taker approval.`
          : `Change requested for Order #${editingOrder.id}. Waiting for order taker approval.`
      );
      closeChangeModal();
      await loadMyOrders();
    } catch (err) {
      setChangeError(err.message);
    } finally {
      setChangeSubmitting(false);
    }
  };

  const handleSendOrder = async () => {
    if (cartLines.length === 0) return;
    setSubmitting(true);
    setSubmitError('');
    setLastOrderMessage('');

    try {
      const payload = {
        items: cartLines.map((line) => ({
          menu_item_id: line.item.id,
          quantity: line.quantity,
        })),
        note: note.trim() || undefined,
      };

      const data = await apiRequest('/orders', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      const created = data.order;
      setCart({});
      setNote('');
      setCartOpen(false);
      setLastOrderMessage(
        `Order #${created.id} sent (${formatETB(created.total_amount)}) — waiting for cashier payment confirmation.`
      );
      await loadMyOrders();
    } catch (err) {
      setSubmitError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="page-shell waiter-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">
            {ROLE_LABELS[role]} &middot; Cash (ETB)
          </p>
          <h1>{user.name}</h1>
        </div>
        <button type="button" className="btn btn-secondary" onClick={logout}>
          Sign Out
        </button>
      </header>

      <nav className="segmented-tabs" aria-label="Waiter views">
        <button
          type="button"
          className={`tab-btn ${tab === 'new' ? 'active' : ''}`}
          onClick={() => setTab('new')}
        >
          New Order
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === 'orders' ? 'active' : ''}`}
          onClick={() => setTab('orders')}
        >
          My Orders
          {readyOrdersCount > 0 && (
            <span className="tab-count tab-count-ready">{readyOrdersCount}</span>
          )}
        </button>
      </nav>

      {readyAlertOrderIds.length > 0 && (
        <div className="ready-banner" role="alert">
          <div>
            <strong>
              Order{readyAlertOrderIds.length > 1 ? 's' : ''}{' '}
              {readyAlertOrderIds.map((id) => `#${id}`).join(', ')} ready!
            </strong>
            <div className="small">
              Go to the order taker and enter your 6-digit PIN to receive the food.
            </div>
          </div>
          <div className="ready-banner-actions">
            {tab !== 'orders' && (
              <button
                type="button"
                className="btn btn-ready btn-sm"
                onClick={() => setTab('orders')}
              >
                View
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setReadyAlertOrderIds([])}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {lastOrderMessage && (
        <div className="alert-success" role="status">
          {lastOrderMessage}
        </div>
      )}

      {tab === 'new' ? (
        <main className="waiter-menu-area">
          <div className="category-strip" role="tablist" aria-label="Menu categories">
            {CATEGORY_TABS.map((cat) => (
              <button
                key={cat.key}
                type="button"
                role="tab"
                aria-selected={category === cat.key}
                className={`pill-btn ${category === cat.key ? 'active' : ''}`}
                onClick={() => setCategory(cat.key)}
              >
                {cat.label}
              </button>
            ))}
          </div>

          {menuError && <p className="alert-error">{menuError}</p>}

          {menuLoading ? (
            <p className="muted">Loading menu...</p>
          ) : (
            <div className="menu-grid">
              {filteredMenu.map((item) => {
                const qty = cart[item.id] || 0;
                return (
                  <article
                    key={item.id}
                    className={`menu-card ${!item.available ? 'unavailable' : ''}`}
                  >
                    <div className="menu-card-info">
                      <span className="menu-category">{CATEGORY_LABELS[item.category]}</span>
                      <h3>{item.name}</h3>
                      <p className="menu-price">{formatETB(item.price)}</p>
                      {!item.available && <span className="badge-unavailable">Unavailable</span>}
                    </div>

                    <div className="qty-controls">
                      {qty > 0 ? (
                        <>
                          <button
                            type="button"
                            className="qty-btn"
                            aria-label={`Remove one ${item.name}`}
                            onClick={() => updateQty(item, -1)}
                          >
                            &minus;
                          </button>
                          <span className="qty-count">{qty}</span>
                          <button
                            type="button"
                            className="qty-btn qty-btn-add"
                            aria-label={`Add one more ${item.name}`}
                            onClick={() => updateQty(item, 1)}
                            disabled={!item.available}
                          >
                            +
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-primary btn-add-item"
                          onClick={() => updateQty(item, 1)}
                          disabled={!item.available}
                        >
                          {item.available ? 'Add' : 'Out'}
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {cartCount > 0 && (
            <div className="sticky-cart-bar">
              <div>
                <strong>
                  {cartCount} item{cartCount === 1 ? '' : 's'}
                </strong>
                <div className="cart-bar-total">{formatETB(cartTotal)}</div>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setSubmitError('');
                  setCartOpen(true);
                }}
              >
                Review &amp; Send
              </button>
            </div>
          )}

          {cartOpen && (
            <div className="sheet-backdrop" onClick={() => !submitting && setCartOpen(false)}>
              <section
                className="cart-sheet"
                role="dialog"
                aria-modal="true"
                aria-label="Order cart"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="sheet-header">
                  <h2>Your Cart</h2>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setCartOpen(false)}
                    disabled={submitting}
                  >
                    Close
                  </button>
                </div>

                <div className="cart-lines">
                  {cartLines.map(({ item, quantity, lineTotal }) => (
                    <div key={item.id} className="cart-line">
                      <div>
                        <strong>{item.name}</strong>
                        <div className="muted small">
                          {formatETB(item.price)} &times; {quantity} = {formatETB(lineTotal)}
                        </div>
                      </div>
                      <div className="qty-controls">
                        <button
                          type="button"
                          className="qty-btn"
                          onClick={() => updateQty(item, -1)}
                          disabled={submitting}
                        >
                          &minus;
                        </button>
                        <span className="qty-count">{quantity}</span>
                        <button
                          type="button"
                          className="qty-btn qty-btn-add"
                          onClick={() => updateQty(item, 1)}
                          disabled={submitting}
                        >
                          +
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                <label className="field">
                  <span>
                    {role === 'delivery' ? 'Delivery note (optional)' : 'Table / order note (optional)'}
                  </span>
                  <input
                    type="text"
                    maxLength={300}
                    placeholder={role === 'delivery' ? 'e.g. Gate 2 / phone note' : 'e.g. Table 4, less sugar'}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    disabled={submitting}
                  />
                </label>

                <div className="cart-summary-row">
                  <span>Estimated Total</span>
                  <strong>{formatETB(cartTotal)}</strong>
                </div>
                <p className="muted small">
                  Final total is confirmed by the server. Pay the cashier in cash to send the order to the kitchen.
                </p>

                {submitError && (
                  <p className="alert-error" role="alert">
                    {submitError}
                  </p>
                )}

                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  onClick={handleSendOrder}
                  disabled={submitting || cartLines.length === 0}
                >
                  {submitting ? 'Sending...' : `Send to Cashier (${formatETB(cartTotal)})`}
                </button>
              </section>
            </div>
          )}
        </main>
      ) : (
        <main className="orders-list-area">
          <div className="orders-header">
            <h2>My Orders</h2>
            <button type="button" className="btn btn-secondary btn-sm" onClick={loadMyOrders}>
              Refresh
            </button>
          </div>

          {ordersError && <p className="alert-error">{ordersError}</p>}

          {ordersLoading ? (
            <p className="muted">Loading your orders...</p>
          ) : myOrders.length === 0 ? (
            <div className="card">
              <p className="muted">No orders yet. Switch to New Order to build a cart.</p>
            </div>
          ) : (
            <div className="order-cards">
              {myOrders.map((order) => (
                <article
                  key={order.id}
                  className={`card order-card ${order.status === 'ready' ? 'card-ready-pickup' : ''}`}
                >
                  <div className="order-card-top">
                    <div>
                      <strong>Order #{order.id}</strong>
                      <div className="muted small">
                        {order.order_type === 'delivery' ? 'Delivery' : 'Dine-in'} &middot;{' '}
                        {new Date(order.created_at).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </div>
                    </div>
                    <span className={`status-badge status-${order.status}`}>
                      {STATUS_LABELS[order.status] || order.status}
                    </span>
                  </div>

                  <ul className="order-items-list">
                    {order.items.map((item) => (
                      <li key={item.id}>
                        <span>
                          {item.quantity}&times; {item.item_name}
                        </span>
                        <span>{formatETB(item.line_total)}</span>
                      </li>
                    ))}
                  </ul>

                  {order.note && <p className="muted small order-note">Note: {order.note}</p>}

                  {order.status === 'ready' && (
                    <p className="ready-inline-note small">
                      Ready! Enter your 6-digit PIN on the order taker&apos;s screen to pick up.
                      Extra items must be placed as a new order.
                    </p>
                  )}

                  {order.changes?.length > 0 && (
                    <div className="changes-stack">
                      {order.changes.map((c) => (
                        <ChangeDiffBox key={c.id} change={c} />
                      ))}
                    </div>
                  )}

                  {order.status === 'in_progress' &&
                    !order.changes?.some(
                      (c) => c.status === 'pending_approval' || c.status === 'approved'
                    ) && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm btn-block"
                        onClick={() => openChangeModal(order)}
                      >
                        Request Change / Cancel
                      </button>
                    )}

                  <div className="order-card-footer">
                    <span>Total</span>
                    <strong>{formatETB(order.total_amount)}</strong>
                  </div>
                </article>
              ))}
            </div>
          )}
        </main>
      )}

      {editingOrder && (
        <div className="sheet-backdrop" onClick={closeChangeModal}>
          <section
            className="cart-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Request order change"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sheet-header">
              <h2>Change Order #{editingOrder.id}</h2>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={closeChangeModal}
                disabled={changeSubmitting}
              >
                Close
              </button>
            </div>

            <label className="cancel-toggle">
              <input
                type="checkbox"
                checked={cancelOrderFlag}
                onChange={(e) => {
                  setCancelOrderFlag(e.target.checked);
                  setChangeError('');
                }}
                disabled={changeSubmitting}
              />
              <span>Request full order cancellation (refund {formatETB(editingOrder.total_amount)})</span>
            </label>

            {!cancelOrderFlag && (
              <div className="cart-lines change-menu-list">
                {menuItems.map((item) => {
                  const qty = changeCart[item.id] || 0;
                  const orig = editingOrder.items.find((i) => i.menu_item_id === item.id);
                  const displayPrice = orig ? orig.unit_price : item.price;
                  const canAdd = item.available || Boolean(orig);

                  return (
                    <div key={item.id} className="cart-line">
                      <div>
                        <strong>{item.name}</strong>
                        <div className="muted small">
                          {formatETB(displayPrice)}
                          {orig ? ` (current: ${orig.quantity})` : ''}
                          {!canAdd ? ' · Unavailable' : ''}
                        </div>
                      </div>
                      <div className="qty-controls">
                        <button
                          type="button"
                          className="qty-btn"
                          onClick={() => updateChangeQty(item, -1)}
                          disabled={changeSubmitting || qty === 0}
                        >
                          &minus;
                        </button>
                        <span className="qty-count">{qty}</span>
                        <button
                          type="button"
                          className="qty-btn qty-btn-add"
                          onClick={() => updateChangeQty(item, 1)}
                          disabled={changeSubmitting || !canAdd}
                        >
                          +
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <label className="field">
              <span>Reason / note for order taker &amp; cashier (optional)</span>
              <input
                type="text"
                maxLength={300}
                placeholder={cancelOrderFlag ? 'e.g. Customer left' : 'e.g. Swap shiro for tibs'}
                value={changeNote}
                onChange={(e) => setChangeNote(e.target.value)}
                disabled={changeSubmitting}
              />
            </label>

            <div className="cart-summary-row">
              <span>Estimated Difference</span>
              <strong>
                {changePreviewTotal - editingOrder.total_amount > 0
                  ? `+${formatETB(changePreviewTotal - editingOrder.total_amount)}`
                  : changePreviewTotal - editingOrder.total_amount < 0
                  ? `Refund ${formatETB(editingOrder.total_amount - changePreviewTotal)}`
                  : '0.00 ETB'}
              </strong>
            </div>

            {changeError && (
              <p className="alert-error" role="alert">
                {changeError}
              </p>
            )}

            <button
              type="button"
              className="btn btn-primary btn-block"
              onClick={handleSubmitChange}
              disabled={changeSubmitting}
            >
              {changeSubmitting
                ? 'Sending Request...'
                : cancelOrderFlag
                ? 'Submit Cancellation Request'
                : 'Submit Change Request'}
            </button>
          </section>
        </div>
      )}
    </div>
  );
}
