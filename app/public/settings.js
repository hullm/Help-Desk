/* Personal settings: name, avatar, theme, password. */
(function () {
  'use strict';

  var THEMES = [
    { key: 'system', label: 'Match my device', swatches: ['#f4f6f9', '#171e27', '#2563eb'] },
    { key: 'light', label: 'Light', swatches: ['#f4f6f9', '#ffffff', '#2563eb'] },
    { key: 'dark', label: 'Dark', swatches: ['#0f141b', '#171e27', '#4b86f7'] },
    { key: 'ocean', label: 'Ocean', swatches: ['#071a2b', '#0e2740', '#38bdf8'] },
    { key: 'forest', label: 'Forest', swatches: ['#f2f6f1', '#ffffff', '#2f7d32'] },
    { key: 'high-contrast', label: 'High contrast', swatches: ['#000000', '#000000', '#ffe600'] },
  ];

  // The avatar is resized here rather than on the server: it bounds the upload, keeps a
  // native image library out of the container, and re-encoding through a canvas discards
  // EXIF — so a phone photo does not carry its GPS coordinates onto the server.
  var AVATAR_PX = 256;

  var account = null;

  /* ---------------------------------------------------------------- avatar */

  function paintAvatar() {
    var host = document.getElementById('avatar-preview');
    host.textContent = '';
    host.appendChild(HD.avatar({
      name: account.name, email: account.email, avatar_url: account.avatar_url,
    }, 'lg'));
    document.getElementById('avatar-remove').disabled = !account.avatar_url;
  }

  /**
   * Draw the chosen file into a square canvas, centre-cropped, then hand back a JPEG
   * data URL. Rejects anything the browser cannot decode as an image, which also filters
   * a file that merely has an image extension.
   */
  function resize(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('Could not read that file')); };
      reader.onload = function () {
        var img = new Image();
        img.onerror = function () { reject(new Error('That file is not an image the browser can open')); };
        img.onload = function () {
          var side = Math.min(img.width, img.height);        // centre crop to a square
          var sx = (img.width - side) / 2;
          var sy = (img.height - side) / 2;

          var canvas = document.createElement('canvas');
          canvas.width = AVATAR_PX;
          canvas.height = AVATAR_PX;

          var ctx = canvas.getContext('2d');
          ctx.imageSmoothingQuality = 'high';
          // A transparent PNG would otherwise come out black once flattened to JPEG.
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, AVATAR_PX, AVATAR_PX);
          ctx.drawImage(img, sx, sy, side, side, 0, 0, AVATAR_PX, AVATAR_PX);

          resolve(canvas.toDataURL('image/jpeg', 0.85));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function wireAvatar() {
    document.getElementById('avatar-file').addEventListener('change', function (event) {
      var file = event.target.files && event.target.files[0];
      event.target.value = '';                       // allow re-picking the same file
      if (!file) return;

      if (file.size > 12 * 1024 * 1024) {
        HD.toast('That image is very large — pick one under 12MB', 'error');
        return;
      }

      resize(file)
        .then(function (dataUrl) {
          return HD.api('/api/account/avatar', { method: 'POST', body: { data: dataUrl } });
        })
        .then(function (result) {
          account.avatar_url = result.avatar_url;
          paintAvatar();
          HD.toast('Photo updated');
          // The header carries the same avatar; refresh it without a reload.
          var headerImg = document.querySelector('.appbar .avatar');
          if (headerImg) {
            headerImg.replaceWith(HD.avatar({ name: account.name, email: account.email, avatar_url: result.avatar_url }));
          }
        })
        .catch(function (err) { HD.toast(err.message, 'error'); });
    });

    document.getElementById('avatar-remove').addEventListener('click', function () {
      HD.confirm({ message: 'Remove your photo?', confirmLabel: 'Remove', danger: true })
        .then(function (yes) {
          if (!yes) return;
          return HD.api('/api/account/avatar', { method: 'DELETE' }).then(function () {
            account.avatar_url = null;
            paintAvatar();
            HD.toast('Photo removed');
          });
        })
        .catch(function (err) { HD.toast(err.message, 'error'); });
    });
  }

  /* ---------------------------------------------------------------- themes */

  function applyTheme(key) {
    if (key === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', key);
    try { localStorage.setItem('hd_theme', key); } catch (e) { /* private mode */ }
  }

  function renderThemes() {
    var host = document.getElementById('themes');
    host.textContent = '';

    THEMES.forEach(function (theme) {
      var button = HD.el('button', {
        class: 'theme-opt', type: 'button',
        'aria-pressed': String(account.theme === theme.key),
        onclick: function () {
          var previous = account.theme;
          account.theme = theme.key;
          applyTheme(theme.key);                     // instant feedback, before the save
          renderThemes();

          HD.api('/api/account', { method: 'PATCH', body: { theme: theme.key } })
            .catch(function (err) {
              // Roll back so what is shown matches what is stored.
              account.theme = previous;
              applyTheme(previous);
              renderThemes();
              HD.toast(err.message, 'error');
            });
        },
      }, [
        HD.el('div', { class: 'theme-swatches' }, theme.swatches.map(function (color) {
          return HD.el('span', { style: 'background:' + color });
        })),
        HD.el('div', { text: theme.label, style: 'font-weight:600;font-size:.9rem' }),
      ]);
      host.appendChild(button);
    });
  }

  /* ---------------------------------------------------------------- profile */

  function wireProfile() {
    document.getElementById('display-name').value = account.name || '';
    document.getElementById('email').value = account.email;

    document.getElementById('save-profile').addEventListener('click', function () {
      var button = this;
      var name = document.getElementById('display-name').value.trim();
      if (!name) { HD.toast('Name cannot be empty', 'error'); return; }

      button.disabled = true;
      HD.api('/api/account', { method: 'PATCH', body: { name: name } })
        .then(function () {
          account.name = name;
          HD.toast('Profile saved');
          paintAvatar();
        })
        .catch(function (err) { HD.toast(err.message, 'error'); })
        .then(function () { button.disabled = false; });
    });
  }

  /* ---------------------------------------------------------------- password */

  function wirePassword() {
    var message = document.getElementById('password-msg');

    // Someone who signed in with Google or Microsoft has no password yet. Setting one is
    // allowed — it is a way back in if the provider is unavailable — so the card stays,
    // relabelled, with the "current password" field hidden.
    if (!account.has_password) {
      document.getElementById('password-title').textContent = 'Set a password';
      document.getElementById('current-field').classList.add('hidden');
      message.appendChild(HD.el('div', {
        class: 'alert info',
        text: 'You sign in with Google or Microsoft. You can also set a password as a backup way in.',
      }));
    }

    document.getElementById('save-password').addEventListener('click', function () {
      var button = this;
      var current = document.getElementById('current-password').value;
      var next = document.getElementById('new-password').value;

      if (next.length < 12) { HD.toast('New password must be at least 12 characters', 'error'); return; }

      button.disabled = true;
      HD.api('/api/account/password', { method: 'POST', body: { current: current, next: next } })
        .then(function () {
          document.getElementById('current-password').value = '';
          document.getElementById('new-password').value = '';
          account.has_password = true;
          HD.toast('Password saved. Other devices have been signed out.');
        })
        .catch(function (err) { HD.toast(err.message, 'error'); })
        .then(function () { button.disabled = false; });
    });
  }

  /* ---------------------------------------------------------------- boot */

  HD.init().then(function () {
    return HD.api('/api/account');
  }).then(function (data) {
    account = data;
    paintAvatar();
    wireAvatar();
    renderThemes();
    wireProfile();
    wirePassword();
  });
}());
