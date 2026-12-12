// API Telegram Mini App: /api/tma/*
//
// Безопасность:
//  • пользователь — только из initData, проверенной на сервере (telegram-auth.ts), заголовок «Authorization: tma <initData>»;
//  • права — существующий access.ts (isAdmin, repFor, canMark, request/decide), ничего нового в браузере;
//  • отметки — recordFieldEvent → record_field_event (идемпотентно: ключ повтора = uuid нажатия в мини-аппе);
//  • в браузер не уходят ключи Supabase, INTERNAL_API_TOKEN и служебные поля Telegram.
import { Router, type NextFunction, type Request, type Response } from 'express';
import { repo } from './supabase.js';
import { normalizeRepId, type Access } from './access.js';
import { UserFacingError } from './errors.js';
import { initDataFromHeader, verifyInitData, type TgWebAppUser } from './telegram-auth.js';
import { insights, outletCard, recordFieldEvent, repPlan, skuMap, supervisorSummary } from './service.js';
import { listSupervisors } from './supervisors.js';
import { STATUS_LABEL, type FieldStatus, type PlanItemView } from './types.js';

const STATUSES: FieldStatus[] = ['placed', 'rejected_space', 'rejected_price', 'revisit'];

/** Ошибка базового решения starter.ipynb (в разах) — те же значения, что на сайте (раздел «Анализ модели»). */
const BASELINE_FOLD_ERROR: Record<string, number> = {
  'Всего': 2.61, 'Корма для животных': 3.95, 'Напитки и энергетики': 2.56, 'Снеки': 2.39, 'Импульс': 2.24, 'Шоколад плиточный': 2.24,
};

/** Отправка сообщения в Telegram (уведомления о заявках). Ошибки не прерывают действие. */
export type Notify = (chatId: number, text: string, replyMarkup?: unknown) => Promise<boolean>;

export function telegramNotifier(botToken: string): Notify {
  return async (chatId, text, replyMarkup) => {
    if (!botToken) return false;
    try {
      const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', reply_markup: replyMarkup }),
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) console.error(`Telegram sendMessage ${chatId}: HTTP ${res.status}`); // токен в лог не пишем
      return res.ok;
    } catch (e) {
      console.error(`Telegram sendMessage ${chatId}:`, (e as Error).message);
      return false;
    }
  };
}

interface TmaRequest extends Request { tg?: TgWebAppUser }

const esc = (s: string) => s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!);
const fullName = (u: TgWebAppUser) => [u.first_name, u.last_name].filter(Boolean).join(' ') || null;

/** Строка плана для мини-аппа: только нужные поля. */
const itemDto = (p: PlanItemView) => ({
  id: p.id,
  rep_id: p.rep_id,
  outlet_id: p.outlet_id,
  sku_id: p.sku_id,
  sku_name: p.sku_name,
  sku_group: p.sku_group,
  units: p.units,
  amount_kzt: p.amount_kzt,
  prob_pass_min_pack: p.prob_pass_min_pack,
  expected_value_kzt: p.expected_value_kzt,
  reason: p.reason,
  status: p.status,
});

