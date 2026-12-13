/*
 * API client for the Thoth server (accounts, profile, user management, updates).
 * Sign-in uses an HttpOnly session cookie set by the server.
 * Only the theme/language shown on the sign-in screen are kept in this browser.
 */
(function () {
  var PREFS_KEY = 'thoth.prefs';

  // The page being looked at (a new one each time the address changes): sent with every request, so the server's
  // Requests page (Processes → Requests) groups what each page asked for — its covers and files come along by
  // themselves. (Registered before the pages' own listener: their first requests already carry the new page.)
  var view = { id: '', page: '' };
  var here = function () { return (typeof location !== 'undefined' && location.hash) || ''; };
  function newView() { view = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), page: here() || '#' }; }
  newView();
  if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('hashchange', newView);

  async function request(method, url, body) {
    var res;
    var headers = method === 'GET' ? {} : { 'Content-Type': 'application/json' };
    headers['X-Thoth-View'] = view.id;
    // (the address now: the app may set its first one without a page change)
    headers['X-Thoth-Page'] = encodeURIComponent((here() || view.page).slice(0, 300));
    try {
      res = await fetch(url, {
        method: method,
        credentials: 'same-origin',
        headers: headers,
        body: method === 'GET' ? undefined : JSON.stringify(body || {})
      });
    } catch (e) {
      throw { code: 'offline', status: 0 };
    }
    var data = null;
    try { data = await res.json(); } catch (e) { /* not JSON */ }
    if (!res.ok || !data) {
      var err = { code: (data && data.error) || (res.status === 404 ? 'offline' : 'internal'), message: data && data.message, status: res.status, help: data && data.help || null };
      if (res.status === 401 && typeof Store.onUnauthenticated === 'function' && url !== '/api/login') Store.onUnauthenticated();
      throw err;
    }
    return data;
  }

  function readPrefs() {
    try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch (e) { return {}; }
  }

  // A page that checks the server again every few seconds (scans, crawls, downloads, tasks): in a tab that isn't
  // shown the check waits until the tab is shown again, so many open tabs don't keep the server busy for nothing.
  // later(fn, ms) → a timer id (clearTimeout works until the time is up)
  var shownWaiting = [];
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    var list = shownWaiting; shownWaiting = [];
    list.forEach(function (fn) { try { fn(); } catch (e) { setTimeout(function () { throw e; }); } });
  });
  function later(fn, ms) {
    return setTimeout(function () { if (document.hidden) shownWaiting.push(fn); else fn(); }, ms);
  }

  // Catalog lists, a page at a time ("Load more"). A work is never shown twice: an entry that is the same work as one
  // shown (the same key, one of its sites or versions — a merge made meanwhile turns several entries into one) takes
  // that one's place. When the list changed since what's shown was read (its version: a merge, a crawl), it's read
  // again from the start as far as shown plus a page, so nothing is repeated or skipped.
  // catalogPage(params, shown, ver) → Promise { items, total, ver }
  var catKeys = function (it) {
    return [it.key].concat((it.sources || []).map(function (x) { return x.key; }), (it.versions || []).map(function (v) { return v.key; }));
  };
  function joinWorks(shown, more) {
    var out = shown.slice(), at = {};
    out.forEach(function (it, i) { catKeys(it).forEach(function (k) { at[k] = i; }); });
    more.forEach(function (it) {
      var hit = null;
      catKeys(it).forEach(function (k) { if (hit == null && at[k] != null && out[at[k]]) hit = at[k]; });
      if (hit == null) { out.push(it); hit = out.length - 1; } else out[hit] = it;
      catKeys(it).forEach(function (k) { if (at[k] != null && at[k] !== hit) out[at[k]] = null; at[k] = hit; });
    });
    return out.filter(Boolean);
  }
  function catalogPage(params, shown, ver) {
    shown = shown || [];
    var get = function (offset, limit) { return request('GET', '/api/catalog?' + window.Store.qs(Object.assign({}, params, { offset: offset, limit: limit }))); };
    return get(shown.length, 60).then(function (r) {
      if (!shown.length || !ver || !r.ver || r.ver === ver) return { items: joinWorks(shown, r.items), total: r.total, ver: r.ver };
      return get(0, Math.min(1000, shown.length + 60)).then(function (r2) { return { items: joinWorks([], r2.items), total: r2.total, ver: r2.ver }; });
    });
  }

  window.Store = {
    catalogPage: catalogPage,
    joinWorks: joinWorks,
    AVATAR_COLORS: ['#1a73e8', '#e8710a', '#188038', '#d93025', '#9334e6', '#007b83', '#c5221f', '#5f6368'],
    request: request,
    later: later,
    onUnauthenticated: null,

    session: function () { return request('GET', '/api/session'); },
    setup: function (data) { return request('POST', '/api/setup', data); },
    login: function (username, password) { return request('POST', '/api/login', { username: username, password: password }); },
    signup: function (data) { return request('POST', '/api/signup', data); },
    logout: function () { return request('POST', '/api/logout'); },

    updateMe: function (patch) { return request('PATCH', '/api/me', patch); },
    changePassword: function (current, password) { return request('POST', '/api/me/password', { current: current, password: password }); },

    users: {
      list: function () { return request('GET', '/api/users'); },
      create: function (data) { return request('POST', '/api/users', data); },
      update: function (username, patch) { return request('PATCH', '/api/users/' + encodeURIComponent(username), patch); },
      remove: function (username) { return request('DELETE', '/api/users/' + encodeURIComponent(username)); }
    },
    settings: {
      get: function () { return request('GET', '/api/settings'); },
      update: function (patch) { return request('PATCH', '/api/settings', patch); }
    },

    // Libraries, series, books, reading
    libraries: function () { return request('GET', '/api/libraries'); },
    qs: function (params) {
      return Object.keys(params).filter(function (k) { return params[k] !== '' && params[k] != null; })
        .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
    },
    setProgress: function (bookId, page, completed) {
      var body = { page: page };
      if (completed != null) body.completed = completed;
      return request('PUT', '/api/books/' + bookId + '/progress', body);
    },

    // Theme/language for the sign-in screen (before anyone is signed in)
    prefs: function () { return Object.assign({ theme: 'system', lang: null }, readPrefs()); },
    savePrefs: function (p) {
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(Object.assign(readPrefs(), p))); } catch (e) { /* storage unavailable */ }
    }
  };
})();
