import { parse as parseCookie } from 'cookie';
import {
  ChangeTeamSchema,
  CommandSchema,
  GreetingSchema,
  JoinTableSchema,
  TeamCommandSchema,
  type SeatId,
  type ClientToServerEvents,
  type ServerToClientEvents,
} from '@limfosan/shared';
import type { Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import type { AppConfig } from '../config.js';
import { loadAuth, SESSION_COOKIE } from '../auth/sessions.js';
import type { DbHandle } from '../db/index.js';
import type { MatchManager } from './manager.js';
import {
  ManagerError,
  noSeat,
  outdatedTable,
  withTableLock,
} from './runtime.js';

interface MesaSocketData {
  userId: string;
  sessionId: string;
  binding?: { id: string; code: string; seat: SeatId; capacity: 2 | 4 | 6 };
}

export type MesaIo = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  MesaSocketData
>;
export type MesaSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  MesaSocketData
>;

/** Límite simple por clave para eventos de socket (una sola instancia). */
function makeSocketLimiter(windowMs: number, max: number) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, value] of hits) {
      if (value.resetAt <= now) hits.delete(key);
    }
  }, 60_000);
  timer.unref();
  return {
    allow(key: string): boolean {
      const now = Date.now();
      let entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        entry = { count: 0, resetAt: now + windowMs };
        hits.set(key, entry);
      }
      entry.count += 1;
      return entry.count <= max;
    },
    stop: () => clearInterval(timer),
  };
}

function originAllowed(config: AppConfig, origin: string | undefined): boolean {
  if (!origin) return true; // clientes no-navegador y pruebas
  try {
    const want = new URL(config.appUrl).host;
    return new URL(origin).host === want;
  } catch {
    return false;
  }
}

export interface RoomsHandle {
  io: MesaIo;
  close: () => Promise<void>;
}

