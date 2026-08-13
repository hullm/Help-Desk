/* The requester's portal: raise a ticket, and see the ones already raised. */
(function () {
  'use strict';

  var state = { status: 'active' };

  /* ---------------------------------------------------------------- new ticket */

  function newTicketForm() {
    var lookups = HD.lookups;
    var defaults = HD.session.user.defaults || {};

    var activeSites = lookups.sites.filter(function (s) { return s.is_active; });
    var activeCategories = lookups.categories.filter(function (c) { return c.is_active; });
    var activePriorities = lookups.priorities.filter(function (p) { return p.is_active; });
    var defaultPriority = activePriorities.filter(function (p) { return p.is_default; })[0];

    function options(items, selected, placeholder) {
      var opts = [];
      if (placeholder) opts.push(HD.el('option', { value: '', text: placeholder }));
      items.forEach(function (item) {
        opts.push(HD.el('option', {
          value: String(item.id), text: item.name,
          selected: String(item.id) === String(selected) ? true : null,
        }));
      });
      return opts;
    }

    var siteSelect = HD.el('select', { id: 'f-site', required: true },
      options(activeSites, defaults.site_id, 'Choose a site…'));
    var roomInput = HD.el('input', { type: 'text', id: 'f-room', value: defaults.room || '', required: true, maxlength: '100' });
    var phoneInput = HD.el('input', { type: 'tel', id: 'f-phone', value: defaults.phone || '', required: true, maxlength: '100', autocomplete: 'tel' });
    var categorySelect = HD.el('select', { id: 'f-category' },
      options(activeCategories, '', 'No category'));
    var prioritySelect = HD.el('select', { id: 'f-priority' },
      options(activePriorities, defaultPriority ? defaultPriority.id : ''));
    var subjectInput = HD.el('input', { type: 'text', id: 'f-subject', required: true, maxlength: '200' });
    var bodyInput = HD.el('textarea', { id: 'f-body', required: true, rows: '5' });

    var errorBox = HD.el('div');

    var form = HD.el('form', { novalidate: true }, [
      errorBox,
      HD.el('div', { class: 'field' }, [
        HD.el('label', { for: 'f-subject', text: 'What is wrong?' }),
        subjectInput,
        HD.el('div', { class: 'hint', text: 'A short summary, e.g. "Projector will not turn on".' }),
      ]),
      HD.el('div', { class: 'field' }, [
        HD.el('label', { for: 'f-body', text: 'Details' }),
        bodyInput,
        HD.el('div', { class: 'hint', text: 'What happens, when it started, and anything you have already tried.' }),
      ]),
      HD.el('div', { class: 'field-row three' }, [
        HD.el('div', { class: 'field' }, [HD.el('label', { for: 'f-site', text: 'Site' }), siteSelect]),
        HD.el('div', { class: 'field' }, [HD.el('label', { for: 'f-room', text: 'Room' }), roomInput]),
        HD.el('div', { class: 'field' }, [HD.el('label', { for: 'f-phone', text: 'Phone' }), phoneInput]),
      ]),
      HD.el('div', { class: 'field-row two' }, [
        HD.el('div', { class: 'field' }, [
          HD.el('label', { for: 'f-category', text: 'Category (optional)' }), categorySelect,
        ]),
        HD.el('div', { class: 'field' }, [
          HD.el('label', { for: 'f-priority', text: 'Priority' }), prioritySelect,
        ]),
      ]),
    ]);

    var dialog = HD.modal({
      title: 'New ticket',
      body: form,
      actions: [
        { label: 'Cancel' },
        {
          label: 'Submit ticket', kind: 'primary',
          onClick: function (close) { submit(close, this); },
        },
      ],
    });

    // The action button is the one the modal built; grab it so it can be disabled.
    var submitBtn = dialog.panel.querySelector('.modal-foot .btn:last-child');

    function submit(close) {
      errorBox.textContent = '';
      var payload = {
        subject: subjectInput.value.trim(),
        body: bodyInput.value.trim(),
        site_id: siteSelect.value || null,
        room: roomInput.value.trim(),
        phone: phoneInput.value.trim(),
        category_id: categorySelect.value || null,
        priority_id: prioritySelect.value || null,
      };

      submitBtn.disabled = true;
      submitBtn.textContent = 'Submitting…';

      HD.api('/api/tickets', { method: 'POST', body: payload })
        .then(function (data) {
          close();
          HD.toast('Ticket #' + data.ticket.number + ' submitted');
          load();
        })
        .catch(function (err) {
          errorBox.appendChild(HD.el('div', { class: 'alert error', text: err.message }));
          errorBox.scrollIntoView({ block: 'nearest' });
          submitBtn.disabled = false;
          submitBtn.textContent = 'Submit ticket';
        });
    }

    form.addEventListener('submit', function (event) { event.preventDefault(); submit(dialog.close); });
    subjectInput.focus();
  }

  /* ---------------------------------------------------------------- list */

  var FILTERS = [
    { key: 'active', label: 'Open' },
    { key: 'resolved', label: 'Resolved' },
    { key: 'closed', label: 'Closed' },
    { key: 'all', label: 'All' },
  ];

  function renderFilters() {
    var host = document.getElementById('status-filter');
    host.textContent = '';
    FILTERS.forEach(function (filter) {
      host.appendChild(HD.el('button', {
        class: 'chip', type: 'button',
        'aria-pressed': String(state.status === filter.key),
        text: filter.label,
        onclick: function () { state.status = filter.key; renderFilters(); load(); },
      }));
    });
  }

  function queryString() {
    if (state.status === 'all') return '?all=1';
    if (state.status === 'active') return '';           // the server's default
    return '?status=' + state.status;
  }

  function render(tickets) {
    var host = document.getElementById('ticket-list');
    host.textContent = '';

    if (!tickets.length) {
      host.appendChild(HD.el('div', { class: 'empty' }, [
        HD.el('div', { class: 'big', text: '🎫', 'aria-hidden': 'true' }),
        HD.el('div', { text: 'No tickets here.' }),
        HD.el('div', { class: 'faint', text: 'Use "New ticket" to ask for help.' }),
      ]));
      return;
    }

    var rows = tickets.map(function (ticket) {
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

      return HD.el('tr', {
        class: 'clickable',
        onclick: function () { location.href = '/ticket.html?id=' + ticket.id; },
      }, [
        HD.el('td', { class: 'num', 'data-label': 'Ticket', text: '#' + ticket.number }),
        HD.el('td', { 'data-label': 'Subject' }, [
          HD.el('div', { text: ticket.subject }),
          HD.el('div', { class: 'faint', text: (ticket.site_name || '') + (ticket.room ? ' · Room ' + ticket.room : '') }),
        ]),
        HD.el('td', { 'data-label': 'Status' }, [
          HD.el('span', { class: 'pill status-' + ticket.status, text: HD.statusLabel(ticket.status) }),
        ]),
        HD.el('td', { 'data-label': 'Assigned' }, [
          HD.el('span', { text: ticket.assignee_name || 'Unassigned', class: ticket.assignee_name ? '' : 'faint' }),
        ]),
        HD.el('td', { 'data-label': 'Updated', class: 'faint nowrap', text: HD.timeAgo(ticket.updated_at) }),
        HD.el('td', { 'data-label': 'Chat' }, [chatBtn]),
      ]);
    });

    host.appendChild(HD.el('div', { class: 'table-wrap' }, [
      HD.el('table', { class: 'list' }, [
        HD.el('thead', {}, [HD.el('tr', {}, [
          HD.el('th', { text: 'Ticket' }), HD.el('th', { text: 'Subject' }),
          HD.el('th', { text: 'Status' }), HD.el('th', { text: 'Assigned to' }),
          HD.el('th', { text: 'Updated' }), HD.el('th', {}, [HD.el('span', { class: 'sr-only', text: 'Chat' })]),
        ])]),
        HD.el('tbody', {}, rows),
      ]),
    ]));
  }

  function load() {
    return HD.api('/api/tickets' + queryString())
      .then(function (data) { render(data.tickets); })
      .catch(function (err) {
        document.getElementById('ticket-list').innerHTML =
          '<div class="empty">' + HD.escape(err.message) + '</div>';
      });
  }

  /* ---------------------------------------------------------------- boot */

  HD.init().then(function () {
    return HD.loadLookups();
  }).then(function () {
    document.getElementById('new-ticket').addEventListener('click', newTicketForm);
    renderFilters();
    load();

    // A tech replying moves the ticket; reflect that without a refresh.
    window.addEventListener('hd:ticket:update', load);

    // ?new=1 opens the form straight away, so "raise a ticket" can be a single link.
    if (new URLSearchParams(location.search).get('new')) newTicketForm();
  });
}());
