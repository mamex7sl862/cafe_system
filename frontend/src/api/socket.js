import { io } from 'socket.io-client';

export function createSocket() {
  return io({
    path: '/socket.io',
    withCredentials: true,
    transports: ['websocket', 'polling'],
  });
}
