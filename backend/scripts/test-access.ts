// Этапы 1, 2, 4: объединённые группы, управление доступом, рекомендации, роль супервайзера в мини-аппе.
// Изоляция как в остальных тестах: только локальный режим, временная папка состояния, рабочая база не затрагивается.
// Запуск: npm run test:access
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_KEY', 'WEB_ADMINS', 'WEB_SUPERVISORS',
  'WEB_SUPERVISOR_GROUPS', 'TELEGRAM_ADMIN_IDS', 'TELEGRAM_REP_MAP', 'AI_API_KEY', 'AI_MODEL']) process.env[k] = '';
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-access-'));
process.env.LOCAL_STATE_DIR = STATE;
process.env.COOKIE_SECURE = '0';

const { MODE, repo, envWarnings } = await import('../src/supabase.js');
if (MODE !== 'local') throw new Error('Только локальный режим.');
const { hashPassword } = await import('../src/web-auth.js');
const { createAccounts } = await import('../src/accounts.js');
const { createAccess, parseAdminIds, parseRepMap } = await import('../src/access.js');
const { createApp } = await import('../src/server.js');
const { signInitData } = await import('../src/telegram-auth.js');
const { aggregate } = await import('../src/analytics-core.js');

const results: string[] = [];
const ok = (s: string) => results.push(`✔ ${s}`);

// ---------------------------------------------------------------- разбор .env
{
  assert.deepEqual([...parseAdminIds('["123456789"]')], ['123456789']);
  assert.deepEqual([...parseAdminIds("'[\"111222333\", 444555666]'")].sort(), ['111222333', '444555666']);
  assert.deepEqual([...parseAdminIds('111222333, 444555666')].sort(), ['111222333', '444555666']);
  assert.equal(parseRepMap('{"123456789": 1}').map.get('123456789'), 'R01');
  assert.equal(parseRepMap('{"5": "R07"}').map.get('5'), 'R07');
  assert.equal(parseRepMap('123:R05').map.get('123'), 'R05');
  assert.ok(envWarnings({ TELEGRAM_USER_REPS: '{"1": 1}' } as any).some((w) => /TELEGRAM_REP_MAP/.test(w)));
  ok('.env: TELEGRAM_ADMIN_IDS в виде JSON-массива распознаётся; TELEGRAM_REP_MAP понимает JSON; о TELEGRAM_USER_REPS выводится подсказка');
}

// ---------------------------------------------------------------- перенос старого файла V3
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-legacy-'));
  const file = path.join(dir, 'team-requests.json');
  fs.writeFileSync(file, JSON.stringify({
    requests: [{ id: 'r1', kind: 'merge', by: 'old', role: 'supervisor', created_at: '2026-12-12T00:00:00Z', reason: 'нужно', login: 'old', groups: ['SV1', 'SV3'], status: 'pending' }],
    accounts: { old: hashPassword('old-password-123') }, grants: { old: ['SV1'] },
  }));
  const acc = createAccounts({ stateFile: file, forceLocal: true, envAdmins: '', envSupervisors: '' });
  const old = await acc.get('old');
  assert.equal(old?.role, 'supervisor');
  assert.deepEqual(old?.groups, ['SV1']);
  assert.ok(old?.password_hash?.startsWith('scrypt:'));
  const reqs = await acc.requests();
  assert.equal(reqs[0].kind, 'access');
  assert.deepEqual(reqs[0].payload.groups, ['SV1', 'SV3']);
  fs.rmSync(dir, { recursive: true, force: true });
  ok('Файл заявок V3 (accounts/grants) переносится автоматически: логины, хэши, группы и заявки сохраняются');
}

// ---------------------------------------------------------------- сервер
const BOT = `42:${crypto.randomBytes(18).toString('base64url')}`;
const ADMIN_TG = 9_100_001;
const LEAD_TG = 7_700_001;
const sent: { chat: number; text: string }[] = [];
const accounts = createAccounts({ forceLocal: true, envAdmins: `admin:${hashPassword('admin-password-12')}` });
process.env.WEB_ADMINS = `admin:${hashPassword('admin-password-12')}`; // вход администратора (createWebAuth читает WEB_ADMINS)
const access = createAccess({ adminIds: String(ADMIN_TG), repMap: '', stateDir: STATE });
const app = createApp({ access, accounts, botToken: BOT, notify: async (chat, text) => { sent.push({ chat, text }); return true; }, internalToken: 'x'.repeat(32) }).listen(0);
await new Promise((r) => app.once('listening', r));
const BASE = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

