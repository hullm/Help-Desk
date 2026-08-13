/* One ticket, rendered two ways.
 *
 * A requester sees their own words, the status, the solution once there is one, and the
 * chat. A tech sees all of that plus the work area: solution, internal notes, time and
 * costs.
 *
 * The requester's description is rendered as a .readonly-text block for staff and is
 * never bound to an input. The API does not accept `subject` or `body` on the update
 * route at all, so this is presentation matching enforcement rather than the only guard.
 */
(function () {
  'use strict';

  var ticketId = Number(new URLSearchParams(location.search).get('id'));
  var data = null;

  function main() { return document.getElementById('main'); }

  function fail(message) {
    main().innerHTML = '';
    main().appendChild(HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'alert error', text: message }),
      HD.el('a', { class: 'btn', href: '/index.html', text: 'Back to tickets' }),
    ]));
  }

  /* ---------------------------------------------------------------- header */

  function headerBlock() {
    var ticket = data.ticket;

    var chatBtn = HD.el('button', {
      class: 'btn btn-icon', type: 'button', 'aria-label': 'Open chat for this ticket',
      html: '<svg viewBox="0 0 24 24" width="19" height="19" fill="currentColor" aria-hidden="true">'
          + '<path d="M12 3C6.99 3 3 6.36 3 10.5c0 2.3 1.24 4.35 3.2 5.72L5.5 20l4-2.1c.8.16 1.64.25 2.5.25 5.01 0 9-3.36 9-7.5S17.01 3 12 3z"/></svg>',
      onclick: function () {
        HD.openChat({ id: ticket.id, number: ticket.number, subject: ticket.subject });
      },
    });
    HD.bindChatBadge(chatBtn, ticket.id);

    return HD.el('div', { class: 'ticket-head' }, [
      HD.el('div', { class: 'grow' }, [
        HD.el('div', { class: 'row wrap', style: 'gap:.5rem;margin-bottom:.2rem' }, [
          HD.el('span', { class: 'ticket-num', text: '#' + ticket.number }),
          HD.el('span', { class: 'pill status-' + ticket.status, text: HD.statusLabel(ticket.status) }),
          ticket.priority_name ? HD.el('span', {
            class: 'pill dot', text: ticket.priority_name,
            style: ticket.priority_color
              ? 'color:' + ticket.priority_color + ';background:color-mix(in srgb,' + ticket.priority_color + ' 14%, transparent)'
              : null,
          }) : null,
        ].filter(Boolean)),
        HD.el('h1', { text: ticket.subject }),
        HD.el('div', { class: 'faint', text: 'Raised by ' + ticket.requester_name + ' · ' + HD.fmtDateTime(ticket.created_at) }),
      ]),
      HD.el('div', { class: 'row' }, [chatBtn]),
    ]);
  }

  /* ---------------------------------------------------------------- shared blocks */

  function descriptionCard() {
    return HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [HD.el('h2', { text: 'The request' })]),
      HD.el('div', { class: 'readonly-text', text: data.ticket.body }),
    ]);
  }

  function detailsCard() {
    var ticket = data.ticket;
    return HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [HD.el('h2', { text: 'Details' })]),
      HD.el('dl', { class: 'meta-grid' }, [
        HD.el('dt', { text: 'Site' }), HD.el('dd', { text: ticket.site_name || '—' }),
        HD.el('dt', { text: 'Room' }), HD.el('dd', { text: ticket.room || '—' }),
        HD.el('dt', { text: 'Phone' }), HD.el('dd', { text: ticket.phone || '—' }),
        HD.el('dt', { text: 'Category' }), HD.el('dd', { text: ticket.category_name || '—' }),
        HD.el('dt', { text: 'Assigned to' }), HD.el('dd', { text: ticket.assignee_name || 'Unassigned' }),
        HD.el('dt', { text: 'Updated' }), HD.el('dd', { text: HD.fmtDateTime(ticket.updated_at) }),
      ]),
    ]);
  }

  function solutionCard() {
    if (!data.ticket.solution) return null;
    return HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [HD.el('h2', { text: 'Solution' })]),
      HD.el('div', { class: 'readonly-text', style: 'border-left-color:var(--success)', text: data.ticket.solution }),
    ]);
  }

  function timelineCard() {
    if (!data.events || !data.events.length) return null;

    var items = data.events.map(function (event) {
      var text;
      switch (event.kind) {
        case 'created': text = 'Ticket raised'; break;
        case 'status': text = 'Status changed to ' + HD.statusLabel(event.detail.to); break;
        case 'assigned': text = event.detail.automatic ? 'Assigned automatically' : 'Reassigned'; break;
        case 'time': text = 'Logged ' + HD.fmtMinutes(event.detail.minutes); break;
        case 'cost': text = 'Added cost: ' + event.detail.description; break;
        case 'solution': text = 'Solution updated'; break;
        default: text = event.kind;
      }
      return HD.el('li', { class: event.is_public ? 'public' : '' }, [
        HD.el('span', { text: text }),
        HD.el('span', { class: 'faint', text: ' · ' + HD.timeAgo(event.created_at) + (event.actor_name ? ' by ' + event.actor_name : '') }),
      ]);
    });

    return HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [HD.el('h2', { text: 'History' })]),
      HD.el('ul', { class: 'timeline' }, items),
    ]);
  }

  /* ---------------------------------------------------------------- staff: controls */

  function patch(body) {
    return HD.api('/api/tickets/' + ticketId, { method: 'PATCH', body: body })
      .then(function () { return reload(); })
      .then(function () { HD.toast('Saved'); })
      .catch(function (err) { HD.toast(err.message, 'error'); });
  }

  function selectField(label, id, items, value, onChange, placeholder) {
    var select = HD.el('select', { id: id, onchange: function (e) { onChange(e.target.value); } });
    if (placeholder) select.appendChild(HD.el('option', { value: '', text: placeholder }));
    items.forEach(function (item) {
      select.appendChild(HD.el('option', {
        value: String(item.id),
        text: item.name + (item.is_active === false ? ' (disabled)' : ''),
        selected: String(item.id) === String(value) ? true : null,
      }));
    });
    return HD.el('div', { class: 'field' }, [HD.el('label', { for: id, text: label }), select]);
  }

  function controlsCard() {
    var ticket = data.ticket;
    var lookups = HD.lookups;

    var statuses = [
      { id: 'open', name: 'Open' },
      { id: 'in_progress', name: 'In progress' },
      { id: 'waiting', name: 'Waiting on requester' },
      { id: 'resolved', name: 'Resolved' },
      { id: 'closed', name: 'Closed' },
    ];

    var techs = lookups.techs.map(function (t) { return { id: t.id, name: t.name || t.email }; });

    return HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [HD.el('h2', { text: 'Manage' })]),

      selectField('Status', 'c-status', statuses, ticket.status, function (value) {
        patch({ status: value });
      }),

      selectField('Assigned to', 'c-assignee', techs, ticket.assigned_to, function (value) {
        // Reassigning moves the ticket but never the recorded time: each ticket_time row
        // keeps the tech who logged it, so both techs' hours stay attributed.
        patch({ assigned_to: value === '' ? null : value });
      }, 'Unassigned'),

      selectField('Priority', 'c-priority', lookups.priorities, ticket.priority_id, function (value) {
        patch({ priority_id: value === '' ? null : value });
      }, 'None'),

      selectField('Category', 'c-category', lookups.categories, ticket.category_id, function (value) {
        patch({ category_id: value === '' ? null : value });
      }, 'None'),

      selectField('Site', 'c-site', lookups.sites, ticket.site_id, function (value) {
        patch({ site_id: value === '' ? null : value });
      }, 'None'),

      HD.el('div', { class: 'field-row two' }, [
        editableText('Room', 'c-room', ticket.room, function (value) { return patch({ room: value }); }),
        editableText('Phone', 'c-phone', ticket.phone, function (value) { return patch({ phone: value }); }),
      ]),

      HD.el('div', { class: 'faint' }, [
        document.createTextNode('Requester: ' + ticket.requester_name + ' ('),
        HD.el('a', { href: 'mailto:' + ticket.requester_email, text: ticket.requester_email }),
        document.createTextNode(')'),
      ]),
    ]);
  }

  /** A text input that saves on blur, and on Enter. */
  function editableText(label, id, value, save) {
    var input = HD.el('input', { type: 'text', id: id, value: value || '' });
    var initial = value || '';

    input.addEventListener('blur', function () {
      if (input.value === initial) return;
      initial = input.value;
      save(input.value);
    });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
    });

    return HD.el('div', { class: 'field' }, [HD.el('label', { for: id, text: label }), input]);
  }

  /* ---------------------------------------------------------------- staff: solution */

  function solutionEditor() {
    var box = HD.el('textarea', {
      id: 'solution', rows: '5', text: data.ticket.solution || '',
      placeholder: 'What fixed it? This is sent to the requester when you mark the ticket resolved.',
    });
    box.value = data.ticket.solution || '';

    var save = HD.el('button', { class: 'btn primary', type: 'button', text: 'Save solution' });
    var resolve = HD.el('button', { class: 'btn', type: 'button', text: 'Save & mark resolved' });

    save.addEventListener('click', function () {
      save.disabled = true;
      patch({ solution: box.value }).then(function () { save.disabled = false; });
    });

    resolve.addEventListener('click', function () {
      resolve.disabled = true;
      patch({ solution: box.value, status: 'resolved' }).then(function () { resolve.disabled = false; });
    });

    return HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [
        HD.el('h2', { text: 'Solution' }),
        HD.el('div', { class: 'grow' }),
        HD.el('span', { class: 'faint', text: 'Visible to the requester' }),
      ]),
      box,
      HD.el('div', { class: 'row', style: 'margin-top:.6rem' }, [save, resolve]),
    ]);
  }

  /* ---------------------------------------------------------------- staff: notes */

  function notesCard() {
    var box = HD.el('textarea', {
      id: 'note', rows: '3', placeholder: 'Add an internal note…',
    });
    var add = HD.el('button', { class: 'btn primary', type: 'button', text: 'Add note' });

    add.addEventListener('click', function () {
      var body = box.value.trim();
      if (!body) return;
      add.disabled = true;
      HD.api('/api/tickets/' + ticketId + '/notes', { method: 'POST', body: { body: body } })
        .then(function () { box.value = ''; return reload(); })
        .catch(function (err) { HD.toast(err.message, 'error'); })
        .then(function () { add.disabled = false; });
    });

    var list = (data.notes || []).map(function (note) {
      var remove = HD.el('button', {
        class: 'btn ghost sm', type: 'button', text: 'Delete',
        onclick: function () {
          HD.confirm({ message: 'Delete this note?', confirmLabel: 'Delete', danger: true })
            .then(function (yes) {
              if (!yes) return;
              return HD.api('/api/tickets/' + ticketId + '/notes/' + note.id, { method: 'DELETE' })
                .then(reload)
                .catch(function (err) { HD.toast(err.message, 'error'); });
            });
        },
      });

      return HD.el('div', { class: 'note' }, [
        HD.el('div', { class: 'note-body', text: note.body }),
        HD.el('div', { class: 'row between', style: 'margin-top:.3rem' }, [
          HD.el('span', { class: 'faint', text: (note.author_name || 'Unknown') + ' · ' + HD.timeAgo(note.created_at) }),
          remove,
        ]),
      ]);
    });

    return HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [HD.el('h2', { text: 'Internal notes' })]),
      // Said plainly, and styled to match, because the whole value of this box is that a
      // tech can trust what goes in it stays between technicians.
      HD.el('div', { class: 'internal-banner' }, [
        HD.el('span', { text: '🔒', 'aria-hidden': 'true' }),
        HD.el('span', { text: 'Technicians and administrators only — the requester never sees these notes.' }),
      ]),
      box,
      HD.el('div', { class: 'row', style: 'margin:.6rem 0 1rem' }, [add]),
      list.length ? HD.el('div', {}, list) : HD.el('div', { class: 'faint', text: 'No notes yet.' }),
    ]);
  }

  /* ---------------------------------------------------------------- staff: time */

  function timeCard() {
    var minutes = HD.el('input', { type: 'number', id: 't-minutes', min: '1', step: '1', placeholder: '30' });
    var note = HD.el('input', { type: 'text', id: 't-note', placeholder: 'What you did (optional)' });
    var date = HD.el('input', { type: 'date', id: 't-date' });
    var add = HD.el('button', { class: 'btn primary', type: 'button', text: 'Log time' });

    add.addEventListener('click', function () {
      var value = Number(minutes.value);
      if (!value || value <= 0) { HD.toast('Enter the minutes worked', 'error'); return; }
      add.disabled = true;
      HD.api('/api/tickets/' + ticketId + '/time', {
        method: 'POST',
        body: { minutes: value, note: note.value.trim(), worked_on: date.value || '' },
      })
        .then(function () { minutes.value = ''; note.value = ''; return reload(); })
        .catch(function (err) { HD.toast(err.message, 'error'); })
        .then(function () { add.disabled = false; });
    });

    var entries = (data.time || []).map(function (entry) {
      return HD.el('tr', {}, [
        HD.el('td', { 'data-label': 'When', class: 'nowrap', text: HD.fmtDate(entry.worked_on) }),
        HD.el('td', { 'data-label': 'Tech', text: entry.tech_name || 'Unknown' }),
        HD.el('td', { 'data-label': 'Time', class: 'nowrap', text: HD.fmtMinutes(entry.minutes) }),
        HD.el('td', { 'data-label': 'Note', text: entry.note || '' }),
        HD.el('td', {}, [HD.el('button', {
          class: 'btn ghost sm', type: 'button', text: 'Delete',
          onclick: function () {
            HD.confirm({ message: 'Delete this time entry?', confirmLabel: 'Delete', danger: true })
              .then(function (yes) {
                if (!yes) return;
                return HD.api('/api/tickets/' + ticketId + '/time/' + entry.id, { method: 'DELETE' })
                  .then(reload).catch(function (err) { HD.toast(err.message, 'error'); });
              });
          },
        })]),
      ]);
    });

    // Per-tech breakdown. This is the reason time is recorded against the tech who did it
    // rather than against whoever the ticket currently belongs to.
    var byTech = ((data.totals && data.totals.by_tech) || []).map(function (row) {
      return HD.el('div', { class: 'row between', style: 'padding:.2rem 0' }, [
        HD.el('span', { text: row.tech_name }),
        HD.el('span', { class: 'mono', text: HD.fmtMinutes(row.minutes) }),
      ]);
    });

    return HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [
        HD.el('h2', { text: 'Time worked' }),
        HD.el('div', { class: 'grow' }),
        HD.el('span', { class: 'pill', text: 'Total ' + HD.fmtMinutes(data.totals ? data.totals.minutes : 0) }),
      ]),

      HD.el('div', { class: 'field-row three' }, [
        HD.el('div', { class: 'field' }, [HD.el('label', { for: 't-minutes', text: 'Minutes' }), minutes]),
        HD.el('div', { class: 'field' }, [HD.el('label', { for: 't-date', text: 'Date' }), date]),
        HD.el('div', { class: 'field' }, [HD.el('label', { for: 't-note', text: 'Note' }), note]),
      ]),
      HD.el('div', { class: 'row', style: 'margin-bottom:1rem' }, [add]),

      entries.length ? HD.el('div', { class: 'table-wrap' }, [
        HD.el('table', { class: 'list' }, [
          HD.el('thead', {}, [HD.el('tr', {}, [
            HD.el('th', { text: 'When' }), HD.el('th', { text: 'Technician' }),
            HD.el('th', { text: 'Time' }), HD.el('th', { text: 'Note' }), HD.el('th', {}),
          ])]),
          HD.el('tbody', {}, entries),
        ]),
      ]) : HD.el('div', { class: 'faint', text: 'No time logged yet.' }),

      byTech.length > 1 ? HD.el('div', { style: 'margin-top:1rem' }, [
        HD.el('h3', { text: 'By technician' }),
        HD.el('div', {}, byTech),
      ]) : null,
    ].filter(Boolean));
  }

  /* ---------------------------------------------------------------- staff: costs */

  function costsCard() {
    var description = HD.el('input', { type: 'text', id: 'c-desc', placeholder: 'Replacement bulb' });
    var quantity = HD.el('input', { type: 'number', id: 'c-qty', min: '0.001', step: '1', value: '1' });
    var amount = HD.el('input', { type: 'number', id: 'c-amt', min: '0', step: '0.01', placeholder: '0.00' });
    var add = HD.el('button', { class: 'btn primary', type: 'button', text: 'Add item' });

    add.addEventListener('click', function () {
      if (!description.value.trim()) { HD.toast('Describe the item', 'error'); return; }
      add.disabled = true;
      HD.api('/api/tickets/' + ticketId + '/costs', {
        method: 'POST',
        body: {
          description: description.value.trim(),
          quantity: Number(quantity.value) || 1,
          unit_amount: Number(amount.value) || 0,
        },
      })
        .then(function () { description.value = ''; quantity.value = '1'; amount.value = ''; return reload(); })
        .catch(function (err) { HD.toast(err.message, 'error'); })
        .then(function () { add.disabled = false; });
    });

    var lines = (data.costs || []).map(function (cost) {
      return HD.el('tr', {}, [
        HD.el('td', { 'data-label': 'Item', text: cost.description }),
        HD.el('td', { 'data-label': 'Qty', class: 'nowrap', text: String(Number(cost.quantity)) }),
        HD.el('td', { 'data-label': 'Unit', class: 'nowrap', text: HD.fmtMoney(cost.unit_amount) }),
        HD.el('td', { 'data-label': 'Total', class: 'nowrap', text: HD.fmtMoney(cost.line_total) }),
        HD.el('td', {}, [HD.el('button', {
          class: 'btn ghost sm', type: 'button', text: 'Delete',
          onclick: function () {
            HD.confirm({ message: 'Remove this cost line?', confirmLabel: 'Remove', danger: true })
              .then(function (yes) {
                if (!yes) return;
                return HD.api('/api/tickets/' + ticketId + '/costs/' + cost.id, { method: 'DELETE' })
                  .then(reload).catch(function (err) { HD.toast(err.message, 'error'); });
              });
          },
        })]),
      ]);
    });

    return HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [
        HD.el('h2', { text: 'Costs' }),
        HD.el('div', { class: 'grow' }),
        HD.el('span', { class: 'faint', text: 'Optional' }),
      ]),

      HD.el('div', { class: 'field-row three' }, [
        HD.el('div', { class: 'field' }, [HD.el('label', { for: 'c-desc', text: 'Item' }), description]),
        HD.el('div', { class: 'field' }, [HD.el('label', { for: 'c-qty', text: 'Quantity' }), quantity]),
        HD.el('div', { class: 'field' }, [HD.el('label', { for: 'c-amt', text: 'Unit cost' }), amount]),
      ]),
      HD.el('div', { class: 'row', style: 'margin-bottom:1rem' }, [add]),

      lines.length ? HD.el('div', {}, [
        HD.el('div', { class: 'table-wrap' }, [
          HD.el('table', { class: 'list' }, [
            HD.el('thead', {}, [HD.el('tr', {}, [
              HD.el('th', { text: 'Item' }), HD.el('th', { text: 'Qty' }),
              HD.el('th', { text: 'Unit' }), HD.el('th', { text: 'Total' }), HD.el('th', {}),
            ])]),
            HD.el('tbody', {}, lines),
          ]),
        ]),
        HD.el('div', { class: 'total-row' }, [
          HD.el('span', { text: 'Total' }),
          HD.el('span', { text: HD.fmtMoney(data.totals ? data.totals.cost : 0) }),
        ]),
      ]) : HD.el('div', { class: 'faint', text: 'No costs recorded.' }),
    ]);
  }

  /* ---------------------------------------------------------------- render */

  function render() {
    var host = main();
    host.textContent = '';
    host.appendChild(HD.el('a', { href: backLink(), class: 'faint', text: '← Back to tickets' }));
    host.appendChild(headerBlock());

    var left = HD.el('div', { class: 'stack' });
    var right = HD.el('div', { class: 'stack' });

    left.appendChild(descriptionCard());

    if (HD.session.user.staff) {
      left.appendChild(solutionEditor());
      left.appendChild(notesCard());
      left.appendChild(timeCard());
      left.appendChild(costsCard());
      right.appendChild(controlsCard());
    } else {
      var solution = solutionCard();
      if (solution) left.appendChild(solution);
      right.appendChild(detailsCard());
    }

    var timeline = timelineCard();
    if (timeline) right.appendChild(timeline);

    host.appendChild(HD.el('div', { class: 'grid-2' }, [left, right]));
  }

  function backLink() {
    // Coming from the queue should go back to the queue — with its filters intact.
    if (document.referrer && document.referrer.indexOf('/queue.html') !== -1) return document.referrer;
    return HD.session.user.staff ? '/queue.html' : '/index.html';
  }

  /* ---------------------------------------------------------------- load */

  function reload() {
    return HD.api('/api/tickets/' + ticketId).then(function (fresh) {
      data = fresh;
      render();
    });
  }

  HD.init().then(function () {
    if (!Number.isFinite(ticketId) || ticketId <= 0) { fail('No ticket was specified.'); return null; }
    return HD.loadLookups().then(reload).catch(function (err) {
      fail(err.status === 404 ? 'That ticket does not exist, or you do not have access to it.' : err.message);
    });
  }).then(function () {
    // Someone else changing the ticket while it is open should be visible without a
    // refresh — two techs on the same ticket is exactly when that matters.
    window.addEventListener('hd:ticket:update', function (event) {
      if (Number(event.detail.id) === ticketId) reload();
    });
  });
}());
