import { io, type Socket } from 'socket.io-client';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
} from '@limfosan/shared';

export type MesaSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

/** Cada pantalla posee su conexión y sus confirmaciones. */
export function createSocket(): MesaSocket {
  return io({
    path: '/socket.io/',
    autoConnect: false,
    reconnection: true,
    reconnectionDelay: 800,
    reconnectionDelayMax: 8000,
    timeout: 12000,
  });
}

/** El timeout de Socket.IO limpia la confirmación pendiente al cortar. */
export function emitAck<T>(
  sock: MesaSocket,
  event: string,
  ...args: unknown[]
): Promise<T> {
  if (!sock.connected) return Promise.reject(new Error('Sin conexión.'));
  const timed = sock.timeout(5000);
  const emit = timed.emitWithAck.bind(timed) as (
    event: string,
    ...args: unknown[]
  ) => Promise<T>;
  return emit(event, ...args);
}
