import { useEffect, useRef, useState } from 'react';
import {
  bidLabel,
  cardId,
  cardLabel,
  otherTeam,
  seatIndex,
  seatLabel,
  tableOrder,
  TRUCO_WORTH,
} from '@limfosan/juego-truco';
import type {
  Team,
  TeamAction,
  TeamEvent,
  TeamExitInput,
  TeamSnapshot,
  TeamTableMeta,
} from '@limfosan/shared';
import { api } from './api';
import { CardBack, CardFace, toCardView } from './Card';
import { HandCards, malasBuenas } from './table-ui';
import { TeamChoice, teamMode } from './TeamChoice';
import { useOnlineMatch } from './useOnlineMatch';
import { useToasts } from './toasts';
import './teams.css';

type Panel = 'mazo' | 'abandonar' | 'reportar';

const labels = {
  truco: 'Truco',
  retruco: 'Retruco',
  valeCuatro: 'Vale cuatro',
  envido: 'Envido',
  realEnvido: 'Real envido',
  faltaEnvido: 'Falta envido',
  quiero: '¡Quiero!',
  noQuiero: 'No quiero',
  quieroRetruco: 'Quiero y retruco',
  quieroValeCuatro: 'Quiero y vale cuatro',
  mazo: 'Ir al mazo',
};
const envido = ['envido', 'realEnvido', 'faltaEnvido'] as const;
const cantos = ['truco', 'retruco', 'valeCuatro', ...envido] as const;
const respuestas = [
  'quiero',
  'noQuiero',
  'quieroRetruco',
  'quieroValeCuatro',
  ...envido,
] as const;

function eventText(event: TeamEvent | null): string {
  if (!event) return '';
  switch (event.kind) {
    case 'deal':
      return 'Se repartió la primera mano.';
    case 'play':
      return `${seatLabel(event.by)} jugó una carta.`;
    case 'bid':
      return `${seatLabel(event.by)} cantó ${labels[event.bid].toLowerCase()}.`;
    case 'response':
      return `${seatLabel(event.by)} dijo quiero.`;
    case 'envido':
      return event.seat
        ? `${seatLabel(event.seat)} ganó el envido con ${event.value}. Equipo ${event.winner} suma ${event.points}.`
        : `Envido rechazado. Equipo ${event.winner} suma ${event.points}.`;
    case 'handEnd': {
      const points = `Equipo ${event.winner} suma ${event.points}.`;
      if (event.reason === 'mazo')
        return `${seatLabel(event.by)} fue al mazo. ${points}`;
      if (event.reason === 'noQuiero')
        return `${seatLabel(event.by)} dijo no quiero. ${points}`;
      return `Terminó la mano. ${points}`;
    }
    case 'forfeit':
      return `Terminó la partida por abandono de ${seatLabel(event.by)}.`;
  }
}