class Client {
  cookie = '';
  async call(p: string, body?: unknown, opts: { csrf?: boolean } = {}) {
    const res = await fetch(BASE + p, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { cookie: this.cookie, 'content-type': 'application/json', ...(opts.csrf === false ? {} : { 'x-requested-with': 'metrix-web' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = res.headers.get('set-cookie');
    if (sc && /=[^;]+;/.test(sc) && !/Max-Age=0/.test(sc)) this.cookie = sc.split(';')[0];
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  }
  login(role: string, login: string, password: string) { return this.call('/api/analytics/login', { role, login, password }); }
}
const tma = async (tgId: number, p: string, body?: unknown) => {
  const init = signInitData({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: tgId, first_name: 'T' }) }, BOT);
  const res = await fetch(`${BASE}/api/tma${p}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `tma ${init}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

try {
  const reps = await repo().reps();
  const repOf = (sv: string) => reps.filter((r) => r.supervisor_id === sv).map((r) => r.rep_id);

  // ---------------------------------------------------------------- администратор заводит супервайзера с двумя группами
  const admin = new Client();
  assert.equal((await admin.login('admin', 'admin', 'admin-password-12')).status, 200);
  assert.equal((await admin.call('/api/analytics/users', { login: 'lead', role: 'supervisor', password: 'short', groups: ['SV1'] })).status, 400);
  assert.equal((await admin.call('/api/analytics/users', { login: 'lead', role: 'supervisor', password: 'lead-password-12', groups: ['SV9'] })).status, 409);
  const created = await admin.call('/api/analytics/users', { login: 'lead', role: 'supervisor', display_name: 'Айгуль', password: 'lead-password-12', groups: ['SV1', 'SV3'], telegram_id: LEAD_TG });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.ok(!('password_hash' in created.json));
  assert.equal((await admin.call('/api/analytics/users', { login: 'lead', role: 'supervisor', password: 'lead-password-12' })).status, 409);
  assert.equal((await admin.call('/api/analytics/users/admin/groups', { groups: ['SV1'] })).status, 409); // .env-админ не меняется
  ok('Администратор заводит супервайзера сразу с несколькими группами (SV1 + SV3) и Telegram ID; пароль < 12 и неактивная группа отклоняются; хэш пароля наружу не отдаётся');

  // ---------------------------------------------------------------- супервайзер: объединённые группы
  const lead = new Client();
  assert.equal((await lead.login('supervisor', 'lead', 'lead-password-12')).status, 200);
  const me = (await lead.call('/api/analytics/me')).json;
  assert.deepEqual(me.groups.map((g: any) => g.supervisor_id), ['SV1', 'SV3']);
  assert.ok(me.all_groups.length >= 5);
  const both = await lead.call('/api/analytics/summary', { supervisor_ids: ['SV1', 'SV3'] });
  assert.equal(both.status, 200);
  assert.equal(both.json.teams.length, 2);
  assert.equal(both.json.reps.length, repOf('SV1').length + repOf('SV3').length);
  assert.equal(both.json.totals.new_count, both.json.teams.reduce((a: number, t: any) => a + t.new_count, 0));
  assert.equal(both.json.comparison.length, 2);
  assert.ok(Math.abs(both.json.comparison.reduce((a: number, c: any) => a + c.completion_pp, 0)) < 0.01); // отклонения от среднего в сумме 0
  assert.ok(both.json.recommendations.length >= 1);
  assert.ok(both.json.recommendations.every((r: any) => r.title && r.action && ['high', 'medium', 'low'].includes(r.priority)));
  assert.ok(both.json.bundles.every((b: any) => b.items >= 2));
  assert.equal((await lead.call('/api/analytics/summary', { supervisor_ids: ['SV2'] })).status, 403);
  assert.equal((await lead.call('/api/analytics/summary', { supervisor_ids: ['SV1'] }, { csrf: false })).status, 403);
  ok('Супервайзер видит SV1 + SV3 вместе: итоги = сумма команд, сравнение со средним (отклонения в сумме 0), рекомендации и визиты; чужая SV2 и запрос без CSRF → 403');

  // ---------------------------------------------------------------- отзыв группы действует сразу
  assert.equal((await admin.call('/api/analytics/users/lead/groups', { groups: ['SV1'] })).status, 200);
  assert.equal((await lead.call('/api/analytics/summary', { supervisor_ids: ['SV1', 'SV3'] })).status, 403);
  assert.deepEqual((await lead.call('/api/analytics/me')).json.groups.map((g: any) => g.supervisor_id), ['SV1']);
  ok('Отзыв группы действует сразу, без повторного входа: SV3 → 403');

  // ---------------------------------------------------------------- заявки: доступ, перевод, новая группа
  assert.equal((await lead.call('/api/analytics/users')).status, 403);
  assert.equal((await lead.call('/api/analytics/audit')).status, 403);
  const reqAccess = await lead.call('/api/analytics/requests', { kind: 'access', groups: ['SV2'], reason: 'Замещаю коллегу', login: 'admin' });
  assert.equal(reqAccess.status, 201);
  assert.equal(reqAccess.json.payload.login, 'lead'); // супервайзер не может просить доступ для чужого логина
  assert.equal((await lead.call(`/api/analytics/requests/${reqAccess.json.id}/decision`, { decision: 'approve' })).status, 403);
  const foreignRep = repOf('SV4')[0];
  assert.equal((await lead.call('/api/analytics/requests', { kind: 'transfer', rep_id: foreignRep, to: 'SV1', reason: 'хочу' })).status, 403);
  const transfer = await lead.call('/api/analytics/requests', { kind: 'transfer', rep_id: repOf('SV1')[0], to: 'SV2', reason: 'Перераспределение' });
  assert.equal(transfer.status, 201);
  const createReq = await lead.call('/api/analytics/requests', { kind: 'create', group_id: 'SV6', name: 'Алматы — Центр', reason: 'Новый район' });
  assert.equal(createReq.status, 201);
  assert.equal((await lead.call('/api/analytics/requests')).json.length, 3);

  assert.equal((await admin.call(`/api/analytics/requests/${reqAccess.json.id}/decision`, { decision: 'approve' })).status, 200);
  assert.deepEqual((await lead.call('/api/analytics/me')).json.groups.map((g: any) => g.supervisor_id).sort(), ['SV1', 'SV2']);
  assert.equal((await admin.call(`/api/analytics/requests/${reqAccess.json.id}/decision`, { decision: 'approve' })).status, 409);
  assert.equal((await admin.call(`/api/analytics/requests/${createReq.json.id}/decision`, { decision: 'approve', comment: 'ок' })).status, 200);
  assert.ok((await lead.call('/api/analytics/me')).json.groups.some((g: any) => g.supervisor_id === 'SV6'));
  const moved = repOf('SV1')[0];
  assert.equal((await admin.call(`/api/analytics/requests/${transfer.json.id}/decision`, { decision: 'approve' })).status, 200);
  assert.equal((await repo().reps()).find((r) => r.rep_id === moved)?.supervisor_id, 'SV2');
  ok('Заявки: доступ к группе (только для себя), новая группа SV6, перевод ТП — после одобрения права действуют без перезагрузки; чужой ТП и повторное решение отклоняются');

  // ---------------------------------------------------------------- новый логин по заявке администратора
  const forNew = await admin.call('/api/analytics/requests', { kind: 'access', login: 'newlead', groups: ['SV4'], reason: 'Новый сотрудник' });
  assert.equal((await admin.call(`/api/analytics/requests/${forNew.json.id}/decision`, { decision: 'approve' })).status, 400); // нет пароля
  assert.equal((await admin.call(`/api/analytics/requests/${forNew.json.id}/decision`, { decision: 'approve', password: 'new-lead-pass-1' })).status, 200);
  assert.equal((await new Client().login('supervisor', 'newlead', 'new-lead-pass-1')).status, 200);
  ok('Заявка на новый логин: без пароля (12+) не одобряется, после одобрения можно войти');

  // ---------------------------------------------------------------- смена пароля, выключение, журнал
  const lead2 = new Client();
  assert.equal((await lead2.login('supervisor', 'lead', 'lead-password-12')).status, 200);
  assert.equal((await lead2.call('/api/analytics/password', { current: 'wrong', next: 'lead-password-new' })).status, 400);
  assert.equal((await lead2.call('/api/analytics/password', { current: 'lead-password-12', next: 'lead-password-new' })).status, 200);
  assert.equal((await lead.call('/api/analytics/me')).status, 401); // все сессии завершены
  const lead3 = new Client();
  assert.equal((await lead3.login('supervisor', 'lead', 'lead-password-12')).status, 401);
  assert.equal((await lead3.login('supervisor', 'lead', 'lead-password-new')).status, 200);
  assert.equal((await admin.call('/api/analytics/users/lead/status', { status: 'disabled' })).status, 200);
  assert.equal((await lead3.call('/api/analytics/me')).status, 401);
  assert.equal((await new Client().login('supervisor', 'lead', 'lead-password-new')).status, 401);
  assert.equal((await admin.call('/api/analytics/users/admin/status', { status: 'disabled' })).status, 400);
  const audit = (await admin.call('/api/analytics/audit')).json;
  for (const a of ['account.create', 'account.groups', 'request.approved', 'account.password.self', 'account.disable']) {
    assert.ok(audit.some((e: any) => e.action === a), `в журнале нет ${a}`);
  }
  assert.ok(!JSON.stringify(audit).includes('scrypt:'));
  assert.equal((await admin.call('/api/analytics/users/lead/status', { status: 'active' })).status, 200);
  ok('Смена пароля и выключение завершают все сессии сразу; себя выключить нельзя; журнал фиксирует изменения без хэшей паролей');

  // ---------------------------------------------------------------- роль супервайзера в мини-аппе
  const tmMe = (await tma(LEAD_TG, '/me')).json;
  assert.equal(tmMe.role, 'supervisor');
  assert.deepEqual(tmMe.groups.sort(), ['SV1', 'SV2', 'SV6']);
  const mine = (await repo().reps()).filter((r) => tmMe.groups.includes(r.supervisor_id)).map((r) => r.rep_id);
  assert.deepEqual(tmMe.reps.map((r: any) => r.rep_id).sort(), [...mine].sort());
  const other = (await repo().reps()).find((r) => !tmMe.groups.includes(r.supervisor_id))!;
  assert.equal((await tma(LEAD_TG, `/plan?rep=${other.rep_id}`)).status, 403);
  assert.equal((await tma(LEAD_TG, `/plan?rep=${mine[0]}`)).status, 200);
  assert.equal((await tma(LEAD_TG, `/admin/team/${other.supervisor_id}`)).status, 403);
  assert.equal((await tma(LEAD_TG, '/admin/team/SV1')).status, 200);
  const ov = (await tma(LEAD_TG, '/admin/overview')).json;
  assert.deepEqual(ov.groups.sort(), ['SV1', 'SV2', 'SV6']);
  assert.ok(ov.available.every((g: any) => tmMe.groups.includes(g.supervisor_id)));
  assert.equal((await tma(LEAD_TG, `/admin/overview?groups=${other.supervisor_id}`)).status, 403);
  const item = (await repo().planByReps([mine[0]], ['new']))[0];
  const otherItem = (await repo().planByReps([other.rep_id], ['new']))[0];
  assert.equal((await tma(LEAD_TG, `/items/${item.id}/events?rep=${mine[0]}`, { status: 'placed', key: crypto.randomUUID() })).status, 201);
  assert.equal((await tma(LEAD_TG, `/items/${otherItem.id}/events`, { status: 'placed', key: crypto.randomUUID() })).status, 403);
  const ev = (await tma(LEAD_TG, '/admin/events')).json;
  assert.ok(ev.length >= 1 && ev.every((e: any) => mine.includes(e.rep_id)));
  ok('Мини-апп: супервайзер (по Telegram ID) видит только ТП своих групп — план, сводку, сравнение, отметки; чужие группы и строки → 403');

  // ---------------------------------------------------------------- заявки ТП: супервайзер решает только свои
  const NEW_A = 5_500_001, NEW_B = 5_500_002;
  assert.equal((await tma(NEW_A, '/request', { rep_id: mine[0] })).status, 201);
  assert.equal((await tma(NEW_B, '/request', { rep_id: other.rep_id })).status, 201);
  const pend = (await tma(LEAD_TG, '/admin/requests')).json;
  assert.deepEqual(pend.map((p: any) => p.telegram_id), [NEW_A]);
  assert.equal((await tma(LEAD_TG, `/admin/requests/${NEW_B}`, { approve: true })).status, 403);
  assert.equal((await tma(LEAD_TG, `/admin/requests/${NEW_A}`, { approve: true })).status, 200);
  assert.ok(sent.some((m) => m.chat === NEW_A && /Супервайзер подтвердил/.test(m.text)));
  assert.equal((await tma(ADMIN_TG, '/admin/requests')).json.length, 1); // заявка B осталась администратору
  assert.equal((await tma(ADMIN_TG, `/admin/requests/${NEW_B}`, { approve: true })).status, 200);
  ok('Заявки ТП в мини-аппе: супервайзер видит и подтверждает только ТП своих групп; остальные решает администратор');

  // ---------------------------------------------------------------- выключенный супервайзер теряет мини-апп
  assert.equal((await admin.call('/api/analytics/users/lead/status', { status: 'disabled' })).status, 200);
  const off = (await tma(LEAD_TG, '/me')).json;
  assert.equal(off.role, 'rep');
  assert.equal((await tma(LEAD_TG, '/admin/overview')).status, 403);
  ok('Выключенный супервайзер сразу теряет права сотрудника и в мини-аппе');

  // ---------------------------------------------------------------- рекомендации (чистая функция)
  {
    const rp = [{ rep_id: 'R01', rep_name: 'A', supervisor_id: 'SV1' }, { rep_id: 'R02', rep_name: 'B', supervisor_id: 'SV2' }] as any[];
    const sk = [{ sku_id: 'S1', name: 'Чай', sku_group: 'G', price_kzt: 1, weight_kg: 1, min_pack: 1 }, { sku_id: 'S2', name: 'Кофе', sku_group: 'G', price_kzt: 1, weight_kg: 1, min_pack: 1 }] as any[];
    const item = (id: number, rep: string, outlet: string, sku: string, ev: number) => ({ id, rep_id: rep, outlet_id: outlet, sku_id: sku, action: 'new', units: 1, amount_kzt: ev, kg: 1, prob_pass_min_pack: 0.9, expected_value_kzt: ev, reason: null, is_active: true });
    const plans = [item(1, 'R01', 'O1', 'S1', 100), item(2, 'R01', 'O1', 'S2', 200), item(3, 'R02', 'O2', 'S1', 50), item(4, 'R02', 'O3', 'S2', 40),
      ...[5, 6, 7, 8].map((i) => item(i, 'R02', `O${i}`, 'S1', 10))] as any[];
    const start = aggregate(rp, plans, [], sk, ['SV1', 'SV2']);
    assert.equal(start.bundles[0].outlet_id, 'O1');
    assert.equal(start.bundles[0].expected_kzt, 300);
    assert.ok(start.recommendations.some((r) => r.kind === 'bundle' && r.impact_kzt === 300));
    assert.ok(start.recommendations.some((r) => r.kind === 'start'));
    const ev = (id: number, item: number, rep: string, status: string) => ({ id, plan_item_id: item, rep_id: rep, outlet_id: 'O', sku_id: 'S1', status, note: 'секрет', created_at: `2026-12-1${id}T10:00:00Z` });
    const events = [ev(1, 3, 'R02', 'rejected_price'), ev(2, 4, 'R02', 'rejected_price'), ev(3, 5, 'R02', 'rejected_price'), ev(4, 1, 'R01', 'placed'), ev(5, 2, 'R01', 'placed')] as any[];
    const later = aggregate(rp, plans, events, sk, ['SV1', 'SV2']);
    assert.ok(later.recommendations.some((r) => r.kind === 'price' && r.supervisor_id === 'SV2'));
    assert.ok(later.recommendations.some((r) => r.kind === 'lagging' && r.supervisor_id === 'SV2'));
    assert.equal(later.teams.find((t) => t.supervisor_id === 'SV1')!.completion, 1);
    assert.ok(later.events.every((e: any) => !('note' in e)));
    ok('Рекомендации: визит в точку с несколькими постановками (эффект = сумма выгоды), старт без отметок, отказы по цене, отставание команды от среднего');
  }
} finally {
  app.close();
  fs.rmSync(STATE, { recursive: true, force: true });
}
console.log(results.join('\n'));
console.log(`\nИтого: ${results.length} проверок пройдено.`);
