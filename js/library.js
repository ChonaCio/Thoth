/*
 * Library pages: home, library browsing, series, book, search, collections, read lists,
 * and library management (admins). Each page has:
 *   render(route) → HTML from what's loaded so far (shows a spinner until data arrives)
 *   enter(route)  → loads data, then re-renders if the user is still on that page
 *   mount(el)     → optional, wires up things after the HTML is in place
 */
(function () {
  'use strict';

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.from((r || document).querySelectorAll(s)); };
  var A = function () { return window.App; };
  var t = function (k, v) { return A().t(k, v); };
  var esc = function (s) { return A().esc(s); };
  var api = function (m, u, b) { return Store.request(m, u, b); };
  var isAdmin = function () { return A().isAdmin(); };
  var PAGE_SIZE = 60;

  var cache = {};
  function reset() { cache = { home: null, libs: {}, facets: {}, series: {}, book: {}, search: {}, collections: null, collection: {}, readlists: null, readlist: {}, manage: null }; }
  reset();

  /* ---------------- page cache ----------------
   * Every page keeps its data in `cache`, stamped with when it was fetched (_at). Coming back to a page:
   *   fresh (fetched less than FRESH_MS ago, nothing changed since) → shown as is, no request at all;
   *   older, or marked stale by a change (markStale) → shown at once, refreshed in the background.
   * So switching between pages never waits for the server unless the page was never opened. */
  var FRESH_MS = 60 * 1000;
  function stamp(x) { if (x && typeof x === 'object' && !x.error) { x._at = Date.now(); delete x.stale; } return x; }
  function isFresh(x) { return Boolean(x && !x.error && !x.stale && x._at && Date.now() - x._at < FRESH_MS); }
  // Mark one cached page, or every entry of a map of pages (cache.series, cache.book, …), as out of date
  function markStale(x) {
    if (!x || typeof x !== 'object') return;
    if ('_at' in x || 'error' in x) { x.stale = true; return; }
    Object.keys(x).forEach(function (k) { if (x[k] && typeof x[k] === 'object') x[k].stale = true; });
  }
  // get(): the cached entry this page shows (skips the request while it's fresh; stamped after loading)
  function load(hash, fn, get) {
    if (get && isFresh(get())) return Promise.resolve();
    return fn().then(function () { if (get) stamp(get()); A().rerenderIf(hash); }, function (err) {
      if (err && err.status === 401) return; // signed out; the app handles it
      A().rerenderIf(hash);
    });
  }

  /* ---------------- small building blocks ---------------- */
  var spinner = '<div class="loading" role="status"><span class="spinner"></span></div>';
  function errorBanner(err) { return '<div class="banner banner--error">' + esc(A().errMsg(err)) + '</div>'; }
  function icon(name) { return '<span data-icon="' + name + '"></span>'; }
  function count(n, one, many) { return n === 1 ? t(one) : t(many, { count: n }); }
  function fmtSize(bytes) {
    if (!bytes) return '';
    var u = ['B', 'KB', 'MB', 'GB'], i = 0;
    while (bytes >= 1024 && i < u.length - 1) { bytes /= 1024; i++; }
    return bytes.toFixed(i ? 1 : 0) + ' ' + u[i];
  }
  function emptyState(iconName, title, text, action) {
    return '<div class="empty-state">' + icon(iconName) +
      (title ? '<h2 class="empty-state__title">' + esc(title) + '</h2>' : '') +
      (text ? '<p>' + esc(text) + '</p>' : '') + (action || '') + '</div>';
  }

  // Covers: CBZ books use their first page; PDFs and broken files get a placeholder
  function placeholder(format) {
    return '<div class="cover__placeholder">' + icon(format === 'pdf' ? 'pdf' : 'book') + '<span>' + esc((format || '').toUpperCase()) + '</span></div>';
  }
  function bookCoverHtml(b) {
    if (b.format === 'cbz' && b.pageCount && !b.error) {
      return '<img class="cover__img" loading="lazy" decoding="async" alt="" src="/api/books/' + b.id + '/thumbnail?v=' + b.v + '" />' + placeholder(b.format);
    }
    return placeholder(b.format);
  }
  function seriesCoverHtml(s) {
    // coverSource: 'metadata' (downloaded cover) or 'file' (first page); older servers only send coverFormat
    if (s.coverSource || (s.coverSource === undefined && s.coverFormat === 'cbz')) {
      return '<img class="cover__img" loading="lazy" decoding="async" alt="" src="/api/series/' + s.id + '/thumbnail?v=' + s.coverV + '" />' + placeholder('cbz');
    }
    return placeholder(s.coverFormat || 'cbz');
  }
  function progressPct(p, pageCount) {
    if (!p) return 0;
    if (p.completed) return 100;
    return pageCount ? Math.max(2, Math.round(p.page / pageCount * 100)) : 0;
  }

  // "3 books · 2 versions", "One-shot", or "3 books · Colored" for a single non-base version
  function editionLabel(e) { return t('edition.' + (e || 'base')); }
  // A version's name as a colored tag (Regular plain); plain for inside a tab
  function editionTag(e, inTab) {
    e = e || 'base';
    return e === 'base' ? esc(editionLabel(e)) : '<span class="edition-tag edition-tag--' + esc(e) + (inTab ? ' edition-tag--tab' : '') + '">' + esc(editionLabel(e)) + '</span>';
  }
  // Kinds of works the metadata providers recognize
  var WORK_TYPES = ['manga', 'manhwa', 'manhua', 'webcomic', 'comic', 'novel', 'book', 'other'];
  function cardSubtitle(s) {
    var main = s.oneshot ? t('lib.oneshot') : count(s.booksCount, 'lib.bookCount1', 'lib.booksCount');
    if (s.editions && s.editions.length > 1) return main + ' · ' + t('lib.versions', { count: s.editions.length });
    if (s.edition && s.edition !== 'base') return main + ' · ' + editionLabel(s.edition);
    return main;
  }

  function seriesCard(s, opts) {
    opts = opts || {};
    var unread = s.booksCount - s.booksRead;
    var badge = s.booksCount && s.booksRead === s.booksCount
      ? '<span class="cover__badge cover__badge--done">' + icon('check') + '</span>'
      : (unread > 0 && s.booksRead + s.booksInProgress > 0 ? '<span class="cover__badge">' + unread + '</span>' : '');
    // One-shots open their work page too, like any other work
    var href = '#series/' + s.id;
    if (s.oneshot) badge = s.booksRead ? '<span class="cover__badge cover__badge--done">' + icon('check') + '</span>' : '';
    return '<div class="media-card">' +
      '<a class="media-card__link" href="' + href + '">' +
        '<div class="cover">' + seriesCoverHtml(s) + badge + '</div>' +
        '<div class="media-card__title" title="' + esc(s.workTitle || s.title) + '">' + esc(s.workTitle || s.title) + '</div>' +
        '<div class="media-card__sub">' + esc(cardSubtitle(s)) + '</div>' +
      '</a>' +
      (opts.remove ? '<button class="media-card__remove icon-btn icon-btn--sm" data-lib="' + opts.remove + '" data-id="' + s.id + '" data-icon="close" title="' + esc(t('coll.remove')) + '" aria-label="' + esc(t('coll.remove')) + '"></button>' : '') +
    '</div>';
  }

  function bookCard(b, opts) {
    opts = opts || {};
    var pct = progressPct(b.progress, b.pageCount);
    var href = opts.read ? '#read/' + b.id + (opts.readlist ? '?readlist=' + opts.readlist : '') : '#book/' + b.id;
    var sub = opts.showSeries ? (b.oneshot ? t('lib.oneshot') : b.seriesTitle) : (b.pageCount ? t('book.pages', { count: b.pageCount }) : b.format.toUpperCase());
    return '<div class="media-card">' +
      '<a class="media-card__link" href="' + href + '">' +
        '<div class="cover">' + bookCoverHtml(b) +
          (b.progress && b.progress.completed ? '<span class="cover__badge cover__badge--done">' + icon('check') + '</span>' : '') +
          (opts.index ? '<span class="cover__index">' + opts.index + '</span>' : '') +
          (pct && pct < 100 ? '<div class="cover__progress"><span style="width:' + pct + '%"></span></div>' : '') +
          (b.error ? '<span class="cover__error" title="' + esc(b.error) + '">!</span>' : '') +
        '</div>' +
        '<div class="media-card__title" title="' + esc(b.title) + '">' +
          (opts.showSeries ? '' : '<span class="media-card__num">' + esc(b.number) + '</span> ') + esc(b.title) + '</div>' +
        '<div class="media-card__sub">' + esc(sub) + '</div>' +
      '</a>' +
      (opts.controls || '') +
    '</div>';
  }

  function shelf(titleKey, cards, moreHref) {
    if (!cards.length) return '';
    return '<section class="shelf"><div class="shelf__head"><h2 class="shelf__title">' + esc(t(titleKey)) + '</h2>' +
      (moreHref ? '<a class="btn btn--text" href="' + moreHref + '">' + esc(t('home.seeAll')) + '</a>' : '') + '</div>' +
      '<div class="shelf__row">' + cards.join('') + '</div></section>';
  }
  function grid(cards) { return '<div class="media-grid">' + cards.join('') + '</div>'; }

  // Chapters/books as a list: number, title, pages, progress, release date, and a Read button
  function bookList(books) {
    return '<ol class="book-list">' + books.map(function (b) {
      var p = b.progress, pct = progressPct(p, b.pageCount);
      var state = p ? (p.completed ? t('book.progressRead') : t('book.progressAt', { page: p.page, total: b.pageCount || '?' })) : t('book.unread');
      var readHref = '#read/' + b.id + (p && p.completed ? '?page=1' : '');
      return '<li class="book-row' + (p && p.completed ? ' is-read' : '') + '">' +
        '<a class="book-row__main" href="#book/' + b.id + '">' +
          '<span class="book-row__num">' + esc(b.number) + '</span>' +
          '<span class="book-row__text"><span class="book-row__title">' + esc(b.title) + '</span>' +
            '<span class="book-row__sub">' + esc([b.pageCount ? t('book.pages', { count: b.pageCount }) : b.format.toUpperCase(), b.releaseDate].filter(Boolean).join(' · ')) + '</span></span>' +
          '<span class="book-row__state">' + (p && p.completed ? icon('check') : '') + '<span>' + esc(state) + '</span>' +
            (pct && pct < 100 ? '<span class="book-row__bar"><span style="width:' + pct + '%"></span></span>' : '') + '</span>' +
          (b.error ? '<span class="cover__error" title="' + esc(b.error) + '">!</span>' : '') +
        '</a>' +
        (!b.error ? '<a class="icon-btn book-row__read" href="' + readHref + '" title="' + esc(t('book.read')) + '" aria-label="' + esc(t('book.read')) + ' ' + esc(b.title) + '" data-icon="play"></a>' : '') +
      '</li>';
    }).join('') + '</ol>';
  }

  // A one-shot's pages as tiles: each opens the reader at that page
  function pageGrid(b) {
    var p = b.progress;
    var tiles = [];
    for (var n = 1; n <= b.pageCount; n++) {
      var cur = p && !p.completed && p.page === n;
      tiles.push('<a class="page-tile' + (cur ? ' is-current' : '') + '" href="#read/' + b.id + '?page=' + n + '" title="' + esc(t('book.progressAt', { page: n, total: b.pageCount })) + '">' +
        '<img loading="lazy" decoding="async" alt="" src="/api/books/' + b.id + '/pages/' + n + '?v=' + b.v + '" />' +
        '<span class="page-tile__num">' + n + '</span></a>');
    }
    return '<div class="page-grid">' + tiles.join('') + '</div>';
  }
  function backLink(href, label) {
    return '<a class="back-link" href="' + href + '">' + icon('arrow_back') + '<span>' + esc(label) + '</span></a>';
  }

  /* ================= HOME ================= */
  var home = {
    title: function () { return t('nav.home'); },
    render: function () {
      var h = cache.home;
      var html = '<h1 class="page-title">' + esc(t('nav.home')) + '</h1>';
      if (h && h.error) return html + errorBanner(h.error);
      if (!h) return html + spinner;
      if (!h.libraries) {
        return html + (isAdmin()
          ? emptyState('library', t('home.emptyAdminTitle'), t('home.emptyAdmin'), '<a class="btn btn--primary" href="#manage-libraries">' + icon('add') + esc(t('home.addLibrary')) + '</a>')
          : emptyState('library', t('home.emptyUserTitle'), t('home.emptyUser')));
      }
      if (!h.recentSeries.length) return html + emptyState('library', t('lib.noSeriesTitle'), t('lib.noSeries'));
      return html +
        shelf('home.keepReading', h.keepReading.map(function (b) { return bookCard(b, { showSeries: true, read: true }); })) +
        shelf('home.onDeck', h.onDeck.map(function (b) { return bookCard(b, { showSeries: true, read: true }); })) +
        shelf('home.recentSeries', h.recentSeries.map(function (s) { return seriesCard(s); }), '#library/all?sort=added') +
        shelf('home.recentBooks', h.recentBooks.map(function (b) { return bookCard(b, { showSeries: true }); }));
    },
    enter: function (route) {
      load(route.hash, function () {
        return api('GET', '/api/home').then(function (r) { cache.home = r; }, function (e) { cache.home = { error: e }; throw e; });
      }, function () { return cache.home; });
    }
  };

  /* ================= LIBRARY (series grid) ================= */
  // The library (or 'all'); with ?deleted=1 an administrator sees the hidden works instead (own state)
  function libId(route) { return route.param || 'all'; }
  function libDeleted(route) { return isAdmin() && route.query.get('deleted') === '1'; }
  function libKey(route) { return libId(route) + (libDeleted(route) ? ':deleted' : ''); }

  /* Advanced search: every facet value can be included or excluded.
   *   genre/tag/person (lists; person = a writer, artist, … in any role): the work needs ALL included values and NONE of the excluded ones
   *   type/status/metadata (one value per work): ANY of the included values, none of the excluded
   * plus a year range and an author. In the address: genre=…&genre=…&xgenre=…&yearFrom=…&author=… */
  var MULTI = ['type', 'status', 'genre', 'tag', 'person', 'metadata'];
  function resetCriteria(st) {
    st.inc = {}; st.exc = {};
    MULTI.forEach(function (f) { st.inc[f] = []; st.exc[f] = []; });
    st.yearFrom = ''; st.yearTo = ''; st.author = '';
  }
  function libState(route) {
    var key = libKey(route);
    if (!cache.libs[key]) {
      // Order: from the address (e.g. "See all" on Home), else the library's default order
      var libDef = (A().state.libraries || []).filter(function (x) { return x.id === libId(route); })[0];
      cache.libs[key] = { items: null, total: 0, q: '', sort: route.query.get('sort') || (libDef && libDef.defaultSort) || 'title', read: route.query.get('read') || '', error: null, loading: false, panel: false };
      resetCriteria(cache.libs[key]);
    }
    return cache.libs[key];
  }
  var CRITERIA_KEYS = MULTI.concat(MULTI.map(function (f) { return 'x' + f; }), ['yearFrom', 'yearTo', 'author']);
  // Arriving at a library URL with criteria in it (a genre/tag chip, a bookmark): use them
  function applyRouteFilters(route) {
    var st = libState(route);
    if (st.lastHash === route.hash) return;
    st.lastHash = route.hash;
    if (CRITERIA_KEYS.some(function (k) { return route.query.has(k); })) {
      resetCriteria(st);
      MULTI.forEach(function (f) { st.inc[f] = route.query.getAll(f).filter(Boolean); st.exc[f] = route.query.getAll('x' + f).filter(Boolean); });
      st.yearFrom = route.query.get('yearFrom') || ''; st.yearTo = route.query.get('yearTo') || ''; st.author = route.query.get('author') || '';
      st.q = '';
      // The works on screen were for other criteria: load again (the page cache would show them as they are)
      st.stale = true;
      st.reset = true;
    }
  }
  // { genre: [...], xgenre: [...], yearFrom, … } for the API and the address
  function criteriaParams(st) {
    var p = {};
    MULTI.forEach(function (f) { if (st.inc[f].length) p[f] = st.inc[f]; if (st.exc[f].length) p['x' + f] = st.exc[f]; });
    if (st.yearFrom) p.yearFrom = st.yearFrom;
    if (st.yearTo) p.yearTo = st.yearTo;
    if (st.author) p.author = st.author;
    return p;
  }
  // Query string with repeated keys for lists (genre=a&genre=b)
  function qsMulti(params) {
    var parts = [];
    Object.keys(params).forEach(function (k) {
      [].concat(params[k]).forEach(function (v) { if (v !== '' && v != null) parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v)); });
    });
    return parts.join('&');
  }
  // Keep the address in step with the criteria (shareable, survives reload) without re-entering the page
  function syncFilterUrl(route) {
    var st = libState(route);
    var p = criteriaParams(st);
    if (libDeleted(route)) p.deleted = '1';
    var qs = qsMulti(p);
    var hash = route.hash.split('?')[0] + (qs ? '?' + qs : '');
    st.lastHash = hash;
    history.replaceState(history.state, '', hash); // keep the entry's key (scroll position)
  }
  function activeFilters(st) {
    var n = 0;
    MULTI.forEach(function (f) { n += st.inc[f].length + st.exc[f].length; });
    return n + (st.yearFrom ? 1 : 0) + (st.yearTo ? 1 : 0) + (st.author ? 1 : 0);
  }
  function libraryName(id) {
    if (id === 'all') return t('nav.allLibraries');
    var l = A().state.libraries.filter(function (x) { return x.id === id; })[0];
    return l ? l.name : '';
  }
  // append: the next page ("Load more"). keep: reload as many works as were loaded before (coming back to
  // the page), in pages of up to 200, while the old list stays on screen.
  function fetchSeries(route, append, keep) {
    var st = libState(route);
    var id = libId(route);
    st.loading = true;
    // Only the latest request counts (a slower earlier one must not overwrite it)
    var seq = st.seq = (st.seq || 0) + 1;
    if (!append) showGridLoading(route);
    var params = Object.assign({ library: id === 'all' ? '' : id, q: st.q, sort: st.sort, read: st.read, deleted: libDeleted(route) ? '1' : '' }, criteriaParams(st));
    var page = function (offset, limit) { return api('GET', '/api/series?' + qsMulti(Object.assign({ offset: offset, limit: limit }, params))); };
    var want = append ? PAGE_SIZE : Math.max(PAGE_SIZE, keep || 0);
    var start = append ? st.items.length : 0;
    var got = [];
    var total = 0;
    function more() {
      return page(start + got.length, Math.min(200, want - got.length)).then(function (r) {
        got = got.concat(r.items);
        total = r.total;
        if (got.length < want && got.length + start < total && r.items.length) return more();
      });
    }
    return more().then(function () {
      if (seq !== st.seq) return;
      st.items = append ? st.items.concat(got) : got;
      st.total = total;
      st.error = null;
      st.stale = false;
      st._at = Date.now();
    }, function (e) { if (seq === st.seq) st.error = e; }).then(function () {
      if (seq !== st.seq) return;
      st.loading = false;
      renderLibGrid(route);
    });
  }
  // While works are loading for new criteria/order: a bar over the grid and the old works dimmed
  function showGridLoading(route) {
    var el = $('#lib-grid');
    if (!el || location.hash.split('?')[0] !== route.hash.split('?')[0]) return;
    el.classList.add('is-loading');
    el.setAttribute('aria-busy', 'true');
    if (!$('.grid-loading', el)) el.insertAdjacentHTML('afterbegin', '<div class="grid-loading" role="status"><span class="spinner spinner--sm"></span>' + esc(t('lib.updating')) + '</div>');
  }
  function renderLibGrid(route) {
    var el = $('#lib-grid');
    if (!el || location.hash.split('?')[0] !== route.hash.split('?')[0]) return;
    var st = libState(route);
    var html;
    if (st.error) html = errorBanner(st.error);
    else if (!st.items) html = spinner;
    else if (!st.items.length) html = emptyState('library', '', st.q || st.read || activeFilters(st) ? t('lib.noMatch') : t('lib.noSeries'));
    else {
      html = '<p class="muted small grid-count">' + esc(count(st.total, 'lib.seriesCount1', 'lib.seriesCount')) + '</p>' +
        grid(st.items.map(function (s) { return seriesCard(s); })) +
        (st.items.length < st.total ? '<div class="load-more"><button class="btn btn--outline btn--pill" data-lib="more-series"' + (st.loading ? ' disabled' : '') + '>' + esc(t('lib.loadMore')) + '</button></div>' : '');
    }
    el.innerHTML = html;
    el.classList.toggle('is-loading', Boolean(st.loading && st.items));
    if (st.loading && st.items) el.insertAdjacentHTML('afterbegin', '<div class="grid-loading" role="status"><span class="spinner spinner--sm"></span>' + esc(t('lib.updating')) + '</div>');
    el.setAttribute('aria-busy', st.loading ? 'true' : 'false');
    renderIcons(el);
    markSelection();
    A().restoreScroll(); // coming back: scroll to where the user was once the works are on screen
  }
  /* ---- Selecting works to merge (Library page and the external catalog, administrators) ----
   * "Select" turns the grid's cards into checkboxes; a bar at the bottom counts them and has Merge…:
   *   library works → File management → Merge, with them in "Merge works by hand" (choose the one to keep there)
   *   catalog works → which one is the main entry, then merged at once */
  var sel = { scope: null, items: {} };
  function selScope() { var r = A().parseRoute(); return r.name === 'library' && !libDeleted(r) ? 'lib' : r.name === 'catalog' && !r.param ? 'cat' : null; }
  function selButton(scope) {
    var on = sel.scope === scope;
    return '<button type="button" class="btn ' + (on ? 'btn--primary' : 'btn--outline') + ' btn--small" data-lib="sel-toggle" data-scope="' + scope + '" aria-pressed="' + on + '" title="' + esc(t('sel.help')) + '">' + icon('done_all') + esc(t(on ? 'sel.done' : 'sel.select')) + '</button>';
  }
  // A card's (or list row's) work: its id (library) or catalog key, from its link
  function selIdOf(card) {
    var a = card.matches('a') ? card : $('a[href]', card);
    var href = a ? a.getAttribute('href') || '' : '';
    var m = /^#series\/([^?]+)/.exec(href) || /[?&]key=([^&]+)/.exec(href);
    return m ? decodeURIComponent(m[1]) : null;
  }
  var SEL_CARDS = '#lib-grid .media-card, #cat-grid .cat-card, #cat-grid .cat-row';
  function markSelection() {
    var on = Boolean(sel.scope && sel.scope === selScope());
    $$('#lib-grid, #cat-grid').forEach(function (g) { g.classList.toggle('is-selecting', on); });
    $$(SEL_CARDS).forEach(function (c) {
      var id = selIdOf(c), picked = on && id && Boolean(sel.items[id]);
      c.classList.toggle('is-selected', picked);
      var mark = $('.sel-check', c);
      if (on && !mark) { c.insertAdjacentHTML('afterbegin', '<span class="sel-check" aria-hidden="true">' + icon('check') + '</span>'); renderIcons(c); }
      if (!on && mark) mark.remove();
    });
    drawSelectBar();
  }
  // A floating Select button: once the toolbar's Select is scrolled out of sight, selecting can start from anywhere
  // on the page (Catalog and Library pages, administrators; hidden while selecting — the bar is there then)
  function drawSelFab() {
    var fab = $('#sel-fab');
    var scope = selScope();
    var tb = scope ? $('#content [data-lib="sel-toggle"][data-scope="' + scope + '"]') : null;
    var show = Boolean(tb && sel.scope !== scope && tb.getBoundingClientRect().bottom < 56);
    if (!show) { if (fab) fab.hidden = true; return; }
    if (!fab) { document.body.insertAdjacentHTML('beforeend', '<button type="button" class="btn btn--primary sel-fab" id="sel-fab" data-lib="sel-start"></button>'); fab = $('#sel-fab'); }
    var lang = (A().state && A().state.lang) || '';
    if (fab.dataset.scope !== scope || fab.dataset.lang !== lang) {
      fab.dataset.scope = scope; fab.dataset.lang = lang;
      fab.innerHTML = icon('done_all') + '<span>' + esc(t('sel.select')) + '</span>';
      fab.title = t('sel.help');
      renderIcons(fab);
    }
    fab.hidden = false;
  }
  var selFabFrame = 0;
  function drawSelFabSoon() { if (!selFabFrame) selFabFrame = requestAnimationFrame(function () { selFabFrame = 0; drawSelFab(); }); }
  function drawSelectBar() {
    var bar = $('#select-bar');
    var on = Boolean(sel.scope && sel.scope === selScope());
    drawSelFab();
    if (!on) { if (bar) bar.hidden = true; return; }
    if (!bar) { document.body.insertAdjacentHTML('beforeend', '<div class="select-bar" id="select-bar" role="region"></div>'); bar = $('#select-bar'); }
    var n = Object.keys(sel.items).length;
    bar.setAttribute('aria-label', t('sel.title'));
    bar.innerHTML = '<span class="select-bar__count">' + esc(t('sel.count', { count: n })) + '</span>' +
      '<button type="button" class="btn btn--text btn--small" data-lib="sel-all">' + esc(t('sel.all')) + '</button>' +
      (n ? '<button type="button" class="btn btn--text btn--small" data-lib="sel-clear">' + esc(t('sel.clear')) + '</button>' : '') +
      '<span class="select-bar__gap"></span>' +
      '<button type="button" class="btn btn--primary btn--small" data-lib="sel-merge"' + (n < 2 ? ' disabled title="' + esc(t('sel.pickTwo')) + '"' : '') + '>' + icon('collections') + esc(t('sel.merge')) + '</button>' +
      '<button type="button" class="btn btn--outline btn--small" data-lib="sel-toggle" data-scope="' + sel.scope + '">' + esc(t('sel.done')) + '</button>';
    bar.hidden = false;
    renderIcons(bar);
  }
  function selToggle(scope) {
    sel = sel.scope === scope ? { scope: null, items: {} } : { scope: scope, items: {} };
    $$('[data-lib="sel-toggle"]:not(#select-bar *)').forEach(function (b) { b.outerHTML = selButton(b.dataset.scope); });
    renderIcons($('#content'));
    markSelection();
  }
  function selPick(card) {
    var id = selIdOf(card);
    if (!id) return;
    if (sel.items[id]) delete sel.items[id];
    else if (sel.scope === 'cat') { var it = (catState().items || []).filter(function (x) { return x.key === id; })[0]; if (it) sel.items[id] = it; }
    else sel.items[id] = { id: id, title: ($('.media-card__title', card) || card).textContent.trim() };
    markSelection();
  }
  function selMerge() {
    var keys = Object.keys(sel.items);
    if (keys.length < 2) return;
    if (sel.scope === 'lib') {
      // To File management → Merge, the works in "Merge works by hand" (the one to keep chosen there)
      return api('GET', '/api/files/works?' + Store.qs({ ids: keys.join(',') })).then(function (r) {
        var ms = mergeState();
        ms.manual = r.works;
        var keep = r.works.filter(function (w) { return !w.oneshot; }).sort(function (a, b) { return b.books - a.books; })[0];
        ms.manualTarget = keep ? keep.id : null; ms.q = ''; ms.found = null;
        sel = { scope: null, items: {} }; drawSelectBar();
        location.hash = '#files/merge';
        A().toast(t('sel.toMerge', { count: r.works.length }));
      }, function (e) { A().toast(A().errMsg(e)); });
    }
    // Catalog: which one is the main entry (its title, cover and metadata), then merged
    var items = keys.map(function (k) { return sel.items[k]; });
    openForm({
      title: t('sel.mergeTitle', { count: items.length }), submitLabel: t('sel.merge'),
      fields: [{ type: 'select', name: 'primary', label: t('cat.primary'), value: items[0].key, help: t('sel.primaryHelp'),
        options: items.map(function (it) { return { value: it.key, label: it.title + ' — ' + it.sources.map(function (s) { return s.name; }).join(', ') }; }) }],
      note: t('sel.catNote'),
      onSubmit: function (v) {
        var main = items.filter(function (it) { return it.key === v.primary; })[0] || items[0];
        // The dialog closes at once; the works being merged stay where they are, locked, until the merged work
        // takes the place of the first of them (the rest of the list stays as it is, no reload)
        sel = { scope: null, items: {} };
        $$('[data-lib="sel-toggle"]:not(#select-bar *)').forEach(function (b) { b.outerHTML = selButton(b.dataset.scope); });
        renderIcons($('#content'));
        markSelection();
        catMergeInPlace(items, main);
        return Promise.resolve();
      }
    });
  }
  // Catalog works being merged (keys of the listed items): locked (no click, no selecting) until it's done
  var catMerging = {};
  function catCardsOf(key) { return $$('#cat-grid .cat-card, #cat-grid .cat-row').filter(function (c) { return selIdOf(c) === key; }); }
  function lockCatCards() {
    $$('#cat-grid .cat-card, #cat-grid .cat-row').forEach(function (c) {
      var on = Boolean(catMerging[selIdOf(c)]);
      c.classList.toggle('is-merging', on);
      if (on) c.setAttribute('aria-busy', 'true'); else c.removeAttribute('aria-busy');
      if (on && !$('.merge-lock', c)) c.insertAdjacentHTML('beforeend', '<span class="merge-lock" role="status"><span class="spinner"></span><span>' + esc(t('sel.merging')) + '</span></span>');
      if (!on) { var l = $('.merge-lock', c); if (l) l.remove(); }
    });
  }
  function catMergeInPlace(items, main) {
    var st = catState();
    var keys = items.map(function (it) { return it.key; });
    var all = [];
    items.forEach(function (it) { it.sources.forEach(function (s) { if (all.indexOf(s.key) === -1) all.push(s.key); }); });
    keys.forEach(function (k) { catMerging[k] = true; });
    lockCatCards();
    var unlock = function () { keys.forEach(function (k) { delete catMerging[k]; }); lockCatCards(); };
    // (the title shown for the main work is kept as the merged work's)
    return api('POST', '/api/catalog/merge', { keys: all, primary: main.primaryKey || main.sources[0].key, title: main.title }).then(function (r) {
      unlock();
      cache.catMerge = null; // (merge suggestions and saved merges: asked again when opened)
      var merged = r.item;
      if (!merged || !st.items) { A().toast(t('sel.merged', { count: items.length })); if (st.items) fetchCatalog(); return; }
      // Absorbed: the merged works, and any other listed work now part of the result (a group it joined, a version)
      var srcKeys = {};
      merged.sources.forEach(function (s) { srcKeys[s.key] = true; });
      (merged.versions || []).forEach(function (v) { srcKeys[v.key] = true; });
      var gone = function (it) { return keys.indexOf(it.key) !== -1 || it.key === merged.key || it.sources.some(function (s) { return srcKeys[s.key]; }); };
      var first = -1, removed = 0;
      var next = [];
      st.items.forEach(function (it, i) {
        if (!gone(it)) { next.push(it); return; }
        var isFirst = first === -1;
        if (isFirst) { first = i; next.push(merged); } else removed++;
        // (on screen: the first one becomes the merged work, the others leave; the rest move up into their places)
        catCardsOf(it.key).forEach(function (c, j) {
          if (isFirst && j === 0) c.outerHTML = st.view === 'list' ? catalogRow(merged) : catalogCard(merged);
          else c.remove();
        });
      });
      st.items = next;
      st.total = Math.max(next.length, st.total - removed);
      var cnt = $('#cat-grid .grid-count');
      if (cnt) cnt.textContent = t('cat.count', { count: st.total });
      var grid = $('#cat-grid');
      if (grid) { renderIcons(grid); markSelection(); lockCatCards(); }
      A().toast(t('sel.merged', { count: items.length }));
    }, function (e) {
      unlock();
      A().toast(A().errMsg(e));
    });
  }
  // Clicks on cards while selecting pick them (and don't open them); leaving the page ends selecting
  var selBound = false;
  function bindSelection() {
    if (selBound) return;
    selBound = true;
    document.addEventListener('click', function (e) {
      if (!sel.scope || sel.scope !== selScope()) return;
      var card = e.target.closest && e.target.closest(SEL_CARDS);
      if (!card) return;
      e.preventDefault(); e.stopPropagation();
      if (card.classList.contains('is-merging')) return; // (being merged: locked)
      selPick(card);
    }, true);
    window.addEventListener('hashchange', function () { if (sel.scope && sel.scope !== selScope()) { sel = { scope: null, items: {} }; } drawSelectBar(); drawSelFabSoon(); });
    window.addEventListener('scroll', drawSelFabSoon, { passive: true });
    window.addEventListener('resize', drawSelFabSoon);
  }

  var filterTimer;
  var library = {
    title: function (route) { return (libDeleted(route) ? t('del.hiddenTitle') + ' · ' : '') + libraryName(libId(route)); },
    render: function (route) {
      var key = libId(route);
      applyRouteFilters(route);
      var st = libState(route);
      var lib = A().state.libraries.filter(function (x) { return x.id === key; })[0];
      if (key !== 'all' && !lib && A().state.libraries.length) return emptyState('library', t('lib.notFound'), '');
      var opt = function (v, k, cur) { return '<option value="' + v + '"' + (v === cur ? ' selected' : '') + '>' + esc(t(k)) + '</option>'; };
      var deleted = libDeleted(route);
      var hiddenCount = lib && lib.hiddenCount;
      return (deleted ? backLink('#library/' + key, libraryName(key)) : '') +
        '<div class="page-head"><h1 class="page-title">' + esc(deleted ? t('del.hiddenTitle') : libraryName(key)) + '</h1>' +
          (isAdmin() && lib && !deleted ? '<button class="btn btn--outline btn--pill" data-lib="scan-library" data-id="' + key + '"' + (lib.scanning ? ' disabled' : '') + '>' + icon('sync') + esc(t(lib.scanning ? 'lib.scanning' : 'lib.scan')) + '</button>' : '') +
          (isAdmin() && hiddenCount && !deleted ? '<a class="btn btn--text" href="#library/' + key + '?deleted=1">' + icon('delete') + esc(t('del.hiddenLink', { count: hiddenCount })) + '</a>' : '') +
        '</div>' +
        (deleted ? '<p class="page-lead">' + esc(t('del.hiddenIntro')) + '</p>' : '') +
        '<div class="toolbar">' +
          '<label class="search-field">' + icon('search') +
            '<input type="search" id="lib-filter" placeholder="' + esc(t('lib.filterPlaceholder')) + '" value="' + esc(st.q) + '" /></label>' +
          '<div class="toolbar__group">' +
            '<select class="select select--compact" id="lib-sort" aria-label="' + esc(t('lib.sort')) + '">' +
              opt('title', 'lib.sortTitle', st.sort) + opt('added', 'lib.sortAdded', st.sort) + opt('updated', 'lib.sortUpdated', st.sort) + opt('rating', 'lib.sortRating', st.sort) + '</select>' +
            '<select class="select select--compact" id="lib-read" aria-label="' + esc(t('lib.read')) + '">' +
              opt('', 'lib.readAll', st.read) + opt('unread', 'lib.readUnread', st.read) + opt('inProgress', 'lib.readInProgress', st.read) + opt('read', 'lib.readRead', st.read) + '</select>' +
            (isAdmin() && !deleted ? selButton('lib') : '') +
          '</div>' +
        '</div>' +
        '<div id="lib-filters">' + filtersHtml(route) + '</div>' +
        '<div id="lib-grid"></div>';
    },
    mount: function (el, route) {
      renderLibGrid(route);
      var st = libState(route);
      $('#lib-filter', el).addEventListener('input', function (e) {
        st.q = e.target.value;
        clearTimeout(filterTimer);
        filterTimer = setTimeout(function () { fetchSeries(route); }, 250);
      });
      $('#lib-sort', el).addEventListener('change', function (e) { st.sort = e.target.value; fetchSeries(route); });
      $('#lib-read', el).addEventListener('change', function (e) { st.read = e.target.value; fetchSeries(route); });
      var box = $('#lib-filters', el);
      var changed = function (refetchNow) {
        syncFilterUrl(route);
        refreshFilters(route);
        clearTimeout(filterTimer);
        if (refetchNow) fetchSeries(route); else filterTimer = setTimeout(function () { fetchSeries(route); }, 350);
      };
      box.addEventListener('click', function (e) {
        var b;
        if ((b = e.target.closest('[data-adv-toggle]'))) { st.panel = !st.panel; return refreshFilters(route); }
        if ((b = e.target.closest('[data-filter-clear]'))) { resetCriteria(st); return changed(true); }
        if ((b = e.target.closest('[data-adv]'))) {
          // Each click: neutral → include → exclude → neutral
          var f = b.dataset.adv, v = b.dataset.value;
          var inI = st.inc[f].indexOf(v), inX = st.exc[f].indexOf(v);
          if (inI !== -1) { st.inc[f].splice(inI, 1); st.exc[f].push(v); }
          else if (inX !== -1) st.exc[f].splice(inX, 1);
          else st.inc[f].push(v);
          return changed(true);
        }
        if ((b = e.target.closest('[data-crit-remove]'))) {
          var parts = b.dataset.critRemove.split('|'), which = parts[0], ff = parts[1], val = parts.slice(2).join('|');
          if (which === 'inc' || which === 'exc') st[which][ff] = st[which][ff].filter(function (x) { return x !== val; });
          else st[ff] = '';
          return changed(true);
        }
      });
      box.addEventListener('input', function (e) {
        var t2 = e.target;
        if (t2.dataset.advSearch) {
          // Find any genre, tag or person (not only the ones listed): asked to the Search cache; the chips shown
          // narrow at once while the answer comes
          var f = t2.dataset.advSearch, term = t2.value.trim(), lower = term.toLowerCase();
          $$('[data-adv="' + f + '"]', box).forEach(function (c) { c.hidden = lower && c.dataset.value.toLowerCase().indexOf(lower) === -1; });
          clearTimeout(advTermTimer);
          if (!term) return;
          advTermTimer = setTimeout(function () {
            var lib = libId(route);
            api('GET', '/api/search/terms?' + Store.qs({ field: f, q: term, library: lib === 'all' ? '' : lib, limit: 60 })).then(function (r) {
              var holder = $('[data-adv-chips="' + f + '"]', box);
              if (!holder || t2.value.trim() !== term) return;
              var chosen = st.inc[f].concat(st.exc[f]);
              var list = chosen.filter(function (v) { return !r.terms.some(function (x) { return x.name === v; }); }).map(function (v) { return { name: v, count: 0 }; }).concat(r.terms);
              holder.innerHTML = list.length ? list.map(function (x) { return advChip(st, f, x.name, x.name, x.count); }).join('') : '<span class="muted small">' + esc(t('lib.noMatch')) + '</span>';
            }, function () { /* the chips narrowed above stay */ });
          }, 200);
          return;
        }
        if (t2.dataset.advField) {
          st[t2.dataset.advField] = t2.value.trim();
          syncFilterUrl(route);
          clearTimeout(filterTimer);
          filterTimer = setTimeout(function () { refreshChips(route); fetchSeries(route); }, 400);
        }
      });
    },
    enter: function (route) {
      // Coming back: the works loaded before stay on screen and are reloaded (as many as were loaded)
      var st = libState(route);
      // Fresh from a moment ago and nothing changed: show it as is (page cache)
      if (st.items && !st.stale && !st.error && st._at && Date.now() - st._at < FRESH_MS) { renderLibGrid(route); }
      else {
        // New criteria from the address: start from the first page, not as many works as before
        var keep = st.reset ? 0 : st.items ? st.items.length : 0;
        st.reset = false;
        renderLibGrid(route);
        fetchSeries(route, false, keep);
      }
      // What the search can offer (genres, tags, … with counts) for this library
      var id = libId(route);
      if (isFresh(cache.facets[id])) return;
      api('GET', '/api/series/facets?' + Store.qs({ library: id === 'all' ? '' : id })).then(function (r) {
        cache.facets[id] = stamp(r);
        refreshFilters(route);
      }, function () { /* the search keeps its fixed options */ });
    }
  };
  function refreshFilters(route) {
    var el = $('#lib-filters');
    if (!el || location.hash.split('?')[0] !== route.hash.split('?')[0]) return;
    var focus = document.activeElement && el.contains(document.activeElement) ? document.activeElement.dataset : null;
    el.innerHTML = filtersHtml(route);
    renderIcons(el);
    // Keep typing in a search/year/author box after the panel re-renders
    if (focus && (focus.advSearch || focus.advField)) {
      var again = el.querySelector(focus.advSearch ? '[data-adv-search="' + focus.advSearch + '"]' : '[data-adv-field="' + focus.advField + '"]');
      if (again) { again.focus(); var v = again.value; again.value = ''; again.value = v; }
    }
  }
  function refreshChips(route) {
    var el = $('#lib-active');
    if (el) { el.outerHTML = activeChipsHtml(route); renderIcons($('#lib-filters')); }
  }
  // The chosen criteria as removable chips ("+ Action", "− Gore", "1990–2000", "Author: Oda")
  function activeChipsHtml(route) {
    var st = libState(route);
    var label = function (f, v) {
      return f === 'type' ? t('type.' + v) : f === 'status' ? t('series.status.' + v) : f === 'metadata' ? t('filter.metadata.' + v) : v;
    };
    var chips = [];
    MULTI.forEach(function (f) {
      st.inc[f].forEach(function (v) { chips.push(['inc', f, v, '+ ' + t('filter.' + f) + ': ' + label(f, v)]); });
      st.exc[f].forEach(function (v) { chips.push(['exc', f, v, '− ' + t('filter.' + f) + ': ' + label(f, v)]); });
    });
    if (st.yearFrom || st.yearTo) {
      if (st.yearFrom) chips.push(['val', 'yearFrom', '', t('adv.yearFrom') + ' ' + st.yearFrom]);
      if (st.yearTo) chips.push(['val', 'yearTo', '', t('adv.yearTo') + ' ' + st.yearTo]);
    }
    if (st.author) chips.push(['val', 'author', '', t('adv.author') + ': ' + st.author]);
    return '<div class="adv-active" id="lib-active">' + (chips.length ? chips.map(function (c) {
      return '<button type="button" class="chip chip--crit chip--' + c[0] + '" data-crit-remove="' + esc(c[0] + '|' + c[1] + '|' + c[2]) + '" title="' + esc(t('adv.remove')) + '">' +
        esc(c[3]) + ' ' + icon('close') + '</button>';
    }).join('') + '<button type="button" class="btn btn--text btn--small" data-filter-clear>' + esc(t('filter.clear')) + '</button>' : '') + '</div>';
  }
  // One value in the search panel: click → include → exclude → neither
  var advTermTimer = null;
  function advChip(st, f, v, label, count) {
    var s = st.inc[f].indexOf(v) !== -1 ? 'inc' : st.exc[f].indexOf(v) !== -1 ? 'exc' : '';
    return '<button type="button" class="chip chip--adv' + (s ? ' is-' + s : '') + '" data-adv="' + f + '" data-value="' + esc(v) + '" aria-pressed="' + (s ? 'true' : 'false') + '"' +
      ' title="' + esc(t(s === 'inc' ? 'adv.stateInc' : s === 'exc' ? 'adv.stateExc' : 'adv.stateNone')) + '">' +
      (s === 'inc' ? '+ ' : s === 'exc' ? '− ' : '') + esc(label) + (count ? ' <span class="chip__count">' + count + '</span>' : '') + '</button>';
  }
  // The "Search & filters" button, the active criteria and (when open) the panel with every value
  function filtersHtml(route) {
    var st = libState(route), fc = cache.facets[libId(route)] || null, n = activeFilters(st);
    var stateOf = function (f, v) { return st.inc[f].indexOf(v) !== -1 ? 'inc' : st.exc[f].indexOf(v) !== -1 ? 'exc' : ''; };
    var chip = function (f, v, label, count) { return advChip(st, f, v, label, count); };
    var section = function (f, values, searchable) {
      var chosen = st.inc[f].concat(st.exc[f]);
      // Keep chosen values visible even if the counts don't list them
      chosen.forEach(function (v) { if (!values.some(function (x) { return x.value === v; })) values.unshift({ value: v, label: v, count: 0 }); });
      if (!values.length) return '';
      return '<div class="adv-section"><div class="adv-section__head"><span class="adv-section__title">' + esc(t('filter.' + f)) + '</span>' +
          (searchable ? '<input type="search" class="adv-section__find" data-adv-search="' + f + '" placeholder="' + esc(t('adv.find')) + '" aria-label="' + esc(t('adv.find')) + ' ' + esc(t('filter.' + f)) + '" />' : '') +
        '</div><div class="adv-chips" data-adv-chips="' + f + '">' + values.map(function (x) { return chip(f, x.value, x.label, x.count); }).join('') + '</div></div>';
    };
    var map = function (obj, labeler, order) {
      return (order || Object.keys(obj || {})).filter(function (k) { return !fc || (obj && obj[k]); }).map(function (k) { return { value: k, label: labeler(k), count: obj ? obj[k] || 0 : 0 }; });
    };
    var named = function (list) { return (list || []).map(function (x) { return { value: x.name, label: x.name, count: x.count }; }); };
    var panel = st.panel ? '<div class="adv-panel" id="lib-adv">' +
        '<p class="muted small adv-help">' + esc(t('adv.help')) + '</p>' +
        section('type', map(fc && fc.types, function (k) { return t('type.' + k); }, WORK_TYPES.concat(['unknown']))) +
        section('status', map(fc && fc.statuses, function (k) { return t('series.status.' + k); }, ['ongoing', 'ended', 'hiatus', 'abandoned', 'unknown'])) +
        section('genre', named(fc && fc.genres), true) +
        section('tag', named(fc && fc.tags), true) +
        section('person', named(fc && fc.people), true) +
        section('metadata', map(fc && fc.metadata, function (k) { return t('filter.metadata.' + k); }, ['matched', 'unmatched', 'none'])) +
        '<div class="adv-section adv-fields">' +
          '<label class="adv-field"><span>' + esc(t('adv.yearFrom')) + '</span><input type="number" inputmode="numeric" min="1000" max="9999" data-adv-field="yearFrom" value="' + esc(st.yearFrom) + '" class="input--short" /></label>' +
          '<label class="adv-field"><span>' + esc(t('adv.yearTo')) + '</span><input type="number" inputmode="numeric" min="1000" max="9999" data-adv-field="yearTo" value="' + esc(st.yearTo) + '" class="input--short" /></label>' +
          '<label class="adv-field adv-field--grow"><span>' + esc(t('adv.author')) + '</span><input type="search" data-adv-field="author" value="' + esc(st.author) + '" placeholder="' + esc(t('adv.authorPlaceholder')) + '" /></label>' +
        '</div>' +
      '</div>' : '';
    return '<div class="toolbar toolbar--filters">' +
        '<button type="button" class="btn btn--outline btn--pill' + (st.panel ? ' is-active' : '') + '" data-adv-toggle aria-expanded="' + (st.panel ? 'true' : 'false') + '" aria-controls="lib-adv">' +
          icon('tune') + esc(t('adv.button')) + (n ? ' <span class="badge badge--primary">' + n + '</span>' : '') + '</button>' +
        activeChipsHtml(route) +
      '</div>' + panel;
  }

  /* ================= SERIES ================= */
  function nextToRead(books) {
    var inProgress = books.filter(function (b) { return b.progress && !b.progress.completed; })[0];
    if (inProgress) return { book: inProgress, key: 'series.continue' };
    var unread = books.filter(function (b) { return !b.progress; })[0];
    if (unread) return { book: unread, key: books.some(function (b) { return b.progress; }) ? 'series.continue' : 'series.read' };
    return books.length ? { book: books[0], key: 'series.readAgain', fromStart: true } : null;
  }
  function chips(list, cls) {
    return list.length ? '<div class="chips">' + list.map(function (x) { return '<span class="chip ' + (cls || '') + '">' + x + '</span>'; }).join('') + '</div>' : '';
  }
  // Genre/tag chips that open the work's library filtered by that value
  function filterChips(s, kind, values, cls) {
    if (!values.length) return '';
    return '<div class="chips" aria-label="' + esc(t(kind === 'genre' ? 'filter.genre' : 'filter.tag')) + '">' + values.map(function (v) {
      return '<a class="chip chip--filter ' + cls + '" href="#library/' + s.libraryId + '?' + kind + '=' + encodeURIComponent(v) + '">' + esc(v) + '</a>';
    }).join('') + '</div>';
  }

  // The chapters/books of a work: a one-shot shows its pages; otherwise tiles or a list (work setting,
  // else the library default)
  function booksSection(s, books) {
    if (!books.length) return '<h2 class="section-title">' + esc(t('series.books')) + '</h2>' + emptyState('book', '', t('lib.noBooks'));
    var only = books[0];
    if (s.oneshot && books.length === 1 && only.format === 'cbz' && only.pageCount && !only.error) {
      return '<h2 class="section-title">' + esc(t('series.pages', { count: only.pageCount })) + '</h2>' + pageGrid(only);
    }
    var list = s.bookLayout === 'list';
    // Order: the reader's own choice for this work (this browser), else the work's/library's default
    var order = bookOrderFor(s);
    var shown = order === 'desc' ? books.slice().reverse() : books;
    return '<div class="section-head"><h2 class="section-title">' + esc(t('series.books')) + '</h2>' +
        '<button class="btn btn--text btn--small" data-lib="book-order" data-id="' + s.id + '" title="' + esc(t('order.toggle')) + '">' +
          icon(order === 'desc' ? 'arrow_upward' : 'arrow_downward') + esc(t(order === 'desc' ? 'order.desc' : 'order.asc')) + '</button></div>' +
      (list ? bookList(shown) : grid(shown.map(function (b) { return bookCard(b); })));
  }
  function bookOrderFor(s) {
    var own = null;
    try { own = localStorage.getItem('thoth.order.' + s.id); } catch (e) { /* no storage */ }
    return own === 'asc' || own === 'desc' ? own : (s.bookOrder || 'asc');
  }

  // Online metadata: links to the sites it came from; admins can refresh, pick the right match or clear it
  var PROVIDER_NAMES = { anilist: 'AniList', mangadex: 'MangaDex', mangaupdates: 'MangaUpdates', kitsu: 'Kitsu', myanimelist: 'MyAnimeList',
    openlibrary: 'Open Library', googlebooks: 'Google Books', comicvine: 'Comic Vine' };
  function providerName(id) {
    if (id === 'catalog') return t('meta.catalogSource'); // (the external catalog: this server's own crawled sites)
    if (PROVIDER_NAMES[id]) return PROVIDER_NAMES[id];
    var p = (providersCache || []).filter(function (x) { return x.id === id; })[0]; // folder sources have their own names
    return p ? p.name : id;
  }
  // People as chips like the tags ("Eiichiro Oda · Writer, Penciller"), one per person; each opens the
  // library filtered by that person (any role). Without a library (s null) they're plain chips.
  function authorsLine(list, s) {
    if (!list || !list.length) return '';
    var byName = [], seen = {};
    list.forEach(function (a) {
      if (!seen[a.name]) { seen[a.name] = { name: a.name, roles: [] }; byName.push(seen[a.name]); }
      if (a.role && seen[a.name].roles.indexOf(a.role) === -1) seen[a.name].roles.push(a.role);
    });
    return '<div class="chips detail__authors" aria-label="' + esc(t('filter.person')) + '">' + byName.slice(0, 12).map(function (a) {
      var inner = icon('person') + '<span>' + esc(a.name) + '</span>' +
        (a.roles.length ? '<span class="chip__role">' + esc(a.roles.map(function (r) { return t('author.' + r); }).join(', ')) + '</span>' : '');
      return s ? '<a class="chip chip--filter chip--person" href="#library/' + s.libraryId + '?person=' + encodeURIComponent(a.name) + '">' + inner + '</a>'
        : '<span class="chip chip--person">' + inner + '</span>';
    }).join('') + '</div>';
  }
  // "https://www.example.org/x" → "example.org"
  function linkHost(url) {
    var m = /^https?:\/\/(?:www\.)?([^/?#:]+)/i.exec(url || '');
    return m ? m[1] : url;
  }
  // cat (administrators): the external catalog's works matched with this one → a link to each one's page
  // unmatched: the catalog's entries said not to be this work ("Not this work"), each with Undo
  function metadataBlock(s, cat, unmatched) {
    var md = s.metadata, loc = s.localSources || [], urls = s.links || [];
    if (!md && !loc.length && !urls.length && !isAdmin()) return '';
    var catLines = (cat || []).map(function (c) {
      var note = t('cat.inCatalogNote', { sites: c.sources.join(', '), count: c.chapters }) + (c.by === 'title' ? ' · ' + t('cat.inCatalogByTitle') : '');
      return '<li>' + icon('travel_explore') + ' <span><a href="#catalog/work?key=' + encodeURIComponent(c.key) + '">' + esc(t('cat.inCatalog', { title: c.title })) + '</a>' +
        ' <span class="muted">· ' + esc(note) + '</span></span>' +
        ' <button type="button" class="btn btn--text btn--small btn--danger" data-lib="cat-unmatch" data-key="' + esc(c.key) + '" data-id="' + esc(c.seriesId || s.id) + '" data-title="' + esc(c.title) + '" title="' + esc(t('cat.unmatchHelp')) + '">' + icon('link_off') + esc(t('cat.unmatch')) + '</button></li>';
    }).concat((unmatched || []).map(function (u) {
      return '<li class="muted">' + icon('link_off') + ' <span>' + esc(t('cat.unmatched', { title: u.title }) + (u.source ? ' (' + u.source + ')' : '')) + '</span>' +
        ' <button type="button" class="btn btn--text btn--small" data-lib="cat-rematch" data-key="' + esc(u.key) + '" data-id="' + esc(u.seriesId || s.id) + '">' + icon('undo') + esc(t('cat.rematch')) + '</button></li>';
    }));
    // One line per source: the folder sources (JSON files), then every link of the work (its pages on the
    // metadata sites it was matched to, links from its JSON files, links added by hand)
    var lines = loc.map(function (l) {
      return '<li>' + icon('description') + ' <span>' + esc(l.name) + (isAdmin() && s.localFile ? ' <span class="muted">· ' + esc(s.localFile) + '</span>' : '') + '</span></li>';
    }).concat(urls.map(function (l) {
      // Only the source's name (a known site, else the page's host), opening the address
      return '<li>' + icon('open_in_new') + ' <a href="' + esc(l.url) + '" target="_blank" rel="noopener noreferrer" title="' + esc(l.url) + '">' +
        esc(l.site ? providerName(l.site) : linkHost(l.url)) + '</a></li>';
    }), catLines);
    var links = lines.length ? '<ul class="meta-links">' + lines.join('') + '</ul>' : '';
    // Ideally one catalog work: several are likely the same work on different sites → open the catalog showing just
    // them (to merge them there if they are)
    var keys = [], seenKeys = {};
    (cat || []).forEach(function (c) { if (!seenKeys[c.key]) { seenKeys[c.key] = true; keys.push(c.key); } });
    if (keys.length > 1) links += '<p class="notice notice--info small meta-several">' + icon('travel_explore') + '<span class="notice__text">' + esc(t('cat.severalMatched', { count: keys.length })) + '</span> ' +
      '<a class="btn btn--text btn--small" href="#catalog?' + Store.qs({ only: keys.join(','), title: s.title || '' }) + '">' + icon('tune') + esc(t('cat.showThem')) + '</a></p>';
    var localLine = loc.length && isAdmin() && s.localCover ? '<p class="muted small">' + esc(t('msrc.withCover')) + '</p>' : '';
    var locked = md && md.locked ? [].concat(md.locked) : [];
    var status = !md ? t('meta.never')
      : md.matched ? t('meta.updated', { time: A().fmtDate(md.fetchedAt) }) + (locked.length ? ' · ' + t('meta.lockedTo', { provider: locked.map(function (l) { return providerName(l.provider); }).join(', ') }) : '') +
          (md.cover ? ' · ' + (md.coverProvider ? t('meta.coverFrom', { provider: providerName(md.coverProvider) }) : t('meta.coverDownloaded')) + (s.coverSource === 'metadata' ? '' : ' (' + t('meta.coverNotShown') + ')') : ' · ' + t('meta.noCover'))
      : t('meta.noMatch', { time: A().fmtDate(md.fetchedAt) });
    return '<div class="detail__in detail__meta-src">' +
      '<span class="muted small">' + esc(t('meta.sources')) + '</span>' + links + localLine +
      (isAdmin() ? '<p class="muted small">' + esc(status) + '</p>' +
        (md && md.errors && md.errors.length ? '<p class="notice notice--error small">' + esc(md.errors.slice(0, 2).join('; ')) + '</p>' : '') +
        '<div class="detail__actions detail__actions--small">' +
          '<button class="btn btn--text" data-lib="meta-refresh" data-id="' + s.id + '">' + icon('sync') + esc(t('meta.refresh')) + '</button>' +
          '<button class="btn btn--text" data-lib="meta-identify" data-id="' + s.id + '">' + icon('search') + esc(t('meta.identify')) + '</button>' +
          (md ? '<button class="btn btn--text btn--danger" data-lib="meta-clear" data-id="' + s.id + '">' + icon('delete') + esc(t('meta.clear')) + '</button>' : '') +
        '</div>' : '') +
    '</div>';
  }

  var series = {
    title: function (route) { var d = cache.series[route.param]; return d && d.series ? d.workTitle || d.series.title : ''; },
    render: function (route) {
      var d = cache.series[route.param];
      if (!d) return spinner;
      if (d.error) return errorBanner(d.error);
      var s = d.series, books = d.books;
      // w: the work's title, metadata and cover, shared by its versions (the main version's); s: this version
      // (its chapters, reading progress, folder)
      var w = d.work || s;
      var next = nextToRead(books);
      var allRead = s.booksCount && s.booksRead === s.booksCount;
      var meta = [
        '<a href="#library/' + s.libraryId + '">' + esc(s.libraryName) + '</a>',
        esc(count(s.booksCount, 'lib.bookCount1', 'lib.booksCount')),
        w.type ? '<span class="badge badge--primary">' + esc(t('type.' + w.type)) + '</span>' : '',
        w.year ? esc(w.year) : '',
        w.status !== 'unknown' ? '<span class="badge">' + esc(t('series.status.' + w.status)) + '</span>' : '',
        w.rating != null ? '<span title="' + esc(t('meta.rating')) + '">★ ' + esc((w.rating / 10).toFixed(1)) + '</span>' : '',
        w.publisher ? esc(w.publisher) : '',
        s.readingDirection !== 'ltr' ? esc(t('series.direction.' + s.readingDirection)) : ''
      ].filter(Boolean);
      var progressLine = s.booksRead || s.booksInProgress
        ? '<p class="muted small">' + esc(t('series.readOf', { read: s.booksRead, total: s.booksCount })) + '</p>' : '';
      // Versions of this work (Regular, Colored, Raw, Uncensored, Animated) as tabs over the chapters: the same
      // work, another chapter list
      var editions = d.editions || [];
      var tabs = editions.length > 1
        ? '<nav class="tabs version-tabs" aria-label="' + esc(t('series.versions')) + '">' + editions.map(function (e) {
            var active = e.id === s.id;
            var done = e.booksCount && e.booksRead === e.booksCount;
            var otherLib = e.libraryId !== s.libraryId ? ' <span class="tab__lib">' + esc(e.libraryName) + '</span>' : '';
            return '<a class="tab' + (active ? ' is-active' : '') + '" href="#series/' + e.id + '"' + (active ? ' aria-current="page"' : '') + '>' +
              editionTag(e.edition, true) + otherLib + '<span class="tab__count">' + (done ? icon('check') : e.booksCount) + '</span></a>';
          }).join('') + '</nav>'
        : '';
      // A hidden (logically deleted) work: only administrators get here; offer to restore it
      var hiddenBanner = s.hidden ? '<div class="banner banner--info"><span>' + esc(t('del.hiddenBanner', { time: A().fmtDate(s.hidden.at), by: s.hidden.by || '' })) + '</span>' +
        '<button class="btn btn--primary" data-lib="series-restore" data-id="' + s.id + '">' + esc(t('del.restore')) + '</button></div>' : '';
      return backLink('#library/' + s.libraryId, s.libraryName) + hiddenBanner +
        '<div class="detail">' +
          // The cover opens full size (click/Enter); a placeholder (no image) doesn't
          (w.coverSource ? '<button type="button" class="detail__cover cover cover--large cover--zoom" data-lib="cover-zoom" data-src="/api/series/' + w.id + '/thumbnail?v=' + w.coverV + '" aria-label="' + esc(t('series.coverZoom')) + '" title="' + esc(t('series.coverZoom')) + '">' + seriesCoverHtml(w) + '</button>'
            : '<div class="detail__cover cover cover--large">' + seriesCoverHtml(w) + '</div>') +
          '<div class="detail__body">' +
            // The version shown: a colored tag after the title (none for Regular)
            '<h1 class="detail__title">' + esc(w.title) + (s.edition !== 'base' ? ' ' + editionTag(s.edition) : '') + '</h1>' +
            '<div class="detail__meta">' + meta.join('<span class="dot">·</span>') + '</div>' +
            authorsLine(w.authors, w) +
            (w.altTitles && w.altTitles.length ? '<p class="muted small detail__alt">' + esc(w.altTitles.slice(0, 4).join(' · ')) + '</p>' : '') +
            progressLine +
            filterChips(w, 'genre', w.genres || [], 'chip--genre') +
            filterChips(w, 'tag', w.tags, '') +
            '<div class="detail__actions">' +
              (next ? '<a class="btn btn--primary" href="#read/' + next.book.id + (next.fromStart ? '?page=1' : '') + '">' + icon('play') + esc(t(next.key)) + '</a>' : '') +
              '<button class="btn btn--outline" data-lib="series-toggle-read" data-id="' + s.id + '" data-done="' + (allRead ? '1' : '') + '">' + icon(allRead ? 'remove_done' : 'done_all') + esc(t(allRead ? 'series.markUnread' : 'series.markRead')) + '</button>' +
              '<button class="btn btn--text" data-lib="series-add-collection" data-id="' + s.id + '">' + icon('collections') + esc(t('series.addToCollection')) + '</button>' +
              (isAdmin() ? '<button class="btn btn--text" data-lib="series-edit" data-id="' + w.id + '">' + icon('edit') + esc(t('series.edit')) + '</button>' +
                (s.hidden ? '' : '<button class="btn btn--text btn--danger" data-lib="series-delete" data-id="' + s.id + '">' + icon('delete') + esc(t('del.button')) + '</button>') : '') +
            '</div>' +
            (w.summary ? '<p class="detail__summary">' + esc(w.summary) + '</p>' : '') +
            metadataBlock(w, d.catalog, d.catalogUnmatched) +
            (d.collections.length ? '<div class="detail__in"><span class="muted small">' + esc(t('series.inCollections')) + '</span>' +
              chips(d.collections.map(function (c) { return '<a href="#collection/' + c.id + '">' + esc(c.name) + '</a>'; }), 'chip--link') + '</div>' : '') +
            (isAdmin() && s.path != null ? '<p class="muted small detail__path">' + icon('folder_open') + esc(s.path || '/') + '</p>' : '') +
          '</div>' +
        '</div>' +
        tabs + booksSection(s, books);
    },
    enter: function (route) {
      var id = route.param;
      load(route.hash, function () {
        return api('GET', '/api/series/' + id).then(function (r) { cache.series[id] = r; }, function (e) { cache.series[id] = { error: e }; throw e; });
      }, function () { return cache.series[id]; }).then(function () {
        // The external catalog's works matched with this one (administrators: the catalog is theirs), asked after
        // the page shows so a large catalog never holds it up
        var d = cache.series[id];
        if (!isAdmin() || !d || d.error) return;
        api('GET', '/api/catalog/in-library?series=' + encodeURIComponent(id)).then(function (r) {
          if (cache.series[id] !== d) return;
          d.catalog = r.works || [];
          d.catalogUnmatched = r.unmatched || [];
          if (d.catalog.length || d.catalogUnmatched.length) A().rerenderIf(route.hash);
        }, function () { /* no catalog: nothing to link */ });
      });
    }
  };

  /* ================= BOOK ================= */
  var book = {
    title: function (route) { var d = cache.book[route.param]; return d && d.book ? d.book.title : ''; },
    render: function (route) {
      var d = cache.book[route.param];
      if (!d) return spinner;
      if (d.error) return errorBanner(d.error);
      var b = d.book, s = d.series, p = b.progress;
      var readHref = '#read/' + b.id;
      var readLabel = p && !p.completed ? t('book.continueAt', { page: p.page }) : t(p && p.completed ? 'series.readAgain' : 'book.read');
      if (p && p.completed) readHref += '?page=1';
      var status = p ? (p.completed ? t('book.progressRead') : t('book.progressAt', { page: p.page, total: b.pageCount || '?' })) : t('book.unread');
      var rows = [
        ['book.format', b.format.toUpperCase()],
        ['book.pagesLabel', b.pageCount ? String(b.pageCount) : t('book.pagesUnknown')],
        ['book.size', fmtSize(b.size)],
        b.releaseDate ? ['book.released', b.releaseDate] : null,
        ['book.status', status],
        isAdmin() && b.path ? ['book.file', b.path] : null,
        b.localSource ? ['msrc.bookSource', b.localSource.name + (isAdmin() && b.localFile ? ' (' + b.localFile + ')' : '')] : null
      ].filter(Boolean);
      var seriesLabel = s ? s.title + (s.edition !== 'base' ? ' (' + editionLabel(s.edition) + ')' : '') : '';
      var back = s ? backLink('#series/' + s.id, seriesLabel) : '';
      return back +
        (b.error ? '<div class="banner banner--error">' + esc(t('book.error', { error: b.error })) + '</div>' : '') +
        '<div class="detail">' +
          '<div class="detail__cover cover cover--large">' + bookCoverHtml(b) +
            (progressPct(p, b.pageCount) && !(p && p.completed) ? '<div class="cover__progress"><span style="width:' + progressPct(p, b.pageCount) + '%"></span></div>' : '') + '</div>' +
          '<div class="detail__body">' +
            '<p class="detail__eyebrow">' + esc(b.oneshot ? t('lib.oneshot') : t('book.number', { number: b.number })) + '</p>' +
            '<h1 class="detail__title">' + esc(b.title) + '</h1>' +
            (b.altTitles && b.altTitles.length ? '<p class="muted small detail__alt">' + esc(b.altTitles.slice(0, 4).join(' · ')) + '</p>' : '') +
            authorsLine(b.authors, s) +
            (s && b.genres && b.genres.length ? filterChips(s, 'genre', b.genres, 'chip--genre') : '') +
            (s && b.tags && b.tags.length ? filterChips(s, 'tag', b.tags, '') : '') +
            '<div class="detail__actions">' +
              (!b.error ? '<a class="btn btn--primary" href="' + readHref + '">' + icon('play') + esc(readLabel) + '</a>' : '') +
              (p && !p.completed ? '<a class="btn btn--outline" href="#read/' + b.id + '?page=1">' + esc(t('book.readFromStart')) + '</a>' : '') +
              '<button class="btn btn--outline" data-lib="book-toggle-read" data-id="' + b.id + '" data-done="' + (p && p.completed ? '1' : '') + '" data-pages="' + (b.pageCount || 1) + '">' +
                icon(p && p.completed ? 'remove_done' : 'done_all') + esc(t(p && p.completed ? 'series.markUnread' : 'series.markRead')) + '</button>' +
              '<a class="btn btn--text" href="/api/books/' + b.id + '/file?download=1" download>' + icon('download') + esc(t('book.download')) + '</a>' +
              '<button class="btn btn--text" data-lib="book-add-readlist" data-id="' + b.id + '">' + icon('readlist') + esc(t('book.addToReadlist')) + '</button>' +
              (isAdmin() ? '<button class="btn btn--text" data-lib="book-edit" data-id="' + b.id + '">' + icon('edit') + esc(t('series.edit')) + '</button>' : '') +
            '</div>' +
            '<dl class="pref-list detail__facts">' + rows.map(function (r) { return '<dt>' + esc(t(r[0])) + '</dt><dd>' + esc(r[1]) + '</dd>'; }).join('') + '</dl>' +
            (b.summary ? '<p class="detail__summary">' + esc(b.summary) + '</p>' : '') +
            (d.readlists.length ? '<div class="detail__in"><span class="muted small">' + esc(t('book.inReadlists')) + '</span>' +
              chips(d.readlists.map(function (r) { return '<a href="#readlist/' + r.id + '">' + esc(r.name) + '</a>'; }), 'chip--link') + '</div>' : '') +
          '</div>' +
        '</div>' +
        '<div class="prev-next">' +
          (d.prev ? '<a class="prev-next__link" href="#book/' + d.prev.id + '">' + icon('chevron_left') + '<span><span class="muted small">' + esc(t('book.prev')) + '</span><br>' + esc(d.prev.number + ' · ' + d.prev.title) + '</span></a>' : '<span></span>') +
          (d.next ? '<a class="prev-next__link prev-next__link--next" href="#book/' + d.next.id + '"><span><span class="muted small">' + esc(t('book.next')) + '</span><br>' + esc(d.next.number + ' · ' + d.next.title) + '</span>' + icon('chevron_right') + '</a>' : '') +
        '</div>';
    },
    enter: function (route) {
      var id = route.param;
      load(route.hash, function () {
        return api('GET', '/api/books/' + id).then(function (r) { cache.book[id] = r; }, function (e) { cache.book[id] = { error: e }; throw e; });
      }, function () { return cache.book[id]; });
    }
  };

  /* ================= SEARCH ================= */
  var search = {
    title: function () { return t('nav.search'); },
    render: function (route) {
      var q = route.query.get('q') || '';
      var head = '<h1 class="page-title">' + esc(q ? t('search.title', { q: q }) : t('nav.search')) + '</h1>';
      if (!q) return head + emptyState('search', '', t('search.hint'));
      var r = cache.search[q];
      if (!r) return head + spinner;
      if (r.error) return head + errorBanner(r.error);
      if (!r.series.length && !r.books.length && !r.collections.length && !r.readlists.length) return head + emptyState('search', '', t('search.none', { q: q }));
      return head +
        (r.series.length ? '<h2 class="section-title">' + esc(t('search.series')) + '</h2>' + grid(r.series.map(function (s) { return seriesCard(s); })) : '') +
        (r.books.length ? '<h2 class="section-title">' + esc(t('search.books')) + '</h2>' + grid(r.books.map(function (b) { return bookCard(b, { showSeries: true }); })) : '') +
        (r.collections.length ? '<h2 class="section-title">' + esc(t('nav.collections')) + '</h2>' + grid(r.collections.map(collectionCard)) : '') +
        (r.readlists.length ? '<h2 class="section-title">' + esc(t('nav.readlists')) + '</h2>' + grid(r.readlists.map(readlistCard)) : '');
    },
    enter: function (route) {
      var q = route.query.get('q') || '';
      if (!q) return;
      load(route.hash, function () {
        return api('GET', '/api/search?q=' + encodeURIComponent(q)).then(function (r) { cache.search[q] = r; }, function (e) { cache.search[q] = { error: e }; throw e; });
      }, function () { return cache.search[q]; });
    }
  };

  /* ================= COLLECTIONS ================= */
  function stackCover(items) {
    if (!items.length) return '<div class="cover">' + placeholder('') + '</div>';
    return '<div class="cover cover--stack">' + items.slice(0, 3).map(function (x, i) {
      return '<div class="cover__layer cover__layer--' + i + '">' + x + '</div>';
    }).reverse().join('') + '</div>';
  }
  // (who it's from and whether others see it: "Private", "Public", "by ana")
  function listBadges(x) {
    return (x.mine ? '<span class="badge' + (x.public ? ' badge--primary' : '') + '">' + icon(x.public ? 'group' : 'lock') + esc(t(x.public ? 'list.public' : 'list.private')) + '</span>'
      : x.owner ? '<span class="muted small">' + esc(t('list.by', { name: x.owner })) + '</span>' : '');
  }
  function collectionCard(c) {
    var covers = c.coverSeries.map(seriesCoverHtml);
    return '<div class="media-card"><a class="media-card__link" href="#collection/' + c.id + '">' + stackCover(covers) +
      '<div class="media-card__title">' + esc(c.name) + '</div><div class="media-card__sub">' + esc(count(c.seriesCount, 'lib.seriesCount1', 'lib.seriesCount')) + '</div>' +
      '<div class="media-card__sub list-card__meta">' + listBadges(c) + '</div></a></div>';
  }
  function readlistCard(r) {
    var covers = r.coverBooks.map(function (b) { return b.format === 'cbz' ? '<img class="cover__img" loading="lazy" alt="" src="/api/books/' + b.id + '/thumbnail?v=' + b.v + '" />' + placeholder('cbz') : placeholder(b.format); });
    return '<div class="media-card"><a class="media-card__link" href="#readlist/' + r.id + '">' + stackCover(covers) +
      '<div class="media-card__title">' + esc(r.name) + '</div><div class="media-card__sub">' + esc(t('rl.progress', { read: r.booksRead, total: r.booksCount })) + '</div>' +
      '<div class="media-card__sub list-card__meta">' + listBadges(r) + '</div></a></div>';
  }
  // Collections / read lists pages: two tabs, the user's own (private or public) and everyone's public ones
  function listTabs(base, scope) {
    var tab = function (s, ic, key) { return '<a class="tab' + (scope === s ? ' is-active' : '') + '" href="#' + base + (s === 'mine' ? '' : '?scope=public') + '"' + (scope === s ? ' aria-current="page"' : '') + '>' + icon(ic) + esc(t(key)) + '</a>'; };
    return '<nav class="tabs files-tabs" aria-label="' + esc(t(base === 'collections' ? 'nav.collections' : 'nav.readlists')) + '">' + tab('mine', 'lock', 'list.tabMine') + tab('public', 'group', 'list.tabPublic') + '</nav>';
  }
  var listScope = function (route) { return route.query.get('scope') === 'public' ? 'public' : 'mine'; };
  function listsPage(o) {
    return {
      title: function () { return t(o.nav); },
      render: function (route) {
        var scope = listScope(route), c = cache[o.cacheKey] && cache[o.cacheKey][scope];
        var head = '<div class="page-head"><h1 class="page-title">' + esc(t(o.nav)) + '</h1>' +
          '<button class="btn btn--primary" data-lib="' + o.newAction + '">' + icon('add') + esc(t(o.newKey)) + '</button></div>' + listTabs(o.base, scope) +
          '<p class="page-lead">' + esc(t(scope === 'public' ? 'list.publicLead' : 'list.mineLead')) + '</p>';
        if (!c) return head + spinner;
        if (c.error) return head + errorBanner(c.error);
        if (!c.list.length) return head + emptyState(o.emptyIcon, t(scope === 'public' ? 'list.noPublic' : o.emptyKey), t(scope === 'public' ? 'list.noPublicHelp' : o.emptyHelp));
        return head + grid(c.list.map(o.card));
      },
      enter: function (route) {
        var scope = listScope(route);
        load(route.hash, function () {
          return api('GET', o.url + '?scope=' + scope).then(function (r) { cache[o.cacheKey] = cache[o.cacheKey] || {}; cache[o.cacheKey][scope] = { list: r[o.field] }; }, function (e) { cache[o.cacheKey] = cache[o.cacheKey] || {}; cache[o.cacheKey][scope] = { error: e }; throw e; });
        }, function () { return cache[o.cacheKey] && cache[o.cacheKey][scope]; });
      }
    };
  }
  var collections = listsPage({ nav: 'nav.collections', base: 'collections', cacheKey: 'collections', url: '/api/collections', field: 'collections', newAction: 'collection-new', newKey: 'coll.new',
    emptyIcon: 'collections', emptyKey: 'coll.empty', emptyHelp: 'list.mineEmptyColl', card: collectionCard });
  // (a list's own page: what only its owner can do, and its items that are unavailable for now)
  function listOwnerTools(kind, d) {
    var p = kind === 'collection' ? 'collection' : 'readlist';
    return d.mine ? '<div class="toolbar__group">' +
      '<button class="btn btn--text" data-lib="' + p + '-public" data-id="' + d.id + '" data-public="' + (d.public ? '0' : '1') + '" title="' + esc(t(d.public ? 'list.makePrivateHelp' : 'list.makePublicHelp')) + '">' + icon(d.public ? 'lock' : 'group') + esc(t(d.public ? 'list.makePrivate' : 'list.makePublic')) + '</button>' +
      '<button class="btn btn--text" data-lib="' + p + '-rename" data-id="' + d.id + '">' + icon('edit') + esc(t('coll.rename')) + '</button>' +
      '<button class="btn btn--text btn--danger" data-lib="' + p + '-delete" data-id="' + d.id + '">' + icon('delete') + esc(t('coll.delete')) + '</button></div>'
      : isAdmin() && d.public ? '<div class="toolbar__group"><button class="btn btn--text btn--danger" data-lib="' + p + '-delete" data-id="' + d.id + '">' + icon('delete') + esc(t('coll.delete')) + '</button></div>' : '';
  }
  function listNotes(d) {
    return '<p class="muted small list-meta">' + listBadges(d) +
      (d.missing ? ' <span title="' + esc(t('list.missingHelp')) + '">' + icon('history') + esc(t('list.missing', { count: d.missing })) + '</span>' : '') + '</p>';
  }
  var collection = {
    title: function (route) { var d = cache.collection[route.param]; return d && d.name ? d.name : t('nav.collections'); },
    render: function (route) {
      var d = cache.collection[route.param];
      if (!d) return spinner;
      if (d.error) return backLink('#collections', t('nav.collections')) + errorBanner(d.error);
      return backLink(d.mine ? '#collections' : '#collections?scope=public', t('nav.collections')) +
        '<div class="page-head"><h1 class="page-title">' + esc(d.name) + '</h1>' + listOwnerTools('collection', d) + '</div>' + listNotes(d) +
        '<p class="muted small grid-count">' + esc(count(d.seriesCount, 'lib.seriesCount1', 'lib.seriesCount')) + '</p>' +
        (d.series.length ? grid(d.series.map(function (s) { return seriesCard(s, { remove: d.mine ? 'collection-remove-series' : '' }); })) : emptyState('collections', '', t('coll.noSeries')));
    },
    enter: function (route) {
      var id = route.param;
      load(route.hash, function () {
        return api('GET', '/api/collections/' + id).then(function (r) { cache.collection[id] = r.collection; }, function (e) { cache.collection[id] = { error: e }; throw e; });
      }, function () { return cache.collection[id]; });
    }
  };

  /* ================= READ LISTS ================= */
  var readlists = listsPage({ nav: 'nav.readlists', base: 'readlists', cacheKey: 'readlists', url: '/api/readlists', field: 'readlists', newAction: 'readlist-new', newKey: 'rl.new',
    emptyIcon: 'readlist', emptyKey: 'rl.empty', emptyHelp: 'list.mineEmptyRl', card: readlistCard });
  var readlist = {
    title: function (route) { var d = cache.readlist[route.param]; return d && d.name ? d.name : t('nav.readlists'); },
    render: function (route) {
      var d = cache.readlist[route.param];
      if (!d) return spinner;
      if (d.error) return backLink('#readlists', t('nav.readlists')) + errorBanner(d.error);
      var next = nextToRead(d.books);
      var admin = d.mine; // (its owner arranges it)
      return backLink(d.mine ? '#readlists' : '#readlists?scope=public', t('nav.readlists')) +
        '<div class="page-head"><h1 class="page-title">' + esc(d.name) + '</h1>' + listOwnerTools('readlist', d) + '</div>' + listNotes(d) +
        (d.summary ? '<p class="page-lead">' + esc(d.summary) + '</p>' : '') +
        '<div class="detail__actions">' +
          (next ? '<a class="btn btn--primary" href="#read/' + next.book.id + '?readlist=' + d.id + (next.fromStart ? '&page=1' : '') + '">' + icon('play') + esc(t(next.key)) + '</a>' : '') +
          '<span class="muted small">' + esc(t('rl.progress', { read: d.booksRead, total: d.booksCount })) + '</span>' +
        '</div>' +
        (d.books.length ? grid(d.books.map(function (b, i) {
          return bookCard(b, {
            showSeries: true, index: i + 1,
            controls: admin ? '<div class="media-card__tools">' +
              '<button class="icon-btn icon-btn--sm" data-lib="readlist-move" data-id="' + b.id + '" data-dir="-1" data-icon="chevron_left" title="' + esc(t('rl.moveUp')) + '" aria-label="' + esc(t('rl.moveUp')) + '"' + (i === 0 ? ' disabled' : '') + '></button>' +
              '<button class="icon-btn icon-btn--sm icon-btn--danger" data-lib="readlist-remove-book" data-id="' + b.id + '" data-icon="close" title="' + esc(t('rl.remove')) + '" aria-label="' + esc(t('rl.remove')) + '"></button>' +
              '<button class="icon-btn icon-btn--sm" data-lib="readlist-move" data-id="' + b.id + '" data-dir="1" data-icon="chevron_right" title="' + esc(t('rl.moveDown')) + '" aria-label="' + esc(t('rl.moveDown')) + '"' + (i === d.books.length - 1 ? ' disabled' : '') + '></button>' +
            '</div>' : ''
          });
        })) : emptyState('readlist', '', t('rl.noBooks')));
    },
    enter: function (route) {
      var id = route.param;
      load(route.hash, function () {
        return api('GET', '/api/readlists/' + id).then(function (r) { cache.readlist[id] = r.readlist; }, function (e) { cache.readlist[id] = { error: e }; throw e; });
      }, function () { return cache.readlist[id]; });
    }
  };

  /* ================= PROGRESS BARS ================= */
  // "45 s", "3 min", "1 h 20 min"
  function fmtTime(ms) {
    var s = Math.max(1, Math.round(ms / 1000));
    if (s < 60) return t('time.seconds', { n: s });
    var m = Math.round(s / 60);
    if (m < 60) return t('time.minutes', { n: m });
    return t('time.hours', { h: Math.floor(m / 60), m: m % 60 });
  }
  // p: { percent (null = not known yet), etaMs (null = not estimated yet), elapsedMs }
  function progressBar(p, label, detail) {
    var known = p && p.percent != null;
    var eta = !p ? '' : p.etaMs != null ? (p.etaMs < 5000 ? t('progress.almostDone') : t('progress.left', { time: fmtTime(p.etaMs) })) : known && p.percent < 100 ? t('progress.estimating') : '';
    var parts = [label, known ? p.percent + '%' : '', detail || '', eta].filter(Boolean);
    return '<div class="progress' + (known ? '' : ' progress--indeterminate') + '" role="progressbar" aria-label="' + esc(label) + '"' +
        (known ? ' aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + p.percent + '"' : '') + '>' +
      '<div class="progress__track"><span class="progress__fill" style="width:' + (known ? p.percent : 30) + '%"></span></div>' +
      '<div class="progress__text small">' + esc(parts.join(' · ')) + (p && p.elapsedMs ? '<span class="muted"> · ' + esc(t('progress.elapsed', { time: fmtTime(p.elapsedMs) })) + '</span>' : '') + '</div>' +
    '</div>';
  }
  // A running library scan: finding files (count so far) → reading new/changed files (x of y) → saving
  function scanProgressBar(prog, full) {
    var p = prog || { phase: 'listing' };
    var label = (full ? scanModeLabel(typeof full === 'object' ? full : { full: true }) + ': ' : '') + t('progress.phase.' + (p.phase || 'listing'));
    var detail = p.phase === 'reading' ? t('progress.files', { done: p.done, total: p.total })
      : p.phase === 'listing' ? t('progress.found', { count: p.filesSeen || 0 }) : '';
    return progressBar(p, label, detail);
  }

  // "Quick scan" / "Scan changes" / "Full scan" for a scan report, running scan or queue entry
  function scanModeLabel(x) {
    var m = x.scanMode || (x.full ? 'full' : 'changes');
    return t(m === 'quick' ? 'manage.modeQuick' : m === 'full' ? 'manage.modeFull' : 'manage.modeChanges');
  }

  /* ================= MANAGE LIBRARIES (admins) ================= */
  var pollTimer = null;
  function scanSummary(l) {
    if (l.scanning) {
      var p = l.scanProgress || {};
      if (p.serviceStopped) return '<p class="notice">' + esc(t('manage.queuedStopped')) + ' <a href="#processes">' + esc(t('nav.processes')) + '</a></p>';
      if (p.queued) return '<p class="notice notice--info"><span class="spinner spinner--sm"></span>' + esc(t('manage.queued')) + '</p>';
      if (p.progress) return scanProgressBar(p.progress, p);
      return '<p class="notice notice--info"><span class="spinner spinner--sm"></span>' + esc((p.full ? t('manage.modeFull') + ': ' : '') + t('manage.scanningNow', { seen: p.filesSeen || 0, analyzed: p.analyzed || 0 })) + '</p>';
    }
    if (l.scanError) return '<p class="notice notice--error">' + esc(A().errMsg({ code: l.scanError, message: l.scanError })) + '</p>';
    var s = l.lastScan;
    if (!s) return '<p class="muted small">' + esc(t('manage.neverScanned')) + '</p>';
    var html = '<p class="muted small">' + esc(t('manage.lastScan', { time: A().fmtDate(s.at) })) + ' (' + esc(scanModeLabel(s) + (s.reason ? ', ' + t('manage.reason.' + s.reason) : '')) + ') · ' +
      esc(t('manage.scanSummary', { series: s.series, books: s.books, added: s.added, updated: s.updated, removed: s.removed })) +
      (s.scanMode === 'quick' && s.folders ? ' · ' + esc(t('manage.foldersSkipped', { skipped: s.foldersSkipped || 0, total: s.folders })) : '') + '</p>';
    if (s.unsupported) html += '<p class="notice">' + esc(t(s.unsupported === 1 ? 'manage.unsupported1' : 'manage.unsupported', { count: s.unsupported, examples: (s.unsupportedExamples || []).slice(0, 2).join(', ') })) + '</p>';
    if (s.failedBooks) html += '<p class="notice notice--error">' + esc(t(s.failedBooks === 1 ? 'manage.failed1' : 'manage.failed', { count: s.failedBooks })) + '</p>';
    if (s.errors && s.errors.length) html += '<p class="notice notice--error">' + esc(t('manage.scanErrors')) + ': ' + esc(s.errors.slice(0, 3).join('; ')) + '</p>';
    return html;
  }
  // "Metadata: AniList → MangaDex → … · 12 of 40 works matched"
  function metadataLine(l) {
    if (!l.metadata) return '';
    var on = l.metadata.providers.filter(function (p) { return p.enabled; }).map(function (p) { return providerName(p.id); });
    return '<p class="muted small">' + esc(t('meta.line', { providers: on.length ? on.join(' → ') : t('meta.noneOn') })) +
      (l.seriesCount ? ' · ' + esc(t('meta.matched', { count: l.metadataCount || 0, total: l.seriesCount })) : '') + '</p>';
  }
  var manage = {
    title: function () { return t('nav.manageLibraries'); },
    render: function () {
      var m = cache.manage;
      var head = '<div class="page-head"><h1 class="page-title">' + esc(t('nav.manageLibraries')) + '</h1>' +
        '<button class="btn btn--primary" data-lib="library-add">' + icon('add') + esc(t('manage.add')) + '</button></div>' +
        '<p class="page-lead">' + esc(t('manage.intro')) + ' ' + esc(t('manage.formats')) + '</p>';
      if (!m) return head + spinner;
      if (m.error) return head + errorBanner(m.error);
      var interval = String(m.settings.scanIntervalMinutes);
      var opts = [['0', 'manage.never'], ['15', 'manage.every15'], ['60', 'manage.every60'], ['360', 'manage.every360'], ['1440', 'manage.every1440']];
      if (!opts.some(function (o) { return o[0] === interval; })) opts.push([interval, interval + ' min']);
      return head +
        (m.libraries.length ? '<div class="lib-list">' + m.libraries.map(function (l) {
          return '<section class="card lib-card">' +
            '<div class="lib-card__head"><span class="lib-card__icon">' + icon('library') + '</span>' +
              '<div class="lib-card__text"><h2 class="card__title"><a href="#library/' + l.id + '">' + esc(l.name) + '</a></h2>' +
              '<p class="muted small lib-card__path">' + icon(l.share ? 'lan' : 'folder_open') + '<span>' + esc(l.root) +
                (l.share ? ' · ' + esc(t('share.badge', { proto: l.share.proto === 'nfs' ? 'NFS' : 'SMB', name: (l.share.host || '') + (l.share.share ? '/' + l.share.share : '') }) + (l.share.login ? ' · ' + t('share.signedInAs', { user: l.share.login.user }) : '')) : '') + '</span></p></div></div>' +
            '<p class="small">' + esc(count(l.seriesCount, 'lib.seriesCount1', 'lib.seriesCount')) + ' · ' + esc(count(l.booksCount, 'lib.bookCount1', 'lib.booksCount')) + '</p>' +
            '<p class="muted small">' + esc(oneshotsOf(l).folder
              ? t('manage.oneshotsLineExtra', { folder: oneshotsOf(l).folder })
              : t('manage.oneshotsLineRoot')) + '</p>' +
            metadataLine(l) +
            scanSummary(l) +
            '<div class="lib-card__actions">' +
              '<button class="btn btn--outline btn--pill" data-lib="scan-library" data-id="' + l.id + '"' + (l.scanning ? ' disabled' : '') + ' title="' + esc(t('manage.scanChangesHelp')) + '">' + icon('sync') + esc(t(l.scanning ? 'lib.scanning' : 'manage.scanChanges')) + '</button>' +
              '<button class="btn btn--text" data-lib="scan-library" data-full="1" data-id="' + l.id + '"' + (l.scanning ? ' disabled' : '') + ' title="' + esc(t('manage.scanFullHelp')) + '">' + icon('update') + esc(t('manage.scanFull')) + '</button>' +
              '<button class="btn btn--text" data-lib="library-metadata" data-mode="stale" data-id="' + l.id + '" title="' + esc(t('meta.updateHelp')) + '">' + icon('download') + esc(t('meta.update')) + '</button>' +
              '<button class="btn btn--text" data-lib="library-metadata" data-mode="all" data-id="' + l.id + '" title="' + esc(t('meta.refreshAllHelp')) + '">' + icon('sync') + esc(t('meta.refreshAll')) + '</button>' +
              '<button class="btn btn--text" data-lib="library-edit" data-id="' + l.id + '">' + icon('edit') + esc(t('series.edit')) + '</button>' +
              '<button class="btn btn--text btn--danger" data-lib="library-delete" data-id="' + l.id + '">' + icon('delete') + esc(t('manage.delete')) + '</button>' +
            '</div></section>';
        }).join('') + '</div>' : emptyState('library', t('manage.empty'), '')) +
        '<section class="card card--wide">' +
          '<h2 class="card__title">' + esc(t('manage.interval')) + '</h2>' +
          '<div class="field"><select class="select" id="scan-interval">' +
            opts.map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === interval ? ' selected' : '') + '>' + esc(o[1].indexOf('manage.') === 0 ? t(o[1]) : o[1]) + '</option>'; }).join('') +
          '</select><small class="field__help">' + esc(t('manage.intervalHelp')) + '</small></div>' +
        '</section>';
    },
    mount: function (el) {
      var sel = $('#scan-interval', el);
      if (sel) sel.addEventListener('change', function () {
        api('PATCH', '/api/library-settings', { scanIntervalMinutes: Number(sel.value) }).then(function (r) {
          cache.manage.settings = r; A().toast(t('manage.intervalSaved'));
        }, function (e) { A().toast(A().errMsg(e)); });
      });
    },
    enter: function (route) {
      clearTimeout(pollTimer);
      load(route.hash, function () {
        // (sources: so folder sources show their names on the cards)
        return Promise.all([api('GET', '/api/libraries'), api('GET', '/api/library-settings'), loadProviders()]).then(function (r) {
          var wasScanning = cache.manage && cache.manage.libraries.some(function (l) { return l.scanning; });
          cache.manage = { libraries: r[0].libraries, settings: r[1] };
          var scanning = r[0].libraries.some(function (l) { return l.scanning; });
          // Keep the page live while a scan runs; refresh the sidebar counts when it ends
          if (scanning) pollTimer = Store.later(function () { if (location.hash === route.hash) manage.enter(route); }, 1500);
          if (wasScanning && !scanning) { A().refreshLibraries(); invalidate(); }
        }, function (e) { cache.manage = { error: e }; throw e; });
      });
    }
  };

  /* ================= RENAME FILES (admins) ================= */
  // Check a library for files to rename (chapter-1.cbz → Chapter 1.cbz), review, rename the picked ones
  var RENAME_ERRORS = { changed: 'ren.err.changed', exists: 'ren.status.exists', conflict: 'ren.status.conflict', 'read-only': 'ren.err.readOnly', 'no permission': 'ren.err.noPermission', locked: 'ren.err.locked', stalled: 'ren.err.stalled',notEmpty: 'files.err.notEmpty', notDeletable: 'files.err.notDeletable', otherDisk: 'files.err.otherDisk' };
  // Selection: mode 'all' = every valid proposal (also those not listed: the list shows the first 2000)
  // except `excluded`; mode 'some' = only the ticked ones (`selected`)
  var renameBound = false, tasksBound = false, msrcBound = false;
  function renameState() {
    if (!cache.rename) cache.rename = { library: 'all', data: null, mode: 'all', selected: {}, excluded: {}, guessPicked: {}, renameJson: true, loading: false, result: null, error: null, job: null, rules: null };
    return cache.rename;
  }
  function renameSelectedCount(st) {
    if (!st.data) return 0;
    var guesses = Object.keys(st.guessPicked || {}).length;
    if (st.mode === 'all') return Math.max(0, (st.data.ok != null ? st.data.ok : st.data.items.filter(function (x) { return x.status === 'ok'; }).length) - Object.keys(st.excluded).length) + guesses;
    return Object.keys(st.selected).length + guesses;
  }
  function isRenameSelected(st, id) { return st.mode === 'all' ? !st.excluded[id] : Boolean(st.selected[id]); }
  function runRenamePreview() {
    var st = renameState();
    st.loading = true; st.error = null;
    A().renderPage();
    return api('GET', '/api/rename/preview?' + Store.qs({ library: st.library })).then(function (r) {
      st.data = r;
      st.mode = 'all'; st.selected = {}; st.excluded = {}; st.guessPicked = {};
    }, function (e) { st.error = e; }).then(function () { st.loading = false; if (isFilesRoute()) A().renderPage(); });
  }
  // A queued/running rename job: its progress until it's done, then the result and a fresh check
  var renamePollTimer = null;
  function pollRenameJob() {
    clearTimeout(renamePollTimer);
    var st = renameState();
    if (!st.job) return;
    api('GET', '/api/rename/jobs/' + st.job.id).then(function (r) {
      st.job = r.job;
      var finished = r.job.status === 'done' || r.job.status === 'failed';
      if (finished) {
        st.result = r.job; st.job = null;
        invalidate(); markStale(cache.series); markStale(cache.book);
        if (isFilesRoute()) runRenamePreview(); else st.data = null;
        return;
      }
      if (isFilesRoute()) { var el = $('#ren-job'); if (el) el.outerHTML = renameJobHtml(st.job); else A().renderPage(); }
      renamePollTimer = Store.later(pollRenameJob, 700);
    }, function () { renamePollTimer = Store.later(pollRenameJob, 2000); });
  }
  function renameJobHtml(j) {
    if (!j) return '';
    var p = { percent: j.status === 'queued' ? null : j.progress, done: j.done, total: j.total, etaMs: null, elapsedMs: 0, phase: j.status };
    return '<div id="ren-job" class="card card--wide ren-job" role="status">' +
      progressBar(p, t(j.status === 'queued' ? 'ren.jobQueued' : 'ren.jobRunning'), t('ren.jobProgress', { done: j.done, total: j.total || '…', renamed: j.renamed })) +
      renamePhaseHtml(j) +
      '<p class="muted small">' + esc(t('ren.jobHelp')) + '</p></div>';
  }
  // What the job is doing right now, and a warning when the disk hasn't answered for a while
  function renamePhaseHtml(j) {
    var d = j.phaseDetail || {}, text = '';
    if (j.phase === 'waiting') text = t(j.waitingFor ? 'ren.phase.waiting' : 'ren.phase.starting');
    else if (j.phase === 'sources') text = t('ren.phase.sources', { name: d.name || '', n: d.n || 1, of: d.of || 1 });
    else if (j.phase === 'checking') text = t('ren.phase.checking');
    else if (j.phase === 'files') text = j.file ? t('ren.phase.file', { file: j.file }) : t('ren.phase.files');
    var quiet = j.status === 'running' && j.quietSec >= 20 ? '<p class="small warn-text">' + esc(t(j.phase === 'files' ? 'ren.phase.quietFiles' : 'ren.phase.quiet', { sec: j.quietSec })) + '</p>' : '';
    return (text ? '<p class="small ren-phase">' + esc(text) + '</p>' : '') + quiet;
  }
  // File management: tabs for renaming (and deleting files whose new name is taken) and merging works
  function isFilesRoute() { var n = A().parseRoute().name; return n === 'files' || n === 'rename'; }
  function filesTabs(active) {
    return '<h1 class="page-title">' + esc(t('nav.files')) + '</h1>' +
      '<nav class="tabs files-tabs" aria-label="' + esc(t('nav.files')) + '">' +
        '<a class="tab' + (active === 'rename' ? ' is-active' : '') + '" href="#files"' + (active === 'rename' ? ' aria-current="page"' : '') + '>' + icon('edit') + esc(t('files.tabRename')) + '</a>' +
        '<a class="tab' + (active === 'folders' ? ' is-active' : '') + '" href="#files/folders"' + (active === 'folders' ? ' aria-current="page"' : '') + '>' + icon('folder') + esc(t('files.tabFolders')) + '</a>' +
        '<a class="tab' + (active === 'merge' ? ' is-active' : '') + '" href="#files/merge"' + (active === 'merge' ? ' aria-current="page"' : '') + '>' + icon('collections') + esc(t('files.tabMerge')) + '</a>' +
      '</nav>';
  }

  /* ---- File management → Folders: work folders named the downloads' way ("Title", "Title (Colored)") ----
   * The server proposes; capital-letter-only differences aren't listed. Every valid proposal is ticked; applying is
   * a job in the same queue as renaming (works, progress, collections and download records follow). */
  function foldersState() {
    if (!cache.folders) cache.folders = { library: 'all', data: null, loading: false, error: null, excluded: {}, job: null, result: null };
    return cache.folders;
  }
  function loadFolders() {
    var st = foldersState();
    st.loading = true; st.error = null;
    if (isFilesRoute()) A().renderPage();
    return api('GET', '/api/files/folders?' + Store.qs({ library: st.library })).then(function (r) { st.data = r; st.excluded = {}; }, function (e) { st.error = e; })
      .then(function () { st.loading = false; if (isFilesRoute()) A().renderPage(); });
  }
  var foldersPollTimer = null;
  function pollFoldersJob() {
    clearTimeout(foldersPollTimer);
    var st = foldersState();
    if (!st.job) return;
    api('GET', '/api/files/jobs/' + st.job.id).then(function (r) {
      st.job = r.job;
      if (r.job.status === 'done' || r.job.status === 'failed') {
        st.result = r.job; st.job = null;
        invalidate(); markStale(cache.series); markStale(cache.book); A().refreshLibraries();
        if (isFilesRoute()) loadFolders(); else st.data = null;
        return;
      }
      if (isFilesRoute()) A().renderPage();
      foldersPollTimer = Store.later(pollFoldersJob, 700);
    }, function () { foldersPollTimer = Store.later(pollFoldersJob, 2000); });
  }
  function foldersSelected(st) { return ((st.data && st.data.items) || []).filter(function (x) { return x.status === 'ok' && !st.excluded[x.seriesId]; }); }
  function foldersRender() {
    var st = foldersState(), libs = A().state.libraries || [];
    var head = filesTabs('folders') + '<p class="page-lead">' + esc(t('fold.intro')) + '</p>' +
      (st.job ? '<div class="card card--wide ren-job" role="status">' + progressBar({ percent: st.job.status === 'queued' ? null : st.job.progress, done: st.job.done, total: st.job.total, etaMs: null, elapsedMs: 0 },
        t(st.job.status === 'queued' ? 'fold.queued' : 'fold.renaming'), t('fold.progress', { done: st.job.done, total: st.job.total || '…' })) + '</div>' : '') +
      '<div class="toolbar"><div class="toolbar__group">' +
        '<select class="select select--compact" id="fold-library" aria-label="' + esc(t('ren.library')) + '">' +
          '<option value="all"' + (st.library === 'all' ? ' selected' : '') + '>' + esc(t('nav.allLibraries')) + '</option>' +
          libs.map(function (l) { return '<option value="' + l.id + '"' + (st.library === l.id ? ' selected' : '') + '>' + esc(l.name) + '</option>'; }).join('') +
        '</select>' +
        '<button class="btn btn--primary btn--pill" data-lib="fold-check"' + (st.loading ? ' disabled' : '') + '>' + icon('search') + esc(t('ren.check')) + '</button>' +
      '</div></div>';
    if (st.error) return head + errorBanner(st.error);
    if (st.loading) return head + spinner;
    var res = fileJobResult(st.result);
    if (!st.data) return head + res + emptyState('folder', '', t('fold.start'));
    var items = st.data.items, sel = foldersSelected(st).length;
    var summary = '<p class="muted small">' + esc(t('fold.summary', { checked: st.data.checked, count: st.data.ok, conflicts: st.data.conflicts })) + '</p>' +
      (st.data.truncated ? '<p class="notice notice--info small">' + esc(t('ren.truncated', { shown: items.length, total: st.data.total })) + '</p>' : '');
    if (!items.length) return head + res + summary + emptyState('check', t('fold.allGoodTitle'), t('fold.allGood'));
    return head + res + summary +
      '<div class="ren-actions">' +
        '<label class="checkbox"><input type="checkbox" id="fold-all"' + (sel && sel === st.data.ok ? ' checked' : '') + ' /><span>' + esc(t('ren.selectAll')) + '</span></label>' +
        '<button class="btn btn--primary" data-lib="fold-apply"' + (sel && !st.job ? '' : ' disabled') + '>' + icon('drive_file_rename_outline') + esc(t('fold.apply', { count: sel })) + '</button>' +
      '</div>' +
      '<ul class="ren-list">' + items.map(function (x) {
        var bad = x.status !== 'ok';
        return '<li class="ren-row' + (bad ? ' is-conflict' : '') + '"><label class="checkbox"><input type="checkbox" data-fold="' + esc(x.seriesId) + '"' + (bad ? ' disabled' : !st.excluded[x.seriesId] ? ' checked' : '') + ' aria-label="' + esc(x.fromName) + '" />' +
          '<span class="ren-row__names"><code class="ren-from">' + esc(x.from) + '</code><span class="ren-arrow" aria-hidden="true">→</span><code class="ren-to">' + esc(x.toName) + '</code></span></label>' +
          ' <span class="muted small"><a href="#series/' + esc(x.seriesId) + '">' + esc(x.title) + '</a> · ' + esc(x.library) + ' · ' + esc(t(x.books === 1 ? 'lib.bookCount1' : 'lib.booksCount', { count: x.books })) + '</span>' +
          (bad ? ' <span class="badge badge--danger" title="' + esc(x.with || '') + '">' + esc(t('fold.status.' + x.status)) + '</span>' : '') + '</li>';
      }).join('') + '</ul>';
  }
  var foldersBound = false;
  function foldersMount(el) {
    var st = foldersState();
    var lib = $('#fold-library', el);
    if (lib) lib.addEventListener('change', function () { st.library = lib.value; st.data = null; st.result = null; loadFolders(); });
    if (foldersBound) return;
    foldersBound = true;
    document.addEventListener('change', function (e) {
      var tg = e.target;
      if (!isFilesRoute() || A().parseRoute().param !== 'folders' || !tg.closest('#content')) return;
      var st2 = foldersState();
      if (tg.id === 'fold-all') { st2.excluded = {}; if (!tg.checked) ((st2.data && st2.data.items) || []).forEach(function (x) { st2.excluded[x.seriesId] = true; }); return A().renderPage(); }
      if (tg.dataset.fold) { if (tg.checked) delete st2.excluded[tg.dataset.fold]; else st2.excluded[tg.dataset.fold] = true; A().renderPage(); }
    });
    document.addEventListener('click', function (e) {
      var b = e.target.closest('[data-lib="fold-check"], [data-lib="fold-apply"]');
      if (!b || b.disabled || !isFilesRoute()) return;
      var st2 = foldersState();
      if (b.dataset.lib === 'fold-check') { st2.result = null; return loadFolders(); }
      var items = foldersSelected(st2).map(function (x) { return { seriesId: x.seriesId, toName: x.toName }; });
      if (!items.length || !window.confirm(t('fold.confirm', { count: items.length }))) return;
      b.disabled = true;
      api('POST', '/api/files/folders', { items: items }).then(function (r) { st2.job = r.job; st2.result = null; A().renderPage(); pollFoldersJob(); }, function (err) { b.disabled = false; A().toast(A().errMsg(err)); });
    });
  }
  function foldersEnter() {
    var st = foldersState();
    if (st.job) return pollFoldersJob();
    api('GET', '/api/files/jobs').then(function (r) {
      var live = (r.jobs || []).filter(function (j) { return j.kind === 'folders' && (j.status === 'queued' || j.status === 'running'); }).pop();
      if (live && !st.job) { st.job = live; pollFoldersJob(); }
    }, function () {});
    if (!st.data && !st.loading) loadFolders();
  }
  // Every file involved in a name clash (this one, the one that has the name, others that want it) with what
  // helps to choose: pages, size, date, readers; one that looks like the same chapter twice is marked
  function involvedTable(x, st) {
    var role = { 'this': 'ren.role.this', has: 'ren.role.has', wants: 'ren.role.wants' };
    var largest = Math.max.apply(null, x.involved.map(function (f) { return f.pageCount || 0; }));
    return '<div class="files-dup"><table class="table ren-involved"><thead><tr><th>' + esc(t('ren.col.file')) + '</th><th>' + esc(t('ren.col.pages')) + '</th><th>' + esc(t('ren.col.size')) +
        '</th><th>' + esc(t('ren.col.modified')) + '</th><th>' + esc(t('ren.col.readers')) + '</th><th></th></tr></thead><tbody>' +
      x.involved.map(function (f) {
        return '<tr' + (f.role === 'this' ? ' class="is-this"' : '') + '><td><code>' + esc(f.fileName) + '</code> <span class="muted small">' + esc(t(role[f.role])) + '</span>' +
            (f.same ? ' <span class="badge">' + esc(t('ren.same')) + '</span>' : '') + (f.error ? ' <span class="badge badge--danger">' + esc(t('ren.unreadable')) + '</span>' : '') + '</td>' +
          '<td' + (f.pageCount && f.pageCount === largest && x.involved.length > 1 ? ' class="ren-most"' : '') + '>' + esc(f.pageCount || '—') + '</td>' +
          '<td>' + esc(f.size ? fmtSize(f.size) : '—') + '</td><td>' + esc(f.modified ? A().fmtDate(f.modified) : '—') + '</td><td>' + esc(f.readers || 0) + '</td>' +
          '<td><button class="btn btn--text btn--small btn--danger" data-lib="files-del" data-id="' + esc(f.bookId) + '" data-name="' + esc(f.fileName) + '"' + (st.job ? ' disabled' : '') + '>' + icon('delete') + esc(t('files.deleteThis')) + '</button></td></tr>';
      }).join('') + '</tbody></table>' +
      (x.status === 'exists' && x.other ? '<span class="files-dup__actions"><button class="btn btn--text btn--small" data-lib="files-replace" data-id="' + x.bookId + '" data-name="' + esc(x.other.fileName) + '"' + (st.job ? ' disabled' : '') + '>' + icon('edit') + esc(t('files.keepThis')) + '</button></span>' : '') +
      '<p class="muted small">' + esc(t(x.status === 'exists' ? 'ren.involvedHelpExists' : 'ren.involvedHelp')) + '</p></div>';
  }
  function fmtFileInfo(x) {
    return [x.size ? fmtSize(x.size) : '', x.pageCount ? t('series.pages', { count: x.pageCount }) : ''].filter(Boolean).join(' · ');
  }
  // The result of a finished file job (rename, delete or merge)
  function fileJobResult(r) {
    if (!r) return '';
    var lines = [];
    if (r.renamed) lines.push(t(r.kind === 'folders' ? 'fold.done' : 'ren.done', { count: r.renamed }));
    if (r.json) lines.push(t(r.kind === 'folders' ? 'fold.doneSources' : 'ren.doneJson', { count: r.json }));
    if (r.deleted) lines.push(t('files.deletedCount', { count: r.deleted }));
    if (r.moved) lines.push(t(r.kind === 'combine' ? 'comb.done' : 'files.movedCount', { count: r.moved, folder: r.combined ? r.combined.folder : '' }));
    if (r.skipped) lines.push(t('files.repeatsCount', { count: r.skipped }));
    if (!lines.length) lines.push(t('ren.done', { count: 0 }));
    var failed = r.failed || [];
    return '<div class="banner ' + (failed.length || r.status === 'failed' ? 'banner--error' : 'banner--ok') + '"><div>' +
      '<strong>' + esc(lines.join(' ')) + '</strong>' +
      (r.error ? '<p>' + esc(r.error) + '</p>' : '') +
      (r.combined ? '<p class="small"><a href="#series/' + esc(r.combined.seriesId) + '">' + esc(t('comb.open')) + '</a></p>' : '') +
      (r.foldersDeleted && r.foldersDeleted.length ? '<p class="small">' + esc(t('files.foldersDeleted', { folders: r.foldersDeleted.join(', ') })) + '</p>' : '') +
      (r.repeats && r.repeats.length && !(r.foldersDeleted && r.foldersDeleted.length) ? '<p class="small">' + esc(t('files.repeatsLeft', { files: r.repeats.slice(0, 10).join(', ') + (r.skipped > 10 ? '…' : '') })) + '</p>' : '') +
      (r.versions && r.versions.length ? '<p class="small">' + esc(t('files.versionsKept', { list: r.versions.slice(0, 10).map(function (v) { return v.from + ' → ' + v.to; }).join(', ') + (r.versions.length > 10 ? '…' : '') })) + '</p>' : '') +
      (r.foldersKept && r.foldersKept.length ? '<p class="small">' + esc(t('files.foldersKept', { folders: r.foldersKept.join(', ') })) + '</p>' : '') +
      (r.failedCount > failed.length ? '<p class="small">' + esc(t('ren.failedMore', { count: r.failedCount })) + '</p>' : '') +
      (failed.length ? '<ul class="msrc-examples">' + failed.slice(0, 20).map(function (f) { return '<li><code>' + esc(f.from) + '</code> — ' + esc(RENAME_ERRORS[f.error] ? t(RENAME_ERRORS[f.error]) : f.error) + '</li>'; }).join('') + '</ul>' : '') +
    '</div></div>';
  }
  var renamePage = {
    title: function () { return t('nav.files'); },
    render: function (route) {
      if (route && route.param === 'merge') return mergeRender();
      if (route && route.param === 'folders') return foldersRender();
      var st = renameState();
      var libs = A().state.libraries || [];
      var head = filesTabs('rename') +
        '<p class="page-lead">' + esc(t('ren.intro')) + '</p>' +
        '<details class="card card--wide msrc-how"><summary class="card__title">' + esc(t('ren.rulesTitle')) + '</summary>' +
          // Examples worked out by the server with the current rules ("—" = left as it is)
          (st.rules ? '<pre class="msrc-pre">' + esc(st.rules.map(function (x) {
            var pad = Math.max.apply(null, st.rules.map(function (y) { return y.from.length; }));
            return x.from + new Array(pad - x.from.length + 2).join(' ') + '→ ' + (x.to || t('ren.unchanged'));
          }).join('\n')) + '</pre>' : '') +
          '<p class="small muted">' + esc(t('ren.rulesHelp')) + '</p></details>' +
        renameJobHtml(st.job) +
        '<div class="toolbar">' +
          '<div class="toolbar__group">' +
            '<select class="select select--compact" id="ren-library" aria-label="' + esc(t('ren.library')) + '">' +
              '<option value="all"' + (st.library === 'all' ? ' selected' : '') + '>' + esc(t('nav.allLibraries')) + '</option>' +
              libs.map(function (l) { return '<option value="' + l.id + '"' + (st.library === l.id ? ' selected' : '') + '>' + esc(l.name) + '</option>'; }).join('') +
            '</select>' +
            '<button class="btn btn--primary btn--pill" data-lib="ren-check"' + (st.loading ? ' disabled' : '') + '>' + icon('search') + esc(t('ren.check')) + '</button>' +
          '</div>' +
        '</div>';
      if (st.error) return head + errorBanner(st.error);
      if (st.loading) return head + spinner;
      var res = fileJobResult(st.result);
      if (!st.data) return head + res + emptyState('edit', '', t('ren.start'));
      var items = st.data.items;
      var okTotal = st.data.ok != null ? st.data.ok : items.filter(function (x) { return x.status === 'ok'; }).length;
      var nSel = renameSelectedCount(st);
      var summary = '<p class="muted small">' + esc(t('ren.summary', { checked: st.data.checked, count: okTotal, conflicts: st.data.conflicts != null ? st.data.conflicts : items.length - okTotal })) + '</p>' +
        (st.data.truncated ? '<p class="notice notice--info small">' + esc(t('ren.truncated', { shown: items.length, total: st.data.total })) + '</p>' : '') +
        (st.data.guesses ? '<p class="notice notice--info small">' + esc(t('ren.guessSummary', { count: st.data.guesses })) + '</p>' : '') +
        // The list of files was behind the disk (files already renamed there): not proposed, being re-checked
        (st.data.stale && st.data.stale.count ? '<p class="notice notice--info small">' + esc(t('ren.stale', { count: st.data.stale.count })) + '</p>' : '') +
        // Files whose new name is already taken by another file: delete one of the two (all at once or per file)
        (st.data.exists ? '<div class="notice notice--info files-exists"><span>' + esc(t('files.existsSummary', { count: st.data.exists })) + '</span>' +
          '<span class="files-exists__actions">' +
            '<button class="btn btn--outline btn--small" data-lib="files-del-all" data-keep="existing"' + (st.job ? ' disabled' : '') + '>' + icon('delete') + esc(t('files.deleteAllRenamed')) + '</button>' +
            '<button class="btn btn--outline btn--small" data-lib="files-del-all" data-keep="renamed"' + (st.job ? ' disabled' : '') + '>' + icon('delete') + esc(t('files.deleteAllExisting')) + '</button>' +
          '</span></div>' : '');
      if (!items.length) return head + res + summary + emptyState('check', t('ren.allGoodTitle'), t('ren.allGood'));
      // Grouped by work
      var groups = [], byWork = {};
      items.forEach(function (x) {
        var k = x.seriesId;
        if (!byWork[k]) { byWork[k] = { work: x.work, library: x.library, seriesId: x.seriesId, list: [] }; groups.push(byWork[k]); }
        byWork[k].list.push(x);
      });
      return head + res + summary +
        '<div class="ren-actions">' +
          '<label class="checkbox"><input type="checkbox" id="ren-all"' + (st.mode === 'all' && okTotal ? ' checked' : '') + ' /><span>' + esc(t('ren.selectAll')) + '</span></label>' +
          '<label class="checkbox"><input type="checkbox" id="ren-json"' + (st.renameJson ? ' checked' : '') + ' /><span>' + esc(t('ren.json')) + '</span></label>' +
          '<button class="btn btn--primary" data-lib="ren-apply"' + (nSel && !st.job ? '' : ' disabled') + '>' + icon('edit') + esc(t('ren.apply', { count: nSel })) + '</button>' +
        '</div>' +
        groups.map(function (g) {
          return '<section class="ren-group"><h3 class="ren-group__title"><a href="#series/' + g.seriesId + '">' + esc(g.work) + '</a> <span class="muted small">' + esc(g.library) + '</span></h3>' +
            '<ul class="ren-list">' + g.list.map(function (x) {
              var guess = x.status === 'guess';
              var bad = x.status !== 'ok' && !guess;
              var checked = guess ? Boolean(st.guessPicked[x.bookId]) : isRenameSelected(st, x.bookId);
              return '<li class="ren-row' + (bad ? ' is-conflict' : '') + (guess ? ' is-guess' : '') + '"><label class="checkbox"><input type="checkbox" ' + (guess ? 'data-ren-guess' : 'data-ren') + '="' + x.bookId + '"' + (bad ? ' disabled' : checked ? ' checked' : '') + ' aria-label="' + esc(x.fromName) + '" />' +
                '<span class="ren-row__names"><code class="ren-from">' + esc(x.fromName) + '</code><span class="ren-arrow" aria-hidden="true">→</span><code class="ren-to">' + esc(x.toName) + '</code></span></label>' +
                (bad ? '<span class="badge badge--danger" title="' + esc(x.with || '') + '">' + esc(t('ren.status.' + x.status)) + '</span>' : '') +
                // A number that probably lost its decimal point (505 in a work with chapters 1–70): only a suggestion
                (x.guess ? '<span class="badge badge--warn" title="' + esc(t('ren.guessHelp')) + '">' + esc(t('ren.guessBadge', { from: x.guess.from, to: x.guess.to })) + '</span>' +
                  '<p class="ren-guess muted small">' + esc(t('ren.guessWhy', { from: x.guess.from, first: x.guess.first, last: x.guess.last, to: x.guess.to })) + '</p>' : '') +
                // The new name is taken or wanted by other files: all of them, to choose which to keep
                (x.involved ? involvedTable(x, st) : '') + '</li>';
            }).join('') + '</ul></section>';
        }).join('');
    },
    mount: function (el, route) {
      if (route && route.param === 'merge') return mergeMount(el);
      if (route && route.param === 'folders') return foldersMount(el);
      var st = renameState();
      var lib = $('#ren-library', el);
      if (lib) lib.addEventListener('change', function () { st.library = lib.value; st.data = null; st.result = null; runRenamePreview(); });
      // (bound once: #content stays between drawings; one listener per drawing would make each click draw the page
      // as many times as it was drawn before)
      if (renameBound) return;
      renameBound = true;
      document.addEventListener('change', function (e) {
        var tg = e.target, st = renameState();
        if (!isFilesRoute() || A().parseRoute().param === 'merge' || !tg.closest('#content')) return;
        if (tg.id === 'ren-json') { st.renameJson = tg.checked; return; }
        if (tg.id === 'ren-all') {
          st.mode = tg.checked ? 'all' : 'some'; st.selected = {}; st.excluded = {};
          return A().renderPage();
        }
        if (tg.dataset.renGuess) { if (tg.checked) st.guessPicked[tg.dataset.renGuess] = true; else delete st.guessPicked[tg.dataset.renGuess]; return A().renderPage(); }
        if (tg.dataset.ren) {
          var bid = tg.dataset.ren;
          if (st.mode === 'all') { if (tg.checked) delete st.excluded[bid]; else st.excluded[bid] = true; }
          else if (tg.checked) st.selected[bid] = true; else delete st.selected[bid];
          A().renderPage();
        }
      });
    },
    enter: function (route) {
      if (route && route.param === 'merge') return mergeEnter();
      if (route && route.param === 'folders') return foldersEnter();
      var st = renameState();
      if (!st.rules) api('GET', '/api/rename/rules').then(function (r) { st.rules = r.examples; if (isFilesRoute()) A().renderPage(); }, function () {});
      // A job still running (or started on another visit): follow it
      if (!st.job) api('GET', '/api/rename/jobs').then(function (r) {
        var live = (r.jobs || []).filter(function (j) { return j.status === 'queued' || j.status === 'running'; }).pop();
        if (live && !st.job) { st.job = live; pollRenameJob(); }
      }, function () {});
      else pollRenameJob();
      if (!st.data && !st.loading) runRenamePreview();
    }
  };

  /* ---- File management → Merge works ----
   * Suggestions (works the metadata says are the same) and a manual merge: pick works, choose the one to keep;
   * the others' files move into its folder (a job in the same queue as renaming). */
  function mergeState() {
    if (!cache.merge) cache.merge = { library: 'all', data: null, loading: false, error: null, choice: {}, job: null, result: null, q: '', found: null, manual: [], manualTarget: null, deleteSources: {} };
    return cache.merge;
  }
  function loadMergeSuggestions() {
    var st = mergeState();
    st.loading = true; st.error = null;
    if (isFilesRoute()) A().renderPage();
    return api('GET', '/api/files/merge-suggestions?' + Store.qs({ library: st.library })).then(function (r) {
      st.data = r; st.choice = {};
      r.groups.forEach(function (g) { var inc = {}; g.works.forEach(function (w) { inc[w.id] = true; }); st.choice[g.key] = { target: g.target, include: inc }; });
    }, function (e) { st.error = e; }).then(function () { st.loading = false; if (isFilesRoute()) A().renderPage(); });
  }
  var mergePollTimer = null;
  function pollMergeJob() {
    clearTimeout(mergePollTimer);
    var st = mergeState();
    if (!st.job) return;
    api('GET', '/api/files/jobs/' + st.job.id).then(function (r) {
      st.job = r.job;
      if (r.job.status === 'done' || r.job.status === 'failed') {
        st.result = r.job; st.job = null; st.manual = []; st.manualTarget = null; st.found = null;
        invalidate(); markStale(cache.series); markStale(cache.book); A().refreshLibraries();
        if (isFilesRoute()) loadMergeSuggestions(); else st.data = null;
        return;
      }
      if (isFilesRoute()) A().renderPage();
      mergePollTimer = Store.later(pollMergeJob, 700);
    }, function () { mergePollTimer = Store.later(pollMergeJob, 2000); });
  }
  function mergeJobHtml(j) {
    if (!j) return '';
    var p = { percent: j.status === 'queued' ? null : j.progress, done: j.done, total: j.total, etaMs: null, elapsedMs: 0 };
    return '<div class="card card--wide ren-job" role="status">' + progressBar(p, t(j.status === 'queued' ? 'files.mergeQueued' : j.kind === 'combine' ? 'comb.started' : 'files.merging'), t('files.mergeProgress', { done: j.done, total: j.total || '…' })) + '</div>';
  }
  function reasonText(g) {
    var d = g.detail || {};
    if (g.reason === 'match') return t('files.reason.match', { site: providerName(d.provider || ''), id: d.id || '' });
    if (g.reason === 'link') return t('files.reason.link', { url: d.url || '' });
    return t('files.reason.title', { title: d.title || '' });
  }
  // One work in a merge list: keep it (radio) / include it (checkbox)
  function mergeRow(name, w, target, included) {
    var isTarget = w.id === target;
    return '<li class="merge-row' + (isTarget ? ' is-target' : '') + '">' +
      '<label class="merge-row__keep" title="' + esc(t('files.keepTitle')) + '"><input type="radio" name="' + esc(name) + '" value="' + w.id + '" data-merge-target="' + esc(name) + '"' + (isTarget ? ' checked' : '') + (w.oneshot ? ' disabled' : '') + ' /><span class="small">' + esc(t('files.keep')) + '</span></label>' +
      '<label class="checkbox"><input type="checkbox" data-merge-include="' + esc(name) + '" value="' + w.id + '"' + (included || isTarget ? ' checked' : '') + (isTarget ? ' disabled' : '') + ' />' +
        '<span class="merge-row__what"><a href="#series/' + w.id + '">' + esc(w.title) + '</a>' +
        ' <span class="muted small">' + esc([w.library, w.path, t(w.books === 1 ? 'lib.bookCount1' : 'lib.booksCount', { count: w.books })].filter(Boolean).join(' · ')) + '</span>' +
        (w.oneshot ? ' <span class="badge">' + esc(t('lib.oneshot')) + '</span>' : '') + '</span></label>' +
      // (the manual list's one-shots: their order is the chapters' order when combined into a new work)
      (name === 'manual' && w.oneshot ? '<span class="merge-row__order">' +
        '<button type="button" class="icon-btn icon-btn--small" data-lib="merge-up" data-id="' + w.id + '" title="' + esc(t('comb.up')) + '" aria-label="' + esc(t('comb.up')) + '">' + icon('arrow_upward') + '</button>' +
        '<button type="button" class="icon-btn icon-btn--small" data-lib="merge-down" data-id="' + w.id + '" title="' + esc(t('comb.down')) + '" aria-label="' + esc(t('comb.down')) + '">' + icon('arrow_downward') + '</button></span>' : '') + '</li>';
  }
  // One-shots of the manual list that can be combined into a new work: [works] (2 or more, one library), else null
  function combinable(st) {
    var ones = st.manual.filter(function (w) { return w.oneshot; });
    if (ones.length < 2) return null;
    return ones.every(function (w) { return w.libraryId === ones[0].libraryId; }) ? ones : [];
  }
  // A name for the new work: the words the one-shots' titles start with, else the first one's title
  function combineName(ones) {
    var words = ones.map(function (w) { return String(w.title || '').split(/\s+/); });
    var common = [];
    for (var i = 0; i < words[0].length; i++) {
      var wd = words[0][i];
      if (!words.every(function (x) { return x[i] && x[i].toLowerCase() === wd.toLowerCase(); })) break;
      common.push(wd);
    }
    var name = common.join(' ').replace(/[\s\-–—:,.(\[#]+$/, '').trim();
    return name.length > 1 ? name : ones[0].title;
  }
  function startCombine() {
    var st = mergeState(), ones = combinable(st);
    if (!ones || !ones.length) return;
    openForm({
      title: t('comb.title', { count: ones.length }), submitLabel: t('comb.go'),
      fields: [
        { name: 'name', label: t('comb.name'), value: combineName(ones), help: t('comb.nameHelp', { library: ones[0].library }) },
        { name: 'title', label: t('comb.workTitle'), value: '', placeholder: t('comb.workTitlePh'), help: t('comb.workTitleHelp') }
      ],
      note: t('comb.note') + ' ' + ones.map(function (w, i) { return (i + 1) + '. ' + w.title; }).join(' · '),
      onSubmit: function (v) {
        if (!v.name) return Promise.reject(new Error(t('err.combineName')));
        return api('POST', '/api/files/combine', { library: ones[0].libraryId, name: v.name, title: v.title, order: ones.map(function (w) { return w.id; }) }).then(function (r) {
          st.job = r.job; st.result = null;
          A().toast(t('comb.started'));
          A().renderPage();
          pollMergeJob();
        });
      }
    });
  }
  /* ---- A merge suggestion as a board (File management and the external catalog) ----
   * Picking the work to keep, ticking works and putting them in separate merges only changes the suggestion's own
   * rows (nothing is stored, the page isn't drawn again): what to do is worked out from the rows when Merge is
   * pressed (boardPlan). "Split into several merges": each work gets a merge number, each merge its own kept work. */
  function boardRow(key, id, o) {
    var parts = Math.min(o.count, 6), opts = '';
    for (var i = 1; i <= parts; i++) opts += '<option value="' + i + '">' + esc(t('files.mergePart', { n: i })) + '</option>';
    return '<li class="merge-row' + (o.keep ? ' is-target' : '') + '" data-id="' + esc(id) + '"' + (o.oneshot ? ' data-oneshot="1"' : '') + '>' +
      '<select class="select select--compact merge-row__part" data-merge-part aria-label="' + esc(t('files.mergePartLabel')) + '">' + opts + '</select>' +
      '<label class="merge-row__keep" title="' + esc(o.keepTitle) + '"><input type="radio" name="mk|' + esc(key) + '|1" value="' + esc(id) + '" data-merge-keep' + (o.keep ? ' checked' : '') + (o.oneshot ? ' disabled' : '') + ' /><span class="small">' + esc(o.keepLabel) + '</span></label>' +
      '<label class="checkbox merge-row__pick"><input type="checkbox" data-merge-inc value="' + esc(id) + '"' + (o.include || o.keep ? ' checked' : '') + (o.keep ? ' disabled' : '') + ' />' + o.html + '</label></li>';
  }
  // The merges the rows say: [{ keep, ids (kept one included) }], each with 2 works or more; invalid: a merge
  // without a work that can be kept (only one-shots)
  function boardPlan(sec) {
    var split = sec.classList.contains('is-split'), parts = {}, order = [];
    $$('.merge-row', sec).forEach(function (r) {
      if (!$('[data-merge-inc]', r).checked) return;
      var p = split ? $('[data-merge-part]', r).value : '1';
      if (!parts[p]) { parts[p] = []; order.push(p); }
      parts[p].push(r);
    });
    var plan = [], invalid = false;
    order.sort().forEach(function (p) {
      var rows = parts[p];
      if (rows.length < 2) return;
      var keep = rows.filter(function (r) { return $('[data-merge-keep]', r).checked; })[0] || rows.filter(function (r) { return !r.dataset.oneshot; })[0];
      if (!keep) { invalid = true; return; }
      plan.push({ keep: keep.dataset.id, ids: rows.map(function (r) { return r.dataset.id; }) });
    });
    plan.invalid = invalid;
    return plan;
  }
  // After a change in a suggestion: radio groups per merge, one kept work per merge, its row marked; the button
  function boardSync(sec, changedRow) {
    var split = sec.classList.contains('is-split'), key = sec.dataset.key, rows = $$('.merge-row', sec), parts = {};
    rows.forEach(function (r) {
      var p = split ? $('[data-merge-part]', r).value : '1';
      $('[data-merge-keep]', r).name = 'mk|' + key + '|' + p;
      (parts[p] = parts[p] || []).push(r);
    });
    Object.keys(parts).forEach(function (p) {
      var on = parts[p].filter(function (r) { return $('[data-merge-keep]', r).checked; });
      if (on.length > 1) { var stay = on.indexOf(changedRow) !== -1 ? changedRow : on[0]; on.forEach(function (r) { if (r !== stay) $('[data-merge-keep]', r).checked = false; }); }
      // (a merge without a kept work: its first work that can be kept)
      if (!on.length) { var first = parts[p].filter(function (r) { return !r.dataset.oneshot; })[0]; if (first) $('[data-merge-keep]', first).checked = true; }
    });
    rows.forEach(function (r) {
      var k = $('[data-merge-keep]', r).checked, inc = $('[data-merge-inc]', r);
      r.classList.toggle('is-target', k);
      if (k) inc.checked = true;
      inc.disabled = k;
      r.classList.toggle('is-out', !inc.checked);
    });
    var plan = boardPlan(sec), btn = $('[data-board-go]', sec);
    if (!btn) return;
    // (one merge: how many works it joins — the ticked ones; several: how many merges)
    var n = split ? (plan.length ? plan[0].ids.length : 0) : $$('[data-merge-inc]', sec).filter(function (x) { return x.checked; }).length;
    btn.lastChild.textContent = split && plan.length > 1 ? t('files.mergeParts', { count: plan.length }) : t(sec.dataset.board === 'cat' ? 'cat.mergeN' : 'files.mergeN', { count: n });
    btn.disabled = !plan.length || plan.invalid || (sec.dataset.board === 'lib' && Boolean(mergeState().job));
  }
  // Starting to split: works with the same title (ignoring case, punctuation, a site's "(Official)"…) in the same
  // merge — a first proposal to correct; with one title only, the first half and the second half. Back to one
  // merge: all in merge 1.
  function boardProposeParts(sec, on) {
    var sels = $$('[data-merge-part]', sec);
    if (!on) { sels.forEach(function (s) { s.value = '1'; }); return; }
    var norm = function (r) { var a = $('.merge-row__what a', r); return (a ? a.textContent : '').toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/[\s!-\/:-@\[-`{-~‐-‧]+/g, ' ').trim(); }; // (ES5: ASCII punctuation, dashes and quotes)
    var seen = {}, next = 1;
    var parts = sels.map(function (s) { var k = norm(s.closest('.merge-row')); if (!seen[k]) seen[k] = Math.min(s.options.length, next++); return seen[k]; });
    if (Object.keys(seen).length < 2) parts = sels.map(function (s, i) { return i < Math.ceil(sels.length / 2) ? 1 : 2; });
    sels.forEach(function (s, i) { s.value = String(parts[i]); });
  }
  function boardSplitButton() { return '<button type="button" class="btn btn--text" data-lib="merge-split" title="' + esc(t('files.mergeSplitHelp')) + '">' + icon('call_split') + '<span>' + esc(t('files.mergeSplit')) + '</span></button>'; }
  // Change events of the boards (bound once: the page is drawn again often, its container stays)
  var boardsBound = false;
  function bindBoards() {
    if (boardsBound) return;
    boardsBound = true;
    document.addEventListener('change', function (e) {
      var tg = e.target, sec = tg.closest && tg.closest('.merge-group[data-board]');
      if (!sec || !(tg.hasAttribute('data-merge-keep') || tg.hasAttribute('data-merge-inc') || tg.hasAttribute('data-merge-part'))) return;
      boardSync(sec, tg.closest('.merge-row'));
    });
  }
  // "Delete the other folders when done": per suggestion / for the manual merge
  function mergeDeleteBox(st, key) {
    return '<label class="checkbox merge-delete"><input type="checkbox" data-merge-delete="' + esc(key) + '"' + (st.deleteSources[key] ? ' checked' : '') + ' />' +
      '<span>' + esc(t('files.deleteSources')) + '</span></label>';
  }
  function mergeRender() {
    var st = mergeState();
    var libs = A().state.libraries || [];
    var head = filesTabs('merge') + '<p class="page-lead">' + esc(t('files.mergeIntro')) + '</p>' +
      mergeJobHtml(st.job) + fileJobResult(st.result);
    // Manual merge: find works, add them, choose the one to keep
    var manual = '<section class="card card--wide merge-manual"><h2 class="card__title">' + esc(t('files.manualTitle')) + '</h2>' +
      '<p class="muted small">' + esc(t('files.manualHelp')) + '</p>' +
      '<label class="search-field">' + icon('search') + '<input type="search" id="merge-find" placeholder="' + esc(t('files.findWorks')) + '" value="' + esc(st.q) + '" /></label>' +
      (st.found ? (st.found.length ? '<ul class="merge-found">' + st.found.map(function (w) {
        var added = st.manual.some(function (x) { return x.id === w.id; });
        return '<li><span>' + esc(w.title) + ' <span class="muted small">' + esc([w.library, w.path, t(w.books === 1 ? 'lib.bookCount1' : 'lib.booksCount', { count: w.books })].filter(Boolean).join(' · ')) + '</span></span>' +
          '<button class="btn btn--text btn--small" data-lib="merge-add" data-id="' + w.id + '"' + (added ? ' disabled' : '') + '>' + icon('add') + esc(t(added ? 'files.added' : 'files.add')) + '</button></li>';
      }).join('') + '</ul>' : '<p class="muted small">' + esc(t('lib.noMatch')) + '</p>') : '') +
      (st.manual.length ? '<ul class="merge-list">' + st.manual.map(function (w) { return mergeRow('manual', w, st.manualTarget, true); }).join('') + '</ul>' +
        '<div class="merge-actions">' + mergeDeleteBox(st, 'manual') + '<button class="btn btn--primary" data-lib="merge-go" data-key="manual"' + (st.manual.length < 2 || !st.manualTarget || st.job ? ' disabled' : '') + '>' + icon('collections') + esc(t('files.mergeN', { count: st.manual.length })) + '</button>' +
        '<button class="btn btn--text" data-lib="merge-clear">' + esc(t('filter.clear')) + '</button></div>' : '') +
      (function () {
        // One-shots (single-chapter works) in the list: combined into one new work, each a chapter
        var ones = combinable(st);
        if (!ones) return '';
        return '<div class="merge-combine"><p class="muted small">' + esc(t(ones.length ? 'comb.help' : 'comb.libraries')) + '</p>' +
          '<button class="btn btn--outline" data-lib="merge-combine"' + (!ones.length || st.job ? ' disabled' : '') + '>' + icon('library_add') + esc(t('comb.button', { count: ones.length || st.manual.filter(function (w) { return w.oneshot; }).length })) + '</button></div>';
      })() +
      '</section>';
    var toolbar = '<div class="toolbar"><div class="toolbar__group">' +
      '<select class="select select--compact" id="merge-library" aria-label="' + esc(t('ren.library')) + '">' +
        '<option value="all"' + (st.library === 'all' ? ' selected' : '') + '>' + esc(t('nav.allLibraries')) + '</option>' +
        libs.map(function (l) { return '<option value="' + l.id + '"' + (st.library === l.id ? ' selected' : '') + '>' + esc(l.name) + '</option>'; }).join('') +
      '</select>' +
      '<button class="btn btn--primary btn--pill" data-lib="merge-check"' + (st.loading ? ' disabled' : '') + '>' + icon('search') + esc(t('files.findDuplicates')) + '</button>' +
    '</div></div>';
    var body;
    if (st.error) body = errorBanner(st.error);
    else if (st.loading || !st.data) body = spinner;
    else if (!st.data.groups.length) body = emptyState('check', t('files.noSuggestionsTitle'), t('files.noSuggestions'));
    else body = '<h2 class="section-title">' + esc(t('files.suggestions', { count: st.data.total })) + '</h2>' + st.data.groups.map(function (g) {
      return '<section class="card card--wide merge-group" data-key="' + esc(g.key) + '" data-board="lib">' +
        '<p class="merge-group__why">' + icon('dataset') + '<span>' + esc(reasonText(g)) + '</span></p>' +
        '<ul class="merge-list">' + g.works.map(function (w) {
          return boardRow(g.key, w.id, { count: g.works.length, keep: w.id === g.target, include: true, oneshot: w.oneshot, keepLabel: t('files.keep'), keepTitle: t('files.keepTitle'),
            html: '<span class="merge-row__what"><a href="#series/' + w.id + '">' + esc(w.title) + '</a>' +
              ' <span class="muted small">' + esc([w.library, w.path, t(w.books === 1 ? 'lib.bookCount1' : 'lib.booksCount', { count: w.books })].filter(Boolean).join(' · ')) + '</span>' +
              (w.oneshot ? ' <span class="badge">' + esc(t('lib.oneshot')) + '</span>' : '') + '</span>' });
        }).join('') + '</ul>' +
        '<div class="merge-actions">' + mergeDeleteBox(st, g.key) +
          '<button class="btn btn--primary" data-lib="merge-go" data-board-go data-key="' + esc(g.key) + '"' + (!g.target || st.job ? ' disabled' : '') + '>' + icon('collections') + '<span>' + esc(t('files.mergeN', { count: g.works.length })) + '</span></button>' +
          boardSplitButton() +
          '<button class="btn btn--text" data-lib="merge-dismiss" data-key="' + esc(g.key) + '">' + esc(t('files.notSame')) + '</button>' +
        '</div></section>';
    }).join('');
    return head + manual + toolbar + body;
  }
  var mergeFindTimer = null;
  function mergeMount(el) {
    var st = mergeState();
    var lib = $('#merge-library', el);
    if (lib) lib.addEventListener('change', function () { st.library = lib.value; loadMergeSuggestions(); });
    var find = $('#merge-find', el);
    if (find) find.addEventListener('input', function () {
      st.q = find.value;
      clearTimeout(mergeFindTimer);
      mergeFindTimer = setTimeout(function () {
        if (!st.q.trim()) { st.found = null; return A().renderPage(); }
        api('GET', '/api/files/works?' + Store.qs({ q: st.q })).then(function (r) {
          st.found = r.works;
          A().renderPage();
          var again = $('#merge-find'); if (again) { again.focus(); var v = again.value; again.value = ''; again.value = v; }
        }, function () {});
      }, 300);
    });
    bindBoards();
    // (bound once: #content stays between drawings, so a listener added at every drawing would run many times)
    if (mergeBound) return;
    mergeBound = true;
    document.addEventListener('change', function (e) {
      var tg = e.target, key;
      if (!isFilesRoute() || !tg.closest('.merge-manual, .merge-group')) return;
      if ((key = tg.dataset.mergeTarget) === 'manual') { mergeState().manualTarget = tg.value; return A().renderPage(); }
      if ((key = tg.dataset.mergeDelete)) { mergeState().deleteSources[key] = tg.checked; return; }
      if ((key = tg.dataset.mergeInclude) === 'manual' && !tg.checked) { var ms0 = mergeState(); ms0.manual = ms0.manual.filter(function (w) { return w.id !== tg.value; }); return A().renderPage(); }
    });
  }
  var mergeBound = false;
  // A suggestion's Merge: the merges its rows say (one, or several when split), confirmed, then queued
  function startBoardMerge(key, btn) {
    var st = mergeState(), sec = btn.closest('.merge-group'), g = st.data.groups.filter(function (x) { return x.key === key; })[0];
    if (!sec || !g) return;
    var plan = boardPlan(sec);
    if (!plan.length || plan.invalid) return A().toast(t(plan.invalid ? 'files.mergeNoKeep' : 'files.mergeNothing'));
    var byId = {}; g.works.forEach(function (w) { byId[w.id] = w; });
    var del = Boolean(st.deleteSources[key]);
    var lines = plan.map(function (x) { var tw = byId[x.keep]; return t('files.mergePlanLine', { count: x.ids.length - 1, title: tw.title, path: tw.path }); });
    var msg = plan.length === 1 ? t(del ? 'files.mergeConfirmDelete' : 'files.mergeConfirm', { count: plan[0].ids.length - 1, title: byId[plan[0].keep].title, path: byId[plan[0].keep].path })
      : t('files.mergePlanConfirm', { count: plan.length }) + '\n\n' + lines.join('\n') + (del ? '\n\n' + t('files.mergePlanDelete') : '') + '\n\n' + t('files.mergePlanApart');
    if (!confirm(msg)) return;
    btn.disabled = true;
    return api('POST', '/api/files/merge-plan', { merges: plan.map(function (x) { return { target: x.keep, sources: x.ids.filter(function (id) { return id !== x.keep; }) }; }), deleteSources: del, apart: plan.length > 1 }).then(function (r) {
      st.job = r.jobs[r.jobs.length - 1]; st.result = null; // (queued in order: the last one ends last)
      A().toast(t(plan.length > 1 ? 'files.mergesStarted' : 'files.mergeStarted', { count: plan.length }));
      A().renderPage();
      pollMergeJob();
    }, function (e) { btn.disabled = false; A().toast(A().errMsg(e)); });
  }
  function mergeEnter() {
    var st = mergeState();
    if (!st.data && !st.loading) loadMergeSuggestions();
    if (st.job) pollMergeJob();
  }
  function startMerge(key) {
    var st = mergeState();
    var target, sources, works;
    if (key === 'manual') { works = st.manual; target = st.manualTarget; sources = works.map(function (w) { return w.id; }); }
    else {
      var g = st.data.groups.filter(function (x) { return x.key === key; })[0];
      var ch = st.choice[key];
      works = g.works; target = ch.target;
      sources = g.works.filter(function (w) { return ch.include[w.id]; }).map(function (w) { return w.id; });
    }
    sources = sources.filter(function (id) { return id !== target; });
    var tw = works.filter(function (w) { return w.id === target; })[0];
    if (!tw || !sources.length) return;
    var del = Boolean(st.deleteSources[key]);
    if (!confirm(t(del ? 'files.mergeConfirmDelete' : 'files.mergeConfirm', { count: sources.length, title: tw.title, path: tw.path }))) return;
    return api('POST', '/api/files/merge', { target: target, sources: sources, deleteSources: del }).then(function (r) {
      st.job = r.job; st.result = null;
      A().toast(t('files.mergeStarted'));
      A().renderPage();
      pollMergeJob();
    }, fail);
  }

  /* ================= EXTERNAL CATALOG ================= */
  // #catalog: every work found on the external sources (merged ones once), marked when the library has it;
  // #catalog/work?key=: one work with each source's chapter list; #catalog/merge (admins): merge suggestions;
  // #catalog/sources (admins): the sites crawled, their settings and crawls.
  function isCatalogRoute() { return A().parseRoute().name === 'catalog'; }
  function catalogTabs(active) {
    var tab = function (id, href, ic, key) {
      return '<a class="tab' + (active === id ? ' is-active' : '') + '" href="' + href + '"' + (active === id ? ' aria-current="page"' : '') + '>' + icon(ic) + esc(t(key)) + '</a>';
    };
    return '<h1 class="page-title">' + esc(t('nav.catalog')) + '</h1>' +
      '<nav class="tabs files-tabs" aria-label="' + esc(t('nav.catalog')) + '">' +
        tab('browse', '#catalog', 'travel_explore', 'cat.tabBrowse') +
        tab('merge', '#catalog/merge', 'collections', 'cat.tabSuggestions') + tab('merged', '#catalog/merged', 'done_all', 'cat.tabSaved') +
        tab('sources', '#catalog/sources', 'dataset', 'cat.tabSources') +
        tab('matches', '#catalog/matches', 'link', 'cm.tab') +
        tab('files', '#catalog/files', 'description', 'cat.tabFiles') +
      '</nav>';
  }

  /* ---- Catalog → Library matches: every catalog work ↔ library work pair in one place ----
   * Views: matched pairs (found by a site's address, by title, or set by hand), library works no catalog work is
   * matched with, and pairs rejected with "Not this work". A match can be confirmed (kept even if titles change),
   * changed to another library work, removed, or set by hand (a search under the row). */
  function cmState() {
    if (!cache.catMatches) cache.catMatches = { view: 'matched', library: '', by: '', side: 'library', count: '', q: '', data: null, items: [], loading: false, error: null, pick: null, busy: false };
    return cache.catMatches;
  }
  var onMatchesTab = function () { var r = A().parseRoute(); return r.name === 'catalog' && r.param === 'matches'; };
  function loadCatMatches(more) {
    var st = cmState();
    var offset = more ? st.items.length : 0;
    st.loading = true; st.error = null;
    if (!more) st.pick = null;
    if (onMatchesTab()) A().renderPage();
    return api('GET', '/api/catalog/matches?' + Store.qs({ view: st.view, library: st.library, by: st.view === 'matched' ? st.by : '', side: st.view === 'matched' && st.count ? st.side : '', count: st.view === 'matched' ? st.count : '', q: st.q, offset: offset, limit: 100 }))
      .then(function (r) { st.data = r; st.items = more ? st.items.concat(r.items) : r.items; }, function (e) { st.error = e; })
      .then(function () { st.loading = false; if (onMatchesTab()) A().renderPage(); });
  }
  function cmBy(by) {
    var ic = by === 'manual' ? 'push_pin' : by === 'link' ? 'link' : 'title';
    return '<span class="badge' + (by === 'title' ? ' badge--warn' : '') + '" title="' + esc(t('cm.byHelp.' + by)) + '">' + icon(ic) + esc(t('cm.by.' + by)) + '</span>';
  }
  function cmEdition(e) { return e && e !== 'base' ? ' <span class="badge">' + esc(t('edition.' + e)) + '</span>' : ''; }
  function cmSeries(s) {
    return '<a href="#series/' + esc(s.id) + '">' + esc(s.title) + '</a>' + cmEdition(s.edition) + ' <span class="muted small">· ' + esc(s.library) + (s.path ? ' · ' + esc(s.path) : '') + '</span>';
  }
  function cmPicker(st) {
    var p = st.pick;
    var results = p.loading ? spinner : p.error ? errorBanner(p.error) : !p.results ? '' : !p.results.length ? '<p class="muted small">' + esc(t('cm.pickNone')) + '</p>' :
      '<ul class="cm-pick-list">' + p.results.map(function (x) {
        return '<li><button type="button" class="btn btn--text" data-lib="cm-pick" data-value="' + esc(x.value) + '">' + icon(p.mode === 'catalog' ? 'travel_explore' : 'folder') + esc(x.label) + '</button> <span class="muted small">' + esc(x.note) + '</span></li>';
      }).join('') + '</ul>';
    return '<div class="cm-picker"><label class="field"><span>' + esc(t(p.mode === 'catalog' ? 'cm.pickCatalog' : 'cm.pickLibrary')) + '</span>' +
      '<input type="search" id="cm-pick-q" value="' + esc(p.q) + '" autocomplete="off" /></label>' + results +
      '<button type="button" class="btn btn--text btn--small" data-lib="cm-pick-cancel">' + esc(t('common.cancel')) + '</button></div>';
  }
  function catalogMatches() {
    var st = cmState(), d = st.data, libs = A().state.libraries || [];
    var c = (d && d.counts) || {};
    var view = function (id, ic) {
      return '<button type="button" class="btn btn--pill btn--small ' + (st.view === id ? 'btn--primary' : 'btn--outline') + '" data-lib="cm-view" data-view="' + id + '" aria-pressed="' + (st.view === id) + '">' + icon(ic) + esc(t('cm.view.' + id)) +
        (c[id] != null ? ' (' + c[id] + ')' : '') + '</button>';
    };
    var head = catalogTabs('matches') + '<p class="page-lead">' + esc(t('cm.intro')) + '</p>' +
      '<div class="cm-views" role="group" aria-label="' + esc(t('cm.tab')) + '">' + view('matched', 'link') + view('library', 'library_books') + view('rejected', 'link_off') + '</div>' +
      '<div class="toolbar">' +
        '<label class="search-field">' + icon('search') + '<input type="search" id="cm-q" placeholder="' + esc(t('cm.search')) + '" aria-label="' + esc(t('cm.search')) + '" value="' + esc(st.q) + '" /></label>' +
        '<div class="toolbar__group">' +
        '<select class="select select--compact" id="cm-library" aria-label="' + esc(t('ren.library')) + '"><option value="">' + esc(t('nav.allLibraries')) + '</option>' +
          libs.map(function (l) { return '<option value="' + esc(l.id) + '"' + (st.library === l.id ? ' selected' : '') + '>' + esc(l.name) + '</option>'; }).join('') + '</select>' +
        (st.view === 'matched' ? '<select class="select select--compact" id="cm-by" aria-label="' + esc(t('cm.byLabel')) + '"><option value="">' + esc(t('cm.byAny')) + '</option>' +
          ['link', 'title', 'manual'].map(function (b) { return '<option value="' + b + '"' + (st.by === b ? ' selected' : '') + '>' + esc(t('cm.by.' + b)) + '</option>'; }).join('') + '</select>' +
          // How many matches the library work has (catalog works matched with it), or the catalog work has
          '<select class="select select--compact" id="cm-side" aria-label="' + esc(t('cm.sideLabel')) + '">' +
            ['library', 'catalog'].map(function (s) { return '<option value="' + s + '"' + (st.side === s ? ' selected' : '') + '>' + esc(t('cm.side.' + s)) + '</option>'; }).join('') + '</select>' +
          '<select class="select select--compact" id="cm-count" aria-label="' + esc(t('cm.countLabel')) + '">' +
            [['', 'cm.count.any'], ['1', 'cm.count.one'], ['2+', 'cm.count.several'], ['2', 'cm.count.exactly'], ['3', 'cm.count.exactly'], ['4+', 'cm.count.atLeast']].map(function (o) {
              return '<option value="' + o[0] + '"' + (st.count === o[0] ? ' selected' : '') + '>' + esc(t(o[1], { count: parseInt(o[0], 10) || 0 })) + '</option>';
            }).join('') + '</select>' : '') +
      '</div></div>';
    if (st.error) return head + errorBanner(st.error);
    if (!d) return head + spinner;
    if (st.view === 'matched' && c.title && !st.by) head += '<p class="notice notice--info small">' + esc(t('cm.titleNote', { count: c.title })) + '</p>';
    if (st.view === 'matched' && c.several && c.several.library && !st.count) head += '<p class="notice notice--info small">' + esc(t('cm.severalNote', { count: c.several.library })) +
      ' <button type="button" class="btn btn--text btn--small" data-lib="cm-several">' + esc(t('cm.severalShow')) + '</button></p>';
    if (!st.items.length) return head + (st.loading ? spinner : emptyState(st.view === 'rejected' ? 'link_off' : 'check', '', t('cm.empty.' + st.view)));
    var rows = st.items.map(function (r, i) {
      var id = st.view + ':' + i, picking = st.pick && st.pick.row === id;
      var acts = '', body;
      if (st.view === 'matched') {
        body = '<div class="cm-row__side"><a href="#catalog/work?key=' + encodeURIComponent(r.key) + '">' + esc(r.title) + '</a>' + cmEdition(r.edition) +
            ' <span class="muted small">· ' + esc(r.sites.join(', ')) + ' · ' + esc(t('cat.chapters', { count: r.chapters })) + '</span>' +
            (r.catMatches > 1 ? ' <span class="badge badge--warn" title="' + esc(t('cm.catManyHelp')) + '">' + esc(t('cm.catMany', { count: r.catMatches })) + '</span>' : '') + '</div>' +
          '<span class="cm-row__arrow" aria-hidden="true">⇄</span><div class="cm-row__side">' + cmSeries(r.series) +
            (r.libMatches > 1 ? ' <span class="badge badge--warn" title="' + esc(t('cm.libManyHelp')) + '">' + esc(t('cm.libMany', { count: r.libMatches })) + '</span>' : '') + '</div>' + cmBy(r.by);
        acts = (r.by === 'title' ? '<button type="button" class="btn btn--text btn--small" data-lib="cm-confirm" data-row="' + i + '" title="' + esc(t('cm.confirmHelp')) + '">' + icon('push_pin') + esc(t('cm.confirm')) + '</button>' : '') +
          '<button type="button" class="btn btn--text btn--small" data-lib="cm-change" data-row="' + i + '">' + icon('swap_horiz') + esc(t('cm.change')) + '</button>' +
          '<button type="button" class="btn btn--text btn--small btn--danger" data-lib="cm-remove" data-row="' + i + '" title="' + esc(t('cat.unmatchHelp')) + '">' + icon('link_off') + esc(t('cat.unmatch')) + '</button>';
      } else if (st.view === 'library') {
        body = '<div class="cm-row__side">' + cmSeries(r) + '</div>';
        acts = '<button type="button" class="btn btn--text btn--small" data-lib="cm-match" data-row="' + i + '">' + icon('add_link') + esc(t('cm.match')) + '</button>';
      } else {
        body = '<div class="cm-row__side">' + esc(r.title) + (r.sites.length ? ' <span class="muted small">· ' + esc(r.sites.join(', ')) + '</span>' : '') + '</div>' +
          '<span class="cm-row__arrow" aria-hidden="true">≠</span><div class="cm-row__side">' + cmSeries(r.series) + '</div>';
        acts = '<button type="button" class="btn btn--text btn--small" data-lib="cm-undo" data-row="' + i + '">' + icon('undo') + esc(t('cm.undo')) + '</button>';
      }
      return '<li class="cm-row"><div class="cm-row__main">' + body + '</div><div class="cm-row__actions">' + acts + '</div>' + (picking ? cmPicker(st) : '') + '</li>';
    }).join('');
    var more = st.items.length < d.total ? '<div class="load-more"><button type="button" class="btn btn--outline btn--pill" data-lib="cm-more"' + (st.loading ? ' disabled' : '') + '>' + esc(t('cm.more', { shown: st.items.length, total: d.total })) + '</button></div>' : '';
    return head + '<p class="muted small">' + esc(t('cm.total', { count: d.total })) + '</p><ul class="cm-list">' + rows + '</ul>' + more;
  }
  function cmSearch() {
    var st = cmState(), p = st.pick;
    if (!p) return;
    var q = p.q.trim();
    if (!q) { p.results = null; return A().renderPage(); }
    var seq = p.seq = (p.seq || 0) + 1;
    p.loading = true; A().renderPage();
    var req = p.mode === 'catalog'
      ? api('GET', '/api/catalog?' + Store.qs({ q: q, limit: 12 })).then(function (r) {
          return (r.items || []).reduce(function (all, it) {
            var vs = it.versions && it.versions.length > 1 ? it.versions : [{ key: it.key, edition: it.edition || 'base' }];
            return all.concat(vs.map(function (v) { return { value: v.key, label: it.title + (v.edition && v.edition !== 'base' ? ' (' + t('edition.' + v.edition) + ')' : ''), note: (it.sources || []).map(function (s) { return s.name; }).join(', ') + (it.inLibrary ? ' · ' + t('cm.alreadyWith', { title: it.inLibrary.title }) : '') }; }));
          }, []);
        })
      : api('GET', '/api/files/works?' + Store.qs({ q: q })).then(function (r) {
          return (r.works || []).map(function (w) { return { value: w.id, label: w.title + (w.edition && w.edition !== 'base' ? ' (' + t('edition.' + w.edition) + ')' : ''), note: w.library + ' · ' + w.path }; });
        });
    req.then(function (list) { if (p.seq === seq) { p.results = list; p.error = null; } }, function (e) { if (p.seq === seq) p.error = e; })
      .then(function () { if (p.seq === seq) { p.loading = false; if (onMatchesTab()) { A().renderPage(); var inp = $('#cm-pick-q'); if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); } } } });
  }
  function cmAct(method, url, body, done) {
    var st = cmState();
    if (st.busy) return;
    st.busy = true;
    api(method, url, body).then(function () { A().toast(t(done)); cache.catalog && (cache.catalog.items = null); return loadCatMatches(); }, function (e) { A().toast(A().errMsg(e)); })
      .then(function () { st.busy = false; });
  }
  var cmBound = false;
  function catalogMatchesMount() {
    if (cmBound) return;
    cmBound = true;
    var qTimer = null, pTimer = null;
    document.addEventListener('input', function (e) {
      if (!onMatchesTab()) return;
      var st = cmState();
      if (e.target.id === 'cm-q') {
        st.q = e.target.value; clearTimeout(qTimer);
        qTimer = setTimeout(function () { loadCatMatches().then(function () { var inp = $('#cm-q'); if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); } }); }, 300);
      }
      if (e.target.id === 'cm-pick-q' && st.pick) { st.pick.q = e.target.value; clearTimeout(pTimer); pTimer = setTimeout(cmSearch, 300); }
    });
    document.addEventListener('change', function (e) {
      if (!onMatchesTab()) return;
      var st = cmState();
      if (e.target.id === 'cm-library') { st.library = e.target.value; loadCatMatches(); }
      if (e.target.id === 'cm-by') { st.by = e.target.value; loadCatMatches(); }
      if (e.target.id === 'cm-side') { st.side = e.target.value; if (st.count) loadCatMatches(); }
      if (e.target.id === 'cm-count') { st.count = e.target.value; loadCatMatches(); }
    });
    document.addEventListener('click', function (e) {
      var b = e.target.closest('[data-lib^="cm-"]');
      if (!b || !onMatchesTab()) return;
      var st = cmState(), r = b.dataset.row != null ? st.items[Number(b.dataset.row)] : null;
      switch (b.dataset.lib) {
        case 'cm-view': st.view = b.dataset.view; st.items = []; st.data = st.data && Object.assign({}, st.data, { total: 0 }); return loadCatMatches();
        case 'cm-more': return loadCatMatches(true);
        case 'cm-several': st.side = 'library'; st.count = '2+'; return loadCatMatches();
        case 'cm-confirm': return cmAct('POST', '/api/catalog/matches', { key: r.key, series: r.series.id }, 'cm.confirmedDone');
        case 'cm-remove':
          if (!confirm(t('cat.unmatchConfirm', { title: r.series.title }))) return;
          return cmAct('POST', '/api/catalog/matches/remove', { key: r.key, series: r.series.id }, 'cat.unmatchedDone');
        case 'cm-undo': return cmAct('POST', '/api/catalog/in-library/unmatch', { key: r.key, series: r.series.id, undo: true }, 'cat.rematchedDone');
        case 'cm-change': case 'cm-match': {
          var row = st.view + ':' + b.dataset.row;
          st.pick = { row: row, item: r, mode: b.dataset.lib === 'cm-match' ? 'catalog' : 'library', q: b.dataset.lib === 'cm-match' ? r.title : '', results: null };
          A().renderPage();
          var inp = $('#cm-pick-q'); if (inp) inp.focus();
          if (st.pick.q) cmSearch();
          return;
        }
        case 'cm-pick-cancel': st.pick = null; return A().renderPage();
        case 'cm-pick': {
          var p = st.pick; if (!p) return;
          var body = p.mode === 'catalog' ? { key: b.dataset.value, series: p.item.id } : { key: p.item.key, series: b.dataset.value };
          return cmAct('POST', '/api/catalog/matches', body, 'cm.matchedDone');
        }
      }
    });
  }
  function catState() {
    if (!cache.catalog) {
      var view = 'grid'; try { view = localStorage.getItem('thoth.catView') === 'list' ? 'list' : 'grid'; } catch (e) { /* no storage */ }
      cache.catalog = { q: '', source: '', inLibrary: '', chapters: '', genre: '', sort: 'title', type: '', status: '', sites: '', lacks: '', updated: '', with: '', without: '', author: '', more: false, view: view,
        items: null, total: 0, error: null, loading: false, facets: null, seq: 0 };
    }
    return cache.catalog;
  }
  var catCover = function (key) { return '/api/catalog/cover?key=' + encodeURIComponent(key); };
  // A source's own icon (its site's), with the generic one underneath in case the site has none
  function sourceIconHtml(id, cls) {
    return '<span class="' + (cls || '') + ' src-icon">' + icon('travel_explore') + '<img alt="" loading="lazy" src="/api/catalog/sources/' + encodeURIComponent(id) + '/icon" onerror="this.remove()" /></span>';
  }
  function catalogCard(it) {
    return '<article class="media-card cat-card">' +
      '<a class="media-card__link" href="#catalog/work?key=' + encodeURIComponent(it.key) + '">' +
        '<div class="cover">' + (it.cover ? '<img class="cover__img" loading="lazy" decoding="async" alt="" src="' + catCover(it.coverKey) + '" />' : '') + placeholder('cbz') +
          '<span class="cat-card__marks">' +
            (it.inLibrary ? '<span class="cat-card__have" title="' + esc(t('cat.inLibraryAs', { title: it.inLibrary.title })) + '">' + icon('check') + esc(t('cat.inLibrary')) + '</span>' : '') +
            (it.inJobs ? '<span class="cat-card__job" title="' + esc(t('cat.inJobsAs', { jobs: it.inJobs.map(function (j) { return j.name; }).join(', ') })) + '">' + icon('download') + esc(t('cat.inJob')) + '</span>' : '') +
          '</span></div>' +
        '<div class="media-card__body"><h3 class="media-card__title">' + esc(it.title) + '</h3>' +
          '<p class="media-card__meta cat-card__meta">' + it.sources.map(function (s) { return sourceIconHtml(s.sourceId, 'src-icon--xs'); }).join('') + '<span>' + esc([it.sources.map(function (s) { return s.name; }).join(', '), it.chapters ? t('cat.chapters', { count: it.chapters }) : '',
            it.versions && it.versions.length > 1 ? t('lib.versions', { count: it.versions.length }) : ''].filter(Boolean).join(' · ')) + '</span></p></div>' +
      '</a></article>';
  }
  // The list's filters as query parameters (also for its exports)
  var CAT_FILTERS = ['q', 'source', 'lacks', 'inLibrary', 'chapters', 'genre', 'type', 'status', 'sites', 'updated', 'with', 'without', 'author', 'only', 'sort'];
  function catFilterParams() { var st = catState(), o = {}; CAT_FILTERS.forEach(function (k) { if (st[k]) o[k] = st[k]; }); return o; }
  // A row of the list view: cover, title, its sites (links), chapters, last update
  function catalogRow(it) {
    return '<li class="cat-row"><a class="cat-row__cover" href="#catalog/work?key=' + encodeURIComponent(it.key) + '" tabindex="-1">' + (it.cover ? '<img loading="lazy" decoding="async" alt="" src="' + catCover(it.coverKey) + '" />' : icon('image')) + '</a>' +
      '<div class="cat-row__body"><a class="cat-row__title" href="#catalog/work?key=' + encodeURIComponent(it.key) + '">' + esc(it.title) + '</a>' +
        (it.inLibrary ? ' <span class="badge badge--success" title="' + esc(t('cat.inLibraryAs', { title: it.inLibrary.title })) + '">' + icon('check') + esc(t('cat.inLibrary')) + '</span>' : '') +
        (it.inJobs ? ' <span class="badge badge--primary" title="' + esc(t('cat.inJobsAs', { jobs: it.inJobs.map(function (j) { return j.name; }).join(', ') })) + '">' + icon('download') + esc(t('cat.inJob')) + '</span>' : '') +
        '<p class="muted small">' + esc([it.type, it.status && it.status !== 'unknown' ? t('series.status.' + it.status) : '', it.chapters ? t('cat.chapters', { count: it.chapters }) : '', it.lastChapter ? t('cat.latestChapter', { n: it.lastChapter }) : '',
          it.updatedAt ? A().fmtDate(it.updatedAt) : ''].filter(Boolean).join(' · ')) + '</p>' +
        '<p class="cat-row__sites small">' + it.sources.map(function (x) { return x.url ? '<a href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer">' + sourceIconHtml(x.sourceId, 'src-icon--xs') + esc(x.name) + '</a>' : esc(x.name); }).join(' ') + '</p>' +
      '</div></li>';
  }
  function fetchCatalog(append) {
    var st = catState();
    var seq = ++st.seq;
    st.loading = true;
    var grid = $('#cat-grid');
    if (grid && !append) { grid.classList.add('is-loading'); }
    // (Load more: never the same work twice, even when works were merged meanwhile — Store.catalogPage)
    return Store.catalogPage(catFilterParams(), append ? st.items : [], st.ver).then(function (r) {
      if (seq !== st.seq) return;
      st.items = r.items; st.total = r.total; st.ver = r.ver; st.error = null;
    }, function (e) { if (seq === st.seq) st.error = e; }).then(function () { if (seq === st.seq) { st.loading = false; renderCatalogGrid(); } });
  }
  function renderCatalogGrid() {
    var el = $('#cat-grid');
    if (!el) return;
    var st = catState();
    var html;
    if (st.error) html = errorBanner(st.error);
    else if (!st.items) html = spinner;
    else if (!st.items.length) html = emptyState('travel_explore', st.facets && !st.facets.sources.length ? t('cat.noSourcesTitle') : '', st.facets && !st.facets.sources.length ? t(isAdmin() ? 'cat.noSourcesAdmin' : 'cat.noSources') : t('lib.noMatch'));
    else html = '<p class="muted small grid-count">' + esc(t('cat.count', { count: st.total })) + '</p>' + (st.view === 'list' ? '<ul class="cat-rows">' + st.items.map(catalogRow).join('') + '</ul>' : grid(st.items.map(catalogCard))) +
      (st.items.length < st.total ? '<div class="load-more"><button class="btn btn--outline btn--pill" data-lib="cat-more"' + (st.loading ? ' disabled' : '') + '>' + esc(t('lib.loadMore')) + '</button></div>' : '');
    el.innerHTML = html;
    el.classList.toggle('is-loading', false);
    renderIcons(el);
    markSelection();
    lockCatCards(); // (works being merged stay locked when the list is drawn again, e.g. Load more)
    A().restoreScroll();
  }
  // Works with or without chapters found (Browse and Merge)
  function catChaptersSelect(id, cur, attrs) {
    var opt = function (v, label) { return '<option value="' + v + '"' + (v === (cur || '') ? ' selected' : '') + '>' + esc(label) + '</option>'; };
    return '<select class="select select--compact" id="' + id + '"' + (attrs || '') + ' aria-label="' + esc(t('cat.chaptersFilter')) + '" title="' + esc(t('cat.chaptersFilter')) + '">' +
      opt('', t('cat.chaptersAll')) + opt('yes', t('cat.chaptersYes')) + opt('no', t('cat.chaptersNo')) + '</select>';
  }
  function catalogBrowse() {
    var st = catState(), fc = st.facets;
    var opt = function (v, label, cur) { return '<option value="' + esc(v) + '"' + (v === cur ? ' selected' : '') + '>' + esc(label) + '</option>'; };
    return catalogTabs('browse') +
      '<p class="page-lead">' + esc(t('cat.intro')) + (fc ? ' ' + esc(t('cat.summary', { total: fc.total, have: fc.inLibrary })) : '') + '</p>' +
      '<div class="toolbar">' +
        '<label class="search-field">' + icon('search') + '<input type="search" id="cat-q" placeholder="' + esc(t('cat.searchPlaceholder')) + '" value="' + esc(st.q) + '" /></label>' +
        '<div class="toolbar__group">' +
          '<select class="select select--compact" id="cat-source" aria-label="' + esc(t('cat.source')) + '">' + opt('', t('cat.allSources'), st.source) +
            ((fc && fc.sources) || []).map(function (s) { return opt(s.id, s.name + ' (' + s.works + ')', st.source); }).join('') + '</select>' +
          '<select class="select select--compact" id="cat-have" aria-label="' + esc(t('cat.inLibrary')) + '">' + opt('', t('cat.haveAll'), st.inLibrary) + opt('yes', t('cat.haveYes'), st.inLibrary) + opt('no', t('cat.haveNo'), st.inLibrary) + '</select>' +
          catChaptersSelect('cat-chapters', st.chapters) +
          '<select class="select select--compact" id="cat-genre" aria-label="' + esc(t('filter.genre')) + '">' + opt('', t('cat.allGenres'), st.genre) +
            ((fc && fc.genres) || []).map(function (g) { return opt(g.name, g.name + ' (' + g.count + ')', st.genre); }).join('') + '</select>' +
          '<select class="select select--compact" id="cat-sort" aria-label="' + esc(t('lib.sort')) + '">' + opt('title', t('lib.sortTitle'), st.sort) + opt('updated', t('cat.sortUpdated'), st.sort) + opt('chapters', t('cat.sortChapters'), st.sort) + opt('sites', t('cat.sortSites'), st.sort) + '</select>' +
          '<button type="button" class="btn btn--outline btn--small" data-lib="cat-more-filters" aria-expanded="' + (st.more ? 'true' : 'false') + '">' + icon('tune') + esc(t('cat.moreFilters')) + (catAdvancedCount() ? ' (' + catAdvancedCount() + ')' : '') + '</button>' +
          '<div class="seg" role="group" aria-label="' + esc(t('cat.view')) + '">' +
            '<button type="button" class="icon-btn' + (st.view !== 'list' ? ' is-active' : '') + '" data-lib="cat-view" data-view="grid" aria-pressed="' + (st.view !== 'list') + '" title="' + esc(t('cat.viewGrid')) + '" aria-label="' + esc(t('cat.viewGrid')) + '">' + icon('grid_view') + '</button>' +
            '<button type="button" class="icon-btn' + (st.view === 'list' ? ' is-active' : '') + '" data-lib="cat-view" data-view="list" aria-pressed="' + (st.view === 'list') + '" title="' + esc(t('cat.viewList')) + '" aria-label="' + esc(t('cat.viewList')) + '">' + icon('view_list') + '</button>' +
          '</div>' + selButton('cat') +
        '</div>' +
      '</div>' +
      (st.more ? catAdvancedPanel() : '') +
      (st.only ? '<p class="notice notice--info small cat-only">' + icon('tune') + '<span class="notice__text">' + esc(st.onlyTitle ? t('cat.onlyFor', { title: st.onlyTitle }) : t('cat.only')) + ' ' + esc(t('cat.onlyHelp')) + '</span>' +
        ' <a class="btn btn--text btn--small" href="#catalog">' + icon('close') + esc(t('cat.onlyClear')) + '</a></p>' : '') +
      '<div id="cat-grid"></div>';
  }
  var CAT_ADV = ['type', 'status', 'sites', 'lacks', 'updated', 'with', 'without', 'author'];
  function catAdvancedCount() { var st = catState(); return CAT_ADV.filter(function (k) { return st[k]; }).length; }
  // More filters: type, status, how many sites, a site that lacks it, recent updates, genres/tags it must (not) have,
  // an author; and the filtered list as a file
  function catAdvancedPanel() {
    var st = catState(), fc = st.facets || {};
    var opt = function (v, label, cur) { return '<option value="' + esc(v) + '"' + (String(v) === String(cur) ? ' selected' : '') + '>' + esc(label) + '</option>'; };
    var sel = function (id, key, label, options) { return '<label class="field field--inline"><span>' + esc(label) + '</span><select class="select select--compact" id="' + id + '" data-cat-adv="' + key + '">' + options + '</select></label>'; };
    var txt = function (id, key, label, ph) { return '<label class="field field--inline"><span>' + esc(label) + '</span><input type="text" id="' + id + '" data-cat-adv="' + key + '" value="' + esc(st[key]) + '" placeholder="' + esc(ph || '') + '" list="cat-genre-list" autocomplete="off" /></label>'; };
    var exp = function (fmt) { return '<a class="btn btn--outline btn--small" href="/api/catalog/export.' + fmt + '?' + Store.qs(catFilterParams()) + '" download>' + icon('download') + esc(t('cat.export', { format: fmt.toUpperCase() })) + '</a>'; };
    return '<section class="cat-adv panel">' +
      '<div class="cat-adv__grid">' +
        sel('cat-type', 'type', t('cat.type'), opt('', t('cat.any'), st.type) + (fc.types || []).map(function (x) { return opt(x.name, x.name + ' (' + x.count + ')', st.type); }).join('')) +
        sel('cat-status', 'status', t('cat.status'), opt('', t('cat.any'), st.status) + (fc.statuses || []).map(function (x) { return opt(x.name, t('series.status.' + x.name) + ' (' + x.count + ')', st.status); }).join('')) +
        sel('cat-sites', 'sites', t('cat.sitesCount'), opt('', t('cat.any'), st.sites) + opt('1', t('cat.sites1'), st.sites) + opt('2', t('cat.sites2'), st.sites) + opt('3', t('cat.sites3'), st.sites)) +
        sel('cat-lacks', 'lacks', t('cat.lacks'), opt('', t('cat.any'), st.lacks) + ((fc.sources) || []).map(function (x) { return opt(x.id, x.name, st.lacks); }).join('')) +
        sel('cat-updated', 'updated', t('cat.updatedWithin'), opt('', t('cat.any'), st.updated) + opt('day', t('cat.updatedDay'), st.updated) + opt('week', t('cat.updatedWeek'), st.updated) + opt('month', t('cat.updatedMonth'), st.updated)) +
        txt('cat-with', 'with', t('cat.with'), t('cat.genresPh')) + txt('cat-without', 'without', t('cat.without'), t('cat.genresPh')) +
        '<label class="field field--inline"><span>' + esc(t('cat.author')) + '</span><input type="text" id="cat-author" data-cat-adv="author" value="' + esc(st.author) + '" autocomplete="off" /></label>' +
      '</div>' +
      '<datalist id="cat-genre-list">' + ((fc.genres) || []).map(function (g) { return '<option value="' + esc(g.name) + '"></option>'; }).join('') + '</datalist>' +
      '<div class="cat-adv__foot">' + (catAdvancedCount() ? '<button type="button" class="btn btn--text btn--small" data-lib="cat-clear-filters">' + icon('close') + esc(t('cat.clearFilters')) + '</button>' : '') + exp('csv') + exp('json') + '</div>' +
    '</section>';
  }
  var catTimer = null;
  function catalogBrowseMount(el) {
    var st = catState();
    renderCatalogGrid();
    $('#cat-q', el).addEventListener('input', function (e) { st.q = e.target.value; clearTimeout(catTimer); catTimer = setTimeout(function () { fetchCatalog(); }, 250); });
    [['#cat-source', 'source'], ['#cat-have', 'inLibrary'], ['#cat-chapters', 'chapters'], ['#cat-genre', 'genre'], ['#cat-sort', 'sort']].forEach(function (x) {
      $(x[0], el).addEventListener('change', function (e) { st[x[1]] = e.target.value; fetchCatalog(); });
    });
    // More filters: selects at once, text after a pause; the page is drawn again so the exports carry them
    Array.prototype.forEach.call(el.querySelectorAll('[data-cat-adv]'), function (x) {
      var apply = function () { st[x.dataset.catAdv] = x.value.trim(); fetchCatalog(); var lnk = el.querySelectorAll('.cat-adv__foot a'); Array.prototype.forEach.call(lnk, function (a) { a.href = a.href.split('?')[0] + '?' + Store.qs(catFilterParams()); }); };
      if (x.tagName === 'SELECT') x.addEventListener('change', apply);
      else x.addEventListener('input', function () { clearTimeout(catTimer); catTimer = setTimeout(apply, 400); });
    });
  }

  // One work: every source with its chapter list; what the library has
  // A chapter that can't be read for free right now (premium, locked behind coins or a pass)
  function premiumBadge(c) { return c.pr ? ' <span class="badge badge--premium" title="' + esc(t('cat.premiumHelp')) + '">' + icon('lock') + esc(t('cat.premium')) + '</span>' : ''; }
  function catWorkState(key) { cache.catWork = cache.catWork || {}; return cache.catWork[key]; }
  // "Raw + Uncensored", "Regular" for a version's key ('raw+uncensored', 'base')
  function editionNames(key) { return String(key || 'base').split('+').map(editionLabel).join(' + '); }
  // Setting a catalog work's version by hand: the title's, or the versions ticked (none: Regular)
  // (one site's entry of a merged work, or all of them: a merged work whose sites differ gets a tab per version)
  function catEditionDialog(key, sourceKey) {
    var d = catWorkState(key), w = d && d.work;
    if (!w) return;
    var now = w.editions || [], one = w.sources.filter(function (s) { return s.key === sourceKey; })[0];
    var src = one || (w.sources.length === 1 ? w.sources[0] : null);
    var fields = w.sources.length > 1 ? [{ name: 'source', label: t('cat.editionSource'), type: 'select', value: one ? one.key : '', help: t('cat.editionSourceHelp'),
      options: [{ value: '', label: t('cat.editionAllSources', { count: w.sources.length }) }].concat(w.sources.map(function (s) {
        return { value: s.key, label: s.name + (s.title && s.title !== w.title ? ' — ' + s.title : '') + (s.editionSet ? ' (' + t('cat.editionByHand') + ')' : '') };
      })) }] : [];
    openForm({
      title: t('cat.editionTitle'),
      note: t('cat.editionNote'),
      fields: fields.concat([
        { name: 'mode', label: t('cat.editionMode'), type: 'select', value: (src ? src.editionSet : w.editionSet) ? 'set' : 'auto',
          options: [{ value: 'auto', label: t('cat.editionAuto', { version: editionNames(src ? src.titleEdition : w.titleEdition || w.edition) }) }, { value: 'set', label: t('cat.editionManual') }] }
      ]).concat(['colored', 'raw', 'uncensored', 'animated'].map(function (e) {
        return { name: 'ed-' + e, label: editionLabel(e), type: 'checkbox', value: now.indexOf(e) !== -1, showWhen: { field: 'mode', value: 'set' } };
      })),
      onSubmit: function (v) {
        var list = v.mode === 'auto' ? 'auto' : ['colored', 'raw', 'uncensored', 'animated'].filter(function (e) { return v['ed-' + e]; });
        var body = { key: w.key, editions: list };
        if (v.source) body.source = v.source;
        return api('PUT', '/api/catalog/work/edition', body).then(function (r) {
          cache.catWork = {}; cache.catalog = null; cache.catMerge = null;
          A().toast(t('cat.editionSaved', { version: editionNames(r.edition) }));
          if (r.key && r.key !== key) location.hash = '#catalog/work?key=' + encodeURIComponent(r.key);
          else refreshCurrent();
        });
      }
    });
  }
  function catalogWork(route) {
    var key = route.query.get('key') || '';
    var d = catWorkState(key);
    var back = backLink('#catalog', t('nav.catalog'));
    if (!d) return back + spinner;
    if (d.error) return back + errorBanner(d.error);
    var w = d.work;
    var miss = w.missing;
    var lib = w.inLibrary ? '<div class="banner banner--ok cat-have"><div><strong>' + esc(t('cat.inLibraryAs', { title: w.inLibrary.title })) + '</strong>' +
        (miss ? '<p class="small">' + esc(miss.chapters.length ? t('cat.missingCount', { count: miss.chapters.length, have: miss.have }) : t('cat.missingNone', { have: miss.have })) + '</p>' : '') + '</div>' +
        '<div class="cat-have__acts"><a class="btn btn--primary" href="#series/' + w.inLibrary.seriesId + '">' + esc(t('cat.openInLibrary')) + '</a>' +
        '<button type="button" class="btn btn--text btn--small" data-lib="cat-unmatch" data-key="' + esc(w.key) + '" data-id="' + esc(w.inLibrary.seriesId) + '" data-title="' + esc(w.inLibrary.title) + '" title="' + esc(t('cat.unmatchHelp')) + '">' + icon('link_off') + esc(t('cat.unmatch')) + '</button></div></div>' : '';
    var missingList = miss && miss.chapters.length ? '<details class="card card--wide cat-missing"><summary class="card__title">' + esc(t('cat.missingTitle', { count: miss.chapters.length })) + '</summary><ul class="cat-chapters">' +
        miss.chapters.slice(0, 500).map(function (c) { return '<li' + (c.pr ? ' class="is-premium"' : '') + '><span class="cat-ch__n">' + esc(c.n) + '</span><span class="cat-ch__t">' + esc(c.t || '') + premiumBadge(c) + '</span><span class="muted small">' + esc(c.source) + '</span>' +
          (c.u ? '<a class="small" href="' + esc(c.u) + '" target="_blank" rel="noopener noreferrer">' + icon('open_in_new') + '</a>' : '') + '</li>'; }).join('') + '</ul></details>' : '';
    // A version's name: its tags (Raw + Uncensored…), or Regular
    var versionLabel = function (v) { return (v.editions && v.editions.length ? v.editions : ['base']).map(function (e) { return editionTag(e, true); }).join(' '); };
    var versionTabs = w.versions && w.versions.length > 1 ? '<nav class="tabs version-tabs" aria-label="' + esc(t('series.versions')) + '">' + w.versions.map(function (v) {
        var on = v.key === w.key;
        return '<a class="tab' + (on ? ' is-active' : '') + '" href="#catalog/work?key=' + encodeURIComponent(v.key) + '"' + (on ? ' aria-current="page"' : '') + '>' + versionLabel(v) + '<span class="tab__count">' + v.chapters + '</span></a>';
      }).join('') + '</nav>' : '';
    // Chapters: every chapter of every source in one list (each with its sources' links), or one source's
    var tab = d.tab && (d.tab === 'all' || w.sources.some(function (s) { return s.key === d.tab; })) ? d.tab : 'all';
    var chapterTabs = '<nav class="tabs cat-ch-tabs" role="tablist" aria-label="' + esc(t('cat.chaptersTabs')) + '">' +
      '<button type="button" role="tab" class="tab' + (tab === 'all' ? ' is-active' : '') + '" aria-selected="' + (tab === 'all') + '" data-lib="cat-ch-tab" data-id="all" data-work="' + esc(key) + '">' + icon('list') + esc(t('cat.allChapters')) + '<span class="tab__count">' + (w.allChapters || []).length + '</span></button>' +
      w.sources.map(function (s) {
        return '<button type="button" role="tab" class="tab' + (tab === s.key ? ' is-active' : '') + '" aria-selected="' + (tab === s.key) + '" data-lib="cat-ch-tab" data-id="' + esc(s.key) + '" data-work="' + esc(key) + '">' + sourceIconHtml(s.sourceId, 'src-icon--xs') + esc(s.name) +
          // (a merged work whose sites are in different versions: each site's)
          (s.edition && s.edition !== (w.edition || 'base') ? ' ' + s.edition.split('+').map(function (e) { return editionTag(e, true); }).join(' ') : '') + '<span class="tab__count">' + s.chapterList.length + '</span></button>';
      }).join('') + '</nav>';
    var unified = function () {
      var list = w.allChapters || [], all = d.showAll && d.showAll.all, rows = all ? list : list.slice(0, 100);
      return '<section class="card card--wide cat-source">' +
        '<p class="muted small">' + esc(t('cat.allChaptersHelp', { count: list.length, sources: w.sources.length })) + '</p>' +
        (list.length ? '<p class="cat-export">' + ['csv', 'json'].map(function (fmt) { return '<a class="btn btn--text btn--small" href="/api/catalog/work/chapters.' + fmt + '?key=' + encodeURIComponent(w.key) + '" download>' + icon('download') + esc(t('cat.export', { format: fmt.toUpperCase() })) + '</a>'; }).join('') + '</p>' : '') +
        (rows.length ? '<ul class="cat-chapters cat-chapters--all">' + rows.map(function (c) {
          return '<li' + (c.pr ? ' class="is-premium"' : '') + '><span class="cat-ch__n">' + esc(c.n != null ? c.n : '—') + '</span><span class="cat-ch__t">' + esc(c.t || '') + premiumBadge(c) + '</span>' +
            '<span class="cat-ch__links">' + c.links.map(function (l) {
              return l.u ? '<a class="chip chip--link cat-ch__src' + (l.pr ? ' is-premium' : '') + '" href="' + esc(l.u) + '" target="_blank" rel="noopener noreferrer" title="' + esc(t('cat.readOn', { source: l.name }) + (l.pr ? ' — ' + t('cat.premium') : '')) + '">' + sourceIconHtml(l.sourceId, 'src-icon--xs') + esc(l.name) + (l.pr ? icon('lock') : '') + '</a>'
                : '<span class="chip">' + esc(l.name) + '</span>';
            }).join('') + '</span>' + (c.d ? '<span class="muted small">' + esc(c.d) + '</span>' : '') + '</li>';
          }).join('') + '</ul>' : '<p class="muted">' + esc(t('cat.noChapters')) + '</p>') +
        (!all && list.length > 100 ? '<button class="btn btn--text btn--small" data-lib="cat-all-chapters" data-key="all" data-work="' + esc(key) + '">' + esc(t('cat.showAll', { count: list.length })) + '</button>' : '') +
      '</section>';
    };
    var sources = tab === 'all' ? unified() : w.sources.filter(function (s) { return s.key === tab; }).map(function (s, i) {
      var all = d.showAll && d.showAll[s.key];
      var rows = all ? s.chapterList : s.chapterList.slice(0, 50);
      return '<section class="card card--wide cat-source">' +
        '<div class="cat-source__head"><h2 class="card__title cat-source__title">' + sourceIconHtml(s.sourceId, 'src-icon--sm') + esc(s.name) + '</h2>' +
          (s.url ? '<a class="btn btn--text btn--small" href="' + esc(s.url) + '" target="_blank" rel="noopener noreferrer">' + icon('open_in_new') + esc(t('cat.openOnSite')) + '</a>' : '') +
          // A merged work: this source's entry can be split off (it becomes its own work again)
          (isAdmin() && w.sources.length > 1 ? '<button class="btn btn--text btn--small" data-lib="cat-edition" data-work="' + esc(key) + '" data-key="' + esc(s.key) + '">' + esc(t('cat.editionChange')) + '</button>' : '') +
          (isAdmin() && w.groupId && w.sources.length > 1 ? '<button class="btn btn--text btn--small" data-lib="cat-split" data-id="' + esc(w.groupId) + '" data-key="' + esc(s.key) + '" title="' + esc(t('cat.splitHelp')) + '">' + esc(t('cat.split')) + '</button>' : '') + '</div>' +
        (s.title && s.title !== w.title ? '<p class="small"><strong>' + esc(s.title) + '</strong></p>' : '') +
        (s.error ? '<p class="notice notice--error small">' + esc(s.error) + '</p>' : '') +
        (s.partial ? '<p class="notice notice--info small">' + esc(t('cat.partial')) + '</p>' : '') +
        '<p class="muted small">' + esc(t('cat.chapters', { count: s.chapterList.length }) + (s.premium ? ' · ' + t('cat.premiumCount', { count: s.premium }) : '') + (s.detailAt ? ' · ' + t('cat.readAt', { time: A().fmtDate(s.detailAt) }) : '')) + '</p>' +
        (rows.length ? '<ul class="cat-chapters">' + rows.map(function (c) {
          return '<li' + (c.pr ? ' class="is-premium"' : '') + '><span class="cat-ch__n">' + esc(c.n != null ? c.n : '—') + '</span><span class="cat-ch__t">' + esc(c.t || '') + premiumBadge(c) + '</span><span class="muted small">' + esc([c.d, c.l].filter(Boolean).join(' · ')) + '</span>' +
            (c.u ? '<a class="small" href="' + esc(c.u) + '" target="_blank" rel="noopener noreferrer" aria-label="' + esc(t('cat.openOnSite')) + '">' + icon('open_in_new') + '</a>' : '') + '</li>';
        }).join('') + '</ul>' : '') +
        (!all && s.chapterList.length > 50 ? '<button class="btn btn--text btn--small" data-lib="cat-all-chapters" data-key="' + esc(s.key) + '" data-work="' + esc(key) + '">' + esc(t('cat.showAll', { count: s.chapterList.length })) + '</button>' : '') +
      '</section>';
    }).join('');
    return back + lib +
      '<div class="detail">' +
        '<div class="detail__cover cover cover--large">' + (w.cover ? '<img class="cover__img" alt="" src="' + catCover(w.coverKey) + '" />' : '') + placeholder('cbz') + '</div>' +
        '<div class="detail__body">' +
          '<h1 class="detail__title">' + esc(w.title) + (w.editions && w.editions.length ? ' ' + w.editions.map(function (e) { return editionTag(e); }).join(' ') : '') + '</h1>' +
          '<div class="detail__meta">' + [w.type ? '<span class="badge badge--primary">' + esc(t('type.' + w.type)) + '</span>' : '', w.year ? esc(w.year) : '',
            w.status && w.status !== 'unknown' ? '<span class="badge">' + esc(t('series.status.' + w.status)) + '</span>' : '', esc(t('cat.chapters', { count: w.chapters })),
            w.lastChapter ? esc(t('cat.lastChapter', { n: w.lastChapter })) : ''].filter(Boolean).join('<span class="dot">·</span>') + '</div>' +
          (w.authors.length ? '<p class="detail__authors">' + esc(w.authors.join(', ')) + '</p>' : '') +
          (w.altTitles.length ? '<p class="muted small detail__alt">' + esc(w.altTitles.slice(0, 6).join(' · ')) + '</p>' : '') +
          (w.genres.length ? chips(w.genres.map(esc), 'chip--genre') : '') +
          (w.summary ? '<p class="detail__summary">' + esc(w.summary) + '</p>' : '') +
          '<p class="muted small">' + esc(t('cat.foundOn', { sources: w.sources.map(function (s) { return s.name; }).join(', ') })) +
            (w.editionSet ? ' · ' + esc(t('cat.editionSetNote', { title: editionNames(w.titleEdition) })) : '') + '</p>' +
          // (a version found wrong by its title, "Raw" when it's colored, set by hand)
          (isAdmin() ? '<button class="btn btn--text" data-lib="cat-edition" data-work="' + esc(key) + '">' + icon('edit') + esc(t('cat.editionChange')) + '</button>' : '') +
          (isAdmin() && w.groupId ? '<button class="btn btn--text btn--danger" data-lib="cat-unmerge" data-id="' + esc(w.groupId) + '" data-work="' + esc(key) + '">' + esc(t('cat.unmerge')) + '</button>' : '') +
        '</div>' +
      '</div>' + (isAdmin() && window.DownloadsPage ? window.DownloadsPage.workBox(w.key) : '') + missingList + versionTabs + chapterTabs + sources;
  }

  // Merge tab (admins): the same work on several sites. Suggestions to confirm, and the works merged already
  // (by hand or automatically, when it was certain) with a way to split them. Filter: one source's works.
  var catMergeBound = false;
  function catMergeState() {
    if (!cache.catMerge) cache.catMerge = { data: null, merged: null, sources: null, source: '', chapters: '', covers: '', certainty: '', size: '', loading: false, error: null, choice: {} };
    return cache.catMerge;
  }
  // "Suggested merges 12 (31)": the suggestions left to decide and their works, less the ones the cover filter hides
  function catSuggHeading() {
    var st = catMergeState(), d = st.data, n = d.total, w = d.works != null ? d.works : 0;
    $$('#content .merge-group[data-board="cat"][hidden]').forEach(function (sec) { n--; w -= $$('.merge-row', sec).length; });
    return t('cat.suggestionsCount', { count: n, works: w });
  }
  function drawSuggHeading() { var h = $('#cat-sugg-count'); if (h && catMergeState().data) h.textContent = catSuggHeading(); }
  // A suggestion decided (merged, or not the same): out of the list and the count
  function catSuggDone(key) {
    var d = catMergeState().data, g = d.groups.filter(function (x) { return x.key === key; })[0];
    d.groups = d.groups.filter(function (x) { return x.key !== key; });
    d.total = Math.max(0, d.total - 1);
    if (g && d.works != null) d.works = Math.max(0, d.works - g.works.length);
  }
  // Chapter compare (the server opens one chapter the works have and compares its pages; the same ones are merged):
  // the suggestions waiting or being compared, followed every 2 s while any is; a finished one shows its results,
  // and leaves the list when all its works were merged
  var cmpTimer = null;
  var onMergeTab = function () { var r = A().parseRoute(); return r.name === 'catalog' && r.param === 'merge'; };
  function pollCompare() {
    clearTimeout(cmpTimer);
    return api('GET', '/api/catalog/merge-suggestions/compare').then(function (r) {
      var st = catMergeState(), jobs = st.cmpJobs || (st.cmpJobs = {}), changed = false, mergedAny = false;
      // (waiting ones the server no longer has: the task was stopped, so they're back to not compared)
      Object.keys(jobs).forEach(function (k) { if (!(r.jobs || {})[k] && jobs[k].state !== 'done') { delete jobs[k]; changed = true; } });
      Object.keys(r.jobs || {}).forEach(function (k) {
        var j = r.jobs[k], before = jobs[k] ? jobs[k].state : null;
        jobs[k] = j;
        if (before !== j.state) changed = true;
        if (j.state !== 'done' || !before || before === 'done') return; // (finished before this page knew of it: in the list already)
        var g = st.data ? st.data.groups.filter(function (x) { return x.key === k; })[0] : null;
        if (g) {
          var res = (j.results || []).map(function (x) { return { a: x.a, b: x.b, r: x.result, n: x.n, matched: x.matched, of: x.of, note: x.note }; });
          var pk = function (c) { return [c.a, c.b].sort().join('|'); }, seen = {};
          res.forEach(function (c) { seen[pk(c)] = true; });
          g.compared = res.concat((g.compared || []).filter(function (c) { return !seen[pk(c)]; }));
          g.cmpNote = j.note || null;
        }
        if (j.merged) {
          mergedAny = true;
          A().toast(t('cat.compareMerged', { count: j.merged.length }));
          if (g && g.works.every(function (w) { return j.merged.indexOf(w.key) !== -1; })) catSuggDone(k);
          else if (g) g.works.forEach(function (w) { if (j.merged.indexOf(w.key) !== -1) w.merged = true; });
        }
      });
      if (mergedAny) {
        cache.catalog = null;
        api('GET', '/api/catalog/merged?' + Store.qs({ source: st.source || undefined, chapters: st.chapters || undefined })).then(function (m) { st.merged = m; if (onMergeTab()) A().renderPage(); }, function () {});
      }
      if (changed && onMergeTab()) A().renderPage();
      var busy = Object.keys(jobs).some(function (k) { return jobs[k].state !== 'done'; });
      if (busy && onMergeTab()) cmpTimer = Store.later(pollCompare, 2000);
    }, function () { if (onMergeTab()) cmpTimer = Store.later(pollCompare, 5000); });
  }
  function compareHtml(g) {
    var j = (catMergeState().cmpJobs || {})[g.key];
    if (j && j.state !== 'done') return '<p class="muted small merge-group__cmp" role="status">' + icon('sync') + esc(t(j.state === 'running' ? 'cat.compareRunning' : 'cat.compareQueued')) + '</p>';
    var src = {};
    g.works.forEach(function (w) { src[w.key] = w.source; });
    var lines = (g.compared || []).map(function (c) {
      var pair = (src[c.a] || '?') + ' ↔ ' + (src[c.b] || '?');
      var key = c.r === 'same' ? 'cat.compareSame' : c.r === 'different' ? 'cat.compareDiff' : c.n != null ? 'cat.compareUnsure' : 'cat.compareFailed';
      var why = c.note === 'noCommonChapter' ? t('cat.compareNoCommon') : c.note || '';
      return '<li class="' + (c.r === 'same' ? 'is-same' : c.r === 'different' ? 'is-diff' : '') + '">' + esc(t(key, { pair: pair, n: c.n, matched: c.matched, of: c.of, why: why })) + '</li>';
    });
    if (g.cmpNote === 'noChapters') lines.push('<li>' + esc(t('cat.compareNoChapters')) + '</li>');
    return lines.length ? '<ul class="merge-group__cmp muted small">' + lines.join('') + '</ul>' : '';
  }
  // Comparing the covers of a suggestion's works: each cover reduced in the browser to a 64-bit fingerprint
  // (a difference hash over 9×8 averaged cells), so the same picture matches across sites even when resized or
  // recompressed. Two covers are the same within COVER_NEAR differing bits. null: no cover, or a plain one
  var COVER_NEAR = 10, coverPrints = {}, coverQueue = [], coverBusy = 0;
  function coverPrint(key) {
    if (!coverPrints[key]) coverPrints[key] = { done: false, bits: null, wait: [] };
    var p = coverPrints[key];
    if (!p.queued) { p.queued = true; coverQueue.push(key); coverNext(); }
    return p;
  }
  function coverNext() {
    while (coverBusy < 4 && coverQueue.length) {
      var key = coverQueue.shift();
      coverBusy++;
      coverHash(catCover(key), function (k) {
        return function (bits) { var p = coverPrints[k]; p.done = true; p.bits = bits; coverBusy--; coverNext(); drawCoverCompareSoon(); };
      }(key));
    }
  }
  function coverHash(url, done) {
    var img = new Image();
    img.onload = function () {
      try {
        // (drawn to 72×64 first and averaged by hand: drawn straight to 9×8 a large picture is sampled, not averaged)
        var c = document.createElement('canvas'); c.width = 72; c.height = 64;
        var g = c.getContext('2d'); g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
        g.drawImage(img, 0, 0, 72, 64);
        var px = g.getImageData(0, 0, 72, 64).data, cells = [], i, x, y, r, col;
        for (r = 0; r < 8; r++) for (col = 0; col < 9; col++) {
          var sum = 0;
          for (y = r * 8; y < r * 8 + 8; y++) for (x = col * 8; x < col * 8 + 8; x++) { i = (y * 72 + x) * 4; sum += px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114; }
          cells.push(sum / 64);
        }
        var min = Math.min.apply(null, cells), max = Math.max.apply(null, cells);
        if (max - min < 8) return done(null); // (one plain colour: a placeholder, it would match every other one)
        var bits = '';
        for (r = 0; r < 8; r++) for (col = 0; col < 8; col++) bits += cells[r * 9 + col] < cells[r * 9 + col + 1] ? '1' : '0';
        done(bits);
      } catch (e) { done(null); }
    };
    img.onerror = function () { done(null); };
    img.src = url;
  }
  function coverDistance(a, b) { var d = 0; for (var i = 0; i < 64; i++) if (a.charAt(i) !== b.charAt(i)) d++; return d; }
  // Marks each work of the suggestions shown (same cover as another work of the suggestion / different / none),
  // and with a filter shows only the suggestions with (or without) a shared cover
  function drawCoverCompare() {
    var st = catMergeState(), r = A().parseRoute();
    if (!st.covers || r.name !== 'catalog' || r.param !== 'merge') return;
    var total = 0, done = 0, same = 0;
    $$('#content .merge-group[data-board="cat"]').forEach(function (sec) {
      var rows = $$('.merge-row', sec), prints = rows.map(function (row) { total++; var p = coverPrint(row.dataset.id); if (p.done) done++; return p; });
      var ready = prints.every(function (p) { return p.done; }), shared = false;
      rows.forEach(function (row, i) {
        var p = prints[i], what = $('.merge-row__what', row), badge = $('.cover-cmp', row), kind = '';
        if (p.done) {
          if (!p.bits) kind = 'none';
          else {
            var match = prints.some(function (o, j) { return j !== i && o.bits && coverDistance(p.bits, o.bits) <= COVER_NEAR; });
            var others = prints.some(function (o, j) { return j !== i && o.bits; });
            if (match) { kind = 'same'; shared = true; } else if (others) kind = 'diff';
          }
        }
        if (!what) return;
        if (!badge) { what.querySelector('a').insertAdjacentHTML('afterend', ' <span class="badge cover-cmp"></span>'); badge = $('.cover-cmp', row); }
        badge.className = 'badge cover-cmp' + (kind === 'same' ? ' badge--ok' : kind === 'diff' ? ' badge--warn' : '');
        badge.textContent = kind ? t(kind === 'same' ? 'cat.coverSame' : kind === 'diff' ? 'cat.coverDiff' : 'cat.coverNone') : t('cat.coverComparing');
      });
      if (shared) same++;
      // (a suggestion still being compared stays shown)
      sec.hidden = ready && (st.covers === 'same' ? !shared : st.covers === 'diff' ? shared : false);
    });
    drawSuggHeading();
    var note = $('#cat-covers-note');
    if (note) note.textContent = done < total ? t('cat.coversProgress', { done: done, total: total }) : t('cat.coversSummary', { count: same });
  }
  var coverFrame = 0;
  function drawCoverCompareSoon() { if (!coverFrame) coverFrame = requestAnimationFrame(function () { coverFrame = 0; drawCoverCompare(); }); }
  function loadCatMerge() {
    var st = catMergeState();
    st.loading = true; st.error = null;
    if (isCatalogRoute()) A().renderPage();
    var qp = {}; if (st.source) qp.source = st.source; if (st.chapters) qp.chapters = st.chapters;
    var qs = st.source || st.chapters ? '?' + Store.qs(qp) : '';
    // (suggestions only: how certain, how many works)
    var sp = Object.assign({}, qp); if (st.certainty) sp.certainty = st.certainty; if (st.size) sp.works = st.size;
    var sqs = Object.keys(sp).length ? '?' + Store.qs(sp) : '';
    return Promise.all([api('GET', '/api/catalog/merge-suggestions' + sqs), api('GET', '/api/catalog/merged' + qs), st.sources ? Promise.resolve(null) : api('GET', '/api/catalog/facets'),
      api('GET', '/api/catalog/title-cleanup').then(null, function () { return null; }), api('GET', '/api/catalog/corrections').then(null, function () { return null; })]).then(function (r) {
      st.data = r[0]; st.merged = r[1]; if (r[2]) st.sources = r[2].sources; if (r[3]) st.cleanup = r[3]; st.corrections = r[4]; st.choice = {};
      r[0].groups.forEach(function (g) { var inc = {}; g.works.forEach(function (w) { inc[w.key] = true; }); st.choice[g.key] = { primary: g.primary, include: inc }; });
    }, function (e) { st.error = e; }).then(function () {
      st.loading = false; if (isCatalogRoute()) A().renderPage();
      // (chapters being compared, asked earlier or from another page: followed)
      if (st.data && onMergeTab()) pollCompare();
    });
  }
  // One work as compared: cover, title (link), source, chapters, other titles, authors
  function mergeWorkHtml(w) {
    // (a site whose chapters aren't read, MangaDex: no chapter count to compare)
    var facts = [w.source].concat(w.chaptersRead === false ? [] : [t('cat.chapters', { count: w.chapters })]).concat(w.lastChapter && w.chaptersRead !== false ? [t('cat.lastChapter', { n: w.lastChapter })] : []).concat(w.type ? [w.type] : []).concat(w.year ? [String(w.year)] : []);
    return '<span class="merge-thumb">' + (w.cover ? '<img alt="" loading="lazy" src="' + esc(catCover(w.key)) + '" onerror="this.remove()" />' : '') + icon('menu_book') + '</span>' +
      '<span class="merge-row__what"><a href="#catalog/work?key=' + encodeURIComponent(w.key) + '">' + esc(w.title || '—') + '</a>' +
        (w.merged ? ' <span class="badge">' + esc(t('cat.alreadyMerged')) + '</span>' : '') +
        '<span class="muted small merge-row__facts">' + esc(facts.join(' · ')) + '</span>' +
        (w.authors && w.authors.length ? '<span class="muted small">' + esc(t('cat.by', { people: w.authors.join(', ') })) + '</span>' : '') +
        (w.altTitles && w.altTitles.length ? '<span class="muted small merge-row__alt">' + esc(w.altTitles.join(' · ')) + '</span>' : '') +
      '</span>';
  }
  var MERGE_WHY = { chapter: 'cat.reason.chapter', link: 'cat.reason.link', titleAuthor: 'cat.reason.titleAuthor', titleAlt: 'cat.reason.titleAlt', sameSite: 'cat.reason.sameSite', cover: 'cat.reason.cover', titleCover: 'cat.reason.titleCover', similar: 'cat.reason.similar' };
  function mergeWhyText(why) {
    var d = (why && why.detail) || {};
    return t(MERGE_WHY[why && why.reason] || 'files.reason.title', { title: d.title || '', author: d.author || '', alt: d.alt || '', other: d.other || '', source: d.source || '', chapter: d.chapter != null ? d.chapter : '' });
  }
  // Merge suggestions (#catalog/merge) and Saved merges (#catalog/merged): two tabs over the same data
  function catalogMerge(view) {
    var st = catMergeState();
    var sources = st.sources || [];
    var saved = view === 'merged';
    var sourceSel = '<select class="select select--compact" data-lib-change="cat-merge-source" aria-label="' + esc(t('cat.filterSource')) + '">' +
          '<option value="">' + esc(t('cat.allSources')) + '</option>' +
          sources.map(function (s) { return '<option value="' + esc(s.id) + '"' + (s.id === st.source ? ' selected' : '') + '>' + esc(s.name) + '</option>'; }).join('') +
        '</select>' + catChaptersSelect('cat-merge-chapters', st.chapters, ' data-lib-change="cat-merge-chapters"');
    if (saved) return catalogSavedMerges(st, sourceSel);
    var head = catalogTabs('merge') + '<p class="page-lead">' + esc(t('cat.mergeIntro')) + '</p>' +
      '<div class="toolbar"><div class="toolbar__group">' + sourceSel +
        '<button class="btn btn--primary btn--pill" data-lib="cat-merge-check"' + (st.loading ? ' disabled' : '') + '>' + icon('search') + esc(t('files.findDuplicates')) + '</button>' +
        '<button class="btn btn--outline btn--pill" data-lib="cat-merge-auto"' + (st.loading ? ' disabled' : '') + ' title="' + esc(t('cat.autoMergeHelp')) + '">' + icon('collections') + esc(t('cat.autoMerge')) + '</button>' +
        '<button class="btn btn--outline btn--pill" data-lib="cat-merge-compare-all"' + (st.loading ? ' disabled' : '') + ' title="' + esc(t('cat.compareAllHelp')) + '">' + icon('menu_book') + esc(t('cat.compareAll')) + '</button>' +
        '<a class="btn btn--text btn--small" href="#catalog/merged">' + icon('done_all') + esc(t('cat.savedLink', { count: st.merged ? st.merged.total : '…' })) + '</a>' +
      '</div><div class="toolbar__group">' +
        '<select class="select select--compact" data-lib-change="cat-merge-covers" aria-label="' + esc(t('cat.coversLabel')) + '" title="' + esc(t('cat.coversHelp')) + '">' +
          [['', 'cat.coversOff'], ['show', 'cat.coversShow'], ['same', 'cat.coversSame'], ['diff', 'cat.coversDiff']].map(function (o) {
            return '<option value="' + o[0] + '"' + (o[0] === st.covers ? ' selected' : '') + '>' + esc(t(o[1])) + '</option>';
          }).join('') + '</select>' +
        (st.covers ? '<span class="muted small" id="cat-covers-note" role="status"></span>' : '') +
      '</div><div class="toolbar__group">' +
        '<select class="select select--compact" data-lib-change="cat-merge-certainty" aria-label="' + esc(t('cat.certaintyLabel')) + '" title="' + esc(t('cat.certaintyHelp')) + '">' +
          [['', t('cat.certaintyAny')]].concat(['70', '80', '90', '95'].map(function (v) { return [v, t('cat.certaintyMin', { n: v })]; })).map(function (o) {
            return '<option value="' + o[0] + '"' + (o[0] === st.certainty ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
          }).join('') + '</select>' +
        '<select class="select select--compact" data-lib-change="cat-merge-size" aria-label="' + esc(t('cat.sizeLabel')) + '">' +
          [['', t('cat.sizeAny')], ['2', t('cat.sizeN', { count: 2 })], ['3', t('cat.sizeN', { count: 3 })], ['4', t('cat.sizeMore', { count: 4 })]].map(function (o) {
            return '<option value="' + o[0] + '"' + (o[0] === st.size ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
          }).join('') + '</select>' +
      '</div></div>';
    // Text that's never part of a title (a site's tag, "Exclusive"…): removed from every catalog title, so the same
    // work on different sites gets the same title and can be merged
    var cl = st.cleanup;
    if (cl) head += '<details class="card card--wide cat-cleanup"' + (cl.remove.length ? '' : ' open') + '><summary class="card__title">' + icon('edit') + esc(t('cat.cleanupTitle', { count: cl.remove.length })) + '</summary>' +
      '<p class="muted small">' + esc(t('cat.cleanupHelp')) + '</p>' +
      '<textarea id="cat-cleanup" rows="5" spellcheck="false" placeholder="' + esc(t('cat.cleanupPlaceholder')) + '">' + esc(cl.remove.join('\n')) + '</textarea>' +
      '<div class="lib-card__actions"><button class="btn btn--primary btn--small" data-lib="cat-cleanup-save">' + esc(t('common.save')) + '</button>' +
        '<span class="muted small">' + esc(t('cat.cleanupAffected', { count: cl.affected })) + '</span></div></details>';
    if (st.error) return head + errorBanner(st.error);
    if (st.loading || !st.data) return head + spinner;
    var suggestions = st.data.groups.length ? '<h2 class="section-title" id="cat-sugg-count">' + esc(t('cat.suggestionsCount', { count: st.data.total, works: st.data.works || 0 })) + '</h2>' + st.data.groups.map(function (g) {
      var sure = g.certainty != null ? g.certainty : null;
      return '<section class="card card--wide merge-group" data-key="' + esc(g.key) + '" data-board="cat">' +
        '<p class="merge-group__why">' + icon('dataset') + '<span>' + esc(mergeWhyText(g)) + '</span>' +
          (sure != null ? ' <span class="badge ' + (sure >= 90 ? 'badge--ok' : sure >= 70 ? '' : 'badge--warn') + '" title="' + esc(t('cat.certaintyHelp')) + '">' + esc(t('cat.certainty', { n: sure })) + '</span>' : '') +
          (g.inLibrary ? ' <a class="badge badge--ok" href="#series/' + g.inLibrary.seriesId + '">' + esc(t('cat.inLibrary')) + '</a>' : '') + '</p>' +
        compareHtml(g) +
        '<ul class="merge-list">' + g.works.map(function (w) {
          return boardRow(g.key, w.key, { count: g.works.length, keep: w.key === g.primary, include: true, keepLabel: t('cat.primary'), keepTitle: t('cat.primaryTitle'), html: mergeWorkHtml(w) });
        }).join('') + '</ul>' +
        '<div class="merge-actions"><button class="btn btn--primary" data-lib="cat-merge-go" data-board-go data-key="' + esc(g.key) + '">' + icon('collections') + '<span>' + esc(t('cat.mergeN', { count: g.works.length })) + '</span></button>' +
          boardSplitButton() +
          (g.comparable ? '<button class="btn btn--outline" data-lib="cat-merge-compare" data-key="' + esc(g.key) + '" title="' + esc(t('cat.compareChapterHelp')) + '"' +
            ((catMergeState().cmpJobs || {})[g.key] && catMergeState().cmpJobs[g.key].state !== 'done' ? ' disabled' : '') + '>' + icon('menu_book') + '<span>' + esc(t('cat.compareChapter')) + '</span></button>' : '') +
          '<button class="btn btn--text" data-lib="cat-merge-dismiss" data-key="' + esc(g.key) + '">' + esc(t('files.notSame')) + '</button></div>' +
      '</section>';
    }).join('') : emptyState('check', t('files.noSuggestionsTitle'), t(st.certainty || st.size ? 'cat.noSuggestionsFiltered' : 'cat.noSuggestions'));
    return head + suggestions;
  }
  // Saved merges: the works merged (by hand or automatically) with Split / Separate, a search over them, and the
  // other corrections (kept apart, "not the same") with Undo
  function catalogSavedMerges(st, sourceSel) {
    var head = catalogTabs('merged') + '<p class="page-lead">' + esc(t('cat.savedIntro')) + '</p>' +
      '<div class="toolbar"><label class="search-field">' + icon('search') + '<input type="search" id="cat-merged-q" placeholder="' + esc(t('cat.savedSearch')) + '" value="' + esc(st.mergedQ || '') + '" autocomplete="off" /></label>' +
      '<div class="toolbar__group">' + sourceSel + '</div></div>';
    if (st.error) return head + errorBanner(st.error);
    if (st.loading || !st.data) return head + spinner;
    var q = String(st.mergedQ || '').toLowerCase().trim();
    var groups = (st.merged ? st.merged.groups : []).filter(function (g) { return !q || g.works.some(function (w) { return [w.title].concat(w.altTitles || [], w.source || '').join('\n').toLowerCase().indexOf(q) !== -1; }); });
    var merged = groups.length ? '<h2 class="section-title">' + esc(t('cat.mergedTitle', { count: q ? groups.length : st.merged.total })) + '</h2>' + groups.map(function (g) {
      return '<section class="card card--wide merge-group">' +
        '<p class="merge-group__why">' + icon('collections') + '<span>' + esc(g.auto ? t('cat.mergedAuto', { why: mergeWhyText(g.auto) }) : t('cat.mergedByHand')) + '</span></p>' +
        '<ul class="merge-list">' + g.works.map(function (w) {
          return '<li class="merge-row' + (w.key === g.primary ? ' is-target' : '') + '"><span class="merge-row__pick">' + mergeWorkHtml(w) + '</span>' +
            '<button class="btn btn--text btn--small" data-lib="cat-split" data-id="' + esc(g.id) + '" data-key="' + esc(w.key) + '" title="' + esc(t('cat.splitHelp')) + '">' + esc(t('cat.split')) + '</button></li>';
        }).join('') + '</ul>' +
        '<div class="merge-actions"><button class="btn btn--text btn--danger" data-lib="cat-unmerge-group" data-id="' + esc(g.id) + '">' + esc(t('cat.unmerge')) + '</button></div>' +
      '</section>';
    }).join('') : emptyState('collections', t('cat.savedNoneTitle'), t(q ? 'lib.noMatch' : 'cat.savedNone'));
    // Manual corrections besides merges: kept apart (separated / split off) and "not the same" — each with Undo
    var co = st.corrections, pairRow = function (x, act, attr) {
      return '<li class="cat-correction"><span>' + x.works.map(function (w) { return '<strong>' + esc(w.title) + '</strong> <span class="muted small">(' + esc(w.source || '') + ')</span>'; }).join(' ≠ ') + '</span>' +
        '<button class="btn btn--text btn--small" data-lib="' + act + '" ' + attr + '>' + icon('undo') + esc(t('cat.undo')) + '</button></li>';
    };
    var corr = co && (co.apart.length || co.dismissed.length) ? '<details class="card card--wide cat-corrections"><summary class="card__title">' + esc(t('cat.corrections', { count: co.apart.length + co.dismissed.length })) + '</summary>' +
      '<p class="muted small">' + esc(t('cat.correctionsHelp')) + '</p>' +
      (co.apart.length ? '<h3 class="small">' + esc(t('cat.keptApart')) + '</h3><ul class="cat-corrections__list">' + co.apart.map(function (x) { return pairRow(x, 'cat-undo-apart', 'data-key="' + esc(x.pair) + '"'); }).join('') + '</ul>' : '') +
      (co.dismissed.length ? '<h3 class="small">' + esc(t('cat.notSameList')) + '</h3><ul class="cat-corrections__list">' + co.dismissed.map(function (x) { return pairRow(x, 'cat-undo-dismiss', 'data-key="' + esc(x.key) + '"'); }).join('') + '</ul>' : '') +
      '</details>' : '';
    return head + merged + corr;
  }

  // Sources (admins): add/edit/delete, crawl, follow the crawl, test the settings
  function catSourcesState() {
    if (!cache.catSources) cache.catSources = { data: null, types: null, error: null, tests: {} };
    return cache.catSources;
  }
  var catPollTimer = null;
  function loadCatSources() {
    var st = catSourcesState();
    clearTimeout(catPollTimer);
    return Promise.all([api('GET', '/api/catalog/sources'), st.types ? Promise.resolve({ types: st.types }) : api('GET', '/api/catalog/types')]).then(function (r) {
      st.data = r[0]; st.types = r[1].types; st.error = null;
    }, function (e) { st.error = e; }).then(function () {
      if (A().parseRoute().name === 'catalog' && A().parseRoute().param === 'sources') {
        A().renderPage();
        if (st.data && st.data.sources.some(function (s) { return s.job; })) catPollTimer = Store.later(loadCatSources, 1500);
      }
    });
  }
  function crawlLine(s) {
    var j = s.job;
    if (!j) return '';
    var p = j.progress || {};
    var listing = !p.phase || p.phase === 'listing';
    // (the time left comes from the crawl: the speed of the works read so far)
    var bar = { percent: listing || !p.total ? null : Math.min(100, Math.floor((p.done || 0) / p.total * 100)), etaMs: listing ? null : p.etaMs != null ? p.etaMs : null, elapsedMs: j.startedAt ? Date.now() - Date.parse(j.startedAt) : 0 };
    return progressBar(bar, t(j.status === 'queued' ? 'cat.crawlQueued' : listing ? 'cat.crawlListing' : 'cat.crawlReading'),
      listing ? t('cat.crawlListed', { count: p.listed || 0 }) : t('cat.crawlProgress', { done: p.done || 0, total: p.total || 0, errors: p.errors || 0 })) + requestsLine(p.requestsNow);
  }
  // How a crawl is fetching right now: works at once, requests in progress and waiting, the pause per site
  function requestsLine(r) {
    if (!r) return '';
    var gap = function (ms) { return ((ms || 0) / 1000).toFixed(1).replace(/\.0$/, ''); };
    return '<p class="muted small crawl-requests">' + esc(t('cat.crawlRequests', { lanes: r.lanes || 1, active: r.active || 0, waiting: r.waiting || 0, parallel: r.parallel || 1, gap: gap(r.gapMs) }) +
      (r.crawlDelay != null ? ' · ' + t('cat.crawlDelay', { s: r.crawlDelay }) : '')) + '</p>';
  }
  // A Test's report. pick (the wizard): the works the list gave, to choose which ones to read, and addresses to add
  // (a work the crawl gets wrong); then each work read, with what was found and what's missing
  function testReport(r, pick) {
    if (!r) return '';
    if (r.loading) return '<p class="muted small"><span class="spinner spinner--sm"></span> ' + esc(t('cat.testing')) + '</p>';
    if (r.error) return '<p class="notice notice--error small">' + esc(A().errMsg(r.error)) + '</p>';
    var x = r.test, chosen = Boolean(r.chosen);
    var chs = function (list) { return list.map(function (c) { return (c.n || '?') + ' ' + (c.t || ''); }).join(' · '); };
    var one = function (w) {
      if (w.error) return '<li class="wz-tested wz-tested--bad"><a href="' + esc(w.url) + '" target="_blank" rel="noopener noreferrer">' + esc(w.title || w.url) + '</a><p class="notice notice--error small">' + esc(w.error) + '</p></li>';
      return '<li class="wz-tested' + (w.missing && w.missing.length ? ' wz-tested--part' : '') + '"><a href="' + esc(w.url) + '" target="_blank" rel="noopener noreferrer">' + esc(w.title || w.url) + '</a>' +
        '<p class="small">' + esc(t('cat.testWork', { title: w.title || '—', chapters: w.chapterCount == null ? '—' : w.chapterCount, genres: (w.genres || []).join(', ') || '—', authors: (w.authors || []).join(', ') || '—' })) +
          (w.status && w.status !== 'unknown' ? ' · ' + esc(t('cat.testStatus', { status: w.status })) : '') + (w.premium ? ' · ' + esc(t('cat.testPremium', { count: w.premium })) : '') + '</p>' +
        (w.firstChapters && w.firstChapters.length ? '<p class="muted small">' + esc(chs(w.firstChapters)) + (w.lastChapters && w.lastChapters.length ? ' … ' + esc(chs(w.lastChapters)) : '') + '</p>' : '') +
        (w.missing && w.missing.length ? '<p class="small wz-tested__missing">' + esc(t('cat.testMissing', { fields: w.missing.map(function (k) { return t('cat.testField.' + k); }).join(', ') })) + '</p>' : '') + '</li>';
    };
    var tested = x.tested || (x.work ? [x.work] : []);
    var html = '<div class="msrc-report">' + (x.errors.length ? '<p class="notice notice--error small">' + esc(x.errors.join(' · ')) + '</p>' : '');
    if (!chosen) html += '<p class="small"><strong>' + esc(t('cat.testList', { count: x.firstPageCount })) + '</strong> ' + (pick ? '' : esc(x.works.map(function (s) { return s.title || s.sid; }).join(' · '))) + '</p>';
    if (chosen) html += '<p class="small"><strong>' + esc(t('cat.testChosen', { count: tested.length })) + '</strong></p>';
    else if (tested.length) html += '<p class="muted small">' + esc(t('cat.testFirst')) + '</p>';
    html += tested.length ? '<ul class="wz-tested-list">' + tested.map(one).join('') + '</ul>' : '';
    html += '<p class="muted small">' + esc(t('cat.testRequests', { count: x.requests })) + '</p>';
    if (pick) {
      var listed = pick.listed || [], sel = pick.urls || [];
      html += '<fieldset class="wz-testpick"><legend>' + esc(t('cat.testPick')) + '</legend><p class="muted small">' + esc(t('cat.testPickHelp')) + '</p>' +
        (listed.length ? '<div class="wz-pick__list">' + listed.map(function (w) {
          return '<label class="wz-pick__item"><input type="checkbox" class="wz-pick-cb" value="' + esc(w.url) + '"' + (sel.indexOf(w.url) !== -1 ? ' checked' : '') + '> <span>' + esc(w.title || w.sid || w.url) + '</span></label>';
        }).join('') + '</div>' : '') +
        '<label class="field"><span class="field__label">' + esc(t('cat.testUrls')) + '</span><textarea id="wz-test-urls" rows="3" placeholder="https://…">' + esc(pick.extra || '') + '</textarea></label>' +
        '<div class="wz-actions"><button type="button" class="btn btn--outline" data-wz-act="test-works">' + icon('play') + esc(t('cat.testWorks')) + '</button></div></fieldset>';
    }
    return html + '</div>';
  }
  // A source's buttons, always the same ones in the same places: crawling on the left, the source itself on the
  // right. One that can't be used now is greyed out, with why on hover
  function catSourceActions(s) {
    var busy = Boolean(s.job), crawled = Boolean(s.lastCrawlAt || s.works);
    var b = function (o) {
      var why = o.off ? o.why : o.title;
      return '<button type="button" class="btn ' + (o.cls || 'btn--outline') + ' btn--small" data-lib="' + o.act + '" data-id="' + esc(s.id) + '"' + (o.mode ? ' data-mode="' + o.mode + '"' : '') +
        (o.off ? ' disabled aria-disabled="true"' : '') + (why ? ' title="' + esc(why) + '"' : '') + '>' + icon(o.icon) + esc(o.label) + '</button>';
    };
    var whileBusy = t('cat.why.crawling');
    return '<div class="cat-src__actions">' +
      '<div class="cat-src__group" role="group" aria-label="' + esc(t('cat.grpCrawl')) + '">' +
        b({ act: 'cat-src-crawl', mode: s.lastCrawlAt ? 'update' : 'full', cls: 'btn--primary', icon: 'sync', label: t(s.lastCrawlAt ? 'cat.update' : (s.interrupted ? 'cat.resume' : 'cat.crawl')), off: busy, why: whileBusy }) +
        b({ act: 'cat-src-crawl', mode: 'full', icon: 'travel_explore', label: t('cat.fullCrawl'), off: busy || !s.lastCrawlAt, why: busy ? whileBusy : t('cat.why.firstIsFull') }) +
        b({ act: 'cat-src-stop', icon: 'stop', label: t('proc.stop'), off: !busy, why: t('cat.why.notCrawling') }) +
        // (works whose title a crawl read as a label, "On going": only their pages read again)
        (s.badTitles ? b({ act: 'cat-src-crawl', mode: 'titles', icon: 'edit', label: t('cat.fixTitles', { count: s.badTitles }), title: t('cat.fixTitlesHelp'), off: busy, why: whileBusy }) : '') +
        b({ act: 'cat-clear-catalog', icon: 'restart_alt', label: t('cat.cleanCrawl'), title: t('cat.cleanHelp'), off: busy || !crawled, why: busy ? whileBusy : t('cat.why.nothingCrawled') }) +
      '</div>' +
      '<div class="cat-src__group" role="group" aria-label="' + esc(t('cat.grpSource')) + '">' +
        b({ act: 'cat-src-test', cls: 'btn--text', icon: 'search', label: t('cat.test') }) +
        b({ act: 'cat-src-edit', cls: 'btn--text', icon: 'edit', label: t('cat.edit') }) +
        b({ act: 'cat-src-template', cls: 'btn--text', icon: 'bookmark_add', label: t('cat.tpl.save'), title: t('cat.tpl.saveHelp') }) +
        b({ act: 'cat-src-delete', cls: 'btn--text btn--danger', icon: 'delete', label: t('manage.delete'), off: busy, why: whileBusy }) +
      '</div></div>';
  }
  // Site templates: complete settings for a known site (or a site engine), added as a source in one step; the
  // administrator's own (saved from a source or imported) can be exported and removed
  function loadCatTemplates() {
    var st = catSourcesState();
    return api('GET', '/api/catalog/site-templates').then(function (r) { st.templates = r.templates; st.tplError = null; }, function (e) { st.tplError = e; })
      .then(function () { if (isCatalogRoute()) A().renderPage(); });
  }
  function catTemplatesHtml() {
    var st = catSourcesState();
    var head = '<section class="card cat-tpl" id="cat-tpl"><div class="cat-tpl__head"><h2 class="card__title">' + icon('dashboard') + esc(t('cat.tpl.title')) + '</h2>' +
      '<button type="button" class="btn btn--outline btn--small" data-lib="cat-tpl-import">' + icon('upload') + esc(t('cat.tpl.import')) + '</button></div>' +
      '<p class="muted small">' + esc(t('cat.tpl.help')) + '</p>';
    if (st.tplError) return head + '<p class="notice notice--error small">' + esc(A().errMsg(st.tplError)) + '</p></section>';
    if (!st.templates) return head + spinner + '</section>';
    var group = function (g) {
      var list = st.templates.filter(function (x) { return x.group === g; });
      if (!list.length) return g === 'mine' ? '<h3 class="cat-tpl__group">' + esc(t('cat.tpl.grp.mine')) + '</h3><p class="muted small">' + esc(t('cat.tpl.noneMine')) + '</p>' : '';
      return '<h3 class="cat-tpl__group">' + esc(t('cat.tpl.grp.' + g)) + '</h3><ul class="cat-tpl__list">' + list.map(function (x) {
        var meta = [x.needsUrl ? t('cat.tpl.anySite') : (x.hosts[0] || x.url || '')].concat(x.checked ? [t('cat.tpl.checked', { date: x.checked })] : []).concat(x.used ? [t('cat.tpl.used', { count: x.used })] : []);
        return '<li class="cat-tpl__item"><div class="cat-tpl__text"><strong>' + esc(x.name) + '</strong> <span class="muted small">' + esc(meta.join(' · ')) + '</span>' +
          (x.description ? '<p class="muted small">' + esc(x.description) + '</p>' : '') + (x.notes ? '<p class="small">' + esc(x.notes) + '</p>' : '') + '</div>' +
          '<div class="cat-tpl__btns"><button type="button" class="btn btn--primary btn--small" data-lib="cat-tpl-add" data-id="' + esc(x.id) + '">' + icon('add') + esc(t('cat.tpl.add')) + '</button>' +
          '<button type="button" class="btn btn--text btn--small" data-lib="cat-tpl-export" data-id="' + esc(x.id) + '" title="' + esc(t('cat.tpl.exportHelp')) + '">' + icon('download') + esc(t('cat.tpl.export')) + '</button>' +
          (x.builtIn ? '' : '<button type="button" class="btn btn--text btn--danger btn--small" data-lib="cat-tpl-delete" data-id="' + esc(x.id) + '">' + icon('delete') + esc(t('manage.delete')) + '</button>') +
          '</div></li>';
      }).join('') + '</ul>';
    };
    return head + group('site') + group('engine') + group('mine') + '</section>';
  }
  function catalogSources() {
    var st = catSourcesState();
    if (st.tplOpen && !st.templates && !st.tplError && !st.tplLoading) { st.tplLoading = true; loadCatTemplates().then(function () { st.tplLoading = false; }); }
    var head = catalogTabs('sources') + '<p class="page-lead">' + esc(t('cat.sourcesIntro')) + '</p>' +
      '<div class="toolbar"><div class="toolbar__group"><button class="btn btn--primary btn--pill" data-lib="cat-src-add">' + icon('add') + esc(t('cat.addSource')) + '</button>' +
      '<button class="btn btn--outline btn--pill" data-lib="cat-tpl-toggle" aria-expanded="' + (st.tplOpen ? 'true' : 'false') + '" aria-controls="cat-tpl">' + icon('dashboard') + esc(t('cat.tpl.fromTemplate')) + '</button>' +
      (st.data && st.data.sources.length ? '<button class="btn btn--outline btn--pill" data-lib="cat-clear-catalog" title="' + esc(t('cat.cleanHelp')) + '">' + icon('restart_alt') + esc(t('cat.cleanCrawl')) + '</button>' : '') + '</div></div>' +
      (st.tplOpen ? catTemplatesHtml() : '');
    if (st.error) return head + errorBanner(st.error);
    if (!st.data) return head + spinner;
    if (!st.data.sources.length) return head + emptyState('travel_explore', t('cat.noSourcesTitle'), t('cat.noSourcesAdmin'));
    // (clearing the crawled catalog: works, chapters, merges and covers; the sources stay)
    var danger = '<section class="card cat-danger"><h2 class="card__title">' + esc(t('cat.clearTitle')) + '</h2><p class="muted small">' + esc(t('cat.clearHelp')) + '</p>' +
      '<button type="button" class="btn btn--outline btn--danger btn--small" data-lib="cat-clear-catalog">' + icon('delete') + esc(t('cat.clearButton')) + '</button></section>';
    return head + '<div class="lib-list">' + st.data.sources.map(function (s) {
      var stats = s.lastStats;
      return '<section class="card lib-card cat-src">' +
        '<div class="lib-card__head">' + sourceIconHtml(s.id, 'lib-card__icon') + '<div class="lib-card__titles">' +
          '<h2 class="card__title">' + esc(s.name) + '</h2><p class="muted small">' + esc(s.label + ' · ' + s.baseUrl) + '</p></div></div>' +
        '<p class="small">' + esc(t('cat.srcWorks', { count: s.works })) + (s.lastCrawlAt ? ' · ' + esc(t('cat.srcLast', { time: A().fmtDate(s.lastCompleteAt || s.lastCrawlAt) })) : ' · ' + esc(t('cat.srcNever'))) +
          ' · ' + esc(s.schedule === 'hours' ? t('cat.everyHours', { count: s.scheduleHours || 1 }) : t('cat.schedule.' + (s.schedule || 'manual'))) +
          (s.enabled === false ? ' · ' + esc(t('cat.paused')) : '') +
          (s.blacklist ? ' · ' + esc(t('cat.blacklistHides', { count: s.hidden || 0 })) : '') + '</p>' +
        (stats ? '<p class="muted small">' + esc(t('cat.srcStats', { listed: stats.listed, added: stats.added, read: stats.read, errors: stats.errors, chapters: stats.chapters })) + (stats.partial ? ' · ' + esc(t('cat.srcPartial', { count: stats.partial })) : '') + '</p>' : '') +
        // What detection found (automatic sources: at creation, then at every crawl)
        (s.autoDetect === true && s.detected ? '<p class="muted small cat-detected">' + icon('search') + '<span>' + esc(t('cat.detectedAt', { time: A().fmtDate(s.detected.at) }) + ' ' + detectSummary({ notes: s.detected.notes, found: s.detected.found || {}, blocked: s.detected.blocked, settings: s })) + '</span></p>' : '') +
        (s.autoDetect !== true ? '<p class="muted small">' + esc(t('cat.manualSettings')) + '</p>' : '') +
        (s.lastError ? '<p class="notice notice--error small">' + esc(s.lastError) + '</p>' : '') +
        (s.interrupted ? '<p class="notice notice--info small">' + esc(t('cat.interrupted')) + '</p>' : '') +
        crawlLine(s) +
        catSourceActions(s) + testReport(st.tests[s.id]) +
      '</section>';
    }).join('') + '</div>' + danger;
  }
  /* ---------------- Source wizard (Add / Edit a source) ----------------
   * Step by step, everything a source needs: the site (and what Detect finds there), the kind of site, how its
   * works are listed, what a work page holds, its chapters, how to crawl it, then a Test before saving. Steps that
   * don't apply are skipped (a source set up automatically needs only the first and the last ones; a site with a
   * known theme doesn't need selectors). Selectors can be typed or picked: the preview shows one of the site's
   * pages (fetched by the server, inert: no scripts, nothing loaded from the site by the browser), where hovering
   * shows an element and clicking it picks it — like the browser's "select an element" tool — or, in Navigate
   * mode, follows a link. */
  var WZ_SEL = {
    item: { page: 'list', kind: 'repeat' }, link: { page: 'list', kind: 'rel', rel: 'item', attr: 'href' }, title: { page: 'list', kind: 'rel', rel: 'item' }, cover: { page: 'list', kind: 'rel', rel: 'item', attr: 'src' },
    workTitle: { page: 'work', kind: 'single' }, workCover: { page: 'work', kind: 'single', attr: 'src' }, summary: { page: 'work', kind: 'single' }, genres: { page: 'work', kind: 'multi' },
    authors: { page: 'work', kind: 'multi' }, altTitles: { page: 'work', kind: 'single', every: true }, status: { page: 'work', kind: 'single' },
    tags: { page: 'work', kind: 'multi' }, type: { page: 'work', kind: 'single' }, year: { page: 'work', kind: 'single' },
    chapter: { page: 'work', kind: 'repeat' }, chapterLink: { page: 'work', kind: 'rel', rel: 'chapter', attr: 'href' }, chapterTitle: { page: 'work', kind: 'rel', rel: 'chapter' }, chapterDate: { page: 'work', kind: 'rel', rel: 'chapter' }
  };
  var WZ_CLEAN = ['workTitle', 'altTitles', 'summary', 'genres', 'tags', 'authors', 'status', 'type', 'year'];
  var wz = null;
  var wzCopyAct = function (a) { return { kind: a.kind === 'scroll' ? 'scroll' : 'click', selector: a.selector || '', mode: a.mode === 'open' ? 'open' : 'add', loads: (a.loads || []).slice(0, 2) }; };
  // A setting being picked: a selector ('item'…) or a click ('act:work:0')
  var WZ_CLICK = { kind: 'click' };
  var WZ_SCROLLBOX = { kind: 'scrollbox' };
  var wzSpec = function (key) {
    var m = /^act:(list|work|chapters):(\d)$/.exec(key || '');
    if (!m) return WZ_SEL[key] || null;
    var a = wz.draft.actions[m[1]][Number(m[2])];
    return a && a.kind === 'scroll' ? WZ_SCROLLBOX : WZ_CLICK;
  };
  var wzFieldLabel = function (key) { var m = /^act:(\w+):(\d)$/.exec(key || ''); return m ? t('wz.clickN', { n: Number(m[2]) + 1 }) : t('cat.sel.' + key); };
  // The clicks the preview makes for a step (the chapters' come after the work page's)
  var wzActionsFor = function (step) { var a = wz.draft.actions; return step === 'list' ? a.list : step === 'work' ? a.work : step === 'chapters' ? a.work.concat(a.chapters) : []; };
  function wzDraftFrom(s) {
    var d = Object.assign({ name: '', siteUrl: '', autoDetect: true, type: 'custom', baseUrl: '', languages: '', listPath: '', contentRating: 'safe,suggestive,erotica', listing: 'pages', sitemaps: '',
      workPattern: '', chapterPattern: '', includeChapters: true, maxWorks: '', gapMs: '', concurrency: '', schedule: 'manual', render: false, renderWait: '' }, s || {});
    d.render = Boolean(s && s.render); d.renderWait = s && s.renderWaitMs ? String(Math.round(s.renderWaitMs / 1000)) : '';
    // Blacklist (one per line in the form), "every N hours", paused
    var bl = (s && s.blacklist) || {};
    d.blGenres = (bl.genres || []).join('\n'); d.blTags = (bl.tags || []).join('\n'); d.blAuthors = (bl.authors || []).join('\n');
    d.scheduleHours = s && s.scheduleHours ? String(s.scheduleHours) : '';
    d.paused = Boolean(s && s.enabled === false);
    d.checkOngoing = !(s && s.checkOngoing === false);
    d.fullChapters = !(s && s.fullChapters === false); d.chaptersUrl = (s && s.chaptersUrl) || '';
    d.clean = JSON.parse(JSON.stringify((s && s.clean) || {}));
    // Access (sites that answer 403): the saved cookies and headers aren't shown, only their names
    var ac = (s && s.access) || {};
    d.accessMode = ac.mode === 'plain' ? 'plain' : 'auto'; d.accessCookies = ''; d.accessHeaders = ''; d.removeCookies = false; d.removeHeaders = false;
    d.savedCookieNames = ac.cookieNames || []; d.savedHeaderNames = ac.headerNames || [];
    d.sitemaps = Array.isArray(d.sitemaps) ? d.sitemaps.join('\n') : d.sitemaps || '';
    d.selectors = Object.assign({}, (s && s.selectors) || {});
    // Clicks to make before collecting, per page: { list, work, chapters: [{ selector, mode }] }
    var acts = (s && s.actions) || {};
    d.actions = { list: (acts.list || []).map(wzCopyAct), work: (acts.work || []).map(wzCopyAct), chapters: (acts.chapters || []).map(wzCopyAct) };
    if (s) { d.siteUrl = s.siteUrl || s.baseUrl || ''; d.autoDetect = s.autoDetect === true; d.maxWorks = s.maxWorks || ''; d.gapMs = s.gapMs || ''; d.concurrency = s.concurrency || ''; }
    return d;
  }
  // The steps that apply to this draft
  // The steps that apply. Sites read with the generic reader get the Work page and Chapters steps also with
  // automatic settings (detection finds the works, sitemaps and patterns; picks add what it can't: summary, genres,
  // chapter rows, clicks…). The Works list step is left out when the sitemaps already list the works.
  function wzSitemapWorks() {
    var d = wz.draft;
    return d.listing === 'sitemap' && Boolean(d.workPattern) && Boolean((wz.detected && wz.detected.found && wz.detected.found.works > 0) || wz.editing);
  }
  function wzSteps() {
    var d = wz.draft, theme = d.type === 'madara' || d.type === 'mangareader';
    var pages = d.type === 'custom' ? ['work'].concat(d.includeChapters !== false ? ['chapters'] : []) : [];
    if (d.autoDetect) return ['site'].concat(pages, ['crawl', 'review']);
    var list = ['site', 'kind'];
    if ((d.type === 'custom' || theme) && (!wzSitemapWorks() || wz.showList)) list.push('list');
    return list.concat(pages, ['crawl', 'review']);
  }
  function openSourceWizard(src) {
    var st = catSourcesState();
    wz = { editing: src ? src.id : null, draft: wzDraftFrom(src), step: 'site', detected: src && src.detected ? { found: src.detected.found, notes: src.detected.notes, at: src.detected.at } : null,
      detecting: false, test: null, saving: false, error: null, pv: { url: '', page: null, loading: false, error: null, mode: 'pick', target: null, info: null, images: true, scripts: false, block: true, wait: 0 }, sampleWork: (src && src.detected && src.detected.found && src.detected.found.sampleWork && src.detected.found.sampleWork.url) || '', types: st.types || [] };
    var dlg = $('#src-wizard');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'src-wizard'; dlg.className = 'wizard';
      dlg.setAttribute('aria-labelledby', 'wz-title');
      document.body.appendChild(dlg);
      dlg.addEventListener('click', wzClick);
      dlg.addEventListener('input', wzInput);
      dlg.addEventListener('change', wzInput);
      dlg.addEventListener('keydown', function (e) { if (e.key === 'Enter' && e.target.id === 'wz-pv-url') { e.preventDefault(); var u = e.target.value.trim(); if (u) wzLoadPreview(u); } });
      dlg.addEventListener('close', function () { wz = null; });
    }
    wzRender();
    if (!dlg.open) dlg.showModal();
  }
  // Templates: start from one (fills the listing and the work page's fields), or find the ones that fit the site
  function wzTemplatesBox() {
    var tp = wz.templates;
    if (!tp) { wz.templates = { list: null }; api('GET', '/api/catalog/templates').then(function (r) { wz.templates.list = r.templates; if (wz.step === 'list') wzRender(); }, function () {}); tp = wz.templates; }
    var f = wz.tplFind;
    var groups = {};
    (tp.list || []).forEach(function (x) { (groups[x.group] = groups[x.group] || []).push(x); });
    return '<section class="wz-templates"><h3 class="small">' + esc(t('wz.templates')) + '</h3><p class="muted small">' + esc(t('wz.templatesHelp')) + '</p>' +
      '<div class="wz-actions"><select class="select select--compact" id="wz-tpl"><option value="">' + esc(t('wz.templatePick')) + '</option>' +
        Object.keys(groups).map(function (g) { return '<optgroup label="' + esc(g) + '">' + groups[g].map(function (x) { return '<option value="' + esc(x.id) + '" title="' + esc(x.description) + '">' + esc(x.name) + '</option>'; }).join('') + '</optgroup>'; }).join('') + '</select>' +
        '<button type="button" class="btn btn--outline btn--small" data-wz-act="tpl-use">' + esc(t('wz.templateUse')) + '</button>' +
        '<button type="button" class="btn btn--outline btn--small" data-wz-act="tpl-find"' + (f && f.loading ? ' disabled' : '') + '>' + (f && f.loading ? '<span class="spinner spinner--sm"></span>' : icon('search')) + esc(t('wz.templateFind')) + '</button></div>' +
      (f && f.error ? '<p class="notice notice--error small">' + esc(A().errMsg(f.error)) + '</p>' : '') +
      (f && f.results ? (f.results.length ? '<ul class="wz-tpl-results">' + f.results.map(function (r) {
        return '<li><strong>' + esc(r.name) + '</strong>' + (r.likely ? ' <span class="badge">' + esc(t('wz.templateLikely')) + '</span>' : '') + '<br><span class="muted small">' +
          esc(r.error ? r.error : t('wz.templateResult', { works: r.works, fields: r.fields.length ? r.fields.join(', ') : '—', sample: r.sample || '—' })) + '</span>' +
          (r.works ? ' <button type="button" class="btn btn--text btn--small" data-wz-act="tpl-apply" data-id="' + esc(r.id) + '">' + esc(t('wz.templateUse')) + '</button>' : '') + '</li>';
      }).join('') + '</ul>' : '<p class="muted small">' + esc(t('wz.templateNone')) + '</p>') : '') +
    '</section>';
  }
  function wzApplyTemplate(id) {
    var x = ((wz.templates && wz.templates.list) || []).filter(function (y) { return y.id === id; })[0];
    if (!x) return;
    var d = wz.draft;
    d.type = 'custom'; d.listing = 'pages';
    // (the template's settings replace those it has; the others stay)
    Object.keys(x.selectors).forEach(function (k) { d.selectors[k] = x.selectors[k]; });
    wz.pv.info = t('wz.templateApplied', { name: x.name });
    wzResetPreview(); wzRender();
  }
  function wzField(key, label, opts) {
    opts = opts || {};
    var d = wz.draft, sel = key.indexOf('sel.') === 0, k = sel ? key.slice(4) : key;
    var v = sel ? d.selectors[k] || '' : d[k];
    var id = 'wz-' + key.replace(/\./g, '-');
    var input;
    if (opts.type === 'select') input = '<select class="select" id="' + id + '" data-wz="' + key + '">' + opts.options.map(function (o) { return '<option value="' + esc(o.value) + '"' + (String(o.value) === String(v) ? ' selected' : '') + '>' + esc(o.label) + '</option>'; }).join('') + '</select>';
    else if (opts.type === 'checkbox') return '<label class="checkbox wz-check"><input type="checkbox" id="' + id + '" data-wz="' + key + '"' + (v ? ' checked' : '') + ' /><span>' + esc(label) + '</span></label>' + (opts.help ? '<small class="field__help">' + esc(opts.help) + '</small>' : '');
    else if (opts.type === 'textarea') input = '<textarea id="' + id + '" data-wz="' + key + '" rows="' + (opts.rows || 3) + '" placeholder="' + esc(opts.placeholder || '') + '">' + esc(v) + '</textarea>';
    else input = '<input type="text" id="' + id + '" data-wz="' + key + '" value="' + esc(v) + '" placeholder="' + esc(opts.placeholder || '') + '" autocomplete="off" />';
    // A selector that can be picked in the preview
    var pick = sel && WZ_SEL[k] ? '<button type="button" class="btn btn--outline btn--small wz-pick' + (wz.pv.target === k ? ' is-active' : '') + '" data-wz-pick="' + k + '" title="' + esc(t('wz.pickHelp')) + '" aria-pressed="' + (wz.pv.target === k ? 'true' : 'false') + '">' + icon('ads_click') + esc(t('wz.pick')) + '</button>' : '';
    var missing = sel && !v && wzFound(k) === false;
    // Clean up the values (text fields with a selector): counts, a label before the value, only the element's own
    // text, a regular expression to remove
    var cleanable = sel && v && WZ_CLEAN.indexOf(k) !== -1 && !/@/.test(v);
    var cr = (d.clean && d.clean[k]) || {};
    var cleanBox = cleanable ? '<details class="wz-clean"' + (cr.counts || cr.label || cr.own || cr.remove ? ' open' : '') + '><summary class="small">' + esc(t('wz.clean')) + '</summary>' +
      ['counts', 'label', 'own'].map(function (x) { return '<label class="checkbox small"><input type="checkbox" data-wz="clean.' + k + '.' + x + '"' + (cr[x] ? ' checked' : '') + ' /><span>' + esc(t('wz.clean.' + x)) + '</span></label>'; }).join('') +
      '<label class="small wz-clean__re">' + esc(t('wz.clean.remove')) + ' <input type="text" data-wz="clean.' + k + '.remove" value="' + esc(cr.remove || '') + '" placeholder="\\(new\\)|★" autocomplete="off" /></label></details>' : '';
    return '<div class="field wz-field' + (missing ? ' is-missing' : '') + '"><label for="' + id + '">' + esc(label) + (missing ? ' <span class="badge badge--danger">' + esc(t('wz.foundMissingShort')) + '</span>' : '') + '</label><div class="wz-field__row">' + input + pick + '</div>' + (opts.help ? '<small class="field__help">' + esc(opts.help) + '</small>' : '') + cleanBox + '</div>';
  }
  var WZ_TITLES = { site: 'wz.step.site', kind: 'wz.step.kind', list: 'wz.step.list', work: 'wz.step.work', chapters: 'wz.step.chapters', crawl: 'wz.step.crawl', review: 'wz.step.review' };
  function wzStepBody(step) {
    var d = wz.draft, sel = function (k, ph) { return wzField('sel.' + k, t('cat.sel.' + k), { placeholder: ph }); };
    if (step === 'site') {
      var det = wz.detected;
      return '<p class="muted">' + esc(t('wz.siteIntro')) + '</p>' +
        wzField('name', t('manage.name'), { placeholder: t('cat.srcNamePlaceholder') }) +
        wzField('siteUrl', t('cat.srcSiteUrl'), { placeholder: 'https://example.com', help: t('cat.detectHelp') }) +
        '<div class="wz-actions"><button type="button" class="btn btn--outline" data-wz-act="detect"' + (wz.detecting ? ' disabled' : '') + '>' + (wz.detecting ? '<span class="spinner spinner--sm"></span>' : icon('search')) + esc(t('cat.detect')) + '</button></div>' +
        (det ? '<div class="notice notice--info wz-detected">' + esc(detectSummary(Object.assign({ settings: wz.draft }, det))) + '</div>' : '') +
        wzField('autoDetect', t('cat.srcAuto'), { type: 'checkbox', help: t('cat.srcAutoHelp') });
    }
    if (step === 'kind') {
      return wzField('type', t('cat.srcType'), { type: 'select', help: t('cat.srcTypeHelp'), options: wz.types.map(function (x) { return { value: x.type, label: x.label }; }) }) +
        wzField('baseUrl', t('cat.srcUrl'), { placeholder: 'https://example.com', help: t('cat.srcUrlHelp') }) +
        wzField('languages', t('cat.srcLanguages'), { placeholder: 'en, es', help: t('cat.srcLanguagesHelp') }) +
        (d.type === 'mangadex' ? wzField('contentRating', t('cat.srcRating'), { help: t('cat.srcRatingHelp') }) : '') +
        wzField('includeChapters', t('cat.srcChapters'), { type: 'checkbox', help: t('cat.srcChaptersHelp') }) +
        (wzSitemapWorks() && !wz.showList ? '<p class="notice notice--info small wz-from-sitemaps">' + icon('check') + '<span>' + esc(t('wz.worksFromSitemaps', { count: (wz.detected && wz.detected.found && wz.detected.found.works) || '…', pattern: d.workPattern })) + ' ' +
          '<button type="button" class="link-button" data-wz-act="show-list">' + esc(t('wz.changeListing')) + '</button></span></p>' : '');
    }
    if (step === 'list') {
      var out = wzField('listing', t('cat.srcListing'), { type: 'select', help: t('cat.srcListingHelp'), options: [{ value: 'sitemap', label: t('cat.listing.sitemap') }, { value: 'pages', label: t('cat.listing.pages') }] });
      if (d.listing === 'sitemap') {
        out += wzField('sitemaps', t('cat.srcSitemaps'), { type: 'textarea', rows: 2, help: t('cat.srcSitemapsHelp') }) +
          wzField('workPattern', t('cat.srcWorkPattern'), { placeholder: '/manga/*/', help: t('cat.srcPatternHelp') });
        var pats = wz.detected && wz.detected.found && wz.detected.found.patterns;
        if (pats && pats.length) out += '<p class="muted small">' + esc(t('wz.patternsSeen')) + ' ' + pats.slice(0, 6).map(function (p) { return p.pattern + ' (' + p.count + ')'; }).join(' · ') + '</p>';
      } else if (d.type === 'custom') {
        out += wzTemplatesBox() + '<p class="muted small">' + esc(t('wz.listIntro')) + '</p>' +
          wzField('sel.listUrl', t('cat.sel.listUrl'), { placeholder: 'https://site.com/manga/page/{page}/', help: t('wz.listUrlHelp') }) +
          wzField('sel.firstPage', t('wz.firstPage'), { placeholder: '1' }) +
          wzField('sel.maxPages', t('wz.maxPages'), { placeholder: '5000', help: t('wz.maxPagesHelp') }) +
          wzField('sel.extraListUrls', t('wz.extraListUrls'), { type: 'textarea', rows: 2, placeholder: '/manhwa?page={page}', help: t('wz.extraListUrlsHelp') }) +
          wzActionsBox('list') + sel('item', '.manga-list .item') + sel('link', 'a@href') +
          wzField('sel.linkPattern', t('wz.linkPattern'), { placeholder: '^/manga/([^/]+)/?$', help: t('wz.linkPatternHelp') }) +
          sel('title', 'h3') + sel('cover', 'img@src');
      }
      if (d.type === 'madara' || d.type === 'mangareader') out += wzField('listPath', t('cat.srcListPath'), { placeholder: 'manga', help: t('cat.srcListPathHelp') });
      return out;
    }
    if (step === 'work') {
      return '<p class="muted small">' + esc(t(d.autoDetect ? 'wz.workIntroAuto' : 'wz.workIntro')) + '</p>' + wzFoundBox('work') + wzActionsBox('work') +
        sel('workTitle', 'h1') + sel('workCover', '.cover img@src') + sel('summary', '.description') + sel('genres', '.genres a') + sel('tags', '.tags a') + sel('authors', '.author a') +
        sel('altTitles', '.alt-names') + wzField('sel.altSeparator', t('cat.sel.altSeparator'), { placeholder: ', ; /', help: t('cat.sel.altSeparatorHelp') }) +
        sel('status', '.status') + sel('type', '.type') + sel('year', '.released');
    }
    if (step === 'chapters') {
      return '<p class="muted small">' + esc(t('wz.chaptersIntro')) + '</p>' + wzFoundBox('chapters') + wzActionsBox('chapters') +
        sel('chapter', '.chapter-list li') + sel('chapterLink', 'a@href') + sel('chapterTitle', 'a') + sel('chapterDate', '.date') +
        wzField('chapterPattern', t('cat.srcChapterPattern'), { placeholder: '/manga/*/*/', help: t('cat.srcChapterPatternHelp') }) +
        wzField('fullChapters', t('cat.fullChapters'), { type: 'checkbox', help: t('cat.fullChaptersHelp') }) +
        (d.fullChapters !== false ? wzField('chaptersUrl', t('cat.chaptersUrl'), { placeholder: '{url}/chapters?page={page}', help: t('cat.chaptersUrlHelp') }) : '');
    }
    if (step === 'crawl') {
      return wzField('schedule', t('cat.srcSchedule'), { type: 'select', options: ['manual', 'hours', 'daily', 'weekly'].map(function (x) { return { value: x, label: t('cat.schedule.' + x) }; }) }) +
        (d.schedule === 'hours' ? wzField('scheduleHours', t('cat.scheduleHours'), { placeholder: '6' }) : '') +
        wzField('paused', t('cat.pauseSource'), { type: 'checkbox', help: t('cat.pauseSourceHelp') }) +
        (d.includeChapters !== false ? wzField('checkOngoing', t('cat.checkOngoing'), { type: 'checkbox', help: t('cat.checkOngoingHelp') }) : '') +
        wzField('concurrency', t('cat.srcConcurrency'), { placeholder: String((catSourcesState().data && catSourcesState().data.defaultConcurrency) || 3), help: t('cat.srcConcurrencyHelp') }) +
        wzField('render', t('wz.render'), { type: 'checkbox', help: t('wz.renderHelp') }) +
        (d.render ? wzField('renderWait', t('wz.renderWait'), { placeholder: '8', help: t('wz.renderWaitHelp') }) : '') +
        '<fieldset class="wz-blacklist"><legend>' + esc(t('cat.access')) + '</legend><p class="muted small">' + esc(t('cat.accessHelp')) + '</p>' +
          wzField('accessMode', t('cat.accessMode'), { type: 'select', options: [{ value: 'auto', label: t('cat.accessAuto') }, { value: 'plain', label: t('cat.accessPlain') }] }) +
          wzField('accessCookies', t('cat.accessCookies'), { type: 'textarea', rows: 2, placeholder: d.savedCookieNames.length ? t('cat.accessSaved', { names: d.savedCookieNames.join(', ') }) : 'name=value; other=value', help: t('cat.accessCookiesHelp') }) +
          (d.savedCookieNames.length ? wzField('removeCookies', t('cat.accessRemoveCookies'), { type: 'checkbox' }) : '') +
          wzField('accessHeaders', t('cat.accessHeaders'), { type: 'textarea', rows: 2, placeholder: d.savedHeaderNames.length ? t('cat.accessSaved', { names: d.savedHeaderNames.join(', ') }) : 'X-Api-Key: …', help: t('cat.accessHeadersHelp') }) +
          (d.savedHeaderNames.length ? wzField('removeHeaders', t('cat.accessRemoveHeaders'), { type: 'checkbox' }) : '') + '</fieldset>' +
        '<fieldset class="wz-blacklist"><legend>' + esc(t('cat.blacklist')) + '</legend><p class="muted small">' + esc(t('cat.blacklistHelp')) + '</p>' +
          wzField('blGenres', t('cat.blGenres'), { type: 'textarea', rows: 2 }) + wzField('blTags', t('cat.blTags'), { type: 'textarea', rows: 2 }) + wzField('blAuthors', t('cat.blAuthors'), { type: 'textarea', rows: 2 }) + '</fieldset>' +
        (d.autoDetect ? '' : wzField('gapMs', t('cat.srcGap'), { placeholder: '1500', help: t('cat.srcGapHelp') }) + wzField('maxWorks', t('cat.srcMax'), { placeholder: '0', help: t('cat.srcMaxHelp') }));
    }
    // review: what will be saved, and a Test with these settings
    var rows = (d.autoDetect ? [[t('cat.srcSiteUrl'), d.siteUrl], [t('cat.srcAuto'), t('common.yes')]] :
      [[t('cat.srcType'), (wz.types.filter(function (x) { return x.type === d.type; })[0] || {}).label || d.type], [t('cat.srcUrl'), d.baseUrl], [t('cat.srcListing'), t('cat.listing.' + d.listing)]])
        .concat(['list', 'work', 'chapters'].filter(function (g) { return d.actions[g].length; }).map(function (g) { return [t('wz.clicksIn.' + g), d.actions[g].map(function (a) { return a.kind === 'scroll' ? '↕ ' + (a.selector || a.loads[0] || '') : a.selector; }).join(' · ')]; }))
        .concat(Object.keys(d.selectors).filter(function (k) { return d.selectors[k]; }).map(function (k) { return [t('cat.sel.' + k) !== 'cat.sel.' + k ? t('cat.sel.' + k) : k, d.selectors[k]]; }));
    if (d.render) rows.push([t('wz.render'), t('common.yes')]);
    if (d.paused) rows.push([t('cat.pauseSource'), t('common.yes')]);
    [['blGenres', 'cat.blGenres'], ['blTags', 'cat.blTags'], ['blAuthors', 'cat.blAuthors']].forEach(function (x) { if (String(d[x[0]] || '').trim()) rows.push([t(x[1]), String(d[x[0]]).split(/\n+/).join(', ')]); });
    rows.push([t('cat.srcSchedule'), t('cat.schedule.' + d.schedule)]);
    return '<dl class="pref-list wz-review">' + rows.map(function (r) { return '<dt>' + esc(r[0]) + '</dt><dd><code>' + esc(r[1] || '—') + '</code></dd>'; }).join('') + '</dl>' +
      (d.autoDetect ? '<p class="muted small">' + esc(t('cat.detectNote')) + '</p>' : '') +
        '<div class="wz-actions"><button type="button" class="btn btn--outline" data-wz-act="test"' + (wz.test && wz.test.loading ? ' disabled' : '') + '>' + icon('play') + esc(t('cat.test')) + '</button></div>' + testReport(wz.test, wz.test && !wz.test.loading && !wz.test.error ? wz.testPick || (wz.testPick = { listed: [], urls: [], extra: '' }) : null);
  }
  // What the settings as they are find on a work of the site (a Test): each field found (with its value) or missing,
  // so it's clear what's left to pick
  var WZ_FOUND = {
    work: [['workTitle', 'title'], ['workCover', 'cover'], ['summary', 'summary'], ['genres', 'genres'], ['authors', 'authors'], ['altTitles', 'altTitles'], ['status', 'status']],
    chapters: [['chapter', 'chapterCount']]
  };
  function wzFoundValue(w, k) {
    var v = w && w[k];
    if (k === 'status') return v && v !== 'unknown' ? t('series.status.' + v) : '';
    if (k === 'chapterCount') return v ? t('cat.chapters', { count: v }) + ((w.firstChapters || []).length ? ' — ' + w.firstChapters.slice(0, 3).map(function (c) { return c.t || c.n; }).join(' · ') : '') : '';
    if (k === 'cover') return v ? t('wz.foundYes') : '';
    if (Array.isArray(v)) return v.join(', ');
    return v ? String(v).slice(0, 90) : '';
  }
  function wzFound(selKey) {
    var f = wz.found && wz.found.test && wz.found.test.work;
    if (!f) return null;
    var pair = WZ_FOUND.work.concat(WZ_FOUND.chapters).filter(function (p) { return p[0] === selKey; })[0];
    return pair ? Boolean(wzFoundValue(f, pair[1])) : null;
  }
  function wzFoundBox(step) {
    var f = wz.found || {};
    var head = '<div class="wz-found"><div class="wz-found__head"><h3 class="wz-clicks__title">' + esc(t('wz.foundTitle')) + '</h3>' +
      '<button type="button" class="btn btn--text btn--small" data-wz-act="found"' + (f.loading ? ' disabled' : '') + '>' + icon('sync') + esc(t('wz.foundCheck')) + '</button></div>';
    if (f.loading) return head + '<p class="muted small"><span class="spinner spinner--sm"></span> ' + esc(t('cat.testing')) + '</p></div>';
    if (f.error) return head + '<p class="notice notice--error small">' + esc(A().errMsg(f.error)) + '</p></div>';
    var w = f.test && f.test.work;
    if (!w) return head + '<p class="muted small">' + esc(t((f.test && f.test.errors && f.test.errors.length) ? 'wz.foundNoWork' : 'wz.foundNone')) + '</p></div>';
    return head + '<p class="muted small">' + esc(t('wz.foundOn', { title: w.title || w.url || '' })) + '</p><ul class="wz-found__list">' +
      WZ_FOUND[step].map(function (p) {
        var v = wzFoundValue(w, p[1]);
        return '<li class="' + (v ? 'is-found' : 'is-missing') + '">' + icon(v ? 'check' : 'close') + '<span><strong>' + esc(t('cat.sel.' + p[0])) + '</strong> ' +
          '<span class="muted">' + esc(v || t('wz.foundMissing')) + '</span></span></li>';
      }).join('') + '</ul></div>';
  }
  function wzCheckFound() {
    if (!wz) return;
    var mine = wz.found = { loading: true };
    api('POST', '/api/catalog/sources/test', wzFullBody()).then(function (r) { mine.test = r.test; if (r.test && r.test.works && r.test.works[0] && !wz.sampleWork) wz.sampleWork = r.test.works[0].url; },
      function (e) { mine.error = e; }).then(function () { mine.loading = false; if (wz && wz.found === mine) { var form = $('#wz-form'); if (form) { form.innerHTML = wzStepBody(wz.step); if (window.renderIcons) window.renderIcons(form); } } });
  }

  // "Before collecting, click": the buttons or tabs to press first on this page (a tab with the chapters, "Show
  // all"…), each picked in the preview; what each did in the preview is shown under it
  var WZ_ACT_RESULTS = { scrolled: 'wz.act.scrolled', noRequest: 'wz.act.noRequest', opened: 'wz.act.opened', added: 'wz.act.added', inPage: 'wz.act.inPage', notFound: 'wz.act.notFound', failed: 'wz.act.failed', otherSite: 'wz.act.otherSite', clicked: 'wz.act.clicked', missing: 'wz.act.notFound' };
  function wzActionsBox(group) {
    var list = wz.draft.actions[group], pv = wz.pv;
    // The preview's report: for this step's clicks (on the chapters step, after the work page's)
    var offset = group === 'chapters' ? wz.draft.actions.work.length : 0;
    var report = pv.page && pv.reportFor === wz.step ? pv.report || [] : [];
    return '<div class="wz-clicks"><h3 class="wz-clicks__title">' + esc(t('wz.clicksTitle')) + '</h3><p class="muted small">' + esc(t('wz.clicksHelp')) + '</p>' +
      list.map(function (a, i) {
        var key = 'act:' + group + ':' + i, r = report[offset + i];
        var scroll = a.kind === 'scroll';
        return '<div class="wz-click' + (scroll ? ' wz-click--scroll' : '') + '"><span class="wz-click__n">' + (i + 1) + '</span>' +
          '<input type="text" id="wz-' + key.replace(/:/g, '-') + '" data-wz="' + key + '" value="' + esc(a.selector) + '" placeholder="' + esc(t(scroll ? 'wz.scrollPlaceholder' : 'wz.clickPlaceholder')) + '" aria-label="' + esc(t('wz.clickN', { n: i + 1 })) + '" />' +
          '<button type="button" class="btn btn--outline btn--small wz-pick' + (pv.target === key ? ' is-active' : '') + '" data-wz-pick="' + key + '" aria-pressed="' + (pv.target === key) + '" title="' + esc(t('wz.pickHelp')) + '">' + icon('ads_click') + esc(t('wz.pick')) + '</button>' +
          '<select class="select select--compact" data-wz="actmode:' + group + ':' + i + '" aria-label="' + esc(t('wz.clickMode')) + '">' +
            '<option value="add"' + (!scroll && a.mode !== 'open' ? ' selected' : '') + '>' + esc(t('wz.clickAdd')) + '</option>' +
            '<option value="open"' + (!scroll && a.mode === 'open' ? ' selected' : '') + '>' + esc(t('wz.clickOpen')) + '</option>' +
            '<option value="scroll"' + (scroll ? ' selected' : '') + '>' + esc(t('wz.scrollKind')) + '</option></select>' +
          (scroll ? '<div class="wz-click__loads"><input type="url" data-wz="actloads:' + group + ':' + i + '" value="' + esc(a.loads[0] || '') + '" placeholder="https://…" aria-label="' + esc(t('wz.scrollLoads')) + '" />' +
            '<button type="button" class="btn btn--outline btn--small" data-wz-act="act-scroll" data-group="' + group + '" data-i="' + i + '" title="' + esc(t('wz.scrollTryHelp')) + '"' + (pv.scripts ? '' : ' disabled') + '>' + icon('sync') + esc(t('wz.scrollTry')) + '</button>' +
            '<small class="field__help">' + esc(t(pv.scripts ? 'wz.scrollLoadsHelp' : 'wz.scrollNeedsScripts')) + '</small></div>' : '') +
          '<button type="button" class="icon-btn" data-wz-act="act-del" data-group="' + group + '" data-i="' + i + '" aria-label="' + esc(t('wz.clickRemove')) + '">' + icon('close') + '</button>' +
          (r ? '<p class="small wz-click__result' + (/notFound|failed|otherSite|missing|noRequest/.test(r.result) ? ' is-bad' : '') + '">' + esc(t(WZ_ACT_RESULTS[r.result] || 'wz.act.inPage', { url: r.url || '', error: r.error || '', pages: r.pages || 0, chapters: r.chapters || 0 })) + '</p>' : '') +
        '</div>';
      }).join('') +
      (list.length < 5 ? '<button type="button" class="btn btn--text btn--small" data-wz-act="act-add" data-group="' + group + '">' + icon('add') + esc(t('wz.clickAdd1')) + '</button>' : '') +
    '</div>';
  }

  /* -------- the preview of the site's pages (steps with selectors) --------
   * The page as the site sent it (fetched by the server), shown in a sandboxed frame that may run scripts but has
   * no access to Thoth (an opaque origin: not the app's pages, cookies or API). It loads the site's images, styles
   * and fonts itself; the site's own scripts run only when asked ("Site scripts"), and the picker can wait a few
   * seconds for the page to finish loading. With "Images and styles" off, a copy that loads nothing from the site
   * is shown instead. The picker runs inside the frame (wzPickerMain) and talks to the wizard with messages. */
  var wzHasPreview = function (step) { return (step === 'list' && !wz.draft.autoDetect && wz.draft.type === 'custom' && wz.draft.listing !== 'sitemap') || step === 'work' || step === 'chapters'; };
  function wzPreviewBar() {
    var pv = wz.pv;
    return '<input type="url" id="wz-pv-url" value="' + esc(pv.typed != null ? pv.typed : pv.url) + '" placeholder="https://…" aria-label="' + esc(t('wz.pageAddress')) + '" />' +
      '<button type="button" class="btn btn--outline btn--small" data-wz-act="load">' + esc(t('wz.load')) + '</button>' +
      '<button type="button" class="btn btn--text btn--small" data-wz-act="reload" title="' + esc(t('wz.reload')) + '" aria-label="' + esc(t('wz.reload')) + '">' + icon('sync') + '</button>' +
      '<div class="seg" role="group" aria-label="' + esc(t('wz.mode')) + '">' +
        '<button type="button" class="seg__btn' + (pv.mode === 'pick' ? ' is-active' : '') + '" data-wz-mode="pick" aria-pressed="' + (pv.mode === 'pick') + '">' + icon('ads_click') + esc(t('wz.modePick')) + '</button>' +
        '<button type="button" class="seg__btn' + (pv.mode === 'interact' ? ' is-active' : '') + '" data-wz-mode="interact" aria-pressed="' + (pv.mode === 'interact') + '" title="' + esc(t('wz.interactHelp')) + '">' + icon('touch_app') + esc(t('wz.modeInteract')) + '</button>' +
        '<button type="button" class="seg__btn' + (pv.mode === 'navigate' ? ' is-active' : '') + '" data-wz-mode="navigate" aria-pressed="' + (pv.mode === 'navigate') + '">' + icon('open_in_new') + esc(t('wz.modeNavigate')) + '</button>' +
      '</div>' +
      '<div class="wz-preview__opts">' +
        '<label class="checkbox small"><input type="checkbox" id="wz-pv-images"' + (pv.images ? ' checked' : '') + ' /><span>' + esc(t('wz.images')) + '</span></label>' +
        '<label class="checkbox small" title="' + esc(t('wz.scriptsHelp')) + '"><input type="checkbox" id="wz-pv-scripts"' + (pv.scripts ? ' checked' : '') + (pv.images ? '' : ' disabled') + ' /><span>' + esc(t('wz.scripts')) + '</span></label>' +
        '<label class="checkbox small" title="' + esc(t('wz.blockHelp')) + '"><input type="checkbox" id="wz-pv-block"' + (pv.block ? ' checked' : '') + ' /><span>' + esc(t('wz.block')) + '</span></label>' +
        '<span class="small wz-preview__blocked" id="wz-pv-blocked">' + wzBlockedHtml() + '</span>' +
        '<label class="checkbox small" title="' + esc(t('wz.revealHelp')) + '"><input type="checkbox" id="wz-pv-reveal"' + (pv.reveal ? ' checked' : '') + ' /><span>' + esc(t('wz.reveal')) + '</span></label>' +
        '<label class="checkbox small" title="' + esc(t('wz.looseHelp')) + '"><input type="checkbox" id="wz-pv-loose"' + (pv.loose ? ' checked' : '') + ' /><span>' + esc(t('wz.loose')) + '</span></label>' +
        '<label class="small wz-wait">' + esc(t('wz.wait')) + ' <input type="number" id="wz-pv-wait" min="0" max="60" step="1" value="' + esc(pv.wait) + '" /> ' + esc(t('wz.seconds')) + '</label>' +
      '</div>';
  }
  function wzStatusText() {
    var pv = wz.pv, target = pv.target ? wzFieldLabel(pv.target) : null;
    if (pv.loading) return t(wz.draft.render ? 'wz.rendering' : 'wz.fetching');
    if (pv.page && !pv.ready) return pv.clicking ? t('wz.clicking', { n: pv.clicking }) : pv.waitLeft > 0 ? t('wz.waiting', { s: pv.waitLeft }) : t('wz.pageLoading');
    if (pv.info) return pv.info;
    if (pv.scrolling) return t('wz.scrolling');
    return pv.mode === 'navigate' ? t('wz.navigateHelp') : pv.mode === 'interact' ? (pv.interacted ? t('wz.interacted', { selector: pv.interacted }) : t('wz.interactHelp')) : target ? t('wz.pickingFor', { field: target }) : t('wz.chooseField');
  }
  // What the ad and pop-up blocker kept out of the page shown (counted in the frame)
  function wzBlockedHtml() {
    var b = wz && wz.pv.block && wz.pv.blocked;
    var n = b ? b.popups + b.redirects + b.ads + b.overlays : 0;
    return n ? '<span title="' + esc(t('wz.block.detail', b)) + '">' + icon('block') + esc(t('wz.block.count', { n: n })) + '</span>' : '';
  }
  // "First match": the characteristics of what was picked, each on or off; the selector is built from those on
  function wzBuildSel(parts) {
    var own = parts.filter(function (p) { return p.on && p.k !== 'parent'; });
    if (!own.length) own = [parts[0]];
    var tag = own.filter(function (p) { return p.k === 'tag'; }).map(function (p) { return p.css; }).join('');
    var rest = own.filter(function (p) { return p.k !== 'tag'; }).map(function (p) { return p.css; }).join('');
    var par = parts.filter(function (p) { return p.on && p.k === 'parent'; })[0];
    return (par ? par.css + ' ' : '') + (tag || (rest ? '' : parts[0].css)) + rest;
  }
  function wzBuilderHtml() {
    var pv = wz && wz.pv, b = pv && pv.builder;
    if (!b || !pv.loose || wz.draft.selectors[b.field] !== b.selector) return '';
    return '<div class="wz-builder"><p class="small">' + esc(t('wz.loose.by', { field: wzFieldLabel(b.field) })) + '</p><div class="wz-builder__parts">' +
      b.parts.map(function (p, i) {
        return '<label class="wz-builder__part"><input type="checkbox" data-wz-part="' + i + '"' + (p.on ? ' checked' : '') + ' /><code>' + esc(p.k === 'parent' ? t('wz.loose.inside', { sel: p.css }) : p.css) + '</code></label>';
      }).join('') + '</div><p class="small muted">' + esc(b.result || '') + '</p></div>';
  }
  function wzTestBuilder() {
    var b = wz.pv.builder, frame = $('#wz-frame');
    if (b && frame && frame.contentWindow) frame.contentWindow.postMessage({ thoth: 'config', test: { selector: b.selector, rel: b.rel, attr: b.attr } }, '*');
  }
  function wzStatus() {
    var bd = $('#wz-pv-builder'); if (bd && wz) bd.innerHTML = wzBuilderHtml();
    var bl = $('#wz-pv-blocked'); if (bl && wz) { bl.innerHTML = wzBlockedHtml(); if (window.renderIcons) window.renderIcons(bl); }
    var p = $('#wz-pv-status'); if (p && wz) p.textContent = wzStatusText();
    // A click made in Interact mode can become one of this step's clicks before collecting
    var x = $('#wz-pv-keep'), pv = wz && wz.pv, group = wz && ({ list: 'list', work: 'work', chapters: 'chapters' })[wz.step];
    if (x) x.innerHTML = pv && pv.mode === 'interact' && pv.interacted && group && wz.draft.actions[group].length < 5 ? '<button type="button" class="btn btn--outline btn--small" data-wz-act="keep-click">' + icon('add') + esc(t('wz.keepClick')) + '</button>' : '';
  }
  function wzRender() {
    var dlg = $('#src-wizard');
    if (!dlg || !wz) return;
    var steps = wzSteps();
    if (steps.indexOf(wz.step) === -1) wz.step = steps[0];
    var i = steps.indexOf(wz.step), last = i === steps.length - 1;
    var preview = wzHasPreview(wz.step);
    // The frame is built once per kind of page shown (list or work page), so the page and what it loaded stay
    // while settings are picked; the rest is drawn again
    var layout = preview ? 'pv-' + WZ_PAGE[wz.step] : 'form';
    if (dlg.dataset.layout !== layout || !$('#wz-form', dlg)) {
      dlg.dataset.layout = layout;
      dlg.innerHTML = '<div class="wizard__frame">' +
        '<header class="wizard__head"><h2 id="wz-title">' + esc(t(wz.editing ? 'cat.editSource' : 'cat.addSource')) + '</h2>' +
          '<button type="button" class="icon-btn" data-wz-act="close" aria-label="' + esc(t('common.close')) + '">' + icon('close') + '</button></header>' +
        '<ol class="wizard__steps" id="wz-steps"></ol>' +
        '<div class="wizard__body' + (preview ? ' wizard__body--split' : '') + '"><div class="wizard__form" id="wz-form"></div>' +
          (preview ? '<section class="wz-preview" aria-label="' + esc(t('wz.preview')) + '"><div class="wz-preview__bar" id="wz-pv-bar"></div>' +
            '<p class="small wz-preview__status" id="wz-pv-status" role="status"></p><div class="wz-preview__keep" id="wz-pv-keep"></div><div id="wz-pv-builder"></div><div id="wz-pv-error"></div><div class="wz-preview__holder" id="wz-frame-holder"></div></section>' : '') + '</div>' +
        '<footer class="wizard__foot" id="wz-foot"></footer></div>';
    }
    $('#wz-steps', dlg).innerHTML = steps.map(function (s, k) { return '<li class="' + (k === i ? 'is-current' : k < i ? 'is-done' : '') + '"><button type="button" data-wz-go="' + s + '"' + (k === i ? ' aria-current="step"' : '') + '>' + (k + 1) + '. ' + esc(t(WZ_TITLES[s])) + '</button></li>'; }).join('');
    $('#wz-form', dlg).innerHTML = wzStepBody(wz.step);
    $('#wz-foot', dlg).innerHTML = '<p class="wizard__error" role="alert">' + (wz.error ? esc(A().errMsg(wz.error)) : '') + '</p>' +
      (i > 0 ? '<button type="button" class="btn btn--text" data-wz-act="back">' + esc(t('wz.back')) + '</button>' : '') +
      (last ? '<button type="button" class="btn btn--primary" data-wz-act="save"' + (wz.saving ? ' disabled' : '') + '>' + esc(t('common.save')) + '</button>'
        : '<button type="button" class="btn btn--primary" data-wz-act="next">' + esc(t('wz.next')) + '</button>');
    if (preview) {
      $('#wz-pv-bar', dlg).innerHTML = wzPreviewBar();
      $('#wz-pv-error', dlg).innerHTML = wz.pv.error ? errorBanner(wz.pv.error)
        : wz.pv.page && !wz.pv.loading && wzShellPage(wz.pv.page) ? '<div class="small wz-preview__note" role="note">' + icon('help') + '<div><p>' +
          esc(t(wz.pv.page.rendered ? 'wz.shellRendered' : wz.pv.scripts ? 'wz.shellScripts' : 'wz.shellPage')) + '</p>' +
          (wz.pv.page.rendered ? '' : '<button type="button" class="btn btn--outline btn--small" data-wz-act="render-on">' + icon('travel_explore') + esc(t('wz.renderOn')) + '</button>') + '</div></div>' : '';
      wzStatus();
    }
    if (window.renderIcons) window.renderIcons(dlg);
    if ((wz.step === 'work' || wz.step === 'chapters') && !wz.found) wzCheckFound();
    if (preview) wzShowPreview();
  }
  // The frame showing the page; built again only when the page or how it's shown changes
  function wzShowPreview() {
    var pv = wz.pv, holder = $('#wz-frame-holder');
    if (!holder) return;
    if (!pv.page && !pv.loading && !pv.error && !pv.tried) {
      var url = wzDefaultPreviewUrl();
      pv.tried = true;
      if (url) return wzLoadPreview(url);
    }
    // The clicks of this step: made by the server (as crawls make them) — the page is fetched again when they
    // change; with the site's scripts, made in the page itself (real clicks)
    var acts = JSON.stringify(wzActionsFor(wz.step).filter(function (a) { return a.selector || (a.kind === 'scroll' && a.loads.length); }));
    if (pv.page && !pv.loading && !pv.scripts && pv.page.actionsKey !== acts && pv.base) return wzLoadPreview(pv.base);
    if (pv.page && !pv.loading && Boolean(pv.page.rendered) !== Boolean(wz.draft.render) && pv.base) return wzLoadPreview(pv.base);
    var key = pv.page ? [pv.seq, pv.images ? 1 : 0, pv.scripts ? 1 : 0, pv.block ? 1 : 0, pv.wait, pv.reloads || 0, pv.scripts ? acts : ''].join('|') : 'empty' + (pv.loading ? '-loading' : '');
    var frame = $('#wz-frame');
    if (frame && frame.dataset.key === key) return wzSendConfig();
    holder.innerHTML = '';
    frame = document.createElement('iframe');
    frame.id = 'wz-frame'; frame.className = 'wz-preview__frame'; frame.title = t('wz.preview');
    // With the site's scripts: fully isolated from Thoth (an opaque origin). Without them: only the picker can run
    // (removed scripts and handlers, and a policy that lets only its nonce run), so the frame may share Thoth's
    // origin, which lets the browser load the site's images and styles from any address
    frame.setAttribute('sandbox', pv.scripts ? 'allow-scripts' : 'allow-scripts allow-same-origin');
    frame.dataset.key = key;
    pv.ready = false; pv.waitLeft = 0;
    pv.blocked = { popups: 0, redirects: 0, ads: 0, overlays: 0 };
    var doc = pv.page ? wzBuildDoc(pv.page) : '<p style="font:14px sans-serif;color:#777;padding:16px">' + esc(pv.loading ? t('wz.fetching') : t('wz.noPage')) + '</p>';
    frame.srcdoc = doc;
    // "Block ads and pop-ups": the page leaving for another address (an ad's redirect) is put back — as it starts
    // (the frame says so), else once the other page has loaded; a page that keeps leaving is left alone, with advice
    var loads = 0, bounces = 0, ours = false;
    frame.bounce = function () {
      if (ours || !pv.page || !pv.block || $('#wz-frame') !== frame) return;
      if (++bounces > 3) { pv.info = t('wz.block.gaveUp'); return wzStatus(); }
      pv.blocked.redirects++; pv.ready = false; pv.info = t('wz.block.redirect'); ours = true;
      frame.srcdoc = doc; // (a new load of the frame: the one under way is dropped)
      wzStatus();
    };
    frame.addEventListener('load', function () {
      if (++loads < 2) return;
      if (ours) { ours = false; return; } // (the page put back)
      frame.bounce();
    });
    holder.appendChild(frame);
    wzStatus();
  }
  function wzDefaultPreviewUrl() {
    var d = wz.draft;
    if (wz.step === 'list') {
      var lu = d.selectors.listUrl;
      if (lu) try { return new URL(lu.replace('{page}', d.selectors.firstPage || '1'), d.baseUrl || d.siteUrl).href; } catch (e) { /* not an address */ }
      return d.baseUrl || d.siteUrl;
    }
    return wz.sampleWork || '';
  }
  function wzLoadPreview(url) {
    var pv = wz.pv, seq = pv.seq = (pv.seq || 0) + 1; // (only the latest page asked for is shown)
    pv.url = url; pv.base = url; pv.typed = null; pv.loading = true; pv.error = null; pv.info = null; pv.page = null; pv.srcDoc = null;
    var acts = wzActionsFor(wz.step).filter(function (a) { return a.selector || (a.kind === 'scroll' && a.loads.length); }), actsKey = JSON.stringify(acts), step = wz.step;
    wzRender();
    var d = wz.draft;
    api('GET', '/api/catalog/preview?' + Store.qs({ url: url, inert: pv.images ? undefined : '1', actions: acts.length && !pv.scripts ? actsKey : undefined,
      render: d.render ? '1' : undefined, waitMs: d.render && Number(d.renderWait) ? Math.round(Number(d.renderWait) * 1000) : undefined })).then(function (r) {
      if (pv.seq !== seq) return;
      pv.page = r.page; pv.url = r.page.url;
      pv.page.actionsKey = pv.scripts ? null : actsKey;
      pv.report = r.page.actions || []; pv.reportFor = step;
    }, function (e) { if (pv.seq === seq) pv.error = e; })
      .then(function () { if (pv.seq !== seq) return; pv.loading = false; if (wz && wz.pv === pv) wzRender(); });
  }
  // Another kind of page to show: the next render loads it
  function wzResetPreview() { var pv = wz.pv; pv.seq = (pv.seq || 0) + 1; pv.page = null; pv.loading = false; pv.error = null; pv.info = null; pv.target = null; pv.tried = false; pv.srcDoc = null; }
  // A page the site sends nearly empty (an app shell: <div id="root"></div> and scripts) and builds in the
  // browser: the preview shows only its background (and whatever sits outside the app, a Discord button…), and
  // crawls, which read pages as sent, find nothing in it either
  function wzShellPage(page) {
    if (page.shell != null) return page.shell;
    var src = String(page.source || '');
    if (!/<script\b/i.test(src)) return (page.shell = false);
    var doc = new DOMParser().parseFromString(src, 'text/html');
    Array.prototype.forEach.call(doc.querySelectorAll('script, style, noscript, template, svg, head'), function (x) { x.remove(); });
    var text = (doc.body ? doc.body.textContent : '').replace(/\s+/g, ' ').trim();
    var pics = doc.body ? doc.body.querySelectorAll('img[src], img[data-src], picture').length : 0;
    return (page.shell = text.length < 60 && pics < 3);
  }
  // Ads by their usual markup, and a test for addresses of ad networks (the list comes with the page, from the
  // server: library/catalog/adhosts.js). (Same code in the frame's blocker, wzPickerMain.)
  var WZ_AD_SEL = 'ins.adsbygoogle, [id^="google_ads_iframe"], [id^="div-gpt-ad"], [data-ad-client], [data-ad-slot]';
  function wzAdHostTest(hosts, base) {
    return function (u) {
      var h; try { h = new URL(String(u || ''), base).hostname.toLowerCase(); } catch (e) { return false; }
      if (!u) return false;
      for (var i = 0; i < hosts.length; i++) if (h === hosts[i] || h.slice(-hosts[i].length - 1) === '.' + hosts[i]) return true;
      return false;
    };
  }
  // The document the frame shows: the site's page (its images, styles, and scripts if asked) + the picker
  function wzBuildDoc(page) {
    var pv = wz.pv;
    var adHosts = pv.block && Array.isArray(page.adHosts) ? page.adHosts : [];
    var cfg = { wait: Number(pv.wait) || 0, mode: pv.mode, field: pv.target, spec: wzSpec(pv.target), selectors: wz.draft.selectors, reveal: Boolean(pv.reveal),
      block: Boolean(pv.block), adHosts: adHosts, loose: Boolean(pv.loose),
      clicks: pv.scripts ? wzActionsFor(wz.step).filter(function (a) { return a.kind !== 'scroll'; }).map(function (a) { return a.selector; }).filter(Boolean) : [] };
    var picker = '(' + wzPickerMain.toString() + ')(' + JSON.stringify(cfg).replace(/</g, '\\u003c') + ');';
    var nonce = Array.prototype.map.call(crypto.getRandomValues(new Uint8Array(12)), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    if (!pv.images && page.html) {
      // The copy that loads nothing from the site (its own policy blocks everything): the picker allowed in
      return page.html.replace("default-src 'none';", "default-src 'none'; script-src 'nonce-" + nonce + "';").replace(/<\/body>/i, '') + '<script nonce="' + nonce + '">' + picker.replace(/<\/script/gi, '<\\/script') + '</script>';
    }
    var doc = new DOMParser().parseFromString(page.source || '', 'text/html');
    Array.prototype.forEach.call(doc.querySelectorAll('base, meta[http-equiv]'), function (x) { x.remove(); });
    if (!pv.scripts) {
      Array.prototype.forEach.call(doc.querySelectorAll('script, iframe, frame, frameset, object, embed, applet, portal, link[rel=import], link[rel=modulepreload], link[rel=preload][as=script]'), function (x) { x.remove(); });
      // What the page shows without scripts (<noscript>), and the images its lazy loader would have put in place
      Array.prototype.forEach.call(doc.querySelectorAll('noscript'), function (x) { while (x.firstChild) x.parentNode.insertBefore(x.firstChild, x); x.remove(); });
      Array.prototype.forEach.call(doc.querySelectorAll('*'), function (el) {
        Array.prototype.slice.call(el.attributes).forEach(function (a) { if (/^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)) el.removeAttribute(a.name); });
        if (el.tagName === 'IMG') {
          var lazy = el.getAttribute('data-src') || el.getAttribute('data-lazy-src') || el.getAttribute('data-original');
          if (lazy && (!el.getAttribute('src') || /^data:|\.gif(\?|$)|blank|placeholder|lazy/i.test(el.getAttribute('src')))) el.setAttribute('src', lazy);
          var lazySet = el.getAttribute('data-srcset') || el.getAttribute('data-lazy-srcset');
          if (lazySet && !el.getAttribute('srcset')) el.setAttribute('srcset', lazySet);
        }
      });
    }
    // Styles, images and the site's classic scripts load as plain requests: a "crossorigin" one would be refused
    // (the frame isn't the site), which left some pages black with no styles. (Module scripts always ask so.)
    Array.prototype.forEach.call(doc.querySelectorAll('link[crossorigin], link[integrity], img[crossorigin], script[crossorigin]:not([type=module]), script[integrity]:not([type=module])'), function (x) {
      x.removeAttribute('crossorigin'); x.removeAttribute('integrity');
    });
    // The ads written in the page itself (what its scripts add later is stopped in the frame)
    if (pv.block) {
      var adHost = wzAdHostTest(adHosts, page.url);
      Array.prototype.forEach.call(doc.querySelectorAll('script[src], iframe[src], embed[src], object[data], ' + WZ_AD_SEL), function (x) {
        if (x.matches(WZ_AD_SEL) || adHost(x.getAttribute('src') || x.getAttribute('data'))) { x.remove(); pv.blocked.ads++; }
      });
    }
    var head = doc.head || doc.documentElement.insertBefore(doc.createElement('head'), doc.body);
    var base = doc.createElement('base'); base.setAttribute('href', page.url);
    head.insertBefore(base, head.firstChild);
    if (!pv.scripts) {
      // Without the site's scripts: only the picker runs (its nonce); the page can't send data anywhere
      var csp = doc.createElement('meta'); csp.setAttribute('http-equiv', 'Content-Security-Policy');
      csp.setAttribute('content', "script-src 'nonce-" + nonce + "'; connect-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; form-action 'none'; worker-src 'none'");
      head.insertBefore(csp, head.firstChild);
    }
    // The picker goes first, before any of the site's scripts: its blocker is in place before they run, and its
    // listeners get clicks before theirs
    var s = doc.createElement('script');
    s.setAttribute('nonce', nonce);
    s.textContent = picker;
    head.insertBefore(s, base.nextSibling);
    return '<!doctype html>' + doc.documentElement.outerHTML;
  }
  function wzSendConfig() {
    var frame = $('#wz-frame'), pv = wz && wz.pv;
    if (!frame || !frame.contentWindow || !pv) return;
    frame.contentWindow.postMessage({ thoth: 'config', cfg: { mode: pv.mode, field: pv.target, spec: wzSpec(pv.target), selectors: wz.draft.selectors, reveal: Boolean(pv.reveal), loose: Boolean(pv.loose) } }, '*');
  }
  // Is what was picked in the page as the site sends it (what crawls read: they don't run the site's scripts)?
  function wzInSource(field, selector) {
    var pv = wz.pv;
    if (!pv.page || !pv.page.source) return true;
    if (!pv.srcDoc) pv.srcDoc = new DOMParser().parseFromString(pv.page.source, 'text/html');
    var spec = wzSpec(field), css = String(selector).split('@')[0];
    try {
      if (spec.kind === 'rel') {
        var rows = pv.srcDoc.querySelectorAll(String(wz.draft.selectors[spec.rel] || '').split('@')[0]);
        return !css ? rows.length > 0 : Array.prototype.some.call(rows, function (r) { return r.querySelector(css); });
      }
      return pv.srcDoc.querySelectorAll(css).length > 0;
    } catch (e) { return true; }
  }
  // Messages from the picker in the frame (data only: a selector, counts, samples, a link to follow)
  var WZ_PICK_ERRORS = { noRepeat: 'wz.noRepeat', pickParentFirst: 'wz.pickParentFirst', pickInside: 'wz.pickInside', pickNotFound: 'wz.pickNotFound', chooseField: 'wz.chooseField' };
  window.addEventListener('message', function (e) {
    var frame = $('#wz-frame');
    if (!wz || !frame || e.source !== frame.contentWindow) return;
    var m = e.data, pv = wz.pv;
    if (!m || m.thoth !== 'picker') return;
    if (m.type === 'blocked' && pv.blocked && /^(popups|redirects|ads|overlays)$/.test(m.kind)) {
      pv.blocked[m.kind]++;
      return wzStatus();
    }
    if (m.type === 'leaving') { if (frame.bounce) frame.bounce(); return; }
    if (m.type === 'overlay') { pv.info = t('wz.block.overlay'); return wzStatus(); }
    if (m.type === 'tested' && pv.builder && m.selector === pv.builder.selector) {
      pv.builder.result = t(pv.builder.rel ? 'wz.loose.countRows' : 'wz.loose.count', { count: Number(m.count) || 0, sample: String(m.sample || '—').slice(0, 80) });
      return wzStatus();
    }
    if (m.type === 'waiting') { pv.ready = false; pv.clicking = 0; pv.waitLeft = Math.max(0, Math.min(60, Number(m.left) || 0)); return wzStatus(); }
    if (m.type === 'scrolled' && pv.scrollFor) {
      // What scrolling asked the site for: the same site's requests, the ones that look like a list first
      var sa = /^act:(\w+):(\d)$/.exec(pv.scrollFor), act = sa && wz.draft.actions[sa[1]][Number(sa[2])];
      pv.scrolling = false; pv.scrollFor = null;
      var host = function (u) { try { return new URL(u).hostname.split('.').slice(-2).join('.'); } catch (e) { return ''; } };
      var asked = (Array.isArray(m.requests) ? m.requests : []).map(String).filter(function (u) { return /^https?:\/\//i.test(u) && host(u) === host(pv.url); });
      asked.sort(function (a, b) { return (/chapter|episode|list|page|cursor|offset/i.test(b) ? 1 : 0) - (/chapter|episode|list|page|cursor|offset/i.test(a) ? 1 : 0); });
      if (act && asked.length) { act.loads = asked.slice(0, 1); pv.info = t('wz.scrollFound', { url: asked[0], count: asked.length }); }
      else pv.info = t(m.found === false ? 'wz.scrollNoBox' : 'wz.scrollNothing');
      var form0 = $('#wz-form'); if (form0) { form0.innerHTML = wzStepBody(wz.step); if (window.renderIcons) window.renderIcons(form0); }
      return wzStatus();
    }
    if (m.type === 'interacted' && pv.mode === 'interact' && typeof m.selector === 'string' && m.selector.length <= 300) { pv.interacted = m.selector; return wzStatus(); }
    if (m.type === 'clicking') { pv.ready = false; pv.clicking = Math.max(1, Math.min(5, Number(m.n) || 1)); return wzStatus(); }
    if (m.type === 'clicked' && Array.isArray(m.report)) {
      pv.report = m.report.slice(0, 15).map(function (x) { return { result: x === true ? 'clicked' : 'missing' }; }); pv.reportFor = wz.step;
      var form = $('#wz-form'); if (form) { form.innerHTML = wzStepBody(wz.step); if (window.renderIcons) window.renderIcons(form); }
      return;
    }
    if (m.type === 'ready') { pv.ready = true; pv.waitLeft = 0; pv.clicking = 0; wzStatus(); return wzSendConfig(); }
    if (m.type === 'navigate') { var href = String(m.href || ''); if (/^https?:\/\//i.test(href) && (pv.mode === 'navigate' || pv.mode === 'interact')) wzLoadPreview(href); return; }
    if (m.type === 'error' && WZ_PICK_ERRORS[m.code]) {
      var rel = pv.target && WZ_SEL[pv.target] && WZ_SEL[pv.target].rel;
      pv.info = t(WZ_PICK_ERRORS[m.code], { field: rel ? t('cat.sel.' + rel) : '' });
      return wzStatus();
    }
    if (m.type === 'picked' && m.field === pv.target && wzSpec(m.field) && typeof m.selector === 'string' && m.selector.length <= 400) {
      var field = m.field, click = /^act:(\w+):(\d)$/.exec(field);
      if (click) {
        // A click picked: kept, and the page shown again with it made
        wz.draft.actions[click[1]][Number(click[2])].selector = m.selector;
        pv.target = null;
        pv.info = t('wz.clickPicked', { n: Number(click[2]) + 1, selector: m.selector });
        if (!pv.scripts && pv.base) wzLoadPreview(pv.base); else wzRender();
        return;
      }
      wz.draft.selectors[field] = m.selector;
      // "First match": what it was picked by, to change (each part checked: a short CSS piece, nothing else)
      var fspec = wzSpec(field), okParts = Array.isArray(m.parts) && m.parts.length && m.parts.length <= 20 && m.parts.every(function (p) {
        return p && /^(tag|id|class|attr|parent)$/.test(p.k) && typeof p.css === 'string' && p.css.length <= 200;
      });
      pv.builder = okParts ? { field: field, selector: m.selector, attr: fspec.attr || '', suffix: fspec.attr ? '@' + fspec.attr : '',
        rel: fspec.kind === 'rel' ? String(wz.draft.selectors[fspec.rel] || '').split('@')[0] : '',
        parts: m.parts.map(function (p) { return { k: p.k, css: p.css, on: Boolean(p.on) }; }) } : null;
      if (pv.builder) pv.builder.result = t(pv.builder.rel ? 'wz.loose.countRows' : 'wz.loose.count', { count: Number(m.count) || 0, sample: String((m.samples || [])[0] || '—').slice(0, 80) });
      if ((field === 'link' || field === 'item') && /^https?:\/\//i.test(String(m.workUrl || ''))) wz.sampleWork = String(m.workUrl);
      var samples = (Array.isArray(m.samples) ? m.samples : []).slice(0, 3).map(function (x) { return String(x).slice(0, 80); });
      pv.info = t('wz.picked', { field: wzFieldLabel(field), selector: m.self ? t('wz.itself') : m.selector, count: Number(m.count) || 0 }) + (samples.length ? ' — ' + samples.join(' | ') : '') +
        (wzInSource(field, m.selector) ? '' : ' ⚠ ' + t('wz.onlyWithScripts'));
      var input = $('#wz-sel-' + field);
      if (input) input.value = m.selector;
      wzStatus();
    }
  });
  /* -------- the picker, inside the frame --------
   * Self-contained (it runs in the site's page): hover outline, click to pick or to follow a link, selectors the
   * crawler understands (tag, #id, .class, descendants). It waits for the page to load (+ cfg.wait seconds). */
  function wzPickerMain(cfg) {
    var ready = false, last = null;
    var post = function (m) { m.thoth = 'picker'; try { parent.postMessage(m, '*'); } catch (e) { /* the wizard closed */ } };
    /* The ad and pop-up blocker ("Block ads and pop-ups"; this script runs before any of the site's): ads and
     * pop-under scripts click-jack the page (a click anywhere opens an ad, or sends the page to one). So: no new
     * windows; no leaving the page (only the wizard loads other pages: Navigate mode, links in Interact mode); the
     * ad networks' scripts and frames not loaded, however they're added; and an invisible layer covering the page
     * (what catches those clicks) removed when clicked. Each thing blocked is told to the wizard (counts). */
    var pageHost = ''; try { pageHost = new URL(document.baseURI).hostname; } catch (e) { /* no address */ }
    var tellBlocked = function (kind, u) { var h = ''; try { h = new URL(String(u || ''), document.baseURI).hostname; } catch (e) { /* not an address */ } post({ type: 'blocked', kind: kind, host: h }); };
    var AD_SEL = 'ins.adsbygoogle, [id^="google_ads_iframe"], [id^="div-gpt-ad"], [data-ad-client], [data-ad-slot]';
    var hosts = cfg.adHosts || [], blockOn = Boolean(cfg.block); // (fixed for this page: the frame is built again when it changes)
    var adHost = function (u) {
      var h; if (!u) return false;
      try { h = new URL(String(u), document.baseURI).hostname.toLowerCase(); } catch (e) { return false; }
      for (var i = 0; i < hosts.length; i++) if (h === hosts[i] || h.slice(-hosts[i].length - 1) === '.' + hosts[i]) return true;
      return false;
    };
    var otherSite = function (u) { try { var x = new URL(String(u), document.baseURI); return /^https?:$/.test(x.protocol) && x.hostname !== pageHost; } catch (e) { return false; } };
    var isAd = function (el) {
      if (!el || el.nodeType !== 1) return false;
      var tag = el.tagName;
      if (/^(SCRIPT|IFRAME|EMBED|IMG)$/.test(tag) && adHost(el.getAttribute('src'))) return true;
      if (tag === 'OBJECT' && adHost(el.getAttribute('data'))) return true;
      if (tag === 'A' && adHost(el.getAttribute('href'))) return true;
      try { return el.matches(AD_SEL); } catch (e) { return false; }
    };
    var defuse = function (el) {
      var u = el.getAttribute('src') || el.getAttribute('href') || el.getAttribute('data') || '';
      if (el.tagName === 'SCRIPT') { el.type = 'text/thoth-blocked'; el.removeAttribute('src'); }
      else if (el.tagName === 'IFRAME') { el.removeAttribute('src'); el.removeAttribute('srcdoc'); }
      try { el.style.setProperty('display', 'none', 'important'); } catch (e) { /* no style */ }
      el.setAttribute('data-thoth-blocked', '');
      tellBlocked('ads', u);
    };
    var check = function (node) {
      if (!node || (node.nodeType !== 1 && node.nodeType !== 11)) return;
      if (node.nodeType === 1 && !node.hasAttribute('data-thoth-blocked') && isAd(node)) defuse(node);
      if (node.querySelectorAll) Array.prototype.forEach.call(node.querySelectorAll('script[src], iframe[src], embed[src], img[src], object[data], a[href], ' + AD_SEL), function (x) { if (!x.hasAttribute('data-thoth-blocked') && isAd(x)) defuse(x); });
    };
    // A layer over most of the page that is empty or see-through, an ad, or a link to another site
    var coverAt = function (el) {
      var area = innerWidth * innerHeight;
      for (var n = el, k = 0; n && n.nodeType === 1 && n !== document.body && n !== document.documentElement && k < 8; n = n.parentElement, k++) {
        var cs = getComputedStyle(n);
        if (cs.position !== 'fixed' && cs.position !== 'absolute') continue;
        var r = n.getBoundingClientRect();
        if (r.width * r.height < area * 0.4) continue;
        var empty = (n.textContent || '').replace(/\s+/g, '').length < 3 && !n.querySelector('img, video, canvas, svg, input, button, select, textarea');
        if (isAd(n) || Number(cs.opacity) < 0.15 || empty || (n.tagName === 'A' && otherSite(n.href)) || (n.tagName === 'IFRAME' && otherSite(n.src))) return n;
      }
      return null;
    };
    if (blockOn) {
      try {
        window.open = function (u) { tellBlocked('popups', u); return null; };
        // Leaving the page (a script setting location, a link the page clicks itself): told to the wizard as it
        // starts, which puts the page back before the other one shows. (A frame like this one can't stop it itself:
        // location can't be replaced, and the Navigation API is off in sandboxed frames.)
        window.addEventListener('beforeunload', function () { post({ type: 'leaving' }); });
        // The ad networks' scripts and frames, however the page adds them
        var wrap = function (proto, name) {
          var real = proto && proto[name]; if (typeof real !== 'function') return;
          proto[name] = function () { for (var i = 0; i < arguments.length; i++) if (arguments[i] && typeof arguments[i] === 'object') check(arguments[i]); return real.apply(this, arguments); };
        };
        ['appendChild', 'insertBefore', 'replaceChild'].forEach(function (n) { wrap(Node.prototype, n); });
        ['append', 'prepend', 'before', 'after', 'replaceWith', 'insertAdjacentElement'].forEach(function (n) { wrap(Element.prototype, n); });
        var realWrite = document.write, realWriteln = document.writeln;
        var cleanHtml = function (html) {
          return String(html).replace(/<(script|iframe)\b[^>]*?\bsrc\s*=\s*["']?([^"'\s>]+)[^>]*>(?:[\s\S]*?<\/\1\s*>)?/gi, function (m, tag, src) { if (!adHost(src)) return m; tellBlocked('ads', src); return ''; });
        };
        document.write = function () { return realWrite.call(document, cleanHtml(Array.prototype.join.call(arguments, ''))); };
        document.writeln = function () { return realWriteln.call(document, cleanHtml(Array.prototype.join.call(arguments, ''))); };
        // What gets in anyway (put in with innerHTML, say): hidden as it appears
        new MutationObserver(function (list) {
          list.forEach(function (m) { Array.prototype.forEach.call(m.addedNodes, check); });
        }).observe(document.documentElement, { childList: true, subtree: true });
      } catch (e) { /* an old browser: the rest still works */ }
      // A click on a layer covering the page: the layer goes, the click doesn't reach the page
      var lastCover = 0;
      ['pointerdown', 'mousedown', 'touchstart', 'click', 'auxclick'].forEach(function (type) {
        window.addEventListener(type, function (e) {
          if (!blockOn || !e.isTrusted) return;
          var cover = coverAt(e.target);
          if (cover) {
            cover.remove(); lastCover = Date.now();
            e.preventDefault(); e.stopImmediatePropagation();
            tellBlocked('overlays', cover.getAttribute('href') || cover.getAttribute('src'));
            return post({ type: 'overlay' });
          }
          // (the rest of a click whose start removed a layer)
          if (Date.now() - lastCover < 700) { e.preventDefault(); e.stopImmediatePropagation(); return; }
          // Picking or navigating: the page's own handlers (where pop-unders hide) never see the click
          if (ready && cfg.mode !== 'interact' && type !== 'click') e.stopImmediatePropagation();
        }, { capture: true, passive: false });
      });
    }
    // Requests the page makes (its own scripts): recorded, to tell what scrolling a list asks the site for
    var requests = [];
    var record = function (u) { try { if (u) requests.push(new URL(String(u), document.baseURI).href); } catch (e) { /* not an address */ } };
    try {
      if (window.fetch) { var realFetch = window.fetch; window.fetch = function (input) { record(typeof input === 'string' ? input : input && input.url); return realFetch.apply(this, arguments); }; }
      var realOpen = XMLHttpRequest.prototype.open; XMLHttpRequest.prototype.open = function (m, u) { record(u); return realOpen.apply(this, arguments); };
    } catch (e) { /* the page locked them */ }
    // "Show hidden content": what the page hides (collapsed text, other tabs) shown, to pick it
    var reveal = document.createElement('style');
    reveal.textContent = '[hidden],[aria-hidden=true],.hidden,.d-none,.collapse:not(.show),.tab-pane,[style*="display:none"],[style*="display: none"]{display:block!important}' +
      '[style*="visibility:hidden"],[style*="visibility: hidden"],.invisible{visibility:visible!important}.line-clamp,[class*="line-clamp"],[class*="truncate"],[style*="max-height"]{max-height:none!important;-webkit-line-clamp:unset!important;overflow:visible!important}';
    var showHidden = function () {
      if (cfg.reveal && !reveal.parentNode) { (document.head || document.documentElement).appendChild(reveal); Array.prototype.forEach.call(document.querySelectorAll('details'), function (d) { d.open = true; }); }
      if (!cfg.reveal && reveal.parentNode) reveal.remove();
    };
    // Scrolling a list (or the page) to its end a few times, as a reader would: what it asked the site for
    var scrollList = function (sel) {
      var box = null; try { box = sel ? document.querySelector(sel) : null; } catch (e) { box = null; }
      var el = box || document.scrollingElement || document.documentElement;
      var from = requests.length, rounds = 0, still = 0, lastH = -1, links = document.querySelectorAll('a[href]').length;
      var step = function () {
        el.scrollTop = el.scrollHeight;
        try { el.dispatchEvent(new Event('scroll')); window.dispatchEvent(new Event('scroll')); } catch (e) { /* old browser */ }
        rounds++;
        setTimeout(function () {
          if (el.scrollHeight === lastH) still++; else still = 0;
          lastH = el.scrollHeight;
          if (rounds < 8 && still < 2) return step();
          var asked = requests.slice(from).filter(function (u) { return /^https?:/i.test(u) && !/\.(png|jpe?g|gif|webp|avif|svg|css|js|mjs|woff2?|ttf|ico)(\?|$)/i.test(u); });
          post({ type: 'scrolled', selector: sel || '', found: Boolean(box) || !sel, requests: asked.slice(0, 20), grew: document.querySelectorAll('a[href]').length - links });
        }, 1200);
      };
      step();
    };

    var BLOCK =/^(li|div|article|section|tr|td|dl|dd|figure|header|ul|ol|table|tbody|main|aside|nav)$/;
    var goodClass = function (c) { return /^[a-zA-Z][\w-]{1,40}$/.test(c) && !/\d{4,}/.test(c) && !/^(active|current|selected|hover|focus|show|open|is-|has-|js-|thoth-)/.test(c); };
    var stepOf = function (el) {
      var tag = el.tagName.toLowerCase();
      if (el.id && /^[a-zA-Z][\w-]*$/.test(el.id) && !/\d{3,}/.test(el.id)) return tag + '#' + el.id;
      return tag + Array.prototype.filter.call(el.classList, goodClass).slice(0, 2).map(function (c) { return '.' + c; }).join('');
    };
    var pathSelector = function (el, stopAt, ok) {
      var parts = [stepOf(el)], cur = el.parentElement;
      for (var i = 0; i < 6; i++) {
        var s = parts.join(' ');
        if (ok(s)) return s;
        if (!cur || cur === stopAt || cur.tagName === 'HTML') break;
        parts.unshift(stepOf(cur)); cur = cur.parentElement;
      }
      return parts.join(' ');
    };
    var all = function (root, s) { try { return root.querySelectorAll(s); } catch (e) { return []; } };
    // A selector that matches this element and no other on the page: its classes and boxes when they're enough,
    // else its place in each box (:nth-child) from it up. null: none found
    var nthStep = function (n) { var k = n.parentElement ? Array.prototype.indexOf.call(n.parentElement.children, n) + 1 : 1; return stepOf(n) + ':nth-child(' + k + ')'; };
    var uniqueOf = function (node) {
      var only = function (x) { try { return all(document, x).length === 1 && document.querySelector(x) === node; } catch (e) { return false; } };
      var s = pathSelector(node, null, only);
      if (only(s)) return s;
      var parts = [];
      for (var cur = node, i = 0; cur && cur.parentElement && !/^(HTML|BODY)$/.test(cur.tagName) && i < 10; cur = cur.parentElement, i++) {
        parts.unshift(nthStep(cur));
        if (only(parts.join(' > '))) return parts.join(' > ');
      }
      return null;
    };
    // What a link's address says about the page it leads to: "/genres/" (/genres/action), "/author/" (/author/x),
    // "genre=" (?genre=action). Links of one list (genres) share it; the author or tag links next to them don't
    var hrefSig = function (a) {
      var u; try { u = new URL(a.getAttribute('href'), document.baseURI); } catch (e) { return ''; }
      var q = /[?&]([a-zA-Z_][\w-]{1,30})=/.exec(u.search);
      if (q) return q[1] + '=';
      var segs = u.pathname.split('/').filter(Boolean);
      for (var i = segs.length - 2; i >= 0; i--) if (!/^\d+$/.test(segs[i]) && /^[\w-]{2,40}$/.test(segs[i])) return '/' + segs[i] + '/';
      return '';
    };
    // "First match": an element by its characteristics, not its exact place — its tag, id, classes, a few
    // attributes and the box it sits in, each one on or off (the wizard toggles them); the first match is used
    var partsOf = function (tgt, inside) {
      var parts = [{ k: 'tag', css: tgt.tagName.toLowerCase(), on: true }];
      if (tgt.id && /^[a-zA-Z][\w-]*$/.test(tgt.id)) parts.push({ k: 'id', css: '#' + tgt.id, on: false });
      Array.prototype.forEach.call(tgt.classList, function (c) { if (/^-?[a-zA-Z_][\w-]*$/.test(c) && !/^thoth-/.test(c)) parts.push({ k: 'class', css: '.' + c, on: goodClass(c) }); });
      Array.prototype.forEach.call(tgt.attributes, function (a) {
        if (!/^(itemprop|property|rel|role|name|type|title|lang|data-[\w-]+)$/.test(a.name) || a.value.length > 60 || !/^[\w .:\/#-]*$/.test(a.value)) return;
        if (parts.filter(function (p) { return p.k === 'attr'; }).length < 6) parts.push({ k: 'attr', css: a.value ? '[' + a.name + '="' + a.value + '"]' : '[' + a.name + ']', on: false });
      });
      var par = tgt.parentElement;
      if (par && par !== inside && par.tagName !== 'BODY' && par.tagName !== 'HTML') parts.push({ k: 'parent', css: stepOf(par), on: false });
      return parts;
    };
    var buildSel = function (parts) {
      var own = parts.filter(function (p) { return p.on && p.k !== 'parent'; });
      if (!own.length) own = [parts[0]];
      var tag = own.filter(function (p) { return p.k === 'tag'; }).map(function (p) { return p.css; }).join('');
      var rest = own.filter(function (p) { return p.k !== 'tag'; }).map(function (p) { return p.css; }).join('');
      var par = parts.filter(function (p) { return p.on && p.k === 'parent'; })[0];
      return (par ? par.css + ' ' : '') + (tag || (rest ? '' : parts[0].css)) + rest;
    };
    // The wizard trying a selector it built: what it matches marked, how many, the first one's value
    var testSel = function (q) {
      var css = String(q.selector || '').split('@')[0], ms;
      if (q.rel) ms = Array.prototype.map.call(all(document, q.rel), function (row) { try { return css ? row.querySelector(css) : row; } catch (e) { return null; } }).filter(Boolean);
      else ms = Array.prototype.slice.call(all(document, css));
      mark(ms);
      Array.prototype.forEach.call(document.querySelectorAll('.thoth-first'), function (x) { x.classList.remove('thoth-first'); });
      if (ms[0] && !q.rel) ms[0].classList.add('thoth-first');
      post({ type: 'tested', selector: q.selector, count: ms.length, sample: ms[0] ? sampleOf(ms[0], q.attr) : '' });
    };
    var mark = function (list) {
      Array.prototype.forEach.call(document.querySelectorAll('.thoth-match'), function (x) { x.classList.remove('thoth-match'); });
      Array.prototype.forEach.call(list, function (x) { if (x && x.classList) x.classList.add('thoth-match'); });
    };
    var sampleOf = function (x, attr) {
      if (attr === 'src') return x.getAttribute('data-src') || x.getAttribute('data-lazy-src') || x.getAttribute('src') || '';
      if (attr === 'href') return x.getAttribute('href') || '';
      return (x.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    };
    function pick(el) {
      var field = cfg.field, spec = cfg.spec, sel = cfg.selectors || {};
      if (!field || !spec) return post({ type: 'error', code: 'chooseField' });
      var attr = spec.attr ? '@' + spec.attr : '', r = null;
      if (spec.kind === 'scrollbox') {
        // The list that scrolls: the nearest box around what was clicked that can scroll (else the page)
        var sb = el;
        while (sb && sb !== document.body && !(/(auto|scroll)/.test(getComputedStyle(sb).overflowY) && sb.scrollHeight > sb.clientHeight + 10)) sb = sb.parentElement;
        if (!sb || sb === document.body) return post({ type: 'picked', field: field, selector: '', count: 1, samples: ['(page)'] });
        var sone = function (x) { try { return document.querySelector(x) === sb; } catch (e) { return false; } };
        mark([sb]);
        return post({ type: 'picked', field: field, selector: pathSelector(sb, null, sone), count: 1, samples: [sb.querySelectorAll('a').length + ' links'] });
      }
      if (spec.kind === 'click') {
        // The element that takes the click: the link, button or tab around what was clicked
        var c = (el.closest && el.closest('a, button, summary, label, [role=tab], [role=button], [onclick], [data-url], [data-href], [data-load], [data-toggle], [data-bs-toggle], [data-target], [data-tab]')) || el;
        var only = function (x) { try { return document.querySelector(x) === c && all(document, x).length === 1; } catch (e) { return false; } };
        var cs = pathSelector(c, null, only);
        if (!only(cs)) cs = pathSelector(c, null, function (x) { try { return document.querySelector(x) === c; } catch (e) { return false; } });
        mark([c]);
        return post({ type: 'picked', field: field, selector: cs, count: 1, samples: [(c.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)] });
      }
      if (spec.kind === 'repeat') {
        // Rows that are links themselves (<a class="chapter">Chapter 3 <span>date</span></a>, one after another):
        // the link is the row, when it has siblings like it (a lone link inside each <li> isn't: the <li> is)
        var link = el.closest && el.closest('a[href]');
        if (link && link.parentElement && link.tagName !== 'BODY') {
          // (every match in a box like this one's: a bare "a" would take every link of the page)
          var boxStep = stepOf(link.parentElement);
          var ls = pathSelector(link, null, function (x) {
            var ms = all(document, x);
            return ms.length >= 2 && ms.length <= 2000 && Array.prototype.every.call(ms, function (m) { return m.parentElement && stepOf(m.parentElement) === boxStep; });
          });
          var lm = all(document, ls);
          var sibs = Array.prototype.filter.call(lm, function (x) { return x.parentElement === link.parentElement; }).length;
          if (lm.length >= 2 && lm.length <= 2000 && sibs >= 2 && Array.prototype.indexOf.call(lm, link) !== -1) r = { selector: ls, matches: lm };
        }
        // Otherwise the nearest block around what was clicked that repeats
        var cur = el;
        while (!r && cur && cur.parentElement && !BLOCK.test(cur.tagName.toLowerCase())) cur = cur.parentElement;
        for (; !r && cur && cur.tagName !== 'BODY'; cur = cur.parentElement) {
          var s = pathSelector(cur, null, function (x) { var n = all(document, x).length; return n >= 2 && n <= 2000; });
          if (all(document, s).length >= 2) { r = { selector: s, matches: all(document, s) }; break; }
        }
        if (!r) return post({ type: 'error', code: 'noRepeat' });
      } else if (spec.kind === 'rel') {
        var parentSel = String(sel[spec.rel] || '').split('@')[0];
        if (!parentSel) return post({ type: 'error', code: 'pickParentFirst' });
        var root = el.closest(parentSel);
        if (!root) return post({ type: 'error', code: 'pickInside' });
        var target = spec.attr === 'href' ? (el.closest('a[href]') || el.querySelector('a[href]')) : spec.attr === 'src' ? (el.tagName === 'IMG' ? el : el.querySelector('img') || (el.closest('a, div, figure') || el).querySelector('img')) : el;
        if (!target || !root.contains(target)) return post({ type: 'error', code: 'pickNotFound' });
        if (target === root) r = { selector: '', self: true, matches: [target] };
        else if (cfg.loose) {
          // (first match inside each row)
          var rparts = partsOf(target, root), rl = buildSel(rparts);
          r = { selector: rl + attr, parts: rparts, matches: Array.prototype.map.call(all(document, parentSel), function (x) { try { return x.querySelector(rl); } catch (e) { return null; } }).filter(Boolean) };
        } else {
          var rs = pathSelector(target, root, function (x) { try { return root.querySelector(x) === target; } catch (e) { return false; } });
          r = { selector: rs + attr, matches: Array.prototype.map.call(all(document, parentSel), function (x) { return x.querySelector(rs); }).filter(Boolean) };
        }
      } else if (spec.kind === 'multi') {
        // One item of a list (a genre, an author): the items of that list only — not the other rows' of the same
        // box (an "info" box holding the genres, the tags and the authors one row each)
        var it = (el.closest && el.closest('a[href]')) || el;
        // (a box around a single link with the same text — <li><a>Action</a></li> — is that link)
        if (it.tagName !== 'A' && it.querySelectorAll) { var inner = it.querySelectorAll('a[href]'); if (inner.length === 1 && inner[0].textContent.trim() === it.textContent.trim()) it = inner[0]; }
        var plain = stepOf(it), item = plain, box = it.parentElement;
        var sig = it.tagName === 'A' ? hrefSig(it) : '';
        var bySig = function (list) { return Array.prototype.filter.call(list, function (x) { return (x.getAttribute('href') || '').indexOf(sig) !== -1; }); };
        var count = function (c) { return sig ? bySig(all(c, plain)).length : all(c, plain).length; };
        if (count(box) < 2 && sig) {
          // (alone in its box: the list may wrap each item — <li><a>… — so the box around them is looked for; only
          // links leading to the same kind of page as this one count, or that box could be the whole info box)
          var up = box;
          while (up && up.parentElement && up.tagName !== 'BODY' && count(up) < 2 && !BLOCK.test(up.tagName.toLowerCase())) up = up.parentElement;
          if (up && count(up) < 2 && up.parentElement && !/^(BODY|HTML|MAIN)$/.test(up.parentElement.tagName) && count(up.parentElement) >= 2) up = up.parentElement;
          if (up && up.tagName !== 'BODY') box = up;
        }
        // The box's selector: this box only (one that also matched the other rows would take their items), by its
        // classes or id when it has them — a bigger box around it that has them too is taken if it brings no more
        // items of this kind (rows come in another order on another work's page; a place, :nth-child, doesn't follow)
        var stable = function (node) { var only = function (x) { try { return all(document, x).length === 1 && document.querySelector(x) === node; } catch (e) { return false; } }; var s = pathSelector(node, null, only); return only(s) ? s : null; };
        var boxSel = null, boxEl = box;
        for (var c = box, k = 0; !boxSel && c && k < 4 && !/^(BODY|HTML|MAIN)$/.test(c.tagName) && count(c) === count(box); c = c.parentElement, k++) { boxSel = stable(c); if (boxSel) boxEl = c; }
        if (!boxSel) boxSel = uniqueOf(box) || pathSelector(box, null, function (x) { try { return document.querySelector(x) === box; } catch (e) { return false; } });
        // (links: only those to this kind of page when the box holds others — the author next to the genres)
        if (sig && bySig(all(boxEl, plain)).length < all(boxEl, plain).length) item = plain + '[href*="' + sig + '"]';
        var ms = boxSel + ' ' + item;
        r = { selector: ms + attr, matches: all(document, ms) };
      } else {
        var tgt = spec.attr === 'src' ? (el.tagName === 'IMG' ? el : el.querySelector('img') || el) : el;
        var unique = function (x) { try { return document.querySelector(x) === tgt && all(document, x).length === 1; } catch (e) { return false; } };
        var ss = pathSelector(tgt, null, unique);
        // (a setting read from every element it matches — the other titles — must match only this one: else the
        // rows after it, authors and genres, would be read as titles too)
        if (!unique(ss) && spec.every) ss = uniqueOf(tgt) || ss;
        if (!unique(ss)) ss = pathSelector(tgt, null, function (x) { try { return document.querySelector(x) === tgt; } catch (e) { return false; } });
        r = { selector: ss + attr, matches: [tgt] };
        // "First match": by its characteristics (every element that has them is marked; the first is used)
        if (cfg.loose) { var sparts = partsOf(tgt, null), sl = buildSel(sparts); r = { selector: sl + attr, parts: sparts, matches: Array.prototype.slice.call(all(document, sl)) }; }
      }
      mark(r.matches);
      Array.prototype.forEach.call(document.querySelectorAll('.thoth-first'), function (x) { x.classList.remove('thoth-first'); });
      if (r.parts && r.matches[0] && spec.kind !== 'rel') r.matches[0].classList.add('thoth-first');
      var first = r.matches[0], a = first && (first.closest ? first.closest('a[href]') : null) || (first && first.querySelector ? first.querySelector('a[href]') : null);
      post({ type: 'picked', field: field, selector: r.selector, self: Boolean(r.self), count: r.matches.length, parts: r.parts || null,
        samples: Array.prototype.slice.call(r.matches, 0, 3).map(function (x) { return sampleOf(x, spec.attr); }).filter(Boolean), workUrl: a ? a.href : null });
    }
    var style = document.createElement('style');
    style.textContent = '.thoth-hl{outline:2px solid #1a73e8!important;outline-offset:1px;background-color:rgba(26,115,232,.12)!important}.thoth-match{outline:2px dashed #188038!important;outline-offset:1px}' +
      '.thoth-first{outline:3px solid #e8710a!important;outline-offset:2px}';
    (document.head || document.documentElement).appendChild(style);
    var cursor = function () { document.documentElement.style.cursor = ready && cfg.mode === 'pick' ? 'crosshair' : ''; };
    window.addEventListener('message', function (e) {
      if (e.source !== parent || !e.data || e.data.thoth !== 'config') return;
      if (e.data.scroll) return scrollList(e.data.scroll.selector);
      if (e.data.test) return testSel(e.data.test);
      cfg = e.data.cfg || cfg; cursor(); showHidden();
      if (cfg.mode !== 'pick' && last) { last.classList.remove('thoth-hl'); last = null; }
    });
    document.addEventListener('mouseover', function (e) {
      if (!ready || cfg.mode !== 'pick') return;
      if (last) last.classList.remove('thoth-hl');
      last = e.target; if (last.classList) last.classList.add('thoth-hl');
    }, true);
    document.addEventListener('mouseout', function () { if (last) last.classList.remove('thoth-hl'); last = null; }, true);
    document.addEventListener('submit', function (e) { e.preventDefault(); }, true);
    // (on the window, before the page's own listeners: this script runs first)
    window.addEventListener('click', function (e) {
      var el = e.target;
      if (!el || el.nodeType !== 1) return;
      // Interact: the page gets the click (tabs, "show more"…); a link to another page opens it in the preview
      if (ready && cfg.mode === 'interact') {
        var la = el.closest && el.closest('a[href]');
        if (la && /^https?:/i.test(la.href) && la.getAttribute('href').charAt(0) !== '#') {
          e.preventDefault(); e.stopImmediatePropagation();
          if (blockOn && adHost(la.href)) return tellBlocked('ads', la.href);
          return post({ type: 'navigate', href: la.href, interact: true });
        }
        var tgt = (el.closest && el.closest('a, button, summary, label, [role=tab], [role=button], [onclick], [data-url], [data-href], [data-load], [data-toggle], [data-bs-toggle], [data-target], [data-tab]')) || el;
        var only = function (x) { try { return document.querySelector(x) === tgt; } catch (er) { return false; } };
        return post({ type: 'interacted', selector: pathSelector(tgt, null, only) });
      }
      e.preventDefault(); e.stopImmediatePropagation();
      if (!ready) return;
      if (cfg.mode === 'navigate') {
        var a = el.closest && el.closest('a[href]');
        if (a && /^https?:/i.test(a.href)) { if (blockOn && adHost(a.href)) return tellBlocked('ads', a.href); post({ type: 'navigate', href: a.href }); }
        return;
      }
      if (last) last.classList.remove('thoth-hl');
      pick(el);
    }, true);
    // Ready once the page has loaded and the wait asked for has passed
    var start = function () {
      var left = Math.max(0, Math.min(60, Number(cfg.wait) || 0));
      var tick = function () {
        if (left <= 0) { showHidden(); return clicks(); }
        post({ type: 'waiting', left: left }); left--; setTimeout(tick, 1000);
      };
      // With the site's scripts: the clicks asked for, made for real, one every 1.5 s (time to show what they load)
      var clicks = function () {
        var list = (cfg.clicks || []).slice(0, 15), report = [];
        var next = function (i) {
          if (i >= list.length) { if (list.length) post({ type: 'clicked', report: report }); ready = true; cursor(); post({ type: 'ready' }); return; }
          post({ type: 'clicking', n: i + 1 });
          var el = null; try { el = document.querySelector(list[i]); } catch (e) { /* not a selector */ }
          report.push(Boolean(el));
          if (el) { try { el.click(); } catch (e) { /* its own scripts failed */ } }
          setTimeout(function () { next(i + 1); }, el ? 1500 : 0);
        };
        next(0);
      };
      tick();
    };
    // (an image or script that never finishes loading doesn't hold the picker back for more than 20 s)
    var started = false;
    var go = function () { if (!started) { started = true; start(); } };
    if (document.readyState === 'complete') go(); else { window.addEventListener('load', go); setTimeout(go, 20000); }
  }
  /* -------- the wizard's own events -------- */
  function wzInput(e) {
    var el = e.target, key = el.dataset && el.dataset.wz;
    if (!wz) return;
    var pv = wz.pv;
    if (el.id === 'wz-pv-url') { pv.typed = el.value; return; }
    // (the works chosen to test, and the addresses typed: kept when the wizard is drawn again)
    if (wz.testPick && el.id === 'wz-test-urls') { wz.testPick.extra = el.value; return; }
    if (wz.testPick && el.classList && el.classList.contains('wz-pick-cb')) {
      var pu = wz.testPick.urls.filter(function (u) { return u !== el.value; });
      wz.testPick.urls = el.checked ? pu.concat(el.value) : pu;
      return;
    }
    if (e.type === 'change' && el.id === 'wz-pv-images') {
      pv.images = el.checked; if (!pv.images) pv.scripts = false;
      // (the copy that loads nothing from the site comes from the server)
      if (!pv.images && pv.page && !pv.page.html) return wzLoadPreview(pv.url);
      return wzRender();
    }
    if (e.type === 'change' && el.id === 'wz-pv-scripts') { pv.scripts = el.checked; return wzRender(); }
    if (e.type === 'change' && el.id === 'wz-pv-loose') { pv.loose = el.checked; pv.builder = null; wzSendConfig(); wzStatus(); return; }
    if (e.type === 'change' && el.dataset && el.dataset.wzPart != null && pv.builder) {
      var b = pv.builder, part = b.parts[Number(el.dataset.wzPart)];
      if (!part) return;
      part.on = el.checked;
      if (!b.parts.some(function (p) { return p.on && p.k !== 'parent'; })) b.parts[0].on = true; // (something of its own always counts)
      b.selector = wzBuildSel(b.parts) + b.suffix;
      wz.draft.selectors[b.field] = b.selector;
      var si = $('#wz-sel-' + b.field); if (si) si.value = b.selector;
      wzStatus(); wzTestBuilder();
      return;
    }
    if (e.type === 'change' && el.id === 'wz-pv-block') { pv.block = el.checked; pv.info = null; return wzRender(); }
    if (e.type === 'change' && el.id === 'wz-pv-reveal') { pv.reveal = el.checked; return wzSendConfig(); }
    if (e.type === 'change' && el.id === 'wz-pv-wait') { pv.wait = Math.max(0, Math.min(60, Math.round(Number(el.value) || 0))); return wzRender(); }
    if (!key) return;
    var v = el.type === 'checkbox' ? el.checked : el.value;
    var ak = /^act(mode|loads)?:(list|work|chapters):(\d)$/.exec(key);
    if (ak) {
      var a = wz.draft.actions[ak[2]][Number(ak[3])];
      if (a && ak[1] === 'loads') { a.loads = v.trim() ? [v.trim()] : []; if (e.type !== 'change') return; }
      else if (a && ak[1] === 'mode') { var was = a.kind; a.kind = v === 'scroll' ? 'scroll' : 'click'; if (a.kind === 'click') a.mode = v === 'open' ? 'open' : 'add'; if (was !== a.kind) { var f1 = $('#wz-form'); if (f1) { f1.innerHTML = wzStepBody(wz.step); if (window.renderIcons) window.renderIcons(f1); } } }
      else if (a) a.selector = v;
      // (the page shown again with the clicks as they are now)
      if (e.type === 'change' && wz.pv.base) wzLoadPreview(wz.pv.base);
      return;
    }
    if (key.indexOf('clean.') === 0) {
      var cp = key.split('.'), cd = wz.draft.clean = wz.draft.clean || {};
      cd[cp[1]] = cd[cp[1]] || {};
      if (cp[2] === 'remove') cd[cp[1]].remove = String(v).trim(); else cd[cp[1]][cp[2]] = Boolean(v);
      return;
    }
    if (key.indexOf('sel.') === 0) wz.draft.selectors[key.slice(4)] = v; else wz.draft[key] = v;
    // Settings that change which steps or fields apply: drawn again
    if (e.type === 'change' && ['autoDetect', 'type', 'listing', 'includeChapters', 'render', 'schedule', 'fullChapters'].indexOf(key) !== -1) wzRender();
    // A new list page address: the preview shows it
    if (e.type === 'change' && (key === 'sel.listUrl' || key === 'sel.firstPage')) { wzResetPreview(); wzRender(); }
    if (key === 'siteUrl' && !wz.draft.baseUrl) wz.draft.baseUrl = v;
  }
  function wzValidate(step) {
    var d = wz.draft;
    if (step === 'site') {
      if (!String(d.name).trim()) return { code: 'nameRequired' };
      if (!/^https?:\/\/\S+$/i.test(String(d.siteUrl).trim())) return { code: 'invalidUrl' };
    }
    if (step === 'kind' && !/^https?:\/\/\S+$/i.test(String(d.baseUrl || '').trim())) return { code: 'invalidUrl' };
    if (step === 'list' && d.listing === 'sitemap' && !String(d.workPattern).trim()) return { code: 'workPatternRequired' };
    if (step === 'list' && d.listing !== 'sitemap' && d.type === 'custom' && (!d.selectors.listUrl || (!d.selectors.item && !d.selectors.linkPattern))) return { code: 'wzListNeeded' };
    return null;
  }
  // The settings as the server takes them
  function wzBody() {
    var d = wz.draft;
    if (d.autoDetect) {
      // Detection keeps finding the rest at every crawl; the picks (selectors, clicks) are kept with it
      var full = wzFullBody();
      return { name: full.name, siteUrl: full.siteUrl, schedule: full.schedule, concurrency: full.concurrency, autoDetect: true, includeChapters: full.includeChapters, selectors: full.selectors, actions: full.actions, render: full.render, renderWaitMs: full.renderWaitMs, blacklist: full.blacklist, scheduleHours: full.scheduleHours, enabled: full.enabled, checkOngoing: full.checkOngoing, fullChapters: full.fullChapters, chaptersUrl: full.chaptersUrl, clean: full.clean, access: full.access };
    }
    return wzFullBody();
  }
  // Every setting as it is now (a Test reads the site with exactly these)
  function wzFullBody() {
    var d = wz.draft;
    var body = { name: d.name.trim(), type: d.type, baseUrl: (d.baseUrl || d.siteUrl).trim(), siteUrl: d.siteUrl.trim(), autoDetect: false, listPath: d.listPath, languages: d.languages, contentRating: d.contentRating,
      includeChapters: Boolean(d.includeChapters), listing: d.listing, sitemaps: String(d.sitemaps || '').split(/\s+/).filter(Boolean), workPattern: d.workPattern, chapterPattern: d.chapterPattern,
      iconUrl: d.iconUrl || undefined, maxWorks: Number(d.maxWorks) || 0, schedule: d.schedule, concurrency: Number(d.concurrency) || 0, selectors: {} };
    if (Number(d.gapMs)) body.gapMs = Number(d.gapMs);
    // Pages built in a browser on the server (sites that build them with scripts)
    body.render = Boolean(d.render);
    var lines = function (v) { return String(v || '').split(/[\n,;]+/).map(function (x) { return x.trim(); }).filter(Boolean); };
    body.blacklist = { genres: lines(d.blGenres), tags: lines(d.blTags), authors: lines(d.blAuthors) };
    body.scheduleHours = d.schedule === 'hours' ? Number(d.scheduleHours) || 6 : 0;
    body.enabled = !d.paused;
    body.checkOngoing = d.checkOngoing !== false;
    body.fullChapters = d.fullChapters !== false; body.chaptersUrl = String(d.chaptersUrl || '').trim();
    body.clean = d.clean || {};
    body.access = { mode: d.accessMode === 'plain' ? 'plain' : 'auto', cookies: String(d.accessCookies || '').trim(), headers: String(d.accessHeaders || '').trim(), removeCookies: Boolean(d.removeCookies), removeHeaders: Boolean(d.removeHeaders) };
    if (wz.editing) body.sourceId = wz.editing;
    if (d.render && Number(d.renderWait)) body.renderWaitMs = Math.round(Number(d.renderWait) * 1000);
    Object.keys(d.selectors).forEach(function (k) { if (d.selectors[k]) body.selectors[k] = d.selectors[k]; });
    body.actions = {};
    ['list', 'work', 'chapters'].forEach(function (g) { var l = d.actions[g].filter(function (a) { return a.selector.trim() || (a.kind === 'scroll' && a.loads.length); }); if (l.length) body.actions[g] = l; });
    return body;
  }
  function wzClick(e) {
    if (!wz) return;
    var b = e.target.closest('button');
    if (!b) return;
    var steps = wzSteps(), i = steps.indexOf(wz.step);
    if (b.dataset.wzPick) { wz.pv.target = wz.pv.target === b.dataset.wzPick ? null : b.dataset.wzPick; wz.pv.mode = 'pick'; wz.pv.info = null; return wzRender(); }
    if (b.dataset.wzMode) { wz.pv.mode = b.dataset.wzMode; wz.pv.info = null; return wzRender(); }
    if (b.dataset.wzGo) { wz.error = null; if (WZ_PAGE[b.dataset.wzGo] !== WZ_PAGE[wz.step]) wzResetPreview(); wz.pv.target = null; wz.step = b.dataset.wzGo; return wzRender(); }
    var act = b.dataset.wzAct;
    if (act === 'close') return $('#src-wizard').close();
    if (act === 'back') { wz.error = null; var prev = steps[Math.max(0, i - 1)]; if (WZ_PAGE[prev] !== WZ_PAGE[wz.step]) wzResetPreview(); wz.pv.target = null; wz.step = prev; return wzRender(); }
    if (act === 'next') {
      wz.error = wzValidate(wz.step);
      if (!wz.error) {
        var page = WZ_PAGE[wz.step], nextStep = steps[Math.min(steps.length - 1, i + 1)];
        if (WZ_PAGE[nextStep] !== page) wzResetPreview(); // (another kind of page to preview)
        wz.pv.target = null; wz.step = nextStep;
      }
      return wzRender();
    }
    if (act === 'load') { var u = $('#wz-pv-url').value.trim(); if (u) wzLoadPreview(u); return; }
    if (act === 'found') { wzCheckFound(); var ff = $('#wz-form'); if (ff) { ff.innerHTML = wzStepBody(wz.step); if (window.renderIcons) window.renderIcons(ff); } return; }
    if (act === 'tpl-use') { var tv = $('#wz-tpl'); if (tv && tv.value) wzApplyTemplate(tv.value); return; }
    if (act === 'tpl-apply') return wzApplyTemplate(b.dataset.id);
    if (act === 'tpl-find') {
      var tu = String(wz.draft.baseUrl || wz.draft.siteUrl || '').trim();
      if (!/^https?:\/\/\S+$/i.test(tu)) { wz.error = { code: 'invalidUrl' }; return wzRender(); }
      wz.tplFind = { loading: true }; wzRender();
      return api('POST', '/api/catalog/sources/find-template', { url: tu }).then(function (r) { wz.tplFind = { results: r.results }; }, function (e2) { wz.tplFind = { error: e2 }; }).then(function () { if (wz) wzRender(); });
    }
    if (act === 'show-list') { wz.showList = true; wz.step = 'list'; wzResetPreview(); return wzRender(); }
    if (act === 'act-scroll') {
      var sk = 'act:' + b.dataset.group + ':' + b.dataset.i, sa2 = wz.draft.actions[b.dataset.group][Number(b.dataset.i)];
      var fr = $('#wz-frame');
      if (!sa2 || !fr || !wz.pv.ready) return;
      wz.pv.scrolling = true; wz.pv.scrollFor = sk; wz.pv.info = null; wzStatus();
      fr.contentWindow.postMessage({ thoth: 'config', scroll: { selector: sa2.selector } }, '*');
      return;
    }
    if (act === 'keep-click') {
      var kg = ({ list: 'list', work: 'work', chapters: 'chapters' })[wz.step];
      if (kg && wz.pv.interacted && wz.draft.actions[kg].length < 5) { wz.draft.actions[kg].push({ kind: 'click', selector: wz.pv.interacted, mode: 'add', loads: [] }); wz.pv.interacted = null; wz.pv.info = t('wz.keptClick'); }
      if (wz.pv.base && !wz.pv.scripts) return wzLoadPreview(wz.pv.base);
      return wzRender();
    }
    if (act === 'act-add') { var g = b.dataset.group, l = wz.draft.actions[g]; if (l && l.length < 5) { l.push({ kind: 'click', selector: '', mode: 'add', loads: [] }); wz.pv.target = 'act:' + g + ':' + (l.length - 1); wz.pv.mode = 'pick'; } return wzRender(); }
    if (act === 'act-del') { var dl = wz.draft.actions[b.dataset.group]; if (dl) dl.splice(Number(b.dataset.i), 1); wz.pv.target = null; if (wz.pv.base) return wzLoadPreview(wz.pv.base); return wzRender(); }
    // The workaround for pages built by scripts: build them in a browser on the server (crawls too)
    if (act === 'render-on') { wz.draft.render = true; wz.pv.scripts = false; if (wz.pv.base) return wzLoadPreview(wz.pv.base); return wzRender(); }
    if (act === 'reload') { wz.pv.reloads = (wz.pv.reloads || 0) + 1; wz.pv.info = null; return wzRender(); }
    if (act === 'detect') {
      var url = String(wz.draft.siteUrl || '').trim();
      if (!/^https?:\/\/\S+$/i.test(url)) { wz.error = { code: 'invalidUrl' }; return wzRender(); }
      wz.detecting = true; wz.error = null; wzRender();
      return api('POST', '/api/catalog/sources/detect', { url: url }).then(function (r) {
        var det = r.detect || r;
        wz.detected = det;
        var s = det.settings || {};
        var d = wz.draft;
        if (!d.name && s.name) d.name = s.name;
        ['type', 'baseUrl', 'listing', 'workPattern', 'chapterPattern', 'listPath', 'iconUrl'].forEach(function (k) { if (s[k]) d[k] = s[k]; });
        if (s.sitemaps) d.sitemaps = s.sitemaps.join('\n');
        if (s.selectors) d.selectors = Object.assign({}, s.selectors, d.selectors);
        if (det.found && det.found.sampleWork && det.found.sampleWork.url) wz.sampleWork = det.found.sampleWork.url;
        wz.found = null;
      }, function (err) { wz.error = err; }).then(function () { wz.detecting = false; wzRender(); });
    }
    if (act === 'test') {
      wz.test = { loading: true }; wzRender();
      return api('POST', '/api/catalog/sources/test', wzFullBody()).then(function (r) {
        wz.test = { test: r.test };
        var pk = wz.testPick || (wz.testPick = { listed: [], urls: [], extra: '' });
        if (r.test && r.test.listed && r.test.listed.length) pk.listed = r.test.listed;
      }, function (err) { wz.test = { error: err }; }).then(function () { if (wz) wzRender(); });
    }
    // The works chosen from the list and the addresses typed: read with the settings as they are, one report each
    if (act === 'test-works') {
      var pk2 = wz.testPick || (wz.testPick = { listed: [], urls: [], extra: '' });
      pk2.urls = $$('.wz-pick-cb').filter(function (c) { return c.checked; }).map(function (c) { return c.value; });
      var ta = $('#wz-test-urls'); pk2.extra = ta ? ta.value : pk2.extra;
      var urls = pk2.urls.concat(String(pk2.extra || '').split(/\s+/).filter(function (u) { return /^https?:\/\/\S+$/i.test(u); }));
      if (!urls.length) { A().toast(t('cat.testPickNone')); return; }
      if (urls.length > 10) { A().toast(t('cat.testPickMax')); return; }
      wz.test = { loading: true }; wzRender();
      return api('POST', '/api/catalog/sources/test', Object.assign(wzFullBody(), { workUrls: urls, listed: pk2.listed })).then(function (r) { wz.test = { test: r.test, chosen: true }; }, function (err) { wz.test = { error: err }; })
        .then(function () { if (wz) wzRender(); });
    }
    if (act === 'save') {
      wz.saving = true; wz.error = null; wzRender();
      var body = wzBody(), id = wz.editing;
      var req = id ? api('PATCH', '/api/catalog/sources/' + id, body)
        : body.autoDetect ? api('POST', '/api/catalog/sources', { name: body.name, baseUrl: body.siteUrl }).then(function (r) { return api('PATCH', '/api/catalog/sources/' + r.source.id, { schedule: body.schedule, concurrency: body.concurrency, includeChapters: body.includeChapters, selectors: body.selectors, actions: body.actions, render: body.render, renderWaitMs: body.renderWaitMs, blacklist: body.blacklist, scheduleHours: body.scheduleHours, enabled: body.enabled, checkOngoing: body.checkOngoing, fullChapters: body.fullChapters, chaptersUrl: body.chaptersUrl, clean: body.clean, access: body.access }); })
        : api('POST', '/api/catalog/sources', body);
      return req.then(function () {
        $('#src-wizard').close();
        A().toast(t('common.saved'));
        catFilesState().sources = null;
        loadCatSources();
      }, function (err) { if (wz) { wz.saving = false; wz.error = err; wzRender(); } });
    }
  }
  var WZ_PAGE = { list: 'list', work: 'work', chapters: 'work' };

  // What Detect found, in words (shown at the top of the settings form)
  function detectSummary(d) {
    if (!d) return '';
    var f = d.found || {}, n = d.notes || [];
    var lines = [];
    if (d.blocked) lines.push(t('cat.det.blocked'));
    if (n.indexOf('mangadex') !== -1 || n.indexOf('webtoons') !== -1) lines.push(t('cat.det.known'));
    if (f.robots) lines.push(t(f.robots === 'found' ? 'cat.det.robots' : 'cat.det.noRobots'));
    if (f.sitemaps && f.sitemaps.length) lines.push(t('cat.det.sitemaps', { count: f.sitemaps.length, files: f.sitemapFiles || f.sitemaps.length }));
    if (n.indexOf('noSitemap') !== -1) lines.push(t('cat.det.noSitemap'));
    if (d.settings && d.settings.workPattern) lines.push(t('cat.det.works', { pattern: d.settings.workPattern, count: f.works }));
    if (n.indexOf('severalWorkWords') !== -1 && d.settings && d.settings.workPattern) lines.push(t('cat.det.severalWords', { words: d.settings.workPattern }));
    if (d.settings && d.settings.chapterPattern) lines.push(t('cat.det.chapters', { pattern: d.settings.chapterPattern }));
    if (f.theme) lines.push(t('cat.det.theme', { theme: f.theme === 'madara' ? 'Madara' : 'MangaReader' }));
    else if (d.settings && d.settings.type === 'custom') lines.push(t('cat.det.generic'));
    if (f.sampleWork) lines.push(t('cat.det.sample', { title: f.sampleWork.title || '—', chapters: f.sampleWork.chapterLinks }));
    if (n.indexOf('robotsWorks') !== -1) lines.push(t('cat.det.robotsWorks'));
    if (n.indexOf('needsSelectors') !== -1 || n.indexOf('noWorkPattern') !== -1) lines.push(t('cat.det.needsSelectors'));
    return lines.join(' ');
  }
  // Site files tab (admins): each source's robots.txt and sitemaps — the ones it uses, the ones detection found and
  // the ones its last crawl read (content hash, date, works listed) — each read on demand: its text and what it lists
  function catFilesState() {
    if (!cache.catFiles) cache.catFiles = { sources: null, source: '', data: null, error: null, view: null, file: null, q: '', raw: false, dq: { q: '', kind: '', status: '' } };
    return cache.catFiles;
  }
  function loadCatFiles() {
    var st = catFilesState();
    var srcs = st.sources ? Promise.resolve(null) : api('GET', '/api/catalog/sources');
    return srcs.then(function (r) {
      if (r) { st.sources = r.sources; if (!st.source && r.sources.length) st.source = r.sources[0].id; }
      if (!st.source) return;
      return api('GET', '/api/catalog/sources/' + encodeURIComponent(st.source) + '/files').then(function (d) { st.data = d; st.error = null; });
    }).then(null, function (e) { st.error = e; }).then(function () {
      if (isCatalogRoute() && A().parseRoute().param === 'files') {
        A().renderPage();
        // (while the source is being crawled, the tab follows it)
        clearTimeout(catFilesTimer);
        if (st.data && st.data.crawling) catFilesTimer = Store.later(function () { if (isCatalogRoute() && A().parseRoute().param === 'files') loadCatFiles(); }, 3000);
      }
    });
  }
  var catFilesTimer = null;
  function openSiteFile(url) {
    var st = catFilesState();
    st.view = url; st.file = { loading: true }; st.q = '';
    if (isCatalogRoute()) A().renderPage();
    api('GET', '/api/catalog/sources/' + encodeURIComponent(st.source) + '/file?' + Store.qs({ url: url })).then(function (r) { if (st.view === url) st.file = r.file; }, function (e) { if (st.view === url) st.file = { error: e }; })
      .then(function () { if (isCatalogRoute() && A().parseRoute().param === 'files') A().renderPage(); });
  }
  function siteFileLink(loc, label) {
    var st = catFilesState();
    return '<button type="button" class="link-button' + (st.view === loc ? ' is-current' : '') + '" data-lib="cat-file-open" data-id="' + esc(loc) + '">' + esc(label || loc) + '</button>';
  }
  function siteFileView(st) {
    var f = st.file;
    if (!st.view) return '';
    var head = '<div class="sitefile__head"><h2 class="card__title">' + esc(st.view) + '</h2>' +
      '<a class="btn btn--text btn--small" href="' + esc(st.view) + '" target="_blank" rel="noopener noreferrer">' + icon('open_in_new') + esc(t('cat.openOnSite')) + '</a></div>';
    if (!f || f.loading) return '<section class="card card--wide sitefile">' + head + '<p class="muted small"><span class="spinner spinner--sm"></span> ' + esc(t('common.loading')) + '</p></section>';
    if (f.error) return '<section class="card card--wide sitefile">' + head + errorBanner(f.error) + '</section>';
    if (!f.found) return '<section class="card card--wide sitefile">' + head + '<p class="muted">' + esc(t('cat.files.noRobots')) + '</p></section>';
    var facts = [t('cat.files.size', { size: fmtSize(f.size) }), t('cat.files.hash', { hash: String(f.hash || '').slice(0, 12) })];
    if (f.kind === 'sitemap') facts.push(t('cat.files.lists', { urls: f.urlCount || 0, sitemaps: (f.sitemaps || []).length }));
    var q = st.q.toLowerCase();
    var urls = (f.urls || []).filter(function (u) { return !q || u.loc.toLowerCase().indexOf(q) !== -1; });
    var children = (f.sitemaps || []).length ? '<h3 class="proc-sub">' + esc(t('cat.files.childSitemaps')) + '</h3><ul class="sitefile__list">' +
      f.sitemaps.map(function (s) { return '<li>' + siteFileLink(s.loc) + (s.lastmod ? ' <span class="muted small">' + esc(s.lastmod) + '</span>' : '') + '</li>'; }).join('') + '</ul>' : '';
    var list = f.kind === 'sitemap' && (f.urls || []).length ? '<h3 class="proc-sub">' + esc(t('cat.files.urls', { count: f.urlCount })) + '</h3>' +
        '<label class="search-field">' + icon('search') + '<input type="search" id="sitefile-q" placeholder="' + esc(t('cat.files.find')) + '" value="' + esc(st.q) + '" /></label>' +
        '<div class="table-wrap sitefile__urls"><table class="table"><thead><tr><th>' + esc(t('cat.files.address')) + '</th><th>' + esc(t('cat.files.lastmod')) + '</th></tr></thead><tbody>' +
          urls.slice(0, 500).map(function (u) { return '<tr><td><a href="' + esc(u.loc) + '" target="_blank" rel="noopener noreferrer">' + esc(u.loc) + '</a></td><td class="small">' + esc(u.lastmod || '—') + '</td></tr>'; }).join('') +
        '</tbody></table></div>' + (urls.length > 500 || (f.urlCount || 0) > (f.urls || []).length ? '<p class="muted small">' + esc(t('cat.files.firstOnly', { count: Math.min(urls.length, 500) })) + '</p>' : '') : '';
    var raw = f.kind === 'robots' || st.raw
      ? '<pre class="task-console__text task-console__text--tall sitefile__raw">' + esc(f.text || '') + '</pre>' + (f.truncated ? '<p class="muted small">' + esc(t('cat.files.truncated')) + '</p>' : '')
      : '<button type="button" class="btn btn--text btn--small" data-lib="cat-file-raw">' + icon('description') + esc(t('cat.files.showText')) + '</button>';
    return '<section class="card card--wide sitefile">' + head + '<p class="muted small">' + esc(facts.join(' · ')) + '</p>' +
      (f.kind === 'robots' && (f.sitemaps || []).length ? '<h3 class="proc-sub">' + esc(t('cat.files.robotsSitemaps')) + '</h3><ul class="sitefile__list">' + f.sitemaps.map(function (s) { return '<li>' + siteFileLink(s.loc) + '</li>'; }).join('') + '</ul>' : '') +
      children + list + raw + '</section>';
  }
  // What happened to a sitemap at the last crawl that read it (recorded by crawls: discovery.json)
  var SM_STATUS = ['read', 'unchanged', 'skipped', 'failed', 'refused', 'not-sitemap', 'disallowed', 'known'];
  var SM_BAD = { failed: 1, refused: 1, 'not-sitemap': 1, disallowed: 1 };
  var fmtMs = function (ms) { return ms == null ? '' : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s'; };
  function siteFilesMethod(d) {
    var m = d.method || {};
    var chip = '<span class="badge badge--primary">' + esc(t('cat.files.method.' + (m.kind || 'pages'))) + '</span> ';
    var detail = m.kind === 'sitemap' ? t('cat.files.methodSitemap', { pattern: m.pattern || '—' }) + (m.chapterPattern ? ' · ' + t('cat.files.methodChapters', { pattern: m.chapterPattern }) : '')
      : m.kind === 'api' ? t('cat.files.methodApi', { name: m.label || '' }) : t('cat.files.methodPages', { url: m.listUrl || '—' });
    return chip + '<span class="muted small">' + esc(detail) + (d.autoDetect ? ' · ' + esc(t('cat.files.autoDetected')) : '') + '</span>';
  }
  function siteFilesRobots(d) {
    return d.robotsFiles.map(function (r) {
      var facts = [r.http != null ? 'HTTP ' + r.http : t('cat.files.noAnswer'), t('cat.files.robots.' + (r.status || 'unknown'))];
      if (r.rules != null) facts.push(t('cat.files.rules', { count: r.rules }));
      if (r.crawlDelay) facts.push(t('cat.files.crawlDelay', { s: r.crawlDelay }));
      if (r.ms != null) facts.push(fmtMs(r.ms));
      return '<div class="sf-robots"><p><strong>' + esc(r.origin + '/robots.txt') + '</strong> ' +
        '<button type="button" class="btn btn--text btn--small" data-lib="cat-file-open" data-id="' + esc(r.origin + '/robots.txt') + '">' + icon('description') + esc(t('cat.files.view')) + '</button></p>' +
        '<p class="small' + (r.status === 'error' || r.status === 'unreachable' ? ' text-danger' : '') + '">' + esc(facts.join(' · ')) + (r.checkedAt ? ' <span class="muted">· ' + esc(t('cat.files.checked', { time: A().fmtDate(r.checkedAt) })) + '</span>' : '') + '</p>' +
        (r.status === 'unknown' ? '<p class="muted small">' + esc(t('cat.files.robotsNotYet')) + '</p>' : '') +
        (r.sitemaps && r.sitemaps.length ? '<p class="small muted">' + esc(t('cat.files.declares')) + ' ' + r.sitemaps.map(esc).join(', ') + '</p>' : '') +
        (r.body ? '<details class="small"><summary>' + esc(t('cat.files.showFile')) + '</summary><pre class="task-console__text sitefile__raw">' + esc(r.body) + '</pre></details>' : '') + '</div>';
    }).join('');
  }
  function siteFilesTable(d, st) {
    var q = st.dq.q.toLowerCase();
    var list = d.sitemaps.filter(function (x) { return (!st.dq.status || x.status === st.dq.status) && (!st.dq.kind || x.kind === st.dq.kind) && (!q || x.url.toLowerCase().indexOf(q) !== -1); });
    var short = function (u) { return String(u || '').indexOf(d.origin) === 0 ? String(u).slice(d.origin.length) || '/' : String(u || ''); };
    var parentLabel = function (p) { return p === 'robots.txt' ? 'robots.txt' : p === 'settings' ? t('cat.files.fromSettings') : short(p); };
    if (!list.length) return '<p class="muted small">' + esc(t(d.sitemaps.length ? 'cat.files.noMatch' : d.method && d.method.kind === 'api' ? 'cat.files.noneApi' : 'cat.files.noneYet')) + '</p>';
    var th = function (k, help) { return '<th' + (help ? ' title="' + esc(t(help)) + '"' : '') + '>' + esc(t(k)) + '</th>'; };
    return '<div class="table-wrap sf-table-wrap"><table class="table sf-table"><thead><tr>' + th('cat.files.col.sitemap') + th('cat.files.col.kind') + th('cat.files.col.status') + th('cat.files.col.http') +
        th('cat.files.col.entries', 'cat.files.col.entriesHelp') + th('cat.files.col.found', 'cat.files.col.foundHelp') + th('cat.files.col.hash', 'cat.files.col.hashHelp') + th('cat.files.col.lastmod') +
        th('cat.files.col.size') + th('cat.files.col.time') + th('cat.files.col.checked') + th('cat.files.col.changed', 'cat.files.col.changedHelp') + '<th></th></tr></thead><tbody>' +
      list.slice(0, 1000).map(function (x) {
        var note = x.status === 'skipped' ? t('cat.files.note.lastmod', { lastmod: x.lastmod || '' }) : x.status === 'unchanged' ? t('cat.files.note.unchanged')
          : x.status === 'refused' && x.note === 'bot' ? t('cat.files.note.bot') : x.status === 'failed' && x.note && x.note !== 'http' ? x.note : x.status === 'known' ? t('cat.files.note.known') : '';
        return '<tr' + (x.url === st.view ? ' class="is-current"' : '') + '><td class="sf-url"><a href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer" title="' + esc(x.url) + '">' + esc(short(x.url)) + '</a>' +
            (x.parent ? '<div class="small muted">' + esc(t('cat.files.from', { parent: parentLabel(x.parent) })) + '</div>' : (x.from && x.from.length ? '<div class="small muted">' + esc(x.from.map(function (k) { return t(k === 'settings' ? 'cat.files.fromSettings' : 'cat.files.fromDetect'); }).join(', ')) + '</div>' : '')) +
            (note ? '<div class="small muted">' + esc(note) + '</div>' : '') + '</td>' +
          '<td class="small">' + esc(x.kind ? t('cat.files.kind.' + x.kind) : '—') + '</td>' +
          '<td><span class="badge sf-status sf-' + esc(x.status) + (SM_BAD[x.status] ? ' badge--danger' : x.status === 'read' ? ' badge--success' : '') + '" title="' + esc(t('cat.files.statusHelp.' + x.status)) + '">' + esc(t('cat.files.status.' + x.status)) + '</span></td>' +
          '<td class="small">' + esc(x.http != null ? x.http : '') + '</td><td class="small">' + esc(x.items != null ? x.items : '') + '</td><td class="small">' + esc(x.found != null ? x.found : '') + '</td>' +
          '<td class="small mono" title="' + esc(x.hash || '') + '">' + esc(x.hash ? x.hash.slice(0, 10) + '…' : '') + '</td><td class="small">' + esc(x.lastmod || '') + '</td>' +
          '<td class="small">' + esc(x.bytes != null ? fmtSize(x.bytes) : '') + '</td><td class="small">' + esc(fmtMs(x.ms)) + '</td>' +
          '<td class="small">' + esc(x.checkedAt ? A().fmtDate(x.checkedAt) : '') + '</td><td class="small">' + esc(x.changedAt ? A().fmtDate(x.changedAt) : '') + '</td>' +
          '<td><button type="button" class="icon-btn" data-lib="cat-file-open" data-id="' + esc(x.url) + '" title="' + esc(t('cat.files.viewHelp')) + '" aria-label="' + esc(t('cat.files.view')) + '">' + icon('description') + '</button></td></tr>';
      }).join('') + '</tbody></table></div>' + (list.length > 1000 ? '<p class="muted small">' + esc(t('cat.files.firstOnly', { count: 1000 })) + '</p>' : '');
  }
  function catalogFiles() {
    var st = catFilesState();
    var head = catalogTabs('files') + '<p class="page-lead">' + esc(t('cat.files.intro')) + '</p>';
    if (st.error) return head + errorBanner(st.error);
    if (!st.sources) return head + spinner;
    if (!st.sources.length) return head + emptyState('dataset', t('cat.noSourcesTitle'), t('cat.files.noSources'));
    var d = st.data;
    var opt = function (v, label, cur) { return '<option value="' + esc(v) + '"' + (v === cur ? ' selected' : '') + '>' + esc(label) + '</option>'; };
    var picker = '<div class="toolbar"><div class="toolbar__group"><select class="select select--compact" id="cat-files-source" aria-label="' + esc(t('cat.filterSource')) + '">' +
      st.sources.map(function (x) { return opt(x.id, x.name, st.source); }).join('') + '</select></div>' +
      (d ? '<div class="toolbar__group">' +
        '<button type="button" class="btn btn--primary btn--small" data-lib="cat-files-crawl" data-mode="update"' + (d.crawling ? ' disabled' : '') + ' title="' + esc(t('cat.files.crawlHelp')) + '">' + icon('sync') + esc(t('cat.update')) + '</button>' +
        '<button type="button" class="btn btn--outline btn--small" data-lib="cat-files-crawl" data-mode="full"' + (d.crawling ? ' disabled' : '') + ' title="' + esc(t('cat.files.fullHelp')) + '">' + esc(t('cat.fullCrawl')) + '</button></div>' : '') + '</div>';
    if (!d) return head + picker + spinner;
    var sm = d.summary;
    var summary = '<section class="card card--wide sf-summary">' + '<p>' + siteFilesMethod(d) + '</p>' +
      '<p class="small muted">' + esc([d.crawling ? t('cat.files.crawlingNow') : d.lastCrawlAt ? t('cat.files.lastCrawl', { time: A().fmtDate(d.lastCrawlAt) }) : t('cat.srcNever'),
        d.lastCompleteAt ? t('cat.files.lastComplete', { time: A().fmtDate(d.lastCompleteAt) }) : '',
        t('cat.files.counts', { count: sm.sitemaps, read: sm.read, unchanged: sm.unchanged, skipped: sm.skipped }), sm.known ? t('cat.files.countKnown', { count: sm.known }) : '',
        sm.works || sm.chapters ? t('cat.files.countFound', { works: sm.works, chapters: sm.chapters }) : '', t('cat.files.kept', { count: d.keptHashes })].filter(Boolean).join(' · ')) +
        (sm.problems ? ' · <strong class="text-danger">' + esc(t('cat.files.problems', { count: sm.problems })) + '</strong>' : '') + '</p></section>';
    var robots = '<section class="card card--wide"><h2 class="card__title">robots.txt</h2>' + siteFilesRobots(d) + '</section>';
    var filters = '<div class="toolbar sf-filters"><label class="search-field">' + icon('search') + '<input type="search" id="sf-q" placeholder="' + esc(t('cat.files.filterAddresses')) + '" value="' + esc(st.dq.q) + '" /></label>' +
      '<select class="select select--compact" id="sf-kind" aria-label="' + esc(t('cat.files.col.kind')) + '">' + opt('', t('cat.files.anyKind'), st.dq.kind) + ['index', 'works', 'chapters'].map(function (k) { return opt(k, t('cat.files.kind.' + k), st.dq.kind); }).join('') + '</select>' +
      '<select class="select select--compact" id="sf-status" aria-label="' + esc(t('cat.files.col.status')) + '">' + opt('', t('cat.files.anyStatus'), st.dq.status) + SM_STATUS.map(function (k) { return opt(k, t('cat.files.status.' + k), st.dq.status); }).join('') + '</select></div>';
    var sitemaps = '<section class="card card--wide"><h2 class="card__title">' + esc(t('cat.files.sitemapsTitle', { count: d.sitemaps.length })) + '</h2>' + filters + '<div id="sf-table">' + siteFilesTable(d, st) + '</div></section>';
    return head + picker + '<div class="cards cards--stack">' + summary + robots + sitemaps + siteFileView(st) + '</div>';
  }
  function catalogFilesMount(el) {
    var st = catFilesState();
    var sel = $('#cat-files-source', el);
    if (sel) sel.addEventListener('change', function () { st.source = sel.value; st.data = null; st.view = null; st.file = null; loadCatFiles(); });
    // (the table alone is drawn again while typing, so the field keeps its focus)
    var redrawTable = function () { var box = $('#sf-table', el); if (box && st.data) { box.innerHTML = siteFilesTable(st.data, st); renderIcons(box); } };
    var sq = $('#sf-q', el); if (sq) sq.addEventListener('input', function () { st.dq.q = sq.value.trim(); redrawTable(); });
    [['#sf-kind', 'kind'], ['#sf-status', 'status']].forEach(function (x) { var e2 = $(x[0], el); if (e2) e2.addEventListener('change', function () { st.dq[x[1]] = e2.value; redrawTable(); }); });
    var q = $('#sitefile-q', el);
    if (q) q.addEventListener('input', function () {
      st.q = q.value;
      var pos = q.selectionStart;
      A().renderPage();
      var again = $('#sitefile-q'); if (again) { again.focus(); again.setSelectionRange(pos, pos); }
    });
  }

  var catalogPage = {
    title: function (route) {
      if (route.param === 'work') { var d = catWorkState(route.query.get('key') || ''); return d && d.work ? d.work.title : t('nav.catalog'); }
      return t('nav.catalog');
    },
    render: function (route) {
      if (route.param === 'work') return catalogWork(route);
      if ((route.param === 'merge' || route.param === 'merged') && isAdmin()) return catalogMerge(route.param);
      if (route.param === 'sources' && isAdmin()) return catalogSources();
      if (route.param === 'files' && isAdmin()) return catalogFiles();
      if (route.param === 'matches' && isAdmin()) return catalogMatches();
      return catalogBrowse();
    },
    mount: function (el, route) {
      if (!route.param) return catalogBrowseMount(el);
      if (route.param === 'files') return catalogFilesMount(el);
      if (route.param === 'matches') return catalogMatchesMount(el);
      if (route.param !== 'merge' && route.param !== 'merged') return;
      bindBoards();
      drawCoverCompare();
      // (bound once: a listener added at every drawing of the page would run once per drawing so far)
      if (catMergeBound) return;
      catMergeBound = true;
      var mergeTab = function () { var r = A().parseRoute(); return r.name === 'catalog' && (r.param === 'merge' || r.param === 'merged'); };
      document.addEventListener('change', function (e) {
        var tg = e.target, st = catMergeState();
        if (!mergeTab()) return;
        if (tg.dataset.libChange === 'cat-merge-source') { st.source = tg.value; return loadCatMerge(); }
        if (tg.dataset.libChange === 'cat-merge-chapters') { st.chapters = tg.value; return loadCatMerge(); }
        if (tg.dataset.libChange === 'cat-merge-covers') { st.covers = tg.value; return A().renderPage(); }
        if (tg.dataset.libChange === 'cat-merge-certainty') { st.certainty = tg.value; return loadCatMerge(); }
        if (tg.dataset.libChange === 'cat-merge-size') { st.size = tg.value; return loadCatMerge(); }
      });
      // Saved merges: the search filters what's loaded (drawn again after a pause, the cursor kept)
      var qTimer = null;
      document.addEventListener('input', function (e) {
        if (e.target.id !== 'cat-merged-q' || !mergeTab()) return;
        catMergeState().mergedQ = e.target.value;
        clearTimeout(qTimer);
        qTimer = setTimeout(function () {
          var pos = e.target.selectionStart;
          A().renderPage();
          var again = $('#cat-merged-q'); if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch (x) { /* not a text field */ } }
        }, 250);
      });
    },
    enter: function (route) {
      if (route.param === 'work') {
        var key = route.query.get('key') || '';
        cache.catWork = cache.catWork || {};
        return api('GET', '/api/catalog/work?' + Store.qs({ key: key })).then(function (r) { cache.catWork[key] = { work: r.work }; }, function (e) { cache.catWork[key] = { error: e }; })
          .then(function () { if (isCatalogRoute()) A().renderPage(); });
      }
      if (route.param === 'merge' || route.param === 'merged') { var ms = catMergeState(); if (!ms.data && !ms.loading) loadCatMerge(); return; }
      if (route.param === 'sources') return loadCatSources();
      if (route.param === 'files') return loadCatFiles();
      if (route.param === 'matches') return loadCatMatches();
      var st = catState();
      // #catalog?only=key1,key2&title=…: only these works (a library work's page links here when several catalog
      // works are matched with it); any other way to the list shows everything again
      var only = route.query.get('only') || '';
      if (only !== st.only) { st.only = only; st.onlyTitle = route.query.get('title') || ''; st.items = null; st.ver = null; }
      api('GET', '/api/catalog/facets').then(function (r) { st.facets = r; if (isCatalogRoute() && !A().parseRoute().param) { A().renderPage(); } }, function () {});
      if (!st.items) fetchCatalog();
    }
  };

  /* ================= METADATA SOURCES (admins) ================= */
  // Folder sources (JSON files the admin keeps) can be added, edited, checked and deleted; online sites are
  // listed with their key status, the libraries using them and a test search.
  function usedByLine(list) {
    return '<p class="muted small">' + esc(list && list.length ? t('msrc.usedBy', { libraries: list.map(function (l) { return l.name; }).join(', ') }) : t('msrc.usedByNone')) + '</p>';
  }
  function checkReport(r) {
    if (!r) return '';
    if (r.loading) return '<p class="notice notice--info"><span class="spinner spinner--sm"></span>' + esc(t('msrc.checking')) + '</p>';
    if (r.error) return errorBanner(r.error);
    var html = '<div class="msrc-report">';
    if (!r.folderOk) html += '<p class="notice notice--error">' + esc(t('msrc.folderMissing')) + '</p>';
    html += '<p class="small"><strong>' + esc(t('msrc.jsonFiles', { count: r.files })) + '</strong>' + (r.truncated ? ' ' + esc(t('msrc.truncated')) : '') + '</p>';
    html += '<ul class="msrc-libs">' + r.libraries.map(function (l) {
      return '<li><strong>' + esc(l.name) + '</strong>: ' + esc(t('msrc.matchedLine', { works: l.works, worksTotal: l.worksTotal, books: l.books, booksTotal: l.booksTotal })) +
        (l.enabled ? '' : ' <span class="badge">' + esc(t('msrc.offHere')) + '</span>') +
        (l.examples.length ? '<ul class="msrc-examples">' + l.examples.map(function (x) {
          return '<li><code>' + esc(x.file) + '</code> → <code>' + esc(x.what) + '</code></li>';
        }).join('') + '</ul>' : '') + '</li>';
    }).join('') + '</ul>';
    if (r.ambiguous.length) html += '<p class="notice">' + esc(t('msrc.ambiguous', { names: r.ambiguous.join(', ') })) + '</p>';
    if (r.errors.length) html += '<p class="notice notice--error">' + esc(t('msrc.unreadable')) + '</p><ul class="msrc-examples">' +
      r.errors.map(function (e) { return '<li><code>' + esc(e.file) + '</code> — ' + esc(e.error) + '</li>'; }).join('') + '</ul>';
    if (r.unusedCount) html += '<p class="muted small">' + esc(t('msrc.unused', { count: r.unusedCount })) + '</p><ul class="msrc-examples">' +
      r.unused.map(function (f) { return '<li><code>' + esc(f) + '</code></li>'; }).join('') + (r.unusedCount > r.unused.length ? '<li>…</li>' : '') + '</ul>';
    return html + '</div>';
  }
  function searchReport(r) {
    if (!r) return '';
    if (r.loading) return '<p class="muted small"><span class="spinner spinner--sm"></span> ' + esc(t('msrc.searching')) + '</p>';
    if (r.error) return '<p class="notice notice--error small">' + esc(A().errMsg(r.error)) + '</p>';
    if (!r.items.length) return '<p class="muted small">' + esc(t('meta.noResults')) + '</p>';
    return '<p class="muted small">' + esc(t('msrc.answeredIn', { ms: r.ms })) + '</p><ul class="msrc-results">' + r.items.map(function (x) {
      return '<li>' + (x.url ? '<a href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer">' + esc(x.title) + '</a>' : esc(x.title)) +
        ' <span class="muted small">' + esc([x.type ? t('type.' + x.type) : '', x.year || '', Math.round((x.score || 0) * 100) + '%'].filter(Boolean).join(' · ')) + '</span></li>';
    }).join('') + '</ul>';
  }
  var metadataSources = {
    title: function () { return t('nav.metadataSources'); },
    render: function () {
      var d = cache.msrc;
      var head = '<div class="page-head"><h1 class="page-title">' + esc(t('nav.metadataSources')) + '</h1>' +
        '<button class="btn btn--primary" data-lib="msrc-add">' + icon('add') + esc(t('msrc.add')) + '</button></div>' +
        '<p class="page-lead">' + esc(t('msrc.intro')) + '</p>';
      if (!d) return head + spinner;
      if (d.error) return head + errorBanner(d.error);
      var checks = cache.msrcCheck || {}, searches = cache.msrcSearch || {};
      var folders = d.folder.length ? '<div class="lib-list msrc-grid">' + d.folder.map(function (s) {
        return '<section class="card lib-card msrc-card">' +
          '<div class="lib-card__head"><span class="lib-card__icon">' + icon('description') + '</span>' +
            '<div class="lib-card__text"><h3 class="card__title">' + esc(s.name) + '</h3>' +
            '<p class="muted small lib-card__path">' + icon('folder_open') + '<span>' + esc(s.folder) + '</span></p></div></div>' +
          '<p class="small">' + esc(t('msrc.match.' + s.match)) + '</p>' +
          usedByLine(s.usedBy) +
          '<div class="lib-card__actions">' +
            '<button class="btn btn--outline btn--pill" data-lib="msrc-check" data-id="' + s.id + '">' + icon('search') + esc(t('msrc.check')) + '</button>' +
            '<button class="btn btn--text" data-lib="msrc-apply" data-id="' + s.id + '" title="' + esc(t('msrc.applyHelp')) + '">' + icon('sync') + esc(t('msrc.apply')) + '</button>' +
            '<button class="btn btn--text" data-lib="msrc-edit" data-id="' + s.id + '">' + icon('edit') + esc(t('series.edit')) + '</button>' +
            '<button class="btn btn--text btn--danger" data-lib="msrc-delete" data-id="' + s.id + '">' + icon('delete') + esc(t('manage.delete')) + '</button>' +
          '</div>' + checkReport(checks[s.id]) +
        '</section>';
      }).join('') + '</div>' : emptyState('description', t('msrc.noneTitle'), t('msrc.none'), '<button class="btn btn--outline" data-lib="msrc-add">' + icon('add') + esc(t('msrc.add')) + '</button>');
      var how = '<details class="card card--wide msrc-how"><summary class="card__title">' + esc(t('msrc.howTitle')) + '</summary>' +
        '<p class="small">' + esc(t('msrc.howPath')) + '</p>' +
        '<pre class="msrc-pre">metadata/One Piece.json        → library/One Piece/      (work)\nmetadata/One Piece/11.json     → library/One Piece/11.cbz (chapter)\nmetadata/One Piece.jpg         → cover of One Piece</pre>' +
        '<p class="small">' + esc(t('msrc.howName')) + '</p>' +
        '<pre class="msrc-pre">metadata/11.json → every book named 11.cbz / 11.pdf</pre>' +
        '<p class="small">' + esc(t('msrc.howJson')) + '</p>' +
        '<pre class="msrc-pre">{\n  "title": "Romance Dawn",          ← books\n  "number": "1", "date": "1997-07-22",\n  "summary": "…", "genres": ["Adventure"], "tags": ["Pirates"],\n  "status": "ongoing", "type": "manga", "year": 1997, "rating": 9.1,\n  "writer": "Eiichiro Oda", "readingDirection": "rtl", "cover": "op.jpg"\n}</pre>' +
        '<p class="small muted">' + esc(t('msrc.howOrder')) + '</p></details>';
      var online = '<div class="lib-list msrc-grid">' + d.online.map(function (p) {
        var key = p.needsKey ? (p.keySet ? '<span class="badge badge--ok">' + esc(t('cfg.keySet')) + '</span>' : '<span class="badge badge--danger">' + esc(t('meta.needsKey')) + '</span>')
          : p.optionalKey ? (p.keySet ? '<span class="badge badge--ok">' + esc(t('cfg.keySet')) + '</span>' : '<span class="badge">' + esc(t('msrc.keyOptional')) + '</span>') : '';
        return '<section class="card lib-card msrc-card">' +
          '<div class="lib-card__head"><span class="lib-card__icon">' + icon(p.catalog ? 'travel_explore' : 'open_in_new') + '</span><div>' +
            '<h3 class="card__title">' + (p.catalog ? '<a href="#catalog">' + esc(providerName(p.id)) + '</a>' : '<a href="' + esc(p.homepage) + '" target="_blank" rel="noopener noreferrer">' + esc(p.name) + '</a>') + '</h3>' + key + '</div></div>' +
          '<p class="small">' + esc(p.catalog ? t('meta.catalogSourceNote') : p.types.map(function (ty) { return t('type.' + ty); }).join(', ')) + '</p>' +
          usedByLine(p.usedBy) +
          (p.needsKey || p.optionalKey ? '<p class="field__help"><a href="#server-settings">' + esc(t('msrc.keysIn')) + '</a></p>' : '') +
          '<div class="msrc-search"><input type="search" placeholder="' + esc(t('msrc.tryPlaceholder')) + '" data-msrc-q="' + p.id + '" aria-label="' + esc(t('msrc.try')) + ' ' + esc(p.name) + '" />' +
            '<button class="btn btn--outline btn--small" data-lib="msrc-search" data-id="' + p.id + '">' + esc(t('msrc.try')) + '</button></div>' +
          '<div data-msrc-results="' + p.id + '">' + searchReport(searches[p.id]) + '</div>' +
        '</section>';
      }).join('') + '</div>';
      return head +
        '<h2 class="section-title">' + esc(t('msrc.folderTitle')) + '</h2>' + folders + how +
        '<h2 class="section-title">' + esc(t('msrc.onlineTitle')) + '</h2><p class="muted small">' + esc(t('msrc.onlineIntro')) + '</p>' + online;
    },
    mount: function () {
      // Enter in a search box = Try (bound once: the page's container stays between drawings)
      if (msrcBound) return;
      msrcBound = true;
      document.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' || !e.target.dataset || !e.target.dataset.msrcQ) return;
        e.preventDefault();
        var b = document.querySelector('[data-lib="msrc-search"][data-id="' + e.target.dataset.msrcQ + '"]');
        if (b) b.click();
      });
    },
    enter: function (route) {
      load(route.hash, function () {
        return api('GET', '/api/metadata/sources').then(function (r) { cache.msrc = r; }, function (e) {
          if (e && e.status === 404) e = { code: 'unknownEndpoint', status: 404 };
          cache.msrc = { error: e }; throw e;
        });
      }, function () { return cache.msrc; });
    }
  };
  function folderSourceForm(src) {
    var modes = (cache.msrc && cache.msrc.matchModes) || ['path', 'name'];
    openForm({
      title: t(src ? 'msrc.editTitle' : 'msrc.add'),
      submitLabel: src ? t('common.save') : t('common.add'),
      fields: [
        { name: 'name', label: t('manage.name'), value: src ? src.name : '', placeholder: t('msrc.namePlaceholder') },
        // named "root" so the dialog's folder browser fills it
        { name: 'root', label: t('msrc.folder'), type: 'folder', value: src ? src.folder : '', placeholder: '/srv/metadata', help: t('msrc.folderHelp') },
        { name: 'match', label: t('msrc.matchLabel'), type: 'select', value: src ? src.match : 'path', help: t('msrc.matchHelp'),
          options: modes.map(function (m) { return { value: m, label: t('msrc.match.' + m) }; }) }
      ],
      onSubmit: function (v) {
        if (!v.name) return Promise.reject({ code: 'nameRequired' });
        var body = { name: v.name, folder: v.root, match: v.match };
        return (src ? api('PATCH', '/api/metadata/sources/' + src.id, body) : api('POST', '/api/metadata/sources', body)).then(function (r) {
          A().toast(t(src ? 'msrc.saved' : 'msrc.created'));
          providersCache = null; invalidate(); markStale(cache.series); markStale(cache.book);
          if (!cache.msrcCheck) cache.msrcCheck = {};
          refreshCurrent();
          // Show right away what it matches
          runCheck(r.source.id);
        });
      }
    });
  }
  function runCheck(id) {
    cache.msrcCheck = cache.msrcCheck || {};
    cache.msrcCheck[id] = { loading: true };
    A().renderPage();
    api('GET', '/api/metadata/sources/' + id + '/check').then(function (r) { cache.msrcCheck[id] = r; }, function (e) { cache.msrcCheck[id] = { error: e }; })
      .then(function () { if (A().parseRoute().name === 'metadata-sources') A().renderPage(); });
  }

  /* ================= PROCESSES (admins) ================= */
  var procTimer = null;
  function fmtBytes(b) { return b ? fmtSize(b) : '—'; }
  function fmtDuration(fromIso) {
    if (!fromIso) return '—';
    var s = Math.max(0, Math.floor((Date.now() - Date.parse(fromIso)) / 1000));
    var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
    return d ? d + 'd ' + h + 'h' : h ? h + 'h ' + m + 'm' : m ? m + 'm ' + (s % 60) + 's' : s + 's';
  }
  function fmtCpu(ms) { return ms == null ? '—' : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s'; }
  /* A process card is described as data and drawn by procCard:
   *   { id, icon, title, badge: { text, cls }, wide, parts: [html, …] }  (null/empty parts are skipped)
   * The helpers below make the usual parts. To show a new process, write a function that takes the
   * /api/processes answer and returns such a card (or null to hide it), and add it to PROC_SECTIONS. */
  function facts(rows) {
    rows = rows.filter(Boolean);
    return rows.length ? '<dl class="pref-list proc-facts">' + rows.map(function (r) {
      return '<dt>' + esc(t(r[0])) + '</dt><dd>' + r[1] + '</dd>';
    }).join('') + '</dl>' : '';
  }
  function procCard(c) {
    return '<section class="card proc-card' + (c.wide ? ' proc-card--wide' : '') + '" data-proc="' + esc(c.id) + '">' +
      '<div class="proc-card__head"><span class="lib-card__icon">' + icon(c.icon) + '</span>' +
        '<div><h2 class="card__title">' + esc(c.title) + '</h2>' +
        (c.badge ? '<span class="badge ' + (c.badge.cls || '') + '">' + esc(c.badge.text) + '</span>' : '') + '</div></div>' +
      (c.parts || []).filter(Boolean).join('') +
    '</section>';
  }
  var proc = {
    // A busy/idle badge
    busy: function (isBusy) { return { text: t(isBusy ? 'proc.busy' : 'proc.idle'), cls: isBusy ? 'badge--primary' : 'badge--ok' }; },
    // kind: '' | 'info' | 'error'; spin: a spinner in front
    notice: function (text, kind, spin) { return '<p class="notice' + (kind ? ' notice--' + kind : '') + '">' + (spin ? '<span class="spinner spinner--sm"></span>' : '') + esc(text) + '</p>'; },
    help: function (text, link) { return '<p class="field__help">' + esc(text || '') + (link ? (text ? ' ' : '') + '<a href="' + link.href + '">' + esc(link.text) + '</a>' : '') + '</p>'; },
    muted: function (text) { return '<p class="muted small">' + esc(text) + '</p>'; },
    sub: function (text) { return '<h3 class="proc-sub">' + esc(text) + '</h3>'; },
    // heads: column titles; rows: arrays of cell HTML, or { cells, cls } ; under: a full-width line below a row
    table: function (heads, rows) {
      return '<div class="table-wrap"><table class="table proc-workers"><thead><tr>' + heads.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') + '</tr></thead><tbody>' +
        rows.map(function (r) {
          var cells = Array.isArray(r) ? r : r.cells;
          return '<tr' + (r.cls ? ' class="' + r.cls + '"' : '') + '>' + cells.map(function (c) { return '<td>' + c + '</td>'; }).join('') + '</tr>' +
            (r.under ? '<tr class="proc-sub-row"><td></td><td colspan="' + (cells.length - 1) + '" class="muted small">' + esc(r.under) + '</td></tr>' : '');
        }).join('') + '</tbody></table></div>';
    },
    // { lib: data-lib, op, label, icon, primary, disabled }
    actions: function (buttons) {
      return '<div class="lib-card__actions">' + buttons.filter(Boolean).map(function (b) {
        return '<button class="btn ' + (b.primary ? 'btn--primary' : 'btn--outline') + ' btn--pill" data-lib="' + b.lib + '"' + (b.op ? ' data-op="' + b.op + '"' : '') + (b.disabled ? ' disabled' : '') + '>' + icon(b.icon) + esc(b.label) + '</button>';
      }).join('') + '</div>';
    }
  };
  function settingsLink() { return { href: '#server-settings', text: t('proc.changeInSettings') }; }
  var STATE_BADGE = { running: 'badge--ok', starting: 'badge--primary', stopped: '', crashed: 'badge--danger' };

  // The web server itself
  function procServer(p) {
    var srv = p.server, restarting = cache.serverRestarting;
    return {
      id: 'server', icon: 'memory', title: t('proc.server'),
      badge: { text: t(restarting ? 'proc.state.starting' : 'proc.state.running'), cls: restarting ? 'badge--primary' : 'badge--ok' },
      parts: [
        srv.restartNeeded ? proc.notice(t('proc.restartNeeded'), 'info') : '',
        facts([
          ['proc.pid', esc(srv.pid)], ['proc.uptime', esc(fmtDuration(srv.startedAt))],
          ['proc.memory', esc(fmtBytes(srv.rss))], ['proc.cpu', esc(fmtCpu(srv.cpuMs))],
          ['proc.node', esc(srv.node)], ['proc.platform', esc(srv.platform)]
        ]),
        proc.actions([{ lib: 'proc-server-restart', label: t('proc.serverRestart'), icon: 'sync', disabled: !srv.supervised || restarting }]),
        restarting ? proc.notice(t('proc.serverRestarting'), 'info', true) : !srv.supervised ? proc.help(t('proc.notSupervised')) : ''
      ]
    };
  }

  // Library scans: a service with worker processes, the scan in progress and the ones waiting
  function procScan(p) {
    var sc = p.scanService, cur = sc.current;
    var running = sc.state === 'running' || sc.state === 'starting', stopped = sc.state === 'stopped' || sc.state === 'crashed';
    return {
      id: 'scan', icon: 'sync', title: t('proc.scanService'),
      badge: { text: t('proc.state.' + sc.state), cls: STATE_BADGE[sc.state] || '' },
      parts: [
        sc.mode === 'inline' ? proc.notice(t('proc.mode.inline')) : '',
        sc.lastError && sc.state !== 'running' ? proc.notice(t('proc.lastError') + ': ' + sc.lastError, 'error') : '',
        facts([
          ['proc.uptime', esc(sc.state === 'running' ? fmtDuration(sc.startedAt) : '—')],
          sc.mode === 'process' ? ['proc.processes', esc(sc.processes)] : null,
          ['proc.concurrency', esc(sc.concurrency)],
          sc.mode === 'process' ? ['proc.priority', esc(t('proc.priorityLow'))] : null,
          ['proc.restarts', esc(sc.restarts)],
          sc.lastError && sc.state === 'running' ? ['proc.lastError', esc(sc.lastError)] : null
        ]),
        proc.help('', settingsLink()),
        // One row per worker process
        sc.workers.length ? proc.table([t('proc.pid'), t('proc.memory'), t('proc.cpu'), t('proc.status')], sc.workers.map(function (w) {
          var s2 = w.stats || {};
          return [esc(w.pid), esc(fmtBytes(s2.rss)), esc(fmtCpu(s2.cpuMs)), '<span class="badge' + (w.busy ? ' badge--primary' : '') + '">' + esc(t(w.busy ? 'proc.busy' : 'proc.idle')) + '</span>'];
        })) : sc.idle ? proc.muted(t('proc.onDemand')) : '',
        proc.sub(t('proc.current')),
        // (several libraries at once: one per scan process)
        (sc.running || (cur ? [cur] : [])).length ? (sc.running || [cur]).map(function (c) {
          return c.progress ? '<p class="proc-current"><strong>' + esc(c.name) + '</strong></p>' + scanProgressBar(c.progress, c)
            : '<p class="notice notice--info"><span class="spinner spinner--sm"></span><span><strong>' + esc(c.name) + '</strong> · ' + esc(scanModeLabel(c)) + ' · ' +
              esc(c.toAnalyze ? t('proc.progress', { seen: c.filesSeen || 0, analyzed: c.analyzed || 0, total: c.toAnalyze }) : t('manage.scanningNow', { seen: c.filesSeen || 0, analyzed: c.analyzed || 0 })) + '</span></p>';
        }).join('')
          : proc.muted(t('proc.idle')),
        proc.sub(t('proc.queue')),
        sc.queue.length ? '<ol class="proc-queue">' + sc.queue.map(function (q) { return '<li>' + esc(q.name) + ' <span class="muted small">(' + esc(scanModeLabel(q)) + ')</span></li>'; }).join('') + '</ol>'
          : proc.muted(t('proc.queueEmpty')),
        proc.actions([
          { lib: 'proc-scan', op: 'start', label: t('proc.start'), icon: 'play', primary: true, disabled: running },
          { lib: 'proc-scan', op: 'stop', label: t('proc.stop'), icon: 'stop', disabled: stopped },
          { lib: 'proc-scan', op: 'restart', label: t('proc.restart'), icon: 'sync', disabled: sc.mode === 'inline' }
        ]),
        proc.help(t('proc.stopHelp'))
      ]
    };
  }

  // Online metadata lookups (inside the web server, a few works at a time)
  function procMetadata(p) {
    var md = p.metadata;
    if (!md) return null;
    // current: a list of works; an older server sent one object or null
    var current = Array.isArray(md.current) ? md.current : md.current ? [md.current] : [];
    return {
      id: 'metadata', icon: 'download', title: t('meta.service'), badge: proc.busy(current.length > 0 || md.queue > 0),
      parts: [
        facts([
          ['proc.queue', esc(md.queue)],
          md.concurrency ? ['meta.atOnce', esc(md.concurrency)] : null,
          ['meta.doneCount', esc(md.done)],
          md.covers != null ? ['meta.coversDownloaded', esc(md.covers)] : null,
          md.lastError ? ['proc.lastError', esc(md.lastError)] : null
        ]),
        md.progress ? progressBar(md.progress, t('meta.batch'), t('progress.works', { done: md.progress.done, total: md.progress.total })) : '',
        current.length ? '<ul class="proc-list">' + current.map(function (c) {
          var what = c.step === 'covers' ? t('meta.stepCovers') : c.step === 'cover' ? t('meta.stepCover', { provider: providerName(c.provider || '') })
            : c.provider ? t('meta.stepSearching', { provider: providerName(c.provider) }) : '';
          return '<li><span class="spinner spinner--sm"></span><span><strong>' + esc(c.title) + '</strong>' + (what ? ' <span class="muted small">' + esc(what) + '</span>' : '') + '</span></li>';
        }).join('') + '</ul>' : '',
        proc.help(t('meta.serviceHelp'), settingsLink())
      ]
    };
  }

  // File jobs (renaming, deleting, merging): their own process, started for a job and closed after it
  function procFiles(p) {
    var rn = p.rename;
    if (!rn) return null;
    var rr = rn.running;
    var job = rr && (rn.jobs || []).filter(function (j) { return j.id === rr.jobId; })[0];
    return {
      id: 'files', icon: 'edit', title: t('proc.rename'), badge: proc.busy(Boolean(rr)),
      parts: [
        facts([
          rr && rr.pid ? ['proc.pid', esc(rr.pid)] : null,
          rr ? ['proc.status', esc(t('proc.renameProgress', { done: rr.done, total: rr.total }))] : null,
          rn.queued ? ['proc.queue', esc(rn.queued)] : null,
          !rr && rn.last ? ['proc.renameLast', esc(t('proc.renameLastValue', { files: rn.last.files, when: fmtDuration(rn.last.at) }))] : null
        ]),
        job ? renamePhaseHtml(job) : '',
        proc.help(t('proc.renameHelp'), { href: '#files', text: t('nav.files') })
      ]
    };
  }

  // External catalog crawls: each an independent process; a few at once, the others waiting
  function procCatalog(p) {
    var c = p.catalog;
    if (!c || !c.sources) return null;
    var crawls = c.crawls || [];
    var running = crawls.filter(function (j) { return j.status === 'running'; });
    return {
      id: 'catalog', icon: 'travel_explore', title: t('proc.catalog'), badge: proc.busy(running.length > 0),
      parts: [
        facts([
          ['proc.catalog.sources', esc(c.sources)],
          ['proc.catalog.atOnce', esc(c.maxCrawls)],
          c.concurrency ? ['proc.catalog.worksAtOnce', esc(c.concurrency)] : null,
          c.queued ? ['proc.queue', esc(c.queued)] : null
        ]),
        running.length ? running.map(function (j) {
          return '<p class="proc-current"><strong>' + esc(j.name) + '</strong>' + (j.pid ? ' <span class="muted small">' + esc(t('proc.pid')) + ' ' + esc(j.pid) + '</span>' : '') + '</p>' + crawlLine({ job: j });
        }).join('') : proc.muted(t('proc.catalog.none')),
        proc.help(t('proc.catalog.help'), { href: '#catalog/sources', text: t('cat.tabSources') })
      ]
    };
  }

  // Downloads: every run of a job is its own process (it works out what to download, then downloads it)
  function procDownloads(p) {
    var d = p.downloads;
    if (!d || !d.jobs) return null;
    var runs = d.runs || [];
    return {
      id: 'downloads', icon: 'download', title: t('nav.downloads'), badge: proc.busy(runs.length > 0),
      parts: [
        facts([
          ['proc.dl.jobs', esc(d.jobs)],
          ['proc.dl.atOnce', esc(d.maxRuns || 1)],
          d.queued ? ['proc.queue', esc(d.queue.map(function (q) { return q.name; }).join(', '))] : null,
          d.next ? ['proc.dl.next', esc(d.next.name + ' · ' + A().fmtDate(d.next.at))] : null
        ]),
        runs.length ? runs.map(function (r) {
          var bar = { percent: r.total ? Math.min(100, Math.floor(r.done / r.total * 100)) : null, etaMs: null, elapsedMs: r.startedAt ? Date.now() - Date.parse(r.startedAt) : 0 };
          return '<p class="proc-current"><strong>' + esc(r.name) + '</strong>' + (r.pid ? ' <span class="muted small">' + esc(t('proc.pid')) + ' ' + esc(r.pid) + '</span>' : '') + '</p>' +
            progressBar(bar, t(r.phase === 'planning' ? 'dl.planning' : r.full ? 'dl.runningFull' : 'dl.running'), r.phase === 'planning' ? '' : t('dl.runProgress', { done: r.done, total: r.total, ok: r.ok, failed: r.failed, locked: r.locked }));
        }).join('') : proc.muted(t('proc.dl.none')),
        proc.help(t('proc.dl.help'), { href: '#downloads', text: t('nav.downloads') })
      ]
    };
  }
  // The caches, each its own process (started when needed, closed after a long idle time)
  var CACHE_ORDER =['pages', 'covers', 'works', 'search', 'catworks', 'catthumbs'];
  // The catalog thumbnails cache: what it keeps on disk, and the covers it's fetching ahead
  function catThumbsNote(s) {
    var out = [];
    if (s.disk) out.push(t('proc.cache.disk', { files: s.disk.files, size: fmtBytes(s.disk.bytes || 0), max: fmtBytes(s.disk.maxBytes) }));
    if (s.kept && s.kept.files) out.push(t('proc.cache.catKept', { files: s.kept.files, size: fmtBytes(s.kept.bytes || 0) }));
    var w = s.warm;
    if (w && w.running) out.push(t('proc.cache.catWarmRunning', { done: w.done, total: w.total, added: w.added, perMin: w.perMin }));
    else if (w && w.finishedAt) out.push(t('proc.cache.catWarmDone', { total: w.total, added: w.added, failed: w.failed }));
    if (s.fetched || s.failed) out.push(t('proc.cache.catFetched', { fetched: s.fetched || 0, failed: s.failed || 0 }));
    return out.join(' · ');
  }
  function procCaches(p) {
    var caches = (p.caches || []).slice().sort(function (a, b) { return CACHE_ORDER.indexOf(a.kind) - CACHE_ORDER.indexOf(b.kind); });
    if (!caches.length) return null;
    var row = function (c) {
      var s = c.stats || {}, open = c.pid || c.mode === 'inline';
      var size = s.maxBytes && c.kind !== 'search' ? t('proc.cache.size', { size: s.bytes ? fmtBytes(s.bytes) : '0 MB', max: fmtBytes(s.maxBytes) }) : '';
      var under = c.kind === 'search' && s.docs != null ? t('proc.cache.searchDocs', { docs: s.docs, tags: (s.terms || {}).tag || 0, people: (s.terms || {}).person || 0 })
        : c.kind === 'covers' && s.warm && (s.warm.running || s.warm.finishedAt) ? (s.warm.running ? t('proc.media.warmRunning', { done: s.warm.done, total: s.warm.total }) : t('proc.media.warmDone', { total: s.warm.total, added: s.warm.added }))
        : c.kind === 'catthumbs' && (c.pid || c.mode === 'inline') ? catThumbsNote(s) : '';
      // (caches kept on disk: what was taken back at start, and the last save)
      var sn = s.snapshot;
      if (sn && (c.pid || c.mode === 'inline')) {
        var parts = [];
        if (sn.restored) parts.push(t('proc.cache.snapRestored', { count: sn.restored }));
        else if (sn.skipped) parts.push(t('proc.cache.snapSkipped'));
        if (sn.savedAt) parts.push(t('proc.cache.snapSaved', { count: sn.saved, size: fmtBytes(sn.bytes || 0), time: A().fmtDate(sn.savedAt) }));
        if (parts.length) under = (under ? under + ' · ' : '') + parts.join(' · ');
      }
      return {
        cells: [
          '<strong>' + esc(t('proc.cache.' + c.kind)) + '</strong>',
          c.pid ? esc(c.pid) : '<span class="muted">' + esc(t(c.mode === 'inline' ? 'proc.cache.inline' : 'proc.cache.closed')) + '</span>',
          // (what it's doing besides answering — search index size, covers read ahead — in the same row)
          esc(open ? t('proc.cache.entries', { count: s.entries || 0 }) + (size ? ' · ' + size : '') : '—') + (under ? '<span class="proc-cell-note">' + esc(under) + '</span>' : ''),
          // (catalog thumbnails: the covers asked for, from memory or disk vs from the site — not the ones read ahead)
          esc(open ? (c.kind === 'catthumbs' ? t('proc.cache.answers', { hits: (s.memoryHits || 0) + (s.diskHits || 0), misses: Math.max(0, (s.requests || 0) - (s.memoryHits || 0) - (s.diskHits || 0)) })
            : t('proc.cache.answers', { hits: s.hits || 0, misses: s.misses || 0 })) : t('proc.cache.requests', { count: c.requests })),
          esc(s.rss ? fmtBytes(s.rss) : '—')
        ]
      };
    };
    return {
      // (its own row, as wide as the page: six caches side by side in one table)
      id: 'caches', icon: 'collections', title: t('proc.caches'), wide: true,
      badge: { text: t('proc.cache.running', { count: caches.filter(function (c) { return c.pid; }).length, total: caches.length }), cls: 'badge--ok' },
      parts: [
        proc.table([t('proc.cache.name'), t('proc.pid'), t('proc.cache.content'), t('proc.cache.answered'), t('proc.memory')], caches.map(row)),
        caches.filter(function (c) { return c.lastError; }).map(function (c) { return '<p class="notice notice--error small">' + esc(c.lastError) + '</p>'; }).join(''),
        proc.help(t('proc.cache.help') + ' ' + t('proc.cache.helpCatalog') + ' ' + t('proc.cache.helpDisk'))
      ]
    };
  }

  // Every process running now, one row each (the server, scan workers, caches, crawls, download runs…): what it is,
  // what it works on, its pid, how long it's been up, memory and CPU; a row links to where it's managed
  function procAll(p) {
    var all = p.all;
    if (!all || !all.length) return null;
    var name = function (r) {
      if (r.kind === 'cache') return t('proc.cache.' + r.name);
      return r.name || '';
    };
    return {
      id: 'all', icon: 'list', title: t('proc.all.title'), wide: true,
      badge: { text: t('proc.all.count', { count: all.length }), cls: 'badge--ok' },
      parts: [
        proc.table([t('proc.all.what'), t('proc.all.for'), t('proc.pid'), t('proc.uptime'), t('proc.memory'), t('proc.cpu'), t('proc.status')], all.map(function (r) {
          var what = esc(t('proc.all.kind.' + r.kind));
          return [
            '<strong>' + (r.link ? '<a href="' + esc(r.link) + '">' + what + '</a>' : what) + '</strong>',
            esc(name(r)) || '<span class="muted">—</span>',
            esc(r.pid || '—'),
            esc(r.startedAt ? fmtDuration(r.startedAt) : '—'),
            esc(r.rss != null ? fmtBytes(r.rss) : '—'),
            esc(r.cpuMs != null ? fmtCpu(r.cpuMs) : '—'),
            r.busy == null ? '<span class="muted">—</span>' : '<span class="badge' + (r.busy ? ' badge--primary' : '') + '">' + esc(t(r.busy ? 'proc.busy' : 'proc.idle')) + '</span>'
          ];
        })),
        proc.help(t('proc.all.help'), { href: '#processes/tasks', text: t('proc.tabTasks') })
      ]
    };
  }

  // The Processes page, in this order
  var PROC_SECTIONS = [procAll, procServer, procScan, procMetadata, procFiles, procCatalog, procDownloads, procCaches];

  var processes = {
    title: function () { return t('nav.processes'); },
    render: function (route) {
      var p = cache.processes;
      var running = p && p.tasks ? p.tasks.running : 0;
      if (route && route.param === 'tasks') {
        var td = tasksState().data;
        return '<h1 class="page-title">' + esc(t('nav.processes')) + '</h1>' + procTabs('tasks', td ? td.running.length : running) + tasksTab(p);
      }
      var head = '<h1 class="page-title">' + esc(t('nav.processes')) + '</h1>' + procTabs('overview', running) + '<p class="page-lead">' + esc(t('proc.intro')) + '</p>';
      if (!p) return head + spinner;
      if (p.error) return head + errorBanner(p.error);
      return head + '<div class="cards proc-cards">' + PROC_SECTIONS.map(function (section) {
        var card;
        // One card failing to draw (an older server's answer, say) doesn't take the page with it
        try { card = section(p); } catch (e) { console.error('[processes]', e); return ''; }
        return card ? procCard(card) : '';
      }).join('') + '</div>';
    },
    mount: function (el, route) {
      if (!route || route.param !== 'tasks') return;
      scrollTaskOutputs();
      if (tasksBound) return; // (bound once: the tab is drawn again every 2 seconds)
      tasksBound = true;
      document.addEventListener('change', function (e) { if (e.target.hasAttribute && e.target.hasAttribute('data-task-follow')) { tasksState().follow = e.target.checked; scrollTaskOutputs(); } });
    },
    enter: function (route) {
      clearTimeout(procTimer);
      if (route.param === 'tasks') {
        // Live: every 2 seconds while the tab is open
        return loadTasks().then(function () {
          if (location.hash !== route.hash) return;
          A().renderPage();
          procTimer = Store.later(function () { if (location.hash === route.hash) processes.enter(route); }, 2000);
        });
      }
      load(route.hash, function () {
        return api('GET', '/api/processes').then(function (r) {
          cache.processes = r;
          A().setRestartNeeded(r.server.restartNeeded);
        }, function (e) {
          // An older server answers "not found" for this page's API: it needs a restart to load the new code
          if (e && e.status === 404) e = { code: 'unknownEndpoint', status: 404 };
          cache.processes = { error: e };
          throw e;
        });
      }).then(function () {
        // Live view: refresh every 2 seconds while the page is open
        procTimer = Store.later(function () { if (location.hash === route.hash) processes.enter(route); }, 2000);
      });
    }
  };

  /* ================= TASKS (Processes → Tasks) and LOGS (admins) ================= */
  // Everything long-running as one list: running tasks with their progress and live output (the end of their
  // log file), and the ones that ended lately. Each task's log is on the Logs page.
  function procTabs(active, running) {
    var tab = function (id, href, ic, label) {
      return '<a class="tab' + (active === id ? ' is-active' : '') + '" href="' + href + '"' + (active === id ? ' aria-current="page"' : '') + '>' + icon(ic) + esc(label) + '</a>';
    };
    return '<nav class="tabs files-tabs" aria-label="' + esc(t('nav.processes')) + '">' +
      tab('overview', '#processes', 'memory', t('proc.tabOverview')) +
      tab('tasks', '#processes/tasks', 'list', running ? t('proc.tabTasksN', { count: running }) : t('proc.tabTasks')) +
      tab('requests', '#requests', 'lan', t('req.tab')) +
      tab('logs', '#logs', 'description', t('nav.logs')) + '</nav>';
  }
  var TASK_ICON = { scan: 'sync', metadata: 'dataset', files: 'folder_open', crawl: 'travel_explore', download: 'download', covers: 'collections', compare: 'menu_book', merge: 'travel_explore', upkeep: 'sync', other: 'memory' };
  var TASK_BADGE = { running: 'badge--primary', done: 'badge--ok', failed: 'badge--danger', stopped: '' };
  function tasksState() { if (!cache.tasks) cache.tasks = { data: null, error: null, open: {}, output: {}, follow: true }; return cache.tasks; }
  function fmtSpan(ms) { return ms == null ? '—' : fmtTime(Math.max(0, ms)); }
  function taskProgressHtml(tk) {
    var p = tk.progress || {};
    var bar = { percent: p.percent != null ? p.percent : null, etaMs: p.etaMs != null ? p.etaMs : null, elapsedMs: Date.now() - Date.parse(tk.startedAt) };
    var detail = p.total ? t('proc.task.doneOf', { done: p.done || 0, total: p.total }) : p.done ? t('proc.task.done', { count: p.done }) : '';
    if (p.detail) detail += (detail ? ' · ' : '') + p.detail;
    if (p.errors) detail += (detail ? ' · ' : '') + t('proc.task.errors', { count: p.errors });
    var phase = p.phase ? (t('proc.task.phase.' + p.phase) !== 'proc.task.phase.' + p.phase ? t('proc.task.phase.' + p.phase) : p.phase) : t('proc.task.working');
    return progressBar(bar, phase, detail) + requestsLine(p.requestsNow);
  }
  function taskOutputHtml(tk, st) {
    var out = st.output[tk.id];
    if (!st.open[tk.id]) return '';
    return '<div class="task-console">' +
      '<div class="task-console__bar"><span class="small muted">' + esc(t('proc.task.output', { name: tk.log })) + '</span>' +
        '<label class="checkbox small"><input type="checkbox" data-task-follow' + (st.follow ? ' checked' : '') + ' /><span>' + esc(t('proc.task.follow')) + '</span></label></div>' +
      '<pre class="task-console__text" id="task-out-' + esc(tk.id) + '" tabindex="0">' + esc(out ? out.join('\n') : t('common.loading')) + '</pre></div>';
  }
  function tasksTab(p) {
    var st = tasksState(), d = st.data;
    if (st.error) return errorBanner(st.error);
    if (!d) return spinner;
    var running = d.running.length ? d.running.map(function (tk) {
      return '<section class="card card--wide task-card" data-task="' + esc(tk.id) + '">' +
        '<div class="proc-card__head"><span class="lib-card__icon">' + icon(TASK_ICON[tk.kind] || 'memory') + '</span>' +
          '<div><h2 class="card__title">' + esc(tk.title) + '</h2><span class="badge ' + TASK_BADGE.running + '">' + esc(t('proc.task.kind.' + tk.kind)) + '</span></div></div>' +
        taskProgressHtml(tk) +
        '<div class="lib-card__actions">' +
          '<button class="btn btn--outline btn--pill" data-lib="task-output" data-id="' + esc(tk.id) + '" aria-expanded="' + (st.open[tk.id] ? 'true' : 'false') + '">' + icon('terminal') + esc(t(st.open[tk.id] ? 'proc.task.hideOutput' : 'proc.task.showOutput')) + '</button>' +
          (tk.canStop ? '<button class="btn btn--outline btn--pill" data-lib="task-stop" data-id="' + esc(tk.id) + '">' + icon('stop') + esc(t('proc.stop')) + '</button>' : '') +
          '<a class="btn btn--text" href="#logs?name=' + encodeURIComponent(tk.log) + '">' + esc(t('proc.task.openLog')) + '</a>' +
        '</div>' + taskOutputHtml(tk, st) +
      '</section>';
    }).join('') : '<p class="muted">' + esc(t('proc.task.none')) + '</p>';
    var recent = d.recent.length ? '<div class="table-wrap"><table class="table task-table"><thead><tr><th>' + esc(t('proc.status')) + '</th><th>' + esc(t('proc.task.what')) + '</th><th>' + esc(t('proc.task.started')) + '</th><th>' + esc(t('proc.task.took')) + '</th><th></th></tr></thead><tbody>' +
      d.recent.map(function (tk) {
        return '<tr><td><span class="badge ' + (TASK_BADGE[tk.status] || '') + '">' + esc(t('proc.task.status.' + tk.status)) + '</span></td>' +
          '<td><strong>' + esc(tk.title) + '</strong>' + (tk.summary ? '<div class="muted small">' + esc(tk.summary) + '</div>' : '') + '</td>' +
          '<td class="small">' + esc(A().fmtDate(tk.startedAt)) + '</td><td class="small">' + esc(fmtSpan(Date.parse(tk.finishedAt) - Date.parse(tk.startedAt))) + '</td>' +
          '<td><a class="btn btn--text btn--small" href="#logs?name=' + encodeURIComponent(tk.log) + '">' + esc(t('proc.task.openLog')) + '</a></td></tr>';
      }).join('') + '</tbody></table></div>' : '<p class="muted small">' + esc(t('proc.task.noneRecent')) + '</p>';
    return '<h2 class="section-title">' + esc(t('proc.task.running', { count: d.running.length })) + '</h2>' + running +
      '<h2 class="section-title">' + esc(t('proc.task.recent')) + '</h2>' + recent +
      '<p class="field__help">' + esc(t('proc.task.help', { days: d.retentionDays })) + ' <a href="#server-settings">' + esc(t('proc.changeInSettings')) + '</a></p>';
  }
  function loadTasks() {
    var st = tasksState();
    return api('GET', '/api/tasks').then(function (r) {
      st.data = r; st.error = null;
      // The output of the tasks whose output is shown
      var ids = r.running.map(function (x) { return x.id; }).filter(function (id) { return st.open[id]; });
      return Promise.all(ids.map(function (id) {
        return api('GET', '/api/tasks/' + encodeURIComponent(id) + '?lines=300').then(function (x) { st.output[id] = x.task.lines; }, function () {});
      }));
    }, function (e) { st.error = e; });
  }
  // Follows a background task until it ends (checked every 2 seconds), then done(task). A failed check (the
  // network, a busy server) is tried again for a while; a task the server no longer knows (restarted) ends it
  function followTask(id, done) {
    var misses = 0;
    var check = function () {
      api('GET', '/api/tasks/' + encodeURIComponent(id) + '?lines=10').then(function (r) {
        misses = 0;
        if (r.task.status === 'running') Store.later(check, 2000); else done(r.task);
      }, function (e) {
        if (e && e.status === 404) return done({ status: 'failed' });
        if (++misses < 30) Store.later(check, 4000);
      });
    };
    setTimeout(check, 1500);
  }
  // After drawing: the shown outputs scrolled to their end (while following)
  function scrollTaskOutputs() {
    if (!tasksState().follow) return;
    Array.prototype.forEach.call(document.querySelectorAll('.task-console__text'), function (pre) { pre.scrollTop = pre.scrollHeight; });
  }

  // Logs page: every task's log file (kept Server settings → logRetentionDays days), shown or downloaded
  function logsState() { if (!cache.logs) cache.logs = { data: null, error: null, kind: '', q: '', view: null }; return cache.logs; }
  function fmtLogSize(n) { return n < 1024 ? n + ' B' : fmtSize(n); }
  function logsList(st) {
    var d = st.data;
    var head = '<div class="toolbar"><label class="search-field">' + icon('search') + '<input type="search" id="logs-q" placeholder="' + esc(t('logs.search')) + '" value="' + esc(st.q) + '" aria-label="' + esc(t('logs.search')) + '" /></label><div class="toolbar__group">' +
      '<select class="select select--compact" id="logs-kind" aria-label="' + esc(t('logs.kind')) + '"><option value="">' + esc(t('logs.allKinds')) + '</option>' +
        ((d && d.kinds) || []).map(function (k) { return '<option value="' + k + '"' + (k === st.kind ? ' selected' : '') + '>' + esc(t('proc.task.kind.' + k)) + '</option>'; }).join('') + '</select>' +
      '</div></div>';
    if (st.error) return head + errorBanner(st.error);
    if (!d) return head + spinner;
    if (!d.logs.length) return head + emptyState('description', t('logs.noneTitle'), t('logs.none'));
    return head + '<div class="table-wrap"><table class="table logs-table"><thead><tr><th>' + esc(t('logs.when')) + '</th><th>' + esc(t('logs.kind')) + '</th><th>' + esc(t('proc.task.what')) + '</th><th>' + esc(t('logs.size')) + '</th><th></th></tr></thead><tbody>' +
      d.logs.map(function (l) {
        return '<tr><td class="small">' + esc(A().fmtDate(l.at)) + '</td><td><span class="badge">' + esc(t('proc.task.kind.' + l.kind)) + '</span>' + (l.running ? ' <span class="badge badge--primary">' + esc(t('proc.task.status.running')) + '</span>' : '') + '</td>' +
          '<td><a href="#logs?name=' + encodeURIComponent(l.name) + '">' + esc(l.title || l.name) + '</a></td><td class="small">' + esc(fmtLogSize(l.size)) + '</td>' +
          '<td class="logs-actions"><a class="btn btn--text btn--small" href="/api/logs/' + encodeURIComponent(l.name) + '?download=1" download="' + esc(l.name) + '">' + icon('download') + esc(t('logs.download')) + '</a>' +
            (l.running ? '' : '<button class="btn btn--text btn--small btn--danger" data-lib="log-delete" data-id="' + esc(l.name) + '">' + esc(t('common.delete')) + '</button>') + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }
  function logView(st, name) {
    var v = st.view && st.view.name === name ? st.view : null;
    var item = st.data && st.data.logs.filter(function (l) { return l.name === name; })[0];
    return '<p><a class="back-link" href="#logs">' + icon('arrow_back') + esc(t('logs.back')) + '</a></p>' +
      '<section class="card card--wide"><div class="proc-card__head"><span class="lib-card__icon">' + icon('description') + '</span><div><h2 class="card__title">' + esc((item && item.title) || name) + '</h2>' +
        '<span class="muted small">' + esc(name) + (v ? ' · ' + fmtLogSize(v.size) : '') + '</span></div></div>' +
        '<div class="lib-card__actions"><a class="btn btn--primary btn--pill" href="/api/logs/' + encodeURIComponent(name) + '?download=1" download="' + esc(name) + '">' + icon('download') + esc(t('logs.download')) + '</a></div>' +
        (v && v.error ? errorBanner(v.error) : '<pre class="task-console__text task-console__text--tall" tabindex="0">' + esc(v ? v.lines.join('\n') : t('common.loading')) + '</pre>') +
        (v && v.lines.length >= 2000 ? '<p class="muted small">' + esc(t('logs.lastLines', { count: 2000 })) + '</p>' : '') +
      '</section>';
  }
  var logsPage = {
    title: function () { return t('nav.logs'); },
    render: function (route) {
      var st = logsState(), name = route.query.get('name');
      var head = '<h1 class="page-title">' + esc(t('nav.processes')) + '</h1>' + procTabs('logs', 0) +
        '<p class="page-lead">' + esc(t('logs.intro', { days: (st.data && st.data.retentionDays) || 30 })) + ' <a href="#server-settings">' + esc(t('proc.changeInSettings')) + '</a></p>';
      return head + (name ? logView(st, name) : logsList(st));
    },
    mount: function (el) {
      var st = logsState();
      var q = $('#logs-q', el), kind = $('#logs-kind', el), timer;
      if (q) q.addEventListener('input', function () { st.q = q.value; st.focusQ = true; clearTimeout(timer); timer = setTimeout(function () { logsPage.enter(A().parseRoute()); }, 250); });
      if (q && st.focusQ) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); st.focusQ = false; } // (typing goes on after the list is redrawn)
      if (kind) kind.addEventListener('change', function () { st.kind = kind.value; logsPage.enter(A().parseRoute()); });
      var pre = $('.task-console__text--tall', el);
      if (pre && st.view && st.view.follow !== false) pre.scrollTop = pre.scrollHeight;
    },
    enter: function (route) {
      var st = logsState(), name = route.query.get('name');
      clearTimeout(st.timer);
      var list = api('GET', '/api/logs?' + Store.qs({ kind: st.kind || undefined, q: st.q || undefined })).then(function (r) { st.data = r; st.error = null; }, function (e) { st.error = e; });
      var view = name ? api('GET', '/api/logs/' + encodeURIComponent(name) + '?lines=2000').then(function (r) { st.view = { name: name, lines: r.lines, size: r.size }; }, function (e) { st.view = { name: name, lines: [], error: e }; }) : null;
      return Promise.all([list, view]).then(function () {
        if (A().parseRoute().name !== 'logs') return;
        A().renderPage();
        // A log still being written: shown live
        var item = name && st.data && st.data.logs.filter(function (l) { return l.name === name; })[0];
        if (item && item.running) st.timer = Store.later(function () { if (location.hash === route.hash) logsPage.enter(route); }, 2000);
      });
    }
  };

  /* ================= REQUESTS (Processes → Requests, admins) ================= */
  // Every request made to the server by any user (kept in the server's memory), newest first; a request's page shows
  // its steps as a timeline (what the server did, when, how long, its own time), and "By route" the totals per route
  // with the steps that take their time — what to look at to make the server quicker.
  function reqState() {
    if (!cache.requests) cache.requests = { f: { q: '', user: '', kind: '', status: '', min: '', sort: 'recent', route: '' }, grouped: true, data: null, error: null, older: [], routes: null, routeSort: 'total', open: {}, live: true, hideSmall: true, detail: null, page: null, timer: null };
    return cache.requests;
  }
  function reqMs(ms) {
    if (ms == null) return '—';
    if (ms < 1) return (Math.round(ms * 100) / 100) + ' ms';
    if (ms < 1000) return Math.round(ms) + ' ms';
    if (ms < 60000) return (Math.round(ms / 10) / 100) + ' s';
    return fmtTime(ms);
  }
  var REQ_STATUS = { 2: 'badge--ok', 3: '', 4: 'badge--warn', 5: 'badge--danger' };
  function reqStatusBadge(r) {
    if (r.running) return '<span class="badge badge--primary">' + esc(t('req.running')) + '</span>';
    if (r.aborted) return '<span class="badge badge--danger">' + esc(t('req.aborted')) + '</span>';
    return '<span class="badge ' + (REQ_STATUS[String(r.status)[0]] || '') + '">' + esc(r.status) + '</span>';
  }
  // (how slow, at a glance: green under 100 ms, amber under 1 s, red above)
  function reqSpeed(ms) { return ms >= 1000 ? 'req-slow' : ms >= 100 ? 'req-mid' : 'req-fast'; }
  function reqTabs(view) {
    var tab = function (id, href, label) { return '<a class="tab' + (view === id ? ' is-active' : '') + '" href="' + href + '"' + (view === id ? ' aria-current="page"' : '') + '>' + esc(label) + '</a>'; };
    return '<nav class="tabs files-tabs req-views" aria-label="' + esc(t('req.tab')) + '">' + tab('list', '#requests', t('req.viewRequests')) + tab('routes', '#requests?view=routes', t('req.viewRoutes')) + '</nav>';
  }
  function reqToolbar(st, d, routes) {
    var opt = function (v, label, cur) { return '<option value="' + esc(v) + '"' + (String(v) === String(cur) ? ' selected' : '') + '>' + esc(label) + '</option>'; };
    var f = st.f;
    var live = '<label class="checkbox small"><input type="checkbox" id="req-live"' + (st.live ? ' checked' : '') + ' /><span>' + esc(t('req.live')) + '</span></label>';
    var actions = '<button class="btn btn--outline btn--small" data-lib="req-recording" data-id="' + (d && d.recording ? 'off' : 'on') + '">' + icon(d && d.recording ? 'stop' : 'play') + esc(t(d && d.recording ? 'req.pause' : 'req.resume')) + '</button>' +
      '<button class="btn btn--text btn--small btn--danger" data-lib="req-clear">' + esc(t('req.clear')) + '</button>';
    if (routes) {
      return '<div class="toolbar"><div class="toolbar__group"><select class="select select--compact" id="req-route-sort" aria-label="' + esc(t('req.sortBy')) + '">' +
        ['total', 'avg', 'max', 'count', 'errors'].map(function (k) { return opt(k, t('req.routes.sort.' + k), st.routeSort); }).join('') + '</select>' +
        '<select class="select select--compact" id="req-kind" aria-label="' + esc(t('req.kind')) + '">' + opt('', t('req.allKinds'), f.kind) + opt('api', t('req.kind.api'), f.kind) + opt('static', t('req.kind.static'), f.kind) + '</select></div>' +
        '<div class="toolbar__group">' + live + actions + '</div></div>';
    }
    return '<div class="toolbar req-toolbar"><label class="search-field">' + icon('search') + '<input type="search" id="req-q" placeholder="' + esc(t('req.search')) + '" value="' + esc(f.q) + '" aria-label="' + esc(t('req.search')) + '" /></label>' +
      '<div class="toolbar__group">' +
        '<select class="select select--compact" id="req-user" aria-label="' + esc(t('req.col.user')) + '">' + opt('', t('req.allUsers'), f.user) + opt('-', t('req.signedOut'), f.user) +
          ((d && d.users) || []).concat(f.user && f.user !== '-' && d && d.users.indexOf(f.user) === -1 ? [f.user] : []).map(function (u) { return opt(u, u, f.user); }).join('') + '</select>' +
        '<select class="select select--compact" id="req-kind" aria-label="' + esc(t('req.kind')) + '">' + opt('', t('req.allKinds'), f.kind) + opt('api', t('req.kind.api'), f.kind) + opt('static', t('req.kind.static'), f.kind) + '</select>' +
        '<select class="select select--compact" id="req-status" aria-label="' + esc(t('req.col.answer')) + '">' + opt('', t('req.anyStatus'), f.status) +
          ['2', '3', '4', '5', 'error'].map(function (s) { return opt(s, t('req.status.' + s), f.status); }).join('') + '</select>' +
        '<select class="select select--compact" id="req-min" aria-label="' + esc(t('req.col.time')) + '">' + opt('', t('req.anyTime'), f.min) +
          [10, 100, 500, 1000, 5000].map(function (ms) { return opt(ms, t('req.atLeast', { ms: reqMs(ms) }), f.min); }).join('') + '</select>' +
        '<select class="select select--compact" id="req-sort" aria-label="' + esc(t('req.sortBy')) + '">' + opt('recent', t('req.sortRecent'), f.sort) + opt('slowest', t(st.grouped ? 'req.sortBusiest' : 'req.sortSlowest'), f.sort) + '</select>' +
      '</div><div class="toolbar__group"><label class="checkbox small"><input type="checkbox" id="req-grouped"' + (st.grouped ? ' checked' : '') + ' /><span>' + esc(t('req.grouped')) + '</span></label>' + live + actions + '</div></div>';
  }
  function reqStats(d) {
    var s = d.stats;
    return '<div class="req-stats">' +
      '<p class="small">' + esc(t('req.stats', { kept: s.kept, size: d.size, inFlight: s.inFlight, avg: reqMs(s.avgMs), p95: reqMs(s.p95Ms), max: reqMs(s.maxMs), errors: s.errors })) + '</p>' +
      '<p class="small' + (s.lag.maxMs >= 200 ? ' req-lag--high' : '') + '">' + esc(t('req.lag', { mean: reqMs(s.lag.meanMs), p99: reqMs(s.lag.p99Ms), max: reqMs(s.lag.maxMs) })) +
        ' <span class="muted">' + esc(t('req.lagHelp')) + '</span></p>' +
      (d.recording ? '' : '<p class="notice">' + esc(t('req.paused')) + '</p>') + '</div>';
  }
  function reqRows(items) {
    var top = items.reduce(function (m, r) { return Math.max(m, r.ms || 0); }, 1);
    return items.map(function (r) {
      return '<tr class="req-row" data-href="#requests?id=' + r.id + '"><td class="small nowrap">' + esc(A().fmtDate(r.at)) + '</td>' +
        '<td class="small">' + (r.user ? esc(r.user) : '<span class="muted">' + esc(t('req.signedOut')) + '</span>') + '</td>' +
        '<td class="req-path"><a href="#requests?id=' + r.id + '"><span class="req-method">' + esc(r.method) + '</span> ' + esc(r.path) + '</a>' +
          (r.query ? '<div class="muted small req-query">?' + esc(r.query) + '</div>' : '') + (r.error ? '<div class="small req-error">' + esc(r.error) + '</div>' : '') + '</td>' +
        '<td>' + reqStatusBadge(r) + '</td>' +
        '<td class="req-time ' + reqSpeed(r.ms) + '"><span class="req-time__bar" style="width:' + Math.max(2, Math.round((r.ms / top) * 100)) + '%"></span><span class="req-time__n">' + esc(reqMs(r.ms)) + '</span></td>' +
        '<td class="small nowrap">' + esc(reqMs(r.ttfbMs)) + '</td><td class="small nowrap">' + esc(fmtLogSize(r.bytes)) + '</td><td class="small">' + r.steps + '</td></tr>';
    }).join('');
  }
  // A page view's name: its address in the app, else what it was (loading the app; requests no page made)
  function reqPageLabel(g) {
    if (g.page) return g.page === '#' ? t('req.group.home') : g.page;
    return t(g.kind === 'load' ? 'req.group.load' : 'req.group.other');
  }
  function reqGroupRows(items) {
    var top = items.reduce(function (m, g) { return Math.max(m, g.busyMs || 0); }, 1);
    return items.map(function (g) {
      return '<tr class="req-row" data-href="#requests?page=' + g.id + '"><td class="small nowrap">' + esc(A().fmtDate(g.at)) + '</td>' +
        '<td class="small">' + (g.user ? esc(g.user) : '<span class="muted">' + esc(t('req.signedOut')) + '</span>') + '</td>' +
        '<td class="req-path"><a href="#requests?page=' + g.id + '">' + esc(reqPageLabel(g)) + '</a>' +
          (g.kind === 'load' && g.page ? ' <span class="badge">' + esc(t('req.group.load')) + '</span>' : '') +
          (g.running ? ' <span class="badge badge--primary">' + esc(t('req.running')) + '</span>' : '') +
          (!g.page && g.first ? '<div class="muted small">' + esc(g.first) + '</div>' : '') + '</td>' +
        '<td class="small">' + g.count + (g.more ? '+' : '') + '</td>' +
        '<td class="req-time ' + reqSpeed(g.busyMs) + '"><span class="req-time__bar" style="width:' + Math.max(2, Math.round((g.busyMs / top) * 100)) + '%"></span><span class="req-time__n">' + esc(reqMs(g.busyMs)) + '</span></td>' +
        '<td class="small nowrap">' + esc(reqMs(g.spanMs)) + '</td>' +
        '<td class="small nowrap">' + (g.slowest ? '<a href="#requests?id=' + g.slowest.id + '" title="' + esc(g.slowest.method + ' ' + g.slowest.path) + '">' + esc(reqMs(g.slowest.ms)) + '</a>' : '—') + '</td>' +
        '<td class="small nowrap">' + esc(fmtLogSize(g.bytes)) + '</td>' +
        '<td class="small">' + (g.errors ? '<span class="req-error">' + g.errors + '</span>' : '0') + '</td></tr>';
    }).join('');
  }
  // A page view: its requests on one timeline (from its first request), each opening its own steps
  function reqPageView(st, id) {
    var back = '<p><a class="back-link" href="#requests">' + icon('arrow_back') + esc(t('req.back')) + '</a></p>';
    var pv = st.page && st.page.id === id ? st.page : null;
    if (!pv || (!pv.data && !pv.error)) return back + spinner;
    if (pv.error) return back + (pv.error.status === 404 ? emptyState('lan', t('req.noneTitle'), t('req.pageGone')) : errorBanner(pv.error));
    var g = pv.data, total = Math.max(g.spanMs, 0.01);
    var fact = function (label, value) { return '<div class="req-fact"><dt>' + esc(label) + '</dt><dd>' + value + '</dd></div>'; };
    var rows = g.requests.map(function (r) {
      var left = (r.start / total) * 100, width = Math.max(0.4, (r.ms / total) * 100);
      return '<tr class="req-row" data-href="#requests?id=' + r.id + '"><td class="req-path"><a href="#requests?id=' + r.id + '"><span class="req-method">' + esc(r.method) + '</span> ' + esc(r.path) + '</a>' +
          (r.query ? '<div class="muted small req-query">?' + esc(r.query) + '</div>' : '') + '</td>' +
        '<td>' + reqStatusBadge(r) + '</td>' +
        '<td class="req-step__track"><span class="req-step__bar ' + reqSpeed(r.ms) + '" style="left:' + left.toFixed(2) + '%;width:' + Math.min(100 - left, width).toFixed(2) + '%" title="' + esc(reqMs(r.start) + ' → ' + reqMs(r.start + r.ms)) + '"></span></td>' +
        '<td class="small nowrap req-num">' + esc(reqMs(r.start)) + '</td>' +
        '<td class="small nowrap req-num ' + reqSpeed(r.ms) + '">' + esc(reqMs(r.ms)) + '</td><td class="small nowrap">' + esc(fmtLogSize(r.bytes)) + '</td></tr>';
    }).join('');
    return back +
      '<section class="card card--wide"><h2 class="card__title req-title">' + esc(reqPageLabel(g)) + '</h2>' +
        '<dl class="req-facts">' +
          fact(t('req.col.user'), g.user ? esc(g.user) : esc(t('req.signedOut'))) +
          fact(t('req.detail.when'), esc(A().fmtDate(g.at))) +
          fact(t('req.col.count'), esc(String(g.count)) + (g.more ? ' ' + esc(t('req.group.more', { count: g.more })) : '')) +
          fact(t('req.col.busy'), '<strong class="' + reqSpeed(g.busyMs) + '">' + esc(reqMs(g.busyMs)) + '</strong>') +
          fact(t('req.col.span'), esc(reqMs(g.spanMs))) +
          fact(t('req.col.max'), g.slowest ? '<a href="#requests?id=' + g.slowest.id + '">' + esc(reqMs(g.slowest.ms) + ' · ' + g.slowest.method + ' ' + g.slowest.path) + '</a>' : '—') +
          fact(t('req.col.size'), esc(fmtLogSize(g.bytes))) +
          fact(t('req.col.errors'), g.errors ? '<span class="req-error">' + g.errors + '</span>' : '0') +
        '</dl></section>' +
      '<section class="card card--wide"><h2 class="card__title">' + esc(t('req.group.requests')) + '</h2><p class="field__help">' + esc(t('req.group.help')) + '</p>' +
        '<div class="table-wrap"><table class="table req-steps req-page-steps"><thead><tr><th>' + esc(t('req.col.request')) + '</th><th>' + esc(t('req.col.answer')) + '</th>' +
          '<th class="req-step__track">' + esc(t('req.col.timeline', { ms: reqMs(total) })) + '</th><th>' + esc(t('req.col.began')) + '</th><th>' + esc(t('req.col.time')) + '</th><th>' + esc(t('req.col.size')) + '</th></tr></thead><tbody>' +
          rows + '</tbody></table></div></section>';
  }
  function reqList(st) {
    var d = st.data;
    var head = reqToolbar(st, d, false);
    if (st.error) return head + errorBanner(st.error);
    if (!d) return head + spinner;
    var items = d.items.concat(st.older);
    var routeNote = st.f.route ? '<p class="notice">' + esc(t('req.onlyRoute', { route: st.f.route })) + ' <a href="#requests">' + esc(t('req.showAll')) + '</a></p>' : '';
    if (!items.length) return head + reqStats(d) + routeNote + emptyState('lan', t('req.noneTitle'), t('req.none'));
    if (d.grouped) {
      return head + reqStats(d) + routeNote +
        '<p class="muted small">' + esc(t('req.pagesMatched', { shown: items.length, count: d.matched })) + ' ' + esc(t('req.groupHelp')) + '</p>' +
        '<div class="table-wrap"><table class="table req-table"><thead><tr>' + ['when', 'user', 'page', 'count', 'busy', 'span', 'max', 'size', 'errors'].map(function (c) { return '<th>' + esc(t('req.col.' + c)) + '</th>'; }).join('') + '</tr></thead><tbody>' +
        reqGroupRows(items) + '</tbody></table></div>' +
        (items.length < d.matched ? '<p><button class="btn btn--outline btn--pill" data-lib="req-more" data-id="' + items.length + '">' + esc(t('req.morePages')) + '</button></p>' : '');
    }
    var cols = ['when', 'user', 'request', 'answer', 'time', 'first', 'size', 'steps'];
    return head + reqStats(d) + routeNote +
      '<p class="muted small">' + esc(t('req.matched', { shown: items.length, count: d.matched })) + '</p>' +
      '<div class="table-wrap"><table class="table req-table"><thead><tr>' + cols.map(function (c) { return '<th>' + esc(t('req.col.' + c)) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      reqRows(items) + '</tbody></table></div>' +
      (items.length < d.matched ? '<p><button class="btn btn--outline btn--pill" data-lib="req-more" data-id="' + items[items.length - 1].id + '">' + esc(t('req.more')) + '</button></p>' : '');
  }
  // A request's steps as a timeline: one row per step (nested ones indented), its bar where it ran in the request
  function reqFlatten(node, depth, out, hideSmall) {
    out.push({ n: node, depth: depth });
    (node.steps || []).forEach(function (k) { if (!hideSmall || k.ms >= 1 || k.errors) reqFlatten(k, depth + 1, out, hideSmall); });
    return out;
  }
  function reqSelfTotals(node, into) {
    var name = node.name === 'request' && !into.depth ? '\u0000root' : node.name;
    into.map[name] = (into.map[name] || 0) + node.selfMs;
    into.depth++;
    (node.steps || []).forEach(function (k) { reqSelfTotals(k, into); });
    into.depth--;
    return into.map;
  }
  function stepLabel(name) { return name === 'request' || name === '\u0000root' ? t('req.rootSelf') : name; }
  function reqDetail(st, id) {
    var back = '<p><a class="back-link" href="#requests">' + icon('arrow_back') + esc(t('req.back')) + '</a></p>';
    var dv = st.detail && st.detail.id === id ? st.detail : null;
    if (!dv) return back + spinner;
    if (dv.error) return back + (dv.error.status === 404 ? emptyState('lan', t('req.noneTitle'), t('req.gone')) : errorBanner(dv.error));
    var r = dv.data, root = r.root, total = Math.max(root.end, root.ms, 0.01);
    var fact = function (label, value) { return '<div class="req-fact"><dt>' + esc(label) + '</dt><dd>' + value + '</dd></div>'; };
    var facts = '<dl class="req-facts">' +
      fact(t('req.detail.status'), reqStatusBadge(r)) +
      fact(t('req.detail.total'), '<strong class="' + reqSpeed(r.ms) + '">' + esc(reqMs(r.ms)) + '</strong>') +
      fact(t('req.detail.ttfb'), esc(reqMs(r.ttfbMs))) +
      fact(t('req.detail.size'), esc(fmtLogSize(r.bytes))) +
      fact(t('req.detail.user'), r.user ? esc(r.user) : esc(t('req.signedOut'))) +
      fact(t('req.detail.ip'), esc(r.ip || '—')) +
      fact(t('req.detail.when'), esc(A().fmtDate(r.at))) +
      fact(t('req.detail.inFlight'), esc(String(r.inFlight))) +
      fact(t('req.detail.lag'), '<span class="' + (r.lagMs >= 200 ? 'req-lag--high' : '') + '">' + esc(reqMs(r.lagMs)) + '</span>') +
      fact(t('req.detail.route'), '<a href="#requests?route=' + encodeURIComponent(r.route) + '">' + esc(r.route) + '</a>') +
      (r.groupInfo ? fact(t('req.detail.group'), '<a href="#requests?page=' + r.groupInfo.id + '">' + esc(reqPageLabel(r.groupInfo)) + '</a> <span class="muted small">' + esc(t('req.group.count', { count: r.groupInfo.count })) + '</span>') : '') +
      (r.error ? fact(t('req.detail.error'), '<span class="req-error">' + esc(r.error) + '</span>') : '') + '</dl>';
    var rows = reqFlatten(root, 0, [], st.hideSmall).map(function (x) {
      var n = x.n, left = (n.start / total) * 100, width = Math.max(0.4, ((n.end - n.start) / total) * 100);
      var share = Math.round((n.ms / total) * 1000) / 10;
      return '<tr class="req-step' + (x.depth ? '' : ' req-step--root') + '"><td class="req-step__name" style="padding-left:' + (8 + x.depth * 16) + 'px">' +
          '<span class="req-step__label">' + esc(x.depth ? stepLabel(n.name) : t('req.root')) + '</span>' + (n.count > 1 ? ' <span class="badge">' + esc(t('req.times', { count: n.count })) + '</span>' : '') +
          (n.errors ? ' <span class="badge badge--danger">' + esc(t('req.stepErrors', { count: n.errors })) + '</span>' : '') +
          (n.detail ? '<div class="muted small">' + esc(n.detail) + '</div>' : '') + '</td>' +
        '<td class="req-step__track"><span class="req-step__bar ' + reqSpeed(n.ms) + '" style="left:' + left.toFixed(2) + '%;width:' + Math.min(100 - left, width).toFixed(2) + '%" title="' + esc(reqMs(n.start) + ' → ' + reqMs(n.end)) + '"></span></td>' +
        '<td class="small nowrap req-num">' + esc(reqMs(n.ms)) + (x.depth ? ' <span class="muted">(' + share + '%)</span>' : '') + (n.count > 1 ? '<div class="muted">' + esc(t('req.slowestRun', { ms: reqMs(n.max) })) + '</div>' : '') + '</td>' +
        '<td class="small nowrap req-num">' + esc(reqMs(n.selfMs)) + '</td></tr>';
    }).join('');
    var totals = reqSelfTotals(root, { map: {}, depth: 0 });
    var where = Object.keys(totals).map(function (k) { return { name: k, ms: totals[k] }; }).filter(function (x) { return x.ms > 0; })
      .sort(function (a, b) { return b.ms - a.ms; }).slice(0, 10);
    var whereHtml = where.map(function (x) {
      var pc = Math.round((x.ms / total) * 1000) / 10;
      return '<li><span class="req-where__name">' + esc(stepLabel(x.name)) + '</span><span class="req-where__track"><span class="req-where__bar" style="width:' + Math.min(100, pc) + '%"></span></span><span class="small nowrap">' + esc(reqMs(x.ms)) + ' · ' + pc + '%</span></li>';
    }).join('');
    return back +
      '<section class="card card--wide"><h2 class="card__title req-title"><span class="req-method">' + esc(r.method) + '</span> ' + esc(r.path) + '</h2>' +
        (r.query ? '<p class="muted small req-query">?' + esc(r.query) + '</p>' : '') + facts + '</section>' +
      '<section class="card card--wide"><h2 class="card__title">' + esc(t('req.where')) + '</h2><p class="field__help">' + esc(t('req.whereHelp')) + '</p><ol class="req-where">' + whereHtml + '</ol></section>' +
      '<section class="card card--wide"><div class="req-steps__head"><h2 class="card__title">' + esc(t('req.steps')) + '</h2>' +
        '<label class="checkbox small"><input type="checkbox" id="req-hide-small"' + (st.hideSmall ? ' checked' : '') + ' /><span>' + esc(t('req.hideSmall')) + '</span></label></div>' +
        '<p class="field__help">' + esc(t('req.stepsHelp')) + '</p>' +
        '<div class="table-wrap"><table class="table req-steps"><thead><tr><th>' + esc(t('req.col.step')) + '</th><th class="req-step__track">' + esc(t('req.col.timeline', { ms: reqMs(total) })) + '</th><th>' + esc(t('req.col.time')) + '</th><th>' + esc(t('req.col.own')) + '</th></tr></thead><tbody>' +
        rows + '</tbody></table></div>' +
        (r.dropped ? '<p class="muted small">' + esc(t('req.dropped', { count: r.dropped })) + '</p>' : '') + '</section>';
  }
  function reqRoutes(st, d) {
    var head = reqToolbar(st, d, true);
    var rd = st.routes;
    if (st.error) return head + errorBanner(st.error);
    if (!rd) return head + spinner;
    var items = rd.items.filter(function (r) { return !st.f.kind || r.kind === st.f.kind; });
    var intro = '<p class="field__help">' + esc(t('req.routes.help', { since: A().fmtDate(rd.since) })) + '</p>';
    if (!items.length) return head + intro + emptyState('lan', t('req.noneTitle'), t('req.routes.none'));
    var cols = ['route', 'count', 'avg', 'p50', 'p95', 'max', 'total', 'errors'];
    return head + intro + '<div class="table-wrap"><table class="table req-table req-routes"><thead><tr><th></th>' + cols.map(function (c) { return '<th>' + esc(t('req.col.' + c)) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      items.map(function (r) {
        var open = st.open[r.route];
        var steps = open ? '<tr class="req-route-steps"><td></td><td colspan="8"><h3 class="small">' + esc(t('req.routes.steps')) + '</h3><ol class="req-where">' + r.steps.map(function (s) {
          return '<li><span class="req-where__name">' + esc(stepLabel(s.name)) + (s.count > r.count ? ' <span class="muted small">' + esc(t('req.perRequest', { count: Math.round((s.count / r.count) * 10) / 10 })) + '</span>' : '') + '</span>' +
            '<span class="req-where__track"><span class="req-where__bar" style="width:' + Math.min(100, s.share) + '%"></span></span><span class="small nowrap">' + esc(reqMs(s.ms / r.count)) + ' ' + esc(t('req.avgEach')) + ' · ' + s.share + '%</span></li>';
        }).join('') + '</ol><p class="small"><a href="#requests?route=' + encodeURIComponent(r.route) + '">' + esc(t('req.sameRoute')) + '</a>' +
          (r.maxId ? ' · <a href="#requests?id=' + r.maxId + '">' + esc(t('req.slowestOne')) + '</a>' : '') + '</p></td></tr>' : '';
        return '<tr><td><button class="btn btn--icon btn--small req-open' + (open ? ' is-open' : '') + '" data-lib="req-route-open" data-id="' + esc(r.route) + '" aria-expanded="' + (open ? 'true' : 'false') + '" aria-label="' + esc(t('req.routes.steps')) + '">' + icon('chevron_right') + '</button></td>' +
          '<td class="req-path"><span class="req-method">' + esc(r.route.split(' ')[0]) + '</span> ' + esc(r.route.slice(r.route.indexOf(' ') + 1)) + '</td>' +
          '<td class="small">' + r.count + '</td><td class="small nowrap ' + reqSpeed(r.avgMs) + '">' + esc(reqMs(r.avgMs)) + '</td><td class="small nowrap">' + esc(reqMs(r.p50Ms)) + '</td>' +
          '<td class="small nowrap ' + reqSpeed(r.p95Ms) + '">' + esc(reqMs(r.p95Ms)) + '</td>' +
          '<td class="small nowrap">' + (r.maxId ? '<a href="#requests?id=' + r.maxId + '">' + esc(reqMs(r.maxMs)) + '</a>' : esc(reqMs(r.maxMs))) + '</td>' +
          '<td class="small nowrap"><strong>' + esc(reqMs(r.totalMs)) + '</strong></td>' +
          '<td class="small">' + (r.errors || r.clientErrors ? '<span class="' + (r.errors ? 'req-error' : '') + '">' + (r.errors + r.clientErrors) + '</span>' : '0') + '</td></tr>' + steps;
      }).join('') + '</tbody></table></div>';
  }
  var requestsPage = {
    title: function () { return t('req.tab'); },
    render: function (route) {
      var st = reqState(), id = Number(route.query.get('id')) || 0, view = route.query.get('view') === 'routes' ? 'routes' : 'list';
      var head = '<h1 class="page-title">' + esc(t('nav.processes')) + '</h1>' + procTabs('requests', 0) +
        '<p class="page-lead">' + esc(t('req.intro', { size: (st.data && st.data.size) || 2000 })) + '</p>';
      if (id) return head + reqDetail(st, id);
      var pageId = Number(route.query.get('page')) || 0;
      if (pageId) return head + reqPageView(st, pageId);
      return head + reqTabs(view) + (view === 'routes' ? reqRoutes(st, st.data) : reqList(st));
    },
    mount: function (el) {
      var st = reqState();
      var reload = function () { st.older = []; requestsPage.enter(A().parseRoute()); };
      var q = $('#req-q', el), timer;
      if (q) q.addEventListener('input', function () { st.f.q = q.value; st.focusQ = true; clearTimeout(timer); timer = setTimeout(reload, 250); });
      if (q && st.focusQ) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); st.focusQ = false; }
      ['user', 'kind', 'status', 'min', 'sort'].forEach(function (k) {
        var s = $('#req-' + k, el);
        if (s) s.addEventListener('change', function () { st.f[k] = s.value; reload(); });
      });
      var rs = $('#req-route-sort', el);
      if (rs) rs.addEventListener('change', function () { st.routeSort = rs.value; reload(); });
      var live = $('#req-live', el);
      if (live) live.addEventListener('change', function () { st.live = live.checked; reload(); });
      var hide = $('#req-hide-small', el);
      if (hide) hide.addEventListener('change', function () { st.hideSmall = hide.checked; A().renderPage(); });
      var grouped = $('#req-grouped', el);
      if (grouped) grouped.addEventListener('change', function () { st.grouped = grouped.checked; st.data = null; reload(); A().renderPage(); });
      // (a row opens its request or page; its links and text selection still work)
      Array.prototype.forEach.call(el.querySelectorAll('.req-row'), function (tr) {
        tr.addEventListener('click', function (e) {
          if (e.target.closest('a') || String(window.getSelection() || '')) return;
          location.hash = tr.getAttribute('data-href');
        });
      });
    },
    enter: function (route, refresh) {
      var st = reqState(), id = Number(route.query.get('id')) || 0, pageId = Number(route.query.get('page')) || 0, view = route.query.get('view') === 'routes' ? 'routes' : 'list';
      clearTimeout(st.timer);
      if (!id && !pageId) st.f.route = route.query.get('route') || '';
      var f = st.f;
      var work;
      if (id) {
        if (!st.detail || st.detail.id !== id) st.detail = { id: id };
        work = api('GET', '/api/requests/' + id).then(function (r) { st.detail = { id: id, data: r.request }; }, function (e) { st.detail = { id: id, error: e }; });
      } else if (pageId) {
        if (!st.page || st.page.id !== pageId) st.page = { id: pageId };
        work = api('GET', '/api/requests/pages/' + pageId).then(function (r) { st.page = { id: pageId, data: r.page }; }, function (e) { st.page = { id: pageId, error: e }; });
      } else {
        var listQ = api('GET', '/api/requests?' + Store.qs({ q: f.q || undefined, user: f.user || undefined, kind: f.kind || undefined, status: f.status || undefined, min: f.min || undefined, sort: f.sort !== 'recent' ? f.sort : undefined, route: f.route || undefined, group: st.grouped ? 1 : undefined, limit: 200 }))
          .then(function (r) { st.data = r; st.error = null; }, function (e) { st.error = e; });
        var routesQ = view === 'routes' ? api('GET', '/api/requests/routes?' + Store.qs({ sort: st.routeSort })).then(function (r) { st.routes = r; }, function (e) { st.error = e; }) : null;
        work = Promise.all([listQ, routesQ]);
      }
      return work.then(function () {
        if (A().parseRoute().name !== 'requests' || location.hash !== route.hash) return;
        // (a live refresh doesn't redraw under an open menu or selected text; the next one does)
        var busy = refresh === true && (/^SELECT$/.test((document.activeElement || {}).tagName) || String(window.getSelection() || ''));
        if (!busy) A().renderPage();
        // (live: the lists, and a page whose requests are still coming — a page being looked at)
        var running = (id && st.detail && st.detail.data && st.detail.data.running) || (pageId && st.live && st.page && st.page.data);
        if ((st.live && !id && !pageId && !st.older.length) || running) st.timer = Store.later(function () { if (location.hash === route.hash) requestsPage.enter(route, true); }, 3000);
      });
    }
  };

  /* ================= SERVER SETTINGS (admins) ================= */
  var SETTINGS_FIELDS = [
    { key: 'scanWorkers', label: 'cfg.scanWorkers', help: 'cfg.scanWorkersHelp' },
    { key: 'scanConcurrency', label: 'cfg.scanConcurrency', help: 'cfg.scanConcurrencyHelp' },
    { key: 'metadataConcurrency', label: 'cfg.metadataConcurrency', help: 'cfg.metadataConcurrencyHelp', section: 'cfg.metadata' },
    { key: 'catalogCrawls', label: 'cfg.catalogCrawls', help: 'cfg.catalogCrawlsHelp', section: 'cfg.catalog' },
    { key: 'catalogConcurrency', label: 'cfg.catalogConcurrency', help: 'cfg.catalogConcurrencyHelp' },
    { key: 'catalogWorksCacheMb', label: 'cfg.catalogWorksCacheMb', help: 'cfg.catalogWorksCacheMbHelp' },
    { key: 'catalogThumbMemMb', label: 'cfg.catalogThumbMemMb', help: 'cfg.catalogThumbMemMbHelp' },
    { key: 'catalogThumbDiskMb', label: 'cfg.catalogThumbDiskMb', help: 'cfg.catalogThumbDiskMbHelp' },
    { key: 'catalogThumbsPerMin', label: 'cfg.catalogThumbsPerMin', help: 'cfg.catalogThumbsPerMinHelp' },
    { key: 'logRetentionDays', label: 'cfg.logRetentionDays', help: 'cfg.logRetentionDaysHelp', section: 'cfg.logs' }
  ];
  var KEY_FIELDS = [
    { key: 'comicVineApiKey', label: 'Comic Vine', help: 'cfg.comicVineHelp', url: 'https://comicvine.gamespot.com/api/' },
    { key: 'googleBooksApiKey', label: 'Google Books', help: 'cfg.googleBooksHelp', url: 'https://developers.google.com/books/docs/v1/using#APIKey' }
  ];
  var serverSettings = {
    title: function () { return t('nav.serverSettings'); },
    render: function () {
      var c = cache.config;
      var head = '<h1 class="page-title">' + esc(t('nav.serverSettings')) + '</h1><p class="page-lead">' + esc(t('cfg.intro')) + '</p>';
      if (!c) return head + spinner;
      if (c.error) return head + errorBanner(c.error);
      return head +
        '<section class="card card--wide"><form class="form" id="config-form" novalidate>' +
          '<h2 class="card__title">' + esc(t('cfg.scanning')) + '</h2>' +
          '<p class="muted small">' + esc(t('cfg.cpus', { count: c.cpus })) + '</p>' +
          SETTINGS_FIELDS.filter(function (f) { return c.schema[f.key]; }).map(function (f) {
            var s = c.schema[f.key];
            return (f.section ? '<h2 class="card__title cfg-section">' + esc(t(f.section)) + '</h2>' : '') + '<div class="field">' +
              '<label for="cfg-' + f.key + '">' + esc(t(f.label)) + '</label>' +
              '<input id="cfg-' + f.key + '" name="' + f.key + '" type="number" inputmode="numeric" min="' + s.min + '" max="' + s.max + '" step="1" value="' + esc(c.values[f.key]) + '" class="input--short" />' +
              '<small class="field__help">' + esc(t(f.help)) + ' ' + esc(t('cfg.range', { min: s.min, max: s.max, def: s.default })) + '</small>' +
            '</div>';
          }).join('') +
          // API keys for metadata providers: never shown again once saved, only whether one is set
          (c.secretsSet ? '<h2 class="card__title cfg-section">' + esc(t('cfg.metadataKeys')) + '</h2>' +
            '<p class="muted small">' + esc(t('cfg.metadataKeysIntro')) + '</p>' +
            KEY_FIELDS.filter(function (f) { return f.key in c.secretsSet; }).map(function (f) {
              var set = c.secretsSet[f.key];
              return '<div class="field">' +
                '<label for="cfg-' + f.key + '">' + esc(f.label) + ' ' + (set ? '<span class="badge badge--ok">' + esc(t('cfg.keySet')) + '</span>' : '<span class="badge">' + esc(t('cfg.keyNotSet')) + '</span>') + '</label>' +
                '<div class="folder-input"><input id="cfg-' + f.key + '" name="' + f.key + '" type="password" autocomplete="off" spellcheck="false" placeholder="' + esc(t(set ? 'cfg.keyKeep' : 'cfg.keyPaste')) + '" />' +
                (set ? '<button type="button" class="btn btn--text btn--danger" data-lib="config-clear-key" data-key="' + f.key + '">' + esc(t('cfg.keyRemove')) + '</button>' : '') + '</div>' +
                '<small class="field__help">' + esc(t(f.help)) + ' <a href="' + f.url + '" target="_blank" rel="noopener noreferrer">' + esc(f.url.replace(/^https:\/\//, '')) + '</a></small>' +
              '</div>';
            }).join('') : '') +
          '<p class="form__error" id="config-error" role="alert" hidden></p>' +
          '<div class="form__actions">' +
            '<button type="button" class="btn btn--text" data-lib="config-defaults">' + esc(t('cfg.defaults')) + '</button>' +
            '<button type="submit" class="btn btn--primary">' + esc(t('common.save')) + '</button>' +
          '</div>' +
        '</form></section>' + backupCard();
    },
    mount: function (el) {
      var file = $('#backup-file', el);
      if (file) file.addEventListener('change', function () { readBackupFile(file.files && file.files[0]); });
      var form = $('#config-form', el);
      if (!form) return;
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var patch = {};
        SETTINGS_FIELDS.forEach(function (f) { if (form.elements[f.key]) patch[f.key] = Number(form.elements[f.key].value); });
        // Empty key field = keep the saved key
        KEY_FIELDS.forEach(function (f) { var el = form.elements[f.key]; if (el && el.value.trim()) patch[f.key] = el.value.trim(); });
        api('PATCH', '/api/config', patch).then(function (r) {
          cache.config = r;
          providersCache = null; // which providers have keys may have changed
          A().toast(t('cfg.saved'));
          A().renderPage();
        }, function (err) {
          var box = $('#config-error');
          box.textContent = err.code === 'invalid' && err.message ? err.message : A().errMsg(err);
          box.hidden = false;
        });
      });
    },
    enter: function (route) {
      load(route.hash, function () {
        return api('GET', '/api/config').then(function (r) { cache.config = r; }, function (e) {
          if (e && e.status === 404) e = { code: 'unknownEndpoint', status: 404 }; // older server
          cache.config = { error: e };
          throw e;
        });
      }, function () { return cache.config; });
    }
  };

  /* ---- Backup and restore (Server settings): every setting as one file ---- */
  var BACKUP_SECTIONS = ['config', 'libraries', 'settings', 'metadataSources', 'collections', 'readlists', 'workEdits', 'catalog', 'downloads'];
  function backupState() { if (!cache.backup) cache.backup = { data: null, name: '', summary: null, error: null, result: null, busy: false }; return cache.backup; }
  function backupCard() {
    var b = backupState(), s = b.summary;
    var counts = s ? { config: s.config, libraries: s.libraries, settings: null, metadataSources: s.metadataSources, collections: s.collections, readlists: s.readlists, workEdits: s.workEdits,
      catalog: s.catalogSources + s.catalogMerges + s.catalogTemplates, downloads: s.downloadJobs } : {};
    return '<section class="card card--wide backup-card"><h2 class="card__title">' + icon('storage') + esc(t('bk.title')) + '</h2>' +
      '<p class="muted small">' + esc(t('bk.intro')) + '</p>' +
      '<div class="backup-card__row"><a class="btn btn--primary" href="/api/backup" download>' + icon('download') + esc(t('bk.export')) + '</a>' +
        '<label class="btn btn--outline backup-card__pick">' + icon('upload') + esc(t('bk.choose')) + '<input type="file" id="backup-file" accept=".json,application/json" hidden /></label>' +
        (b.name ? '<span class="muted small">' + esc(b.name) + '</span>' : '') + '</div>' +
      '<p class="muted small">' + esc(t('bk.notIncluded')) + '</p>' +
      (b.error ? '<p class="notice notice--error small">' + esc(A().errMsg(b.error)) + '</p>' : '') +
      (s ? '<div class="backup-card__import">' +
        '<p class="small">' + esc(t('bk.fileFrom', { date: s.exportedAt ? A().fmtDate(s.exportedAt) : '—', app: s.app || '?' })) + '</p>' +
        '<div class="dl-checks">' + BACKUP_SECTIONS.map(function (k) {
          var n = counts[k];
          return '<label class="checkbox"><input type="checkbox" name="bk-section" value="' + k + '" checked /><span>' + esc(t('bk.section.' + k)) + (n != null ? ' <span class="muted small">(' + n + ')</span>' : '') + '</span></label>';
        }).join('') + '</div>' +
        '<label class="checkbox dl-radio"><input type="radio" name="bk-mode" value="merge" checked /><span><strong>' + esc(t('bk.merge')) + '</strong> — ' + esc(t('bk.mergeHelp')) + '</span></label>' +
        '<label class="checkbox dl-radio"><input type="radio" name="bk-mode" value="replace" /><span><strong>' + esc(t('bk.replace')) + '</strong> — ' + esc(t('bk.replaceHelp')) + '</span></label>' +
        '<div class="form__actions"><button type="button" class="btn btn--text" data-lib="backup-cancel">' + esc(t('common.cancel')) + '</button>' +
          '<button type="button" class="btn btn--primary" data-lib="backup-import"' + (b.busy ? ' disabled' : '') + '>' + icon('upload') + esc(t('bk.import')) + '</button></div></div>' : '') +
      (b.result ? '<div class="banner banner--ok"><div><strong>' + esc(t('bk.done')) + '</strong><p class="small">' + esc(Object.keys(b.result.imported).map(function (k) { return t('bk.imported.' + k, { count: b.result.imported[k] }); }).join(' · ')) +
        (b.result.pendingEdits ? ' · ' + esc(t('bk.pending', { count: b.result.pendingEdits })) : '') + (b.result.newLibraries.length ? ' · ' + esc(t('bk.scanning', { count: b.result.newLibraries.length })) : '') + '</p></div></div>' : '') +
    '</section>';
  }
  function readBackupFile(f) {
    var b = backupState();
    b.error = null; b.result = null; b.summary = null; b.data = null; b.name = f ? f.name : '';
    if (!f) return A().renderPage();
    var reader = new FileReader();
    reader.onload = function () {
      var data;
      try { data = JSON.parse(reader.result); } catch (e) { b.error = { code: 'notBackup', message: t('bk.notJson') }; return A().renderPage(); }
      api('POST', '/api/backup/check', { backup: data }).then(function (r) { b.data = data; b.summary = r.summary; }, function (e) { b.error = e; }).then(function () { A().renderPage(); });
    };
    reader.readAsText(f);
  }
  function importBackup() {
    var b = backupState();
    if (!b.data) return;
    var sections = $$('input[name="bk-section"]:checked').map(function (x) { return x.value; });
    var mode = (($$('input[name="bk-mode"]:checked')[0]) || {}).value || 'merge';
    if (!sections.length) return A().toast(t('bk.pickSection'));
    if (!confirm(t(mode === 'replace' ? 'bk.confirmReplace' : 'bk.confirmMerge', { sections: sections.map(function (k) { return t('bk.section.' + k); }).join(', ') }))) return;
    b.busy = true; A().renderPage();
    api('POST', '/api/backup/import', { backup: b.data, mode: mode, sections: sections }).then(function (r) {
      b.result = r; b.summary = null; b.data = null; b.name = '';
      cache.config = null; invalidate(); A().refreshLibraries(); A().toast(t('bk.done'));
      serverSettings.enter(A().parseRoute());
    }, function (e) { b.error = e; }).then(function () { b.busy = false; A().renderPage(); });
  }

  // After "Restart server": wait for it to go away and come back, then reload the page
  function waitForServerRestart() {
    cache.serverRestarting = true;
    A().renderPage();
    // The built-in supervisor brings the server back in about a second, often between two checks, so a
    // new server process ID also counts as "restarted"
    var oldPid = cache.processes && cache.processes.server ? cache.processes.server.pid : null;
    var sawDown = false, tries = 0;
    (function poll() {
      tries++;
      fetch('/api/processes', { cache: 'no-store', credentials: 'same-origin' }).then(function (r) {
        if (!r.ok) return { ok: r.status < 500 };
        return r.json().then(function (d) { return { ok: true, pid: d.server && d.server.pid }; });
      }).then(function (x) {
        if (x.ok && (sawDown || (x.pid && oldPid && x.pid !== oldPid) || tries > 20)) return location.reload();
        setTimeout(poll, 500);
      }, function () { sawDown = true; setTimeout(poll, 500); });
    })();
  }

  /* ================= FORM DIALOG ================= */
  var formState = null;
  function openForm(opts) {
    formState = opts;
    $('#form-dialog-title').textContent = opts.title;
    $('#form-dialog-submit').textContent = opts.submitLabel || t('common.save');
    $('#form-dialog-error').hidden = true;
    $('#form-dialog-fields').innerHTML = opts.fields.map(function (f) {
      var id = 'fd-' + f.name;
      var input;
      if (f.type === 'textarea') input = '<textarea id="' + id + '" name="' + f.name + '" rows="' + (f.rows || 4) + '">' + esc(f.value || '') + '</textarea>';
      else if (f.type === 'select') input = '<select class="select" id="' + id + '" name="' + f.name + '">' + f.options.map(function (o) {
        return '<option value="' + esc(o.value) + '"' + (String(o.value) === String(f.value || '') ? ' selected' : '') + '>' + esc(o.label) + '</option>';
      }).join('') + '</select>';
      else if (f.type === 'folder') input = '<div class="folder-input"><input id="' + id + '" name="' + f.name + '" value="' + esc(f.value || '') + '" placeholder="' + esc(f.placeholder || '') + '" spellcheck="false" />' +
        '<button type="button" class="btn btn--outline" data-fd="browse">' + icon('folder_open') + esc(t('manage.browse')) + '</button></div>' +
        '<div class="folder-browser" id="folder-browser" hidden></div>';
      else if (f.type === 'covers') {
        // Cover picker: thumbnails of every available image (filled in by loadCoverPicker) + upload
        return '<div class="field" data-field="' + f.name + '"><span class="field__label">' + esc(f.label) + '</span>' +
          '<div class="cover-picker" id="cover-picker" role="radiogroup" aria-label="' + esc(f.label) + '">' + spinner + '</div>' +
          '<input type="hidden" name="' + f.name + '" value="" />' +
          '<div class="cover-picker__actions"><label class="btn btn--outline btn--small cover-picker__upload">' + icon('add') + esc(t('cover.upload')) +
            '<input type="file" accept="image/jpeg,image/png,image/webp,image/gif" id="cover-upload" hidden /></label></div>' +
          (f.help ? '<small class="field__help">' + esc(f.help) + '</small>' : '') + '</div>';
      }
      else if (f.type === 'providers') {
        // Ordered list: checkbox = use it; arrows = priority (the first match fills each field)
        return '<div class="field" data-field="' + f.name + '"><span class="field__label">' + esc(f.label) + '</span>' +
          '<ol class="prov-list" data-providers="' + f.name + '">' + f.value.map(providerRow).join('') + '</ol>' +
          (f.help ? '<small class="field__help">' + esc(f.help) + '</small>' : '') + '</div>';
      }
      else if (f.type === 'checkbox') {
        return '<div class="field" data-field="' + f.name + '"' + (f.showWhen ? ' data-show-when="' + esc(JSON.stringify(f.showWhen)) + '"' : '') + '><label class="checkbox"><input type="checkbox" id="' + id + '" name="' + f.name + '"' + (f.value ? ' checked' : '') + ' />' +
          '<span>' + esc(f.label) + '</span></label>' + (f.help ? '<small class="field__help">' + esc(f.help) + '</small>' : '') + '</div>';
      }
      else if (f.type === 'password') input = '<input id="' + id + '" name="' + f.name + '" type="password" value="" autocomplete="new-password" placeholder="' + esc(f.placeholder || '') + '" />';
      else input = '<input id="' + id + '" name="' + f.name + '" value="' + esc(f.value || '') + '" placeholder="' + esc(f.placeholder || '') + '"' + (f.type === 'date' ? ' type="text" inputmode="numeric"' : '') + (f.autocomplete ? ' autocomplete="' + f.autocomplete + '"' : '') + ' />';
      return '<div class="field" data-field="' + f.name + '"' + (f.showWhen ? ' data-show-when="' + esc(JSON.stringify(f.showWhen)) + '"' : '') + '>' +
        '<label for="' + id + '">' + esc(f.label) + '</label>' + input + (f.help ? '<small class="field__help">' + esc(f.help) + '</small>' : '') + '</div>';
    }).join('') + (opts.note ? '<p class="field__help">' + esc(opts.note) + '</p>' : '');
    renderIcons($('#form-dialog-fields'));
    syncShowWhen();
    $('#form-dialog').showModal();
    var first = $('#form-dialog-fields input, #form-dialog-fields select, #form-dialog-fields textarea');
    if (first) first.focus();
  }
  function formValues() {
    var v = {};
    $$('#form-dialog-fields [name]').forEach(function (el) { v[el.name] = el.type === 'checkbox' ? el.checked : el.type === 'password' ? el.value : el.value.trim(); });
    $$('#form-dialog-fields [data-providers]').forEach(function (list) {
      v[list.dataset.providers] = $$('.prov-item', list).map(function (li) { return { id: li.dataset.id, enabled: $('input', li).checked }; });
    });
    return v;
  }
  function syncShowWhen() {
    var v = formValues();
    $$('#form-dialog-fields [data-show-when]').forEach(function (el) {
      // One condition { field, value (or list of values) } or { field, match: a pattern }, or a list of them that must
      // all hold
      var conds = [].concat(JSON.parse(el.dataset.showWhen));
      el.hidden = !conds.every(function (w) {
        if (w.match) return new RegExp(w.match, 'i').test(v[w.field] || '');
        return Array.isArray(w.value) ? w.value.indexOf(v[w.field]) !== -1 : v[w.field] === w.value;
      });
    });
  }
  function formError(err) {
    var box = $('#form-dialog-error');
    box.textContent = typeof err === 'string' ? err : A().errMsg(err);
    // A network share that isn't mounted on a Linux/macOS server: how to mount it (an /etc/fstab line, the commands)
    var h = err && typeof err === 'object' && err.help;
    if (h && h.fstab) {
      var pre = document.createElement('div');
      pre.className = 'share-help';
      pre.innerHTML = '<p class="small">' + esc(t('share.mountHelp', { folder: h.folder })) + '</p><pre class="share-help__code">' + esc((h.commands || [h.fstab]).join('\n')) + '</pre>' +
        (h.credentialsFile ? '<p class="small muted">' + esc(t('share.credHelp', { file: h.credentialsFile })) + '</p>' : '');
      box.appendChild(pre);
    }
    box.hidden = false;
  }

  // Server folder browser inside the dialog (headless servers have no file picker)
  function browseFolders(p) {
    var box = $('#folder-browser');
    box.hidden = false;
    box.innerHTML = spinner;
    Promise.all([api('GET', '/api/fs?path=' + encodeURIComponent(p || '')), loadNetInfo()]).then(function (all) {
      var r = all[0], net = all[1] || {};
      // At the top (drives / the root folder): the network shares the server has, and how to type one
      var top = !r.path || r.path === '/';
      var shares = top ? '<p class="small folder-browser__hint">' + icon('lan') + ' ' + esc(t(net.signIn ? 'share.browseHintWin' : 'share.browseHint')) + '</p>' +
        ((net.shares || []).length ? '<ul class="folder-browser__list">' + net.shares.map(function (s) {
          return '<li><button type="button" class="folder-browser__item" data-fd="open" data-path="' + esc(s.path) + '">' + icon('lan') + '<span>' + esc(s.name) + (s.path !== s.name ? ' <span class="muted small">' + esc(s.path) + '</span>' : '') + '</span></button></li>';
        }).join('') + '</ul>' : '') : '';
      box.innerHTML = shares +
        '<div class="folder-browser__head">' +
          (r.parent !== null ? '<button type="button" class="icon-btn icon-btn--sm" data-fd="up" data-path="' + esc(r.parent) + '" data-icon="arrow_upward" title="' + esc(t('manage.up')) + '" aria-label="' + esc(t('manage.up')) + '"></button>' : '') +
          '<code class="folder-browser__path">' + esc(r.path || t('manage.drives')) + '</code>' +
          (r.path ? '<button type="button" class="btn btn--primary btn--small" data-fd="use" data-path="' + esc(r.path) + '">' + esc(t('manage.useFolder')) + '</button>' : '') +
        '</div>' +
        (r.books ? '<p class="small folder-browser__hint">' + esc(t('manage.booksHere', { count: r.books })) + '</p>' : '') +
        '<ul class="folder-browser__list">' + (r.dirs.length ? r.dirs.map(function (d) {
          return '<li><button type="button" class="folder-browser__item" data-fd="open" data-path="' + esc(d.path) + '">' + icon('folder') + '<span>' + esc(d.name) + '</span></button></li>';
        }).join('') : '<li class="muted small folder-browser__empty">' + esc(t('manage.noFolders')) + '</li>') + '</ul>';
      renderIcons(box);
    }, function (e) {
      box.innerHTML = '<p class="notice notice--error">' + esc(A().errMsg(e)) + '</p>' +
        (e && e.help && e.help.fstab ? '<p class="small">' + esc(t('share.mountHelp', { folder: e.help.folder })) + '</p><pre class="share-help__code">' + esc((e.help.commands || [e.help.fstab]).join('\n')) + '</pre>' : '');
    });
  }

  /* ================= ACTIONS ================= */
  function invalidate() {
    markStale(cache.home); markStale(cache.search); markStale(cache.collections); markStale(cache.readlists);
    markStale(cache.collection); markStale(cache.readlist); markStale(cache.msrc); markStale(cache.facets);
    // Library pages keep their search, sort, filters and loaded works (for going back); they reload on entry
    Object.keys(cache.libs).forEach(function (k) { cache.libs[k].stale = true; });
  }
  function refreshCurrent() {
    var route = A().parseRoute();
    if (LibraryPages[route.name] && LibraryPages[route.name].enter) LibraryPages[route.name].enter(route);
  }
  function fail(e) { A().toast(A().errMsg(e)); }

  // Delete a work: hide it (can be restored) or delete its files from disk (typed title to confirm)
  function deleteWork(id) {
    var d = cache.series[id];
    if (!d || !d.series) return;
    // (the download jobs that keep it up to date: it can be taken out of them too)
    return api('GET', '/api/series/' + id + '/download-jobs').then(function (r) { deleteWorkForm(id, d, r); }, function () { deleteWorkForm(id, d, null); });
  }
  function deleteWorkForm(id, d, jobs) {
    var s = d.series, title = s.title, versions = (d.editions || []).length;
    var names = function (list) {
      var seen = {}, out = [];
      (list || []).forEach(function (j) { if (!seen[j.jobId]) { seen[j.jobId] = 1; out.push(j.name); } });
      return out;
    };
    var jobNames = names(jobs && (versions > 1 ? jobs.work : jobs.version));
    var fields = [
      { name: 'mode', label: t('del.how'), type: 'select', value: 'hide',
        options: [{ value: 'hide', label: t('del.modeHide') }, { value: 'files', label: t('del.modeFiles') }] }
    ];
    if (versions > 1) fields.push({ name: 'scope', label: t('del.scope'), type: 'select', value: 'version',
      options: [{ value: 'version', label: t('del.scopeVersion', { version: editionLabel(s.edition) }) }, { value: 'work', label: t('del.scopeWork', { count: versions }) }] });
    fields.push({ name: 'confirm', label: t('del.confirmLabel', { title: title }), placeholder: title, help: t('del.filesWarning') + (jobNames.length ? ' ' + t('del.redownloadNote') : ''), showWhen: { field: 'mode', value: 'files' } });
    if (jobNames.length) fields.push({ name: 'unfollow', type: 'checkbox', value: false, label: t('del.unfollow', { jobs: jobNames.join(', ') }), help: t('del.unfollowHelp') });
    openForm({
      title: t('del.title', { title: title }),
      submitLabel: t('del.button'),
      note: t('del.hideNote'),
      fields: fields,
      onSubmit: function (v) {
        if (v.mode === 'files' && v.confirm.trim().toLowerCase() !== title.trim().toLowerCase()) return Promise.reject({ code: 'confirmMismatch' });
        return api('POST', '/api/series/' + id + '/delete', { mode: v.mode, scope: v.scope || 'version', confirm: v.confirm, unfollow: Boolean(v.unfollow) }).then(function (r) {
          var out = r.unfollowed && r.unfollowed.length ? ' ' + t('del.unfollowed', { count: names(r.unfollowed).length }) : '';
          if (r.failed && r.failed.length) {
            A().toast(t('del.someFailed', { count: r.failed.length, error: r.failed[0].error }) + out);
          } else A().toast(t(v.mode === 'files' ? 'del.filesDone' : 'del.hidden', { title: title }) + out);
          invalidate(); markStale(cache.series); A().refreshLibraries();
          if (r.failed && r.failed.length && r.deletedWorks === 0) return refreshCurrent();
          location.hash = '#library/' + s.libraryId;
        });
      }
    });
  }

  // The library's default chapter layout (known to admins from the libraries list)
  function libraryDefaultsOf(s) {
    var l = (cache.manage && cache.manage.libraries || []).concat(A().state.libraries || []).filter(function (x) { return x.id === s.libraryId && x.defaults; })[0];
    return (l && l.defaults) || {};
  }
  function libraryLayoutOf(s) { return libraryDefaultsOf(s).bookLayout || 'tiles'; }
  // "From AniList", "From the files (ComicInfo.xml)", "Your edit", … for a field of the work's Edit dialog
  function sourceHint(s, k) {
    var f = s.fieldSources && s.fieldSources[k];
    if (!f) return '';
    return f.kind === 'edit' ? t('src.edit') : f.kind === 'folder' ? t('src.folder', { name: f.name }) : f.kind === 'files' ? t('src.files')
      : f.kind === 'online' ? t('src.online', { name: String(f.name || '').split(',').map(providerName).join(', ') }) : f.kind === 'books' ? t('src.books') : '';
  }
  function editSeries(id) {
    var s = cache.series[id].series, o = s.overrides || {};
    var dir = function (v) { return { value: v, label: t('series.direction.' + v) }; };
    // The form opens with the values the work has now (its own edits, the folder sources, ComicInfo.xml or
    // the matched online metadata); only fields that are changed are saved, so the rest keep following
    // their source. Clearing a field goes back to the automatic value.
    var names = [];
    (s.authors || []).forEach(function (a) { if (names.indexOf(a.name) === -1) names.push(a.name); });
    var current = {
      title: s.title || '', sortTitle: s.sortTitle && s.sortTitle !== s.title ? s.sortTitle : '', summary: s.summary || '', publisher: s.publisher || '',
      year: s.year ? String(s.year) : '', genres: (s.genres || []).join(', '), tags: (s.tags || []).join(', '),
      altTitles: (s.altTitles || []).join('\n'), authors: names.join(', '), links: (s.links || []).map(function (l) { return l.url; }).join('\n')
    };
    var withHint = function (k, help) { var h = sourceHint(s, k); return [h, help].filter(Boolean).join(' · '); };
    var autoLabel = function (shown) { return t('edit.auto') + (shown ? ' (' + shown + ')' : ''); };
    openForm({
      title: t('edit.seriesTitle'),
      note: t('edit.prefilledNote'),
      fields: [
        { name: 'title', label: t('edit.title'), value: current.title, help: withHint('title') },
        { name: 'sortTitle', label: t('edit.sortTitle'), value: current.sortTitle, placeholder: s.title },
        { name: 'altTitles', label: t('edit.altTitles'), type: 'textarea', rows: 2, value: current.altTitles, help: withHint('altTitles', t('edit.onePerLine')) },
        { name: 'summary', label: t('edit.summary'), type: 'textarea', rows: 5, value: current.summary, help: withHint('summary') },
        { name: 'authors', label: t('edit.authors'), value: current.authors, help: withHint('authors', t('edit.commas')) },
        { name: 'year', label: t('edit.year'), value: current.year, help: withHint('year') },
        { name: 'status', label: t('edit.status'), type: 'select', value: o.status || '', help: withHint('status'),
          options: [{ value: '', label: autoLabel(s.status && s.status !== 'unknown' ? t('series.status.' + s.status) : '') }].concat(['ongoing', 'ended', 'hiatus', 'abandoned'].map(function (v) { return { value: v, label: t('series.status.' + v) }; })) },
        { name: 'publisher', label: t('edit.publisher'), value: current.publisher, help: withHint('publisher') },
        { name: 'type', label: t('meta.type'), type: 'select', value: o.type || '', help: withHint('type'),
          options: [{ value: '', label: autoLabel(!o.type && s.type ? t('type.' + s.type) : '') }].concat(WORK_TYPES.map(function (ty) { return { value: ty, label: t('type.' + ty) }; })) },
        { name: 'genres', label: t('edit.genres'), value: current.genres, help: withHint('genres', t('edit.commas')) },
        { name: 'tags', label: t('edit.tags'), value: current.tags, help: withHint('tags', t('edit.tagsHelp')) },
        { name: 'links', label: t('edit.links'), type: 'textarea', rows: 3, value: current.links, help: withHint('links', t('edit.linksHelp')) },
        { name: 'coverChoice', label: t('edit.cover'), type: 'covers', help: t('cover.help') },
        // Reading mode: blank = the library's default (a fixed mode) or, if it has none, what was detected
        { name: 'readingDirection', label: t('edit.direction'), type: 'select', value: o.readingDirection || '', help: t('edit.directionHelp'),
          options: [{ value: '', label: s.libraryDirection
            ? t('edit.libraryDefault', { value: t('series.direction.' + s.libraryDirection) })
            : t('edit.autoDetected', { value: t('series.direction.' + (s.detectedDirection || 'ltr')) }) }, dir('ltr'), dir('rtl'), dir('vertical')] },
        { name: 'bookLayout', label: t('layout.label'), type: 'select', value: o.bookLayout || '',
          options: [{ value: '', label: t('edit.libraryDefault', { value: t('layout.' + (o.bookLayout ? libraryLayoutOf(s) : s.bookLayout)) }) },
            { value: 'tiles', label: t('layout.tiles') }, { value: 'list', label: t('layout.list') }] },
        { name: 'bookOrder', label: t('order.label'), type: 'select', value: o.bookOrder || '',
          options: [{ value: '', label: t('edit.libraryDefault', { value: t('order.' + (libraryDefaultsOf(s).bookOrder || 'asc')) }) },
            { value: 'asc', label: t('order.asc') }, { value: 'desc', label: t('order.desc') }] },
        { name: 'edition', label: t('edit.edition'), type: 'select', value: o.edition || '', help: t('edit.editionHelp'),
          options: [{ value: '', label: t('edit.auto') + (o.edition ? '' : ' (' + editionLabel(s.edition) + ')') }].concat(['base', 'colored', 'raw', 'uncensored', 'animated'].map(function (e) { return { value: e, label: editionLabel(e) }; })) }
      ],
      onSubmit: function (v) {
        // Only what changed: text fields against the values the form opened with, selects against their start
        var patch = {};
        Object.keys(current).forEach(function (k) { if (k in v && v[k] !== current[k].trim()) patch[k] = v[k]; });
        ['status', 'type', 'readingDirection', 'bookLayout', 'bookOrder', 'edition'].forEach(function (k) { if (k in v && v[k] !== (o[k] || '')) patch[k] = v[k]; });
        var coverPick = v.coverChoice && v.coverChoice !== coverStart.current ? v.coverChoice : '';
        var steps = Object.keys(patch).length ? api('PATCH', '/api/series/' + id, patch) : Promise.resolve();
        return steps.then(function () {
          if (!coverPick) return;
          return api('POST', '/api/series/' + id + '/cover', coverPick === 'upload' ? { upload: pendingUpload } : { choice: coverPick });
        }).then(function () { pendingUpload = null; invalidate(); markStale(cache.series); A().toast(t('edit.saved')); refreshCurrent(); });
      }
    });
    loadCoverPicker(s);
  }

  /* Cover picker (work Edit dialog) */
  var coverStart = { current: 'auto' }, pendingUpload = null;
  function coverPreview(s, c) {
    if (c.kind === 'auto') return '';
    if (c.kind === 'file') return '/api/books/' + c.bookId + '/thumbnail';
    if (c.kind === 'upload') return pendingUpload;
    return '/api/series/' + s.id + '/cover-candidate?id=' + encodeURIComponent(c.id) + '&v=' + (s.coverV || 0);
  }
  function coverCaption(c) {
    return c.kind === 'auto' ? t('cover.auto') : c.kind === 'file' ? t('cover.firstPage') : c.kind === 'folder' ? t('cover.folder', { name: c.name })
      : c.kind === 'downloaded' ? (c.provider ? t('cover.downloaded', { name: providerName(c.provider) }) : t('cover.downloadedPlain'))
      : c.kind === 'online' ? (/^web:/.test(c.provider) ? c.provider.slice(4) : providerName(c.provider))
      : c.kind === 'local' ? c.sourceName + ' · ' + c.rel : c.kind === 'custom' ? t('cover.custom') : t('cover.uploaded');
  }
  function renderCoverPicker(s, list, selected) {
    var box = $('#cover-picker');
    if (!box) return;
    box.innerHTML = list.map(function (c) {
      var src = coverPreview(s, c);
      return '<button type="button" class="cover-pick' + (c.id === selected ? ' is-selected' : '') + '" role="radio" aria-checked="' + (c.id === selected) + '" data-pick="' + esc(c.id) + '" title="' + esc(coverCaption(c)) + '">' +
        // Each preview shows a spinner until it's there, or "not available" if the site doesn't send it
        '<span class="cover-pick__img' + (src ? ' is-loading' : '') + '">' + (src ? '<img alt="" loading="lazy" referrerpolicy="no-referrer" src="' + esc(src) + '" onload="this.parentNode.classList.remove(\'is-loading\')" onerror="this.parentNode.classList.remove(\'is-loading\');this.parentNode.classList.add(\'is-failed\');this.remove()" />' : icon('sync')) +
          (src ? '<span class="cover-pick__state">' + esc(t('cover.unavailable')) + '</span>' : '') + '</span>' +
        '<span class="cover-pick__label">' + esc(coverCaption(c)) + '</span></button>';
    }).join('');
    renderIcons(box);
    var input = $('#form-dialog-fields input[name="coverChoice"]');
    if (input) input.value = selected;
  }
  // The candidates at once; then, when it's due (once a week per work, or when asked), a short search of the
  // online sites for more, shown with a line under the picker that can also start it again
  function searchMoreCoversUi(s, force) {
    var box = $('#cover-picker');
    if (!box) return;
    var line = $('#cover-more') || (function () { var p = document.createElement('p'); p.id = 'cover-more'; p.className = 'muted small cover-picker__more'; box.after(p); return p; })();
    line.innerHTML = '<span class="spinner spinner--sm"></span> ' + esc(t('cover.searching'));
    return api('GET', '/api/series/' + s.id + '/covers?search=1' + (force ? '&force=1' : '')).then(function (r2) {
      if (coverStart.series !== s || !$('#cover-picker')) return;
      var input = $('#form-dialog-fields input[name="coverChoice"]');
      var before = coverStart.list.length;
      coverStart.list = r2.candidates;
      pickCover(input && input.value ? input.value : r2.current);
      searchedLine(s, r2.searchedAt, force ? r2.candidates.length - before : null);
    }, function () { searchedLine(s, null, null); });
  }
  function searchedLine(s, at, added) {
    var line = $('#cover-more');
    if (!line) return;
    line.innerHTML = esc(added != null ? t('cover.searchedNow', { count: Math.max(0, added) }) : at ? t('cover.searchedAt', { time: A().fmtDate(at) }) : t('cover.searchFailed')) +
      ' <button type="button" class="btn btn--text btn--small" data-fd="cover-search">' + esc(t('cover.searchAgain')) + '</button>';
    var b = $('[data-fd="cover-search"]', line);
    if (b) b.addEventListener('click', function () { searchMoreCoversUi(s, true); });
  }
  function loadCoverPicker(s) {
    pendingUpload = null;
    api('GET', '/api/series/' + s.id + '/covers').then(function (r) {
      coverStart = { current: r.current, list: r.candidates, series: s };
      renderCoverPicker(s, r.candidates, r.current);
      var due = !r.searchedAt || Date.now() - Date.parse(r.searchedAt) > 7 * 86400000;
      if (due) return searchMoreCoversUi(s, false);
      var box = $('#cover-picker'), p = document.createElement('p');
      p.id = 'cover-more'; p.className = 'muted small cover-picker__more';
      if (box) box.after(p);
      searchedLine(s, r.searchedAt, null);
    }, function (e) { var box = $('#cover-picker'); if (box) box.innerHTML = '<p class="notice notice--error small">' + esc(A().errMsg(e)) + '</p>'; });
  }
  function pickCover(id) {
    if (!coverStart.list) return;
    var list = coverStart.list.concat(pendingUpload ? [{ id: 'upload', kind: 'upload' }] : []);
    renderCoverPicker(coverStart.series, list, id);
  }
  // An uploaded image is scaled down in the browser (longest side 1600 px) and sent with Save
  function readCoverFile(file) {
    if (!file || !/^image\//.test(file.type)) return;
    var reader = new FileReader();
    reader.onload = function () {
      var img = new Image();
      img.onload = function () {
        var scale = Math.min(1, 1600 / Math.max(img.width, img.height));
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale); canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        pendingUpload = file.type === 'image/png' && file.size < 2 * 1024 * 1024 && scale === 1 ? reader.result : canvas.toDataURL('image/jpeg', 0.9);
        pickCover('upload');
      };
      img.onerror = function () { formError(t('err.notAnImage')); };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }
  function editBook(id) {
    var b = cache.book[id].book, o = b.overrides || {};
    openForm({
      title: t('edit.bookTitle'),
      note: t('edit.blankKeeps'),
      fields: [
        { name: 'title', label: t('edit.title'), value: o.title || '', placeholder: b.title },
        { name: 'number', label: t('edit.number'), value: o.number || '', placeholder: b.number },
        { name: 'releaseDate', label: t('edit.releaseDate'), type: 'date', value: o.releaseDate || '', placeholder: b.releaseDate || '2024-03-15' },
        { name: 'summary', label: t('edit.summary'), type: 'textarea', value: o.summary || '', placeholder: b.summary }
      ],
      onSubmit: function (v) {
        return api('PATCH', '/api/books/' + id, v).then(function () { invalidate(); markStale(cache.series); A().toast(t('edit.saved')); refreshCurrent(); });
      }
    });
  }

  // Add a series to a collection / a book to a read list (existing one, or create a new one)
  function addTo(kind, itemId) {
    var isColl = kind === 'collection';
    var listUrl = isColl ? '/api/collections' : '/api/readlists';
    api('GET', listUrl + '?scope=mine').then(function (r) { // (only the user's own lists can be added to)
      var lists = isColl ? r.collections : r.readlists;
      var NEW = '__new';
      openForm({
        title: t(isColl ? 'series.addToCollection' : 'book.addToReadlist'),
        submitLabel: t('common.add'),
        fields: [
          { name: 'target', label: t(isColl ? 'coll.choose' : 'rl.choose'), type: 'select', value: lists.length ? lists[0].id : NEW,
            options: lists.map(function (l) { return { value: l.id, label: l.name }; }).concat([{ value: NEW, label: t(isColl ? 'coll.createNew' : 'rl.createNew') }]) },
          { name: 'name', label: t(isColl ? 'coll.newName' : 'rl.newName'), showWhen: { field: 'target', value: NEW } }
        ],
        onSubmit: function (v) {
          var add = {}; add[isColl ? 'addSeriesIds' : 'addBookIds'] = [itemId];
          var req;
          if (v.target === NEW) {
            if (!v.name) return Promise.reject({ code: 'nameRequired' });
            var body = { name: v.name }; body[isColl ? 'seriesIds' : 'bookIds'] = [itemId];
            req = api('POST', listUrl, body);
          } else {
            req = api('PATCH', listUrl + '/' + v.target, add);
          }
          return req.then(function (res) {
            var name = (res.collection || res.readlist).name;
            invalidate(); markStale(cache.series); markStale(cache.book);
            A().toast(t(isColl ? 'coll.added' : 'rl.added', { name: name }));
            refreshCurrent();
          });
        }
      });
    }, fail);
  }

  /* ================= IDENTIFY DIALOG ================= */
  var identifyFor = null, identifyPicks = {}, identifyCurrent = [];
  function openIdentify(id) {
    var d = cache.series[id];
    if (!d || !d.series) return;
    identifyFor = id;
    // Nothing picked yet: the picks replace what the work is matched with now (a wrong identification goes, and
    // the sites not picked are searched again with the picked entry's titles). "Keep the current matches of the
    // sites I don't pick" adds a site to them instead.
    identifyPicks = {};
    var md = d.series.metadata || {};
    identifyCurrent = (md.matches || []).map(function (m) { return { provider: m.provider, id: m.id, title: m.title || '', url: m.url || '', locked: (md.locked || []).some(function (l) { return l.provider === m.provider && String(l.id) === String(m.id); }) }; });
    var curBox = $('#identify-current');
    curBox.innerHTML = identifyCurrent.length ? '<span class="muted small">' + esc(t('meta.identifyNow')) + '</span> ' + identifyCurrent.map(function (m) {
      return '<span class="chip">' + esc(providerName(m.provider)) + ': ' + (m.url ? '<a href="' + esc(m.url) + '" target="_blank" rel="noopener noreferrer">' + esc(m.title || m.id) + '</a>' : esc(m.title || m.id)) + '</span>';
    }).join(' ') : '';
    curBox.hidden = !identifyCurrent.length;
    $('#identify-keep').checked = false;
    $('#identify-keep-wrap').hidden = !identifyCurrent.length;
    var lib = (A().state.libraries || []).filter(function (l) { return l.id === d.series.libraryId; })[0];
    loadProviders().then(function (all) {
      // Identify searches online sites: the ones enabled for this work's library are ticked; any can be added
      identifySources = libraryProviders(lib, all).filter(function (p) { return p.kind !== 'folder'; });
      renderIdentifySources('library');
      $('#identify-q').value = d.workTitle || d.series.title;
      $('#identify-error').hidden = true;
      $('#identify-results').innerHTML = '';
      $('#identify-dialog').showModal();
      updateIdentifyPicks();
      searchIdentify();
    });
  }
  // The sites to search, as checkboxes. which: 'library' (the library's enabled ones) | 'all' | 'none'
  var identifySources = [], identifySeq = 0, identifyTimer = null;
  function usableSource(p) { return !(p.needsKey && !p.keySet); }
  function renderIdentifySources(which) {
    $('#identify-sources').innerHTML = '<span class="identify__sources-label" id="identify-sources-label">' + esc(t('meta.searchIn')) + '</span>' +
      identifySources.map(function (p) {
        var ok = usableSource(p);
        var on = ok && (which === 'all' || (which === 'library' && p.enabled));
        return '<label class="identify__src' + (ok ? '' : ' is-off') + '"' + (ok ? '' : ' title="' + esc(t('meta.needsKey')) + '"') + '>' +
          '<input type="checkbox" data-src="' + esc(p.id) + '"' + (on ? ' checked' : '') + (ok ? '' : ' disabled') + ' />' + esc(p.catalog ? providerName(p.id) : p.name) + '</label>';
      }).join('') +
      '<span class="identify__src-actions">' +
        '<button type="button" class="btn btn--text btn--small" data-src-set="library">' + esc(t('meta.librarySources')) + '</button>' +
        '<button type="button" class="btn btn--text btn--small" data-src-set="all">' + esc(t('meta.allSources')) + '</button>' +
        '<button type="button" class="btn btn--text btn--small" data-src-set="none">' + esc(t('meta.noSources')) + '</button>' +
      '</span>';
    $('#identify-sources').setAttribute('aria-labelledby', 'identify-sources-label');
  }
  function identifyChecked() {
    return $$('#identify-sources input[data-src]').filter(function (c) { return c.checked; }).map(function (c) { return c.dataset.src; });
  }
  function searchIdentifySoon() { clearTimeout(identifyTimer); identifyTimer = setTimeout(searchIdentify, 500); }
  function searchIdentify() {
    clearTimeout(identifyTimer);
    var box = $('#identify-results');
    var id = identifyFor, seq = ++identifySeq;
    var picked = identifyChecked();
    $('#identify-error').hidden = true;
    if (!picked.length) { box.innerHTML = '<p class="muted">' + esc(t('meta.pickSource')) + '</p>'; updateIdentifyPicks(); return; }
    box.innerHTML = spinner;
    api('GET', '/api/series/' + id + '/metadata/search?' + Store.qs({ q: $('#identify-q').value.trim(), providers: picked.join(',') })).then(function (r) {
      if (identifyFor !== id || seq !== identifySeq) return;
      box.innerHTML = (r.errors.length ? '<p class="notice small">' + esc(r.errors.join('; ')) + '</p>' : '') +
        (r.results.length ? '<ul class="identify__list">' + r.results.map(function (x) {
          return '<li class="identify__item">' +
            '<div class="identify__cover">' + (x.cover ? '<img alt="" loading="lazy" referrerpolicy="no-referrer" src="' + esc(x.cover) + '" />' : '') + '</div>' +
            '<div class="identify__text"><strong>' + esc(x.title) + '</strong>' +
              '<span class="muted small">' + esc([x.providerName, x.type ? t('type.' + x.type) : '', x.year || ''].filter(Boolean).join(' · ')) + '</span>' +
              (x.altTitles && x.altTitles.length ? '<span class="muted small identify__alt">' + esc(x.altTitles.slice(0, 3).join(' · ')) + '</span>' : '') +
              (x.url ? '<a class="small" href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer">' + esc(t('meta.openSite')) + '</a>' : '') +
            '</div>' +
            '<button type="button" class="btn btn--outline btn--small identify__pick" data-identify="' + esc(x.provider) + '" data-mid="' + esc(x.id) + '" data-title="' + esc(x.title) + '" aria-pressed="false">' + esc(t('meta.select')) + '</button>' +
          '</li>';
        }).join('') + '</ul>' : '<p class="muted">' + esc(t('meta.noResults')) + '</p>');
      updateIdentifyPicks();
    }, function (e) { if (seq !== identifySeq) return; box.innerHTML = ''; $('#identify-error').textContent = A().errMsg(e); $('#identify-error').hidden = false; });
  }

  // Show which results are picked (one per site) and how many will be applied
  function updateIdentifyPicks() {
    $$('#identify-results [data-identify]').forEach(function (b) {
      var on = identifyPicks[b.dataset.identify] && identifyPicks[b.dataset.identify].id === b.dataset.mid;
      b.classList.toggle('is-selected', Boolean(on));
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.textContent = t(on ? 'meta.selected' : 'meta.select');
      b.closest('.identify__item').classList.toggle('is-selected', Boolean(on));
    });
    var n = Object.keys(identifyPicks).length;
    var btn = $('#identify-apply');
    btn.disabled = !n;
    btn.textContent = t('meta.useSelected', { count: n });
    $('#identify-picked').textContent = n ? t('meta.picked', { names: Object.keys(identifyPicks).map(providerName).join(', ') }) : '';
  }

  // One-shot settings of a library; a server that doesn't send them uses the default (on, library folder)
  function oneshotsOf(l) {
    var o = (l && l.oneshots) || {};
    return { folder: o.enabled === false ? '' : (o.folder || '') };
  }

  // The metadata providers (fetched once): names, kinds of works, API key needs
  var providersCache = null;
  function loadProviders() {
    if (providersCache) return Promise.resolve(providersCache);
    return api('GET', '/api/metadata/providers').then(function (r) { providersCache = r.providers; return providersCache; }, function () { return []; });
  }
  // A library's order and on/off for every provider (defaults for a new library or an older server)
  function libraryProviders(lib, all) {
    var saved = (lib && lib.metadata && lib.metadata.providers) || [];
    var seen = {};
    var list = saved.filter(function (p) { return all.some(function (x) { return x.id === p.id; }); }).map(function (p) { seen[p.id] = true; return { id: p.id, enabled: p.enabled !== false }; });
    all.forEach(function (p) { if (!seen[p.id]) list.push({ id: p.id, enabled: p.defaultOn }); });
    return list.map(function (p) { return Object.assign({}, all.filter(function (x) { return x.id === p.id; })[0], p); });
  }
  function providerRow(p) {
    var keyNote = p.needsKey && !p.keySet ? t('meta.needsKey') : p.optionalKey && !p.keySet ? t('meta.optionalKey') : '';
    var folder = p.kind === 'folder';
    var name = p.catalog ? providerName(p.id) : p.name;
    return '<li class="prov-item' + (folder ? ' prov-item--folder' : '') + '" data-id="' + esc(p.id) + '">' +
      '<label class="checkbox prov-item__check"><input type="checkbox"' + (p.enabled ? ' checked' : '') + ' aria-label="' + esc(name) + '" />' +
        '<span><strong>' + (folder ? icon('description') + ' ' : p.catalog ? icon('travel_explore') + ' ' : '') + esc(name) + '</strong>' +
        '<span class="prov-item__types">' + (folder ? esc(t('msrc.folderSourceNote', { folder: p.folder })) : p.catalog ? esc(t('meta.catalogSourceNote')) : p.types.map(function (ty) { return esc(t('type.' + ty)); }).join(', ')) + '</span>' +
        (keyNote ? '<span class="prov-item__note">' + esc(keyNote) + '</span>' : '') + '</span></label>' +
      '<span class="prov-item__move">' +
        '<button type="button" class="icon-btn icon-btn--sm" data-fd="prov-up" data-icon="arrow_upward" title="' + esc(t('meta.moveUp')) + '" aria-label="' + esc(t('meta.moveUp')) + '"></button>' +
        '<button type="button" class="icon-btn icon-btn--sm" data-fd="prov-down" data-icon="arrow_downward" title="' + esc(t('meta.moveDown')) + '" aria-label="' + esc(t('meta.moveDown')) + '"></button>' +
      '</span></li>';
  }

  // Network shares: what this server can do with them (Windows: signs in itself; Linux/macOS: mounted shares only)
  var netInfo = null;
  function loadNetInfo() {
    if (netInfo) return Promise.resolve(netInfo);
    return api('GET', '/api/fs/network').then(function (r) { netInfo = r; return r; }, function () { return { signIn: false, shares: [] }; });
  }
  // A network address typed as a folder: \\NAS\Comics, //NAS/Comics, smb://…, cifs://…, nfs://…
  var NET_PATH = '^(\\\\\\\\|//|smb://|cifs://|nfs://)';
  function libraryForm(lib) {
    Promise.all([loadProviders(), loadNetInfo()]).then(function (r) { libraryFormWith(lib, r[0], r[1]); });
  }
  function libraryFormWith(lib, all, net) {
    net = net || {};
    var login = lib && lib.share && lib.share.login;
    // (sign-in for a share that asks: on a Windows server, which signs in itself; elsewhere the system mounts it)
    var shareFields = net.signIn ? [
      { name: 'shareUser', label: t('share.user'), value: login ? login.user : '', placeholder: t('share.userPh'), autocomplete: 'off', help: t('share.userHelp'), showWhen: { field: 'root', match: NET_PATH } },
      { name: 'sharePassword', type: 'password', label: t('share.password'), placeholder: login && login.hasPassword ? t('share.passwordKept') : '', help: t('share.passwordHelp'), showWhen: { field: 'root', match: NET_PATH } }
    ] : [];
    var md = (lib && lib.metadata) || {};
    var metaFields = all.length ? [
      { name: 'metaProviders', label: t('meta.providers'), type: 'providers', value: libraryProviders(lib, all), help: t('meta.providersHelp') },
      { name: 'metaAutoFetch', label: t('meta.autoFetch'), type: 'checkbox', value: md.autoFetch !== false, help: t('meta.autoFetchHelp') },
      { name: 'metaCover', label: t('meta.cover'), type: 'select', value: md.cover || 'missing', help: t('meta.coverHelp'),
        options: ['missing', 'always', 'never'].map(function (v) { return { value: v, label: t('meta.cover.' + v) }; }) }
    ] : [];
    // Defaults for the library's works (each work can override them in its Edit dialog)
    var d = (lib && lib.defaults) || {};
    var dir = function (v) { return { value: v, label: t('series.direction.' + v) }; };
    var defaultFields = [
      { name: 'defSort', label: t('manage.defaultSort'), type: 'select', value: d.sort || 'title', help: t('manage.defaultSortHelp'),
        options: [{ value: 'title', label: t('lib.sortTitle') }, { value: 'added', label: t('lib.sortAdded') }, { value: 'updated', label: t('lib.sortUpdated') }, { value: 'rating', label: t('lib.sortRating') }] },
      { name: 'defBookOrder', label: t('order.libraryLabel'), type: 'select', value: d.bookOrder || 'asc', help: t('order.help'),
        options: [{ value: 'asc', label: t('order.asc') }, { value: 'desc', label: t('order.desc') }] },
      { name: 'defLayout', label: t('layout.libraryLabel'), type: 'select', value: d.bookLayout || 'tiles', help: t('layout.help'),
        options: [{ value: 'tiles', label: t('layout.tiles') }, { value: 'list', label: t('layout.list') }] },
      { name: 'defDirection', label: t('manage.defaultDirection'), type: 'select', value: d.readingDirection || '', help: t('manage.defaultDirectionHelp'),
        options: [{ value: '', label: t('manage.directionAuto') }, dir('ltr'), dir('rtl'), dir('vertical')] }
    ];
    openForm({
      title: t(lib ? 'manage.edit' : 'manage.add'),
      submitLabel: lib ? t('common.save') : t('manage.add'),
      fields: [
        { name: 'name', label: t('manage.name'), value: lib ? lib.name : '', placeholder: 'Comics' },
        { name: 'root', label: t('manage.folder'), type: 'folder', value: lib ? lib.root : '', placeholder: '/media/comics', help: t(net.signIn ? 'share.folderHelpWin' : 'share.folderHelp') }
      ].concat(shareFields, [
        // One-shots: on by default, using the library folder itself
        // Files directly in the library folder are always individual works; optionally one more folder
        { name: 'oneshotsFolder', label: t('manage.oneshotsFolderExtra'), value: lib ? oneshotsOf(lib).folder : '',
          placeholder: t('manage.oneshotsNone'), help: t('manage.oneshotsHelpExtra') }
      ], defaultFields, metaFields),
      onSubmit: function (v) {
        var body = { name: v.name, root: v.root, oneshotsFolder: v.oneshotsFolder, defaults: { sort: v.defSort, bookOrder: v.defBookOrder, bookLayout: v.defLayout, readingDirection: v.defDirection } };
        // (a network share's sign-in; an empty password keeps the one saved, an empty user name forgets it)
        if (net.signIn && new RegExp(NET_PATH, 'i').test(v.root)) body.shareLogin = { user: v.shareUser || '', password: v.sharePassword || '' };
        if (v.metaProviders) body.metadata = { providers: v.metaProviders, autoFetch: v.metaAutoFetch, cover: v.metaCover };
        var req = lib ? api('PATCH', '/api/libraries/' + lib.id, body) : api('POST', '/api/libraries', body);
        return req.then(function () {
          A().toast(t(lib ? 'manage.saved' : 'manage.created'));
          invalidate(); markStale(cache.series);
          cache.libs = {}; // the library's default order may have changed
          A().refreshLibraries();
          refreshCurrent();
        });
      }
    });
  }

  // The work's cover full size over the page; closes with a click anywhere, Esc or the close button, and
  // gives the focus back to the cover
  function openCoverZoom(src, from) {
    if (!src || document.querySelector('.lightbox')) return;
    var box = document.createElement('div');
    box.className = 'lightbox';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', t('series.coverZoom'));
    box.innerHTML = '<img class="lightbox__img" alt="" src="' + esc(src) + '" />' +
      '<button type="button" class="icon-btn lightbox__close" data-icon="close" aria-label="' + esc(t('common.close')) + '" title="' + esc(t('common.close')) + '"></button>';
    document.body.appendChild(box);
    renderIcons(box);
    var close = function () {
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('hashchange', close);
      if (box.parentNode) box.parentNode.removeChild(box);
      if (from && from.focus) from.focus();
    };
    var onKey = function (e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
    box.addEventListener('click', close);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('hashchange', close);
    $('.lightbox__close', box).focus();
  }

  function nameForm(titleKey, current, onSubmit) {
    openForm({ title: t(titleKey), fields: [{ name: 'name', label: t('manage.name'), value: current || '' }], onSubmit: function (v) {
      if (!v.name) return Promise.reject({ code: 'nameRequired' });
      return onSubmit(v.name);
    } });
  }

  function handleAction(btn) {
    var action = btn.dataset.lib, id = btn.dataset.id;
    var route = A().parseRoute();
    switch (action) {
      case 'more-series':
        btn.disabled = true;
        return fetchSeries(route, true);
      case 'scan-library':
        btn.disabled = true;
        return api('POST', '/api/libraries/' + id + '/scan', { full: btn.dataset.full === '1' }).then(function (r) {
          A().toast(t(!r.serviceRunning ? 'lib.scanQueuedStopped' : btn.dataset.full === '1' ? 'lib.fullScanStarted' : 'lib.scanStarted'));
          if (route.name === 'manage-libraries') manage.enter(route);
          else pollLibraryScan(id, route);
        }, fail);
      case 'proc-scan':
        btn.disabled = true;
        return api('POST', '/api/processes/scan-service/' + btn.dataset.op).then(function (r) {
          cache.processes.scanService = r.scanService;
          A().toast(t({ start: 'proc.started', stop: 'proc.stopped', restart: 'proc.restarted' }[btn.dataset.op]));
          A().renderPage();
        }, function (e) { btn.disabled = false; fail(e); });
      case 'config-defaults': {
        var c = cache.config;
        if (!c || !c.schema) return;
        Object.keys(c.schema).forEach(function (k) { var input = document.getElementById('cfg-' + k); if (input) input.value = c.schema[k].default; });
        return;
      }
      case 'config-clear-key': {
        if (!confirm(t('cfg.keyRemoveConfirm'))) return;
        var patch = {}; patch[btn.dataset.key] = null;
        return api('PATCH', '/api/config', patch).then(function (r) { cache.config = r; providersCache = null; A().toast(t('cfg.saved')); A().renderPage(); }, fail);
      }
      case 'series-delete': return deleteWork(id);
      case 'series-restore':
        return api('POST', '/api/series/' + id + '/restore', {}).then(function () {
          A().toast(t('del.restored')); invalidate(); markStale(cache.series); A().refreshLibraries(); refreshCurrent();
        }, fail);
      case 'cover-zoom': return openCoverZoom(btn.dataset.src, btn);
      case 'book-order': {
        var sv = cache.series[id] && cache.series[id].series;
        if (!sv) return;
        var nextOrder = bookOrderFor(sv) === 'desc' ? 'asc' : 'desc';
        try {
          if (nextOrder === (sv.bookOrder || 'asc')) localStorage.removeItem('thoth.order.' + id); // back to the default
          else localStorage.setItem('thoth.order.' + id, nextOrder);
        } catch (e) { /* no storage: just this view */ }
        return A().renderPage();
      }
      // ---- External catalog ----
      case 'cat-more': btn.disabled = true; return fetchCatalog(true);
      case 'cat-undo-apart': case 'cat-undo-dismiss':
        btn.disabled = true;
        return api('DELETE', '/api/catalog/corrections/' + (action === 'cat-undo-apart' ? 'apart?pair=' : 'dismissed?key=') + encodeURIComponent(btn.dataset.key)).then(function () { A().toast(t('cat.undone')); loadCatMerge(); }, fail);
      case 'cat-more-filters': { var cs = catState(); cs.more = !cs.more; return A().renderPage(); }
      case 'cat-view': {
        var cv = catState(); cv.view = btn.dataset.view === 'list' ? 'list' : 'grid';
        try { localStorage.setItem('thoth.catView', cv.view); } catch (e) { /* no storage */ }
        return A().renderPage();
      }
      case 'cat-clear-filters': { var cf = catState(); CAT_ADV.forEach(function (k) { cf[k] = ''; }); A().renderPage(); return fetchCatalog(); }
      case 'cat-clear-catalog': {
        // Clean crawl: the crawled data of every source, or of one, removed (settings kept), and optionally a
        // full crawl started right away
        var srcs = (catSourcesState().data || { sources: [] }).sources;
        return openForm({
          title: t('cat.cleanTitle'), submitLabel: t('cat.cleanSubmit'), note: t('cat.cleanNote'),
          fields: [
            { name: 'which', label: t('cat.cleanWhich'), type: 'select', value: btn.dataset.id || '',
              options: [{ value: '', label: t('cat.cleanAll', { count: srcs.length }) }].concat(srcs.map(function (s) { return { value: s.id, label: s.name + (s.job ? ' — ' + t('cat.cleanBusy') : '') }; })) },
            { name: 'crawl', type: 'checkbox', value: true, label: t('cat.cleanRecrawl'), help: t('cat.cleanRecrawlHelp') },
            { name: 'keepMerges', type: 'checkbox', value: true, label: t('cat.cleanKeepMerges'), help: t('cat.cleanKeepMergesHelp') },
            { name: 'confirm', label: t('cat.cleanType') }
          ],
          onSubmit: function (v) {
            if (v.confirm !== 'CLEAR') return Promise.reject({ code: 'confirmClear' });
            return api('POST', '/api/catalog/clear', { confirm: 'CLEAR', sources: v.which ? [v.which] : undefined, keepMerges: v.keepMerges, crawl: v.crawl }).then(function (r) {
              A().toast(t(r.crawls ? 'cat.cleanedCrawling' : 'cat.cleared', { count: r.removed, crawls: r.crawls }));
              cache.catalog = null; cache.catWork = null; catSourcesState().data = null;
              A().renderPage();
            });
          }
        });
      }
      case 'cat-all-chapters': {
        var cw = catWorkState(btn.dataset.work);
        if (cw) { cw.showAll = cw.showAll || {}; cw.showAll[btn.dataset.key] = true; A().renderPage(); }
        return;
      }
      case 'cat-edition': return catEditionDialog(btn.dataset.work, btn.dataset.key || null);
      case 'cat-unmerge':
        if (!confirm(t('cat.unmerge') + '?')) return;
        return api('DELETE', '/api/catalog/merge/' + encodeURIComponent(id)).then(function () {
          cache.catalog = null; cache.catMerge = null; location.hash = '#catalog';
        }, fail);
      case 'task-output': {
        var ts = tasksState();
        ts.open[id] = !ts.open[id];
        if (!ts.open[id]) return A().renderPage();
        return loadTasks().then(function () { A().renderPage(); });
      }
      case 'task-stop':
        btn.disabled = true;
        return api('POST', '/api/tasks/' + encodeURIComponent(id) + '/stop').then(function () { A().toast(t('proc.task.stopping')); }, function (e) { btn.disabled = false; fail(e); });
      case 'req-clear':
        if (!confirm(t('req.clearConfirm'))) return;
        return api('POST', '/api/requests/clear').then(function () { var rs = reqState(); rs.older = []; rs.routes = null; requestsPage.enter(A().parseRoute()); }, fail);
      case 'req-recording':
        btn.disabled = true;
        return api('POST', '/api/requests/recording', { on: id === 'on' }).then(function () { requestsPage.enter(A().parseRoute()); }, function (e) { btn.disabled = false; fail(e); });
      case 'req-route-open': { var ro = reqState(); ro.open[id] = !ro.open[id]; A().renderPage(); return; }
      case 'req-more': {
        var rq = reqState(), f = rq.f, shownN = rq.data.items.length + rq.older.length;
        btn.disabled = true;
        // (newest requests: older than the last shown; pages, or slowest first: after the ones shown)
        var byOffset = rq.grouped || f.sort === 'slowest';
        return api('GET', '/api/requests?' + Store.qs({ q: f.q || undefined, user: f.user || undefined, kind: f.kind || undefined, status: f.status || undefined, min: f.min || undefined, route: f.route || undefined, sort: f.sort !== 'recent' ? f.sort : undefined,
          group: rq.grouped ? 1 : undefined, before: byOffset ? undefined : id, offset: byOffset ? shownN : undefined, limit: 200 }))
          .then(function (r) {
            // (older ones: the list stops refreshing by itself while they're shown — Live starts it again)
            var have = {}; rq.data.items.concat(rq.older).forEach(function (x) { have[x.id] = true; });
            rq.older = rq.older.concat(r.items.filter(function (x) { return !have[x.id]; }));
            clearTimeout(rq.timer); A().renderPage();
          }, function (e) { btn.disabled = false; fail(e); });
      }
      case 'log-delete':
        if (!confirm(t('logs.deleteConfirm'))) return;
        return api('DELETE', '/api/logs/' + encodeURIComponent(id)).then(function () { logsPage.enter(A().parseRoute()); }, fail);
      case 'cat-ch-tab': { var cw = catWorkState(btn.dataset.work); if (cw) { cw.tab = id; A().renderPage(); } return; }
      case 'cat-files-crawl': {
        var fsx = catFilesState();
        btn.disabled = true;
        return api('POST', '/api/catalog/sources/' + encodeURIComponent(fsx.source) + '/crawl', { mode: btn.dataset.mode === 'full' ? 'full' : 'update' })
          .then(function () { A().toast(t(btn.dataset.mode === 'full' ? 'cat.files.fullStarted' : 'cat.files.crawlStarted')); catSourcesState().data = null; return loadCatFiles(); }, fail);
      }
      case 'cat-file-open': catFilesState().raw = false; return openSiteFile(id);
      case 'cat-file-raw': catFilesState().raw = true; return A().renderPage();
      case 'cat-cleanup-save': {
        var ct = $('#cat-cleanup');
        btn.disabled = true;
        return api('PUT', '/api/catalog/title-cleanup', { remove: ct ? ct.value.split(/\r?\n/) : [] }).then(function (r) {
          A().toast(t('cat.cleanupSaved', { count: r.affected, merged: r.merged }));
          catMergeState().cleanup = r; cache.catalog = null; loadCatMerge();
        }, function (e) { btn.disabled = false; fail(e); });
      }
      case 'cat-merge-check': return loadCatMerge();
      case 'cat-merge-auto':
        btn.disabled = true;
        return api('POST', '/api/catalog/merge/auto').then(function (r) {
          A().toast(t('cat.autoMerged', { count: r.merged })); cache.catalog = null; loadCatMerge();
        }, function (e) { btn.disabled = false; fail(e); });
      case 'cat-split':
        return api('POST', '/api/catalog/merge/' + encodeURIComponent(id) + '/split', { key: btn.dataset.key }).then(function (r) {
          A().toast(t('cat.splitDone')); cache.catalog = null; cache.catWork = null;
          if (A().parseRoute().param === 'merge' || A().parseRoute().param === 'merged') return loadCatMerge();
          // On the work's page: what's left of it (the group, or the one work left)
          var next = '#catalog/work?key=' + encodeURIComponent(r.groupId ? 'g:' + r.groupId : r.keys[0]);
          if (location.hash === next) refreshCurrent(); else location.hash = next;
        }, fail);
      case 'cat-unmerge-group':
        if (!confirm(t('cat.unmerge') + '?')) return;
        return api('DELETE', '/api/catalog/merge/' + encodeURIComponent(id)).then(function () { cache.catalog = null; loadCatMerge(); }, fail);
      case 'cat-merge-go': {
        var cm = catMergeState(), gk = btn.dataset.key, csec = btn.closest('.merge-group');
        var cplan = csec ? boardPlan(csec) : [];
        if (!cplan.length) return A().toast(t('files.mergeNothing'));
        var cg = cm.data.groups.filter(function (x) { return x.key === gk; })[0], ctitle = {};
        var cname = {};
        (cg ? cg.works : []).forEach(function (w) { ctitle[w.key] = w.title + ' (' + w.source + ')'; cname[w.key] = w.title; });
        // (several merges: what will be done, confirmed first)
        if (cplan.length > 1 && !confirm(t('files.mergePlanConfirm', { count: cplan.length }) + '\n\n' + cplan.map(function (x) { return t('cat.mergePlanLine', { count: x.ids.length, title: ctitle[x.keep] || x.keep }); }).join('\n') + '\n\n' + t('files.mergePlanApart'))) return;
        btn.disabled = true;
        return api('POST', '/api/catalog/merge-plan', { merges: cplan.map(function (x) { return { keys: x.ids, primary: x.keep, title: cname[x.keep] || undefined }; }) }).then(function () {
          A().toast(t(cplan.length > 1 ? 'cat.mergesDone' : 'common.saved', { count: cplan.length }));
          catSuggDone(gk);
          cache.catalog = null;
          A().renderPage();
          // (Saved merges: the new ones there too)
          api('GET', '/api/catalog/merged?' + Store.qs({ source: cm.source || undefined, chapters: cm.chapters || undefined })).then(function (r) { cm.merged = r; if (isCatalogRoute()) A().renderPage(); }, function () {});
        }, function (e) { btn.disabled = false; fail(e); });
      }
      case 'cat-merge-compare':
      case 'cat-merge-compare-all': {
        var cms = catMergeState(), cjobs = cms.cmpJobs || (cms.cmpJobs = {});
        // All: the server takes every suggestion these filters show (all pages) not compared yet; a task in Processes
        var all = action === 'cat-merge-compare-all';
        var cbody = all ? { all: true, source: cms.source || undefined, chapters: cms.chapters || undefined, certainty: cms.certainty || undefined, works: cms.size || undefined } : { keys: [btn.dataset.key] };
        btn.disabled = true;
        return api('POST', '/api/catalog/merge-suggestions/compare', cbody).then(function (r) {
          btn.disabled = false;
          if (all && !r.queued) return A().toast(t('cat.compareNone'));
          if (!all) cjobs[btn.dataset.key] = { state: 'queued' };
          if (all) A().toast(t('cat.compareStarted', { count: r.queued }));
          A().renderPage(); pollCompare();
        }, function (e) { btn.disabled = false; fail(e); });
      }
      case 'cat-merge-dismiss': {
        var dk = btn.dataset.key;
        return api('POST', '/api/catalog/merge-suggestions/dismiss', { key: dk }).then(function () {
          catSuggDone(dk); A().renderPage();
        }, fail);
      }
      case 'cat-src-add': return openSourceWizard(null);
      case 'cat-src-edit': return openSourceWizard(catSourcesState().data.sources.filter(function (s) { return s.id === id; })[0]);
      case 'cat-tpl-toggle': {
        var ts0 = catSourcesState();
        ts0.tplOpen = !ts0.tplOpen;
        if (ts0.tplOpen) ts0.tplError = null;
        return A().renderPage();
      }
      case 'cat-tpl-add': {
        // A new source with a template's settings: its name, the site's address (engines), the languages, and
        // whether to crawl it now
        var tpl = (catSourcesState().templates || []).filter(function (x) { return x.id === id; })[0];
        if (!tpl) return;
        var tf = [{ name: 'name', label: t('cat.tpl.name'), value: tpl.needsUrl ? '' : tpl.name, placeholder: tpl.needsUrl ? t('cat.tpl.namePh') : '' }];
        if (tpl.needsUrl) tf.push({ name: 'baseUrl', label: t('cat.tpl.siteUrl'), placeholder: 'https://', help: t('cat.tpl.siteUrlHelp') });
        tf.push({ name: 'languages', label: t('cat.tpl.languages'), value: (tpl.settings && tpl.settings.languages) || '', help: t('cat.tpl.languagesHelp') });
        tf.push({ name: 'crawl', type: 'checkbox', value: true, label: t('cat.tpl.crawlNow') });
        return openForm({
          title: t('cat.tpl.addTitle', { name: tpl.name }), submitLabel: t('cat.tpl.add'), note: tpl.description, fields: tf,
          onSubmit: function (v) {
            return api('POST', '/api/catalog/sources', { template: tpl.id, name: v.name, baseUrl: v.baseUrl, languages: v.languages }).then(function (r) {
              A().toast(t('cat.tpl.added', { name: r.source.name }));
              var st2 = catSourcesState(); st2.templates = null; st2.tplOpen = false;
              return v.crawl ? api('POST', '/api/catalog/sources/' + r.source.id + '/crawl', { mode: 'full' }).catch(fail) : null;
            }).then(function () { loadCatSources(); });
          }
        });
      }
      case 'cat-tpl-export':
        // (a file to keep or give to another Thoth: the template's settings, never a source's access cookies)
        return api('GET', '/api/catalog/site-templates/' + encodeURIComponent(id)).then(function (r) {
          var blob = new Blob([JSON.stringify(r.template, null, 2)], { type: 'application/json' });
          var a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = 'thoth-template-' + String(r.template.name || id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '.json';
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
        }, fail);
      case 'cat-tpl-delete':
        if (!confirm(t('cat.tpl.deleteConfirm'))) return;
        return api('DELETE', '/api/catalog/site-templates/' + encodeURIComponent(id)).then(function () { catSourcesState().templates = null; A().renderPage(); }, fail);
      case 'cat-tpl-import':
        return openForm({
          title: t('cat.tpl.importTitle'), submitLabel: t('cat.tpl.import'), note: t('cat.tpl.importNote'),
          fields: [{ name: 'json', label: t('cat.tpl.importLabel'), type: 'textarea', rows: 10 }],
          onSubmit: function (v) {
            var j;
            try { j = JSON.parse(v.json); } catch (e) { return Promise.reject(t('cat.tpl.notJson')); }
            if (!j || typeof j !== 'object' || !j.settings) return Promise.reject(t('cat.tpl.notTemplate'));
            return api('POST', '/api/catalog/site-templates', j).then(function (r) {
              A().toast(t('cat.tpl.imported', { name: r.template.name }));
              catSourcesState().templates = null; A().renderPage();
            });
          }
        });
      case 'cat-src-template': {
        var ssrc = ((catSourcesState().data || { sources: [] }).sources).filter(function (s) { return s.id === id; })[0];
        if (!ssrc) return;
        return openForm({
          title: t('cat.tpl.save'), submitLabel: t('common.save'), note: t('cat.tpl.saveNote'),
          fields: [{ name: 'name', label: t('cat.tpl.name'), value: ssrc.name }, { name: 'description', label: t('cat.tpl.description'), type: 'textarea', rows: 3 }],
          onSubmit: function (v) {
            return api('POST', '/api/catalog/site-templates', { sourceId: id, name: v.name, description: v.description }).then(function (r) {
              A().toast(t('cat.tpl.saved', { name: r.template.name }));
              var st3 = catSourcesState(); st3.templates = null; st3.tplOpen = true; A().renderPage();
            });
          }
        });
      }
      case 'cat-src-delete':
        if (!confirm(t('cat.deleteConfirm'))) return;
        return api('DELETE', '/api/catalog/sources/' + id).then(function () { cache.catalog = null; loadCatSources(); }, fail);
      case 'cat-src-crawl':
        btn.disabled = true;
        return api('POST', '/api/catalog/sources/' + id + '/crawl', { mode: btn.dataset.mode }).then(function () { loadCatSources(); }, function (e) { btn.disabled = false; fail(e); });
      case 'cat-src-stop':
        btn.disabled = true;
        return api('POST', '/api/catalog/sources/' + id + '/stop', {}).then(function () { setTimeout(loadCatSources, 800); }, fail);
      case 'cat-src-test': {
        var ss = catSourcesState(), src = ss.data.sources.filter(function (s) { return s.id === id; })[0];
        ss.tests[id] = { loading: true }; A().renderPage();
        return api('POST', '/api/catalog/sources/test', src).then(function (r) { ss.tests[id] = { test: r.test }; }, function (e) { ss.tests[id] = { error: e }; })
          .then(function () { if (isCatalogRoute()) A().renderPage(); });
      }
      case 'ren-check': renameState().result = null; return runRenamePreview();
      // File management: delete one of two files competing for a name, or all of them at once
      case 'files-del':
      case 'files-replace':
      case 'files-del-all': {
        var fs2 = renameState(), bodyDel, question;
        if (action === 'files-del-all') {
          bodyDel = { allExists: true, library: fs2.library, keep: btn.dataset.keep };
          question = t(btn.dataset.keep === 'renamed' ? 'files.confirmAllExisting' : 'files.confirmAllRenamed', { count: fs2.data.exists });
        } else {
          bodyDel = { items: [{ bookId: id, replace: action === 'files-replace' }] };
          question = t('files.confirmDelete', { name: btn.dataset.name });
        }
        if (!confirm(question)) return;
        btn.disabled = true;
        return api('POST', '/api/files/delete', bodyDel).then(function (r) {
          fs2.job = r.job; fs2.result = null;
          A().renderPage();
          pollRenameJob();
        }, function (e) { btn.disabled = false; fail(e); });
      }
      case 'merge-check': mergeState().result = null; return loadMergeSuggestions();
      case 'merge-go': return btn.dataset.key === 'manual' ? startMerge('manual') : startBoardMerge(btn.dataset.key, btn);
      case 'sel-toggle': return selToggle(btn.dataset.scope);
      case 'sel-start': return sel.scope === btn.dataset.scope ? null : selToggle(btn.dataset.scope); // (the floating Select)
      case 'sel-clear': sel.items = {}; return markSelection();
      case 'sel-all': $$(SEL_CARDS).forEach(function (c) { var sid = selIdOf(c); if (sid && !sel.items[sid] && !c.classList.contains('is-merging')) selPick(c); }); return markSelection();
      case 'sel-merge': return selMerge();
      case 'merge-split': {
        var sp = btn.closest('.merge-group');
        if (!sp) return;
        var on = !sp.classList.contains('is-split');
        sp.classList.toggle('is-split', on);
        btn.lastChild.textContent = t(on ? 'files.mergeOne' : 'files.mergeSplit');
        btn.setAttribute('aria-pressed', on);
        boardProposeParts(sp, on);
        return boardSync(sp, null);
      }
      case 'merge-dismiss': {
        var ms = mergeState(), key = btn.dataset.key;
        return api('POST', '/api/files/merge-suggestions/dismiss', { key: key }).then(function () {
          ms.data.groups = ms.data.groups.filter(function (g) { return g.key !== key; });
          ms.data.total--;
          A().renderPage();
        }, fail);
      }
      case 'merge-add': {
        var ma = mergeState();
        var w = (ma.found || []).filter(function (x) { return x.id === id; })[0];
        if (w && !ma.manual.some(function (x) { return x.id === id; })) ma.manual.push(w);
        if (!ma.manualTarget || !ma.manual.some(function (x) { return x.id === ma.manualTarget; })) {
          var firstFolder = ma.manual.filter(function (x) { return !x.oneshot; })[0];
          ma.manualTarget = firstFolder ? firstFolder.id : null;
        }
        return A().renderPage();
      }
      case 'merge-clear': { var mc = mergeState(); mc.manual = []; mc.manualTarget = null; return A().renderPage(); }
      case 'merge-combine': return startCombine();
      case 'merge-up': case 'merge-down': {
        // (among the list's one-shots: swapped with the one before / after)
        var mo = mergeState(), list = mo.manual, ones = list.filter(function (x) { return x.oneshot; });
        var at = ones.map(function (x) { return x.id; }).indexOf(id), to = at + (action === 'merge-up' ? -1 : 1);
        if (at < 0 || to < 0 || to >= ones.length) return;
        var a = list.indexOf(ones[at]), b = list.indexOf(ones[to]);
        list[a] = ones[to]; list[b] = ones[at];
        return A().renderPage();
      }
      case 'ren-apply': {
        var rs = renameState();
        var nPick = renameSelectedCount(rs);
        if (!nPick || !confirm(t('ren.confirm', { count: nPick }))) return;
        // Everything (but the unticked ones): the server takes its own list; otherwise the ticked ones
        var body = rs.mode === 'all'
          ? { all: true, library: rs.library, exclude: Object.keys(rs.excluded), include: Object.keys(rs.guessPicked), renameJson: rs.renameJson }
          : { items: rs.data.items.filter(function (x) { return (x.status === 'ok' && rs.selected[x.bookId]) || (x.status === 'guess' && rs.guessPicked[x.bookId]); }).map(function (x) { return { bookId: x.bookId, toName: x.toName, from: x.from }; }), renameJson: rs.renameJson };
        btn.disabled = true;
        return api('POST', '/api/rename/apply', body).then(function (r) {
          rs.job = r.job; rs.result = null;
          A().toast(t('ren.queued'));
          A().renderPage();
          pollRenameJob();
        }, function (e) { btn.disabled = false; fail(e); });
      }
      case 'msrc-add': return folderSourceForm(null);
      case 'msrc-edit': return folderSourceForm(cache.msrc.folder.filter(function (s) { return s.id === id; })[0]);
      case 'msrc-check': return runCheck(id);
      case 'msrc-apply':
        btn.disabled = true;
        return api('POST', '/api/metadata/sources/' + id + '/apply').then(function () {
          A().toast(t('msrc.applied')); invalidate(); markStale(cache.series); markStale(cache.book); btn.disabled = false;
        }, function (e) { btn.disabled = false; fail(e); });
      case 'msrc-delete': {
        var src = cache.msrc.folder.filter(function (s) { return s.id === id; })[0];
        if (!confirm(t('msrc.confirmDelete', { name: src.name }))) return;
        return api('DELETE', '/api/metadata/sources/' + id).then(function () {
          A().toast(t('msrc.deleted')); providersCache = null; invalidate(); markStale(cache.series); markStale(cache.book); refreshCurrent();
        }, fail);
      }
      case 'msrc-search': {
        var input = document.querySelector('[data-msrc-q="' + id + '"]');
        var q = input ? input.value.trim() : '';
        if (!q) { if (input) input.focus(); return; }
        cache.msrcSearch = cache.msrcSearch || {};
        var box = document.querySelector('[data-msrc-results="' + id + '"]');
        cache.msrcSearch[id] = { loading: true };
        if (box) box.innerHTML = searchReport(cache.msrcSearch[id]);
        return api('GET', '/api/metadata/sources/' + id + '/search?q=' + encodeURIComponent(q)).then(function (r) { cache.msrcSearch[id] = r.results; }, function (e) { cache.msrcSearch[id] = { error: e }; })
          .then(function () { var b2 = document.querySelector('[data-msrc-results="' + id + '"]'); if (b2) b2.innerHTML = searchReport(cache.msrcSearch[id]); });
      }
      case 'library-metadata':
        btn.disabled = true;
        return api('POST', '/api/libraries/' + id + '/metadata', { mode: btn.dataset.mode || 'stale' }).then(function (r) {
          A().toast(r.queued ? t('meta.queued', { count: r.queued }) : t('meta.nothingToDo'));
          btn.disabled = false;
        }, function (e) { btn.disabled = false; fail(e); });
      case 'meta-refresh':
        btn.disabled = true;
        A().toast(t('meta.refreshing'));
        return api('POST', '/api/series/' + id + '/metadata/refresh').then(function (r) {
          A().toast(r.series.metadata && r.series.metadata.matched ? t('meta.refreshed') : t('meta.noMatchToast'));
          invalidate(); markStale(cache.series); refreshCurrent();
        }, function (e) { btn.disabled = false; fail(e); });
      case 'meta-identify': return openIdentify(id);
      // "Not this work": a catalog work wrongly matched with a library work (both pages); Undo puts it back
      case 'cat-unmatch':
      case 'cat-rematch':
        if (action === 'cat-unmatch' && !confirm(t('cat.unmatchConfirm', { title: btn.dataset.title || '' }))) return;
        btn.disabled = true;
        return api('POST', '/api/catalog/in-library/unmatch', { series: id, key: btn.dataset.key, undo: action === 'cat-rematch' }).then(function () {
          A().toast(t(action === 'cat-unmatch' ? 'cat.unmatchedDone' : 'cat.rematchedDone'));
          cache.catWork = {}; cache.catalog = null; markStale(cache.series); refreshCurrent();
        }, function (e) { btn.disabled = false; fail(e); });
      case 'meta-clear':
        if (!confirm(t('meta.clearConfirm'))) return;
        return api('DELETE', '/api/series/' + id + '/metadata').then(function () {
          A().toast(t('meta.cleared')); invalidate(); markStale(cache.series); refreshCurrent();
        }, fail);
      case 'proc-server-restart':
        if (!confirm(t('proc.serverRestartConfirm'))) return;
        btn.disabled = true;
        return api('POST', '/api/processes/server/restart').then(waitForServerRestart, function (e) { btn.disabled = false; fail(e); });
      case 'series-toggle-read':
        return api('POST', '/api/series/' + id + '/progress', { completed: !btn.dataset.done }).then(function () {
          A().toast(t(btn.dataset.done ? 'series.markedUnread' : 'series.markedRead'));
          invalidate(); refreshCurrent();
        }, fail);
      case 'book-toggle-read':
        return (btn.dataset.done ? api('DELETE', '/api/books/' + id + '/progress') : Store.setProgress(id, Number(btn.dataset.pages) || 1, true)).then(function () {
          A().toast(t(btn.dataset.done ? 'series.markedUnread' : 'series.markedRead'));
          invalidate(); markStale(cache.series); refreshCurrent();
        }, fail);
      case 'series-edit': return editSeries(id);
      case 'book-edit': return editBook(id);
      case 'series-add-collection': return addTo('collection', id);
      case 'book-add-readlist': return addTo('readlist', id);
      case 'collection-new':
        return nameForm('coll.new', '', function (name) {
          return api('POST', '/api/collections', { name: name }).then(function (r) { A().toast(t('coll.created')); invalidate(); location.hash = '#collection/' + r.collection.id; });
        });
      case 'readlist-new':
        return nameForm('rl.new', '', function (name) {
          return api('POST', '/api/readlists', { name: name }).then(function (r) { A().toast(t('rl.created')); invalidate(); location.hash = '#readlist/' + r.readlist.id; });
        });
      case 'collection-rename':
        return nameForm('coll.rename', cache.collection[id].name, function (name) {
          return api('PATCH', '/api/collections/' + id, { name: name }).then(function () { invalidate(); refreshCurrent(); });
        });
      case 'readlist-rename':
        return nameForm('coll.rename', cache.readlist[id].name, function (name) {
          return api('PATCH', '/api/readlists/' + id, { name: name }).then(function () { invalidate(); refreshCurrent(); });
        });
      case 'backup-import': return importBackup();
      case 'backup-cancel': cache.backup = null; return A().renderPage();
      case 'collection-public':
      case 'readlist-public': {
        var isC = action === 'collection-public', on = btn.dataset.public === '1';
        return api('PATCH', (isC ? '/api/collections/' : '/api/readlists/') + id, { public: on }).then(function () {
          A().toast(t(on ? 'list.nowPublic' : 'list.nowPrivate')); invalidate(); markStale(cache.collections); markStale(cache.readlists); refreshCurrent();
        }, fail);
      }
      case 'collection-delete':
        if (!confirm(t('coll.confirmDelete', { name: cache.collection[id].name }))) return;
        return api('DELETE', '/api/collections/' + id).then(function () { A().toast(t('coll.deleted')); invalidate(); location.hash = '#collections'; }, fail);
      case 'readlist-delete':
        if (!confirm(t('rl.confirmDelete', { name: cache.readlist[id].name }))) return;
        return api('DELETE', '/api/readlists/' + id).then(function () { A().toast(t('rl.deleted')); invalidate(); location.hash = '#readlists'; }, fail);
      case 'collection-remove-series':
        return api('PATCH', '/api/collections/' + route.param, { removeSeriesIds: [id] }).then(function () { A().toast(t('coll.removed')); invalidate(); refreshCurrent(); }, fail);
      case 'readlist-remove-book':
        return api('PATCH', '/api/readlists/' + route.param, { removeBookIds: [id] }).then(function () { A().toast(t('rl.removed')); invalidate(); refreshCurrent(); }, fail);
      case 'readlist-move': {
        var ids = cache.readlist[route.param].books.map(function (b) { return b.id; });
        var i = ids.indexOf(id), j = i + Number(btn.dataset.dir);
        if (i < 0 || j < 0 || j >= ids.length) return;
        ids.splice(j, 0, ids.splice(i, 1)[0]);
        return api('PATCH', '/api/readlists/' + route.param, { bookIds: ids }).then(function () { refreshCurrent(); }, fail);
      }
      case 'library-add': return libraryForm(null);
      case 'library-edit': return libraryForm(cache.manage.libraries.filter(function (l) { return l.id === id; })[0]);
      case 'library-delete': {
        var lib = cache.manage.libraries.filter(function (l) { return l.id === id; })[0];
        if (!confirm(t('manage.confirmDelete', { name: lib.name }))) return;
        return api('DELETE', '/api/libraries/' + id).then(function () {
          A().toast(t('manage.deleted')); invalidate(); A().refreshLibraries(); refreshCurrent();
        }, fail);
      }
    }
  }

  // After "Scan library" on a library page: refresh the grid when the scan ends
  function pollLibraryScan(id, route) {
    Store.later(function () {
      if (location.hash !== route.hash) return; // left the page
      Store.libraries().then(function (r) {
        A().state.libraries = r.libraries;
        var l = r.libraries.filter(function (x) { return x.id === id; })[0];
        if (l && l.scanning) return pollLibraryScan(id, route);
        invalidate();
        A().refreshLibraries();
        if (location.hash === route.hash) { A().renderPage(); library.enter(route); }
      });
    }, 1200);
  }

  function bind() {
    bindSelection();
    document.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-lib]');
      if (btn && !btn.disabled && ($('#content').contains(btn) || btn.closest('#select-bar') || btn.id === 'sel-fab')) { e.preventDefault(); handleAction(btn); }
    });
    // Broken cover image → show the placeholder underneath
    document.addEventListener('error', function (e) {
      if (e.target.classList && e.target.classList.contains('cover__img')) e.target.classList.add('is-broken');
    }, true);

    $('#form-dialog-form').addEventListener('submit', function (e) {
      e.preventDefault();
      if (!formState) return;
      var btn = $('#form-dialog-submit');
      btn.disabled = true;
      $('#form-dialog-error').hidden = true;
      Promise.resolve().then(function () { return formState.onSubmit(formValues()); }).then(function () {
        $('#form-dialog').close();
      }, formError).then(function () { btn.disabled = false; });
    });
    $('#form-dialog-cancel').addEventListener('click', function () { $('#form-dialog').close(); });

    $('#identify-form').addEventListener('submit', function (e) { e.preventDefault(); searchIdentify(); });
    // Sources ticked or unticked: searched again a moment later (several can be changed first)
    $('#identify-sources').addEventListener('change', function (e) { if (e.target.closest('input[data-src]')) searchIdentifySoon(); });
    $('#identify-sources').addEventListener('click', function (e) {
      var b = e.target.closest('[data-src-set]');
      if (!b) return;
      renderIdentifySources(b.dataset.srcSet);
      searchIdentify();
    });
    $('#identify-close').addEventListener('click', function () { $('#identify-dialog').close(); });
    // Picking matches: one per site, several sites at once; "Use selected" applies them together
    $('#identify-results').addEventListener('click', function (e) {
      var b = e.target.closest('[data-identify]');
      if (!b) return;
      var site = b.dataset.identify, id = b.dataset.mid;
      if (identifyPicks[site] && identifyPicks[site].id === id) delete identifyPicks[site];
      else identifyPicks[site] = { provider: site, id: id, title: b.dataset.title || '' };
      updateIdentifyPicks();
    });
    $('#identify-apply').addEventListener('click', function () {
      var picks = Object.keys(identifyPicks).map(function (k) { return { provider: identifyPicks[k].provider, id: identifyPicks[k].id }; });
      if (!picks.length) return;
      // Keep: the current matches of the sites not picked are kept as picks too (adding a site); else the picks
      // replace the work's identification
      var keep = $('#identify-keep').checked;
      if (keep) identifyCurrent.forEach(function (m) { if (!identifyPicks[m.provider]) picks.push({ provider: m.provider, id: m.id }); });
      var btn = $('#identify-apply');
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner spinner--sm"></span>';
      api('POST', '/api/series/' + identifyFor + '/metadata/identify', { matches: picks, replace: !keep }).then(function (r) {
        $('#identify-dialog').close();
        if (r && r.task) {
          // Several sites: it runs in the background as a task; the work's page is refreshed when it ends
          A().toast(t('meta.identifyBackground'));
          followTask(r.task, function (tk) {
            A().toast(t(tk.status === 'done' ? 'meta.identified' : 'meta.identifyFailed'));
            invalidate(); markStale(cache.series); refreshCurrent();
          });
          return;
        }
        A().toast(t('meta.identified'));
        invalidate(); markStale(cache.series); refreshCurrent();
      }, function (err) {
        updateIdentifyPicks();
        $('#identify-error').textContent = A().errMsg(err); $('#identify-error').hidden = false;
      });
    });
    $('#form-dialog-fields').addEventListener('change', function (e) {
      if (e.target.id === 'cover-upload') { readCoverFile(e.target.files && e.target.files[0]); e.target.value = ''; return; }
      syncShowWhen();
    });
    // (fields shown for what's being typed: a network share's sign-in for a network address)
    $('#form-dialog-fields').addEventListener('input', function (e) { if (e.target.name === 'root') syncShowWhen(); });
    $('#form-dialog-fields').addEventListener('click', function (e) {
      var pick = e.target.closest('[data-pick]');
      if (pick) return pickCover(pick.dataset.pick);
      var b = e.target.closest('[data-fd]');
      if (!b) return;
      if (b.dataset.fd === 'prov-up' || b.dataset.fd === 'prov-down') {
        var li = b.closest('.prov-item');
        var other = b.dataset.fd === 'prov-up' ? li.previousElementSibling : li.nextElementSibling;
        // Folder sources stay above online sites (the server keeps that order anyway)
        var isFolder = function (x) { return x && x.classList.contains('prov-item--folder'); };
        if (other && isFolder(li) !== isFolder(other)) { A().toast(t('msrc.foldersFirst')); return; }
        if (other) { if (b.dataset.fd === 'prov-up') li.parentNode.insertBefore(li, other); else li.parentNode.insertBefore(other, li); }
        b.focus();
        return;
      }
      var input = $('#form-dialog-fields input[name="root"]');
      if (b.dataset.fd === 'browse') browseFolders(input.value);
      if (b.dataset.fd === 'open' || b.dataset.fd === 'up') browseFolders(b.dataset.path);
      if (b.dataset.fd === 'use') { input.value = b.dataset.path; $('#folder-browser').hidden = true; input.focus(); syncShowWhen(); }
    });
  }

  // Building blocks other page scripts use (js/downloads.js)
  window.LibraryUI = { progressBar: progressBar, emptyState: emptyState, fmtSize: fmtSize, sourceIconHtml: sourceIconHtml };
  window.LibraryPages = {
    home: home, library: library, series: series, book: book, search: search,
    collections: collections, collection: collection, readlists: readlists, readlist: readlist,
    'manage-libraries': manage,
    'metadata-sources': metadataSources,
    files: renamePage,
    catalog: catalogPage,
    rename: renamePage,
    processes: processes,
    logs: logsPage,
    requests: requestsPage,
    'server-settings': serverSettings,
    read: { render: function () { return ''; }, title: function () { return t('reader.title'); } },
    reset: reset,
    invalidate: function () { invalidate(); markStale(cache.series); markStale(cache.book); }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();
})();
