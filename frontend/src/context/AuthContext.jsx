import { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { apiRequest } from '../api/client.js';

const AuthContext = createContext(null);

export const ROLE_HOME_PATHS = {
  waiter: '/waiter',
  delivery: '/delivery',
  cashier: '/cashier',
  order_taker: '/order-taker',
  owner: '/owner',
};

export const ROLE_LABELS = {
  waiter: 'Inside Waiter',
  delivery: 'Delivery',
  cashier: 'Cashier',
  order_taker: 'Order Taker',
  owner: 'Owner',
};

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  const refreshMe = useCallback(async () => {
    try {
      const data = await apiRequest('/auth/me');
      setUser(data.user);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshMe();
  }, [refreshMe]);

  const login = useCallback(async (username, pin) => {
    const data = await apiRequest('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, pin }),
    });
    setUser(data.user);
    return data.user;
  }, []);

  const logout = useCallback(async () => {
    await apiRequest('/auth/logout', { method: 'POST' }).catch(() => {});
    setUser(null);
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, login, logout, refreshMe }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
