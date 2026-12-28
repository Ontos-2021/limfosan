import { useEffect, useState } from 'react';
import type { CreateTableInput, Team } from '@limfosan/shared';
import { api, ApiError } from './api';
import { useSession } from './session';
import { TeamChoice } from './TeamChoice';
import { useToasts } from './toasts';

export default function Lobby({
  onJoin,
  onExit,
}: {
  onJoin: (code: string) => void;
  onExit: () => void;
}) {
  const { status, refresh } = useSession();
  const { push } = useToasts();
  const [code, setCode] = useState('');
  const [capacity, setCapacity] = useState<2 | 4 | 6>(2);
  const [side, setSide] = useState<Team>('A');
  const [busy, setBusy] = useState(false);
  const [teams, setTeams] = useState(false);

  useEffect(() => {
    if (status !== 'ready') return;
    let active = true;
    void api
      .get<{ teams: boolean }>('/api/mesas/opciones')
      .then((res) => {
        if (active) setTeams(res.teams);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [status]);

  async function create() {
    setBusy(true);
    try {
      const options: CreateTableInput =
        capacity === 2 ? { capacity } : { capacity, side };
      const data = await api.post<{ code: string }>('/api/mesas', options);
      onJoin(data.code);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'equipos_pausados') {
        setTeams(false);
        setCapacity(2);
        push('Las altas de equipos están pausadas.', 'error');
      } else {
        push(
          err instanceof ApiError && err.code === 'mesas_pausadas'
            ? 'Las mesas nuevas están pausadas. Probá más tarde.'
            : 'No se pudo crear la mesa. Reintentá.',
          'error',
        );
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="online-lobby" id="lobby">
      <div className="table-heading">
        <h1>Jugar en línea</h1>
      </div>
      {status === 'offline' ? (
        <div className="lobby-card" role="alert">
          <h2>Sin conexión</h2>
          <p>Revisá tu conexión y probá de nuevo.</p>
          <button
            className="button button-primary"
            onClick={() => void refresh()}
          >
            Reintentar
          </button>
        </div>
      ) : (
        <div className="online-lobby-columns">
          <form
            className="lobby-card"
            onSubmit={(event) => {
              event.preventDefault();
              void create();
            }}
          >
            <h2>Crear mesa privada</h2>
            <p>
              Compartí el enlace o el código. La partida arranca cuando la mesa
              está completa.
            </p>
            {teams && (
              <label className="form-field">
                <span>Modalidad</span>
                <select
                  value={capacity}
                  disabled={busy}
                  onChange={(event) => {
                    const option = event.target.value;
                    setCapacity(option === '4' ? 4 : option === '6' ? 6 : 2);
                  }}
                >
                  <option value="2">2 · duelo</option>
                  <option value="4">4 · parejas</option>
                  <option value="6">6 · tríos</option>
                </select>
              </label>
            )}
            {capacity !== 2 && (
              <TeamChoice side={side} onChange={setSide} disabled={busy} />
            )}
            <button
              className="button button-primary"
              disabled={busy || status !== 'ready'}
            >
              {busy ? 'Creando mesa…' : 'Crear mesa'}
            </button>
          </form>
          <form
            className="lobby-card"
            onSubmit={(event) => {
              event.preventDefault();
              const normalized = code.trim().toUpperCase();
              if (/^[A-Z0-9]{6}$/.test(normalized)) onJoin(normalized);
              else push('El código tiene 6 letras o números.', 'error');
            }}
          >
            <h2>Unirse con código</h2>
            <p>Usá el código de seis caracteres que te pasaron.</p>
            <label className="form-field">
              <span>Código de mesa</span>
              <input
                value={code}
                onChange={(event) => setCode(event.target.value.toUpperCase())}
                placeholder="ABC123"
                maxLength={6}
                autoComplete="off"
                autoCapitalize="characters"
              />
            </label>
            <button
              className="button button-secondary"
              disabled={status !== 'ready'}
            >
              Unirse
            </button>
          </form>
        </div>
      )}
      <button className="text-button" onClick={onExit}>
        ← Volver a jugar contra la CPU
      </button>
    </main>
  );
}
