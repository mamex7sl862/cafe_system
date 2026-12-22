import { useEffect, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { apiRequest } from '../api/client.js';
import { ROLE_LABELS, useAuth } from '../context/AuthContext.jsx';

const ROLE_CHECK_PATH = {
  waiter: '/role-check/waiter',
  delivery: '/role-check/delivery',
  cashier: '/role-check/cashier',
  order_taker: '/role-check/order-taker',
  owner: '/role-check/owner',
};

const ROLE_DESCRIPTIONS = {
  waiter: 'Inside waiter screen — menu, cart, and order creation arrive in Phase 2.',
  delivery: 'Delivery waiter screen — menu, cart, and delivery orders arrive in Phase 2.',
  cashier: 'Cashier screen — payment queue and cash confirmation arrive in Phase 3.',
  order_taker: 'Order taker screen — ready alerts and PIN handover arrive in Phase 4.',
  owner: 'Owner screen — manage staff accounts and 6-digit PINs below. Daily report arrives in Phase 6.',
};

function OwnerStaffPanel() {
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const [newName, setNewName] = useState('');
  const [newUsername, setNewUsername] = useState('');
  const [newRole, setNewRole] = useState('waiter');
  const [newPin, setNewPin] = useState('');

  const [pinDrafts, setPinDrafts] = useState({});

  const loadUsers = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiRequest('/users');
      setUsers(data.users);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  const handleCreateUser = async (e) => {
    e.preventDefault();
    setError('');
    setMessage('');
    try {
      await apiRequest('/users', {
        method: 'POST',
        body: JSON.stringify({
          name: newName,
          username: newUsername,
          role: newRole,
          pin: newPin,
        }),
      });
      setMessage(`Created user "${newUsername}".`);
      setNewName('');
      setNewUsername('');
      setNewRole('waiter');
      setNewPin('');
      await loadUsers();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleUnlock = async (targetUser) => {
    setError('');
    setMessage('');
    try {
      await apiRequest(`/users/${targetUser.id}/unlock`, {
        method: 'PATCH',
      });
      setMessage(`Unlocked ${targetUser.name}'s account. They can now sign in with their existing PIN.`);
      await loadUsers();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleResetPin = async (targetUser) => {
    setError('');
    setMessage('');
    const pin = pinDrafts[targetUser.id] || '';
    if (!/^\d{6}$/.test(pin)) {
      setError(`Enter a 6-digit PIN for ${targetUser.name}.`);
      return;
    }
    try {
      await apiRequest(`/users/${targetUser.id}/pin`, {
        method: 'PATCH',
        body: JSON.stringify({ pin }),
      });
      setMessage(`Updated PIN and cleared lock for ${targetUser.name}.`);
      setPinDrafts((prev) => ({ ...prev, [targetUser.id]: '' }));
      await loadUsers();
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <section className="panel">
      <h2>Staff &amp; PIN Management</h2>
      <p className="muted">All staff PINs are 6 digits and assigned by the owner.</p>

      {error && <p className="alert-error">{error}</p>}
      {message && <p className="alert-success">{message}</p>}

      <form onSubmit={handleCreateUser} className="staff-form">
        <input
          type="text"
          placeholder="Full name"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          required
        />
        <input
          type="text"
          placeholder="Username"
          value={newUsername}
          onChange={(e) => setNewUsername(e.target.value)}
          autoCapitalize="none"
          required
        />
        <select value={newRole} onChange={(e) => setNewRole(e.target.value)}>
          <option value="waiter">Inside Waiter</option>
          <option value="delivery">Delivery</option>
          <option value="cashier">Cashier</option>
          <option value="order_taker">Order Taker</option>
          <option value="owner">Owner</option>
        </select>
        <input
          type="password"
          inputMode="numeric"
          maxLength={6}
          placeholder="6-digit PIN"
          value={newPin}
          onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
          required
        />
        <button type="submit" className="btn btn-primary">
          Add Staff
        </button>
      </form>

      {loading ? (
        <p className="muted">Loading staff...</p>
      ) : (
        <div className="staff-list">
          {users.map((u) => {
            const isTempLocked =
              !u.permanently_locked && u.locked_until && new Date(u.locked_until) > new Date();
            const isBlocked = u.permanently_locked || isTempLocked;
            return (
              <div key={u.id} className="staff-row">
                <div>
                  <strong>{u.name}</strong>
                  <div className="muted small">
                    @{u.username} &middot; {ROLE_LABELS[u.role]}
                    {u.permanently_locked ? (
                      <span className="badge-locked"> &middot; Blocked (Owner unlock required)</span>
                    ) : isTempLocked ? (
                      <span className="badge-locked">
                        {' '}
                        &middot; Temp locked until{' '}
                        {new Date(u.locked_until).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    ) : (
                      u.failed_pin_attempts > 0 && (
                        <span>
                          {' '}
                          &middot; {u.failed_pin_attempts} failed attempt
                          {u.failed_pin_attempts === 1 ? '' : 's'}
                        </span>
                      )
                    )}
                  </div>
                </div>
                <div className="staff-pin-actions">
                  {isBlocked && (
                    <button
                      type="button"
                      className="btn btn-unlock"
                      onClick={() => handleUnlock(u)}
                    >
                      Unlock Account
                    </button>
                  )}
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    placeholder="New PIN"
                    value={pinDrafts[u.id] || ''}
                    onChange={(e) =>
                      setPinDrafts((prev) => ({
                        ...prev,
                        [u.id]: e.target.value.replace(/\D/g, '').slice(0, 6),
                      }))
                    }
                  />
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => handleResetPin(u)}
                  >
                    Set PIN
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function RoleHomePage({ role }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [checkResult, setCheckResult] = useState(null);

  const runRoleCheck = async () => {
    try {
      const data = await apiRequest(ROLE_CHECK_PATH[role]);
      setCheckResult({ ok: true, text: `Role access verified for ${data.user} (${ROLE_LABELS[role]}).` });
    } catch (err) {
      setCheckResult({ ok: false, text: err.message });
    }
  };

  return (
    <div className="page-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Cafe Management &middot; ETB (Cash)</p>
          <h1>{ROLE_LABELS[role]}</h1>
        </div>
        <button type="button" className="btn btn-secondary" onClick={logout}>
          Sign Out
        </button>
      </header>

      <main className="content">
        <section className="card">
          <p className="welcome">
            Signed in as <strong>{user.name}</strong> (@{user.username})
          </p>
          <p className="muted">{ROLE_DESCRIPTIONS[role]}</p>

          <div className="actions-row">
            <button type="button" className="btn btn-secondary" onClick={runRoleCheck}>
              Verify Role Access
            </button>
            {role === 'owner' && (
              <button
                type="button"
                className="btn btn-primary"
                style={{ marginLeft: 8 }}
                onClick={() => navigate('/owner/report')}
              >
                Daily Report
              </button>
            )}
          </div>

          {checkResult && (
            <p className={checkResult.ok ? 'alert-success' : 'alert-error'}>
              {checkResult.text}
            </p>
          )}
        </section>

        {role === 'owner' && <OwnerStaffPanel />}
      </main>
    </div>
  );
}
