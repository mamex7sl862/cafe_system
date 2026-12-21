export function formatETB(amount) {
  const value = Number(amount || 0);
  return `${value.toFixed(2)} ETB`;
}

export const CATEGORY_LABELS = {
  breakfast: 'Breakfast',
  lunch: 'Lunch',
  hot_drinks: 'Hot Drinks',
  snacks: 'Snacks',
};

export const STATUS_LABELS = {
  pending_payment: 'Pending Payment',
  in_progress: 'In Progress',
  ready: 'Ready',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};

export const CHANGE_STATUS_LABELS = {
  pending_approval: 'Waiting Order Taker',
  approved: 'Approved — Waiting Cashier',
  rejected: 'Rejected',
  confirmed: 'Confirmed',
};
