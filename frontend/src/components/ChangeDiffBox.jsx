import { CHANGE_STATUS_LABELS, formatETB } from '../utils/format.js';

function shortTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function ChangeDiffBox({ change }) {
  const data = change.changes || {};
  const added = Array.isArray(data.added) ? data.added : [];
  const removed = Array.isArray(data.removed) ? data.removed : [];
  const isCancel = Boolean(data.cancel_order);
  const diff = Number(change.amount_diff || 0);

  return (
    <div className={`change-box change-status-${change.status}`}>
      <div className="change-box-top">
        <strong>
          {isCancel ? 'Full Cancellation Request' : `Order Change #${change.id}`}
        </strong>
        <span className={`change-pill change-pill-${change.status}`}>
          {CHANGE_STATUS_LABELS[change.status] || change.status}
        </span>
      </div>

      {isCancel && (
        <div className="diff-cancel-banner">
          Cancel entire order and refund {formatETB(data.old_total)}
        </div>
      )}

      {added.length > 0 && (
        <ul className="diff-list">
          {added.map((line, i) => (
            <li key={`add-${line.menu_item_id}-${i}`} className="diff-added">
              <span>
                + {line.quantity}&times; {line.item_name}
              </span>
              <span>+{formatETB(line.unit_price * line.quantity)}</span>
            </li>
          ))}
        </ul>
      )}

      {removed.length > 0 && (
        <ul className="diff-list">
          {removed.map((line, i) => (
            <li key={`rem-${line.menu_item_id}-${i}`} className="diff-removed">
              <span>
                &minus; {line.quantity}&times; {line.item_name}
              </span>
              <span>&minus;{formatETB(line.unit_price * line.quantity)}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="change-diff-amount">
        <span>Cash difference:</span>
        <strong
          className={
            diff > 0 ? 'diff-amt-extra' : diff < 0 ? 'diff-amt-refund' : 'muted'
          }
        >
          {diff > 0
            ? `Pay +${formatETB(diff)}`
            : diff < 0
            ? `Refund ${formatETB(Math.abs(diff))}`
            : 'No cash difference (0.00 ETB)'}
        </strong>
      </div>

      {change.note && (
        <div className="small muted">Request note: {change.note}</div>
      )}
      {change.review_note && (
        <div className="small muted">Order taker note: {change.review_note}</div>
      )}
      {change.confirm_note && (
        <div className="small muted">Cashier note: {change.confirm_note}</div>
      )}

      <div className="change-audit small muted">
        <div>
          Requested by {change.requested_by_name} ({shortTime(change.created_at)})
        </div>
        {change.reviewed_by_name && (
          <div>
            {change.status === 'rejected' ? 'Rejected' : 'Approved'} by{' '}
            {change.reviewed_by_name} ({shortTime(change.reviewed_at)})
          </div>
        )}
        {change.confirmed_by_name && (
          <div>
            Confirmed by {change.confirmed_by_name} ({shortTime(change.confirmed_at)})
          </div>
        )}
        {change.seen_by_name && (
          <div>
            Seen by {change.seen_by_name} ({shortTime(change.seen_at)})
          </div>
        )}
      </div>
    </div>
  );
}
