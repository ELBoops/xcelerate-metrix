// REST API для веб-дашборда. Запуск: npm run dev:server (PORT из .env, по умолчанию 4000).
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import { MODE, repo } from './supabase.js';
import {
  insights, outletCard, recordFieldEvent, repPlan, search, supervisorSummary,
} from './service.js';
import type { FieldStatus } from './types.js';

const app = express();
app.use(cors());
app.use(express.json());

type H = (req: Request, res: Response) => Promise<unknown>;
const route = (fn: H) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const notFound = (res: Response, what: string) => res.status(404).json({ error: `${what} не найден` });

app.get('/api/health', (_req, res) => res.json({ ok: true, mode: MODE }));

app.get('/api/reps', route(async (_req, res) => res.json(await repo().reps())));

app.get('/api/supervisors/:svId', route(async (req, res) => {
  const data = await supervisorSummary(req.params.svId.toUpperCase());
  return data ? res.json(data) : notFound(res, 'Супервайзер');
}));

app.get('/api/reps/:repId/plan', route(async (req, res) => {
  const data = await repPlan(req.params.repId.toUpperCase());
  return data ? res.json(data) : notFound(res, 'ТП');
}));

app.get('/api/outlets/:outletId', route(async (req, res) => {
  const data = await outletCard(req.params.outletId.toUpperCase());
  return data ? res.json(data) : notFound(res, 'Точка');
}));

app.get('/api/insights', route(async (_req, res) => res.json(await insights())));

app.get('/api/search', route(async (req, res) => res.json(await search(String(req.query.q ?? '')))));

// Лента событий (для локального режима без Supabase Realtime фронт опрашивает этот эндпоинт)
app.get('/api/events', route(async (req, res) => {
  const sv = String(req.query.svId ?? '').toUpperCase();
  const reps = (await repo().reps()).filter((r) => !sv || r.supervisor_id === sv).map((r) => r.rep_id);
  res.json(await repo().events(reps, 50));
}));

// Отметка из поля (основной путь — бот пишет прямо в Supabase; эндпоинт нужен для демо и тестов)
const STATUSES: FieldStatus[] = ['placed', 'rejected_space', 'rejected_price', 'revisit'];
app.post('/api/field-events', route(async (req, res) => {
  const { plan_item_id, status, note } = req.body ?? {};
  if (!Number.isInteger(plan_item_id) || !STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Нужны plan_item_id (число) и status: ' + STATUSES.join(', ') });
  }
  res.status(201).json(await recordFieldEvent(plan_item_id, status, undefined, note));
}));

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: err.message });
});

const port = Number(process.env.PORT ?? 4000);
app.listen(port, () => console.log(`API: http://localhost:${port}/api (режим данных: ${MODE})`));
