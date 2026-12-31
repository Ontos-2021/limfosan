import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  Action,
  ActionAck,
  Greeting,
  JoinResult,
  JoinTableInput,
  OnlineSnapshot,
  ServerToClientEvents,
  Team,
  TeamAction,
  TeamCommandInput,
  TeamExitInput,
} from '@limfosan/shared';
import { createSocket, emitAck } from './socket';
import { useToasts } from './toasts';

export type OnlineConnection =
  'idle' | 'joining' | 'connected' | 'reconnecting' | 'error';

interface Entry {
  code: string;
  initialSide?: Team;
}
interface Pending {
  payload: { commandId: string; action: Action } | TeamCommandInput;
  expected: number | null;
  sent: boolean;
}

function commandId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (value) =>
    value.toString(16).padStart(2, '0'),
  ).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function joinRequest(code: string, v: 1 | 2, side?: Team): JoinTableInput {
  if (v === 1) return { code };
  return side
    ? { code, v, intent: 'enter', side }
    : { code, v, intent: 'resume' };
}

export function useOnlineMatch(
  v: 1 | 2,
  onRematchCode: (code: string) => void,
) {
  const [socket] = useState(createSocket);
  const [code, setCode] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<OnlineSnapshot | null>(null);
  const [connection, setConnection] = useState<OnlineConnection>('idle');
  const [error, setError] = useState<string | null>(null);
  const [needsSeat, setNeedsSeat] = useState(false);
  const [greeting, setGreeting] = useState<{
    from: string;
    text: string;
    at: number;
  } | null>(null);
  const [sending, setSending] = useState(false);
  const entry = useRef<Entry | null>(null);
  const joinAttempt = useRef(0);
  const latest = useRef<OnlineSnapshot | null>(null);
  const pending = useRef<Pending | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const rematchCb = useRef(onRematchCode);
  rematchCb.current = onRematchCode;
  const { push } = useToasts();

  const clearPending = useCallback(() => {
    clearTimeout(retryTimer.current);
    pending.current = null;
    setSending(false);
  }, []);

  const accept = useCallback(
    (next: OnlineSnapshot) => {
      if (entry.current?.code !== next.table.code) return;
      const previous = latest.current;
      if (
        previous &&
        (previous.v !== next.v ||
          previous.seq > next.seq ||
          (previous.v === 2 &&
            next.v === 2 &&
            previous.revision > next.revision))
      )
        return;
      if (next.v === 1 && next.rematch.newCode) {
        // El estado alcanza para llegar a la revancha aunque se pierda el
        // aviso; al cambiar de mesa, el aviso posterior ya no coincide.
        rematchCb.current(next.rematch.newCode);
        return;
      }
      latest.current = next;
      setSnapshot(next);
      const expected = pending.current?.expected;
      if (expected !== null && expected !== undefined && next.seq >= expected)
        clearPending();
    },
    [clearPending],
  );

  const submit = useCallback(
    function send(command: Pending) {
      if (!socket.connected || command.sent || pending.current !== command)
        return;
      command.sent = true;
      void emitAck<ActionAck>(socket, 'mesa:accion', command.payload)
        .then((ack) => {
          if (pending.current !== command) return;
          if (!ack.ok) {
            clearPending();
            push(ack.error ?? 'Jugada rechazada.', 'error');
          } else if (
            ack.seq === undefined ||
            (latest.current?.seq ?? -1) >= ack.seq
          ) {
            clearPending();
          } else {
            command.expected = ack.seq;
            retryTimer.current = setTimeout(() => {
              const current = entry.current;
              if (current && pending.current === command) {
                void emitAck<JoinResult>(
                  socket,
                  'mesa:unirse',
                  joinRequest(current.code, v),
                )
                  .then((res) => {
                    if (res.snapshot && entry.current === current)
                      accept(res.snapshot);
                  })
                  .catch(() => undefined);
              }
            }, 1000);
          }
        })
        .catch(() => {
          command.sent = false;
          if (pending.current === command && socket.connected) {
            retryTimer.current = setTimeout(() => send(command), 500);
          }
        });
    },
    [accept, clearPending, push, socket, v],
  );

  const doJoin = useCallback(
    (current: Entry) => {
      const attempt = ++joinAttempt.current;
      const request = joinRequest(current.code, v, current.initialSide);
      current.initialSide = undefined;
      void emitAck<JoinResult>(socket, 'mesa:unirse', request)
        .then((ack) => {
          if (entry.current !== current || joinAttempt.current !== attempt)
            return;
          if (
            ack.ok &&
            ack.snapshot &&
            ack.snapshot.table.code === current.code
          ) {
            accept(ack.snapshot);
            if (entry.current !== current) return;
            setConnection('connected');
            setError(null);
            setNeedsSeat(false);
            if (pending.current) submit(pending.current);
          } else {
            if (ack.code === 'sin_reserva') {
              latest.current = null;
              setSnapshot(null);
              clearPending();
              setNeedsSeat(true);
            }
            setError(ack.error ?? 'No se pudo unir a la mesa.');
            setConnection('error');
          }
        })
        .catch(() => {
          if (
            entry.current !== current ||
            joinAttempt.current !== attempt ||
            !socket.connected
          )
            return;
          setError('Sin respuesta del servidor. Reintentá.');
          setConnection('error');
        });
    },
    [accept, clearPending, socket, submit, v],
  );

  const join = useCallback(
    (nextCode: string, side?: Team) => {
      const current: Entry = {
        code: nextCode.trim().toUpperCase(),
        initialSide: side,
      };
      if (entry.current?.code !== current.code) {
        clearPending();
        latest.current = null;
        setSnapshot(null);
        setGreeting(null);
      }
      entry.current = current;
      setCode(current.code);
      setError(null);
      setNeedsSeat(false);
      setConnection('joining');
      if (socket.connected) doJoin(current);
      else socket.connect();
    },
    [clearPending, doJoin, socket],
  );

  const leave = useCallback(
    async (teamExit?: TeamExitInput): Promise<boolean> => {
      const current = entry.current;
      if (
        teamExit &&
        (teamExit.code !== current?.code ||
          (teamExit.intent === 'forfeit' && !socket.connected))
      )
        return false;
      if (socket.connected && latest.current) {
        try {
          const reply = teamExit
            ? await emitAck<ActionAck>(socket, 'mesa:salir-equipo', teamExit)
            : await emitAck<ActionAck>(socket, 'mesa:salir');
          if (!reply.ok)
            throw new Error(reply.error ?? 'No se pudo salir. Reintentá.');
        } catch (err) {
          push(
            err instanceof Error ? err.message : 'No se pudo salir. Reintentá.',
            'error',
          );
          return false;
        }
      }
      if (entry.current !== current) return false;
      entry.current = null;
      latest.current = null;
      clearPending();
      socket.disconnect();
      setCode(null);
      setSnapshot(null);
      setGreeting(null);
      setConnection('idle');
      setError(null);
      setNeedsSeat(false);
      return true;
    },
    [clearPending, push, socket],
  );

  useEffect(() => {
    const onError = (err: { message: string }) => push(err.message, 'error');
    const onRematch = ({
      code,
      fromCode,
    }: {
      code: string;
      fromCode?: string;
    }) => {
      if (entry.current && (!fromCode || fromCode === entry.current.code))
        rematchCb.current(code);
    };
    const onGreeting: ServerToClientEvents['mesa:saludo'] = (payload) => {
      const current = latest.current;
      if (current?.v === 1 && current.table.code === entry.current?.code)
        setGreeting({ ...payload, at: Date.now() });
    };
    const onDisconnect = (reason: string) => {
      if (!entry.current) return;
      joinAttempt.current += 1;
      if (reason === 'io server disconnect') {
        setError('Tu sesión venció. Recargá la página para seguir.');
        setConnection('error');
      } else {
        setConnection('reconnecting');
      }
    };
    const onConnect = () => {
      if (entry.current) doJoin(entry.current);
    };
    const onConnectError = (err: Error) => {
      if (/sesión|origen|demasiadas conexiones/i.test(err.message)) {
        setError(
          /demasiadas/.test(err.message)
            ? 'Hay mucha gente conectada. Reintentá en unos segundos.'
            : 'Tu sesión venció. Recargá la página.',
        );
        setConnection('error');
      }
    };
    socket.on('mesa:estado', accept);
    socket.on('mesa:error', onError);
    socket.on('mesa:revancha-lista', onRematch);
    socket.on('mesa:saludo', onGreeting);
    socket.on('disconnect', onDisconnect);
    socket.on('connect', onConnect);
    socket.on('connect_error', onConnectError);
    return () => {
      socket.off('mesa:estado', accept);
      socket.off('mesa:error', onError);
      socket.off('mesa:revancha-lista', onRematch);
      socket.off('mesa:saludo', onGreeting);
      socket.off('disconnect', onDisconnect);
      socket.off('connect', onConnect);
      socket.off('connect_error', onConnectError);
      clearTimeout(retryTimer.current);
      socket.disconnect();
    };
  }, [accept, doJoin, push, socket]);

  const sendAction = (action: Action | TeamAction) => {
    const state = latest.current;
    if (!state || pending.current || connection !== 'connected') return;
    const id = commandId();
    let payload: Pending['payload'];
    if (state.v === 2) {
      if (action.type === 'mazo' && !('confirmed' in action)) return;
      payload = {
        v: 2,
        commandId: id,
        code: state.table.code,
        expectedSeq: state.seq,
        action,
      };
    } else {
      if (action.type === 'quieroRetruco' || action.type === 'quieroValeCuatro')
        return;
      payload = { commandId: id, action };
    }
    const command = { payload, expected: null, sent: false };
    pending.current = command;
    setSending(true);
    submit(command);
  };

  const changeTeam = async (side: Team): Promise<void> => {
    const current = entry.current;
    if (!current || connection !== 'connected') return;
    try {
      const ack = await emitAck<JoinResult>(socket, 'mesa:cambiar-equipo', {
        code: current.code,
        side,
      });
      if (entry.current !== current) return;
      if (!ack.ok || !ack.snapshot)
        throw new Error(ack.error ?? 'No se pudo cambiar de equipo.');
      accept(ack.snapshot);
    } catch (err) {
      if (entry.current === current)
        push(
          err instanceof Error ? err.message : 'No se pudo cambiar de equipo.',
          'error',
        );
    }
  };

  const voteRematch = async () => {
    try {
      const ack = await emitAck<ActionAck>(socket, 'mesa:revancha');
      if (!ack.ok) throw new Error(ack.error ?? 'No se pudo votar.');
    } catch (err) {
      push(err instanceof Error ? err.message : 'No se pudo votar.', 'error');
    }
  };

  const sendGreeting = (text: Greeting) => {
    if (socket.connected) socket.emit('mesa:saludo', { text });
  };

  useEffect(() => {
    if (!greeting) return;
    const timer = setTimeout(() => setGreeting(null), 3000);
    return () => clearTimeout(timer);
  }, [greeting]);

  return {
    code,
    snapshot,
    connection,
    error,
    needsSeat,
    greeting,
    sending,
    join,
    leave,
    sendAction,
    changeTeam,
    voteRematch,
    sendGreeting,
  };
}