export function attachRooms(
  httpServer: HttpServer,
  config: AppConfig,
  db: DbHandle['db'],
  manager: MatchManager,
): RoomsHandle {
  const io = new Server<
    ClientToServerEvents,
    ServerToClientEvents,
    Record<string, never>,
    MesaSocketData
  >(httpServer, {
    path: '/socket.io/',
    cors: { origin: false }, // mismo origen: la web la sirve este backend
  });
  manager.attachIo(io);

  const limitConnect = makeSocketLimiter(60_000, 60);
  const limitAction = makeSocketLimiter(60_000, 120);
  const pending = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;

  function track<T>(work: Promise<T>): Promise<T> {
    pending.add(work);
    return work.finally(() => {
      pending.delete(work);
    });
  }

  // Autenticación por cookie de sesión en el handshake (nunca por username).
  io.use(async (socket, next) => {
    try {
      if (closing) {
        next(new Error('Servidor en cierre'));
        return;
      }
      if (!originAllowed(config, socket.handshake.headers.origin)) {
        next(new Error('origen no permitido'));
        return;
      }
      const ip = socket.handshake.address ?? 'unknown';
      if (!limitConnect.allow(`conn:${ip}`)) {
        next(new Error('demasiadas conexiones'));
        return;
      }
      const cookies = parseCookie(socket.handshake.headers.cookie ?? '');
      const sid = cookies[SESSION_COOKIE];
      if (typeof sid !== 'string' || sid.length === 0) {
        next(new Error('sin sesión'));
        return;
      }
      const auth = await track(loadAuth(db, sid));
      if (closing) {
        next(new Error('Servidor en cierre'));
        return;
      }
      if (!auth) {
        next(new Error('sesión inválida'));
        return;
      }
      socket.data.userId = auth.user.id;
      socket.data.sessionId = auth.session.id;
      next();
    } catch {
      next(new Error('error de autenticación'));
    }
  });

  io.on('connection', (socket: MesaSocket) => {
    const { userId, sessionId } = socket.data;
    const queue = { chain: Promise.resolve() };

    function enqueue(work: () => Promise<void>): void {
      if (closing) return;
      void track(withTableLock(queue, work)).catch(() =>
        console.error('Error al procesar el socket de mesa'),
      );
    }

    async function detach(): Promise<void> {
      const binding = socket.data.binding;
      if (!binding) return;
      if (binding.capacity !== 2) {
        await manager.teams.disconnect(binding.id, socket);
        if (socket.data.binding === binding) socket.data.binding = undefined;
      } else {
        socket.data.binding = undefined;
        await manager.socketLeft(binding.id, userId, socket.id);
      }
    }

    function handle<T extends { ok: boolean; error?: string }>(
      ack: (reply: T) => void,
      work: (
        auth: NonNullable<Awaited<ReturnType<typeof loadAuth>>>,
      ) => Promise<void>,
      fallback: string,
      failure: (message: string, code?: string) => T,
    ) {
      if (typeof ack !== 'function') return;
      enqueue(async () => {
        try {
          if (!socket.connected) return;
          const fresh = await loadAuth(db, sessionId);
          if (!fresh || fresh.user.id !== userId) {
            ack(failure('Tu sesión venció. Recargá la página.'));
            socket.disconnect(true);
            return;
          }
          await work(fresh);
        } catch (err) {
          if (err instanceof ManagerError) {
            ack(failure(err.message, err.code));
            if (err.code === 'sesion_vencida') socket.disconnect(true);
          } else {
            console.error('Error al ejecutar un comando de mesa');
            ack(failure(fallback));
          }
        }
      });
    }

    socket.on('mesa:unirse', (payload, ack) => {
      handle(
        ack,
        async ({ user }) => {
          const parsed = JoinTableSchema.safeParse(payload);
          if (!parsed.success)
            throw new ManagerError(
              'ingreso_invalido',
              'Datos de ingreso inválidos. Revisá el código.',
            );
          const { code } = parsed.data;
          const row = await manager.tableByCode(code);
          const input = parsed.data;
          if (row.capacity !== 2) {
            if (!('intent' in input)) throw outdatedTable();
            if (socket.data.binding?.id !== row.id) await detach();
            await manager.teams.join(row.id, socket, input, ack);
            return;
          }
          if ('intent' in input)
            throw new ManagerError(
              'ingreso_invalido',
              'El duelo tiene dos asientos.',
            );
          if (socket.data.binding?.id !== row.id) await detach();
          const { seat } = await manager.joinByCode(
            code,
            userId,
            user.displayName,
          );
          if (!socket.connected) return;
          socket.data.binding = { id: row.id, code, seat, capacity: 2 };
          await manager.socketJoined(row.id, userId, socket.id, (snapshot) =>
            ack({ ok: true, snapshot }),
          );
        },
        'No se pudo unir a la mesa.',
        (error, reason) =>
          reason === 'sin_reserva'
            ? { ok: false, error, code: 'sin_reserva' as const }
            : { ok: false, error },
      );
    });

    socket.on('mesa:cambiar-equipo', (payload, ack) => {
      handle(
        ack,
        async () => {
          const binding = socket.data.binding;
          if (!binding || binding.capacity === 2) throw noSeat();
          const parsed = ChangeTeamSchema.safeParse(payload);
          if (!parsed.success)
            throw new ManagerError(
              'equipo_invalido',
              'Elegí un equipo válido.',
            );
          await manager.teams.changeTeam(
            binding.id,
            socket,
            parsed.data.code,
            parsed.data.side,
            ack,
          );
        },
        'No se pudo cambiar de equipo.',
        (error) => ({ ok: false, error }),
      );
    });

    socket.on('mesa:accion', (payload, ack) => {
      handle(
        ack,
        async () => {
          const binding = socket.data.binding;
          if (!binding) throw noSeat();
          if (!limitAction.allow(`act:${userId}`)) {
            throw new ManagerError(
              'limite_acciones',
              'Demasiadas acciones. Esperá un momento.',
            );
          }
          if (binding.capacity === 2) {
            const parsed = CommandSchema.strict().safeParse(payload);
            if (!parsed.success)
              throw new ManagerError(
                'jugada_invalida',
                'Jugada no válida. Reintentá.',
              );
            ack(
              await manager.applyCommand(
                binding.id,
                userId,
                parsed.data.commandId,
                parsed.data.action,
                socket.id,
              ),
            );
          } else {
            const parsed = TeamCommandSchema.safeParse(payload);
            if (!parsed.success)
              throw new ManagerError(
                'jugada_invalida',
                'Jugada no válida. Reintentá.',
              );
            ack(
              await manager.teams.applyCommand(binding.id, socket, parsed.data),
            );
          }
        },
        'No se pudo confirmar la jugada. Reintentá.',
        (error) => ({ ok: false, error }),
      );
    });

    socket.on('mesa:revancha', (ack) => {
      handle(
        ack,
        async () => {
          const binding = socket.data.binding;
          if (!binding) throw noSeat();
          if (binding.capacity === 2)
            await manager.voteRematch(binding.id, userId, socket.id);
          else await manager.teams.voteRematch(binding.id, socket);
          ack({ ok: true });
        },
        'No se pudo votar.',
        (error) => ({ ok: false, error }),
      );
    });

    socket.on('mesa:saludo', (payload) => {
      const binding = socket.data.binding;
      if (binding?.capacity !== 2) return;
      const parsed = GreetingSchema.safeParse(payload);
      if (!parsed.success) return;
      enqueue(async () => {
        if (!socket.connected || socket.data.binding !== binding) return;
        await manager.greet(binding.id, userId, socket.id, parsed.data.text);
      });
    });

    socket.on('mesa:salir', (ack) => {
      handle(
        ack,
        async () => {
          const binding = socket.data.binding;
          if (binding?.capacity === 2) {
            const status = await manager.leave(binding.id, userId, socket.id);
            if (status !== 'finished') await detach();
          } else if (binding) {
            throw outdatedTable();
          }
          ack({ ok: true });
        },
        'No se pudo salir de la mesa. Reintentá.',
        (error) => ({ ok: false, error }),
      );
    });

    socket.on('mesa:salir-equipo', (payload, ack) => {
      handle(
        ack,
        async () => {
          const binding = socket.data.binding;
          if (!binding || binding.capacity === 2) throw noSeat();
          await manager.teams.leave(binding.id, socket, payload);
          ack({ ok: true });
        },
        'No se pudo salir de la mesa. Reintentá.',
        (error) => ({ ok: false, error }),
      );
    });

    socket.on('disconnect', () => {
      enqueue(detach);
    });
  });

  return {
    io,
    close: () =>
      (closing ??= (async () => {
        limitConnect.stop();
        limitAction.stop();
        // Drena lo que ya se aceptó mientras los sockets y el pool siguen abiertos.
        await Promise.all([manager.shutdown(), Promise.allSettled(pending)]);
        await io.close();
      })()),
  };
}
