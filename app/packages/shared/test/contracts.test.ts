import {
  CreateTableSchema,
  JoinTableSchema,
  TeamCommandSchema,
} from '../src/contracts.js';
import { describe, expect, it } from 'vitest';
import {
  CommandSchema,
  EngineActionSchema,
  GreetingSchema,
  HealthResponseSchema,
  RegisterSchema,
  TableCodeSchema,
} from '../src/contracts.js';

describe('HealthResponse', () => {
  it('acepta una respuesta de identidad válida', () => {
    const parsed = HealthResponseSchema.safeParse({
      status: 'ok',
      app: 'truquito',
      version: '0.1.0-dev',
    });
    expect(parsed.success).toBe(true);
  });

  it('rechaza una respuesta de otra aplicación', () => {
    const parsed = HealthResponseSchema.safeParse({
      status: 'ok',
      app: 'otra-app',
      version: '1.0.0',
    });
    expect(parsed.success).toBe(false);
  });
});

describe('contratos de identidad', () => {
  it('normaliza email e invite code; exige clave larga', () => {
    const parsed = RegisterSchema.safeParse({
      email: '  ANA@Test.Local ',
      password: '0123456789',
      displayName: 'Ana',
      inviteCode: 'beta-abc1',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.email).toBe('ana@test.local');
      expect(parsed.data.inviteCode).toBe('BETA-ABC1');
    }
    expect(
      RegisterSchema.safeParse({
        email: 'a@b.c',
        password: 'corta',
        displayName: 'A',
      }).success,
    ).toBe(false);
  });

  it('códigos de mesa: 6 alfanuméricos en mayúsculas', () => {
    expect(TableCodeSchema.safeParse('ab12cd').success).toBe(true);
    expect(TableCodeSchema.parse('ab12cd')).toBe('AB12CD');
    expect(TableCodeSchema.safeParse('ABC').success).toBe(false);
    expect(TableCodeSchema.safeParse('ABC-12').success).toBe(false);
  });
});

describe('contratos de partida', () => {
  it('acepta jugadas y cantos válidos', () => {
    expect(
      EngineActionSchema.safeParse({ type: 'play', card: '1-espada' }).success,
    ).toBe(true);
    expect(EngineActionSchema.safeParse({ type: 'truco' }).success).toBe(true);
  });

  it('rechaza cartas y acciones inválidas', () => {
    expect(
      EngineActionSchema.safeParse({ type: 'play', card: '8-oro' }).success,
    ).toBe(false);
    expect(
      EngineActionSchema.safeParse({ type: 'play', card: '1-espadas' }).success,
    ).toBe(false);
    expect(
      EngineActionSchema.safeParse({ type: 'truco', card: 'x' }).success,
    ).toBe(false);
    expect(EngineActionSchema.safeParse({ type: 'hacerTrampa' }).success).toBe(
      false,
    );
  });

  it('el comando exige UUID + acción', () => {
    expect(
      CommandSchema.safeParse({
        commandId: 'no-es-uuid',
        action: { type: 'truco' },
      }).success,
    ).toBe(false);
    expect(
      CommandSchema.safeParse({
        commandId: '123e4567-e89b-12d3-a456-426614174000',
        action: { type: 'truco' },
      }).success,
    ).toBe(true);
  });

  it('solo saludos predefinidos', () => {
    expect(GreetingSchema.safeParse({ text: '¡Buena mano!' }).success).toBe(
      true,
    );
    expect(GreetingSchema.safeParse({ text: 'hola' }).success).toBe(false);
  });
});

describe('mesas por equipos', () => {
  it('exige confirmar un equipo para el alta y prohíbe enviarlo al recuperar una reserva', () => {
    const request = { code: 'abc123', v: 2 };
    expect(JoinTableSchema.safeParse({ ...request, side: 'A' }).success).toBe(
      false,
    );
    expect(
      JoinTableSchema.safeParse({ ...request, intent: 'resume', side: 'A' })
        .success,
    ).toBe(false);
    expect(
      JoinTableSchema.safeParse({ ...request, intent: 'enter' }).success,
    ).toBe(false);
    expect(JoinTableSchema.parse({ ...request, intent: 'resume' })).toEqual({
      code: 'ABC123',
      v: 2,
      intent: 'resume',
    });
    expect(
      JoinTableSchema.parse({ ...request, intent: 'enter', side: 'B' }),
    ).toEqual({ code: 'ABC123', v: 2, intent: 'enter', side: 'B' });
  });

  it.each([0, -2, 1, 3, 5, 7, 8, 4.5, '4', null])('rechaza %j', (capacity) => {
    expect(CreateTableSchema.safeParse({ capacity, side: 'A' }).success).toBe(
      false,
    );
  });

  it('mantiene el duelo por omisión y exige un lado válido para equipos', () => {
    expect(CreateTableSchema.parse({})).toEqual({ capacity: 2 });
    for (const capacity of [4, 6]) {
      expect(CreateTableSchema.parse({ capacity, side: 'B' })).toEqual({
        capacity,
        side: 'B',
      });
      expect(CreateTableSchema.safeParse({ capacity }).success).toBe(false);
      expect(CreateTableSchema.safeParse({ capacity, side: 'C' }).success).toBe(
        false,
      );
    }
    expect(
      CreateTableSchema.safeParse({ capacity: 2, side: 'A' }).success,
    ).toBe(false);
    expect(CreateTableSchema.safeParse(null).success).toBe(false);
  });

  it('valida versión, secuencia, mesa, confirmación e identidad del comando', () => {
    const command = {
      v: 2,
      code: 'abc123',
      expectedSeq: 0,
      commandId: 'ac7bb28a-b150-460a-b347-004e769b3593',
      action: { type: 'quieroRetruco' },
    };
    expect(TeamCommandSchema.parse(command).code).toBe('ABC123');
    for (const invalid of [
      { v: 3 },
      { expectedSeq: -1 },
      { expectedSeq: '1' },
      { expectedSeq: 1.5 },
      { code: '???' },
      { commandId: 'un-id' },
      { seat: 'p5' },
      { action: { type: 'play', card: '1-espada', seat: 'p5' } },
      { action: { type: 'mazo' } },
    ])
      expect(
        TeamCommandSchema.safeParse({ ...command, ...invalid }).success,
      ).toBe(false);
    expect(
      TeamCommandSchema.safeParse({
        ...command,
        action: { type: 'mazo', confirmed: true },
      }).success,
    ).toBe(true);
    expect(
      JoinTableSchema.safeParse({ code: 'ABC123', side: 'C', v: 2 }).success,
    ).toBe(false);
    expect(JoinTableSchema.safeParse({ code: 'ABC123' }).success).toBe(true);
  });
});
