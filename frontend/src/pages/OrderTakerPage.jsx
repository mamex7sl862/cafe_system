import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../api/client.js';
import { getSocket } from '../api/socket.js';
import { useAuth } from '../context/AuthContext.jsx';
import { STATUS_LABELS, formatETB } from '../utils/format.js';
import { ChangeDiffBox } from '../components/ChangeDiffBox.jsx';

const KEYPAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'];
const PIN_LENGTH = 6;

const QUEUE_TABS = [
  { key: 'in_progress', label: 'In Progress' },
  { key: 'ready', label: 'Ready' },
  { key: 'delivered', label: 'Delivered' },
  { key: 'cancelled', label: 'Cancelled' },
];

export function OrderTakerPage() {
  const { user, logout } = useAuth();

  const [tab, setTab] = useState('in_progress');
  const [orders, setOrders] = useState([]);
  const [inProgressCount, setInProgressCount] = useState(0);
  const [readyCount, setReadyCount] = useState(0);
  const [unseenCancelledCount, setUnseenCancelledCount] = useState(0);
  const [reviewNotes, setReviewNotes] = useState({});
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
      const [inProgRes, readyRes, delivRes, cancelRes] = await Promise.all([
        apiRequest('/orders?status=in_progress'),
        apiRequest('/orders?status=ready'),
        activeTab === 'delivered'
          ? apiRequest('/orders?status=delivered')
          : Promise.resolve(null),
        apiRequest('/orders?status=cancelled'),
      ]);

      setInProgressCount(inProgRes.orders.length);
      setReadyCount(readyRes.orders.length);
      setUnseenCancelledCount(
        cancelRes.orders.filter((o) =>
          o.changes?.some((c) => c.status === 'confirmed' && !c.seen_at)
        ).length
      );

      if (activeTab === 'in_progress') {
        setOrders(inProgRes.orders);
      } else if (activeTab === 'ready') {
        setOrders(readyRes.orders);
      } else if (activeTab === 'delivered' && delivRes) {
        setOrders(delivRes.orders);
      } else if (activeTab === 'cancelled') {
        setOrders(cancelRes.orders);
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
    const socket = getSocket();

    const onConnect = () => setLiveConnected(true);
    const onDisconnect = () => setLiveConnected(false);
    const onReload = () => loadOrders(tab);

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('order:paid', onReload);
    socket.on('order:ready', onReload);
    socket.on('order:delivered', onReload);
    socket.on('order:change_requested', onReload);
    socket.on('order:change_reviewed', onReload);
    socket.on('order:change_confirmed', onReload);
    socket.on('order:change_seen', onReload);

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('order:paid', onReload);
      socket.off('order:ready', onReload);
      socket.off('order:delivered', onReload);
      socket.off('order:change_requested', onReload);
      socket.off('order:change_reviewed', onReload);
      socket.off('order:change_confirmed', onReload);
      socket.off('order:change_seen', onReload);
    };
  }, [tab, loadOrders]);

  const handleReviewChange = async (order, change, decision) => {
    setBusyId(order.id);
    setError('');
    setMessage('');

    try {
      const note = (reviewNotes[change.id] || '').trim();
      await apiRequest(`/orders/${order.id}/changes/${change.id}/review`, {
        method: 'POST',
        body: JSON.stringify({ decision, note: note || undefined }),
      });
      setMessage(
        decision === 'approve'
          ? `Approved change #${change.id} for Order #${order.id}. Waiting for cashier to settle cash difference.`
          : `Rejected change #${change.id} for Order #${order.id}.`
      );
      setReviewNotes((prev) => {
        const copy = { ...prev };
        delete copy[change.id];
        return copy;
      });
      await loadOrders(tab);
    } catch (err) {
      setError(err.message);
      await loadOrders(tab);
    } finally {
      setBusyId(null);
    }
  };

  const handleMarkSeen = async (order, change) => {
    setBusyId(order.id);
    setError('');
    setMessage('');

    try {
      await apiRequest(`/orders/${order.id}/changes/${change.id}/seen`, {
        method: 'POST',
      });
      setMessage(`Marked change #${change.id} on Order #${order.id} as seen.`);
      await loadOrders(tab);
    } catch (err) {
      setError(err.message);
      await loadOrders(tab);
    } finally {
      setBusyId(null);
    }
  };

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

      <nav className="segmented-tabs segmented-tabs-4" aria-label="Order taker tabs">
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
            {t.key === 'cancelled' && unseenCancelledCount > 0 && (
              <span className="tab-count tab-count-alert">{unseenCancelledCount}</span>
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
                : tab === 'cancelled'
                ? 'No cancelled orders.'
                : 'No delivered orders yet.'}
            </p>
          </div>
        ) : (
          <div className="cashier-grid">
            {orders.map((order) => {
              const isBusy = busyId === order.id;
              const pendingChange = order.changes?.find((c) => c.status === 'pending_approval');
              const approvedChange = order.changes?.find((c) => c.status === 'approved');
              const unseenConfirmedChange = order.changes?.find(
                (c) => c.status === 'confirmed' && !c.seen_at
              );
              const blockedFromReady = Boolean(
                pendingChange ||
                  approvedChange ||
                  (unseenConfirmedChange && !unseenConfirmedChange.changes?.cancel_order)
              );

              return (
                <article
                  key={order.id}
                  className={`card order-card ${
                    order.status === 'ready'
                      ? 'card-ready-pickup'
                      : pendingChange || unseenConfirmedChange
                      ? 'card-pending-payment'
                      : ''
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

                  {order.changes?.length > 0 && (
                    <div className="changes-stack">
                      {order.changes.map((c) => (
                        <div key={c.id} className="change-action-wrap">
                          <ChangeDiffBox change={c} />

                          {c.status === 'pending_approval' && (
                            <div className="change-review-controls">
                              <input
                                type="text"
                                maxLength={300}
                                placeholder="Optional note (e.g. chef already started cooking)"
                                value={reviewNotes[c.id] || ''}
                                onChange={(e) =>
                                  setReviewNotes((prev) => ({ ...prev, [c.id]: e.target.value }))
                                }
                                disabled={isBusy}
                              />
                              <div className="confirm-bar-actions">
                                <button
                                  type="button"
                                  className="btn btn-danger btn-sm"
                                  onClick={() => handleReviewChange(order, c, 'reject')}
                                  disabled={isBusy}
                                >
                                  Reject
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-ready btn-sm"
                                  onClick={() => handleReviewChange(order, c, 'approve')}
                                  disabled={isBusy}
                                >
                                  Approve Change
                                </button>
                              </div>
                            </div>
                          )}

                          {c.status === 'confirmed' && !c.seen_at && (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm btn-block"
                              onClick={() => handleMarkSeen(order, c)}
                              disabled={isBusy}
                            >
                              Seen — Chefs Updated
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {order.status === 'in_progress' && (
                    <button
                      type="button"
                      className="btn btn-primary btn-block"
                      onClick={() => handleMarkReady(order)}
                      disabled={isBusy || blockedFromReady}
                    >
                      {pendingChange
                        ? 'Blocked — Review Change First'
                        : approvedChange
                        ? 'Blocked — Waiting for Cashier'
                        : unseenConfirmedChange
                        ? 'Blocked — Tap "Seen" First'
                        : isBusy
                        ? 'Updating...'
                        : 'Ready to Deliver'}
                    </button>
                  )}

                  {order.status === 'cancelled' && (
                    <p className="muted small delivered-stamp">
                      Order cancelled &amp; refunded
                    </p>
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
