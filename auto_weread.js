// ==UserScript==
// @name 微信读书-WEB端自动阅读（重构版）
// @description 微信读书WEB端自动阅读插件，基于纯白约定的原脚本使用Codex修改，重写滚动阅读页面底部自动翻页功能，优化设置面板，新增当前书籍字数、阅读时长，新增定时阅读，删除冗余设置，重构整体代码。
// @version 2026.07.22.35
// @author elk522
// @match https://weread.qq.com/web/reader/*
// @grant GM_xmlhttpRequest
// @grant unsafeWindow
// @connect weread.qq.com
// @namespace https://github.com/elk522/auto_weread
// @license MIT
// ==/UserScript==

(function () {
  'use strict';

  const STORAGE_KEY = 'READ_CONFIG';
  const BOOK_KEY = 'READ_CURRENT_BOOK';
  const STYLE_ID = 'weread-auto-reader-style';
  const ROOT_ID = 'weread-auto-reader';
  const DEFAULTS = {
    isAutoReading: false,
    readStep: 200,
    readIntervalMillis: 2000,
    autoReadDuration: '',
    autoReadEndsAt: 0,
    autoSwitchPage: true,
    showToolbar: true,
    randomSleep: false,
    sleepTimeSeconds: 60
  };

  const state = {
    config: loadConfig(),
    worker: null,
    readingEndsAt: 0,
    lastNavigationAt: 0,
    lastFallbackAt: 0,
    stalledTicks: 0,
    nextRestAt: 0,
    sleepUntil: 0,
    panelOpen: false,
    bookStateCache: { url: '', data: null, promise: null },
    account: {
      words: '—',
      readingTime: '—',
      androidCoin: '0 个',
      iosCoin: '0 个',
      paidMember: '0 天',
      trialMember: '0 天'
    }
  };
  state.readingEndsAt = Math.max(0, Number(state.config.autoReadEndsAt) || 0);

  function loadConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [
        key,
        saved && typeof saved === 'object' && Object.hasOwn(saved, key) ? saved[key] : value
      ]));
    } catch (error) {
      return { ...DEFAULTS };
    }
  }

  function saveConfig() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.config));
  }

  function currentBookKey() {
    const match = location.pathname.match(/^\/web\/reader\/([^/?#]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }

  function detectBookChange() {
    const current = currentBookKey();
    const previous = localStorage.getItem(BOOK_KEY) || '';
    if (!current || current === previous) return false;
    localStorage.setItem(BOOK_KEY, current);
    if (!previous) return false;
    state.config.autoReadDuration = '';
    saveConfig();
    startAutoRead();
    renderPanel();
    loadBookInfo();
    return true;
  }

  function applyReaderAppearance() {
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      (document.head || document.documentElement).appendChild(style);
    }
    style.textContent = `${BASE_CSS}\n.readerControls{display:${state.config.showToolbar ? 'flex' : 'none'}!important}`;
  }

  function createWorker() {
    const source = `let timer=null,active=false;const schedule=base=>{if(!active)return;const delay=Math.max(50,base+Math.floor(Math.random()*1001)-500);timer=setTimeout(()=>{if(active){postMessage('tick');schedule(base)}},delay)};onmessage=e=>{const d=e.data||{};if(d.signal==='START'&&!active){active=true;schedule(d.interval)}else if(d.signal==='STOP'){active=false;clearTimeout(timer);timer=null}}`;
    try {
      const url = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }));
      const worker = new Worker(url);
      URL.revokeObjectURL(url);
      return worker;
    } catch (error) {
      let timer = null;
      let active = false;
      const worker = {
        onmessage: null,
        postMessage(message) {
          if (message.signal === 'START' && !active) {
            active = true;
            const schedule = () => {
              if (!active) return;
              const delay = Math.max(50, message.interval + Math.floor(Math.random() * 1001) - 500);
              timer = setTimeout(() => {
                if (active) {
                  worker.onmessage && worker.onmessage({ data: 'tick' });
                  schedule();
                }
              }, delay);
            };
            schedule();
          } else if (message.signal === 'STOP') {
            active = false;
            clearTimeout(timer);
            timer = null;
          }
        }
      };
      return worker;
    }
  }

  function startAutoRead(resetDeadline = true) {
    stopTimerOnly();
    state.config.isAutoReading = true;
    if (resetDeadline) {
      const duration = parseDuration(state.config.autoReadDuration);
      state.readingEndsAt = duration ? Date.now() + duration : 0;
      state.config.autoReadEndsAt = state.readingEndsAt;
    }
    state.lastNavigationAt = 0;
    state.lastFallbackAt = 0;
    state.stalledTicks = 0;
    state.sleepUntil = 0;
    if (state.config.randomSleep) scheduleRest(Date.now());
    saveConfig();
    state.worker.onmessage = event => event.data === 'tick' && autoReadTick();
    state.worker.postMessage({
      signal: 'START',
      interval: Math.max(50, Number(state.config.readIntervalMillis) || 100)
    });
    renderRunningState();
    renderCountdown();
  }

  function stopTimerOnly() {
    if (!state.worker) return;
    state.worker.onmessage = null;
    state.worker.postMessage({ signal: 'STOP' });
  }

  function stopAutoRead() {
    state.config.isAutoReading = false;
    state.readingEndsAt = 0;
    state.config.autoReadEndsAt = 0;
    saveConfig();
    stopTimerOnly();
    renderRunningState();
    renderCountdown();
  }

  function updateConfig(key) {
    saveConfig();
    if (key === 'showToolbar') applyReaderAppearance();
    if (state.config.isAutoReading) startAutoRead(false);
    if (key === 'randomSleep') renderPanel();
  }

  function scheduleRest(from) {
    state.nextRestAt = from + (5 * 60 + Math.random() * 10 * 60) * 1000;
  }

  function autoReadTick() {
    const now = Date.now();
    if (state.readingEndsAt && now >= state.readingEndsAt) {
      stopAutoRead();
      return;
    }
    if (state.config.randomSleep) {
      if (state.sleepUntil > now) return;
      if (now >= state.nextRestAt) {
        state.sleepUntil = now + Math.max(1, Number(state.config.sleepTimeSeconds) || 60) * 1000;
        scheduleRest(state.sleepUntil);
        return;
      }
    }
    if (now - state.lastNavigationAt < 2500) return;

    const visibleButton = state.config.autoSwitchPage && findNavigationButton(true);
    if (visibleButton && clickNavigation(visibleButton)) {
      markNavigated(now);
      return;
    }

    const port = getScrollPort();
    const before = getScrollMetrics(port);
    const distance = Math.max(1, Number(state.config.readStep) || 100);
    scrollPort(port, distance);
    const after = getScrollMetrics(port);
    const moved = after.top > before.top + 0.5;
    state.stalledTicks = moved ? 0 : state.stalledTicks + 1;
    const atEnd = after.max > 0 && after.top >= after.max - 12 || state.stalledTicks >= 3;
    if (!atEnd) return;
    if (!state.config.autoSwitchPage) return;

    const nextButton = findNavigationButton(false);
    if (nextButton && clickNavigation(nextButton)) {
      markNavigated(now);
    } else if (now - state.lastFallbackAt >= 2000) {
      state.lastFallbackAt = now;
      fireArrow();
    }
  }

  function markNavigated(now) {
    state.lastNavigationAt = now;
    state.stalledTicks = 0;
  }

  function getScrollPort() {
    const root = document.scrollingElement || document.documentElement;
    const rootMax = Math.max(root.scrollHeight, document.body ? document.body.scrollHeight : 0) - window.innerHeight;
    if (rootMax > 4) return { element: root, root: true };
    const nodes = document.querySelectorAll('.readerChapterContent_container,.readerChapterContent,.wr_verticalReader_app_content,[class*="reader"][class*="scroll"]');
    let best = null;
    let bestMax = 0;
    for (const node of nodes) {
      const style = getComputedStyle(node);
      const max = node.scrollHeight - node.clientHeight;
      if (/auto|scroll/.test(style.overflowY + style.overflow) && max > bestMax && isVisible(node, false)) {
        best = node;
        bestMax = max;
      }
    }
    return best ? { element: best, root: false } : { element: root, root: true };
  }

  function getScrollMetrics(port) {
    if (port.root) {
      const top = window.scrollY || port.element.scrollTop || 0;
      const max = Math.max(port.element.scrollHeight, document.body ? document.body.scrollHeight : 0) - window.innerHeight;
      return { top, max: Math.max(0, max) };
    }
    return { top: port.element.scrollTop, max: Math.max(0, port.element.scrollHeight - port.element.clientHeight) };
  }

  function scrollPort(port, distance) {
    if (port.root) window.scrollBy({ top: distance, left: 0, behavior: 'auto' });
    else if (typeof port.element.scrollBy === 'function') port.element.scrollBy({ top: distance, left: 0, behavior: 'auto' });
    else port.element.scrollTop += distance;
  }

  function isVisible(element, requireViewport) {
    if (!element || element.disabled) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || 1) <= 0 || rect.width <= 0 || rect.height <= 0) return false;
    return !requireViewport || rect.bottom >= 0 && rect.top <= innerHeight && rect.right >= 0 && rect.left <= innerWidth;
  }

  function findNavigationButton(requireViewport) {
    const labels = ['下一章', '下一页'];
    const nodes = document.querySelectorAll('button,a,[role="button"],.readerFooter_button,.renderTarget_pager_button,[class*="readerFooter"][class*="button"]');
    for (const label of labels) {
      for (const node of nodes) {
        const text = (node.innerText || node.textContent || node.getAttribute('aria-label') || node.getAttribute('title') || '').replace(/\s+/g, '');
        if ((text === label || text.includes(label) && text.length <= 12) && isVisible(node, requireViewport)) return node;
      }
    }
    return null;
  }

  function clickNavigation(button) {
    try {
      button.focus && button.focus({ preventScroll: true });
      if (typeof PointerEvent === 'function') button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true }));
      button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
      if (typeof PointerEvent === 'function') button.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true }));
      button.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
      button.click();
      return true;
    } catch (error) {
      return false;
    }
  }

  function fireArrow() {
    const key = 'ArrowRight';
    const keyCode = 39;
    for (const target of [document.activeElement, document.body, document, window]) {
      if (!target || typeof target.dispatchEvent !== 'function') continue;
      for (const type of ['keydown', 'keyup']) {
        const event = new KeyboardEvent(type, { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true });
        try {
          Object.defineProperty(event, 'keyCode', { value: keyCode });
          Object.defineProperty(event, 'which', { value: keyCode });
        } catch (error) {}
        target.dispatchEvent(event);
      }
    }
  }

  async function requestJson(url, options = {}) {
    const response = await fetch(url, { credentials: 'include', ...options });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (data && Number(data.errCode) !== 0 && data.errCode !== undefined) throw new Error(data.errMsg || `API ${data.errCode}`);
    return data || {};
  }

  function requestReaderHtml(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'GET',
          url,
          headers: { Accept: 'text/html' },
          onload: response => response.status >= 200 && response.status < 300 ? resolve(response.responseText || '') : reject(new Error(`HTTP ${response.status}`)),
          onerror: reject,
          ontimeout: reject
        });
      } else {
        fetch(url, { credentials: 'include', headers: { Accept: 'text/html' } }).then(response => response.ok ? response.text() : Promise.reject(new Error(`HTTP ${response.status}`))).then(resolve, reject);
      }
    });
  }

  function parseInitialState(html) {
    const marker = 'window.__INITIAL_STATE__=';
    const markerIndex = html.indexOf(marker);
    const start = html.indexOf('{', markerIndex + marker.length);
    if (markerIndex < 0 || start < 0) return null;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let index = start; index < html.length; index += 1) {
      const character = html[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') quoted = false;
        continue;
      }
      if (character === '"') quoted = true;
      else if (character === '{' || character === '[') depth += 1;
      else if (character === '}' || character === ']') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(html.slice(start, index + 1)); } catch (error) { return null; }
        }
      }
    }
    return null;
  }

  function getLdBookId() {
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(script.textContent || '{}');
        if (data['@type'] === 'Book' && (data['@Id'] || data['@id'])) return String(data['@Id'] || data['@id']);
      } catch (error) {}
    }
    return '';
  }

  function getPageState() {
    try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow.__INITIAL_STATE__) return unsafeWindow.__INITIAL_STATE__; } catch (error) {}
    try { return window.__INITIAL_STATE__ || null; } catch (error) { return null; }
  }

  function contextFromState(pageState) {
    const match = location.pathname.match(/^\/web\/reader\/([^/?#]+)/);
    const encodeId = match ? decodeURIComponent(match[1]) : '';
    const reader = pageState && pageState.reader || {};
    const bookInfo = reader.bookInfo || {};
    const stateEncodeId = reader.infoId || bookInfo.encodeId || '';
    if (stateEncodeId && String(stateEncodeId) !== encodeId) return { encodeId, bookId: getLdBookId(), totalWords: null };
    return { encodeId, bookId: String(reader.bookId || bookInfo.bookId || getLdBookId() || ''), totalWords: bookInfo.totalWords };
  }

  async function resolveBookContext() {
    const direct = contextFromState(getPageState());
    const url = location.href.split('#')[0];
    if (state.bookStateCache.url === url && state.bookStateCache.data) return contextFromState(state.bookStateCache.data);
    if (!state.bookStateCache.promise || state.bookStateCache.url !== url) {
      state.bookStateCache = {
        url,
        data: null,
        promise: requestReaderHtml(url).then(parseInitialState).then(data => {
          if (!data) throw new Error('Missing reader state');
          state.bookStateCache.data = data;
          return data;
        }).finally(() => { state.bookStateCache.promise = null; })
      };
    }
    try { return contextFromState(await state.bookStateCache.promise); } catch (error) { return direct; }
  }

  function formatWords(value) {
    const words = Number(value);
    if (!Number.isFinite(words) || words <= 0) return null;
    return words >= 10000 ? `${(words / 10000).toFixed(1)} 万字` : `${words.toLocaleString('zh-CN')} 字`;
  }

  function pickReadingTime(...values) {
    let sawZero = false;
    for (const value of values) {
      if (value === undefined || value === null || value === '') continue;
      const number = Number(value);
      if (!Number.isFinite(number) || number < 0) continue;
      if (number > 0) return number;
      sawZero = true;
    }
    return sawZero ? 0 : null;
  }

  function formatReadingTime(seconds) {
    if (seconds === null) return null;
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return null;
    if (value === 0) return '0 分钟';
    const hours = Math.floor(value / 3600);
    const minutes = Math.floor(value % 3600 / 60);
    return hours ? `${hours}小时${minutes}分` : `${minutes || '<1'} 分钟`;
  }

  function formatRemaining(seconds) {
    const value = Math.max(0, Number(seconds) || 0);
    if (value >= 86400) return `${Math.floor(value / 86400)} 天`;
    if (value >= 3600) return `${Math.floor(value / 3600)} 小时`;
    if (value > 0) return `${Math.max(1, Math.ceil(value / 60))} 分钟`;
    return '0 天';
  }

  async function loadBookInfo() {
    const context = await resolveBookContext();
    state.account.words = formatWords(context.totalWords) || '—';
    state.account.readingTime = '—';
    renderAccount();
    if (!context.bookId) return;
    requestJson(`/web/book/info?bookId=${encodeURIComponent(context.bookId)}`).then(payload => {
      const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
      const words = formatWords((data.bookInfo || data).totalWords);
      if (words) state.account.words = words;
      renderAccount();
    }).catch(() => {});
    requestJson(`/web/book/getProgress?bookId=${encodeURIComponent(context.bookId)}`).then(payload => {
      const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
      const book = data.book || {};
      const other = book.otherType || {};
      state.account.readingTime = formatReadingTime(pickReadingTime(book.readingTime, other.readingTime, data.readingTime, book.recordReadingTime, other.recordReadingTime, data.recordReadingTime)) || '—';
      renderAccount();
    }).catch(() => { state.account.readingTime = '—'; renderAccount(); });
  }

  function loadAccountInfo() {
    requestJson('/web/pay/balance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zoneid: '1', release: '1', pf: 'weread_wx-2001-iap-2001-iphone' })
    }).then(payload => {
      const data = payload.data || payload;
      state.account.iosCoin = `${Number(data.giftBalance) || 0} 个`;
      state.account.androidCoin = `${Number(data.peerBalance) || 0} 个`;
      renderAccount();
    }).catch(() => {});
    requestJson('/web/pay/memberCardSummary?pf=ios').then(payload => {
      const summary = payload.memberCardSummary || payload.data && payload.data.memberCardSummary || payload.data || payload;
      if (Number(summary.isLifetime) === 1 || Number(summary.permanent) === 1) {
        state.account.paidMember = '终身';
        state.account.trialMember = '0 天';
      } else {
        const paid = Math.max(0, Number(summary.payingRemainTime) || 0);
        const total = Math.max(0, Number(summary.remainTime) || 0);
        state.account.paidMember = formatRemaining(paid);
        state.account.trialMember = formatRemaining(Number(summary.isPaying) === 1 ? Math.max(0, total - paid) : total);
      }
      renderAccount();
    }).catch(() => {});
  }

  function element(tag, attributes = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) {
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, value);
    }
    for (const child of children) node.append(child);
    return node;
  }

  function createField(label, input) {
    return element('label', { class: 'war-field' }, [element('span', { text: label }), input]);
  }

  function parseDuration(value) {
    const text = String(value || '').trim().toLowerCase();
    if (!text) return 0;
    if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text) * 3600000;
    if (/^\d{1,3}:\d{1,2}(?::\d{1,2})?$/.test(text)) {
      const parts = text.split(':').map(Number);
      if (parts.length === 2) parts.unshift(0);
      return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
    }
    let milliseconds = 0;
    let matched = '';
    const pattern = /(\d+(?:\.\d+)?)\s*(小时|时|h|分钟|分|min|m|秒|s)/g;
    for (const match of text.matchAll(pattern)) {
      const number = Number(match[1]);
      const unit = match[2];
      milliseconds += number * (/^(小时|时|h)$/.test(unit) ? 3600000 : /^(分钟|分|min|m)$/.test(unit) ? 60000 : 1000);
      matched += match[0];
    }
    return matched.replace(/\s/g, '') === text.replace(/\s/g, '') ? milliseconds : 0;
  }

  function durationInput() {
    const input = element('input', {
      type: 'text',
      class: 'war-duration',
      value: state.config.autoReadDuration,
      placeholder: '如 2小时30分钟'
    });
    input.addEventListener('focus', () => {
      input.value = state.config.autoReadDuration;
      input.placeholder = '如 2小时30分钟';
    });
    input.addEventListener('blur', () => setTimeout(renderCountdown));
    input.addEventListener('change', () => {
      const value = input.value.trim();
      const duration = parseDuration(value);
      input.setCustomValidity(value && !duration ? '请输入小时、分钟或秒，如 2小时30分钟' : '');
      if (value && !duration) return input.reportValidity();
      state.config.autoReadDuration = value;
      saveConfig();
      if (duration) startAutoRead();
      else {
        state.readingEndsAt = 0;
        state.config.autoReadEndsAt = 0;
        saveConfig();
        renderCountdown();
      }
    });
    return input;
  }

  function numberInput(key, min, max, unit, disabled) {
    const input = element('input', { type: 'number', min, max, value: state.config[key] });
    input.disabled = !!disabled;
    input.addEventListener('change', () => {
      state.config[key] = Math.max(min, Math.min(max, Number(input.value) || DEFAULTS[key]));
      updateConfig(key);
    });
    return element('span', { class: 'war-number' }, [input, element('small', { text: unit })]);
  }

  function selectInput(key, choices) {
    const select = element('select');
    for (const [value, label] of choices) select.append(element('option', { value, text: label }));
    select.value = String(state.config[key]);
    select.addEventListener('change', () => {
      state.config[key] = select.value === 'true' ? true : select.value === 'false' ? false : select.value;
      updateConfig(key);
    });
    return select;
  }

  function createCard(title, fields, className = '') {
    return element('section', { class: `war-card ${className}`.trim() }, [element('h3', { text: title }), ...fields]);
  }

  function renderPanel() {
    const panel = document.querySelector(`#${ROOT_ID} .war-panel`);
    if (!panel) return;
    panel.hidden = !state.panelOpen;
    if (!state.panelOpen) return;
    panel.replaceChildren(
      createCard('设置', [
        createField('自动步长', numberInput('readStep', 1, 1000, '像素')),
        createField('滚动间隔', numberInput('readIntervalMillis', 50, 10000, '毫秒')),
        createField('阅读时长', durationInput()),
        createField('自动翻页', selectInput('autoSwitchPage', [['true', '开启'], ['false', '关闭']])),
        createField('随机休眠', selectInput('randomSleep', [['true', '开启'], ['false', '关闭']])),
        createField('休眠时长', numberInput('sleepTimeSeconds', 1, 1000, '秒', !state.config.randomSleep)),
        createField('工具栏', selectInput('showToolbar', [['true', '显示'], ['false', '隐藏']])),
        element('button', {
          class: 'war-clear',
          text: '恢复默认设置',
          title: '清除本地配置后刷新页面',
          onclick: () => {
            localStorage.removeItem(STORAGE_KEY);
            location.reload();
          }
        })
      ], 'war-settings'),
      createAccountCard()
    );
    renderCountdown();
  }

  function createAccountCard() {
    const items = [
      ['本书字数', 'words'], ['本书阅读时长', 'readingTime'],
      ['安卓书币', 'androidCoin'], ['苹果书币', 'iosCoin'],
      ['付费会员', 'paidMember'], ['体验卡', 'trialMember']
    ];
    return element('section', { class: 'war-card war-account' }, [
      element('h3', { text: '当前阅读与账户' }),
      element('div', { class: 'war-grid' }, items.map(([title, key]) => element('div', { class: 'war-stat', 'data-stat': key }, [
        element('span', { text: title }), element('strong', { text: state.account[key] })
      ])))
    ]);
  }

  function renderAccount() {
    for (const [key, value] of Object.entries(state.account)) {
      const node = document.querySelector(`#${ROOT_ID} [data-stat="${key}"] strong`);
      if (node) node.textContent = value;
    }
  }

  function renderRunningState() {
    const button = document.querySelector(`#${ROOT_ID} .war-toggle`);
    if (!button) return;
    button.classList.toggle('active', state.config.isAutoReading);
    button.textContent = state.config.isAutoReading ? '阅读中' : '阅读';
  }

  function renderCountdown() {
    const input = document.querySelector(`#${ROOT_ID} .war-duration`);
    if (!input) return;
    if (document.activeElement === input) {
      input.classList.remove('war-counting');
      return;
    }
    if (!state.config.isAutoReading) {
      input.classList.remove('war-counting');
      input.value = state.config.autoReadDuration;
      input.placeholder = '如 2小时30分钟';
      return;
    }
    input.classList.add('war-counting');
    if (!state.readingEndsAt) {
      input.value = '不限时';
      return;
    }
    const seconds = Math.max(0, Math.ceil((state.readingEndsAt - Date.now()) / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds % 3600 / 60);
    const rest = seconds % 60;
    input.value = [hours, minutes, rest].map(value => String(value).padStart(2, '0')).join(':');
    if (seconds === 0) stopAutoRead();
  }

  function mount() {
    if (document.getElementById(ROOT_ID)) return;
    state.worker = createWorker();
    const root = element('div', { id: ROOT_ID }, [
      element('div', { class: 'war-actions' }, [
        element('button', { class: 'war-toggle', title: '切换自动阅读', onclick: () => state.config.isAutoReading ? stopAutoRead() : startAutoRead() }),
        element('button', { text: '配置', title: '打开设置', onclick: () => { state.panelOpen = !state.panelOpen; renderPanel(); } }),
        element('button', { text: '翻页', title: '立即翻页', onclick: () => {
          const button = findNavigationButton(false);
          if (button) clickNavigation(button); else fireArrow();
        } })
      ]),
      element('div', { class: 'war-panel', hidden: '' })
    ]);
    document.body.append(root);
    document.addEventListener('pointerdown', event => {
      if (state.panelOpen && !root.contains(event.target)) {
        state.panelOpen = false;
        renderPanel();
      }
    });
    applyReaderAppearance();
    renderRunningState();
    const bookChanged = detectBookChange();
    if (!bookChanged && state.config.isAutoReading) {
      setTimeout(() => state.readingEndsAt && state.readingEndsAt <= Date.now() ? stopAutoRead() : startAutoRead(false), 2000);
    }
    loadAccountInfo();
    if (!bookChanged) loadBookInfo();
    setInterval(loadBookInfo, 60000);
    setInterval(renderCountdown, 1000);
    setInterval(detectBookChange, 1000);
  }

  const BASE_CSS = `
    #${ROOT_ID}{position:fixed;right:10px;top:50%;transform:translateY(-50%);z-index:2147483000;font:14px/1.4 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#222}
    #${ROOT_ID} *{box-sizing:border-box}
    .war-actions{display:flex;flex-direction:column;gap:8px;align-items:flex-end}
    .war-actions button{width:70px;min-width:70px;height:36px;padding:0 8px;border:1px solid #d5d8de;border-radius:18px;background:#fff;color:#333;cursor:pointer;box-shadow:0 2px 8px #0002}
    .war-actions button:hover{border-color:#4c8bf5;color:#1769e0}.war-actions .active{background:#397ee8;color:#fff;border-color:#397ee8}
    .war-panel{position:absolute;right:76px;top:50%;transform:translateY(-50%);width:min(400px,calc(100vw - 110px));max-height:calc(100vh - 20px);overflow:auto;padding:6px;display:grid;grid-template-columns:1fr 1fr;gap:6px;border:1px solid #ddd;border-radius:9px;background:#fff;box-shadow:0 12px 38px #0004}
    .war-panel[hidden]{display:none}.war-card{padding:7px;border:1px solid #e1e3e8;border-radius:7px;background:#fff}.war-card h3{margin:0 0 5px;font-size:15px;font-weight:500}.war-settings{grid-column:1/-1;display:grid;grid-template-columns:1fr 1fr;column-gap:6px}.war-settings h3{grid-column:1/-1}
    .war-field{display:grid;grid-template-columns:62px 1fr;align-items:center;gap:3px;margin:4px 0}.war-field input,.war-field select{width:100%;height:28px;border:1px solid #d8dbe2;border-radius:5px;padding:0 5px;background:#fff;color:#222}.war-duration.war-counting{font-weight:600;font-variant-numeric:tabular-nums;color:#397ee8}
    .war-number{display:flex;align-items:center;gap:3px}.war-number small{white-space:nowrap;color:#777;font-size:12px}.war-field input:disabled{cursor:not-allowed;opacity:.48;background:#f1f2f5}.war-account{grid-column:1/-1}.war-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px}.war-stat{min-height:54px;padding:6px 7px;border:1px solid #ddd;border-radius:6px}.war-stat span{display:block}.war-stat strong{display:block;margin-top:2px;font-size:16px;line-height:1.25;white-space:nowrap;color:#777}.war-clear{align-self:center;width:100%;height:28px;margin:4px 0;padding:0 8px;border:1px solid #dc5d5d;border-radius:6px;background:#fff;color:#c33;font-size:12px;cursor:pointer}.war-clear:hover{background:#c33;color:#fff}
    @media(max-width:460px){.war-grid{grid-template-columns:1fr}}
    @media(prefers-color-scheme:dark){#${ROOT_ID}{color:#ddd}.war-actions button,.war-panel,.war-card,.war-field input,.war-field select{background:#252525;color:#ddd;border-color:#555}.war-field input:disabled{background:#333;color:#888}.war-stat{border-color:#555}.war-stat strong{color:#bbb}.war-clear{background:#252525}}
  `;

  if (document.body) mount();
  else addEventListener('DOMContentLoaded', mount, { once: true });
})();
