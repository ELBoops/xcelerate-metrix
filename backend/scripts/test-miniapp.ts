// Проверка Telegram Mini App (/api/tma/*, /tma/) без Telegram и без рабочей базы.
//
// Изоляция: как в test:bot — переменные Supabase обнуляются до загрузки модулей, режим только локальный,
// привязки пишутся во временную папку (удаляется в конце), сервер поднимается на свободном порту,
// исходящие сообщения Telegram перехватываются. Токен бота — случайный, к настоящему боту отношения не имеет.
// Запуск: npm run test:miniapp
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_KEY']) process.env[k] = '';
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-tma-test-'));
process.env.LOCAL_STATE_DIR = STATE_DIR;
process.env.TELEGRAM_ADMIN_IDS = '';
process.env.TELEGRAM_REP_MAP = '';

const { MODE, repo } = await import('../src/supabase.js');
if (MODE !== 'local') throw new Error('Тест должен работать только в локальном режиме — остановлен, чтобы не писать в рабочую базу.');
const { createAccess } = await import('../src/access.js');
const { createApp } = await import('../src/server.js');
const { signInitData, verifyInitData } = await import('../src/telegram-auth.js');

const BOT_TOKEN = `123456:${crypto.randomBytes(18).toString('base64url')}`;
const ADMIN = 9_000_001;
const USER = 111_000_111;
const MAPPED = 333_000_333;

const sent: { chat: number; text: string; markup?: any }[] = [];
const notify = async (chat: number, text: string, markup?: unknown) => { sent.push({ chat, text, markup }); return true; };

const access = createAccess({ adminIds: String(ADMIN), repMap: `${MAPPED}:R07`, stateDir: STATE_DIR });
const server = createApp({ access, botToken: BOT_TOKEN, notify, internalToken: 'x'.repeat(32), serveWeb: true }).listen(0);
await new Promise((r) => server.once('listening', r));
const API = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// Приложение без токена бота — для проверки «не настроено»
const bare = createApp({ access, botToken: '', notify, serveWeb: false }).listen(0);
await new Promise((r) => bare.once('listening', r));
const BARE = `http://127.0.0.1:${(bare.address() as AddressInfo).port}`;

