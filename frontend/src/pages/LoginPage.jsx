import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ROLE_HOME_PATHS, useAuth } from '../context/AuthContext.jsx';

const KEYPAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'];
const PIN_LENGTH = 6;

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();

  const [username, setUsername] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleKey = (key) => {
    setError('');
    if (key === 'C') {
      setPin('');
    } else if (key === '⌫') {
      setPin((prev) => prev.slice(0, -1));
    } else if (pin.length < PIN_LENGTH) {
      setPin((prev) => prev + key);
    }
  };

  const handlePinInputChange = (e) => {
    const digits = e.target.value.replace(/\D/g, '').slice(0, PIN_LENGTH);
    setError('');
    setPin(digits);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    const trimmed = username.trim();
    if (!trimmed) {
      setError('Enter your username.');
      return;
    }
    if (pin.length !== PIN_LENGTH) {
      setError('Enter your 6-digit PIN.');
      return;
    }

    setSubmitting(true);
    try {
      const user = await login(trimmed, pin);
      navigate(ROLE_HOME_PATHS[user.role] || '/', { replace: true });
    } catch (err) {
      setError(err.message);
      setPin('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="screen-center">
      <section className="card login-card">
        <header className="login-header">
          <p className="eyebrow">Cafe Management</p>
          <h1>Staff Sign In</h1>
          <p className="muted">Enter your username and 6-digit PIN.</p>
        </header>

        <form onSubmit={handleSubmit} className="login-form" autoComplete="off">
          <label className="field">
            <span>Username</span>
            <input
              type="text"
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                setError('');
              }}
              placeholder="e.g. waiter1"
              autoCapitalize="none"
              autoCorrect="off"
              inputMode="text"
              disabled={submitting}
            />
          </label>

          <div className="field">
            <label htmlFor="pin-input">6-Digit PIN</label>
            <div className="pin-dots" aria-hidden="true">
              {Array.from({ length: PIN_LENGTH }).map((_, idx) => (
                <span key={idx} className={`pin-dot ${idx < pin.length ? 'filled' : ''}`} />
              ))}
            </div>
            <input
              id="pin-input"
              className="pin-hidden-input"
              type="password"
              inputMode="numeric"
              maxLength={PIN_LENGTH}
              value={pin}
              onChange={handlePinInputChange}
              placeholder="••••••"
              disabled={submitting}
            />
          </div>

          <div className="keypad" role="group" aria-label="PIN keypad">
            {KEYPAD_KEYS.map((key) => (
              <button
                key={key}
                type="button"
                className={`key-btn ${key === 'C' || key === '⌫' ? 'key-util' : ''}`}
                onClick={() => handleKey(key)}
                disabled={submitting}
              >
                {key}
              </button>
            ))}
          </div>

          {error && (
            <p className="alert-error" role="alert">
              {error}
            </p>
          )}

          <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
            {submitting ? 'Signing in...' : 'Sign In'}
          </button>
        </form>
      </section>
    </main>
  );
}
