import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../api/client.js';
import { createSocket } from '../api/socket.js';
import { useAuth } from '../context/AuthContext.jsx';
import { STATUS_LABELS, formatETB } from '../utils/format.js';

const KEYPAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'];
const PIN_LENGTH = 6;

const QUEUE_TABS = [
  { key: 'in_progress', label: 'In Progress' },
  { key: 'ready', label: 'Ready' },
  { key: 'delivered', label: 'Delivered' },
];

export function OrderTakerPage() {
  const { user, logout } = useAuth();

  const [tab, setTab] = useState('in_progress');
  const [orders, setOrders] = useState([]);
  const [inProgressCount, setInProgressCount] = useState(0);
  const [readyCount, setReadyCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [liveConnected, setLiveConnected] = useState(false);
  const [busyId, setBusyId] = useState(null);

  // PIN Handover Modal state
  const [handoverOrder, setHandoverOrder] = useState(null);
  const [pin, setPin] = useState('');
  const [pinError, setPinError] = useState('');
  const [pinSubmitting, setPinSubmitting] = useState(false);

  const loadOrders = useCallback(async (activeTab = tab) => {
    setError('');
    try {
      const [inProgRes, readyRes, delivRes] = await Promise.all([
        apiRequest('/orders?status=in_progress'),
        apiRequest('/orders?status=ready'),
        activeTab === 'delivered'
          ? apiRequest('/orders?status=delivered')
          : Promise.resolve(null),
      ]);

      setInProgressCount(inProgRes.orders.length);
      setReadyCount(readyRes.orders.length);

      if (activeTab === 'in_progress') {
        setOrders(inProgRes.orders);
      } else if (activeTab === 'ready') {
        setOrders(readyRes.orders);
      } else if (delivRes) {
        setOrders(delivRes.orders);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [tab]);

  useEffect(() => {
    setLoading(true);
    loadOrders(tab);
  }, [tab, loadOrders]);

  useEffect(() => {
    const socket = createSocket();

    socket.on('connect', () => setLiveConnected(true));
    socket.on('disconnect', () => setLiveConnected(false));
    socket.on('order:paid', () => loadOrders(tab));
    socket.on('order:ready', () => loadOrders(tab));
    socket.on('order:delivered', () => loadOrders(tab));

    return () => {
      socket.disconnect();
    };
  }, [tab, loadOrders]);

  const handleMarkReady = async (order) => {
    setBusyId(order.id);
    setError('');
    setMessage('');

    try {
      await apiRequest(`/orders/${order.id}/ready`, { method: 'POST' });
      setMessage(`Order #${order.id} marked ready. ${order.waiter_name} has been notified.`);
      await loadOrders(tab);
    } catch (err) {
      setError(err.message);
      await loadOrders(tab);
    } finally {
      setBusyId(null);
    }
  };

  const openHandoverModal = (order) => {
    setHandoverOrder(order);
    setPin('');
    setPinError('');
  };

  const closeHandoverModal = () => {
    if (pinSubmitting) return;
    setHandoverOrder(null);
    setPin('');
    setPinError('');
  };

  const handleKey = (key) => {
    setPinError('');
    if (key === 'C') {
      setPin('');
    } else if (key === '⌫') {
      setPin((prev) => prev.slice(0, -1));
    } else if (pin.length < PIN_LENGTH) {
      setPin((prev) => prev + key);
    }
  };

  const handleConfirmHandover = async (e) => {
    e.preventDefault();
    if (!handoverOrder) return;
    if (pin.length !== PIN_LENGTH) {
      setPinError(`Enter ${handoverOrder.waiter_name}'s 6-digit PIN.`);
      return;
    }

    setPinSubmitting(true);
    setPinError('');
    setMessage('');

    try {
      await apiRequest(`/orders/${handoverOrder.id}/deliver`, {
        method: 'POST',
        body: JSON.stringify({ pin }),
      });

      const doneOrder = handoverOrder;
      setHandoverOrder(null);
      setPin('');
      setMessage(
        `Order #${doneOrder.id} handed over to ${doneOrder.waiter_name} (Delivered).`
      );
      await loadOrders(tab);
    } catch (err) {
      setPinError(err.message);
      setPin('');
      if (err.status === 409) {
        await loadOrders(tab);
      }
    } finally {
      setPinSubmitting(false);
    }
  };

  return (
    <div className="page-shell cashier-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">
            Order Taker &middot; Paid Kitchen Orders &middot;{' '}
            <span className={liveConnected ? 'live-on' : 'live-off'}>
              {liveConnected ? 'Live' : 'Offline'}
            </span>
          </p>
          <h1>{user.name}</h1>
        </div>
        <div className="topbar-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => loadOrders(tab)}
          >
            Refresh
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={logout}>
            Sign Out
          </button>
        </div>
      </header>

      <nav className="segmented-tabs segmented-tabs-3" aria-label="Order taker tabs">
        {QUEUE_TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            className={`tab-btn ${tab === t.key ? 'active' : ''}`}
            onClick={() => {
              setMessage('');
              setTab(t.key);
            }}
          >
            {t.label}
            {t.key === 'in_progress' && inProgressCount > 0 && (
              <span className="tab-count">{inProgressCount}</span>
            )}
            {t.key === 'ready' && readyCount > 0 && (
              <span className="tab-count tab-count-ready">{readyCount}</span>
            )}
          </button>
        ))}
      </nav>

      {error && (
        <p className="alert-error" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="alert-success" role="status">
          {message}
        </p>
      )}

      <main className="orders-list-area">
        {loading ? (
          <p className="muted">Loading orders...</p>
        ) : orders.length === 0 ? (
          <div className="card">
            <p className="muted">
              {tab === 'in_progress'
                ? 'No paid orders in the kitchen right now.'
                : tab === 'ready'
                ? 'No orders waiting for waiter pickup.'
                : 'No delivered orders yet.'}
            </p>
          </div>
        ) : (
          <div className="cashier-grid">
            {orders.map((order) => {
              const isBusy = busyId === order.id;

              return (
                <article
                  key={order.id}
                  className={`card order-card ${
                    order.status === 'ready' ? 'card-ready-pickup' : ''
                  }`}
                >
                  <div className="order-card-top">
                    <div>
                      <strong>Order #{order.id}</strong>
                      <div className="muted small">
                        {order.waiter_name} (@{order.waiter_username}) &middot;{' '}
                        {order.order_type === 'delivery' ? 'Delivery' : 'Dine-in'}
                      </div>
                      <div className="muted small">
                        {order.status === 'in_progress' && order.paid_at
                          ? `Paid ${new Date(order.paid_at).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}`
                          : order.status === 'ready' && order.ready_at
                          ? `Ready ${new Date(order.ready_at).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}`
                          : order.delivered_at
                          ? `Delivered ${new Date(order.delivered_at).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}`
                          : ''}
                      </div>
                    </div>
                    <span className={`status-badge status-${order.status}`}>
                      {STATUS_LABELS[order.status] || order.status}
                    </span>
                  </div>

                  <ul className="order-items-list kitchen-items-list">
                    {order.items.map((item) => (
                      <li key={item.id}>
                        <span className="kitchen-item-name">
                          <strong>{item.quantity}&times;</strong> {item.item_name}
                        </span>
                        <span className="muted small">{formatETB(item.line_total)}</span>
                      </li>
                    ))}
                  </ul>

                  {order.note && <p className="muted small order-note">Note: {order.note}</p>}

                  {order.status === 'in_progress' && (
                    <button
                      type="button"
                      className="btn btn-primary btn-block"
                      onClick={() => handleMarkReady(order)}
                      disabled={isBusy}
                    >
                      {isBusy ? 'Updating...' : 'Ready to Deliver'}
                    </button>
                  )}

                  {order.status === 'ready' && (
                    <div className="handover-box">
                      <p className="handover-warning small">
                        Handover to <strong>{order.waiter_name}</strong> only after PIN confirmation.
                      </p>
                      <button
                        type="button"
                        className="btn btn-ready btn-block"
                        onClick={() => openHandoverModal(order)}
                      >
                        Handover (Enter Waiter PIN)
                      </button>
                    </div>
                  )}

                  {order.status === 'delivered' && (
                    <p className="muted small delivered-stamp">
                      Handed over to {order.waiter_name} &middot; Closed (cannot reopen)
                    </p>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </main>

      {handoverOrder && (
        <div className="sheet-backdrop" onClick={closeHandoverModal}>
          <section
            className="cart-sheet handover-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Waiter PIN handover confirmation"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sheet-header">
              <h2>Confirm Handover</h2>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={closeHandoverModal}
                disabled={pinSubmitting}
              >
                Cancel
              </button>
            </div>

            <div className="handover-summary">
              <strong>Order #{handoverOrder.id}</strong> &middot;{' '}
              {handoverOrder.order_type === 'delivery' ? 'Delivery' : 'Dine-in'}
              <div>
                Ask <strong>{handoverOrder.waiter_name}</strong> to enter their 6-digit PIN:
              </div>
            </div>

            <form onSubmit={handleConfirmHandover} className="login-form" autoComplete="off">
              <div className="pin-dots" aria-hidden="true">
                {Array.from({ length: PIN_LENGTH }).map((_, idx) => (
                  <span key={idx} className={`pin-dot ${idx < pin.length ? 'filled' : ''}`} />
                ))}
              </div>

              <input
                className="pin-hidden-input"
                type="password"
                inputMode="numeric"
                maxLength={PIN_LENGTH}
                value={pin}
                onChange={(e) => {
                  setPinError('');
                  setPin(e.target.value.replace(/\D/g, '').slice(0, PIN_LENGTH));
                }}
                placeholder="••••••"
                disabled={pinSubmitting}
                autoFocus
              />

              <div className="keypad" role="group" aria-label="Handover PIN keypad">
                {KEYPAD_KEYS.map((key) => (
                  <button
                    key={key}
                    type="button"
                    className={`key-btn ${key === 'C' || key === '⌫' ? 'key-util' : ''}`}
                    onClick={() => handleKey(key)}
                    disabled={pinSubmitting}
                  >
                    {key}
                  </button>
                ))}
              </div>

              {pinError && (
                <p className="alert-error" role="alert">
                  {pinError}
                </p>
              )}

              <button
                type="submit"
                className="btn btn-ready btn-block"
                disabled={pinSubmitting}
              >
                {pinSubmitting ? 'Verifying...' : 'Confirm PIN & Hand Over Food'}
              </button>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}