const now = () => Math.floor(Date.now() / 1000);
function initData(id: number, opts: { token?: string; authDate?: number; extra?: Record<string, string> } = {}) {
  return signInitData({
    auth_date: String(opts.authDate ?? now()),
    query_id: `AAH${id}`,
    user: JSON.stringify({ id, first_name: `U${id}`, username: `u${id}` }),
    ...opts.extra,
  }, opts.token ?? BOT_TOKEN);
}
async function call(id: number | string | null, p: string, body?: unknown, base = API) {
  const headers: Record<string, string> = {};
  if (id !== null) headers.authorization = `tma ${typeof id === 'number' ? initData(id) : id}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}/api/tma${p}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any, headers: res.headers };
}
const key = () => crypto.randomUUID();

const results: string[] = [];
const ok = (name: string) => results.push(`✔ ${name}`);

try {
  // ------------------------------------------------------------ подпись initData
  {
    const good = initData(USER);
    assert.equal(verifyInitData(good, BOT_TOKEN).user.id, USER);
    assert.throws(() => verifyInitData(good, `999:${crypto.randomBytes(18).toString('base64url')}`), /Подпись/);
    const forged = new URLSearchParams(good);
    forged.set('user', JSON.stringify({ id: ADMIN, first_name: 'hack' })); // подмена пользователя без новой подписи
    assert.throws(() => verifyInitData(forged.toString(), BOT_TOKEN), /Подпись/);
    assert.throws(() => verifyInitData(initData(USER, { authDate: now() - 25 * 3600 }), BOT_TOKEN), /устарела/);
    assert.throws(() => verifyInitData(initData(USER, { authDate: now() + 3600 }), BOT_TOKEN), /будущем/);
    assert.throws(() => verifyInitData('user=%7B%22id%22%3A1%7D&auth_date=1', BOT_TOKEN), /повреждены/);
    assert.throws(() => verifyInitData(`${good}&auth_date=1`, BOT_TOKEN), /повреждены/); // повтор ключа
    assert.throws(() => verifyInitData('', BOT_TOKEN), /Откройте приложение из Telegram/);
    ok('initData: верная подпись принимается; чужой токен, подмена user, просрочка (>24 ч), будущее время, повтор полей и пустые данные — отказ');
  }

  // ------------------------------------------------------------ вход в API
  {
    assert.equal((await call(null, '/me')).status, 401);
    assert.equal((await call(initData(USER, { token: `1:${'a'.repeat(30)}` }), '/me')).status, 401);
    assert.equal((await call(initData(USER, { authDate: now() - 2 * 86400 }), '/me')).status, 401);
    const noBot = await call(USER, '/me', undefined, BARE);
    assert.equal(noBot.status, 503);
    assert.match(noBot.body.error, /TELEGRAM_BOT_TOKEN/);
    const me = await call(USER, '/me');
    assert.equal(me.headers.get('cache-control'), 'no-store');
    ok('API: без initData / с чужой подписью / просроченной → 401; без токена бота на сервере → 503; ответы не кэшируются');
  }

  // ------------------------------------------------------------ новый пользователь и заявка
  let repItems: any[] = [];
  {
    const me = (await call(USER, '/me')).body;
    assert.equal(me.is_admin, false);
    assert.equal(me.rep_id, null);
    assert.equal(me.request, null);
    assert.equal(me.reps.length, 30);
    const closed = await call(USER, '/plan');
    assert.equal(closed.status, 403);
    assert.match(closed.body.error, /выберите свой код/i);

    assert.equal((await call(USER, '/request', { rep_id: 'R99' })).status, 400);
    const r = await call(USER, '/request', { rep_id: 'r5' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.request.requested_rep_id, 'R05');
    const msg = sent.find((s) => s.chat === ADMIN);
    assert.ok(msg && /R05/.test(msg.text));
    const cbs = msg!.markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    assert.deepEqual(cbs, [`apr:${USER}`, `rej:${USER}`]); // те же кнопки, что обрабатывает бот
    const pend = (await call(USER, '/me')).body;
    assert.equal(pend.request.status, 'pending');
    assert.equal(pend.rep_id, null);
    assert.equal((await call(USER, '/plan')).status, 403);
    ok('Новый пользователь: план закрыт; заявка R05 сохраняется, администратор получает сообщение с кнопками apr/rej бота; до решения план закрыт');
  }

  // ------------------------------------------------------------ администратор: заявки
  {
    assert.equal((await call(USER, '/admin/requests')).status, 403);
    assert.equal((await call(USER, `/admin/requests/${USER}`, { approve: true })).status, 403);
    assert.equal((await call(USER, '/admin/events')).status, 403);
    assert.equal((await call(USER, '/admin/team/SV1')).status, 403);
    ok('Обычный пользователь не открывает разделы администратора (заявки, решение, лента, команда) → 403');

    const me = (await call(ADMIN, '/me')).body;
    assert.equal(me.is_admin, true);
    assert.equal(me.pending_count, 1);
    const list = (await call(ADMIN, '/admin/requests')).body;
    assert.equal(list.length, 1);
    assert.equal(list[0].telegram_id, USER);
    assert.equal(list[0].requested_rep_id, 'R05');
    sent.length = 0;
    assert.equal((await call(ADMIN, `/admin/requests/${USER}`, { approve: 'yes' })).status, 400);
    const d = await call(ADMIN, `/admin/requests/${USER}`, { approve: true });
    assert.equal(d.status, 200);
    assert.equal(d.body.rep_id, 'R05');
    assert.ok(sent.some((s) => s.chat === USER && /подтвердил/.test(s.text)));
    assert.equal((await call(ADMIN, `/admin/requests/${USER}`, { approve: true })).status, 409); // уже обработана
    assert.equal((await call(USER, '/me')).body.rep_id, 'R05');
    ok('Администратор видит заявку, подтверждает → пользователь получает сообщение и становится R05; повторное решение → 409');
  }

  // ------------------------------------------------------------ план, точки, товар
  {
    const plan = await call(USER, '/plan');
    assert.equal(plan.status, 200);
    assert.equal(plan.body.rep.rep_id, 'R05');
    repItems = plan.body.items;
    assert.ok(repItems.length > 0);
    assert.ok(repItems.every((p: any) => p.rep_id === 'R05'));
    assert.ok(!('is_active' in repItems[0]) && 'sku_name' in repItems[0]);
    assert.equal((await call(USER, '/plan?rep=R06')).status, 403);
    assert.equal((await call(USER, '/plan?rep=R05')).status, 200);
    const outs = (await call(USER, '/outlets')).body.outlets;
    assert.ok(outs.length > 0 && outs.every((o: any) => o.total >= 1));
    const card = await call(USER, `/outlets/${repItems[0].outlet_id.replace('O', 'о')}`); // кириллическая «о»
    assert.equal(card.status, 200, JSON.stringify(card.body));
    assert.ok(card.body.new.length >= 1);
    assert.equal(card.body.foreign, false);
    const item = await call(USER, `/items/${repItems[0].id}`);
    assert.equal(item.status, 200);
    assert.equal(item.body.item.id, repItems[0].id);
    ok('ТП: свой план (только R05), точки, карточка точки по коду (O/о), карточка товара; ?rep=R06 → 403');
  }

  // ------------------------------------------------------------ чужие данные
  const foreign = (await repo().planByReps(['R06'], ['new']))[0];
  const foreignOutlet = (await repo().outletsByIds([foreign.outlet_id]))[0];
  {
    assert.equal((await call(USER, `/items/${foreign.id}`)).status, 403);
    assert.equal((await call(USER, `/outlets/${foreignOutlet.outlet_id}`)).status, 403);
    const spoof = await call(USER, `/items/${foreign.id}/events`, { status: 'placed', key: key(), tg_user_id: ADMIN });
    assert.equal(spoof.status, 403);
    assert.equal((await repo().events(['R06'], 500)).length, 0);
    ok('Чужая точка и строка плана R06 закрыты; tg_user_id администратора в теле запроса не даёт прав → 403, отметка не создана');
  }

  // ------------------------------------------------------------ отметки
  {
    const id = repItems[0].id;
    const k1 = key();
    assert.equal((await call(USER, `/items/${id}/events`, { status: 'sold', key: key() })).status, 400);
    assert.equal((await call(USER, `/items/${id}/events`, { status: 'placed', key: 'short' })).status, 400);
    const a = await call(USER, `/items/${id}/events`, { status: 'placed', key: k1 });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.equal(a.body.label, 'Поставил');
    const again = await call(USER, `/items/${id}/events`, { status: 'placed', key: k1 }); // повтор запроса
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    const same = await call(USER, `/items/${id}/events`, { status: 'placed', key: key() }); // то же нажатие ещё раз
    assert.equal(same.status, 200);
    const change = await call(USER, `/items/${id}/events`, { status: 'rejected_price', key: key() });
    assert.equal(change.status, 201);
    const evs = (await repo().events(['R05'], 500)).filter((e) => e.plan_item_id === id);
    assert.equal(evs.length, 2);
    assert.equal(evs[0].status, 'rejected_price');
    for (const e of evs) assert.ok(!('tg_user_id' in e) && !('tg_callback_id' in e));
    const item = (await call(USER, `/items/${id}`)).body;
    assert.equal(item.item.status, 'rejected_price');
    assert.equal(item.history.length, 2);
    const pub = (await (await fetch(`${API}/api/events?repIds=R05`,{headers:{'x-internal-token':'x'.repeat(32)}})).json()) as any[];
    assert.ok(pub.some((e) => e.plan_item_id === id) && pub.every((e) => !('tg_user_id' in e)));
    ok('Отметка: 201; повтор с тем же ключом и тот же статус → 200 без дубля; смена статуса — новая строка, история 2; служебных полей Telegram в ленте нет');
  }

  // ------------------------------------------------------------ администратор: любой ТП, сводка, лента
  {
    assert.equal((await call(ADMIN, '/plan')).status, 409); // ТП не выбран
    const p = await call(ADMIN, '/plan?rep=R06');
    assert.equal(p.status, 200);
    assert.equal(p.body.rep.rep_id, 'R06');
    assert.equal((await call(ADMIN, `/outlets/${foreignOutlet.outlet_id}?rep=R06`)).status, 200);
    const m = await call(ADMIN, `/items/${foreign.id}/events?rep=R06`, { status: 'revisit', key: key() });
    assert.equal(m.status, 201);
    const svs = (await call(ADMIN, '/admin/supervisors')).body;
    assert.ok(svs.length >= 1 && svs[0].supervisor_id);
    const sv = (await repo().reps()).find((r) => r.rep_id === 'R05')!.supervisor_id;
    const team = await call(ADMIN, `/admin/team/${sv}`);
    assert.equal(team.status, 200);
    assert.ok(team.body.reps.some((r: any) => r.rep_id === 'R05'));
    assert.ok(team.body.kpi.progress_total > 0);
    assert.equal((await call(ADMIN, '/admin/team/SVX')).status, 400);
    const feed = (await call(ADMIN, '/admin/events?limit=10')).body;
    assert.ok(feed.length >= 2);
    assert.ok(feed[0].sku_name && feed[0].rep_name);
    assert.ok(feed.every((e: any) => !('tg_user_id' in e)));
    ok('Администратор: план, точка и отметка любого ТП; сводка команды; лента отметок с названиями, без служебных полей; без выбора ТП → 409');
  }

  // ------------------------------------------------------------ паритет с сайтом
  {
    // полный план: три части и сводка, как на сайте
    const plan = (await call(USER, '/plan')).body;
    assert.ok(plan.summary.outlets > 0 && plan.summary.new_count === plan.items.length);
    assert.equal(plan.current.length, plan.summary.current_count);
    assert.equal(plan.do_not_sell.length, plan.summary.dns_count);
    assert.ok(plan.current.length > 0 && plan.current.every((p: any) => p.sku_name && p.amount_kzt >= 0));
    assert.ok(plan.do_not_sell.every((p: any) => 'reason' in p));

    // карточка точки: профиль покупок, калибровка, двойники, все товары с категориями
    const card = (await call(USER, `/outlets/${repItems[0].outlet_id}`)).body;
    assert.ok(typeof card.outlet.basket_shares === 'object' && 'calibration_weight' in card.outlet);
    assert.ok(card.skus.length >= 30, `ожидались SKU точки, пришло ${card.skus.length}`);
    assert.ok(card.skus.some((r: any) => r.action === 'new' && r.plan_item_id));
    assert.ok(card.skus.every((r: any) => r.category !== undefined && r.sku_name));
    assert.ok(Array.isArray(card.similar) && card.similar.every((t: any) => t.can_open === false));
    const adminCard = (await call(ADMIN, `/outlets/${repItems[0].outlet_id}?rep=R05`)).body;
    assert.ok(adminCard.similar.every((t: any) => t.can_open === true));

    // анализ модели: только подтверждённым
    const model = await call(USER, '/model');
    assert.equal(model.status, 200);
    assert.ok(model.body.groups.length >= 5 && model.body.groups.every((g: any) => g.fold_error > 0 && g.baseline > 0));
    assert.ok(model.body.fold_error > 0 && model.body.top_errors.length >= 1);
    assert.equal((await call(123_456_789, '/model')).status, 403);

    // поиск: своя точка находится, чужая — нет; товар — в своём плане; ТП ищет только администратор
    const code = repItems[0].outlet_id.slice(1);
    const own = (await call(USER, `/search?q=${code}`)).body;
    assert.ok(own.outlets.some((o: any) => o.outlet_id === repItems[0].outlet_id));
    const other = (await call(USER, `/search?q=${foreignOutlet.outlet_id.slice(1)}`)).body;
    assert.ok(!other.outlets.some((o: any) => o.outlet_id === foreignOutlet.outlet_id));
    const sku = (await call(USER, `/search?q=${encodeURIComponent(repItems[0].sku_id)}`)).body;
    assert.ok(sku.items.length >= 1 && sku.items.every((i: any) => i.sku_id === repItems[0].sku_id));
    assert.equal((await call(USER, '/search?q=R06')).body.reps.length, 0);
    assert.ok((await call(ADMIN, '/search?q=R06&rep=R05')).body.reps.some((r: any) => r.rep_id === 'R06'));
    assert.ok((await call(ADMIN, `/search?q=${foreignOutlet.outlet_id.slice(1)}&rep=R05`)).body.outlets.some((o: any) => o.outlet_id === foreignOutlet.outlet_id));

    // сводка команды: показатели сайта (точки, min_pack, возвраты)
    const sv = (await repo().reps()).find((r) => r.rep_id === 'R05')!.supervisor_id;
    const team = (await call(ADMIN, `/admin/team/${sv}`)).body;
    const r5 = team.reps.find((r: any) => r.rep_id === 'R05');
    assert.ok(r5.outlets > 0 && 'avg_prob_pass' in r5 && 'returns_docs' in r5);
    assert.ok(team.kpi.current_amount_kzt > 0 && team.kpi.dns_count >= 0);
    const evSv = (await call(ADMIN, `/admin/events?sv=${sv}`)).body;
    assert.ok(evSv.length >= 1 && evSv.every((e: any) => team.reps.some((r: any) => r.rep_id === e.rep_id)));
    ok('Как на сайте: полный план (рекомендовать / уже продаются / не предлагать), карточка точки с профилем, калибровкой, двойниками и всеми SKU, анализ модели (только подтверждённым), поиск без чужих точек, сводка команды');
  }

  // ------------------------------------------------------------ жёсткая привязка
  {
    const me = (await call(MAPPED, '/me')).body;
    assert.equal(me.rep_id, 'R07');
    assert.equal(me.locked, true);
    assert.equal((await call(MAPPED, '/plan')).body.rep.rep_id, 'R07');
    assert.equal((await call(MAPPED, '/request', { rep_id: 'R08' })).status, 403);
    assert.equal((await call(ADMIN, '/request', { rep_id: 'R08' })).status, 400);
    ok('TELEGRAM_REP_MAP: план сразу, сменить ТП заявкой нельзя (403); администратору заявка не нужна (400)');
  }

  // ------------------------------------------------------------ бот: команда /app
  {
    const { createBot } = await import('../src/bot-app.js');
    const replies: any[] = [];
    const make = (url: string) => {
      const { bot } = createBot('123:TEST', { access, remoteEvents: false, webAppUrl: url });
      bot.botInfo = { id: 1, is_bot: true, first_name: 't', username: 't_bot' } as any;
      bot.api.config.use(async (_p: any, method: string, payload: any) => {
        replies.push({ method, payload });
        return { ok: true, result: { message_id: 1, date: 0, chat: { id: USER, type: 'private' } } } as any;
      });
      return bot;
    };
    const upd = (id: number) => ({
      update_id: id, message: { message_id: id, date: 0, chat: { id: USER, type: 'private' }, from: { id: USER, is_bot: false, first_name: 'U' },
        text: '/app', entities: [{ type: 'bot_command', offset: 0, length: 4 }] },
    }) as any;
    await make('https://example.test/tma/').handleUpdate(upd(1));
    const btn = replies.at(-1).payload.reply_markup.inline_keyboard[0][0];
    assert.equal(btn.web_app.url, 'https://example.test/tma/');
    await make('http://insecure.test/tma/').handleUpdate(upd(2));
    assert.match(replies.at(-1).payload.text, /TMA_URL/);
    ok('Бот: /app присылает кнопку мини-приложения (только https; http-адрес не используется)');
  }

  // ------------------------------------------------------------ раздача мини-аппа
  {
    const page = await fetch(`${API}/tma/`);
    assert.equal(page.status, 200);
    const csp = page.headers.get('content-security-policy') ?? '';
    assert.match(csp, /script-src 'self' https:\/\/telegram\.org/);
    assert.match(csp, /connect-src 'self'/);
    const html = await page.text();
    assert.match(html, /telegram-web-app\.js/);
    assert.equal((await fetch(`${API}/tma`, { redirect: 'manual' })).status, 301);
    for (const f of ['tma.js', 'tma.css']) assert.equal((await fetch(`${API}/tma/${f}`)).status, 200);
    assert.equal((await fetch(`${API}/tokens.css`)).status, 200);
    for (const p of ['/tma/../backend/.env', '/backend/.env', '/tma/x.json', '/tma/%2e%2e/package.json']) {
      assert.notEqual((await fetch(`${API}${p}`)).status, 200, p);
    }
    const js = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'web', 'tma', 'tma.js'), 'utf-8');
    assert.ok(!/SUPABASE|service_role|INTERNAL_API_TOKEN|initDataUnsafe/.test(js), 'в браузерном коде не должно быть ключей и initDataUnsafe');
    assert.ok(!/innerHTML\s*=\s*(?!P\[)/.test(js.replace(/s\.innerHTML = P\[name\] \|\| ''/, '')), 'данные выводятся только через textContent');
    ok('/tma/ раздаётся с CSP (внешний скрипт — только telegram.org), служебные файлы недоступны, в коде браузера нет ключей и initDataUnsafe');
  }
} finally {
  server.close();
  bare.close();
  fs.rmSync(STATE_DIR, { recursive: true, force: true });
}

console.log(results.join('\n'));
console.log(`\nИтого: ${results.length} проверок пройдено.`);
