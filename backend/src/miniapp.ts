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
import { outletCard, recordFieldEvent, repPlan, skuMap, supervisorSummary } from './service.js';
import { listSupervisors } from './supervisors.js';
import { STATUS_LABEL, type FieldStatus, type PlanItemView } from './types.js';

const STATUSES: FieldStatus[] = ['placed', 'rejected_space', 'rejected_price', 'revisit'];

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
  router.get('/plan', route(async (req, res) => {
    const repId = await resolveRep(req);
    const plan = await repPlan(repId);
    if (!plan) throw new UserFacingError(`ТП ${repId} не найден.`, 404);
    res.json({
      rep: { rep_id: plan.rep.rep_id, rep_name: plan.rep.rep_name, supervisor_id: plan.rep.supervisor_id },
      done: plan.new.filter((p) => p.status === 'placed').length,
      touched: plan.new.filter((p) => p.status).length,
      items: plan.new.map(itemDto),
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

  router.get('/outlets/:outletId', route(async (req, res) => {
    const repId = await resolveRep(req);
    const m = String(req.params.outletId).trim().toUpperCase().replace(/^О/, 'O').match(/^O\s*-?\s*(\d{1,4})$/);
    if (!m) throw new UserFacingError('Код точки: O и 4 цифры, например O0016.', 400);
    const outletId = `O${m[1].padStart(4, '0')}`;
    const card = await outletCard(outletId);
    if (!card) throw new UserFacingError(`Точка ${outletId} не найдена. Проверьте код.`, 404);
    assertOwn(req, repId, card.outlet.rep_id, `Точка ${outletId}`);
    const o = card.outlet;
    const current = card.plan.filter((p) => p.action === 'current').sort((a, b) => b.amount_kzt - a.amount_kzt);
    res.json({
      outlet: {
        outlet_id: o.outlet_id, type: o.type, district: o.district, locality: o.locality, is_key_account: o.is_key_account,
        area_m2: o.area_m2, checkouts: o.checkouts, rep_id: o.rep_id, monthly_revenue_kzt: o.monthly_revenue_kzt,
      },
      is_new: card.is_new,
      foreign: o.rep_id !== repId,
      traffic_profile: card.traffic_profile,
      new: card.plan.filter((p) => p.action === 'new').map(itemDto),
      current: current.slice(0, 12).map((p) => ({ sku_name: p.sku_name, units: p.units, amount_kzt: p.amount_kzt })),
      current_total: current.length,
      do_not_sell: card.plan.filter((p) => p.action === 'do_not_sell').map((p) => ({ sku_name: p.sku_name, reason: p.reason })),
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

  router.get('/admin/team/:svId', adminOnly, route(async (req, res) => {
    const sv = String(req.params.svId).toUpperCase();
    if (!/^SV\d{1,3}$/.test(sv)) throw new UserFacingError('Код супервайзера: SV1, SV2…', 400);
    const d = await supervisorSummary(sv);
    if (!d) throw new UserFacingError('Супервайзер не найден.', 404);
    res.json({
      supervisor_id: sv,
      supervisor_name: d.supervisor?.supervisor_name ?? sv,
      kpi: d.kpi,
      reps: d.reps.map((r) => ({
        rep_id: r.rep_id, rep_name: r.rep_name, new_count: r.new_count, new_done: r.new_done, new_touched: r.new_touched,
        new_ev_kzt: r.new_ev_kzt, returns_flag: r.returns_flag,
      })),
    });
  }));

  router.get('/admin/events', adminOnly, route(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const only = req.query.rep ? normalizeRepId(String(req.query.rep)) : null;
    const reps = await repo().reps();
    const ids = only ? [only] : reps.map((r) => r.rep_id);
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
