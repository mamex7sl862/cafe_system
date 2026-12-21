export const ROLES = {
  WAITER: 'waiter',
  DELIVERY: 'delivery',
  CASHIER: 'cashier',
  ORDER_TAKER: 'order_taker',
  OWNER: 'owner',
};

export const ALL_ROLES = Object.values(ROLES);

export const MENU_CATEGORIES = ['breakfast', 'lunch', 'hot_drinks', 'snacks'];

export const ORDER_STATUSES = {
  PENDING_PAYMENT: 'pending_payment',
  IN_PROGRESS: 'in_progress',
  READY: 'ready',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

export const CHANGE_STATUSES = {
  PENDING_APPROVAL: 'pending_approval',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  CONFIRMED: 'confirmed',
};

export const ORDER_TYPES = {
  DINE_IN: 'dine_in',
  DELIVERY: 'delivery',
};

export const PIN_REGEX = /^\d{6}$/;

export function toPublicUser(row) {
  return {
    id: row.id,
    name: row.name,
    username: row.username,
    role: row.role,
    is_active: row.is_active,
    failed_pin_attempts: row.failed_pin_attempts,
    lockout_count: row.lockout_count ?? 0,
    locked_until: row.locked_until,
    permanently_locked: Boolean(row.permanently_locked),
    created_at: row.created_at,
  };
}
