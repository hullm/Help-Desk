/* Sign-in page. */
(function () {
  'use strict';

  // Brand marks are inlined rather than fetched: the CSP forbids remote images, and two
  // small paths are cheaper than two requests anyway.
  var MARKS = {
    google: '<svg viewBox="0 0 24 24" aria-hidden="true">'
      + '<path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.76h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>'
      + '<path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.76c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23z"/>'
      + '<path fill="#FBBC05" d="M5.84 14.11a6.6 6.6 0 0 1 0-4.22V7.05H2.18a11 11 0 0 0 0 9.9l3.66-2.84z"/>'
      + '<path fill="#EA4335" d="M12 4.75c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 1.46 14.97.5 12 .5A11 11 0 0 0 2.18 7.05l3.66 2.84c.87-2.6 3.3-4.14 6.16-4.14z"/></svg>',
    microsoft: '<svg viewBox="0 0 23 23" aria-hidden="true">'
      + '<path fill="#f25022" d="M1 1h10v10H1z"/><path fill="#7fba00" d="M12 1h10v10H12z"/>'
      + '<path fill="#00a4ef" d="M1 12h10v10H1z"/><path fill="#ffb900" d="M12 12h10v10H12z"/></svg>',
  };

  var messageBox = document.getElementById('message');

  function showMessage(text, kind) {
    messageBox.innerHTML = '';
    if (!text) return;
    messageBox.appendChild(HD.el('div', { class: 'alert ' + (kind || 'error'), text: text }));
  }

  /** Where to land after signing in. Same-origin paths only — see the server's safeNext. */
  function nextPath() {
    var raw = new URLSearchParams(location.search).get('next') || '/index.html';
    if (raw.charAt(0) !== '/' || raw.slice(0, 2) === '//') return '/index.html';
    return raw;
  }

  HD.init({ anonymous: true }).then(function (session) {
    document.getElementById('site-name').textContent = session.site_name;
    document.title = 'Sign in · ' + session.site_name;

    // The OAuth callback redirects here with ?error= when sign-in fails, because the
    // callback is a browser navigation and cannot return JSON to anyone.
    var error = new URLSearchParams(location.search).get('error');
    if (error) {
      showMessage(error);
      // Drop it from the URL so a refresh does not redisplay a stale failure.
      history.replaceState(null, '', location.pathname
        + (nextPath() !== '/index.html' ? '?next=' + encodeURIComponent(nextPath()) : ''));
    }

    var providerBox = document.getElementById('providers');
    session.providers.forEach(function (provider) {
      providerBox.appendChild(HD.el('a', {
        class: 'provider-btn',
        href: '/auth/' + provider.name + '?next=' + encodeURIComponent(nextPath()),
        html: (MARKS[provider.name] || '') + '<span>Continue with ' + HD.escape(provider.label) + '</span>',
      }));
    });

    var form = document.getElementById('local-form');
    if (session.allow_local_login) {
      form.classList.remove('hidden');
      if (session.providers.length) document.getElementById('divider').classList.remove('hidden');
    } else if (!session.providers.length) {
      document.getElementById('no-methods').classList.remove('hidden');
    }

    var submit = document.getElementById('submit');

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      showMessage('');

      var email = document.getElementById('email').value.trim();
      var password = document.getElementById('password').value;
      if (!email || !password) { showMessage('Enter your email address and password.'); return; }

      submit.disabled = true;
      submit.textContent = 'Signing in…';

      HD.api('/auth/login', { method: 'POST', body: { email: email, password: password }, allowAnonymous: true })
        .then(function () { location.href = nextPath(); })
        .catch(function (err) {
          showMessage(err.message);
          submit.disabled = false;
          submit.textContent = 'Sign in';
          document.getElementById('password').value = '';
          document.getElementById('password').focus();
        });
    });
  });
}());
