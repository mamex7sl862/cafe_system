import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { apiRequest } from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';
import { formatETB, STATUS_LABELS } from '../utils/format.js';

// Ethiopia is UTC+3, no daylight saving.
function todayEthiopia() {
  const now = new Date();
  // Shift to UTC+3 then take the date portion.
  const etOffset = 3 * 60; // minutes
  const localOffset = now.getTimezoneOffset(); // minutes behind UTC (negative if ahead)
  const etMs = now.getTime() + (etOffset + localOffset) * 60_000;
  const et = new Date(etMs);
  const y = et.getFullYear();
  const m = String(et.getMonth() + 1).padStart(2, '0');
  const d = String(et.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function OrderDrillDown({ waiterId, date }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    setLoading(true);
    setError('');
    apiRequest(`/reports/daily/waiter/${waiterId}?date=${date}`)
      .then((d) => setData(d))
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [waiterId, date]);

  if (loading) return <p className="muted small">Loading orders…</p>;
  if (error) return <p className="alert-error">{error}</p>;
  if (!data || data.orders.length === 0)
    return <p className="muted small">No orders on this date.</p>;

  return (
    <div className="report-drill-orders">
      {data.orders.map((order) => (
        <article key={order.id} className="report-order-card">
          <div className="report-order-header">
            <span>
              <strong>Order #{order.id}</strong>
              <span className="muted small">
                {' '}
                &middot; {order.order_type === 'delivery' ? 'Delivery' : 'Dine-in'} &middot;{' '}
                {new Date(order.created_at).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
            </span>
            <span className={`status-badge status-${order.status}`}>
              {STATUS_LABELS[order.status] || order.status}
            </span>
          </div>

          <ul className="order-items-list">
            {order.items.map((item) => (
              <li key={item.id}>
                <span>
                  {item.quantity}&times; {item.item_name}{' '}
                  <span className="muted small">@ {formatETB(item.unit_price)}</span>
                </span>
                <span>{formatETB(item.line_total)}</span>
              </li>
            ))}
          </ul>

          {order.payments.length > 0 && (
            <div className="payments-ledger">
              <div className="payments-ledger-title">Payments</div>
              {order.payments.map((p) => (
                <div key={p.id} className="payment-row">
                  <span className={p.amount < 0 ? 'diff-amt-refund' : ''}>
                    {p.amount < 0 ? `Refund ${formatETB(Math.abs(p.amount))}` : formatETB(p.amount)}
                  </span>
                  <span className="muted small">{p.note}</span>
                </div>
              ))}
              <div className="payment-row paid-sum">
                <span>Net</span>
                <strong>{formatETB(order.paid_total)}</strong>
              </div>
            </div>
          )}

          {order.changes.length > 0 && (
            <div className="report-changes">
              {order.changes.map((c) => (
                <div key={c.id} className={`change-box change-status-${c.status}`}>
                  <div className="change-box-top">
                    <span className="muted small">
                      Change #{c.id} by {c.requested_by_name}
                    </span>
                    <span className={`change-pill change-pill-${c.status}`}>{c.status}</span>
                  </div>
                  {c.changes?.cancel_order ? (
                    <div className="diff-cancel-banner">Full cancellation</div>
                  ) : (
                    <ul className="diff-list">
                      {(c.changes?.added || []).map((a, i) => (
                        <li key={`a${i}`} className="diff-added">
                          <span>+{a.quantity}&times; {a.item_name}</span>
                          <span>+{formatETB(a.unit_price * a.quantity)}</span>
                        </li>
                      ))}
                      {(c.changes?.removed || []).map((r, i) => (
                        <li key={`r${i}`} className="diff-removed">
                          <span>−{r.quantity}&times; {r.item_name}</span>
                          <span>−{formatETB(r.unit_price * r.quantity)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {c.amount_diff !== 0 && (
                    <div className="change-diff-amount">
                      <span>Amount change</span>
                      <span className={c.amount_diff > 0 ? 'diff-amt-extra' : 'diff-amt-refund'}>
                        {c.amount_diff > 0 ? '+' : ''}{formatETB(c.amount_diff)}
                      </span>
                    </div>
                  )}
                  <div className="change-audit small muted">
                    {c.reviewed_by_name && (
                      <span>Reviewed by {c.reviewed_by_name}</span>
                    )}
                    {c.confirmed_by_name && (
                      <span> &middot; Confirmed by {c.confirmed_by_name}</span>
                    )}
                    {c.note && <span> &middot; Note: {c.note}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="order-card-footer">
            <span>Order total</span>
            <strong>{formatETB(order.total_amount)}</strong>
          </div>
        </article>
      ))}
    </div>
  );
}

export function OwnerDailyReportPage() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  const [date, setDate] = useState(todayEthiopia());
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // expanded waiter ID for drill-down; null = none
  const [expandedWaiter, setExpandedWaiter] = useState(null);

  // cash count input per waiter: { [waiter_id]: string }
  const [countedCash, setCountedCash] = useState({});

  // cashier shift cash counts for selected date
  const [cashCounts, setCashCounts] = useState([]);

  const loadReport = useCallback(
    async (d) => {
      setLoading(true);
      setError('');
      setExpandedWaiter(null);
      try {
        const [reportData, countsData] = await Promise.all([
          apiRequest(`/reports/daily?date=${d}`),
          apiRequest(`/cash-counts?date=${d}`),
        ]);
        setReport(reportData);
        setCashCounts(countsData.counts || []);
      } catch (e) {
        setError(e.message);
      } finally {
        setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    loadReport(date);
  }, [date, loadReport]);

  const handleDateChange = (e) => {
    setDate(e.target.value);
    setCountedCash({});
  };

  const toggleWaiter = (id) =>
    setExpandedWaiter((prev) => (prev === id ? null : id));

  return (
    <div className="page-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Cafe Management &middot; Owner</p>
          <h1>Daily Report</h1>
        </div>
        <div className="topbar-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => navigate('/owner')}
          >
            ← Staff
          </button>
          <button type="button" className="btn btn-secondary" onClick={logout}>
            Sign Out
          </button>
        </div>
      </header>

      {/* Date picker */}
      <div className="report-date-row">
        <label className="report-date-label" htmlFor="report-date">
          Date
        </label>
        <input
          id="report-date"
          type="date"
          value={date}
          max={todayEthiopia()}
          onChange={handleDateChange}
          className="report-date-input"
        />
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => loadReport(date)}
          disabled={loading}
        >
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>

      {error && <p className="alert-error">{error}</p>}

      {report && (
        <>
          {/* Summary bar */}
          <div className="report-summary-bar">
            <div className="report-summary-item">
              <div className="report-summary-label">Net Cash Received</div>
              <div className="report-summary-value accent">
                {formatETB(report.summary.net_cash_received)}
              </div>
            </div>
            <div className="report-summary-item">
              <div className="report-summary-label">Paid Orders</div>
              <div className="report-summary-value">{report.summary.delivered_count + report.summary.in_progress_count + report.summary.ready_count + report.summary.cancelled_count}</div>
            </div>
            <div className="report-summary-item">
              <div className="report-summary-label">Refunds</div>
              <div className="report-summary-value danger">
                {formatETB(report.summary.refunds_total)}
              </div>
            </div>
            <div className="report-summary-item">
              <div className="report-summary-label">Undelivered</div>
              <div className={`report-summary-value ${report.summary.undelivered_count > 0 ? 'danger' : ''}`}>
                {report.summary.undelivered_count}
              </div>
            </div>
            <div className="report-summary-item">
              <div className="report-summary-label">Expected Cash</div>
              <div className="report-summary-value">
                {formatETB(report.summary.expected_cash_with_float)}
              </div>
            </div>
          </div>

          {/* Per-waiter table */}
          <div className="panel report-panel">
            <h2>Per Waiter</h2>
            {report.waiters.length === 0 ? (
              <p className="muted">No staff on record.</p>
            ) : (
              <table className="report-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Role</th>
                    <th className="num">Paid Orders</th>
                    <th className="num">Net Received</th>
                    <th className="num">Refunds</th>
                    <th className="num">Float</th>
                    <th className="num">Expected</th>
                    <th className="num">Counted Cash</th>
                    <th className="num">Difference</th>
                  </tr>
                </thead>
                <tbody>
                  {report.waiters.map((w) => {
                    const isExpanded = expandedWaiter === w.waiter_id;
                    const counted = parseFloat(countedCash[w.waiter_id] || '') || null;
                    const diff = counted !== null ? counted - w.expected_cash_with_float : null;
                    const hasActivity = w.total_orders > 0 || w.payment_count > 0;
                    return (
                      <>
                        <tr
                          key={w.waiter_id}
                          className={`report-row ${hasActivity ? 'report-row-clickable' : ''} ${isExpanded ? 'report-row-expanded' : ''}`}
                          onClick={() => hasActivity && toggleWaiter(w.waiter_id)}
                        >
                          <td>
                            {w.name}
                            {!w.is_active && (
                              <span className="badge-locked"> (inactive)</span>
                            )}
                          </td>
                          <td className="muted small">{w.role}</td>
                          <td className="num">{w.payment_count}</td>
                          <td className="num accent">{formatETB(w.net_cash_received)}</td>
                          <td className="num danger-text">{w.refunds_total > 0 ? formatETB(w.refunds_total) : '—'}</td>
                          <td className="num">{w.total_float_given > 0 ? formatETB(w.total_float_given) : '—'}</td>
                          <td className="num">{formatETB(w.expected_cash_with_float)}</td>
                          <td className="num">
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              placeholder="0.00"
                              className="cash-count-input"
                              value={countedCash[w.waiter_id] || ''}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) =>
                                setCountedCash((prev) => ({
                                  ...prev,
                                  [w.waiter_id]: e.target.value,
                                }))
                              }
                            />
                          </td>
                          <td className="num">
                            {diff !== null ? (
                              <span className={diff < 0 ? 'danger-text' : diff > 0 ? 'accent' : 'success-text'}>
                                {diff > 0 ? '+' : ''}{formatETB(diff)}
                              </span>
                            ) : (
                              '—'
                            )}
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr key={`${w.waiter_id}-drill`} className="report-drill-row">
                            <td colSpan={9}>
                              <OrderDrillDown waiterId={w.waiter_id} date={date} />
                            </td>
                          </tr>
                        )}
                      </>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="report-totals-row">
                    <td colSpan={2}>
                      <strong>Totals</strong>
                    </td>
                    <td className="num">
                      <strong>{report.summary.delivered_count + report.summary.in_progress_count + report.summary.ready_count + report.summary.cancelled_count}</strong>
                    </td>
                    <td className="num accent">
                      <strong>{formatETB(report.summary.net_cash_received)}</strong>
                    </td>
                    <td className="num danger-text">
                      <strong>{report.summary.refunds_total > 0 ? formatETB(report.summary.refunds_total) : '—'}</strong>
                    </td>
                    <td className="num">
                      <strong>{report.summary.total_float_given > 0 ? formatETB(report.summary.total_float_given) : '—'}</strong>
                    </td>
                    <td className="num">
                      <strong>{formatETB(report.summary.expected_cash_with_float)}</strong>
                    </td>
                    <td className="num">—</td>
                    <td className="num">—</td>
                  </tr>
                </tfoot>
              </table>
            )}
          </div>

          {/* Undelivered orders notice */}
          {report.summary.undelivered_count > 0 && (
            <div className="alert-error report-undelivered-notice">
              <strong>{report.summary.undelivered_count} order{report.summary.undelivered_count !== 1 ? 's' : ''} still not delivered</strong>
              <span className="small">
                {' '}— {report.summary.pending_payment_count > 0 && `${report.summary.pending_payment_count} pending payment, `}
                {report.summary.in_progress_count > 0 && `${report.summary.in_progress_count} in progress, `}
                {report.summary.ready_count > 0 && `${report.summary.ready_count} ready for pickup`}
              </span>
            </div>
          )}

          {/* Cashier shift cash counts */}
          <div className="panel report-panel" style={{ marginTop: 16 }}>
            <h2>Cashier Cash Counts</h2>
            {cashCounts.length === 0 ? (
              <p className="muted small">No cash counts submitted for this date.</p>
            ) : (
              <table className="report-table">
                <thead>
                  <tr>
                    <th>Cashier</th>
                    <th className="num">Counted</th>
                    <th className="num">Expected</th>
                    <th className="num">Difference</th>
                    <th>Note</th>
                    <th>Submitted</th>
                  </tr>
                </thead>
                <tbody>
                  {cashCounts.map((cc) => (
                    <tr key={cc.id}>
                      <td>{cc.cashier_name}</td>
                      <td className="num">{formatETB(cc.counted_amount)}</td>
                      <td className="num">{formatETB(cc.expected_amount)}</td>
                      <td className={`num ${cc.difference < 0 ? 'danger-text' : cc.difference > 0 ? 'accent' : 'success-text'}`}>
                        <strong>
                          {cc.difference > 0 ? '+' : ''}{formatETB(cc.difference)}
                        </strong>
                      </td>
                      <td className="muted small">{cc.note || '—'}</td>
                      <td className="muted small">
                        {new Date(cc.submitted_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </div>
  );
}