function countdown(deadline: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function SeatList({ snap }: { snap: TeamSnapshot }) {
  return (
    <div className="team-rosters">
      {(['A', 'B'] as const).map((team) => {
        const order = tableOrder(snap.table.capacity).filter(
          (seat) => seatIndex(seat) % 2 === (team === 'A' ? 0 : 1),
        );
        const present = snap.seats.filter(
          (seat) => seat.side === team && seat.online,
        ).length;
        return (
          <section
            className="team-roster"
            key={team}
            aria-label={`Equipo ${team}`}
          >
            <h2>
              Equipo {team}{' '}
              <span>
                {present}/{order.length}
              </span>
            </h2>
            <ol>
              {order.map((position) => {
                const member = snap.seats.find(({ seat }) => seat === position);
                return (
                  <li key={position}>
                    <strong>{seatLabel(position)}</strong>
                    {member ? (
                      <div>
                        <div className="team-member-name">
                          {member.name}
                          {position === snap.me.seat ? ' · vos' : ''}
                        </div>
                        <span>
                          {member.online
                            ? 'Presente'
                            : 'Ausente · lugar reservado'}
                        </span>
                      </div>
                    ) : (
                      <span>Vacante</span>
                    )}
                  </li>
                );
              })}
            </ol>
          </section>
        );
      })}
    </div>
  );
}

function Board({ snap }: { snap: TeamSnapshot }) {
  const hand = snap.hand;
  if (!hand) return null;
  const lastTrick = hand.tricks.at(-1);
  const current = hand.plays.length ? hand.plays : (lastTrick?.plays ?? []);
  const order = tableOrder(snap.table.capacity, hand.mano);
  return (
    <div className="teams-felt" data-capacity={snap.table.capacity}>
      <ol
        className="team-circle"
        role="list"
        aria-label="Asientos desde la mano"
      >
        {order.map((position) => {
          const member = snap.seats.find(({ seat }) => seat === position)!;
          const mine = position === snap.me.seat;
          const relative =
            (seatIndex(position) -
              seatIndex(snap.me.seat) -
              1 +
              snap.table.capacity) %
            snap.table.capacity;
          return (
            <li
              key={position}
              data-position={mine ? 'mine' : relative}
              aria-current={snap.actor === position ? 'true' : undefined}
            >
              <div className="team-seat-tools">
                <strong>
                  {seatLabel(position)}
                  {mine ? ' · vos' : ''}
                </strong>
                {hand.pies[member.side] === position && <span>Pie</span>}
              </div>
              <div className="team-member-name" title={member.name}>
                {member.name}
              </div>
              <span className="team-presence">
                {member.online ? 'Presente' : 'Ausente'}
              </span>
              {!mine && (
                <div
                  className="team-card-backs"
                  role="img"
                  aria-label={`${member.count} cartas ocultas`}
                >
                  {Array.from({ length: member.count }, (_, index) => (
                    <CardBack key={index} />
                  ))}
                  {member.count === 0 && (
                    <span aria-hidden="true">0 cartas</span>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      <section className="team-trick" aria-label="Baza en la mesa">
        <h2>{`Baza ${hand.plays.length || !lastTrick ? hand.tricks.length + 1 : hand.tricks.length}`}</h2>
        {current.length === 0 ? (
          <p>Sale {seatLabel(hand.leader)}.</p>
        ) : (
          <ol aria-label="Cartas jugadas">
            {current.map(({ seat, card }) => (
              <li key={seat} className="team-play">
                <span>{seatLabel(seat)}</span>
                <CardFace card={toCardView(card)} />
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

function TeamSummary({ snap }: { snap: TeamSnapshot }) {
  const hand = snap.hand;
  const previous = hand?.previous;
  const tricks = hand?.tricks ?? [];
  return (
    <>
      {tricks.length > 0 && (
        <ol className="team-trick-results" aria-label="Bazas resueltas">
          {tricks.map((trick, i) => (
            <li key={i}>
              {i + 1}.ª baza ·{' '}
              {trick.winner === 'parda' ? 'Parda' : `Equipo ${trick.winner}`}
            </li>
          ))}
        </ol>
      )}
      {previous && previous.number !== hand?.number && (
        <details className="team-details">
          <summary>
            Mano {previous.number} · {previous.winner} sumó {previous.points}
          </summary>
          <ol>
            {previous.tricks.map((trick, index) => (
              <li key={index}>
                {index + 1}.ª baza ·{' '}
                {trick.winner === 'parda' ? 'Parda' : `Equipo ${trick.winner}`}
                <ul>
                  {trick.plays.map(({ seat, card }) => (
                    <li key={seat}>
                      {seatLabel(seat)} · {cardLabel(card)}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
          {previous.plays.length > 0 && (
            <ul aria-label="Últimas cartas jugadas">
              {previous.plays.map(({ seat, card }) => (
                <li key={seat}>
                  {seatLabel(seat)} · {cardLabel(card)}
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
      <details className="team-details">
        <summary>Cómo se juega por equipos</summary>
        <p>
          Gana el equipo que llega a 30. Juegan todos en cada baza, en orden
          alternado.
        </p>
        <p>
          El equipo del asiento que debe jugar puede abrir un canto. Contesta el
          pie rival, que es el último de su equipo en el orden desde la mano
          actual.
        </p>
        <p>
          En el envido cuenta el mayor valor individual. Si hay empate, gana
          quien aparezca primero a partir de la mano.
        </p>
      </details>
    </>
  );
}

export default function TeamTable({
  info,
  onExit,
}: {
  info: TeamTableMeta;
  onExit: () => void;
}) {
  const { push } = useToasts();
  const [meta, setMeta] = useState<TeamTableMeta | null>(info);
  const [side, setSide] = useState<Team | null>(
    info.cupos?.A === 0 ? 'B' : 'A',
  );
  const [selection, setSelection] = useState<{
    id: string;
    seq: number;
  } | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const modal = useRef<HTMLDialogElement>(null);
  const responseFocus = useRef<HTMLHeadingElement>(null);
  const resultFocus = useRef<HTMLHeadingElement>(null);

  const online = useOnlineMatch(2, (code) => goRematch(code));
  const snap = online.snapshot?.v === 2 ? online.snapshot : null;
  const code = online.code ?? info.code;
  const hand = snap?.hand;
  const pending = hand?.pending;
  const waiting = snap?.table.status === 'waiting';
  const playing = snap?.table.status === 'playing';
  const finished = snap?.table.status === 'finished';
  const connected = online.connection === 'connected';
  const enabled = connected && !online.sending;
  const mayRespond = Boolean(
    pending && pending.responder === snap?.me.seat && snap?.response,
  );

  function goRematch(next: string) {
    const url = new URL(window.location.href);
    url.searchParams.set('mesa', next);
    window.history.replaceState(null, '', url);
    setPanel(null);
    setSelection(null);
    online.join(next);
  }

  useEffect(() => {
    if (info.seated) online.join(info.code);
  }, [info.code, info.seated, online.join]);

  useEffect(() => {
    if (online.connection !== 'error' || snap) return;
    let active = true;
    if (online.needsSeat) {
      setMeta(null);
      setSide(null);
      setPanel(null);
    }
    void api
      .get<TeamTableMeta>(`/api/mesas/${code}`)
      .then((updated) => {
        if (active) setMeta(updated);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [code, online.connection, online.needsSeat, snap]);

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [playing]);

  useEffect(() => {
    if (panel) modal.current?.showModal();
    else modal.current?.close();
  }, [panel]);

  useEffect(() => {
    if (connected && mayRespond) responseFocus.current?.focus();
  }, [connected, mayRespond, snap?.seq]);

  useEffect(() => {
    if (finished) resultFocus.current?.focus();
  }, [finished]);

  function act(action: TeamAction) {
    online.sendAction(action);
    setSelection(null);
  }

  async function leave(input: TeamExitInput) {
    setPanel(null);
    setBusy(true);
    try {
      if (await online.leave(input)) onExit();
    } finally {
      setBusy(false);
    }
  }

  async function copy(text: string, message: string) {
    try {
      await navigator.clipboard.writeText(text);
      push(message);
    } catch {
      push(`El código de mesa es ${code}.`, 'error');
    }
  }

  async function report() {
    setBusy(true);
    try {
      await api.post('/api/reportes', {
        tableCode: code,
        reason: reason.trim(),
      });
      setReason('');
      setPanel(null);
      push('Reporte enviado.');
    } catch {
      push('No se pudo enviar el reporte.', 'error');
    } finally {
      setBusy(false);
    }
  }

  const opponent = snap ? otherTeam(snap.me.side) : 'B';
  const selected =
    selection?.seq === snap?.seq ? (selection?.id ?? null) : null;
  const actions = snap?.allowed ?? [];
  const has = (type: TeamAction['type']) =>
    actions.some((action) => action.type === type);
  const canPlay = enabled && has('play');
  const selectedCard = hand?.myCards.find((card) => cardId(card) === selected);
  const connectionIssue =
    online.connection === 'reconnecting' || online.connection === 'error';
  const choiceBusy =
    online.connection === 'joining' || online.connection === 'reconnecting';
  const present = snap?.seats.filter((seat) => seat.online).length ?? 0;
  const mode = teamMode(info.capacity);

  return (
    <main className="teams-shell">
      <header className="team-page-heading">
        <div>
          <p>Mesa {code}</p>
          <h1>{mode} en línea</h1>
        </div>
        {snap && (
          <button
            className="text-button"
            disabled={busy || (playing && !connected)}
            onClick={() => {
              const { status: phase } = snap.table;
              if (phase === 'playing') setPanel('abandonar');
              else
                void leave({ code: snap.table.code, phase, intent: 'leave' });
            }}
          >
            {playing ? 'Abandonar partida' : 'Salir'}
          </button>
        )}
      </header>
      {connectionIssue && (
        <div className="team-notice" role="alert">
          <p>
            {online.connection === 'reconnecting'
              ? 'Sin conexión. Recuperando tu lugar…'
              : online.error}
          </p>
          {snap && online.connection === 'error' && (
            <button
              className="button button-secondary"
              onClick={() => online.join(code)}
            >
              Reintentar
            </button>
          )}
        </div>
      )}
      {!snap ? (
        <section className="lobby-card team-entry">
          {!meta || meta.code !== code || meta.seated ? (
            <>
              <h2>
                {online.connection === 'error'
                  ? 'No pudimos entrar'
                  : 'Entrando a tu mesa'}
              </h2>
              {online.connection === 'error' ? (
                <button
                  className="button button-primary"
                  onClick={() => online.join(code)}
                >
                  Reintentar
                </button>
              ) : (
                <p role="status">Buscando tu asiento…</p>
              )}
            </>
          ) : meta.availability === 'open' && meta.cupos ? (
            <>
              <h2>Tomá asiento</h2>
              <p>{info.capacity / 2} por equipo · A 30 puntos · Sin flor</p>
              <TeamChoice
                side={side}
                onChange={setSide}
                cupos={meta.cupos}
                disabled={choiceBusy}
              />
              <button
                className="button button-primary"
                disabled={choiceBusy || !side || meta.cupos[side] === 0}
                onClick={() => {
                  if (side) online.join(code, side);
                }}
              >
                {choiceBusy ? 'Uniéndote…' : 'Confirmar equipo'}
              </button>
            </>
          ) : (
            <h2>
              {meta.availability === 'full'
                ? 'Mesa llena'
                : meta.availability === 'reserved'
                  ? 'Revancha reservada'
                  : 'Mesa cerrada'}
            </h2>
          )}
          <button className="text-button" onClick={onExit}>
            ← Volver
          </button>
        </section>
      ) : waiting ? (
        <section
          className="team-wait"
          aria-label="Espera de la mesa"
          aria-busy={!connected}
        >
          <h2 aria-live="polite" aria-atomic="true">
            Presentes {present}/{snap.table.capacity}
          </h2>
          <p>
            {snap.seats.length === snap.table.capacity &&
            snap.seats.some(({ online }) => !online)
              ? `Esperando que vuelva ${seatLabel(snap.seats.find(({ online }) => !online)!.seat)}.`
              : `${snap.table.capacity - present === 1 ? 'Falta 1' : 'Faltan ' + (snap.table.capacity - present)}. La partida empieza cuando estén todos presentes.`}
          </p>
          <SeatList snap={snap} />
          <div className="team-actions">
            <button
              className="button button-primary"
              onClick={() =>
                void copy(
                  `${window.location.origin}/?mesa=${code}`,
                  'Enlace copiado.',
                )
              }
            >
              Copiar enlace
            </button>
            <button
              className="button button-secondary"
              onClick={() => void copy(code, 'Código copiado.')}
            >
              Copiar código
            </button>
            {!snap.table.reserved && (
              <button
                className="button button-secondary"
                disabled={
                  !connected ||
                  busy ||
                  snap.seats.filter((seat) => seat.side === opponent).length ===
                    snap.table.capacity / 2
                }
                onClick={async () => {
                  setBusy(true);
                  try {
                    await online.changeTeam(opponent);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Cambiar al equipo {opponent}
              </button>
            )}
          </div>
        </section>
      ) : snap.table.status === 'cancelled' ? (
        <section className="lobby-card">
          <h2 role="status">Se cerró la espera</h2>
          <p>Podés crear otra mesa privada.</p>
        </section>
      ) : (
        <>
          <div className="team-match">
            <section className="team-main" aria-label="Mesa de equipos">
              <div className="team-score" aria-label="Marcador">
                <div>
                  <span>Nosotros {snap.me.side}</span>
                  <strong>{snap.scores[snap.me.side]}</strong>
                  <small>{malasBuenas(snap.scores[snap.me.side])}</small>
                </div>
                <span>A 30</span>
                <div>
                  <span>Ellos {opponent}</span>
                  <strong>{snap.scores[opponent]}</strong>
                  <small>{malasBuenas(snap.scores[opponent])}</small>
                </div>
              </div>
              {finished && snap.result ? (
                <section className="team-result" aria-label="Fin de la partida">
                  <h2
                    aria-live="polite"
                    aria-atomic="true"
                    ref={resultFocus}
                    tabIndex={-1}
                  >
                    Ganó el equipo {snap.result.winner}
                  </h2>
                  <p>
                    {snap.result.reason === 'puntos'
                      ? 'Partida definida por puntos.'
                      : `${seatLabel(snap.result.bySeat)} · ${
                          {
                            salida: 'Abandonó la partida.',
                            gracia: 'Venció su tiempo de reconexión.',
                            reconexiones: 'Alcanzó el límite de reconexiones.',
                          }[snap.result.cause]
                        }`}
                  </p>
                  {snap.rematch.newCode ? (
                    <button
                      className="button button-primary"
                      onClick={() => goRematch(snap.rematch.newCode!)}
                    >
                      Entrar a la revancha
                    </button>
                  ) : (
                    <button
                      className="button button-primary"
                      disabled={
                        !connected ||
                        busy ||
                        (snap.rematch.votes.includes(snap.me.seat) &&
                          !snap.rematch.paused)
                      }
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await online.voteRematch();
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      {snap.rematch.paused
                        ? 'Reintentar revancha'
                        : 'Pedir revancha'}{' '}
                      · {snap.rematch.votes.length}/{snap.table.capacity}
                    </button>
                  )}
                  <p>
                    {snap.rematch.votes.length < snap.table.capacity
                      ? `Falta el voto de ${tableOrder(snap.table.capacity)
                          .filter((seat) => !snap.rematch.votes.includes(seat))
                          .map(seatLabel)
                          .join(', ')}.`
                      : snap.rematch.paused
                        ? 'Las altas están pausadas. Conservamos los votos.'
                        : 'Revancha unánime. Esperando que estén todos presentes.'}
                  </p>
                  <SeatList snap={snap} />
                </section>
              ) : (
                hand && (
                  <>
                    <div className="team-turn">
                      <div>
                        <p>
                          Mano {hand.number} · {seatLabel(hand.mano)} · Vale{' '}
                          {TRUCO_WORTH[hand.trucoLevel]}
                        </p>
                        <h2 role="status">
                          {pending
                            ? `${seatLabel(pending.by)} cantó ${labels[pending.kind].toLowerCase()} · responde ${seatLabel(pending.responder)}`
                            : snap.actor === snap.me.seat
                              ? 'Tu turno'
                              : snap.actor
                                ? `Turno de ${seatLabel(snap.actor)}`
                                : 'Esperando turno'}
                        </h2>
                      </div>
                      {snap.timers && (
                        <span
                          className="team-timer"
                          aria-label={`Tiempo de ${seatLabel(snap.timers.seat)}`}
                        >
                          {countdown(snap.timers.deadlineAt, now)}
                        </span>
                      )}
                    </div>
                    {snap.timers?.grace && (
                      <p role="status" className="team-notice">
                        Esperando que vuelva {seatLabel(snap.timers.seat)}.
                      </p>
                    )}
                    <Board snap={snap} />
                    {mayRespond && pending && snap.response && (
                      <section
                        className="team-response"
                        aria-label="Responder canto"
                      >
                        <h2 ref={responseFocus} tabIndex={-1}>
                          {bidLabel(pending.kind)}
                        </h2>
                        <p>
                          {snap.response.accept} puntos si aceptás ·{' '}
                          {snap.response.reject} si rechazás
                        </p>
                        <div className="team-actions">
                          {respuestas.filter(has).map((type) => (
                            <button
                              key={type}
                              disabled={!enabled}
                              className={`button ${type === 'quiero' ? 'button-primary' : 'button-secondary'}`}
                              onClick={() => act({ type })}
                            >
                              {labels[type]}
                            </button>
                          ))}
                          {has('mazo') && (
                            <button
                              className="text-button"
                              disabled={!enabled}
                              onClick={() => setPanel('mazo')}
                            >
                              Ir al mazo
                            </button>
                          )}
                        </div>
                      </section>
                    )}
                    <section className="team-hand" aria-label="Tu mano">
                      <h2>Tus cartas · {seatLabel(snap.me.seat)}</h2>
                      <HandCards
                        cards={hand.myCards}
                        selectedId={selected}
                        canPlay={canPlay}
                        onSelect={(id) =>
                          setSelection(id ? { id, seq: snap.seq } : null)
                        }
                      />
                      {!pending && (
                        <div className="team-actions">
                          <button
                            className="button button-primary"
                            disabled={!canPlay || !selected}
                            onClick={() => {
                              if (selected)
                                act({ type: 'play', card: selected });
                            }}
                          >
                            Jugar carta
                          </button>
                          {cantos.filter(has).map((type) => (
                            <button
                              key={type}
                              className="button button-secondary"
                              disabled={!enabled}
                              onClick={() => act({ type })}
                            >
                              {labels[type]}
                            </button>
                          ))}
                          {has('mazo') && (
                            <button
                              className="text-button"
                              disabled={!enabled}
                              onClick={() => setPanel('mazo')}
                            >
                              Ir al mazo
                            </button>
                          )}
                        </div>
                      )}
                      {selectedCard && (
                        <p role="status">
                          Elegiste el {cardLabel(selectedCard)}. Confirmá para
                          jugar.
                        </p>
                      )}
                    </section>
                  </>
                )
              )}
            </section>
            <aside className="team-side">
              <p className="team-event" role="status">
                {eventText(snap.lastEvent)}
              </p>
              <TeamSummary snap={snap} />
            </aside>
          </div>
        </>
      )}
      {snap && (
        <button className="text-button" onClick={() => setPanel('reportar')}>
          Reportar un problema
        </button>
      )}
      <dialog
        ref={modal}
        className="sheet team-modal"
        aria-labelledby="team-dialog-title"
        onCancel={() => setPanel(null)}
        onClose={() => setPanel(null)}
      >
        <h2 id="team-dialog-title">
          {panel === 'mazo'
            ? '¿Ir al mazo?'
            : panel === 'abandonar'
              ? '¿Abandonar la partida?'
              : 'Reportar un problema'}
        </h2>
        {panel === 'mazo' && (
          <p>
            {snap?.mazo
              ? `Tu equipo entrega esta mano. ${snap.mazo.to} suma ${snap.mazo.points} ${snap.mazo.points === 1 ? 'punto' : 'puntos'}.`
              : 'La decisión cambió. Volvé a la mesa.'}
          </p>
        )}
        {panel === 'abandonar' && (
          <p>Tu equipo pierde la partida. Los puntos quedan como están.</p>
        )}
        {panel === 'reportar' && (
          <label className="form-field">
            <span>Motivo</span>
            <textarea
              maxLength={500}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
        )}
        <div className="team-actions">
          <button
            className="button button-light"
            onClick={() => setPanel(null)}
          >
            Cancelar
          </button>
          {panel === 'mazo' && (
            <button
              className="button button-primary"
              disabled={!enabled || !snap?.mazo}
              onClick={() => {
                setPanel(null);
                act({ type: 'mazo', confirmed: true });
              }}
            >
              Confirmar mazo
            </button>
          )}
          {panel === 'abandonar' && (
            <button
              className="button button-primary"
              disabled={!connected || busy || !playing}
              onClick={() =>
                void leave({
                  code,
                  phase: 'playing',
                  intent: 'forfeit',
                  confirmed: true,
                })
              }
            >
              Confirmar abandono
            </button>
          )}
          {panel === 'reportar' && (
            <button
              className="button button-primary"
              disabled={busy || reason.trim().length < 3}
              onClick={() => void report()}
            >
              Enviar reporte
            </button>
          )}
        </div>
      </dialog>
    </main>
  );
}
