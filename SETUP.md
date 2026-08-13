# Setting this up from scratch

A complete walkthrough: clean Ubuntu Server to a working help desk on your own domain, with
a real certificate, Microsoft sign-in, and working email.

You do not need to be a Linux expert. Much of this is done by handing instructions to Claude
Code, which runs commands on the server for you. Every step also shows the actual commands,
so you can do it yourself — or check what Claude did.

**Budget about 90 minutes.** Most of it is waiting on DNS and clicking through the Microsoft
portal. The parts that need someone else — a DNS change, an admin who can approve an app
registration — are flagged early so you can get them moving.

---

## Contents

1. [Before you start](#1-before-you-start)
2. [Prepare the server](#2-prepare-the-server)
3. [Install Claude Code](#3-install-claude-code)
4. [Choose your hostname](#4-choose-your-hostname)
5. [DNS records](#5-dns-records)
6. [Deploy — hand it to Claude](#6-deploy--hand-it-to-claude)
7. [Certificates: staging, then production](#7-certificates-staging-then-production)
8. [First sign-in](#8-first-sign-in)
9. [Email (Microsoft 365)](#9-email-microsoft-365)
10. [Microsoft sign-in (Entra ID)](#10-microsoft-sign-in-entra-id)
11. [Configure the help desk](#11-configure-the-help-desk)
12. [Backups](#12-backups)
13. [Keeping it running](#13-keeping-it-running)
14. [Troubleshooting](#14-troubleshooting)
15. [Final checklist](#15-final-checklist)

---

## 1. Before you start

### What you need

| | |
|---|---|
| **A server** | Ubuntu Server 24.04 LTS or 26.04 LTS, 2 vCPU, 4GB RAM, 40GB disk. A £5/month VPS is plenty for a few hundred tickets a month. |
| **A public IPv4 address** | It must be reachable from the internet on ports 80 and 443. Let's Encrypt connects *inbound* to prove you own the name — behind a home router with no port forwarding, this will not work. |
| **A domain** | And the ability to add a DNS record to it. If someone else runs your DNS, ask them now. |
| **An email address for certificates** | Expiry warnings go here. |
| **A Microsoft 365 tenant** | For sign-in and email, covered in sections 9 and 10. You will need someone with **Application Administrator** or **Global Administrator** rights for about ten minutes. |

### Decide these now

Write them down; you will be asked for each one later.

- **Hostname** — e.g. `helpdesk.yourcompany.com` (section 4)
- **Certificate contact email** — a real inbox someone reads
- **Who your first administrator is** — the person who will set everything up
- **Which sites/locations you support** — the physical places tickets come from

### A note on scale

This runs comfortably on one small server. It is designed for a team of a handful of
technicians and a few hundred users. It is not built to run as multiple replicas behind a
load balancer — see "Known gaps" in `CLAUDE.md` if you ever need that.

---

## 2. Prepare the server

SSH in as a user with sudo. **Do not run any of this as root.**

If you only have root access, create yourself a user first:

```bash
adduser helpdesk
usermod -aG sudo helpdesk
# then log out and back in as that user
```

### 2.1 Update, and keep it updated

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y ca-certificates curl git unattended-upgrades
sudo dpkg-reconfigure --priority=low unattended-upgrades   # answer Yes
```

`unattended-upgrades` installs security patches on its own. On an internet-facing box that
is not optional — it is the single highest-value thing in this section.

### 2.2 Set the timezone

Every timestamp in the help desk — ticket times, worked hours, chat — is stored with a
timezone, but this is what the server reports as "now".

```bash
sudo timedatectl set-timezone America/New_York    # use your own
timedatectl                                       # confirm
```

### 2.3 Firewall

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable
sudo ufw status verbose
```

> **Port 80 must stay open.** It is tempting to close it since everything redirects to
> HTTPS, but Let's Encrypt uses it to verify you own the domain — at first issue *and at
> every renewal, forever*. Close it and your certificate silently stops renewing, then
> expires 60 days later.

> **A warning about ufw and Docker.** Docker writes its own iptables rules, and a container
> that publishes a port bypasses ufw entirely — `ufw deny` will not stop it. It does not
> bite you here: the only published ports in this whole setup are Traefik's 80 and 443,
> which you want open. Postgres is never published, and is only reachable from the app
> container on a private network. But remember it before you publish a port from any other
> container on this box.

### 2.4 Lock down SSH

If you use SSH keys (you should), disable password logins:

```bash
sudo sed -i 's/^#*PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sudo systemctl restart ssh
```

**Confirm you can still log in from a second terminal before closing this one.** Locking
yourself out of a remote server is a bad afternoon.

### 2.5 Install Docker

Use Docker's own repository. The version in Ubuntu's default archive lags badly and the
Compose plugin there is a different, older tool.

```bash
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
  | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg

echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io \
                    docker-buildx-plugin docker-compose-plugin

sudo usermod -aG docker "$USER"
```

**Log out and back in** for the group change to apply, then confirm:

```bash
docker run --rm hello-world
docker compose version
```

If `hello-world` needs sudo, the group change has not taken effect — log out properly (not
just a new shell) and try again.

> Adding yourself to the `docker` group is equivalent to giving yourself root, because the
> Docker API can start a privileged container. That is fine on a box you administer; just
> know that is what it means.

---

## 3. Install Claude Code

Claude Code is a terminal tool that reads and writes files and runs commands on this server
for you. The rest of this guide gives you exact things to say to it.

> **Prefer to skip it?** Every step below also lists the real commands. Jump to
> [section 6](#6-deploy--hand-it-to-claude) and follow "Or do it yourself".

### 3.1 Install Node.js 22

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node --version     # v22.x
```

### 3.2 Install Claude Code

```bash
sudo npm install -g @anthropic-ai/claude-code
claude --version
```

### 3.3 Sign in

```bash
cd ~
claude
```

On first run it asks you to authenticate. **On a headless server there is no browser**, so
it prints a URL — copy it, open it on your laptop, sign in, and paste the code back into the
terminal.

You need either a Claude subscription or an Anthropic API key with credit.

> **Easier alternative:** run Claude Code on your laptop instead, and let it SSH to the
> server. If you already have it locally, that avoids installing Node here at all. The
> instructions in section 6 work either way — just tell Claude which server to work on.

### 3.4 Get comfortable with it

Two things worth knowing before you hand it anything important:

- It asks permission before running commands. **Read what it proposes.** You are accountable
  for what runs on your server.
- `/exit` leaves. Running `claude` again in the same directory resumes with context.

Try something harmless first:

```
Show me the disk space and memory on this server, and confirm Docker is working.
```

---

## 4. Choose your hostname

This is the address people will type. **Decide now and do not change it later** — it is
baked into your certificate and, more painfully, into the redirect URI registered with
Microsoft. Changing it means redoing section 10.

Common choices:

| Hostname | Reads as |
|---|---|
| `helpdesk.yourcompany.com` | clearest, most common |
| `support.yourcompany.com` | same idea |
| `it.yourcompany.com` | shorter, good for internal-only |

Rules:

- Use a **subdomain**, not the bare domain (`yourcompany.com`) — your website probably lives
  there, and a bare domain cannot be a CNAME.
- Lowercase, no underscores.
- If you have a staging server, pick a different name for it now.

Write it down. From here on this guide calls it `helpdesk.example.com`; substitute yours
everywhere.

---

## 5. DNS records

This is the step most likely to need someone else, so start it before you carry on.

### 5.1 The record you need

One record. That is all.

| Type | Name | Value | TTL | Proxy |
|---|---|---|---|---|
| `A` | `helpdesk` | your server's public IPv4 | 300 | **off / DNS only** |

`Name` is just the subdomain part in most control panels — `helpdesk`, not the full
`helpdesk.example.com`. Some panels want the whole thing. If yours shows existing records,
copy their style.

Find your server's public IP with:

```bash
curl -4 ifconfig.me
```

### 5.2 If you have IPv6

Add this too. If you do not have a public IPv6 address, skip it — do **not** add an AAAA
record pointing somewhere that does not answer, or browsers on IPv6 networks will try it
first, hang, and appear to be down.

| Type | Name | Value | TTL |
|---|---|---|---|
| `AAAA` | `helpdesk` | your server's public IPv6 | 300 |

### 5.3 If your DNS is behind Cloudflare

Set the record to **DNS only** (grey cloud), not Proxied (orange cloud), at least until
everything works.

Proxied records hide your server behind Cloudflare's own certificate, which makes
certificate problems confusing to diagnose — you can be looking at a valid padlock while
your origin certificate has never been issued. Once the site works end to end you can turn
the proxy on if you want it.

### 5.4 Verify before continuing

DNS changes take between a minute and a few hours. Check from the server:

```bash
dig +short helpdesk.example.com @1.1.1.1
```

You want your server's IP and nothing else. **Do not continue until this is right.** Every
later step depends on it, and a certificate request against wrong DNS burns one of your five
weekly attempts (see section 7).

If it returns nothing, wait. If it returns the wrong address, fix the record.

---

## 6. Deploy — hand it to Claude

Start Claude in your home directory:

```bash
cd ~
claude
```

### 6.1 The instruction

Paste this in, with your own values substituted in the four places marked:

```
I want to deploy a self-hosted help desk on this Ubuntu server. Please do the following,
checking with me before anything destructive:

1. Clone https://github.com/hullm/Help-Desk.git into /opt/helpdesk and make sure my user
   owns it.

2. Read SETUP.md, README.md and CLAUDE.md in that repo first, so you understand the layout
   and the startup order. Follow them.

3. Create the shared Docker network:  docker network create proxy

4. Set up the Traefik reverse proxy from deploy/traefik/ in that repo:
   - copy .env.example to .env
   - set ACME_EMAIL to:  me@example.com                 <-- YOUR EMAIL
   - leave ACME_CA_SERVER on STAGING for now
   - set TZ to:  America/New_York                       <-- YOUR TIMEZONE
   - bring it up and confirm both containers are healthy

5. Set up the help desk itself:
   - copy .env.example to .env and chmod 600 it
   - SITE_HOST:  helpdesk.example.com                   <-- YOUR HOSTNAME
   - ORIGIN:     https://helpdesk.example.com           <-- SAME, WITH https://
   - SITE_NAME:  "Company Help Desk"                    <-- QUOTE IT, it has a space
   - TZ: same as above
   - generate strong random values for DB_PASSWORD, APP_DB_PASSWORD and AUTH_SECRET
   - set BOOTSTRAP_ADMIN_EMAIL to my address and generate a strong password for it

6. Start it in the correct order: database first, then run tools/migrate.sh, then the app.
   The app cannot start before migrations have run.

7. Confirm both containers are healthy, then show me:
   - the bootstrap admin email and password
   - the output of: curl -sI https://helpdesk.example.com/healthz
   - any certificate errors in the Traefik logs

Do not put SMTP or OAuth credentials anywhere — those are configured later through the web
interface, not in .env.
```

### 6.2 What it should do

Roughly this. Watch for it, and stop it if it deviates:

```bash
sudo mkdir -p /opt/helpdesk && sudo chown "$USER":"$USER" /opt/helpdesk
git clone https://github.com/hullm/Help-Desk.git /opt/helpdesk
cd /opt/helpdesk

docker network create proxy

cd deploy/traefik
cp .env.example .env
# edit ACME_EMAIL, TZ
mkdir -p data
docker compose up -d

cd /opt/helpdesk
cp .env.example .env
chmod 600 .env
# edit SITE_HOST, ORIGIN, SITE_NAME, TZ, and generate the three secrets:
#   python3 -c 'import secrets; print(secrets.token_urlsafe(24))'

docker compose up -d db
./tools/migrate.sh
docker compose up -d app

docker compose ps
```

### 6.3 Check it yourself

```bash
cd /opt/helpdesk && docker compose ps
```

Both `helpdesk` and `helpdesk-db` should say `(healthy)`. Then:

```bash
curl -skI https://helpdesk.example.com/healthz | head -1
```

`HTTP/2 200` means the app is up and Traefik is routing to it. A certificate warning at this
point is **expected** — you are still on the staging CA. That is section 7.

> **`chmod 600 .env` matters.** It holds your database passwords and the session signing
> key. Anyone who can read it can forge a login.

---

## 7. Certificates: staging, then production

### 7.1 Why staging first

Let's Encrypt production allows **5 duplicate certificates per week**. Exhaust that with a
misconfiguration and you wait *days* with no certificate and no way to hurry it.

Staging has generous limits and issues certificates your browser will not trust. It proves
your DNS, firewall and routing are right before you spend a real attempt.

### 7.2 Confirm staging worked

```bash
cd /opt/helpdesk/deploy/traefik
docker compose logs traefik | grep -i -E 'certificate|acme|error' | tail -20
```

You want to see a certificate obtained, with no errors. Then:

```bash
echo | openssl s_client -connect helpdesk.example.com:443 \
  -servername helpdesk.example.com 2>/dev/null | openssl x509 -noout -issuer
```

An issuer mentioning **STAGING** is exactly right. It means the whole chain works.

If it failed, fix it now — go to [Troubleshooting](#14-troubleshooting). Do not switch to
production hoping it will behave differently.

### 7.3 Switch to production

Or tell Claude: *"Staging certificates are working. Switch Traefik to the Let's Encrypt
production CA and restart it."*

```bash
cd /opt/helpdesk/deploy/traefik

# point at production
sed -i 's|acme-staging-v02|acme-v02|' .env

# staging and production accounts cannot share one acme.json
rm data/acme.json

docker compose restart traefik
sleep 30
docker compose logs traefik | tail -20
```

### 7.4 Confirm the real thing

```bash
curl -s -o /dev/null -w 'verify=%{ssl_verify_result} http=%{http_code}\n' \
  https://helpdesk.example.com/healthz
```

`verify=0 http=200` means a genuine, trusted certificate. Open the site in a browser — you
should get a padlock and no warning.

> **Renewal is automatic.** Traefik renews at roughly 30 days remaining, using the same
> HTTP-01 challenge. It needs port 80 open forever. Nothing to schedule, nothing to
> remember — but if you ever firewall port 80, this is what breaks.

---

## 8. First sign-in

Open `https://helpdesk.example.com` and sign in with the bootstrap admin from your `.env`.

That account exists **only to set the rest up**. It is a password in a file on disk — you
will disable it at the end of section 10.

Have a quick look round so the later sections make sense: **My tickets** is the requester
view, **Ticket queue** is the technician view, **Admin** is everything else.

---

## 9. Email (Microsoft 365)

Email is what makes the help desk feel alive: ticket confirmations, assignment notices, and
the chat alerts. Everything works without it — you just get no notifications.

### 9.1 Read this before you pick a method

**Microsoft has been retiring Basic authentication for SMTP AUTH client submission.** The
timeline has shifted more than once, so check the current state of your own tenant rather
than trusting any guide, this one included.

That matters here because **this application authenticates to SMTP with a username and
password only — it does not support OAuth2/XOAUTH2 for sending mail.** If your tenant has
Basic auth for SMTP disabled, option A below will not work and you need option B or C.

### 9.2 Your three options

| | Method | Good for | Watch out for |
|---|---|---|---|
| **A** | M365 SMTP AUTH with a mailbox | Simplest if it still works in your tenant | Basic auth deprecation; needs an app password if MFA is on; per-mailbox setting |
| **B** | M365 SMTP relay connector | Reliable, no password at all | Needs a static IP and a Global Admin to create a connector |
| **C** | A transactional email provider | Most reliable deliverability, quickest to set up | A third party sees your notification email |

**My recommendation: C for most people, B if you must keep everything inside Microsoft.**
Option C (Postmark, Resend, SendGrid, Amazon SES, Mailgun) takes ten minutes, gives you
proper deliverability reporting, and is not affected by Microsoft's authentication changes.
The free tiers cover a help desk comfortably.

### 9.3 Option A — Microsoft 365 SMTP AUTH

Create a dedicated mailbox (e.g. `helpdesk@yourcompany.com`) — do not use a person's
account, or the mail stops when they leave.

**Enable SMTP AUTH on that mailbox.** It is off by default. In the Microsoft 365 admin
centre: *Users → Active users →* the mailbox *→ Mail → Manage email apps →* tick
**Authenticated SMTP**. Or with PowerShell:

```powershell
Set-CASMailbox -Identity helpdesk@yourcompany.com -SmtpClientAuthenticationDisabled $false
```

**If MFA is enabled** (it should be), a normal password will not work. Create an **app
password** for that mailbox — and note that app passwords require security defaults to be
off, which is itself a decision worth thinking about.

Then, in **Admin → Email**:

| Field | Value |
|---|---|
| SMTP server | `smtp.office365.com` |
| Port | `587` |
| Implicit TLS | **off** (587 uses STARTTLS) |
| Username | `helpdesk@yourcompany.com` |
| Password | the app password |
| From address | `helpdesk@yourcompany.com` |
| From name | `Company Help Desk` |

> The From address usually must match the authenticating mailbox, or M365 rejects the
> message as spoofing. If you want a different visible sender, grant *Send As* on the
> mailbox.

### 9.4 Option B — M365 SMTP relay connector

No password, but it requires a **static public IP** and a Global Admin.

1. Microsoft 365 admin centre → *Exchange → Mail flow → Connectors → Add a connector*
2. From **Your organisation's email server**, to **Office 365**
3. Authenticate by verifying the sending IP — enter your server's public IP
4. Note the MX endpoint for your domain: `yourcompany-com.mail.protection.outlook.com`

Then in **Admin → Email**:

| Field | Value |
|---|---|
| SMTP server | `yourcompany-com.mail.protection.outlook.com` |
| Port | `25` |
| Implicit TLS | off |
| Username / Password | **leave both blank** |
| From address | `helpdesk@yourcompany.com` |

> Many VPS providers block outbound port 25 by default. Check before you invest time here,
> and ask support to unblock it if needed. Test with:
> `nc -zv yourcompany-com.mail.protection.outlook.com 25`

### 9.5 Option C — a transactional provider

Sign up, verify your domain (they walk you through the DNS records), create an API key, then
use their SMTP settings. Typically:

| Field | Value |
|---|---|
| SMTP server | e.g. `smtp.postmarkapp.com` |
| Port | `587` |
| Username / Password | the API token, per their docs |
| From address | `helpdesk@yourcompany.com` |

### 9.6 Test it — properly

In **Admin → Email**, fill in the settings and press **Send test email** *before* saving
anything else. It connects and sends immediately, so a wrong password shows up now rather
than the first time someone files a ticket.

Then check the message actually **arrived**, and look at which folder. If it landed in junk,
do section 9.7.

### 9.7 Deliverability: SPF, DKIM, DMARC

Without these, your notifications go to junk. This is the difference between a help desk
people trust and one they ignore.

**SPF** — one TXT record on your domain listing who may send as you. You probably have one
already; **add to it, never create a second** (two SPF records is itself a failure).

| Type | Name | Value |
|---|---|---|
| TXT | `@` | `v=spf1 include:spf.protection.outlook.com -all` |

Using a third-party provider (option C), add their include too:

```
v=spf1 include:spf.protection.outlook.com include:spf.postmarkapp.com -all
```

**DKIM** — signs your mail cryptographically. Enable it in the Microsoft 365 Defender portal
(*Email & collaboration → Policies → Email authentication → DKIM*) and publish the two CNAME
records it gives you. A third-party provider gives you its own.

**DMARC** — tells receivers what to do when SPF/DKIM fail, and gets you reports. Start
permissive and tighten later:

| Type | Name | Value |
|---|---|---|
| TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:dmarc@yourcompany.com;` |

Once reports show only legitimate mail passing, move `p=none` to `p=quarantine`, then
`p=reject`. Going straight to `p=reject` before checking will silently bin real mail.

Verify with `dig +short TXT yourcompany.com` or a checker like mxtoolbox.com.

---

## 10. Microsoft sign-in (Entra ID)

This lets everyone sign in with the Microsoft account they already have. No new passwords,
and access stops automatically when someone leaves the organisation.

**You need Application Administrator or Global Administrator rights.** If that is not you,
this is the point to grab whoever has them.

### 10.1 Get the redirect URI from the help desk first

In the help desk: **Admin → Sign-in**. The Microsoft panel shows the exact **Redirect URI**.

**Copy it from there. Do not type it.** A single character wrong is the most common cause of
a failed OAuth setup, and the error Microsoft returns does not make the reason obvious. It
looks like:

```
https://helpdesk.example.com/auth/microsoft/callback
```

### 10.2 Register the application

1. Go to [portal.azure.com](https://portal.azure.com) → **Microsoft Entra ID** →
   **App registrations** → **New registration**
2. **Name:** `Help Desk` (users see this on the consent screen — make it recognisable)
3. **Supported account types:** *Accounts in this organisational directory only* — this is
   what stops anyone with a personal Microsoft account signing in
4. **Redirect URI:** platform **Web**, then paste the URI from step 10.1
5. **Register**

### 10.3 Collect three values

From the app's **Overview** page:

- **Application (client) ID** — a GUID
- **Directory (tenant) ID** — a GUID

Then **Certificates & secrets** → **New client secret**:

- Description: `Help Desk`
- Expires: choose deliberately — see the warning below
- **Copy the `Value` immediately.** Not the "Secret ID" — the **Value** column. It is shown
  once and is unrecoverable after you leave the page.

> ### ⚠️ Client secrets expire, and sign-in dies when they do
>
> Entra caps secrets at **24 months**. When it expires, **everyone is locked out of
> Microsoft sign-in with no warning** — it simply stops working one morning.
>
> **Put a calendar reminder in right now**, dated two weeks before the expiry, titled
> something like *"Rotate Help Desk client secret — portal.azure.com → App registrations →
> Help Desk → Certificates & secrets"*.
>
> Do it now. Everyone who skips this discovers it the hard way.
>
> This is also why you should keep one working password-based administrator account (see
> 10.6) — it is your way back in.

### 10.4 Check the API permissions

Under **API permissions** you should already have `User.Read` (delegated) from Microsoft
Graph. That is all that is needed — it reads the signed-in user's own profile to get their
name and email.

You do **not** need admin consent for `User.Read`. If the portal shows a "Grant admin
consent" button, using it is harmless and stops each user seeing a consent prompt on first
sign-in.

### 10.5 Enter it in the help desk

Back in **Admin → Sign-in**, Microsoft panel:

| Field | Value |
|---|---|
| Enable Microsoft sign-in | ✅ |
| Client ID | the Application (client) ID |
| Client secret | the secret **Value** |
| Directory (tenant) ID | your tenant GUID |
| Permitted email domains | `yourcompany.com` |

Two of these are worth understanding rather than just pasting:

- **Directory (tenant) ID** — putting your GUID here restricts sign-in to your organisation.
  Leaving it as `common` accepts *any* Microsoft account on the internet, personal ones
  included. On a public-facing help desk that is almost certainly not what you want.
- **Permitted email domains** — a second, independent check on the address. Belt and braces
  with the tenant restriction; set it.

**Save**, then sign out and test **Continue with Microsoft** — ideally in a private window,
and ideally with a normal user's account rather than yours.

### 10.6 Now lock down the bootstrap account

Once Microsoft sign-in works for an administrator:

1. **Admin → People**
2. Find the bootstrap admin from `.env`
3. Untick **Account is active**, save

The console shows a warning until you do this. That account is a password sitting in a file
on disk; it has done its job.

> **Keep one password-based admin as a break-glass account** — a *different* one, with a
> long unique password stored in your password manager. If your client secret expires or
> Entra has an outage, it is your only way in. The help desk refuses to let you disable
> password sign-in entirely if it would leave nobody able to get in, but that safeguard
> cannot help you if the only remaining admin depends on a broken provider.

### 10.7 Optional: also allow Google

Same idea, in the Google panel. [console.cloud.google.com](https://console.cloud.google.com)
→ *APIs & Services → Credentials → Create credentials → OAuth client ID → Web application*,
with the redirect URI shown in the Google panel. Not needed in a Microsoft-only shop.

---

## 11. Configure the help desk

All under **Admin**.

### 11.1 Sites

**Admin → Sites & lists → Sites.** These are the physical places tickets come from — the
buildings, campuses or offices you support. A starter "Main Office" exists; rename it and
add the rest.

Sites matter more than the other lists, because they drive **automatic assignment**.

### 11.2 Categories and priorities

Sensible defaults are already there. Adjust to taste.

For priorities, **the order is the urgency order** — the top entry sorts first in the
technician's queue. One is marked default and is what new tickets get unless the user picks
otherwise.

> Resist adding fifteen categories. People pick badly from long lists, and every extra one
> makes the queue filters noisier. Five to eight is plenty; you can add more once you see
> what actually comes in.

### 11.3 Add your technicians

**Admin → People → Add person.**

- Tick **Technician** — they can then see and work every ticket
- Tick **Administrator** only for people who should change these settings
- **Assign each technician to the sites they cover**

> **Site assignment is what drives auto-assignment.** A new ticket from a site goes to
> whichever technician covering it currently has the fewest open tickets. A ticket from a
> site nobody covers arrives unassigned — visible under the "Unassigned" filter, but nobody
> is told about it. **Cover every site**, or make checking that filter someone's job.

If you are creating accounts before people have signed in with Microsoft, just use their
work email address as the account address — it links up automatically the first time they
sign in.

### 11.4 Chat email alerts

**Admin → Chat alerts.** The defaults are good; the point is understanding them.

The rule: someone is emailed about a chat message *only if they are not looking at the
conversation*. Live back-and-forth sends nothing at all.

| Setting | Default | Meaning |
|---|---|---|
| Treat as "in the chat" for | 60s | An open chat window checks in every 20s. Anyone seen this recently is reading it — nothing is queued. |
| Delay before sending | 45s | Otherwise the alert waits. Open the chat inside this window and it is cancelled, never sent. |
| Quiet period after an alert | 15 min | Once emailed about a thread, stay quiet this long no matter how many more messages arrive. |

> **Do not set the delay to 0.** It defeats the entire design — every message would email
> immediately, which is exactly the behaviour this exists to prevent.

Later, **Admin → Diagnostics** shows the mail queue. **"Cancelled" there is usually success**
— it means someone opened the conversation before the alert was due.

### 11.5 Email templates

**Admin → Templates.** Edit the wording, then use **Send test** on each to see how they
actually look in your mail client. Placeholders in `{{double braces}}` are filled in when
the message is built.

### 11.6 Try it end to end

Before telling anyone it is live:

1. Sign in as a **normal user** (not an admin) and file a ticket
2. Confirm the confirmation email arrives, and check which folder
3. Confirm it auto-assigned to the right technician
4. As that technician, open the chat and send a message
5. As the user — **with the chat closed** — confirm an alert arrives after ~45 seconds
6. Open the chat, reply back and forth, and confirm **no** further emails arrive
7. Log some time, add a cost, write a solution, mark it resolved
8. Confirm the user gets the resolution email and **cannot** see the internal note or cost

Step 6 and step 8 are the two behaviours people care about most. Verify them yourself.

---

## 12. Backups

**Do this before anyone files a real ticket.** A help desk becomes the record of what
happened and why, faster than you expect.

You need **both** the database and the uploaded avatars. The database stores the path to
each photo; the files live on disk. One without the other is not a restore.

### 12.1 The script

`tools/backup.sh` dumps both, verifies the dump is readable, and prunes old copies.

```bash
cd /opt/helpdesk
./tools/backup.sh
```

### 12.2 Schedule it

```bash
crontab -e
```

Add — nightly at 02:30, keeping 30 days:

```cron
30 2 * * * cd /opt/helpdesk && BACKUP_KEEP_DAYS=30 ./tools/backup.sh >> /var/log/helpdesk-backup.log 2>&1
```

Make the log writable first:

```bash
sudo touch /var/log/helpdesk-backup.log
sudo chown "$USER" /var/log/helpdesk-backup.log
```

### 12.3 Get them off the server

**A backup on the same disk as the thing it backs up is not a backup.** Copy them somewhere
else — another host, S3-compatible storage, a NAS. `rclone` or `restic` are the usual
answers.

Ask Claude: *"Set up a nightly rclone job to copy /opt/helpdesk/backups to <destination>
after the backup script runs."*

### 12.4 Practise a restore

A backup you have never restored is a hypothesis. Do this once, now, while nothing is at
stake:

```bash
docker exec -i helpdesk-db pg_restore -U helpdesk_admin -d helpdesk --clean --if-exists \
  < backups/helpdesk-db-YYYY-MM-DD_HHMMSS.dump
tar xzf backups/helpdesk-uploads-YYYY-MM-DD_HHMMSS.tar.gz -C data
```

Better still, do it on a second throwaway server so you are not restoring over live data to
find out whether restoring works.

---

## 13. Keeping it running

### Updating

```bash
cd /opt/helpdesk
./tools/backup.sh                                    # always, first
git pull
./tools/migrate.sh                                   # idempotent; no-op if nothing new
docker compose build app && docker compose up -d app
docker compose ps
```

Migrations never overwrite an email template you have edited — your version wins.

### Watching it

```bash
cd /opt/helpdesk
docker compose ps                       # both should say (healthy)
docker compose logs app --tail 50
curl -s https://helpdesk.example.com/healthz    # "ok"
```

**Admin → Diagnostics** shows the mail queue and recent activity without needing a shell.

Consider an external uptime monitor (Uptime Kuma, or any hosted checker) pointed at
`/healthz`. The whole point is being told when it is down by something that is not also
down.

### The calendar reminders you should have

| When | What |
|---|---|
| **2 weeks before your Entra secret expires** | Rotate it (section 10.3). **Sign-in breaks without warning otherwise.** |
| Monthly | Check backups are running *and restorable* |
| Quarterly | `git pull` and update; review who still has technician/admin access |

### Certificate renewal

Automatic, at ~30 days remaining. Nothing to do — as long as **port 80 stays open**. Traefik
emails the address in `ACME_EMAIL` if renewal fails.

---

## 14. Troubleshooting

### The site does not load at all

```bash
dig +short helpdesk.example.com @1.1.1.1     # right IP?
sudo ufw status                               # 80 and 443 open?
cd /opt/helpdesk && docker compose ps         # both healthy?
cd deploy/traefik && docker compose ps        # traefik healthy?
```

Also check your VPS provider's own firewall — many have a security-group layer *outside* the
server that ufw knows nothing about.

### Certificate errors

```bash
cd /opt/helpdesk/deploy/traefik
docker compose logs traefik | grep -i -E 'acme|certificate|error' | tail -30
```

Common causes, in order of likelihood:

- **Port 80 blocked.** HTTP-01 needs inbound port 80. Check ufw *and* your provider.
- **DNS not propagated.** The name must resolve to this server from the public internet.
- **Still on staging.** Section 7.3.
- **Rate limited.** 5 duplicate certificates per week. The log says so explicitly. There is
  no way to hurry it — go back to staging, fix the real problem, wait.
- **Cloudflare proxy on.** Set the record to DNS-only while diagnosing.

### The app will not start

```bash
cd /opt/helpdesk && docker compose logs app --tail 50
```

- `role "helpdesk_app" does not exist` — migrations have not run. `./tools/migrate.sh`.
- `HD_AUTH_SECRET is missing` — `AUTH_SECRET` is unset in `.env`.
- `Desk: command not found` from `migrate.sh` — an unquoted space in `.env`. Use
  `SITE_NAME="Help Desk"`.

### Email is not sending

1. **Admin → Diagnostics** → mail queue. Is there an error against the message?
2. **Admin → Email** → **Send test email** — it reports the actual SMTP error.
3. `nc -zv smtp.office365.com 587` from the server — many VPS providers block outbound mail
   ports.
4. Landing in junk? That is SPF/DKIM/DMARC, section 9.7.
5. Nothing queued at all? **Email is switched off** in Admin → Email.

### Microsoft sign-in fails

- **`AADSTS50011` redirect mismatch** — the URI in Entra does not exactly match the one in
  Admin → Sign-in. Copy it again; check `http` vs `https` and any trailing slash.
- **`AADSTS7000215` invalid client secret** — you pasted the Secret **ID** instead of the
  **Value**, or it has expired. Make a new one.
- **"belongs to a different Microsoft organisation"** — the account is outside the tenant you
  restricted to. Expected, if intended.
- **"No help desk account exists for that address"** — automatic account creation is off in
  Admin → Sign-in → General.

### Locked out entirely

If no administrator can sign in, reset a password directly:

```bash
cd /opt/helpdesk
docker compose exec app node -e '
const {hashPassword} = await import("./lib/auth.mjs");
console.log(hashPassword("your-new-long-password"));
' 2>/dev/null

docker exec -it helpdesk-db psql -U helpdesk_admin -d helpdesk \
  -c "UPDATE users SET password_hash = 'PASTE_HASH_HERE', is_active = true, is_admin = true
      WHERE email = 'you@yourcompany.com';"
```

Then make sure password sign-in is enabled in Admin → Sign-in.

### Asking Claude

Claude Code is still on the server, and it can read the logs:

```
The help desk at helpdesk.example.com is returning a certificate error. Please check the
Traefik and app logs, work out why, and explain what you find before changing anything.
```

---

## 15. Final checklist

**Server**
- [ ] Ubuntu updated; `unattended-upgrades` on
- [ ] Timezone set
- [ ] ufw enabled: 22, 80, 443 — and **80 stays open**
- [ ] SSH password authentication disabled
- [ ] Docker installed; your user in the `docker` group

**Deployment**
- [ ] Both containers `(healthy)`
- [ ] `.env` is `chmod 600`
- [ ] `/healthz` returns `ok` over HTTPS

**DNS and TLS**
- [ ] `A` record resolves to this server
- [ ] Certificate is **production** — `verify=0`, padlock, no warning
- [ ] Port 80 open for renewal

**Sign-in**
- [ ] Microsoft sign-in tested with a normal user
- [ ] Tenant ID set to your directory, not `common`
- [ ] Permitted email domains set
- [ ] Bootstrap admin **disabled**
- [ ] One break-glass password admin, credentials in a password manager
- [ ] 📅 **Calendar reminder set for client secret expiry**

**Email**
- [ ] Test email arrives, in the inbox not junk
- [ ] SPF includes your sender (one record, not two)
- [ ] DKIM enabled and published
- [ ] DMARC record present

**Configuration**
- [ ] Sites added; **every site has a technician assigned**
- [ ] Categories and priorities reviewed
- [ ] Technicians added with correct roles
- [ ] Templates reviewed and test-sent

**Operations**
- [ ] Nightly backup in cron
- [ ] Backups copied **off this server**
- [ ] **A restore has been practised**
- [ ] Uptime monitoring on `/healthz`

**Proved it works**
- [ ] Filed a ticket as a normal user; confirmation arrived
- [ ] Auto-assigned to the right technician
- [ ] Chat alert arrives when the window is closed
- [ ] **No emails during a live back-and-forth**
- [ ] Requester cannot see internal notes or costs

---

## Where to look next

- **`README.md`** — what the system does, and the design decisions behind it
- **`CLAUDE.md`** — operational detail: the chat alert mechanism, backup/restore, and the
  things that are easy to get wrong
- **Admin → Diagnostics** — mail queue and recent activity, without a shell

Good luck. Get the backups and the calendar reminder done today — they are the two things
that hurt most when they are missing.
