import { useId } from 'react';
import type { Team, TeamCapacity } from '@limfosan/shared';

export function teamMode(capacity: TeamCapacity): string {
  return capacity === 4 ? 'Parejas' : 'Tríos';
}

export function TeamChoice({
  side,
  onChange,
  cupos,
  disabled,
}: {
  side: Team | null;
  onChange: (side: Team) => void;
  cupos?: Record<Team, number>;
  disabled?: boolean;
}) {
  const group = useId();
  return (
    <fieldset className="team-choice" disabled={disabled}>
      <legend>Elegí equipo</legend>
      <div>
        {(['A', 'B'] as const).map((team) => (
          <label key={team}>
            <input
              type="radio"
              name={group}
              checked={side === team}
              disabled={cupos?.[team] === 0}
              onChange={() => onChange(team)}
            />
            <span>
              Equipo {team}
              {cupos
                ? ` · ${cupos[team]} ${cupos[team] === 1 ? 'lugar' : 'lugares'}`
                : ''}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
