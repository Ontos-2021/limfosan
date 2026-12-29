import { CreateTableSchema, TableCodeSchema } from '@limfosan/shared';
import { Router } from 'express';
import { requireCsrf } from '../auth/csrf.js';
import { getAuth, requireAuth } from '../auth/sessions.js';
import type { MatchManager } from '../game/manager.js';
import { ManagerError } from '../game/runtime.js';
import { getFlag } from '../flags.js';
import { clientIp, testableRateLimit } from '../ratelimit.js';
import type { RouteContext } from './context.js';

export interface TablesContext extends RouteContext {
  manager: MatchManager;
}

/** Mesas: crear por REST; unirse y jugar por socket. */
export function tablesRoutes(ctx: TablesContext): Router {
  const { db, manager } = ctx;
  const router = Router();
  const auth = requireAuth(db);
  const csrf = requireCsrf();

  const limitCreate = testableRateLimit(process.env, {
    windowMs: 60_000,
    max: 10,
    key: (req) => `mesa-crear:${clientIp(req)}`,
  });
  router.use('/mesas', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.get('/mesas/opciones', auth, async (_req, res) => {
    try {
      res.json({ teams: await getFlag(db, 'team_tables') });
    } catch {
      res.status(503).json({ error: 'mesas_no_disponibles' });
    }
  });

  router.post('/mesas', auth, csrf, limitCreate, async (req, res) => {
    const parsed = CreateTableSchema.safeParse(
      req.body === undefined ? {} : req.body,
    );
    if (!parsed.success) {
      res.status(400).json({ error: 'mesa_invalida' });
      return;
    }
    const { user } = getAuth(req);
    try {
      const options = parsed.data;
      const { code } =
        options.capacity === 2
          ? await manager.createTable(user.id)
          : await manager.teams.createTable(
              user.id,
              options.capacity,
              options.side,
            );
      res.status(201).json({ code });
    } catch (err) {
      if (err instanceof ManagerError)
        res.status(503).json({ error: err.code });
      else res.status(503).json({ error: 'mesas_no_disponibles' });
    }
  });

  router.get('/mesas/:code', auth, async (req, res) => {
    const parsed = TableCodeSchema.safeParse(req.params['code']);
    if (!parsed.success) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    try {
      const row = await manager.tableByCode(parsed.data);
      const { user } = getAuth(req);
      if (row.capacity !== 2) {
        res.json(await manager.teams.meta(row.id, user.id));
        return;
      }
      const match = await manager.duelForMeta(row.id);
      const mine = [...match.seats.values()].find((s) => s.userId === user.id);
      res.json({
        code: match.code,
        capacity: 2,
        status: match.status,
        createdAt: row.createdAt.toISOString(),
        seats: [...match.seats.values()].map((s) => ({
          seat: s.seat,
          name: s.name,
          online: s.online,
          you: s.seat === mine?.seat,
        })),
        scores: match.status === 'waiting' ? null : { ...match.state.scores },
        mySeat: mine?.seat ?? null,
      });
    } catch (err) {
      if (err instanceof ManagerError) {
        res
          .status(err.code === 'version_mesa' ? 409 : 404)
          .json({ error: err.code, message: err.message });
      } else res.status(503).json({ error: 'mesas_no_disponibles' });
    }
  });
  return router;
}
