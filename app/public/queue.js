/* The tech queue: filter, sort, and jump straight to a ticket.
 *
 * Filter state lives in the URL query string, not in a variable. That makes every view a
 * link — "all open tickets at the high school" can be bookmarked, pinned in a chat, or
 * reached with the back button — which is what makes the site jump the spec asks for
 * actually useful rather than a control you have to re-set every visit.
 */
(function () {
  'use strict';

  var PAGE_SIZE = 50;

  var state = {
    q: '', site_id: '', category_id: '', priority_id: '',
    assigned: '', status: '', all: '',
    sort: 'created', dir: 'desc', offset: 0,
  };

  /* ---------------------------------------------------------------- url */

  function readUrl() {
    var params = new URLSearchParams(location.search);
    Object.keys(state).forEach(function (key) {
      var value = params.get(key);
      if (value !== null) state[key] = value;
    });
    state.offset = Number(state.offset) || 0;
  }

  function writeUrl(replace) {
    var params = new URLSearchParams();
    Object.keys(state).forEach(function (key) {
      var value = state[key];
      if (value === '' || value === null || value === undefined) return;
      // Defaults are omitted so a plain /queue.html stays clean and shareable.
      if (key === 'sort' && value === 'created') return;
      if (key === 'dir' && value === 'desc') return;
      if (key === 'offset' && !value) return;
      params.set(key, value);
    });
    var url = location.pathname + (params.toString() ? '?' + params : '');
    if (replace) history.replaceState(null, '', url);
    else history.pushState(null, '', url);
  }

  /* ---------------------------------------------------------------- quick views */

  var stats = {};

  function quickViews() {
    return [
      {
        key: 'mine', label: 'Assigned to me', count: stats.mine,
        active: state.assigned === 'me',
        apply: function () { clearFilters(); state.assigned = 'me'; },
      },
      {
        key: 'unassigned', label: 'Unassigned', count: stats.unassigned,
        active: state.assigned === 'unassigned',
        apply: function () { clearFilters(); state.assigned = 'unassigned'; },
      },
      {
        key: 'open', label: 'All open',
        count: (stats.by_status && (stats.by_status.open || 0) + (stats.by_status.in_progress || 0) + (stats.by_status.waiting || 0)),
        active: !state.assigned && !state.status && !state.all,
        apply: function () { clearFilters(); },
      },
      {
        key: 'all', label: 'Everything', active: state.all === '1',
        apply: function () { clearFilters(); state.all = '1'; },
      },
    ];
  }

  function clearFilters() {
    state.q = ''; state.site_id = ''; state.category_id = ''; state.priority_id = '';
    state.assigned = ''; state.status = ''; state.all = ''; state.offset = 0;
  }

  function renderQuick() {
    var host = document.getElementById('quick');
    host.textContent = '';

    quickViews().forEach(function (view) {
      host.appendChild(HD.el('button', {
        class: 'chip', type: 'button', 'aria-pressed': String(!!view.active),
        onclick: function () { view.apply(); writeUrl(); syncInputs(); load(); },
      }, [
        document.createTextNode(view.label),
        view.count !== undefined && view.count !== null
          ? HD.el('span', { class: 'count', text: String(view.count) }) : null,
      ].filter(Boolean)));
    });

    // Per-site jumps. Only sites that currently have open work — a list of every site
    // ever created would push the useful ones off the screen.
    (stats.by_site || []).filter(function (s) { return s.n > 0; }).forEach(function (site) {
      host.appendChild(HD.el('button', {
        class: 'chip', type: 'button',
        'aria-pressed': String(String(state.site_id) === String(site.id)),
        onclick: function () {
          var already = String(state.site_id) === String(site.id);
          clearFilters();
          if (!already) state.site_id = String(site.id);
          writeUrl(); syncInputs(); load();
        },
      }, [
        document.createTextNode(site.name),
        HD.el('span', { class: 'count', text: String(site.n) }),
      ]));
    });
  }

  /* ---------------------------------------------------------------- filter inputs */

  function fillSelect(id, items, placeholder, valueKey, labelKey) {
    var select = document.getElementById(id);
    select.textContent = '';
    select.appendChild(HD.el('option', { value: '', text: placeholder }));
    items.forEach(function (item) {
      select.appendChild(HD.el('option', {
        value: String(item[valueKey || 'id']),
        text: item[labelKey || 'name'] + (item.is_active === false ? ' (disabled)' : ''),
      }));
    });
  }

  function buildInputs() {
    var lookups = HD.lookups;

    fillSelect('f-site', lookups.sites, 'Any site');
    fillSelect('f-category', lookups.categories, 'Any category');
    fillSelect('f-priority', lookups.priorities, 'Any priority');

    fillSelect('f-status', [
      { id: 'open', name: 'Open' },
      { id: 'in_progress', name: 'In progress' },
      { id: 'waiting', name: 'Waiting on requester' },
      { id: 'resolved', name: 'Resolved' },
      { id: 'closed', name: 'Closed' },
    ], 'Open, in progress & waiting');

    var assignees = [{ id: 'me', name: 'Me' }, { id: 'unassigned', name: 'Nobody (unassigned)' }]
      .concat(lookups.techs.map(function (tech) {
        return { id: tech.id, name: tech.name || tech.email };
      }));
    fillSelect('f-assigned', assignees, 'Anyone');

    // Debounced so typing does not fire a request per keystroke.
    var searchTimer = null;
    document.getElementById('f-search').addEventListener('input', function (event) {
      clearTimeout(searchTimer);
      var value = event.target.value;
      searchTimer = setTimeout(function () {
        state.q = value.trim();
        state.offset = 0;
        writeUrl(true);
        load();
      }, 300);
    });

    [['f-site', 'site_id'], ['f-category', 'category_id'], ['f-priority', 'priority_id'],
      ['f-assigned', 'assigned'], ['f-status', 'status']].forEach(function (pair) {
      document.getElementById(pair[0]).addEventListener('change', function (event) {
        state[pair[1]] = event.target.value;
        // Picking an explicit status supersedes "everything".
        if (pair[1] === 'status' && event.target.value) state.all = '';
        state.offset = 0;
        writeUrl();
        load();
      });
    });

    document.getElementById('reset').addEventListener('click', function () {
      clearFilters(); writeUrl(); syncInputs(); load();
    });

    document.getElementById('prev').addEventListener('click', function () {
      state.offset = Math.max(0, state.offset - PAGE_SIZE); writeUrl(); load();
    });
    document.getElementById('next').addEventListener('click', function () {
      state.offset += PAGE_SIZE; writeUrl(); load();
    });
  }

  function syncInputs() {
    document.getElementById('f-search').value = state.q || '';
    document.getElementById('f-site').value = state.site_id || '';
    document.getElementById('f-category').value = state.category_id || '';
    document.getElementById('f-priority').value = state.priority_id || '';
    document.getElementById('f-assigned').value = state.assigned || '';
    document.getElementById('f-status').value = state.status || '';
  }

  /* ---------------------------------------------------------------- table */

  var COLUMNS = [
    { key: 'number', label: '#', sort: 'number' },
    { key: 'subject', label: 'Subject', sort: null },
    { key: 'site', label: 'Site', sort: 'site' },
    { key: 'priority', label: 'Priority', sort: 'priority' },
    { key: 'status', label: 'Status', sort: 'status' },
    { key: 'assignee', label: 'Assigned to', sort: 'assignee' },
    { key: 'updated', label: 'Updated', sort: 'updated' },
    { key: 'chat', label: '', sort: null },
  ];

  function header() {
    return HD.el('tr', {}, COLUMNS.map(function (column) {
      if (!column.sort) {
        return HD.el('th', {}, column.label
          ? [document.createTextNode(column.label)]
          : [HD.el('span', { class: 'sr-only', text: 'Chat' })]);
      }
      var active = state.sort === column.sort;
      return HD.el('th', {
        class: 'sortable', scope: 'col',
        'aria-sort': active ? (state.dir === 'asc' ? 'ascending' : 'descending') : 'none',
        onclick: function () {
          if (state.sort === column.sort) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
          else { state.sort = column.sort; state.dir = 'asc'; }
          state.offset = 0;
          writeUrl(); load();
        },
      }, [
        document.createTextNode(column.label + ' '),
        HD.el('span', { class: 'arrow', text: active ? (state.dir === 'asc' ? '▲' : '▼') : '↕' }),
      ]);
    }));
  }

  function row(ticket) {
    var chatBtn = HD.el('button', {
      class: 'btn ghost btn-icon', type: 'button',
      'aria-label': 'Open chat for ticket ' + ticket.number,
      html: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">'
          + '<path d="M12 3C6.99 3 3 6.36 3 10.5c0 2.3 1.24 4.35 3.2 5.72L5.5 20l4-2.1c.8.16 1.64.25 2.5.25 5.01 0 9-3.36 9-7.5S17.01 3 12 3z"/></svg>',
      onclick: function (event) {
        event.stopPropagation();
        HD.openChat({ id: ticket.id, number: ticket.number, subject: ticket.subject });
      },
    });
    HD.bindChatBadge(chatBtn, ticket.id);

    var priority = HD.el('span', {
      class: 'pill dot',
      text: ticket.priority_name || '—',
      style: ticket.priority_color
        ? 'color:' + ticket.priority_color + ';background:color-mix(in srgb,' + ticket.priority_color + ' 14%, transparent)'
        : null,
    });

    return HD.el('tr', {
      class: 'clickable',
      onclick: function () { location.href = '/ticket.html?id=' + ticket.id; },
    }, [
      HD.el('td', { class: 'num', 'data-label': 'Ticket', text: '#' + ticket.number }),
      HD.el('td', { 'data-label': 'Subject' }, [
        HD.el('div', { text: ticket.subject }),
        HD.el('div', { class: 'faint', text: ticket.requester_name + (ticket.room ? ' · Room ' + ticket.room : '') }),
      ]),
      HD.el('td', { 'data-label': 'Site', text: ticket.site_name || '—' }),
      HD.el('td', { 'data-label': 'Priority' }, [priority]),
      HD.el('td', { 'data-label': 'Status' }, [
        HD.el('span', { class: 'pill status-' + ticket.status, text: HD.statusLabel(ticket.status) }),
      ]),
      HD.el('td', { 'data-label': 'Assigned' }, [
        HD.el('span', {
          text: ticket.assignee_name || 'Unassigned',
          class: ticket.assignee_name ? '' : 'faint',
        }),
      ]),
      HD.el('td', { 'data-label': 'Updated', class: 'faint nowrap', text: HD.timeAgo(ticket.updated_at) }),
      HD.el('td', { 'data-label': 'Chat' }, [chatBtn]),
    ]);
  }

  function render(data) {
    var host = document.getElementById('queue');
    host.textContent = '';

    if (!data.tickets.length) {
      host.appendChild(HD.el('div', { class: 'empty' }, [
        HD.el('div', { class: 'big', text: '🔍', 'aria-hidden': 'true' }),
        HD.el('div', { text: 'No tickets match these filters.' }),
        HD.el('div', { class: 'faint', text: 'Try clearing them, or widen the status.' }),
      ]));
    } else {
      host.appendChild(HD.el('div', { class: 'table-wrap' }, [
        HD.el('table', { class: 'list' }, [
          HD.el('thead', {}, [header()]),
          HD.el('tbody', {}, data.tickets.map(row)),
        ]),
      ]));
    }

    var from = data.total ? data.offset + 1 : 0;
    var to = Math.min(data.offset + data.limit, data.total);
    document.getElementById('count').textContent =
      data.total ? 'Showing ' + from + '–' + to + ' of ' + data.total : 'No tickets';
    document.getElementById('prev').disabled = data.offset <= 0;
    document.getElementById('next').disabled = to >= data.total;
  }

  /* ---------------------------------------------------------------- load */

  function queryString() {
    var params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.site_id) params.set('site_id', state.site_id);
    if (state.category_id) params.set('category_id', state.category_id);
    if (state.priority_id) params.set('priority_id', state.priority_id);
    if (state.assigned) params.set('assigned', state.assigned);
    if (state.status) params.set('status', state.status);
    if (state.all) params.set('all', '1');
    params.set('sort', state.sort);
    params.set('dir', state.dir);
    params.set('limit', String(PAGE_SIZE));
    params.set('offset', String(state.offset));
    return '?' + params;
  }

  var inFlight = 0;

  function load() {
    var token = ++inFlight;
    return HD.api('/api/tickets' + queryString())
      .then(function (data) {
        // A slower earlier request must not overwrite a newer result — easy to hit when
        // typing in the search box.
        if (token !== inFlight) return;
        render(data);
      })
      .catch(function (err) {
        if (token !== inFlight) return;
        document.getElementById('queue').innerHTML =
          '<div class="empty">' + HD.escape(err.message) + '</div>';
      });
  }

  function loadStats() {
    return HD.api('/api/tickets/stats').then(function (data) {
      stats = data;
      renderQuick();
    }).catch(function () { /* the chips are a convenience */ });
  }

  /* ---------------------------------------------------------------- boot */

  HD.init({ requireStaff: true }).then(function () {
    return HD.loadLookups();
  }).then(function () {
    readUrl();
    buildInputs();
    syncInputs();
    renderQuick();
    load();
    loadStats();

    window.addEventListener('popstate', function () {
      readUrl(); syncInputs(); renderQuick(); load();
    });

    // Someone else's change should show up here without a refresh.
    window.addEventListener('hd:ticket:new', function () { load(); loadStats(); });
    window.addEventListener('hd:ticket:update', function () { load(); loadStats(); });
  });
}());
