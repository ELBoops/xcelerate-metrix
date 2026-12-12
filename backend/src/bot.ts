// Telegram-бот для торговых представителей (grammY). Запуск: npm run dev:bot
// /start → выбор ТП → «Мой план (Топ-15)» или код точки (O0016) → кнопки статуса → INSERT в field_events.
import { Bot, InlineKeyboard, Keyboard, session, type Context, type SessionFlavor } from 'grammy';
import { MODE, repo } from './supabase.js';
import { outletCard, recordFieldEvent, repPlan, skuMap } from './service.js';
import { STATUS_LABEL, type FieldEvent, type FieldStatus, type PlanItemView } from './types.js';

interface SessionData { repId?: string }
type Ctx = Context & SessionFlavor<SessionData>;

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error('Нет TELEGRAM_BOT_TOKEN в backend/.env');
// Без Supabase бот отправляет отметки в REST API (server.ts), чтобы они сразу попали на дашборд.
const API_URL = (process.env.API_URL ?? `http://localhost:${process.env.PORT ?? 4000}`).replace(/\/$/, '');
if (MODE !== 'supabase') console.warn(`⚠ Supabase не настроен: отметки уходят в API ${API_URL}/api/field-events`);

async function saveEvent(planItemId: number, status: FieldStatus, tgUserId: number): Promise<FieldEvent> {
  if (MODE === 'supabase') return recordFieldEvent(planItemId, status, tgUserId);
  const res = await fetch(`${API_URL}/api/field-events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plan_item_id: planItemId, status }),
  });
  if (!res.ok) throw new Error(`API ${res.status}`);
  return (await res.json()) as FieldEvent;
}

const bot = new Bot<Ctx>(token);
bot.use(session({ initial: (): SessionData => ({}) }));

const BTN_PLAN = '📋 Мой план (Топ-15)';
const BTN_AT = '📍 Я у точки';
const BTN_SWITCH = '🔁 Сменить ТП';
const mainMenu = new Keyboard().text(BTN_PLAN).text(BTN_AT).row().text(BTN_SWITCH).resized();

const money = (v: number) => `${Math.round(v).toLocaleString('ru-RU')} ₸`;
const pct = (v: number | null) => `${Math.round((v ?? 0) * 100)}%`;
const esc = (s: string) => s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!);

// ---------- выбор ТП ----------
async function repKeyboard() {
  const kb = new InlineKeyboard();
  const reps = await repo().reps();
  reps.forEach((r, i) => {
    kb.text(r.rep_id, `rep:${r.rep_id}`);
    if ((i + 1) % 5 === 0) kb.row();
  });
  return kb;
}

bot.command('start', async (ctx) => {
  await ctx.reply('Привет! Я подскажу, что предлагать в точках. Выберите себя в списке ТП:', {
    reply_markup: await repKeyboard(),
  });
});

bot.hears(BTN_SWITCH, async (ctx) => ctx.reply('Выберите ТП:', { reply_markup: await repKeyboard() }));

bot.callbackQuery(/^rep:(R\d+)$/, async (ctx) => {
  const repId = ctx.match[1];
  const rep = (await repo().reps()).find((r) => r.rep_id === repId);
  ctx.session.repId = repId;
  await ctx.answerCallbackQuery({ text: `Вы — ${repId}` });
  await ctx.reply(
    `Готово: <b>${repId} · ${esc(rep?.rep_name ?? '')}</b> (супервайзер ${rep?.supervisor_id}).\n` +
      'Нажмите «Мой план» или просто пришлите код точки, например <code>O0016</code>.',
    { parse_mode: 'HTML', reply_markup: mainMenu },
  );
});

// ---------- карточка новой постановки с кнопками ----------
function statusKeyboard(planItemId: number) {
  return new InlineKeyboard()
    .text('✅ Поставил', `ev:${planItemId}:placed`)
    .text('📦 Нет места', `ev:${planItemId}:rejected_space`)
    .row()
    .text('💰 Цена', `ev:${planItemId}:rejected_price`)
    .text('🔁 Перенос', `ev:${planItemId}:revisit`);
}

function newItemText(p: PlanItemView, i?: number) {
  const head = i !== undefined ? `${i + 1}. ` : '🆕 ';
  const status = p.status ? `\n   Статус: <b>${STATUS_LABEL[p.status]}</b>` : '';
  return (
    `${head}<b>${p.outlet_id}</b> · ${esc(p.sku_name)} (${p.sku_id})\n` +
    `   ${p.units.toFixed(0)} шт/мес · ${money(p.amount_kzt)} · окупит min_pack: <b>${pct(p.prob_pass_min_pack)}</b>\n` +
    `   💡 ${esc(p.reason ?? '')}${status}`
  );
}

function requireRep(ctx: Ctx): string | null {
  if (!ctx.session.repId) {
    void ctx.reply('Сначала выберите ТП: /start');
    return null;
  }
  return ctx.session.repId;
}

// ---------- «Мой план (Топ-15)» ----------
bot.hears(BTN_PLAN, async (ctx) => {
  const repId = requireRep(ctx);
  if (!repId) return;
  const plan = await repPlan(repId);
  if (!plan || !plan.new.length) return ctx.reply('Новых постановок на этот период нет.');
  const done = plan.new.filter((p) => p.status === 'placed').length;
  await ctx.reply(
    `<b>Топ-${plan.new.length} новых постановок · ${repId}</b>\nВыполнено: ${done}/${plan.new.length}. ` +
      'Нажмите на товар ниже, чтобы отметить результат.',
    { parse_mode: 'HTML' },
  );
  // по одному сообщению на постановку — под каждой свои кнопки
  for (const [i, p] of plan.new.entries()) {
    await ctx.reply(newItemText(p, i), { parse_mode: 'HTML', reply_markup: statusKeyboard(p.id) });
  }
});

bot.hears(BTN_AT, (ctx) => ctx.reply('Пришлите код точки, например <code>O0016</code>.', { parse_mode: 'HTML' }));

// ---------- «Я у точки»: код O0016 ----------
bot.hears(/^\s*[OoОо]\s*-?\s*(\d{1,4})\s*$/, async (ctx) => {
  const repId = requireRep(ctx);
  if (!repId) return;
  const outletId = `O${ctx.match[1].padStart(4, '0')}`;
  const card = await outletCard(outletId);
  if (!card) return ctx.reply(`Точка ${outletId} не найдена.`);

  const o = card.outlet;
  const foreign = o.rep_id !== repId ? `\n⚠ Точка закреплена за ${o.rep_id}.` : '';
  await ctx.reply(
    `<b>${o.outlet_id}</b> · ${esc(o.type ?? '')}${o.is_key_account ? ' · сеть KA' : ''} · ${esc(o.district ?? '')}\n` +
      `${esc(card.traffic_profile)}${card.is_new ? '\n🌱 Новая точка: прогноз уточнён по двойникам.' : ''}${foreign}`,
    { parse_mode: 'HTML' },
  );

  const nw = card.plan.filter((p) => p.action === 'new');
  const cur = card.plan.filter((p) => p.action === 'current').sort((a, b) => b.amount_kzt - a.amount_kzt);
  const dns = card.plan.filter((p) => p.action === 'do_not_sell');

  if (nw.length) {
    await ctx.reply('<b>1. Предложить новое</b>', { parse_mode: 'HTML' });
    for (const p of nw) await ctx.reply(newItemText(p), { parse_mode: 'HTML', reply_markup: statusKeyboard(p.id) });
  } else {
    await ctx.reply('<b>1. Предложить новое</b>\nВ плане новых постановок для этой точки нет.', { parse_mode: 'HTML' });
  }

  const curText = cur.length
    ? cur.slice(0, 12).map((p) => `• ${esc(p.sku_name)} — ${p.units.toFixed(0)} шт (${money(p.amount_kzt)})`).join('\n') +
      (cur.length > 12 ? `\n… ещё ${cur.length - 12}` : '')
    : 'Нет активного ассортимента.';
  await ctx.reply(`<b>2. Дозаказать текущее</b> (с учётом зимы)\n${curText}`, { parse_mode: 'HTML' });

  const dnsText = dns.length ? dns.map((p) => `• ${esc(p.sku_name)} — ${esc(p.reason ?? '')}`).join('\n') : 'Стоп-лист пуст.';
  await ctx.reply(`<b>3. Не продавать</b>\n${dnsText}`, { parse_mode: 'HTML' });
});

// ---------- кнопки статуса → field_events ----------
bot.callbackQuery(/^ev:(\d+):(placed|rejected_space|rejected_price|revisit)$/, async (ctx) => {
  const planItemId = Number(ctx.match[1]);
  const status = ctx.match[2] as FieldStatus;
  try {
    const ev = await saveEvent(planItemId, status, ctx.from.id);
    const skus = await skuMap();
    await ctx.answerCallbackQuery({ text: `Записано: ${STATUS_LABEL[status]}` });
    await ctx.editMessageReplyMarkup({
      reply_markup: new InlineKeyboard().text(`✔ ${STATUS_LABEL[status]} · изменить`, `reopen:${planItemId}`),
    });
    await ctx.reply(
      `${status === 'placed' ? '✅' : '📝'} ${ev.outlet_id} · ${esc(skus.get(ev.sku_id)?.name ?? ev.sku_id)}: ` +
        `<b>${STATUS_LABEL[status]}</b>. Супервайзер уже видит это на дашборде.`,
      { parse_mode: 'HTML' },
    );
  } catch (e) {
    await ctx.answerCallbackQuery({ text: 'Не удалось сохранить, попробуйте ещё раз', show_alert: true });
    console.error(e);
  }
});

bot.callbackQuery(/^reopen:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup({ reply_markup: statusKeyboard(Number(ctx.match[1])) });
});

bot.on('message:text', (ctx) =>
  ctx.reply('Пришлите код точки (например O0016) или выберите действие в меню.', { reply_markup: mainMenu }),
);

bot.catch((err) => console.error('Ошибка бота:', err.error));

await bot.api.setMyCommands([{ command: 'start', description: 'Выбрать ТП и начать' }]);
console.log(`Бот запущен (режим данных: ${MODE})`);
bot.start();
