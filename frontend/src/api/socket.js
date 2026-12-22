import { io } from 'socket.io-client';

// Single shared socket instance for the lifetime of the page.
// Socket.IO's built-in reconnection handles backend restarts automatically.
let _socket = null;

export function getSocket() {
  if (!_socket) {
    _socket = io({
      path: '/socket.io',
      withCredentials: true,
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });
  }
  return _socket;
}

// Kept for backwards compatibility — returns the same singleton.
export function createSocket() {
  return getSocket();
}