export function createMiniAppRouter(opts: { access: Access; botToken: string; notify?: Notify; maxAgeSec?: number }) {
  const { access } = opts;
  const botToken = opts.botToken.trim();
  const notify = opts.notify ?? telegramNotifier(botToken);
  const router = Router();

  type H = (req: TmaRequest, res: Response) => Promise<unknown>;
  const route = (fn: H) => (req: Request, res: Response, next: NextFunction) => fn(req as TmaRequest, res).catch(next);

  // Ответы API мини-аппа не кэшируются (персональные данные)
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Вход: проверка initData на каждом запросе
  router.use((req: TmaRequest, _res, next) => {
    try {
      req.tg = verifyInitData(initDataFromHeader(req.get('authorization')), botToken, { maxAgeSec: opts.maxAgeSec }).user;
      next();
    } catch (e) {
      next(e);
    }
  });

  const uid = (req: TmaRequest) => req.tg!.id;
  const isAdmin = (req: TmaRequest) => access.isAdmin(uid(req));

  /**
   * ТП, с которым работает пользователь.
   * Администратор — ?rep=R05 (любой) или своя привязка. Остальные — только своя подтверждённая привязка;
   * попытка открыть чужого ТП через ?rep= → 403.
   */
  async function resolveRep(req: TmaRequest): Promise<string> {
    const asked = req.query.rep ? normalizeRepId(String(req.query.rep)) : null;
    if (req.query.rep && !asked) throw new UserFacingError('Неверный код ТП (R01–R30).', 400);
    if (isAdmin(req)) {
      const rep = asked ?? (await access.repFor(uid(req)));
      if (!rep) throw new UserFacingError('Выберите ТП, с которым работать.', 409);
      return rep;
    }
    const own = await access.repFor(uid(req));
    if (!own) {
      const link = await access.link(uid(req));
      throw new UserFacingError(
        link?.status === 'pending' ? `Заявка на ${link.requested_rep_id} ждёт подтверждения администратора.` : 'Сначала выберите свой код ТП.',
        403,
      );
    }
    if (asked && asked !== own) throw new UserFacingError(`Нет доступа к ${asked}: вы работаете как ${own}.`, 403);
    return own;
  }

  /** Обычный пользователь видит только свои точки и строки плана. */
  function assertOwn(req: TmaRequest, repId: string, ownerRep: string, what: string) {
    if (!isAdmin(req) && ownerRep !== repId) throw new UserFacingError(`${what} закреплена за ${ownerRep}, а вы — ${repId}.`, 403);
  }

  /** Число точек у ТП (кэш 60 с: в Supabase это чтение всей таблицы outlets). */
  let outletCountCache: { at: number; map: Map<string, number> } | null = null;
  async function outletCounts() {
    if (!outletCountCache || Date.now() - outletCountCache.at > 60_000) outletCountCache = { at: Date.now(), map: await repo().outletCountsByRep() };
    return outletCountCache.map;
  }

  /** Доступ к общим разделам (анализ модели): администратор или подтверждённый ТП. */
  async function assertMember(req: TmaRequest) {
    if (isAdmin(req) || (await access.repFor(uid(req)))) return;
    throw new UserFacingError('Раздел откроется после подтверждения администратором.', 403);
  }

  // --------------------------- профиль и заявка ---------------------------
  router.get('/me', route(async (req, res) => {
    const u = req.tg!;
    const admin = isAdmin(req);
    const [rep, link, reps] = await Promise.all([access.repFor(u.id), access.link(u.id), repo().reps()]);
    res.json({
      user: { id: u.id, name: fullName(u), username: u.username ?? null },
      is_admin: admin,
      rep_id: rep,
      locked: access.repMap.has(String(u.id)),
      // pending — ждёт решения; rejected — показываем, пока нет подтверждённого ТП
      request: link && (link.status === 'pending' || (link.status === 'rejected' && !rep))
        ? { status: link.status, requested_rep_id: link.status === 'pending' ? link.requested_rep_id : null }
        : null,
      admins_configured: access.adminIds.size > 0,
      reps: reps.map((r) => ({ rep_id: r.rep_id, rep_name: r.rep_name, supervisor_id: r.supervisor_id })),
      pending_count: admin ? (await access.pending()).length : undefined,
    });
  }));

  router.post('/request', route(async (req, res) => {
    const u = req.tg!;
    if (isAdmin(req)) throw new UserFacingError('Администратору заявка не нужна: выберите ТП в шапке приложения.', 400);
    const repId = normalizeRepId(String(req.body?.rep_id ?? ''));
    if (!repId) throw new UserFacingError('Неверный код ТП (R01–R30).', 400);
    const rep = (await repo().reps()).find((r) => r.rep_id === repId);
    if (!rep) throw new UserFacingError(`ТП ${repId} нет в базе.`, 404);
    if ((await access.repFor(u.id)) === repId && !access.repMap.has(String(u.id))) {
      throw new UserFacingError(`Вы уже подтверждены как ${repId}.`, 409);
    }
    if (!access.adminIds.size) {
      throw new UserFacingError('Администраторы бота не настроены (TELEGRAM_ADMIN_IDS). Обратитесь к ответственному за бота.', 503);
    }
    let link;
    try {
      link = await access.request(u.id, repId, { username: u.username ?? null, full_name: fullName(u) });
    } catch (e) {
      if (e instanceof UserFacingError) throw e;
      console.error('Не удалось сохранить заявку в tg_users:', (e as Error).message);
      throw new UserFacingError('Не удалось сохранить выбор ТП. Попробуйте ещё раз через минуту.', 500);
    }
    // Кнопки — в формате бота (apr:/rej:), администратор может решить и в чате, и в мини-аппе
    const who = `${esc(fullName(u) ?? 'без имени')}${u.username ? ' @' + esc(u.username) : ''} (ID <code>${u.id}</code>)`;
    const kb = { inline_keyboard: [[{ text: '✅ Подтвердить', callback_data: `apr:${u.id}` }, { text: '❌ Отклонить', callback_data: `rej:${u.id}` }]] };
    const text = `🆕 Заявка из приложения: ${who} хочет работать как <b>${repId} · ${esc(rep.rep_name)}</b>.`;
    const sent = (await Promise.all([...access.adminIds].map((id) => notify(Number(id), text, kb)))).filter(Boolean).length;
    res.status(201).json({ request: { status: link.status, requested_rep_id: link.requested_rep_id }, admins_notified: sent });
  }));

  // --------------------------- план, точки, товар ---------------------------
  // План ТП целиком, как на сайте: «Рекомендовать», «Уже продаются», «Не предлагать» + сводка
  router.get('/plan', route(async (req, res) => {
    const repId = await resolveRep(req);
    const plan = await repPlan(repId);
    if (!plan) throw new UserFacingError(`ТП ${repId} не найден.`, 404);
    const dns = [...plan.do_not_sell.stalled, ...plan.do_not_sell.broken_cadence];
    const sumBy = (xs: PlanItemView[], f: (p: PlanItemView) => number) => xs.reduce((a, p) => a + (Number(f(p)) || 0), 0);
    res.json({
      rep: { rep_id: plan.rep.rep_id, rep_name: plan.rep.rep_name, supervisor_id: plan.rep.supervisor_id },
      done: plan.new.filter((p) => p.status === 'placed').length,
      touched: plan.new.filter((p) => p.status).length,
      summary: {
        outlets: (await outletCounts()).get(repId) ?? 0,
        new_count: plan.new.length,
        potential_kzt: Math.round(sumBy(plan.new, (p) => p.expected_value_kzt ?? p.amount_kzt)),
        current_count: plan.current.length,
        current_amount_kzt: Math.round(sumBy(plan.current, (p) => p.amount_kzt)),
        current_kg: Math.round(sumBy(plan.current, (p) => p.kg) * 10) / 10,
        dns_count: dns.length,
      },
      items: plan.new.map(itemDto),
      current: plan.current.map((p) => ({
        outlet_id: p.outlet_id, sku_id: p.sku_id, sku_name: p.sku_name, units: p.units, amount_kzt: p.amount_kzt, kg: p.kg,
      })),
      do_not_sell: dns.map((p) => ({ outlet_id: p.outlet_id, sku_id: p.sku_id, sku_name: p.sku_name, sku_group: p.sku_group, reason: p.reason })),
    });
  }));

  router.get('/outlets', route(async (req, res) => {
    const repId = await resolveRep(req);
    const plan = await repPlan(repId);
    if (!plan) throw new UserFacingError(`ТП ${repId} не найден.`, 404);
    const by = new Map<string, PlanItemView[]>();
    for (const p of plan.new) by.set(p.outlet_id, [...(by.get(p.outlet_id) ?? []), p]);
    const info = new Map((await repo().outletsByIds([...by.keys()])).map((o) => [o.outlet_id, o]));
    res.json({
      rep_id: repId,
      outlets: [...by.entries()].map(([id, items]) => ({
        outlet_id: id,
        type: info.get(id)?.type ?? null,
        district: info.get(id)?.district ?? null,
        total: items.length,
        touched: items.filter((p) => p.status).length,
        done: items.filter((p) => p.status === 'placed').length,
      })),
    });
  }));

  // Карточка точки, как на сайте: профиль покупок, калибровка, двойники, все товары с категориями и решением ядра
  router.get('/outlets/:outletId', route(async (req, res) => {
    const repId = await resolveRep(req);
    const m = String(req.params.outletId).trim().toUpperCase().replace(/^О/, 'O').match(/^O?\s*-?\s*(\d{1,4})$/);
    if (!m) throw new UserFacingError('Код точки: O и 4 цифры, например O0016.', 400);
    const outletId = `O${m[1].padStart(4, '0')}`;
    const card = await outletCard(outletId);
    if (!card) throw new UserFacingError(`Точка ${outletId} не найдена. Проверьте код.`, 404);
    assertOwn(req, repId, card.outlet.rep_id, `Точка ${outletId}`);
    const o = card.outlet;
    const planBySku = new Map<string, PlanItemView>();
    for (const p of card.plan) if (!planBySku.has(p.sku_id) || p.action === 'new') planBySku.set(p.sku_id, p);
    const skus = await skuMap();
    const rows = (card.categories.length ? card.categories.map((c) => c.sku_id) : [...planBySku.keys()]).map((skuId) => {
      const p = planBySku.get(skuId);
      const sku = skus.get(skuId);
      return {
        sku_id: skuId,
        sku_name: sku?.name ?? skuId,
        sku_group: sku?.sku_group ?? '',
        category: card.categories.find((c) => c.sku_id === skuId)?.category ?? null,
        action: p?.action ?? null,
        plan_item_id: p?.action === 'new' ? p.id : null,
        status: p?.status ?? null,
        units: p?.units ?? null,
        amount_kzt: p?.amount_kzt ?? null,
        reason: p?.reason ?? null,
      };
    });
    const admin = isAdmin(req);
    res.json({
      outlet: {
        outlet_id: o.outlet_id, type: o.type, district: o.district, locality: o.locality, is_key_account: o.is_key_account,
        area_m2: o.area_m2, checkouts: o.checkouts, opened_at: o.opened_at, rep_id: o.rep_id, rep_name: card.rep?.rep_name ?? null,
        monthly_revenue_kzt: o.monthly_revenue_kzt, n_orders_total: o.n_orders_total, n_active_skus: o.n_active_skus,
        calibration_weight: o.calibration_weight, basket_shares: o.basket_shares ?? {},
      },
      is_new: card.is_new,
      foreign: o.rep_id !== repId,
      traffic_profile: card.traffic_profile,
      // двойники — для сравнения; открыть чужую точку может только администратор
      similar: (o.similar_outlets ?? []).map((t) => ({ ...t, can_open: admin })),
      new: card.plan.filter((p) => p.action === 'new').map(itemDto),
      skus: rows,
    });
  }));

  router.get('/items/:id', route(async (req, res) => {
    const repId = await resolveRep(req);
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new UserFacingError('Некорректный номер строки плана.', 400);
    const item = await repo().planItem(id);
    if (!item || item.is_active === false) throw new UserFacingError('Эта рекомендация устарела (план обновили). Откройте план заново.', 404);
    assertOwn(req, repId, item.rep_id, 'Эта постановка');
    const plan = await repPlan(item.rep_id);
    const p = plan?.new.find((x) => x.id === id);
    if (!p) throw new UserFacingError('Этой постановки больше нет в плане. Откройте план заново.', 404);
    const [outlet, events] = await Promise.all([repo().outlet(p.outlet_id), repo().events([item.rep_id], 500)]);
    res.json({
      item: itemDto(p),
      outlet: outlet ? { outlet_id: outlet.outlet_id, type: outlet.type, district: outlet.district } : null,
      history: events.filter((e) => e.plan_item_id === id).slice(0, 10).map((e) => ({ status: e.status, created_at: e.created_at })),
    });
  }));

  // Отметка результата. key — uuid нажатия: повтор запроса (плохая связь) не создаёт вторую строку.
  router.post('/items/:id/events', route(async (req, res) => {
    const id = Number(req.params.id);
    const status = req.body?.status as FieldStatus;
    const key = String(req.body?.key ?? '');
    if (!Number.isSafeInteger(id) || id <= 0) throw new UserFacingError('Некорректный номер строки плана.', 400);
    if (!STATUSES.includes(status)) throw new UserFacingError('Статус: ' + STATUSES.join(', '), 400);
    if (!/^[A-Za-z0-9-]{8,64}$/.test(key)) throw new UserFacingError('Нужен ключ повтора key (uuid нажатия).', 400);
    const repId = await resolveRep(req);
    const item = await repo().planItem(id);
    if (!item || item.is_active === false) throw new UserFacingError('Эта рекомендация устарела (план обновили). Откройте план заново.', 409);
    assertOwn(req, repId, item.rep_id, 'Эта постановка');
    if (!(await access.canMark(uid(req), item))) throw new UserFacingError('Нет прав отмечать эту постановку.', 403);
    const result = await recordFieldEvent(id, status, { tgUserId: uid(req), callbackId: `tma:${key}` });
    res.status(result.duplicate ? 200 : 201).json({
      duplicate: result.duplicate,
      status: result.event.status,
      label: STATUS_LABEL[result.event.status],
      created_at: result.event.created_at,
    });
  }));

  // --------------------------- анализ модели (как на сайте) ---------------------------
  router.get('/model', route(async (req, res) => {
    await assertMember(req);
    const r = (await insights()) as Record<string, any>;
    if (!r || !r.val_by_group) throw new UserFacingError('Отчёт модели ещё не загружен (npm run seed).', 404);
    const groups = (r.val_by_group as any[]).map((g) => ({
      sku_group: g.sku_group, n_pairs: g.n_pairs, fold_error: g.fold_error, wape: g.wape, baseline: BASELINE_FOLD_ERROR[g.sku_group] ?? null,
    }));
    res.json({
      engine: r.engine ?? null,
      updated_at: r.generated_at_utc ?? null,
      fold_error: r.val_overall_fold_error ?? null,
      wape: r.val_overall_wape ?? null,
      baseline_fold_error: BASELINE_FOLD_ERROR['Всего'],
      n_pairs: groups.reduce((a, g) => a + (Number(g.n_pairs) || 0), 0),
      groups,
      stability: r.category_stability_minus_30d ?? null,
      categories: r.category_summary ? { total_rows: r.category_summary.total_rows, distribution: r.category_summary.distribution ?? {} } : null,
      clean: r.clean_stats
        ? { raw_rows: r.clean_stats.raw_rows, duplicates_removed: r.clean_stats.duplicates_removed, corrupted_units_repaired: r.clean_stats.corrupted_units_repaired,
            date_min: r.clean_stats.date_min, date_max: r.clean_stats.date_max }
        : null,
      seasonality: r.winter_seasonality ?? {},
      top_errors: (r.top3_errors ?? []).map((e: any) => ({
        outlet_id: e.outlet_id, sku_id: e.sku_id, sku_name: e.sku_name, sku_group: e.sku_group, outlet_type: e.outlet_type,
        predicted_units: e.predicted_units, actual_units: e.actual_units, fold_error: e.fold_error, direction: e.direction,
      })),
    });
  }));

  // --------------------------- поиск: ТП (админ), точка, товар в плане ---------------------------
  router.get('/search', route(async (req, res) => {
    const repId = await resolveRep(req);
    const q = String(req.query.q ?? '').trim();
    if (q.length < 2 && !/^\d+$/.test(q)) return res.json({ reps: [], outlets: [], items: [] });
    const qq = q.toUpperCase().replace(/^О/, 'O');
    const admin = isAdmin(req);
    const allReps = await repo().reps();
    const reps = admin
      ? allReps.filter((r) => r.rep_id.includes(qq) || r.rep_name.toUpperCase().includes(qq)).slice(0, 5)
        .map((r) => ({ rep_id: r.rep_id, rep_name: r.rep_name, supervisor_id: r.supervisor_id }))
      : [];
    const plan = await repo().planByReps([repId]);
    const digits = qq.replace(/^O/, '');
    const codeLike = /^\d{1,4}$/.test(digits);
    let outletIds: string[] = [];
    if (codeLike) {
      const own = [...new Set(plan.map((p) => p.outlet_id))].filter((id) => id.includes(digits)).sort();
      const others = admin ? (await repo().searchOutlets(digits, 8)).map((o) => o.outlet_id) : [];
      outletIds = [...new Set([...own, ...others])].slice(0, 8);
    }
    const outlets = (await repo().outletsByIds(outletIds)).filter((o) => admin || o.rep_id === repId)
      .map((o) => ({ outlet_id: o.outlet_id, type: o.type, district: o.district, rep_id: o.rep_id }))
      .sort((a, b) => a.outlet_id.localeCompare(b.outlet_id));
    const skus = await skuMap();
    const hits = [...skus.values()].filter((s) => s.sku_id === qq || (q.length >= 2 && !codeLike && s.name.toUpperCase().includes(qq)));
    const hitIds = new Set(hits.map((s) => s.sku_id));
    const order = { new: 0, current: 1, do_not_sell: 2 } as const;
    const items = plan.filter((p) => hitIds.has(p.sku_id))
      .sort((a, b) => order[a.action] - order[b.action] || b.amount_kzt - a.amount_kzt)
      .slice(0, 20)
      .map((p) => ({ id: p.id, outlet_id: p.outlet_id, sku_id: p.sku_id, sku_name: skus.get(p.sku_id)?.name ?? p.sku_id, action: p.action, units: p.units, amount_kzt: p.amount_kzt }));
    res.json({ rep_id: repId, reps, outlets, items });
  }));

  // --------------------------- администратор ---------------------------
  const adminOnly = (req: Request, _res: Response, next: NextFunction) =>
    access.isAdmin((req as TmaRequest).tg?.id) ? next() : next(new UserFacingError('Раздел доступен только администратору.', 403));

  router.get('/admin/supervisors', adminOnly, route(async (_req, res) => {
    try {
      const { supervisors } = await listSupervisors();
      return res.json(supervisors.filter((s) => s.status === 'active' || s.reps_count > 0)
        .map((s) => ({ supervisor_id: s.supervisor_id, supervisor_name: s.supervisor_name, reps_count: s.reps_count })));
    } catch {
      // справочник не создан (миграция не применена) — список из reps.supervisor_id
      const ids = [...new Set((await repo().reps()).map((r) => r.supervisor_id))].sort();
      return res.json(ids.map((id) => ({ supervisor_id: id, supervisor_name: id, reps_count: null })));
    }
  }));

  // Сводка команды — те же показатели, что на сайте («Сводка супервайзера»)
  router.get('/admin/team/:svId', adminOnly, route(async (req, res) => {
    const sv = String(req.params.svId).toUpperCase();
    if (!/^SV\d{1,3}$/.test(sv)) throw new UserFacingError('Код супервайзера: SV1, SV2…', 400);
    const d = await supervisorSummary(sv);
    if (!d) throw new UserFacingError('Супервайзер не найден.', 404);
    const counts = await outletCounts();
    res.json({
      supervisor_id: sv,
      supervisor_name: d.supervisor?.supervisor_name ?? sv,
      kpi: d.kpi,
      reps: d.reps.map((r) => ({
        rep_id: r.rep_id, rep_name: r.rep_name, outlets: counts.get(r.rep_id) ?? 0,
        new_count: r.new_count, new_done: r.new_done, new_touched: r.new_touched, new_ev_kzt: r.new_ev_kzt,
        avg_prob_pass: r.avg_prob_pass, returns_docs: r.returns_docs, returns_flag: r.returns_flag,
      })),
    });
  }));

  router.get('/admin/events', adminOnly, route(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const only = req.query.rep ? normalizeRepId(String(req.query.rep)) : null;
    const sv = String(req.query.sv ?? '').toUpperCase();
    const reps = await repo().reps();
    const ids = only ? [only] : reps.filter((r) => !sv || r.supervisor_id === sv).map((r) => r.rep_id);
    const [events, skus] = await Promise.all([repo().events(ids, limit), skuMap()]);
    const names = new Map(reps.map((r) => [r.rep_id, r.rep_name]));
    res.json(events.map((e) => ({
      id: e.id, plan_item_id: e.plan_item_id, rep_id: e.rep_id, rep_name: names.get(e.rep_id) ?? e.rep_id,
      outlet_id: e.outlet_id, sku_name: skus.get(e.sku_id)?.name ?? e.sku_id, status: e.status, created_at: e.created_at,
    })));
  }));

  router.get('/admin/requests', adminOnly, route(async (_req, res) => {
    const [list, reps] = await Promise.all([access.pending(), repo().reps()]);
    const names = new Map(reps.map((r) => [r.rep_id, r.rep_name]));
    res.json(list.map((l) => ({
      telegram_id: l.telegram_id, full_name: l.full_name ?? null, username: l.username ?? null,
      requested_rep_id: l.requested_rep_id, requested_rep_name: names.get(l.requested_rep_id ?? '') ?? null, current_rep_id: l.rep_id,
    })));
  }));

  router.post('/admin/requests/:tgId', adminOnly, route(async (req, res) => {
    const tgId = Number(req.params.tgId);
    if (!Number.isSafeInteger(tgId) || tgId <= 0) throw new UserFacingError('Неверный Telegram ID.', 400);
    if (typeof req.body?.approve !== 'boolean') throw new UserFacingError('Нужно approve: true или false.', 400);
    const approve = req.body.approve as boolean;
    const link = await access.decide(tgId, approve, uid(req));
    const rep = link.requested_rep_id;
    await notify(tgId, approve
      ? `✅ Администратор подтвердил: вы — ${rep}. Откройте приложение или нажмите «📋 Мой план».`
      : `❌ Заявка на ${rep} отклонена. Выберите свой код ТП ещё раз или свяжитесь с администратором.`);
    res.json({ telegram_id: tgId, status: link.status, rep_id: rep });
  }));

  router.use((_req, res) => res.status(404).json({ error: 'Нет такого раздела API мини-приложения.' }));
  return router;
}
