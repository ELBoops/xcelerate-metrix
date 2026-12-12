(() => {
  const screenNames = {
    dashboard: 'Сводка супервайзера',
    plan: 'План торгового представителя',
    outlet: 'Карточка точки',
    model: 'Анализ модели'
  };
  const url = new URL(window.location.href);
  const initialScreen = url.searchParams.get('screen');
  let currentScreen = screenNames[initialScreen] ? initialScreen : 'dashboard';
  let currentFeedFilter = url.searchParams.get('feed') || 'all';
  let toastTimer;

  const screenNodes = [...document.querySelectorAll('.screen')];
  const navNodes = [...document.querySelectorAll('[data-screen]')];
  const breadcrumb = document.querySelector('#breadcrumb-current');
  const toast = document.querySelector('#toast');
  const supervisorSelect = document.querySelector('#supervisor-select');

  function setUrlState(key, value) {
    const nextUrl = new URL(window.location.href);
    if (value) nextUrl.searchParams.set(key, value);
    else nextUrl.searchParams.delete(key);
    window.history.replaceState({}, '', nextUrl);
  }

  function showToast(message) {
    toast.textContent = message;
    toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { toast.hidden = true; }, 3200);
  }

  function openScreen(name, options = {}) {
    if (!screenNames[name]) return;
    currentScreen = name;
    screenNodes.forEach((node) => {
      const isCurrent = node.id === `screen-${name}`;
      node.hidden = !isCurrent;
      node.classList.toggle('is-visible', isCurrent);
    });
    navNodes.forEach((node) => {
      const isCurrent = node.dataset.screen === name;
      node.classList.toggle('is-active', isCurrent);
      if (isCurrent) node.setAttribute('aria-current', 'page');
      else node.removeAttribute('aria-current');
    });
    breadcrumb.textContent = screenNames[name];
    if (!options.keepUrl) setUrlState('screen', name === 'dashboard' ? '' : name);
    document.querySelector('#sidebar').classList.remove('is-open');
    document.querySelector('#menu-toggle').setAttribute('aria-expanded', 'false');
    if (options.scroll !== false) window.scrollTo({ top: 0, behavior: 'instant' });
  }

  document.addEventListener('click', (event) => {
    const route = event.target.closest('[data-screen], [data-open-screen]');
    if (route) {
      if (route.dataset.openScreen === 'plan') {
        const firstRep = document.querySelector('#team-rows [data-rep]');
        if (firstRep) { selectRep(firstRep.dataset.rep); return; }
      }
      openScreen(route.dataset.screen || route.dataset.openScreen);
      return;
    }
    const feedButton = event.target.closest('[data-feed-filter]');
    if (feedButton) {
      currentFeedFilter = feedButton.dataset.feedFilter;
      document.querySelectorAll('[data-feed-filter]').forEach((button) => {
        const selected = button === feedButton;
        button.classList.toggle('is-selected', selected);
        button.setAttribute('aria-pressed', String(selected));
      });
      document.querySelectorAll('.event-item').forEach((item) => {
        item.hidden = !item.classList.contains('is-empty') && currentFeedFilter !== 'all' && item.dataset.kind !== currentFeedFilter;
      });
      setUrlState('feed', currentFeedFilter === 'all' ? '' : currentFeedFilter);
      return;
    }
    const planTab = event.target.closest('[data-plan-tab]');
    if (planTab) activatePlanTab(planTab);
  });

  document.querySelectorAll('[data-plan-tab]').forEach((tab) => {
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const tabs = [...document.querySelectorAll('[data-plan-tab]')];
      const index = tabs.indexOf(tab);
      const targetIndex = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length;
      tabs[targetIndex].focus();
      activatePlanTab(tabs[targetIndex]);
    });
  });

  function activatePlanTab(tab) {
    const name = tab.dataset.planTab;
    document.querySelectorAll('[data-plan-tab]').forEach((button) => {
      const selected = button === tab;
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.hidden = panel.id !== `panel-${name}`;
    });
    setUrlState('tab', name === 'new' ? '' : name);
  }

  const savedTab = url.searchParams.get('tab');
  if (savedTab) {
    const tab = document.querySelector(`[data-plan-tab="${CSS.escape(savedTab)}"]`);
    if (tab) activatePlanTab(tab);
  }

  document.querySelectorAll('.event-item').forEach((item) => {
    item.hidden = !item.classList.contains('is-empty') && currentFeedFilter !== 'all' && item.dataset.kind !== currentFeedFilter;
  });
  document.querySelectorAll('[data-feed-filter]').forEach((button) => {
    const selected = button.dataset.feedFilter === currentFeedFilter;
    button.classList.toggle('is-selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });

  function updateRepView() {
    const select = document.querySelector('#rep-select');
    const code = select.value;
    const option = select.selectedOptions[0];
    document.querySelector('#rep-context').textContent = option.textContent.replace(', ', ' ');
    document.querySelector('#rep-summary').hidden = false;
    document.querySelector('.tab-bar').hidden = false;
    const selectedTab = document.querySelector('[data-plan-tab].is-active').dataset.planTab;
    document.querySelectorAll('.tab-panel').forEach((panel) => { panel.hidden = panel.id !== `panel-${selectedTab}`; });
    document.querySelector('#rep-empty').hidden = true;
    setUrlState('rep', code === 'R01' ? '' : code);
  }
  document.querySelector('#rep-select').addEventListener('change', updateRepView);

  function selectRep(repId) {
    const select = document.querySelector('#rep-select');
    select.value = repId;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    openScreen('plan');
  }

  document.addEventListener('click', (event) => {
    const row = event.target.closest('#team-rows [data-rep]');
    if (row) selectRep(row.dataset.rep);
  });

  supervisorSelect.addEventListener('change', (event) => {
    document.querySelector('#context-empty').hidden = true;
    screenNodes.forEach((node) => { node.hidden = node.id !== `screen-${currentScreen}`; });
    openScreen(currentScreen);
    setUrlState('sv', event.target.value === 'SV1' ? '' : event.target.value);
  });

  document.querySelector('#sku-search').addEventListener('input', filterSkuRows);
  document.querySelector('#group-filter').addEventListener('change', filterSkuRows);
  function filterSkuRows() {
    const query = document.querySelector('#sku-search').value.trim().toLowerCase();
    const group = document.querySelector('#group-filter').value;
    document.querySelectorAll('#sku-rows tr').forEach((row) => {
      if (row.classList.contains('empty-table-row')) { row.hidden = false; return; }
      const matchesGroup = group === 'all' || row.dataset.group === group;
      const matchesQuery = !query || row.textContent.toLowerCase().includes(query);
      row.hidden = !matchesGroup || !matchesQuery;
    });
    setUrlState('group', group === 'all' ? '' : group);
    setUrlState('sku', query);
  }

  const searchInput = document.querySelector('#global-search');
  const searchShortcut = document.querySelector('.search-box kbd');
  if (searchShortcut) {
    const platform = navigator.userAgentData?.platform || navigator.platform || '';
    searchShortcut.textContent = platform.includes('Mac') ? '⌘ K' : 'Ctrl K';
  }
  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      searchInput.focus();
    }
    if (event.key === 'Escape') {
      searchInput.blur();
      document.querySelector('#sidebar').classList.remove('is-open');
    }
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') searchForTerm(searchInput.value.trim());
  });
  function searchForTerm(term) {
    if (!term) return;
    if (window.METRIX_CORE?.search) {
      window.METRIX_CORE.search(term).catch((error) => showToast(`Поиск не выполнен: ${error.message}`));
      return;
    }
    const normalized = term.toUpperCase();
    document.querySelectorAll('.search-match').forEach((node) => node.classList.remove('search-match'));
    const repSelect = document.querySelector('#rep-select');
    if (/^R\d{2}$/.test(normalized) && [...repSelect.options].some((option) => option.value === normalized)) {
      selectRep(normalized);
      const repRow = document.querySelector(`[data-rep="${CSS.escape(normalized)}"]`);
      if (repRow) repRow.classList.add('search-match');
      setUrlState('q', normalized);
      showToast(`Найден торговый представитель ${normalized}.`);
      return;
    }
    const candidates = [...document.querySelectorAll('[data-rep], .event-item, .plan-table tbody tr, #sku-rows tr, #outlet-title')];
    const target = candidates.find((node) => node.textContent.toUpperCase().includes(normalized));
    if (!target) {
      setUrlState('q', normalized);
      showToast(`По запросу «${term}» совпадений в базе нет.`);
      return;
    }
    const repRow = target.closest('[data-rep]');
    if (repRow) {
      selectRep(repRow.dataset.rep);
    } else if (target.matches('.event-item')) {
      if (target.hidden) document.querySelector('[data-feed-filter="all"]').click();
      openScreen('dashboard');
    } else if (target.closest('.plan-table')) {
      openScreen('plan');
    } else if (target.matches('#outlet-title')) {
      openScreen('outlet');
    }
    target.classList.add('search-match');
    setUrlState('q', normalized);
    showToast(`Найдено совпадение: ${term}.`);
  }

  document.querySelector('#menu-toggle').addEventListener('click', (event) => {
    const sidebar = document.querySelector('#sidebar');
    const expanded = sidebar.classList.toggle('is-open');
    event.currentTarget.setAttribute('aria-expanded', String(expanded));
  });
  document.querySelector('#export-csv').addEventListener('click', () => {
    const screen = document.querySelector(`#screen-${currentScreen}`);
    const preferredTable = {
      dashboard: '.team-table',
      plan: '.tab-panel:not([hidden]) .plan-table',
      outlet: '.sku-table',
    }[currentScreen];
    const table = currentScreen === 'model'
      ? screen.querySelector('#model-group-table') || screen.querySelector('.baseline-table')
      : screen.querySelector(preferredTable);
    if (!table) {
      showToast('В этом разделе нет таблицы для экспорта.');
      return;
    }
    const rows = [...table.querySelectorAll('tr')]
      .filter((row) => !row.hidden)
      .map((row) => [...row.querySelectorAll('th, td')].map((cell) => csvCell(cell.innerText.replace(/\s+/g, ' ').trim())).join(';'));
    const blob = new Blob(['\ufeff' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `metrix-${currentScreen}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  });
  function csvCell(value) { return /[;"\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value; }

  if (url.searchParams.has('sv') && url.searchParams.get('sv') !== 'SV1') {
    supervisorSelect.value = [...supervisorSelect.options].find((option) => option.value.startsWith(url.searchParams.get('sv')))?.value || supervisorSelect.options[0].value;
    supervisorSelect.dispatchEvent(new Event('change'));
  }
  const savedRep = url.searchParams.get('rep');
  if (savedRep && [...document.querySelector('#rep-select').options].some((option) => option.value === savedRep)) {
    document.querySelector('#rep-select').value = savedRep;
    updateRepView();
  }
  const savedGroup = url.searchParams.get('group');
  if (savedGroup) document.querySelector('#group-filter').value = savedGroup;
  const savedSku = url.searchParams.get('sku');
  if (savedSku) document.querySelector('#sku-search').value = savedSku;
  filterSkuRows();
  openScreen(currentScreen, { keepUrl: true, scroll: false });
})();
