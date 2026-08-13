/* Shared shell: API access, the header, toasts, in-page dialogs, and the live stream.
 *
 * Classic script, not an ES module, exposing one global `HD`. The Dockerfile stamps a
 * content hash onto every <script src> so a deploy cannot be served stale from
 * Cloudflare's edge — and it can only do that for URLs that appear in the HTML. A module
 * graph would hide common.js's own imports from that rewrite and they would go on being
 * cached across deploys.
 *
 * Every page calls HD.init() and waits for it before touching HD.session.
 */
(function () {
  'use strict';

  var HD = {
    session: null,
    lookups: null,
    unread: { total: 0, threads: [] },
  };
  window.HD = HD;

  /* ---------------------------------------------------------------- api */

  /**
   * fetch wrapper: JSON in, JSON out, errors as exceptions.
   *
   * A 401 means the session expired mid-visit; bounce to sign-in rather than letting the
   * page render half-broken. `next` is preserved so they land back where they were.
   */
  HD.api = function (path, options) {
    options = options || {};
    var init = {
      method: options.method || 'GET',
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    };
    if (options.body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }

    return fetch(path, init).then(function (res) {
      if (res.status === 401 && !options.allowAnonymous) {
        var next = encodeURIComponent(location.pathname + location.search);
        location.href = '/login.html?next=' + next;
        // Never settles: the navigation is already under way and resolving here would
        // let the caller render against a page that is being replaced.
        return new Promise(function () {});
      }
      var type = res.headers.get('content-type') || '';
      if (!type.includes('application/json')) {
        if (!res.ok) throw new Error('Server error (' + res.status + ')');
        return {};
      }
      return res.json().then(function (data) {
        if (!res.ok) {
          var err = new Error(data.error || 'Request failed');
          err.status = res.status;
          err.detail = data.detail;
          throw err;
        }
        return data;
      });
    });
  };

  /* ---------------------------------------------------------------- text */

  HD.escape = function (value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };

  HD.el = function (tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (key) {
      var value = attrs[key];
      if (value === null || value === undefined || value === false) return;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'html') node.innerHTML = value;
      else if (key.slice(0, 2) === 'on') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    });
    [].concat(children || []).forEach(function (child) {
      if (child == null || child === false) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  };

  HD.fmtDateTime = function (value) {
    if (!value) return '';
    return new Date(value).toLocaleString([], {
      year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
  };

  HD.fmtDate = function (value) {
    if (!value) return '';
    // A plain 'YYYY-MM-DD' from a DATE column must not go through the Date constructor's
    // UTC parsing, which shifts it a day for anyone west of Greenwich.
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      var p = value.split('-');
      return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString([], {
        year: 'numeric', month: 'short', day: 'numeric',
      });
    }
    return new Date(value).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
  };

  HD.fmtTime = function (value) {
    return new Date(value).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  };

  HD.timeAgo = function (value) {
    if (!value) return '';
    var seconds = Math.round((Date.now() - new Date(value).getTime()) / 1000);
    if (seconds < 60) return 'just now';
    var units = [['minute', 60], ['hour', 60], ['day', 24], ['week', 7], ['month', 4.35], ['year', 12]];
    var amount = seconds / 60;
    for (var i = 0; i < units.length; i++) {
      var next = units[i + 1];
      if (!next || amount < next[1]) {
        var n = Math.round(amount);
        return n + ' ' + units[i][0] + (n === 1 ? '' : 's') + ' ago';
      }
      amount /= next[1];
    }
    return HD.fmtDate(value);
  };

  /** 135 -> "2h 15m". Minutes are how techs enter time; hours are how it reads back. */
  HD.fmtMinutes = function (minutes) {
    minutes = Number(minutes) || 0;
    if (minutes < 60) return minutes + 'm';
    var h = Math.floor(minutes / 60);
    var m = minutes % 60;
    return m ? h + 'h ' + m + 'm' : h + 'h';
  };

  HD.fmtMoney = function (amount) {
    return Number(amount || 0).toLocaleString([], { style: 'currency', currency: 'USD' });
  };

  HD.statusLabel = function (status) {
    return {
      open: 'Open', in_progress: 'In progress', waiting: 'Waiting on requester',
      resolved: 'Resolved', closed: 'Closed',
    }[status] || status;
  };

  HD.initials = function (name, email) {
    var source = (name || email || '?').trim();
    var parts = source.split(/[\s@._-]+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  };

  /** An <img> when there is a photo, otherwise a circle of initials. */
  HD.avatar = function (person, size) {
    var url = person.avatar_url || (person.avatar_path ? '/uploads/' + person.avatar_path : null);
    var cls = 'avatar' + (size ? ' ' + size : '');
    if (url) {
      return HD.el('img', { class: cls, src: url, alt: '', loading: 'lazy' });
    }
    return HD.el('span', { class: cls, 'aria-hidden': 'true', text: HD.initials(person.name, person.email) });
  };

  /* ---------------------------------------------------------------- toasts */

  function toastHost() {
    var host = document.querySelector('.toast-host');
    if (!host) {
      host = HD.el('div', { class: 'toast-host', role: 'status', 'aria-live': 'polite' });
      document.body.appendChild(host);
    }
    return host;
  }

  HD.toast = function (message, kind) {
    var node = HD.el('div', { class: 'toast' + (kind === 'error' ? ' error' : ''), text: message });
    toastHost().appendChild(node);
    setTimeout(function () { node.remove(); }, kind === 'error' ? 5200 : 3000);
  };

  /* ---------------------------------------------------------------- dialogs */

  /**
   * In-page modal. Never window.alert/confirm/prompt: those block the event loop, cannot
   * be themed, and on mobile Safari a native dialog can be suppressed entirely — which
   * would silently drop a destructive confirmation.
   *
   * Returns { close }. Focus moves into the dialog and returns to the trigger on close.
   */
  HD.modal = function (options) {
    var previouslyFocused = document.activeElement;

    var body = typeof options.body === 'string'
      ? HD.el('div', { html: options.body })
      : options.body;

    var footer = HD.el('div', { class: 'modal-foot' });
    var panel = HD.el('div', {
      class: 'modal' + (options.wide ? ' wide' : ''),
      role: 'dialog', 'aria-modal': 'true', 'aria-label': options.title || 'Dialog',
    }, [
      HD.el('div', { class: 'modal-head' }, [
        HD.el('h2', { text: options.title || '' }),
        HD.el('div', { class: 'grow' }),
        HD.el('button', { class: 'btn ghost btn-icon', 'aria-label': 'Close', html: '&times;', onclick: close }),
      ]),
      HD.el('div', { class: 'modal-body' }, [body]),
      footer,
    ]);

    var backdrop = HD.el('div', {
      class: 'modal-backdrop',
      onclick: function (event) { if (event.target === backdrop && options.dismissable !== false) close(); },
    }, [panel]);

    (options.actions || []).forEach(function (action) {
      footer.appendChild(HD.el('button', {
        class: 'btn ' + (action.kind || ''),
        text: action.label,
        onclick: function () { action.onClick ? action.onClick(close) : close(); },
      }));
    });
    if (!footer.children.length) footer.remove();

    function onKey(event) {
      if (event.key === 'Escape' && options.dismissable !== false) { close(); return; }
      if (event.key !== 'Tab') return;
      // Trap focus: without this, tabbing walks out of the dialog and into the page
      // behind it, which for a confirmation is how the wrong button gets pressed.
      var focusable = panel.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      if (!focusable.length) return;
      var first = focusable[0];
      var last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { last.focus(); event.preventDefault(); }
      else if (!event.shiftKey && document.activeElement === last) { first.focus(); event.preventDefault(); }
    }

    function close() {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus();
      if (options.onClose) options.onClose();
    }

    document.addEventListener('keydown', onKey);
    document.body.appendChild(backdrop);

    var initial = panel.querySelector('[autofocus]')
      || panel.querySelector('input, textarea, select')
      || panel.querySelector('.modal-foot .btn');
    if (initial) initial.focus();

    return { close: close, panel: panel, body: body };
  };

  /** Promise<boolean>. Resolves false on dismiss, so a cancel can never read as consent. */
  HD.confirm = function (options) {
    if (typeof options === 'string') options = { message: options };
    return new Promise(function (resolve) {
      var answered = false;
      var dialog = HD.modal({
        title: options.title || 'Are you sure?',
        body: HD.el('p', { text: options.message, style: 'margin:0' }),
        actions: [
          { label: options.cancelLabel || 'Cancel', onClick: function (close) { close(); } },
          {
            label: options.confirmLabel || 'Confirm',
            kind: options.danger ? 'danger' : 'primary',
            onClick: function (close) { answered = true; resolve(true); close(); },
          },
        ],
        onClose: function () { if (!answered) resolve(false); },
      });
      dialog.panel.querySelector('.modal-foot .btn:last-child').focus();
    });
  };

  /* ---------------------------------------------------------------- header */

  function navLinks() {
    var here = location.pathname.replace(/\/$/, '') || '/index.html';
    if (here === '/') here = '/index.html';

    var items = [{ href: '/index.html', label: 'My tickets' }];
    if (HD.session.user.staff) {
      items.push({ href: '/queue.html', label: 'Ticket queue' });
    }
    if (HD.session.user.is_admin) {
      items.push({ href: '/admin.html', label: 'Admin' });
    }

    return HD.el('nav', { class: 'appnav', 'aria-label': 'Main' }, items.map(function (item) {
      return HD.el('a', {
        href: item.href, text: item.label,
        'aria-current': here === item.href ? 'page' : null,
      });
    }));
  }

  function accountMenu() {
    var user = HD.session.user;
    var wrap = HD.el('div', { class: 'menu-wrap' });

    var trigger = HD.el('button', {
      class: 'btn ghost btn-icon', 'aria-haspopup': 'true', 'aria-expanded': 'false',
      'aria-label': 'Account menu',
    }, [HD.avatar(user)]);

    var menu = HD.el('div', { class: 'menu hidden' }, [
      HD.el('div', { class: 'menu-head' }, [
        HD.el('div', { style: 'font-weight:600', text: user.name || user.email }),
        HD.el('div', { class: 'faint', text: user.email }),
      ]),
      HD.el('a', { href: '/settings.html', text: 'Settings' }),
      HD.el('hr'),
      HD.el('button', {
        text: 'Sign out',
        onclick: function () {
          HD.api('/auth/logout', { method: 'POST' }).then(function () { location.href = '/login.html'; });
        },
      }),
    ]);

    function toggle(open) {
      menu.classList.toggle('hidden', !open);
      trigger.setAttribute('aria-expanded', String(open));
    }

    trigger.addEventListener('click', function (event) {
      event.stopPropagation();
      toggle(menu.classList.contains('hidden'));
    });
    document.addEventListener('click', function () { toggle(false); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') toggle(false); });
    menu.addEventListener('click', function (event) { event.stopPropagation(); });

    wrap.appendChild(trigger);
    wrap.appendChild(menu);
    return wrap;
  }

  function renderHeader() {
    var bar = document.getElementById('appbar');
    if (!bar) return;
    bar.className = 'appbar';
    bar.textContent = '';

    bar.appendChild(HD.el('a', { class: 'brand', href: '/index.html' }, [
      HD.el('span', { class: 'brand-mark', text: 'HD', 'aria-hidden': 'true' }),
      HD.el('span', { text: HD.session.site_name }),
    ]));
    bar.appendChild(navLinks());

    var right = HD.el('div', { class: 'appbar-right' });
    right.appendChild(accountMenu());
    bar.appendChild(right);

    document.title = (document.title ? document.title + ' · ' : '') + HD.session.site_name;
  }

  /* ---------------------------------------------------------------- stream */

  /**
   * The live connection. EventSource reconnects by itself, so there is no retry logic
   * here; events are re-broadcast as DOM CustomEvents so any page can listen without
   * knowing the transport exists.
   */
  function connectStream() {
    if (!window.EventSource) return;

    var source = new EventSource('/api/stream');

    ['chat:message', 'chat:read', 'ticket:new', 'ticket:update'].forEach(function (name) {
      source.addEventListener(name, function (event) {
        var data;
        try { data = JSON.parse(event.data); } catch (e) { return; }
        window.dispatchEvent(new CustomEvent('hd:' + name, { detail: data }));
      });
    });

    // A chat message changes the badge everywhere, so refresh the counts centrally
    // rather than in each listener.
    window.addEventListener('hd:chat:message', function () { HD.refreshUnread(); });
    window.addEventListener('hd:chat:read', function () { HD.refreshUnread(); });

    source.addEventListener('error', function () {
      // readyState 2 (CLOSED) means it will not retry on its own — the usual cause is the
      // session ending. Everything else is a transient drop EventSource handles itself.
      if (source.readyState === 2) setTimeout(connectStream, 5000);
    });
  }

  HD.refreshUnread = function () {
    return HD.api('/api/unread').then(function (data) {
      HD.unread = data;
      window.dispatchEvent(new CustomEvent('hd:unread', { detail: data }));
      return data;
    }).catch(function () { /* transient; the next event refreshes it */ });
  };

  /* ---------------------------------------------------------------- lookups */

  HD.loadLookups = function (force) {
    if (HD.lookups && !force) return Promise.resolve(HD.lookups);
    return HD.api('/api/lookups').then(function (data) {
      HD.lookups = data;
      return data;
    });
  };

  /* ---------------------------------------------------------------- boot */

  /**
   * Load the session, paint the shell, and start the live pieces.
   *
   * @param {object} options
   *   anonymous: true  — for the sign-in page; does not redirect when signed out.
   *   requireStaff / requireAdmin — bounce someone who should not be on this page.
   */
  HD.init = function (options) {
    options = options || {};

    return HD.api('/api/session', { allowAnonymous: true }).then(function (session) {
      HD.session = session;

      if (!session.user) {
        if (options.anonymous) return session;
        var next = encodeURIComponent(location.pathname + location.search);
        location.href = '/login.html?next=' + next;
        return new Promise(function () {});
      }

      if (options.anonymous) {
        // Already signed in and sitting on the sign-in page.
        location.href = '/index.html';
        return new Promise(function () {});
      }

      // The server's stored theme wins across devices; mirror it locally so theme-boot.js
      // has it before paint on the next navigation.
      try {
        if (session.user.theme && localStorage.getItem('hd_theme') !== session.user.theme) {
          localStorage.setItem('hd_theme', session.user.theme);
          if (session.user.theme === 'system') document.documentElement.removeAttribute('data-theme');
          else document.documentElement.setAttribute('data-theme', session.user.theme);
        }
      } catch (e) { /* private mode */ }

      if (options.requireStaff && !session.user.staff) { location.href = '/index.html'; return new Promise(function () {}); }
      if (options.requireAdmin && !session.user.is_admin) { location.href = '/index.html'; return new Promise(function () {}); }

      renderHeader();
      connectStream();
      HD.refreshUnread();
      if (HD.initChatDock) HD.initChatDock();

      return session;
    }).catch(function (err) {
      console.error('init failed', err);
      document.body.innerHTML =
        '<div class="page narrow"><div class="alert error">Could not reach the help desk. '
        + 'Please reload in a moment.</div></div>';
      throw err;
    });
  };
}());
