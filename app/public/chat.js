/* Chat: the per-ticket conversation panel, the popup that opens from a ticket header, and
 * the corner dock.
 *
 * ONE panel implementation serves all three, so the conversation looks and behaves the
 * same for a requester reading it on their ticket and a tech reading it in the dock —
 * which is what the spec asked for, and means the bubble layout has a single definition.
 *
 * PRESENCE is the part worth understanding. While a panel is open and the tab is visible
 * it POSTs a heartbeat every 20 seconds. The server treats a recent heartbeat as "this
 * person is reading the thread right now" and suppresses the email alert; opening the
 * panel also cancels any alert already queued. Close the panel, or hide the tab, and the
 * heartbeats stop — so someone who walks away starts receiving alerts again.
 */
(function () {
  'use strict';

  var HEARTBEAT_MS = 20000;

  /* ---------------------------------------------------------------- panel */

  /**
   * Build a conversation panel for one ticket.
   * Returns { root, destroy, focus }.
   */
  function createPanel(ticket) {
    var ticketId = Number(ticket.ticket_id || ticket.id);
    var lastId = 0;
    var destroyed = false;

    var log = HD.el('div', { class: 'chat-log', role: 'log', 'aria-live': 'polite', 'aria-label': 'Conversation' });

    var input = HD.el('textarea', {
      rows: '1', placeholder: 'Write a message…', 'aria-label': 'Message',
      maxlength: '4000',
    });

    var sendBtn = HD.el('button', {
      class: 'chat-send', type: 'button', 'aria-label': 'Send message',
      html: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">'
          + '<path d="M2.5 21 23 12 2.5 3 2.5 10l14 2-14 2z"/></svg>',
    });

    var compose = HD.el('div', { class: 'chat-compose' }, [input, sendBtn]);
    var root = HD.el('div', { class: 'chat' }, [log, compose]);

    /* -------- rendering -------- */

    var lastDayStamp = null;

    function dayStamp(value) {
      var d = new Date(value);
      return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
    }

    function dayLabel(value) {
      var d = new Date(value);
      var today = new Date();
      var yesterday = new Date(Date.now() - 86400000);
      if (dayStamp(d) === dayStamp(today)) return 'Today';
      if (dayStamp(d) === dayStamp(yesterday)) return 'Yesterday';
      return HD.fmtDate(value);
    }

    function append(message) {
      if (message.id <= lastId) return;         // already shown; SSE and the fetch overlap
      lastId = Math.max(lastId, message.id);

      var stamp = dayStamp(message.created_at);
      if (stamp !== lastDayStamp) {
        lastDayStamp = stamp;
        log.appendChild(HD.el('div', { class: 'chat-day', text: dayLabel(message.created_at) }));
      }

      var bubble = HD.el('div', {}, [
        HD.el('div', { class: 'bubble', text: message.body }),
        HD.el('div', { class: 'msg-meta' }, [
          HD.el('span', { text: message.mine ? 'You' : message.sender_name }),
          HD.el('span', { text: HD.fmtTime(message.created_at) }),
        ]),
      ]);

      log.appendChild(HD.el('div', { class: 'msg' + (message.mine ? ' mine' : '') }, [
        HD.avatar({ name: message.sender_name, avatar_url: message.sender_avatar }, 'sm'),
        bubble,
      ]));
    }

    function scrollToEnd() { log.scrollTop = log.scrollHeight; }

    function atBottom() {
      // 60px of slack: a reader a line or two up still counts as following the thread.
      return log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    }

    /* -------- data -------- */

    function load() {
      return HD.api('/api/chat/' + ticketId + '/messages?after=' + lastId)
        .then(function (data) {
          if (destroyed) return;
          var wasAtBottom = atBottom() || lastId === 0;
          data.messages.forEach(append);
          if (wasAtBottom) scrollToEnd();
          if (!data.messages.length && lastId === 0) {
            log.appendChild(HD.el('div', { class: 'empty' }, [
              HD.el('div', { class: 'big', text: '💬', 'aria-hidden': 'true' }),
              HD.el('div', { text: 'No messages yet. Say hello.' }),
            ]));
          }
          markRead();
        })
        .catch(function (err) { HD.toast(err.message, 'error'); });
    }

    function send() {
      var body = input.value.trim();
      if (!body) return;

      sendBtn.disabled = true;
      input.disabled = true;

      HD.api('/api/chat/' + ticketId + '/messages', { method: 'POST', body: { body: body } })
        .then(function (data) {
          input.value = '';
          resize();
          // The SSE echo also arrives; append() de-duplicates on message id, so whichever
          // gets here first wins and the other is a no-op.
          append(data.message);
          scrollToEnd();
        })
        .catch(function (err) { HD.toast(err.message, 'error'); })
        .then(function () {
          sendBtn.disabled = false;
          input.disabled = false;
          input.focus();
        });
    }

    function markRead() {
      if (!lastId) return;
      HD.api('/api/chat/' + ticketId + '/read', { method: 'POST', body: { up_to: lastId } })
        .then(function () { HD.refreshUnread(); })
        .catch(function () { /* not worth surfacing */ });
    }

    /* -------- presence -------- */

    function beat() {
      if (destroyed || document.hidden) return;
      HD.api('/api/chat/' + ticketId + '/presence', { method: 'POST' })
        .catch(function () { /* a missed heartbeat only risks one extra email */ });
    }

    var heartbeat = setInterval(beat, HEARTBEAT_MS);
    beat();

    function onVisibility() {
      // Coming back to the tab should re-assert presence immediately rather than waiting
      // up to 20s — otherwise a message arriving in that gap emails someone who is looking
      // straight at the thread.
      if (!document.hidden) { beat(); markRead(); }
    }
    document.addEventListener('visibilitychange', onVisibility);

    /* -------- live updates -------- */

    function onMessage(event) {
      if (Number(event.detail.ticket_id) !== ticketId) return;
      var wasAtBottom = atBottom();
      append(event.detail.message);
      if (wasAtBottom) scrollToEnd();
      if (!document.hidden) markRead();
    }
    window.addEventListener('hd:chat:message', onMessage);

    /* -------- input behaviour -------- */

    function resize() {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 130) + 'px';
    }

    input.addEventListener('input', resize);
    input.addEventListener('keydown', function (event) {
      // Enter sends; Shift+Enter is a newline. On a touch keyboard Enter must insert a
      // newline instead — there is no Shift, and the send button is right there.
      if (event.key === 'Enter' && !event.shiftKey && !isTouch()) {
        event.preventDefault();
        send();
      }
    });
    sendBtn.addEventListener('click', send);
    log.addEventListener('scroll', function () { if (atBottom()) markRead(); });

    load();

    return {
      root: root,
      focus: function () { input.focus(); },
      destroy: function () {
        destroyed = true;
        clearInterval(heartbeat);
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('hd:chat:message', onMessage);
        // Tell the server the window is closed so alerts resume straight away, rather
        // than after the presence grace period lapses.
        HD.api('/api/chat/' + ticketId + '/presence', { method: 'DELETE' }).catch(function () {});
      },
    };
  }

  function isTouch() {
    return window.matchMedia('(hover: none) and (pointer: coarse)').matches;
  }

  /* ---------------------------------------------------------------- popup */

  var openPopup = null;

  /** The chat icon in a ticket header opens this. */
  HD.openChat = function (ticket) {
    if (openPopup) openPopup.close();

    var panel = createPanel(ticket);

    var dialog = HD.modal({
      title: 'Ticket #' + ticket.number,
      body: HD.el('div', { style: 'height:min(60vh,460px);display:flex;flex-direction:column;margin:-1rem' },
        [panel.root]),
      onClose: function () { panel.destroy(); openPopup = null; },
    });

    // The subject under the title, so a tech knows which conversation this is without
    // reading back through it.
    dialog.panel.querySelector('.modal-head h2').insertAdjacentElement(
      'afterend',
      HD.el('span', { class: 'faint', style: 'margin-left:.5rem', text: ticket.subject || '' }),
    );

    openPopup = dialog;
    panel.focus();
    return dialog;
  };

  /* ---------------------------------------------------------------- dock */

  /**
   * The corner dock: a launcher that opens a list of threads by ticket number, and opens
   * any of them in place. Staff only — a requester reaches their conversation from the
   * ticket itself, and a dock listing one thread would be clutter.
   */
  HD.initChatDock = function () {
    if (!HD.session || !HD.session.user || !HD.session.user.staff) return;
    if (document.querySelector('.dock-launcher')) return;

    var dock = null;
    var activePanel = null;
    // Held so the thread-list's live-refresh listener can be removed when the dock
    // switches view or closes; see showThreadList().
    var listUnreadListener = null;

    function dropListListener() {
      if (!listUnreadListener) return;
      window.removeEventListener('hd:unread', listUnreadListener);
      listUnreadListener = null;
    }

    var launcherBadge = HD.el('span', { class: 'badge-dot hidden' });
    var launcher = HD.el('button', {
      class: 'dock-launcher', type: 'button', 'aria-label': 'Open chats',
      onclick: function () { toggleDock(); },
    }, [
      HD.el('span', {
        'aria-hidden': 'true',
        html: '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor">'
            + '<path d="M12 3C6.99 3 3 6.36 3 10.5c0 2.3 1.24 4.35 3.2 5.72L5.5 20l4-2.1c.8.16 1.64.25 2.5.25 5.01 0 9-3.36 9-7.5S17.01 3 12 3z"/></svg>',
      }),
      launcherBadge,
    ]);
    document.body.appendChild(launcher);

    function renderBadge() {
      var total = (HD.unread && HD.unread.total) || 0;
      launcherBadge.textContent = total > 99 ? '99+' : String(total);
      launcherBadge.classList.toggle('hidden', total === 0);
      launcher.setAttribute('aria-label', total ? 'Open chats, ' + total + ' unread' : 'Open chats');
    }
    window.addEventListener('hd:unread', renderBadge);
    renderBadge();

    function closeDock() {
      dropListListener();
      if (activePanel) { activePanel.destroy(); activePanel = null; }
      if (dock) { dock.remove(); dock = null; }
      launcher.classList.remove('hidden');
    }

    function toggleDock() {
      if (dock) { closeDock(); return; }
      launcher.classList.add('hidden');
      showThreadList();
    }

    function dockShell(title, onBack) {
      var head = HD.el('div', { class: 'dock-head' }, [
        onBack && HD.el('button', {
          class: 'btn ghost btn-icon', 'aria-label': 'Back to all chats',
          html: '&larr;', onclick: onBack,
        }),
        HD.el('h3', { text: title }),
        HD.el('div', { class: 'grow' }),
        HD.el('button', { class: 'btn ghost btn-icon', 'aria-label': 'Close chats', html: '&times;', onclick: closeDock }),
      ].filter(Boolean));

      var body = HD.el('div', { class: 'dock-body' });
      var panel = HD.el('div', { class: 'dock', role: 'dialog', 'aria-label': title }, [head, body]);

      if (dock) dock.replaceWith(panel); else document.body.appendChild(panel);
      dock = panel;
      return body;
    }

    function showThreadList() {
      dropListListener();
      if (activePanel) { activePanel.destroy(); activePanel = null; }
      var body = dockShell('Chats', null);
      var list = HD.el('div', { class: 'thread-list' });
      body.appendChild(list);

      function paint(data) {
        list.textContent = '';
        if (!data.threads.length) {
          list.appendChild(HD.el('div', { class: 'empty' }, [
            HD.el('div', { class: 'big', text: '💬', 'aria-hidden': 'true' }),
            HD.el('div', { text: 'No conversations yet.' }),
            HD.el('div', { class: 'faint', text: 'Chats appear here once a ticket has messages.' }),
          ]));
          return;
        }

        data.threads.forEach(function (thread) {
          list.appendChild(HD.el('button', {
            class: 'thread' + (thread.unread ? ' unread' : ''),
            type: 'button',
            onclick: function () { showThread(thread); },
          }, [
            HD.el('div', { class: 'thread-main' }, [
              HD.el('div', { class: 'thread-title', text: '#' + thread.number + ' · ' + thread.subject }),
              HD.el('div', {
                class: 'thread-preview',
                text: (thread.last_sender ? thread.last_sender + ': ' : '') + thread.preview,
              }),
              HD.el('div', { class: 'faint', text: HD.timeAgo(thread.last_message_at) }),
            ]),
            thread.unread ? HD.el('span', { class: 'thread-count', text: String(thread.unread) }) : null,
          ]));
        });
      }

      paint(HD.unread || { threads: [] });
      HD.refreshUnread().then(function (data) { if (dock && data) paint(data); });

      // Keep the list live while it is on screen. The listener is torn down by
      // dockShell() on the next view change, and by closeDock() — mutation events are
      // deprecated and never fired reliably enough to hang cleanup off the node itself.
      listUnreadListener = function (event) { if (dock && !activePanel) paint(event.detail); };
      window.addEventListener('hd:unread', listUnreadListener);
    }

    function showThread(thread) {
      dropListListener();
      if (activePanel) activePanel.destroy();
      var body = dockShell('#' + thread.number, showThreadList);
      activePanel = createPanel({ ticket_id: thread.ticket_id, number: thread.number, subject: thread.subject });
      body.appendChild(activePanel.root);
      activePanel.focus();
    }

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && dock) closeDock();
    });
  };

  /**
   * Attach an unread badge to a chat icon anywhere on a page.
   * Used by the ticket header button so it carries the same indicator as the dock.
   */
  HD.bindChatBadge = function (button, ticketId) {
    var badge = HD.el('span', { class: 'badge-dot hidden' });
    button.appendChild(badge);

    function paint() {
      var thread = ((HD.unread && HD.unread.threads) || []).filter(function (t) {
        return Number(t.ticket_id) === Number(ticketId);
      })[0];
      var count = thread ? thread.unread : 0;
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.classList.toggle('hidden', !count);
    }

    window.addEventListener('hd:unread', paint);
    paint();
    return paint;
  };
}());
