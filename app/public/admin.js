/* Admin console.
 *
 * Tabs are rendered from one TABS table and the active tab lives in the URL hash, so a
 * particular panel can be linked to and survives a reload.
 *
 * Secret fields (SMTP password, OAuth client secrets) are never sent to the browser. The
 * API replies with `<field>_set: true/false` instead, so the inputs render empty with a
 * "currently set" note and submitting the form without retyping leaves the stored value
 * alone. That is deliberate: an admin's browser should never hold the mail password.
 */
(function () {
  'use strict';

  var settings = null;

  function panel() { return document.getElementById('panel'); }

  function field(label, control, hint) {
    return HD.el('div', { class: 'field' }, [
      HD.el('label', { for: control.id || null, text: label }),
      control,
      hint ? HD.el('div', { class: 'hint', text: hint }) : null,
    ].filter(Boolean));
  }

  function input(id, value, attrs) {
    return HD.el('input', Object.assign({ type: 'text', id: id, value: value == null ? '' : value }, attrs || {}));
  }

  function checkbox(id, label, checked, hint) {
    return HD.el('div', { class: 'field' }, [
      HD.el('label', { class: 'check', for: id }, [
        HD.el('input', { type: 'checkbox', id: id, checked: checked ? true : null }),
        HD.el('span', {}, [
          HD.el('span', { text: label }),
          hint ? HD.el('div', { class: 'hint', text: hint }) : null,
        ].filter(Boolean)),
      ]),
    ]);
  }

  function val(id) { return document.getElementById(id).value.trim(); }
  function checked(id) { return document.getElementById(id).checked; }

  function saveSettings(group, body, button) {
    button.disabled = true;
    return HD.api('/api/admin/settings/' + group, { method: 'PUT', body: body })
      .then(function (result) {
        settings[group] = result.settings;
        HD.toast('Saved');
      })
      .catch(function (err) { HD.toast(err.message, 'error'); })
      .then(function () { button.disabled = false; });
  }

  /* ================================================================ sign-in */

  function providerCard(name, title, cfg, extra) {
    var prefix = name === 'google' ? 'g' : 'm';
    var redirect = settings.redirect_uris[name];

    var children = [
      HD.el('div', { class: 'card-head' }, [
        HD.el('h2', { text: title }),
        HD.el('div', { class: 'grow' }),
        HD.el('span', {
          class: 'pill ' + (cfg.enabled ? 'status-resolved' : ''),
          text: cfg.enabled ? 'Enabled' : 'Disabled',
        }),
      ]),

      // The single most common cause of a failed OAuth setup is a redirect URI that does
      // not match to the character, so it is presented ready to copy rather than described.
      HD.el('div', { class: 'alert info' }, [
        HD.el('div', { style: 'font-weight:600;margin-bottom:.25rem', text: 'Redirect URI — paste this into the provider console' }),
        HD.el('code', { class: 'mono', style: 'word-break:break-all', text: redirect }),
      ]),

      checkbox(prefix + '-enabled', 'Enable ' + title, cfg.enabled),
      field('Client ID', input(prefix + '-id', cfg.client_id, { autocomplete: 'off' })),
      field('Client secret',
        input(prefix + '-secret', '', { type: 'password', autocomplete: 'new-password', placeholder: cfg.client_secret_set ? '•••••••• (unchanged)' : '' }),
        cfg.client_secret_set ? 'A secret is stored. Leave blank to keep it.' : 'Required.'),
    ];

    if (extra) children = children.concat(extra(prefix, cfg));

    children.push(field('Permitted email domains',
      input(prefix + '-domains', (cfg.allowed_domains || []).join(', ')),
      'Comma separated, e.g. "example.org, example.net". Leave empty to allow any account the provider lets through.'));

    var save = HD.el('button', { class: 'btn primary', type: 'button', text: 'Save' });
    save.addEventListener('click', function () {
      var body = {
        enabled: checked(prefix + '-enabled'),
        client_id: val(prefix + '-id'),
        client_secret: val(prefix + '-secret'),
        allowed_domains: val(prefix + '-domains'),
      };
      if (name === 'microsoft') body.tenant = val('m-tenant') || 'common';
      saveSettings('oauth_' + name, body, save).then(render);
    });
    children.push(HD.el('div', { class: 'row' }, [save]));

    return HD.el('div', { class: 'card' }, children);
  }

  function signInPanel() {
    var general = settings.general;

    var saveGeneral = HD.el('button', { class: 'btn primary', type: 'button', text: 'Save' });
    saveGeneral.addEventListener('click', function () {
      saveSettings('general', {
        site_name: val('site-name'),
        allow_local_login: checked('allow-local'),
        auto_create_users: checked('auto-create'),
      }, saveGeneral);
    });

    return HD.el('div', { class: 'stack' }, [
      HD.el('div', { class: 'card' }, [
        HD.el('div', { class: 'card-head' }, [HD.el('h2', { text: 'General' })]),
        field('Site name', input('site-name', general.site_name), 'Shown in the header and in outgoing email. Leave blank to use the value from the environment.'),
        checkbox('allow-local', 'Allow email and password sign-in', general.allow_local_login,
          'Turn this off once Google or Microsoft sign-in works. It cannot be turned off while it is the only way in.'),
        checkbox('auto-create', 'Create accounts automatically on first sign-in', general.auto_create_users,
          'Off means an administrator must add each address before that person can sign in.'),
        HD.el('div', { class: 'row' }, [saveGeneral]),
      ]),

      providerCard('google', 'Google sign-in', settings.oauth_google),

      providerCard('microsoft', 'Microsoft sign-in', settings.oauth_microsoft, function (prefix, cfg) {
        return [field('Directory (tenant) ID', input('m-tenant', cfg.tenant || 'common'),
          '"common" accepts any Microsoft account. Paste your directory GUID to restrict sign-in to one organisation.')];
      }),
    ]);
  }

  /* ================================================================ mail */

  function mailPanel() {
    var smtp = settings.smtp;

    var save = HD.el('button', { class: 'btn primary', type: 'button', text: 'Save' });
    var test = HD.el('button', { class: 'btn', type: 'button', text: 'Send test email' });

    save.addEventListener('click', function () {
      saveSettings('smtp', {
        enabled: checked('s-enabled'),
        host: val('s-host'),
        port: Number(val('s-port')) || 587,
        secure: checked('s-secure'),
        user: val('s-user'),
        pass: val('s-pass'),
        from_email: val('s-from'),
        from_name: val('s-fromname'),
        reply_to: val('s-replyto'),
        allow_self_signed: checked('s-selfsigned'),
      }, save).then(render);
    });

    test.addEventListener('click', function () {
      test.disabled = true;
      test.textContent = 'Sending…';
      HD.api('/api/admin/settings/smtp/test', { method: 'POST', body: { to: val('s-testto') } })
        .then(function (result) { HD.toast('Test message sent to ' + result.sent_to); })
        .catch(function (err) { HD.toast(err.message, 'error'); })
        .then(function () { test.disabled = false; test.textContent = 'Send test email'; });
    });

    return HD.el('div', { class: 'stack' }, [
      HD.el('div', { class: 'card' }, [
        HD.el('div', { class: 'card-head' }, [
          HD.el('h2', { text: 'Outgoing mail' }),
          HD.el('div', { class: 'grow' }),
          HD.el('span', {
            class: 'pill ' + (smtp.enabled ? 'status-resolved' : ''),
            text: smtp.enabled ? 'Enabled' : 'Disabled',
          }),
        ]),

        checkbox('s-enabled', 'Send email', smtp.enabled,
          'While this is off nothing is queued — no ticket confirmations and no chat alerts.'),

        HD.el('div', { class: 'field-row two' }, [
          field('SMTP server', input('s-host', smtp.host, { placeholder: 'smtp.example.com' })),
          field('Port', input('s-port', smtp.port, { type: 'number', min: '1', max: '65535' })),
        ]),

        checkbox('s-secure', 'Connect with implicit TLS (port 465)', smtp.secure,
          'Leave off for port 587, which upgrades to TLS with STARTTLS after connecting.'),

        HD.el('div', { class: 'field-row two' }, [
          field('Username', input('s-user', smtp.user, { autocomplete: 'off' })),
          field('Password',
            input('s-pass', '', { type: 'password', autocomplete: 'new-password', placeholder: smtp.pass_set ? '•••••••• (unchanged)' : '' }),
            smtp.pass_set ? 'A password is stored. Leave blank to keep it.' : ''),
        ]),

        HD.el('div', { class: 'field-row two' }, [
          field('From address', input('s-from', smtp.from_email, { type: 'email', placeholder: 'helpdesk@example.com' })),
          field('From name', input('s-fromname', smtp.from_name, { placeholder: 'Help Desk' })),
        ]),

        field('Reply-to (optional)', input('s-replyto', smtp.reply_to, { type: 'email' })),

        checkbox('s-selfsigned', 'Accept a self-signed certificate', smtp.allow_self_signed,
          'Only for an internal relay. It makes the connection interceptable — leave off otherwise.'),

        HD.el('div', { class: 'row' }, [save]),
      ]),

      HD.el('div', { class: 'card' }, [
        HD.el('div', { class: 'card-head' }, [HD.el('h2', { text: 'Test' })]),
        HD.el('p', { class: 'faint', text: 'Saves nothing — connects with the settings above and sends one message.' }),
        field('Send to', input('s-testto', HD.session.user.email, { type: 'email' })),
        HD.el('div', { class: 'row' }, [test]),
      ]),
    ]);
  }

  /* ================================================================ chat */

  function chatPanel() {
    var chat = settings.chat;
    var save = HD.el('button', { class: 'btn primary', type: 'button', text: 'Save' });

    save.addEventListener('click', function () {
      saveSettings('chat', {
        alert_delay_seconds: Number(val('c-delay')),
        alert_cooldown_minutes: Number(val('c-cooldown')),
        presence_grace_seconds: Number(val('c-grace')),
      }, save);
    });

    return HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [HD.el('h2', { text: 'Chat email alerts' })]),

      HD.el('div', { class: 'alert info' },
        'A chat message only ever emails someone who is NOT looking at the conversation. '
        + 'While both people have the chat window open, nothing is sent. These three settings '
        + 'control how that is judged.'),

      field('Delay before sending (seconds)',
        input('c-delay', chat.alert_delay_seconds, { type: 'number', min: '0', max: '3600' }),
        'How long an alert waits before going out. If the recipient opens the chat inside this window it is cancelled and no email is sent. 45 is a good default.'),

      field('Quiet period after an alert (minutes)',
        input('c-cooldown', chat.alert_cooldown_minutes, { type: 'number', min: '0', max: '1440' }),
        'Once someone has been emailed about a conversation, stay quiet this long however many more messages arrive. Stops a burst of messages filling their inbox.'),

      field('Treat as "in the chat" for (seconds)',
        input('c-grace', chat.presence_grace_seconds, { type: 'number', min: '30', max: '3600' }),
        'An open chat window checks in every 20 seconds. Anyone who checked in within this many seconds counts as reading the thread. Keep it comfortably above 20.'),

      HD.el('div', { class: 'row' }, [save]),
    ]);
  }

  /* ================================================================ people */

  function peoplePanel() {
    var host = HD.el('div', { class: 'stack' });

    var search = HD.el('input', { type: 'search', placeholder: 'Search by name or address' });
    var addBtn = HD.el('button', { class: 'btn primary', type: 'button', text: 'Add person' });
    var list = HD.el('div', { class: 'card flush' }, [HD.el('div', { class: 'empty' }, [HD.el('span', { class: 'spinner' })])]);

    addBtn.addEventListener('click', function () { editUser(null); });

    var timer = null;
    search.addEventListener('input', function () {
      clearTimeout(timer);
      timer = setTimeout(loadUsers, 250);
    });

    function loadUsers() {
      return HD.api('/api/admin/users?q=' + encodeURIComponent(search.value.trim()))
        .then(function (data) { renderUsers(data.users); })
        .catch(function (err) { list.innerHTML = '<div class="empty">' + HD.escape(err.message) + '</div>'; });
    }

    function roleLabel(user) {
      if (user.is_admin) return 'Administrator';
      if (user.is_tech) return 'Technician';
      return 'User';
    }

    function renderUsers(users) {
      list.textContent = '';
      if (!users.length) {
        list.appendChild(HD.el('div', { class: 'empty', text: 'Nobody matches that search.' }));
        return;
      }

      var rows = users.map(function (user) {
        var sites = (user.sites || []).map(function (s) { return s.name; }).join(', ');
        return HD.el('tr', {}, [
          HD.el('td', { 'data-label': 'Name' }, [
            HD.el('div', { class: 'row', style: 'gap:.5rem' }, [
              HD.avatar(user, 'sm'),
              HD.el('div', {}, [
                HD.el('div', { text: user.name || '—', style: user.is_active ? '' : 'text-decoration:line-through' }),
                HD.el('div', { class: 'faint', text: user.email }),
              ]),
            ]),
          ]),
          HD.el('td', { 'data-label': 'Role' }, [
            HD.el('span', { class: 'pill' + (user.is_admin ? ' status-open' : ''), text: roleLabel(user) }),
            user.is_active ? null : HD.el('span', { class: 'pill status-closed', style: 'margin-left:.3rem', text: 'Disabled' }),
          ].filter(Boolean)),
          HD.el('td', { 'data-label': 'Sites', class: 'faint', text: sites || (user.is_tech || user.is_admin ? 'No sites' : '—') }),
          HD.el('td', { 'data-label': 'Open', class: 'nowrap', text: String(user.open_tickets) }),
          HD.el('td', { 'data-label': 'Sign-in', class: 'faint nowrap' }, [
            HD.el('span', {
              text: [user.has_password ? 'Password' : null, user.has_google ? 'Google' : null,
                user.has_microsoft ? 'Microsoft' : null].filter(Boolean).join(', ') || 'None',
            }),
          ]),
          HD.el('td', {}, [
            HD.el('button', { class: 'btn sm', type: 'button', text: 'Edit', onclick: function () { editUser(user); } }),
          ]),
        ]);
      });

      list.appendChild(HD.el('div', { class: 'table-wrap' }, [
        HD.el('table', { class: 'list' }, [
          HD.el('thead', {}, [HD.el('tr', {}, [
            HD.el('th', { text: 'Person' }), HD.el('th', { text: 'Role' }),
            HD.el('th', { text: 'Sites covered' }), HD.el('th', { text: 'Open' }),
            HD.el('th', { text: 'Sign-in' }), HD.el('th', {}),
          ])]),
          HD.el('tbody', {}, rows),
        ]),
      ]));
    }

    function editUser(user) {
      var isNew = !user;
      var sites = HD.lookups.sites;

      var nameInput = input('u-name', user ? user.name : '');
      var emailInput = input('u-email', user ? user.email : '', { type: 'email', disabled: user ? true : null, autocapitalize: 'off' });
      var passwordInput = input('u-pass', '', {
        type: 'password', autocomplete: 'new-password',
        placeholder: user && user.has_password ? '•••••••• (unchanged)' : 'Optional',
      });

      var techBox = HD.el('input', { type: 'checkbox', id: 'u-tech', checked: user && user.is_tech ? true : null });
      var adminBox = HD.el('input', { type: 'checkbox', id: 'u-admin', checked: user && user.is_admin ? true : null });
      var activeBox = HD.el('input', { type: 'checkbox', id: 'u-active', checked: !user || user.is_active ? true : null });

      var siteChecks = sites.map(function (site) {
        var covered = user && (user.sites || []).some(function (s) { return Number(s.id) === Number(site.id); });
        return HD.el('label', { class: 'check' }, [
          HD.el('input', { type: 'checkbox', value: String(site.id), checked: covered ? true : null, 'data-site': '1' }),
          HD.el('span', { text: site.name + (site.is_active ? '' : ' (disabled)') }),
        ]);
      });

      var siteSection = HD.el('div', { class: 'field' }, [
        HD.el('label', { text: 'Sites this technician covers' }),
        HD.el('div', { class: 'hint', style: 'margin-bottom:.4rem' },
          'New tickets from these sites are assigned to this person automatically — to whoever '
          + 'covers the site and has the fewest open tickets.'),
        HD.el('div', {}, siteChecks.length ? siteChecks : [HD.el('div', { class: 'faint', text: 'No sites exist yet.' })]),
      ]);

      function syncSiteVisibility() {
        siteSection.classList.toggle('hidden', !techBox.checked && !adminBox.checked);
      }
      techBox.addEventListener('change', syncSiteVisibility);
      adminBox.addEventListener('change', syncSiteVisibility);

      var body = HD.el('div', {}, [
        field('Name', nameInput),
        field('Email address', emailInput, user ? 'The address cannot be changed after the account exists.' : ''),
        field('Password', passwordInput,
          'Optional. Leave blank for an account that signs in with Google or Microsoft only.'),
        HD.el('div', { class: 'field' }, [
          HD.el('label', { class: 'check' }, [techBox, HD.el('span', { text: 'Technician — can see and work every ticket' })]),
          HD.el('label', { class: 'check' }, [adminBox, HD.el('span', { text: 'Administrator — can also reach this console' })]),
          user ? HD.el('label', { class: 'check' }, [activeBox, HD.el('span', { text: 'Account is active' })]) : null,
        ].filter(Boolean)),
        siteSection,
      ]);

      var dialog = HD.modal({
        title: isNew ? 'Add person' : 'Edit ' + (user.name || user.email),
        body: body,
        actions: [
          { label: 'Cancel' },
          !isNew ? {
            label: 'Delete', kind: 'danger',
            onClick: function (close) {
              HD.confirm({
                title: 'Delete this account?',
                message: 'If they have raised tickets this will fail — disable the account instead, which keeps the history.',
                confirmLabel: 'Delete', danger: true,
              }).then(function (yes) {
                if (!yes) return;
                HD.api('/api/admin/users/' + user.id, { method: 'DELETE' })
                  .then(function () { close(); HD.toast('Account deleted'); loadUsers(); })
                  .catch(function (err) { HD.toast(err.message, 'error'); });
              });
            },
          } : null,
          { label: 'Save', kind: 'primary', onClick: function (close) { save(close); } },
        ].filter(Boolean),
      });

      syncSiteVisibility();

      function save(close) {
        var siteIds = [].slice.call(body.querySelectorAll('input[data-site]'))
          .filter(function (box) { return box.checked; })
          .map(function (box) { return Number(box.value); });

        var payload = {
          name: nameInput.value.trim(),
          is_tech: techBox.checked,
          is_admin: adminBox.checked,
        };
        if (!isNew) payload.is_active = activeBox.checked;
        if (passwordInput.value) payload.password = passwordInput.value;

        var request;
        if (isNew) {
          payload.email = emailInput.value.trim();
          request = HD.api('/api/admin/users', { method: 'POST', body: payload })
            .then(function (result) { return result.user.id; });
        } else {
          request = HD.api('/api/admin/users/' + user.id, { method: 'PATCH', body: payload })
            .then(function () { return user.id; });
        }

        request
          .then(function (id) {
            if (!payload.is_tech && !payload.is_admin) return null;   // sites need a tech
            return HD.api('/api/admin/users/' + id + '/sites', { method: 'PUT', body: { site_ids: siteIds } });
          })
          .then(function () { close(); HD.toast('Saved'); loadUsers(); })
          .catch(function (err) { HD.toast(err.message, 'error'); });
      }
    }

    host.appendChild(HD.el('div', { class: 'row between wrap' }, [
      HD.el('div', { style: 'flex:1;min-width:200px' }, [search]),
      addBtn,
    ]));
    host.appendChild(list);
    loadUsers();
    return host;
  }

  /* ================================================================ lists */

  function listsPanel() {
    var host = HD.el('div', { class: 'stack' });

    [
      { kind: 'sites', title: 'Sites', hint: 'Where the problem is. Technicians are assigned to sites, and tickets from a site go to its technicians automatically.' },
      { kind: 'categories', title: 'Categories', hint: 'Optional on a ticket. Used for filtering the queue.' },
      { kind: 'priorities', title: 'Priorities', hint: 'The order here is the urgency order — the top entry sorts first in the queue. Exactly one is the default for new tickets.' },
    ].forEach(function (spec) {
      host.appendChild(lookupCard(spec));
    });

    return host;
  }

  function lookupCard(spec) {
    var listEl = HD.el('ul', { class: 'sortable-list' });
    var card = HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [
        HD.el('h2', { text: spec.title }),
        HD.el('div', { class: 'grow' }),
        HD.el('button', { class: 'btn sm primary', type: 'button', text: 'Add', onclick: function () { edit(null); } }),
      ]),
      HD.el('p', { class: 'faint', text: spec.hint }),
      listEl,
    ]);

    function load() {
      return HD.api('/api/admin/lookups/' + spec.kind)
        .then(function (data) { render(data.items); })
        .catch(function (err) { listEl.innerHTML = '<li class="faint">' + HD.escape(err.message) + '</li>'; });
    }

    function render(items) {
      listEl.textContent = '';
      if (!items.length) {
        listEl.appendChild(HD.el('li', { class: 'faint', text: 'Nothing here yet.' }));
        return;
      }

      items.forEach(function (item) {
        var li = HD.el('li', {
          class: item.is_active ? '' : 'inactive',
          draggable: 'true', 'data-id': String(item.id),
        }, [
          HD.el('button', { class: 'drag-handle', type: 'button', 'aria-label': 'Reorder', text: '⋮⋮' }),
          spec.kind === 'priorities'
            ? HD.el('span', { class: 'swatch', style: 'background:' + (item.color || '#888') })
            : null,
          HD.el('div', { class: 'grow' }, [
            HD.el('span', { text: item.name }),
            item.is_default ? HD.el('span', { class: 'pill status-open', style: 'margin-left:.4rem', text: 'Default' }) : null,
            !item.is_active ? HD.el('span', { class: 'pill', style: 'margin-left:.4rem', text: 'Disabled' }) : null,
            HD.el('div', { class: 'faint', text: item.ticket_count + ' ticket' + (item.ticket_count === 1 ? '' : 's') }),
          ].filter(Boolean)),
          HD.el('button', { class: 'btn sm ghost', type: 'button', text: 'Edit', onclick: function () { edit(item); } }),
        ].filter(Boolean));

        // Drag to reorder. Pointer-only, which is why the arrow buttons in the edit
        // dialog also change position — a keyboard user must not be locked out of it.
        li.addEventListener('dragstart', function (event) {
          li.classList.add('dragging');
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', String(item.id));
        });
        li.addEventListener('dragend', function () { li.classList.remove('dragging'); persistOrder(); });
        li.addEventListener('dragover', function (event) {
          event.preventDefault();
          var dragging = listEl.querySelector('.dragging');
          if (!dragging || dragging === li) return;
          var box = li.getBoundingClientRect();
          var after = (event.clientY - box.top) / box.height > 0.5;
          listEl.insertBefore(dragging, after ? li.nextSibling : li);
        });

        listEl.appendChild(li);
      });
    }

    function persistOrder() {
      var ids = [].slice.call(listEl.querySelectorAll('li[data-id]'))
        .map(function (li) { return Number(li.getAttribute('data-id')); });
      if (!ids.length) return;
      HD.api('/api/admin/lookups/' + spec.kind + '/order', { method: 'PUT', body: { ids: ids } })
        .then(function () { HD.loadLookups(true); })
        .catch(function (err) { HD.toast(err.message, 'error'); load(); });
    }

    function edit(item) {
      var isNew = !item;
      var nameInput = input('l-name', item ? item.name : '');
      var addressInput = input('l-address', item ? item.address : '');
      var colorInput = HD.el('input', { type: 'color', id: 'l-color', value: (item && item.color) || '#2563eb' });
      var activeBox = HD.el('input', { type: 'checkbox', id: 'l-active', checked: !item || item.is_active ? true : null });
      var defaultBox = HD.el('input', { type: 'checkbox', id: 'l-default', checked: item && item.is_default ? true : null });

      var body = HD.el('div', {}, [
        field('Name', nameInput),
        spec.kind === 'sites' ? field('Address (optional)', addressInput) : null,
        spec.kind === 'priorities' ? field('Colour', colorInput, 'Used for the priority pill in the queue.') : null,
        HD.el('div', { class: 'field' }, [
          HD.el('label', { class: 'check' }, [activeBox,
            HD.el('span', {}, [
              HD.el('span', { text: 'Active' }),
              HD.el('div', { class: 'hint', text: 'Disabled entries stop appearing on new tickets but stay on existing ones.' }),
            ])]),
          spec.kind === 'priorities' ? HD.el('label', { class: 'check' }, [defaultBox,
            HD.el('span', { text: 'Default for new tickets' })]) : null,
        ].filter(Boolean)),
      ].filter(Boolean));

      HD.modal({
        title: (isNew ? 'Add ' : 'Edit ') + spec.title.toLowerCase().replace(/s$/, ''),
        body: body,
        actions: [
          { label: 'Cancel' },
          !isNew ? {
            label: 'Delete', kind: 'danger',
            onClick: function (close) {
              HD.confirm({
                title: 'Delete "' + item.name + '"?',
                message: item.ticket_count
                  ? 'It is used by ' + item.ticket_count + ' ticket(s), so deleting will be refused. Disable it instead.'
                  : 'This cannot be undone.',
                confirmLabel: 'Delete', danger: true,
              }).then(function (yes) {
                if (!yes) return;
                HD.api('/api/admin/lookups/' + spec.kind + '/' + item.id, { method: 'DELETE' })
                  .then(function () { close(); HD.toast('Deleted'); load(); HD.loadLookups(true); })
                  .catch(function (err) { HD.toast(err.message, 'error'); });
              });
            },
          } : null,
          {
            label: 'Save', kind: 'primary',
            onClick: function (close) {
              var payload = { name: nameInput.value.trim(), is_active: activeBox.checked };
              if (spec.kind === 'sites') payload.address = addressInput.value.trim();
              if (spec.kind === 'priorities') {
                payload.color = colorInput.value;
                payload.is_default = defaultBox.checked;
              }

              var request = isNew
                ? HD.api('/api/admin/lookups/' + spec.kind, { method: 'POST', body: payload })
                : HD.api('/api/admin/lookups/' + spec.kind + '/' + item.id, { method: 'PATCH', body: payload });

              request
                .then(function () { close(); HD.toast('Saved'); load(); HD.loadLookups(true); })
                .catch(function (err) { HD.toast(err.message, 'error'); });
            },
          },
        ].filter(Boolean),
      });
    }

    load();
    return card;
  }

  /* ================================================================ templates */

  function templatesPanel() {
    var host = HD.el('div', { class: 'stack' });
    var list = HD.el('div', { class: 'card flush' }, [HD.el('div', { class: 'empty' }, [HD.el('span', { class: 'spinner' })])]);

    function load() {
      return HD.api('/api/admin/templates').then(function (data) {
        list.textContent = '';
        var rows = data.templates.map(function (tpl) {
          return HD.el('tr', {}, [
            HD.el('td', { 'data-label': 'Template' }, [
              HD.el('div', { text: tpl.name, style: 'font-weight:600' }),
              HD.el('div', { class: 'faint', text: tpl.description }),
            ]),
            HD.el('td', { 'data-label': 'Subject', class: 'faint', text: tpl.subject }),
            HD.el('td', { 'data-label': 'Status' }, [
              HD.el('span', {
                class: 'pill ' + (tpl.is_enabled ? 'status-resolved' : 'status-closed'),
                text: tpl.is_enabled ? 'On' : 'Off',
              }),
            ]),
            HD.el('td', {}, [
              HD.el('button', { class: 'btn sm', type: 'button', text: 'Edit', onclick: function () { edit(tpl.key); } }),
            ]),
          ]);
        });

        list.appendChild(HD.el('div', { class: 'table-wrap' }, [
          HD.el('table', { class: 'list' }, [
            HD.el('thead', {}, [HD.el('tr', {}, [
              HD.el('th', { text: 'Template' }), HD.el('th', { text: 'Subject' }),
              HD.el('th', { text: 'Status' }), HD.el('th', {}),
            ])]),
            HD.el('tbody', {}, rows),
          ]),
        ]));
      });
    }

    function edit(key) {
      HD.api('/api/admin/templates/' + key).then(function (data) {
        var tpl = data.template;

        var subject = input('t-subject', tpl.subject);
        var html = HD.el('textarea', { id: 't-html', rows: '12', style: 'font-family:var(--mono);font-size:.85rem' });
        var text = HD.el('textarea', { id: 't-text', rows: '8', style: 'font-family:var(--mono);font-size:.85rem' });
        var enabled = HD.el('input', { type: 'checkbox', id: 't-enabled', checked: tpl.is_enabled ? true : null });
        html.value = tpl.body_html;
        text.value = tpl.body_text;

        var vars = HD.el('div', { class: 'row wrap', style: 'gap:.3rem' },
          (tpl.variables || []).map(function (name) {
            // Click to copy: retyping {{ticket_number}} by hand is how a template ends up
            // with a placeholder that never substitutes.
            return HD.el('button', {
              class: 'pill mono', type: 'button', style: 'cursor:pointer;border:1px solid var(--border)',
              text: '{{' + name + '}}',
              onclick: function () {
                navigator.clipboard.writeText('{{' + name + '}}')
                  .then(function () { HD.toast('Copied {{' + name + '}}'); })
                  .catch(function () { HD.toast('Could not copy', 'error'); });
              },
            });
          }));

        var body = HD.el('div', {}, [
          HD.el('p', { class: 'faint', text: tpl.description }),
          HD.el('div', { class: 'field' }, [
            HD.el('label', { text: 'Available placeholders — click to copy' }), vars,
          ]),
          field('Subject', subject),
          field('HTML body', html),
          field('Plain text body', text,
            'Sent alongside the HTML. Do not leave it empty — a message with no plain-text part is far more likely to be filtered as spam.'),
          HD.el('div', { class: 'field' }, [
            HD.el('label', { class: 'check' }, [enabled, HD.el('span', { text: 'Send this notification' })]),
          ]),
        ]);

        HD.modal({
          title: tpl.name,
          wide: true,
          body: body,
          actions: [
            { label: 'Cancel' },
            {
              label: 'Send test', onClick: function () {
                HD.api('/api/admin/templates/' + key + '/test', { method: 'POST', body: { to: HD.session.user.email } })
                  .then(function (r) { HD.toast('Test sent to ' + r.sent_to); })
                  .catch(function (err) { HD.toast(err.message, 'error'); });
              },
            },
            {
              label: 'Save', kind: 'primary',
              onClick: function (close) {
                HD.api('/api/admin/templates/' + key, {
                  method: 'PUT',
                  body: {
                    subject: subject.value.trim(),
                    body_html: html.value,
                    body_text: text.value,
                    is_enabled: enabled.checked,
                  },
                })
                  .then(function () { close(); HD.toast('Template saved'); load(); })
                  .catch(function (err) { HD.toast(err.message, 'error'); });
              },
            },
          ],
        });
      }).catch(function (err) { HD.toast(err.message, 'error'); });
    }

    host.appendChild(HD.el('div', { class: 'card' }, [
      HD.el('div', { class: 'card-head' }, [HD.el('h2', { text: 'Email templates' })]),
      HD.el('p', { class: 'faint', style: 'margin:0' },
        'Edit what the help desk sends. Placeholders in double braces are replaced when the '
        + 'message is built; anything in the HTML body is escaped, so a ticket subject cannot break the layout.'),
    ]));
    host.appendChild(list);
    load();
    return host;
  }

  /* ================================================================ diagnostics */

  function diagnosticsPanel() {
    var host = HD.el('div', { class: 'stack' });
    var outbox = HD.el('div', { class: 'card flush' });
    var audit = HD.el('div', { class: 'card flush' });

    HD.api('/api/admin/outbox').then(function (data) {
      outbox.textContent = '';
      outbox.appendChild(HD.el('div', { class: 'card-head' }, [
        HD.el('h2', { text: 'Mail queue' }),
        HD.el('div', { class: 'grow' }),
        HD.el('span', { class: 'pill', text: data.stats.pending + ' pending' }),
        HD.el('span', { class: 'pill status-resolved', text: data.stats.sent + ' sent' }),
        HD.el('span', { class: 'pill status-closed', text: data.stats.cancelled + ' cancelled' }),
      ]));

      // "Cancelled" is usually a success, not a failure: it is a chat alert that was
      // dropped because the recipient opened the conversation in time.
      outbox.appendChild(HD.el('p', { class: 'faint', style: 'padding:0 1rem' },
        'Cancelled usually means a chat alert was dropped because the recipient opened the '
        + 'conversation before it was due — that is the system working as intended.'));

      if (!data.messages.length) {
        outbox.appendChild(HD.el('div', { class: 'empty', text: 'Nothing has been queued yet.' }));
        return;
      }

      var rows = data.messages.map(function (m) {
        var state = m.sent_at ? 'Sent' : m.cancelled_at ? 'Cancelled' : 'Pending';
        var cls = m.sent_at ? 'status-resolved' : m.cancelled_at ? 'status-closed' : 'status-open';
        return HD.el('tr', {}, [
          HD.el('td', { 'data-label': 'To', class: 'faint', text: m.to_email }),
          HD.el('td', { 'data-label': 'Subject', text: m.subject }),
          HD.el('td', { 'data-label': 'State' }, [HD.el('span', { class: 'pill ' + cls, text: state })]),
          HD.el('td', { 'data-label': 'When', class: 'faint nowrap', text: HD.timeAgo(m.sent_at || m.created_at) }),
          HD.el('td', { 'data-label': 'Error', class: 'faint', text: m.last_error || '' }),
        ]);
      });

      outbox.appendChild(HD.el('div', { class: 'table-wrap' }, [
        HD.el('table', { class: 'list' }, [
          HD.el('thead', {}, [HD.el('tr', {}, [
            HD.el('th', { text: 'To' }), HD.el('th', { text: 'Subject' }), HD.el('th', { text: 'State' }),
            HD.el('th', { text: 'When' }), HD.el('th', { text: 'Error' }),
          ])]),
          HD.el('tbody', {}, rows),
        ]),
      ]));
    }).catch(function (err) { outbox.innerHTML = '<div class="empty">' + HD.escape(err.message) + '</div>'; });

    HD.api('/api/admin/audit?limit=100').then(function (data) {
      audit.textContent = '';
      audit.appendChild(HD.el('div', { class: 'card-head' }, [HD.el('h2', { text: 'Recent activity' })]));

      var rows = data.entries.map(function (entry) {
        return HD.el('tr', {}, [
          HD.el('td', { 'data-label': 'When', class: 'faint nowrap', text: HD.fmtDateTime(entry.created_at) }),
          HD.el('td', { 'data-label': 'Who', text: entry.actor }),
          HD.el('td', { 'data-label': 'What', class: 'mono', text: entry.action }),
          HD.el('td', { 'data-label': 'Target', class: 'faint', text: entry.entity + (entry.entity_id ? ' #' + entry.entity_id : '') }),
        ]);
      });

      audit.appendChild(HD.el('div', { class: 'table-wrap' }, [
        HD.el('table', { class: 'list' }, [
          HD.el('thead', {}, [HD.el('tr', {}, [
            HD.el('th', { text: 'When' }), HD.el('th', { text: 'Who' }),
            HD.el('th', { text: 'Action' }), HD.el('th', { text: 'Target' }),
          ])]),
          HD.el('tbody', {}, rows),
        ]),
      ]));
    }).catch(function (err) { audit.innerHTML = '<div class="empty">' + HD.escape(err.message) + '</div>'; });

    host.appendChild(outbox);
    host.appendChild(audit);
    return host;
  }

  /* ================================================================ shell */

  var TABS = [
    { key: 'signin', label: 'Sign-in', build: signInPanel },
    { key: 'mail', label: 'Email', build: mailPanel },
    { key: 'people', label: 'People', build: peoplePanel },
    { key: 'lists', label: 'Sites & lists', build: listsPanel },
    { key: 'templates', label: 'Templates', build: templatesPanel },
    { key: 'chat', label: 'Chat alerts', build: chatPanel },
    { key: 'diag', label: 'Diagnostics', build: diagnosticsPanel },
  ];

  function activeKey() {
    var key = (location.hash || '').replace('#', '');
    return TABS.some(function (t) { return t.key === key; }) ? key : TABS[0].key;
  }

  function render() {
    var current = activeKey();

    var tabs = document.getElementById('tabs');
    tabs.textContent = '';
    TABS.forEach(function (tab) {
      tabs.appendChild(HD.el('button', {
        class: 'tab', role: 'tab', type: 'button',
        'aria-selected': String(tab.key === current),
        text: tab.label,
        onclick: function () { location.hash = tab.key; },
      }));
    });

    var host = panel();
    host.textContent = '';
    host.appendChild(TABS.filter(function (t) { return t.key === current; })[0].build());
  }

  /* The bootstrap account is a shared password in an environment file. Say so, in the
   * console, until it is dealt with — a temporary credential that nobody is reminded
   * about is a permanent one. */
  function bootstrapWarning() {
    HD.api('/api/admin/users?q=').then(function (data) {
      var federated = data.users.filter(function (u) {
        return u.is_admin && u.is_active && (u.has_google || u.has_microsoft);
      });
      var bootstrap = data.users.filter(function (u) {
        return u.is_admin && u.is_active && u.has_password && !u.has_google && !u.has_microsoft;
      });
      if (!bootstrap.length || !federated.length) return;

      document.getElementById('bootstrap-warning').appendChild(HD.el('div', { class: 'alert warn' },
        'Google or Microsoft sign-in is working for an administrator. The password-only '
        + 'administrator account (' + bootstrap.map(function (u) { return u.email; }).join(', ')
        + ') was only meant for setup — disable it under People.'));
    }).catch(function () { /* advisory only */ });
  }

  HD.init({ requireAdmin: true })
    .then(function () { return Promise.all([HD.loadLookups(), HD.api('/api/admin/settings')]); })
    .then(function (results) {
      settings = results[1];
      render();
      bootstrapWarning();
      window.addEventListener('hashchange', render);
    })
    .catch(function (err) {
      panel().innerHTML = '<div class="alert error">' + HD.escape(err.message) + '</div>';
    });
}());
