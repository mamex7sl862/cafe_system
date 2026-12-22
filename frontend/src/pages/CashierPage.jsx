import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../api/client.js';
import { getSocket } from '../api/socket.js';
import { useAuth } from '../context/AuthContext.jsx';
import { STATUS_LABELS, formatETB } from '../utils/format.js';
import { ChangeDiffBox } from '../components/ChangeDiffBox.jsx';

const QUEUE_TABS = [
  { key: 'pending', label: 'Waiting Payment', query: 'pending_payment' },
  { key: 'active', label: 'Paid / Active', query: 'in_progress,ready' },
  { key: 'delivered', label: 'Delivered', query: 'delivered' },
  { key: 'cancelled', label: 'Cancelled', query: 'cancelled' },
];

export function CashierPage() {
  const { user, logout } = useAuth();

  const [tab, setTab] = useState('pending');
  const [orders, setOrders] = useState([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [changesWaitingCount, setChangesWaitingCount] = useState(0);
  const [changeNotes, setChangeNotes] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [liveConnected, setLiveConnected] = useState(false);

  const [noteDrafts, setNoteDrafts] = useState({});
  const [confirmingId, setConfirmingId] = useState(null);
  const [busyId, setBusyId] = useState(null);

  const loadOrders = useCallback(async (activeTab = tab) => {
    const selected = QUEUE_TABS.find((t) => t.key === activeTab) || QUEUE_TABS[0];
    setError('');
    try {
      const [listData, pendingData, activeData] = await Promise.all([
        apiRequest(`/orders?status=${selected.query}`),
        activeTab === 'pending'
          ? Promise.resolve(null)
          : apiRequest('/orders?status=pending_payment'),
        activeTab === 'active'
          ? Promise.resolve(null)
          : apiRequest('/orders?status=in_progress'),
      ]);

      setOrders(listData.orders);
      if (activeTab === 'pending') {
        setPendingCount(listData.orders.length);
      } else if (pendingData) {
        setPendingCount(pendingData.orders.length);
      }

      const activeList = activeTab === 'active' ? listData.orders : activeData?.orders || [];
      setChangesWaitingCount(
        activeList.filter((o) => o.changes?.some((c) => c.status === 'approved')).length
      );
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
    socket.on('order:created', onReload);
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
      socket.off('order:created', onReload);
      socket.off('order:paid', onReload);
      socket.off('order:ready', onReload);
      socket.off('order:delivered', onReload);
      socket.off('order:change_requested', onReload);
      socket.off('order:change_reviewed', onReload);
      socket.off('order:change_confirmed', onReload);
      socket.off('order:change_seen', onReload);
    };
  }, [tab, loadOrders]);

  const handleConfirmChange = async (order, change) => {
    setBusyId(order.id);
    setError('');
    setMessage('');

    try {
      const note = (changeNotes[change.id] || '').trim();
      const data = await apiRequest(`/orders/${order.id}/changes/${change.id}/confirm`, {
        method: 'POST',
        body: JSON.stringify({ note: note || undefined }),
      });
      const diff = Number(change.amount_diff || 0);
      const summary = data.change?.changes?.cancel_order
        ? `Order #${order.id} cancelled and refunded ${formatETB(Math.abs(diff))}.`
        : diff > 0
        ? `Confirmed change #${change.id} on Order #${order.id} (+${formatETB(diff)} cash recorded).`
        : diff < 0
        ? `Confirmed change #${change.id} on Order #${order.id} (-${formatETB(Math.abs(diff))} refund recorded).`
        : `Confirmed even swap change #${change.id} on Order #${order.id}.`;

      setMessage(summary);
      setChangeNotes((prev) => {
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

  const handleConfirmPayment = async (order) => {
    setBusyId(order.id);
    setError('');
    setMessage('');

    try {
      const note = (noteDrafts[order.id] || '').trim();
      const data = await apiRequest(`/orders/${order.id}/confirm-payment`, {
        method: 'POST',
        body: JSON.stringify({ note: note || undefined }),
      });

      setMessage(
        `Confirmed ${formatETB(data.payment.amount)} cash payment for Order #${order.id} (${order.waiter_name}). Sent to kitchen.`
      );
      setConfirmingId(null);
      setNoteDrafts((prev) => {
        const copy = { ...prev };
        delete copy[order.id];
        return copy;
      });
      await loadOrders(tab);
    } catch (err) {
      setError(err.message);
      setConfirmingId(null);
      await loadOrders(tab);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="page-shell cashier-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">
            Cashier &middot; Cash Only (ETB) &middot;{' '}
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

      <nav className="segmented-tabs segmented-tabs-4" aria-label="Cashier queue tabs">
        {QUEUE_TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            className={`tab-btn ${tab === t.key ? 'active' : ''}`}
            onClick={() => {
              setMessage('');
              setConfirmingId(null);
              setTab(t.key);
            }}
          >
            {t.label}
            {t.key === 'pending' && pendingCount > 0 && (
              <span className="tab-count">{pendingCount}</span>
            )}
            {t.key === 'active' && changesWaitingCount > 0 && (
              <span className="tab-count tab-count-alert">{changesWaitingCount}</span>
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
              {tab === 'pending'
                ? 'No orders waiting for payment right now.'
                : tab === 'active'
                ? 'No active paid orders right now.'
                : tab === 'cancelled'
                ? 'No cancelled orders.'
                : 'No delivered orders yet.'}
            </p>
          </div>
        ) : (
          <div className="cashier-grid">
            {orders.map((order) => {
              const isPending = order.status === 'pending_payment';
              const isConfirming = confirmingId === order.id;
              const isBusy = busyId === order.id;

              return (
                <article
                  key={order.id}
                  className={`card order-card ${isPending ? 'card-pending-payment' : ''}`}
                >
                  <div className="order-card-top">
                    <div>
                      <strong>Order #{order.id}</strong>
                      <div className="muted small">
                        {order.waiter_name} (@{order.waiter_username}) &middot;{' '}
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
                          {item.quantity}&times; {item.item_name}{' '}
                          <span className="muted small">({formatETB(item.unit_price)})</span>
                        </span>
                        <span>{formatETB(item.line_total)}</span>
                      </li>
                    ))}
                  </ul>

                  {order.note && <p className="muted small order-note">Note: {order.note}</p>}

                  {order.changes?.length > 0 && (
                    <div className="changes-stack">
                      {order.changes.map((c) => (
                        <div key={c.id} className="change-action-wrap">
                          <ChangeDiffBox change={c} />
                          {c.status === 'approved' && (
                            <div className="change-review-controls">
                              <input
                                type="text"
                                maxLength={300}
                                placeholder="Optional cashier note"
                                value={changeNotes[c.id] || ''}
                                onChange={(e) =>
                                  setChangeNotes((prev) => ({ ...prev, [c.id]: e.target.value }))
                                }
                                disabled={isBusy}
                              />
                              <button
                                type="button"
                                className="btn btn-primary btn-sm btn-block"
                                onClick={() => handleConfirmChange(order, c)}
                                disabled={isBusy}
                              >
                                {isBusy
                                  ? 'Confirming...'
                                  : c.changes?.cancel_order
                                  ? `Confirm Cancel & Refund ${formatETB(Math.abs(c.amount_diff))}`
                                  : c.amount_diff > 0
                                  ? `Confirm Change (+${formatETB(c.amount_diff)} Cash)`
                                  : c.amount_diff < 0
                                  ? `Confirm Change (Refund ${formatETB(Math.abs(c.amount_diff))})`
                                  : 'Confirm Even Swap'}
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="order-card-footer">
                    <span>{isPending ? 'Cash Due' : 'Order Total'}</span>
                    <strong className="cash-total">{formatETB(order.total_amount)}</strong>
                  </div>

                  {isPending ? (
                    <div className="cashier-pay-box">
                      <input
                        type="text"
                        maxLength={300}
                        placeholder="Optional payment note (e.g. exact cash)"
                        value={noteDrafts[order.id] || ''}
                        onChange={(e) =>
                          setNoteDrafts((prev) => ({ ...prev, [order.id]: e.target.value }))
                        }
                        disabled={isBusy}
                      />

                      {isConfirming ? (
                        <div className="confirm-bar">
                          <span className="small">
                            Confirm <strong>{formatETB(order.total_amount)}</strong> cash received?
                          </span>
                          <div className="confirm-bar-actions">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => setConfirmingId(null)}
                              disabled={isBusy}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => handleConfirmPayment(order)}
                              disabled={isBusy}
                            >
                              {isBusy ? 'Confirming...' : 'Yes, Mark Paid'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-primary btn-block"
                          onClick={() => setConfirmingId(order.id)}
                          disabled={isBusy}
                        >
                          Confirm Cash Paid ({formatETB(order.total_amount)})
                        </button>
                      )}
                    </div>
                  ) : (
                    order.payments?.length > 0 && (
                      <div className="payments-ledger">
                        <div className="payments-ledger-title">Payments Received (Immutable)</div>
                        {order.payments.map((p) => (
                          <div key={p.id} className="payment-row small">
                            <span>
                              {p.amount >= 0 ? '+' : ''}
                              {formatETB(p.amount)} &middot; {p.recorded_by_name}
                            </span>
                            <span className="muted">
                              {new Date(p.created_at).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </span>
                          </div>
                        ))}
                        <div className="payment-row paid-sum small">
                          <strong>Net Paid</strong>
                          <strong>{formatETB(order.paid_total)}</strong>
                        </div>
                      </div>
                    )
                  )}
                </article>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}
