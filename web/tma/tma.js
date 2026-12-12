// Telegram Mini App metrix: план ТП, карточки, отметки; для администратора — команда, лента, заявки.
// Безопасность: в браузере нет ключей и токенов. Каждый запрос несёт initData Telegram в заголовке
// «Authorization: tma …», сервер проверяет подпись и сам определяет пользователя и права.
(() => {
  'use strict';

  const tg = window.Telegram && window.Telegram.WebApp;
  const initData = (tg && tg.initData) || '';
  const $ = (id) => document.getElementById(id);
  const el = { app: $('app'), title: $('title'), sub: $('subtitle'), view: $('view'), tabs: $('tabs'), repChip: $('repChip'),
    refresh: $('refresh'), sheet: $('sheet'), sheetTitle: $('sheetTitle'), sheetBody: $('sheetBody'), backdrop: $('sheetBackdrop'), toast: $('toast') };

  // ---------------------------------------------------------------- иконки (статичные SVG, без логотипов)
  const P = {
    plan: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="m3.5 6 1 1 2-2M3.5 12l1 1 2-2M3.5 18l1 1 2-2"/>',
    pin: '<path d="M12 21s-7-6.1-7-11.5a7 7 0 0 1 14 0C19 14.9 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
    team: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5"/><path d="M16 4.8a3.2 3.2 0 0 1 0 6.4M18 14.7c1.8.7 3 2.6 3 5.3"/>',
    feed: '<path d="M4 6h16M4 12h10M4 18h7"/><circle cx="18.5" cy="16.5" r="3"/><path d="M18.5 15v1.6l1 .8"/>',
    inbox: '<path d="M4 13.5 6.2 5h11.6l2.2 8.5V19H4z"/><path d="M4 13.5h4.5l1.2 2h4.6l1.2-2H20"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
    chev: '<path d="m9 6 6 6-6 6"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    box: '<path d="M3.5 7.5 12 3l8.5 4.5v9L12 21l-8.5-4.5z"/><path d="M3.5 7.5 12 12l8.5-4.5M12 12v9"/>',
    tag: '<path d="M3 12V4h8l9 9-8 8z"/><circle cx="7.5" cy="8" r="1.4"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    dash: '<circle cx="12" cy="12" r="8.5"/>',
    user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6"/>',
    alert: '<path d="M12 8v5M12 16.5v.5"/><path d="M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
    hourglass: '<path d="M7 3h10M7 21h10M8 3c0 4 8 5 8 9s-8 5-8 9M16 3c0 4-8 5-8 9s8 5 8 9"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
  };
  const icon = (name, cls = '') => {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '1.8'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true'); if (cls) s.setAttribute('class', cls);
    s.innerHTML = P[name] || ''; // только константы из P
    return s;
  };

  // ---------------------------------------------------------------- DOM-помощник (данные — только textContent)
  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (k === 'style') Object.assign(n.style, v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat(Infinity)) if (c != null && c !== false) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return n;
  }

  // ---------------------------------------------------------------- форматирование
  const nf = new Intl.NumberFormat('ru-RU');
  const money = (v) => `${nf.format(Math.round(Number(v) || 0))} ₸`;
  const pct = (v) => `${Math.round((Number(v) || 0) * 100)}%`;
  const units = (v) => `${nf.format(Math.round(Number(v) || 0))} шт/мес`;
  function when(iso) {
    const d = new Date(iso);
    const t = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })} ${t}`;
  }
  const STATUS = {
    placed: { label: 'Поставил', icon: 'check' },
    rejected_space: { label: 'Нет места', icon: 'box' },
    rejected_price: { label: 'Цена', icon: 'tag' },
    revisit: { label: 'Перенести визит', icon: 'clock' },
  };
  const STATUS_LONG = { placed: 'Поставил', rejected_space: 'Отказ: нет места', rejected_price: 'Отказ: цена', revisit: 'Перенос визита' };

  // ---------------------------------------------------------------- Telegram: тема, кнопка «Назад», отклик
  function applyTheme() {
    const dark = tg && tg.colorScheme === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    if (tg && /^#[0-9a-f]{6}$/i.test(bg)) {
      try { tg.setHeaderColor(bg); tg.setBackgroundColor(bg); } catch { /* старый клиент */ }
      try { if (tg.isVersionAtLeast && tg.isVersionAtLeast('7.10')) tg.setBottomBarColor(bg); } catch { /* нет нижней панели */ }
    }
  }
  const haptic = (type) => { try { tg && tg.HapticFeedback.notificationOccurred(type); } catch { /* нет поддержки */ } };
  const tapHaptic = () => { try { tg && tg.HapticFeedback.selectionChanged(); } catch { /* нет поддержки */ } };

  // ---------------------------------------------------------------- API
  class ApiError extends Error { constructor(msg, status) { super(msg); this.status = status; } }
  async function api(path, opts = {}) {
    let res;
    try {
      res = await fetch(`/api/tma${path}`, {
        method: opts.method || 'GET',
        headers: { Authorization: `tma ${initData}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        cache: 'no-store',
      });
    } catch {
      throw new ApiError('Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.', 0);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(data.error || `Ошибка сервера (${res.status}).`, res.status);
    return data;
  }

  // ---------------------------------------------------------------- состояние
  const store = {
    get(k) { try { return sessionStorage.getItem(`xm:${k}`); } catch { return null; } },
    set(k, v) { try { v == null ? sessionStorage.removeItem(`xm:${k}`) : sessionStorage.setItem(`xm:${k}`, v); } catch { /* приватный режим */ } },
  };
  const S = {
    me: null,
    tab: null,
    stack: [],               // экраны поверх вкладки: { type: 'item'|'outlet', id }
    rep: store.get('rep'),   // выбранный ТП администратора
    sv: store.get('sv'),
    filter: 'all',
    seq: 0,
  };
  const isAdmin = () => !!(S.me && S.me.is_admin);
  const activeRep = () => (isAdmin() ? S.rep || S.me.rep_id : S.me && S.me.rep_id);
  const repQ = () => (isAdmin() && activeRep() ? `?rep=${encodeURIComponent(activeRep())}` : '');
  const repName = (id) => (S.me && S.me.reps.find((r) => r.rep_id === id) || {}).rep_name || '';

  // ---------------------------------------------------------------- общие элементы
  function header(title, sub) { el.title.textContent = title; el.sub.textContent = sub || ''; document.title = `${title} · metrix`; }
  function state(iconName, title, text, action, tone) {
    return h('div', { class: 'state' },
      h('div', { class: `state-icon${tone ? ' is-' + tone : ''}` }, icon(iconName)),
      h('h2', { text: title }), text ? h('p', { text }) : null, action || null);
  }
  const skeleton = (n = 4) => h('div', { class: 'stack' }, Array.from({ length: n }, () => h('div', { class: 'skeleton' })));
  function mount(...nodes) { el.view.replaceChildren(...nodes.flat(Infinity).filter((n) => n != null && n !== false)); }
  function errorView(e, retry) {
    return state(e.status === 403 ? 'alert' : 'alert', e.status === 403 ? 'Нет доступа' : 'Не удалось загрузить', e.message,
      retry ? h('button', { class: 'btn', type: 'button', onclick: retry }, 'Повторить') : null, 'error');
  }
  let toastTimer;
  function toast(text, isError) {
    el.toast.textContent = text;
    el.toast.classList.toggle('is-error', !!isError);
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, isError ? 4500 : 2400);
  }
  function statusDot(status) {
    const s = STATUS[status];
    return h('span', { class: `status-dot${status ? ' st-' + status : ''}`, title: s ? STATUS_LONG[status] : 'Не отмечено' }, icon(s ? s.icon : 'dash'));
  }
  function setBar(span, value) { requestAnimationFrame(() => { span.style.width = `${Math.max(0, Math.min(100, value * 100))}%`; }); }

  // ---------------------------------------------------------------- нижний лист
  function openSheet(title, body) {
    el.sheetTitle.textContent = title;
    el.sheetBody.replaceChildren(body);
    el.sheet.hidden = false; el.backdrop.hidden = false;
    syncBack();
  }
  function closeSheet() { el.sheet.hidden = true; el.backdrop.hidden = true; syncBack(); }
  el.backdrop.addEventListener('click', closeSheet);

  function repPicker(onPick, current) {
    const groups = new Map();
    for (const r of S.me.reps) groups.set(r.supervisor_id, [...(groups.get(r.supervisor_id) || []), r]);
    return h('div', null, [...groups.entries()].sort().map(([sv, reps]) => [
      h('div', { class: 'section-title', text: `Команда ${sv}` }),
      h('div', { class: 'rep-grid' }, reps.map((r) =>
        h('button', { class: `rep-btn${r.rep_id === current ? ' is-active' : ''}`, type: 'button', onclick: () => onPick(r.rep_id) },
          h('b', { text: r.rep_id }), h('span', { text: r.rep_name })))),
    ]));
  }

  function pickRepForAdmin() {
    openSheet('Работать как ТП', repPicker((rep) => {
      S.rep = rep; store.set('rep', rep); closeSheet(); tapHaptic();
      S.stack = [];
      if (S.tab === 'team' || S.tab === 'events' || S.tab === 'requests') S.tab = 'plan';
      render();
    }, activeRep()));
  }

  function requestRep(repId) {
    const body = h('div', { class: 'stack' },
      h('p', { class: 'muted', text: `Вы выбираете ${repId} · ${repName(repId)}. Администратор подтвердит выбор — после этого откроется план.` }),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn', type: 'button', onclick: closeSheet }, 'Отмена'),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async (ev) => {
          ev.currentTarget.disabled = true;
          try {
            const r = await api('/request', { method: 'POST', body: { rep_id: repId } });
            haptic('success');
            closeSheet();
            toast(r.admins_notified ? 'Заявка отправлена администратору' : 'Заявка сохранена. Попросите администратора открыть раздел «Заявки».');
            await loadMe();
            render();
          } catch (e) {
            haptic('error'); toast(e.message, true); ev.currentTarget.disabled = false;
          }
        } }, 'Отправить заявку')));
    openSheet('Подтвердите выбор', body);
  }

  // ---------------------------------------------------------------- навигация
  function syncBack() {
    if (!tg || !tg.BackButton) return;
    if (S.stack.length || !el.sheet.hidden) tg.BackButton.show(); else tg.BackButton.hide();
  }
  function back() {
    if (!el.sheet.hidden) return closeSheet();
    if (S.stack.length) { S.stack.pop(); render(); }
  }
  function push(screen) { S.stack.push(screen); tapHaptic(); render(); window.scrollTo(0, 0); }
  function goTab(tab) {
    if (S.tab === tab && !S.stack.length) return;
    S.tab = tab; S.stack = []; store.set('tab', tab); tapHaptic(); render(); window.scrollTo(0, 0);
  }

  function tabsFor() {
    const tp = [['plan', 'План', 'plan'], ['outlets', 'Точки', 'pin']];
    if (!isAdmin()) return tp;
    return [['team', 'Команда', 'team'], ...tp, ['events', 'Отметки', 'feed'], ['requests', 'Заявки', 'inbox']];
  }
  function renderTabs() {
    const onboarding = !isAdmin() && !S.me.rep_id;
    el.tabs.hidden = onboarding;
    el.app.classList.toggle('no-tabs', onboarding);
    if (onboarding) return;
    el.tabs.replaceChildren(...tabsFor().map(([id, label, ic]) =>
      h('button', { class: `tab${S.tab === id ? ' is-active' : ''}`, type: 'button', 'aria-current': S.tab === id ? 'page' : null, onclick: () => goTab(id) },
        icon(ic), label,
        id === 'requests' && S.me.pending_count ? h('span', { class: 'dot', text: String(S.me.pending_count) }) : null)));
  }
  function renderChip() {
    const rep = activeRep();
    const chip = el.repChip;
    chip.hidden = !(isAdmin() || rep);
    chip.replaceChildren();
    chip.onclick = null;
    if (isAdmin()) {
      chip.append(rep ? rep : 'Выбрать ТП', icon('down'));
      chip.onclick = pickRepForAdmin;
      chip.setAttribute('aria-label', rep ? `Работаю как ${rep}. Сменить ТП` : 'Выбрать ТП');
    } else if (rep) {
      chip.append(rep);
      if (!S.me.locked) { chip.append(icon('down')); chip.onclick = () => openSheet('Сменить ТП', repPicker(requestRep, rep)); }
      chip.setAttribute('aria-label', `Вы — ${rep}`);
    }
  }

  // ---------------------------------------------------------------- экраны
  async function render() {
    const seq = ++S.seq;
    const fresh = () => seq === S.seq; // устаревший ответ не перерисовывает новый экран
    renderTabs(); renderChip(); syncBack();
    el.refresh.hidden = false;

    if (!isAdmin() && !S.me.rep_id) return onboarding(fresh);
    const top = S.stack[S.stack.length - 1];
    if (top && top.type === 'item') return itemScreen(top.id, fresh);
    if (top && top.type === 'outlet') return outletScreen(top.id, fresh);
    if (!activeRep() && (S.tab === 'plan' || S.tab === 'outlets')) return chooseRepAdmin();
    return ({ plan: planScreen, outlets: outletsScreen, team: teamScreen, events: eventsScreen, requests: requestsScreen }[S.tab] || planScreen)(fresh);
  }

  function chooseRepAdmin() {
    header(S.tab === 'plan' ? 'План ТП' : 'Точки', 'Администратор');
    mount(state('user', 'Выберите ТП', 'Администратор может открыть план любого торгового представителя и отмечать за него.',
      h('button', { class: 'btn btn-primary', type: 'button', onclick: pickRepForAdmin }, 'Выбрать ТП')));
  }

  // --- вход для нового пользователя
  function onboarding() {
    const req = S.me.request;
    if (req && req.status === 'pending') {
      header('Заявка отправлена', S.me.user.name || '');
      return mount(state('hourglass', `Ждём подтверждения: ${req.requested_rep_id}`,
        `${repName(req.requested_rep_id)}. Администратор проверит заявку, бот пришлёт сообщение, а план откроется здесь.`,
        h('div', { class: 'stack', style: { width: '100%', maxWidth: '320px' } },
          h('button', { class: 'btn btn-primary btn-block', type: 'button', onclick: async () => { await loadMe(); render(); } }, 'Проверить статус'),
          h('button', { class: 'btn btn-ghost btn-block', type: 'button', onclick: () => openSheet('Выбрать другой ТП', repPicker(requestRep, req.requested_rep_id)) }, 'Выбрать другой ТП')),
        'warn'));
    }
    header('Добро пожаловать', 'Выберите свой код ТП');
    mount(
      req && req.status === 'rejected' ? h('p', { class: 'note', text: 'Прошлая заявка отклонена. Выберите свой код ещё раз или свяжитесь с администратором.' }) : null,
      !S.me.admins_configured ? h('p', { class: 'note', text: 'Администраторы бота ещё не настроены — заявку некому подтвердить.' }) : null,
      h('p', { class: 'muted small', style: { margin: '8px 2px 0' }, text: 'Выберите себя в списке. Администратор подтвердит выбор, после этого откроются план и точки.' }),
      repPicker(requestRep, null));
  }

  // --- план ТП
  async function planScreen(fresh) {
    const rep = activeRep();
    header('Мой план', `${rep} · ${repName(rep)}`);
    mount(skeleton());
    let d;
    try { d = await api(`/plan${repQ()}`); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    if (isAdmin()) header('План ТП', `${d.rep.rep_id} · ${d.rep.rep_name}`);
    const total = d.items.length;
    if (!total) return mount(state('plan', 'Новых постановок нет', 'В текущем плане для этого ТП нет новых товаров. Загляните во вкладку «Точки».'));

    const done = h('span'), touched = h('span', { class: 'touched' });
    const summary = h('section', { class: 'card' },
      h('div', { class: 'progress-head' },
        h('div', null, h('div', { class: 'muted small', text: 'Поставлено' }),
          h('div', { class: 'progress-value num' }, String(d.done), h('small', { text: ` из ${total}` }))),
        h('div', { class: 'muted small', style: { textAlign: 'right' } }, `Отмечено ${d.touched} из ${total}`)),
      h('div', { class: 'bar' }, touched, done),
      h('div', { class: 'legend' }, h('span', null, h('i'), 'поставил'), h('span', null, h('i', { class: 'touched' }), 'есть отметка')));
    setBar(done, d.done / total); setBar(touched, d.touched / total);

    const filters = [['all', 'Все', total], ['todo', 'Не отмечено', total - d.touched], ['done', 'Отмечено', d.touched]];
    const listBox = h('div');
    const drawList = () => {
      const items = d.items.filter((p) => S.filter === 'all' || (S.filter === 'todo' ? !p.status : !!p.status));
      listBox.replaceChildren(items.length
        ? h('div', { class: 'list' }, items.map(itemRow))
        : state('check', S.filter === 'todo' ? 'Всё отмечено' : 'Пока нет отметок', null));
      segs.querySelectorAll('.seg').forEach((b) => b.classList.toggle('is-active', b.dataset.f === S.filter));
    };
    const segs = h('div', { class: 'segments', role: 'tablist' }, filters.map(([id, label, n]) =>
      h('button', { class: 'seg', type: 'button', 'data-f': id, onclick: () => { S.filter = id; tapHaptic(); drawList(); } },
        label, h('span', { class: 'count', text: String(n) }))));
    mount(h('div', { class: 'stack' }, summary, segs, listBox));
    drawList();
  }

  function itemRow(p) {
    return h('button', { class: 'row', type: 'button', onclick: () => push({ type: 'item', id: p.id }) },
      statusDot(p.status),
      h('span', { class: 'row-main' },
        h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: p.outlet_id }), p.sku_name),
        h('span', { class: 'row-meta', text: `${units(p.units)} · ${money(p.amount_kzt)} · шанс ${pct(p.prob_pass_min_pack)}` })),
      icon('chev', 'chev'));
  }

  // --- карточка товара и отметка
  async function itemScreen(id, fresh) {
    header('Товар', '');
    mount(skeleton(3));
    let d;
    try { d = await api(`/items/${id}${repQ()}`); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    const p = d.item;
    header(p.outlet_id, d.outlet ? [d.outlet.type, d.outlet.district].filter(Boolean).join(' · ') : '');

    const card = h('section', { class: 'card item-head' },
      h('span', { class: 'code-tag', text: p.sku_id }),
      h('h2', { class: 'item-name', text: p.sku_name }),
      h('div', { class: 'item-sub', text: p.sku_group || '' }),
      h('dl', { class: 'metrics' },
        h('div', { class: 'metric' }, h('dt', { text: 'Объём' }), h('dd', { text: units(p.units) })),
        h('div', { class: 'metric' }, h('dt', { text: 'Сумма в месяц' }), h('dd', { text: money(p.amount_kzt) })),
        h('div', { class: 'metric' }, h('dt', { text: 'Окупит min_pack' }), h('dd', { text: pct(p.prob_pass_min_pack) })),
        h('div', { class: 'metric' }, h('dt', { text: 'Ожидаемая ценность' }), h('dd', { text: money(p.expected_value_kzt) }))),
      p.reason ? h('div', { class: 'reason' }, h('b', { text: 'Почему предлагаем' }), p.reason) : null);

    const buttons = Object.entries(STATUS).map(([st, s]) =>
      h('button', { class: `act${p.status === st ? ' is-current' : ''}`, type: 'button', 'data-status': st, 'aria-pressed': p.status === st ? 'true' : 'false',
        onclick: () => mark(p.id, st, buttons) },
        icon(s.icon), s.label, p.status === st && st !== 'placed' ? icon('check', 'tick') : null));

    const hist = d.history.length
      ? h('ul', { class: 'list bullets' }, d.history.map((e) => h('li', null, h('span', { text: STATUS_LONG[e.status] }), h('span', { text: when(e.created_at) }))))
      : null;

    mount(h('div', { class: 'stack' },
      card,
      h('div', { class: 'section-title', text: p.status ? `Результат: ${STATUS_LONG[p.status]}` : 'Отметьте результат визита' }),
      h('div', { class: 'actions' }, buttons),
      hist ? h('div', { class: 'section-title', text: 'История отметок' }) : null, hist,
      h('button', { class: 'btn btn-ghost btn-block', type: 'button', onclick: () => push({ type: 'outlet', id: p.outlet_id }) },
        icon('pin'), `Открыть точку ${p.outlet_id}`)));
  }

  async function mark(itemId, status, buttons) {
    const key = (crypto.randomUUID && crypto.randomUUID()) || `${Date.now()}-${Math.random().toString(16).slice(2)}`; // ключ повтора нажатия
    buttons.forEach((b) => { b.disabled = true; });
    const send = () => api(`/items/${itemId}/events${repQ()}`, { method: 'POST', body: { status, key } });
    try {
      let r;
      try { r = await send(); } catch (e) { if (e.status === 0) r = await send(); else throw e; } // повтор с тем же ключом не создаёт дубль
      haptic('success');
      toast(r.duplicate ? `Уже отмечено: ${r.label}` : `Сохранено: ${r.label}. Супервайзер видит отметку.`);
      render();
    } catch (e) {
      haptic('error');
      toast(e.message, true);
      buttons.forEach((b) => { b.disabled = false; });
    }
  }

  // --- точки
  async function outletsScreen(fresh) {
    const rep = activeRep();
    header('Мои точки', `${rep} · ${repName(rep)}`);
    const input = h('input', { class: 'input', type: 'text', inputmode: 'text', autocomplete: 'off', autocapitalize: 'characters',
      spellcheck: 'false', maxlength: '8', placeholder: 'Код точки: O0016', 'aria-label': 'Код точки' });
    const open = (ev) => {
      ev.preventDefault();
      const m = input.value.trim().toUpperCase().replace(/^О/, 'O').match(/^O?\s*-?\s*(\d{1,4})$/);
      if (!m) { haptic('error'); return toast('Код точки: O и 4 цифры, например O0016', true); }
      input.blur();
      push({ type: 'outlet', id: `O${m[1].padStart(4, '0')}` });
    };
    const form = h('form', { class: 'code-form', onsubmit: open }, input, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Открыть'));
    const listBox = h('div', null, skeleton(4));
    mount(h('div', { class: 'stack' }, form, h('div', { class: 'section-title', text: 'Точки с новыми постановками' }), listBox));
    let d;
    try { d = await api(`/outlets${repQ()}`); } catch (e) { return fresh() && listBox.replaceChildren(errorView(e, render)); }
    if (!fresh()) return;
    if (!d.outlets.length) return listBox.replaceChildren(state('pin', 'Нет точек с новыми постановками', 'Введите код любой своей точки, чтобы посмотреть рекомендации.'));
    listBox.replaceChildren(h('div', { class: 'list' }, d.outlets.map((o) =>
      h('button', { class: 'row', type: 'button', onclick: () => push({ type: 'outlet', id: o.outlet_id }) },
        h('span', { class: 'row-main' },
          h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: o.outlet_id }), o.type || 'Точка'),
          h('span', { class: 'row-meta', text: o.district || '' })),
        h('span', { class: 'row-side' }, h('span', { class: `badge${o.touched === o.total ? ' st-placed' : ''}`, text: `${o.touched}/${o.total}` })),
        icon('chev', 'chev')))));
  }

  async function outletScreen(id, fresh) {
    header(id, '');
    mount(skeleton(3));
    let d;
    try { d = await api(`/outlets/${encodeURIComponent(id)}${repQ()}`); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    const o = d.outlet;
    header(o.outlet_id, [o.type, o.district].filter(Boolean).join(' · '));
    const badges = [
      o.is_key_account ? h('span', { class: 'badge badge-accent', text: 'Сеть KA' }) : null,
      d.is_new ? h('span', { class: 'badge badge-warn', text: 'Новая точка' }) : null,
      o.locality ? h('span', { class: 'badge', text: o.locality }) : null,
    ].filter(Boolean);
    mount(h('div', { class: 'stack' },
      d.foreign ? h('p', { class: 'note', text: `Точка закреплена за ${o.rep_id}.` }) : null,
      h('section', { class: 'card' },
        badges.length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '10px' } }, badges) : null,
        h('div', { text: d.traffic_profile }),
        h('dl', { class: 'metrics' },
          h('div', { class: 'metric' }, h('dt', { text: 'Выручка в месяц' }), h('dd', { text: money(o.monthly_revenue_kzt) })),
          h('div', { class: 'metric' }, h('dt', { text: 'Площадь · кассы' }), h('dd', { text: `${o.area_m2 ?? '—'} м² · ${o.checkouts ?? '—'}` })))),
      h('div', { class: 'section-title', text: `1. Предложить новое · ${d.new.length}` }),
      d.new.length ? h('div', { class: 'list' }, d.new.map(itemRow)) : h('p', { class: 'muted small', text: 'В плане нет новых товаров для этой точки.' }),
      h('div', { class: 'section-title', text: `2. Дозаказать текущее · ${d.current_total}` }),
      d.current.length
        ? h('ul', { class: 'list bullets' }, d.current.map((c) => h('li', null, h('span', { text: c.sku_name }), h('span', { text: `${nf.format(Math.round(c.units))} шт · ${money(c.amount_kzt)}` }))),
          d.current_total > d.current.length ? h('li', null, h('span', { class: 'muted', text: `и ещё ${d.current_total - d.current.length}` }), h('span')) : null)
        : h('p', { class: 'muted small', text: 'Нет активного ассортимента.' }),
      h('div', { class: 'section-title', text: `3. Не продавать · ${d.do_not_sell.length}` }),
      d.do_not_sell.length
        ? h('ul', { class: 'list bullets' }, d.do_not_sell.map((c) => h('li', { class: 'col' }, h('span', { text: c.sku_name }), h('span', { text: c.reason || '' }))))
        : h('p', { class: 'muted small', text: 'Стоп-лист пуст.' })));
  }

  // --- администратор: команда
  async function teamScreen(fresh) {
    header('Команда', 'Сводка супервайзера');
    mount(skeleton());
    let svs;
    try { svs = await api('/admin/supervisors'); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    if (!svs.length) return mount(state('team', 'Супервайзеров нет', 'Данные ещё не загружены (npm run seed).'));
    if (!S.sv || !svs.some((s) => s.supervisor_id === S.sv)) S.sv = svs[0].supervisor_id;
    const body = h('div', null, skeleton(3));
    const segs = h('div', { class: 'segments' }, svs.map((s) =>
      h('button', { class: `seg${s.supervisor_id === S.sv ? ' is-active' : ''}`, type: 'button',
        onclick: () => { S.sv = s.supervisor_id; store.set('sv', S.sv); tapHaptic(); render(); } },
        s.supervisor_name && s.supervisor_name !== s.supervisor_id ? `${s.supervisor_id} · ${s.supervisor_name}` : s.supervisor_id)));
    mount(h('div', { class: 'stack' }, segs, body));
    let d;
    try { d = await api(`/admin/team/${encodeURIComponent(S.sv)}`); } catch (e) { return fresh() && body.replaceChildren(errorView(e, render)); }
    if (!fresh()) return;
    header('Команда', `${d.supervisor_id}${d.supervisor_name !== d.supervisor_id ? ' · ' + d.supervisor_name : ''}`);
    const k = d.kpi;
    const progress = h('span');
    setBar(progress, k.progress_total ? k.progress_done / k.progress_total : 0);
    body.replaceChildren(h('div', { class: 'stack' },
      h('dl', { class: 'kpis' },
        h('div', { class: 'kpi' }, h('dt', { text: 'Поставлено' }), h('dd', { text: `${k.progress_done} / ${k.progress_total}` }), h('div', { class: 'mini-bar' }, progress)),
        h('div', { class: 'kpi' }, h('dt', { text: 'Потенциал новых' }), h('dd', { text: money(k.new_potential_kzt) })),
        h('div', { class: 'kpi' }, h('dt', { text: 'Ожидаемая ценность' }), h('dd', { text: money(k.new_ev_kzt) })),
        h('div', { class: 'kpi' }, h('dt', { text: 'Стоп-лист' }), h('dd', { text: nf.format(k.dns_count) }))),
      h('div', { class: 'section-title', text: `Представители · ${d.reps.length}` }),
      d.reps.length
        ? h('div', { class: 'list' }, d.reps.map((r) => {
          const bar = h('span'); setBar(bar, r.new_count ? r.new_done / r.new_count : 0);
          return h('button', { class: 'row', type: 'button', onclick: () => { S.rep = r.rep_id; store.set('rep', r.rep_id); S.tab = 'plan'; S.stack = []; tapHaptic(); render(); } },
            h('span', { class: 'row-main' },
              h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: r.rep_id }), r.rep_name),
              h('span', { class: 'row-meta', text: `Поставлено ${r.new_done}/${r.new_count} · отмечено ${r.new_touched} · EV ${money(r.new_ev_kzt)}` }),
              h('span', { class: 'mini-bar' }, bar)),
            r.returns_flag ? h('span', { class: 'badge badge-warn', text: 'возвраты' }) : null,
            icon('chev', 'chev'));
        }))
        : state('team', 'Пока нет представителей', null)));
  }

  // --- администратор: лента отметок
  async function eventsScreen(fresh) {
    header('Отметки', 'Последние 50 по всем ТП');
    mount(skeleton(5));
    let list;
    try { list = await api('/admin/events?limit=50'); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    if (!list.length) return mount(state('feed', 'Отметок пока нет', 'Как только ТП отметит результат визита, он появится здесь.'));
    mount(h('div', { class: 'list' }, list.map((e) =>
      h('div', { class: 'row' },
        statusDot(e.status),
        h('span', { class: 'row-main' },
          h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: e.outlet_id }), e.sku_name),
          h('span', { class: 'row-meta', text: `${e.rep_id} · ${e.rep_name} · ${STATUS_LONG[e.status]}` })),
        h('span', { class: 'row-side num', text: when(e.created_at) })))));
  }

  // --- администратор: заявки
  async function requestsScreen(fresh) {
    header('Заявки', 'Привязка Telegram → ТП');
    mount(skeleton(3));
    let list;
    try { list = await api('/admin/requests'); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    if (S.me.pending_count !== list.length) { S.me.pending_count = list.length; renderTabs(); }
    if (!list.length) return mount(state('inbox', 'Заявок нет', 'Новые заявки появятся здесь и придут сообщением от бота.'));
    mount(h('div', { class: 'stack' }, list.map((r) => {
      const decide = async (approve, ev) => {
        const btns = ev.currentTarget.parentElement.querySelectorAll('button');
        btns.forEach((b) => { b.disabled = true; });
        try {
          await api(`/admin/requests/${r.telegram_id}`, { method: 'POST', body: { approve } });
          haptic('success');
          toast(approve ? `Подтверждено: ${r.requested_rep_id}` : 'Заявка отклонена');
          render();
        } catch (e) {
          haptic('error'); toast(e.message, true); btns.forEach((b) => { b.disabled = false; });
        }
      };
      return h('section', { class: 'card' },
        h('div', { style: { display: 'flex', gap: '12px', alignItems: 'center' } },
          h('span', { class: 'status-dot' }, icon('user')),
          h('div', { class: 'row-main' },
            h('div', { style: { fontWeight: '600' }, text: `${r.full_name || 'Без имени'}${r.username ? ' · @' + r.username : ''}` }),
            h('div', { class: 'muted small' }, 'ID ', h('span', { class: 'mono', text: String(r.telegram_id) })))),
        h('p', { style: { margin: '12px 0 0' } }, 'Хочет работать как ', h('b', { text: `${r.requested_rep_id} · ${r.requested_rep_name || ''}` }),
          r.current_rep_id ? ` (сейчас ${r.current_rep_id})` : ''),
        h('div', { class: 'btn-row' },
          h('button', { class: 'btn', type: 'button', onclick: (ev) => decide(false, ev) }, 'Отклонить'),
          h('button', { class: 'btn btn-success', type: 'button', onclick: (ev) => decide(true, ev) }, 'Подтвердить')));
    })));
  }

  // ---------------------------------------------------------------- запуск
  async function loadMe() { S.me = await api('/me'); }

  async function start() {
    el.refresh.append(icon('refresh'));
    el.refresh.addEventListener('click', async () => {
      el.refresh.classList.add('is-spinning');
      try { await loadMe(); await render(); } catch (e) { toast(e.message, true); } finally { setTimeout(() => el.refresh.classList.remove('is-spinning'), 300); }
    });

    if (tg) {
      tg.ready();
      try { tg.expand(); } catch { /* старый клиент */ }
      try { if (tg.isVersionAtLeast && tg.isVersionAtLeast('7.7')) tg.disableVerticalSwipes(); } catch { /* нет поддержки */ }
      applyTheme();
      tg.onEvent('themeChanged', applyTheme);
      if (tg.BackButton) tg.BackButton.onClick(back);
    }

    if (!initData) {
      header('metrix', '');
      el.app.classList.add('no-tabs');
      return mount(state('phone', 'Откройте через Telegram', 'Приложение работает внутри бота @mytmetrixbot: нажмите кнопку «Приложение» в чате или команду /app.'));
    }

    header('Загрузка…', '');
    mount(skeleton());
    try {
      await loadMe();
    } catch (e) {
      el.app.classList.add('no-tabs');
      header('metrix', '');
      return mount(errorView(e, () => location.reload()));
    }
    const saved = store.get('tab');
    S.tab = tabsFor().some(([id]) => id === saved) ? saved : isAdmin() ? 'team' : 'plan';
    if (isAdmin() && S.rep && !S.me.reps.some((r) => r.rep_id === S.rep)) { S.rep = null; store.set('rep', null); }
    render();

    // Лента и заявки администратора обновляются сами раз в 30 секунд
    setInterval(() => {
      if (document.visibilityState === 'visible' && !S.stack.length && el.sheet.hidden && (S.tab === 'events' || S.tab === 'requests')) render();
    }, 30000);
  }

  start();
})();
