# 09 · First-time install on a new server

The COEP server is **already installed**. You only need this page to build a new server from nothing (for
example a replacement machine), or to understand how the current one was set up. The admin's scripts in
`/opt/server-setup/scripts/` on the COEP server do the same automatically, with extra hardening; this page is
the by-hand version.

Expect about 1–2 hours. Do the parts in order.

**What you need before you start**

| Item | Example / note |
|---|---|
| An Ubuntu server (24.04 or newer) you can SSH into as `ubuntu` | guide [01](01-connect-to-the-server.md) |
| DNS: both domains point to the server's public address | `sarthi.coeptech.ac.in`, `api.sarthi.coeptech.ac.in` |
| A PostgreSQL database the server can reach | Amazon RDS, with its address, main user and password |
| The cloud firewall (AWS security group) allows | 22 from your office, 80 and 443 from everywhere; the database allows 5432 from this server only |

Placeholders like `<DB_HOST>` mean: type your real value instead, without the `<` `>`.

---

## Part 1 · System packages and firewall (as `ubuntu`)

```bash
sudo apt update && sudo apt -y upgrade
```

```bash
sudo apt install -y git curl rsync nginx postgresql-client build-essential ufw
```

Firewall: allow SSH and websites only (the app ports stay closed):

```bash
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw --force enable
sudo ufw status
```

**Expected:** `Status: active` with `OpenSSH` and `Nginx Full` allowed.

## Part 2 · The `deploy` user with Node.js and PM2

Create the user (no password; you reach it with `sudo -iu deploy`):

```bash
sudo adduser --disabled-password --gecos "" deploy
```

Become `deploy` and install `nvm` (Node version manager). Check https://github.com/nvm-sh/nvm#installing-and-updating
for the newest version number and use it in the address below:

```bash
sudo -iu deploy
```

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
```

The installer adds its lines at the **end** of `~/.bashrc`, after a line that stops non-interactive shells.
Add them at the **top** too, so commands like `sudo -iu deploy pm2 ls` find Node:

```bash
sed -i '1i [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"' ~/.bashrc
sed -i '1i export NVM_DIR="$HOME/.nvm"' ~/.bashrc
head -3 ~/.bashrc
```

**Expected** first two lines: `export NVM_DIR="$HOME/.nvm"` and `[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"`.

Install Node.js (the COEP server runs version 26) and PM2:

```bash
source ~/.bashrc
nvm install 26
nvm alias default 26
npm install -g pm2@7
node -v && pm2 -v
```

Make PM2 start at boot. This prints one long line that starts with `sudo env PATH=…`:

```bash
pm2 startup systemd -u deploy --hp /home/deploy
```

Copy that printed line. Go back to `ubuntu` (`exit`), paste it, press Enter, then come back:

```bash
exit
```

```bash
sudo -iu deploy
```

Log rotation (daily, keep 14, compressed, 20 MB maximum):

```bash
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 20M
pm2 set pm2-logrotate:retain 14
pm2 set pm2-logrotate:compress true
exit
```

## Part 3 · Folders (as `ubuntu`)

```bash
sudo install -d -m 0750 -o deploy -g deploy /opt/apps
sudo install -d -m 0750 -o root -g deploy /etc/apps
sudo install -d -m 2750 -o deploy -g adm /var/log/apps /var/log/apps/ipp_api
sudo install -d -m 0750 -o deploy -g deploy /var/lib/apps/ipp_api /var/lib/apps/ipp_api/storage
sudo install -d -m 2750 -o deploy -g www-data /var/www/ipp_front
sudo install -d -m 0700 -o root -g root /opt/backups /opt/backups/rds
```

Amazon RDS certificates (so Node and `psql` can verify the database):

```bash
sudo install -d -m 0755 /etc/ssl/rds
sudo curl -fsSL -o /etc/ssl/rds/global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
grep -c 'BEGIN CERTIFICATE' /etc/ssl/rds/global-bundle.pem
```

**Expected:** a number above 100.

## Part 4 · Get the code (as `deploy`)

```bash
sudo -iu deploy
```

```bash
git clone -b feature/officer-approvals https://github.com/amrutprojects/ipp_api.git /opt/apps/ipp_api
git clone -b feature/officer-approvals https://github.com/amrutprojects/ipp_front.git /opt/apps/ipp_front
```

## Part 5 · Database connection profile (as `deploy`)

This lets `psql` and `pg_dump` connect without typing the password. Create the profile file:

```bash
nano ~/.pg_service.conf
```

Paste this, with your database address, then save (Ctrl+O, Enter) and quit (Ctrl+X):

```ini
[coep_program]
host=<DB_HOST>
port=5432
dbname=coep_program
user=postgres
sslmode=verify-full
sslrootcert=/etc/ssl/rds/global-bundle.pem
```

Now the password file. One line: `host:port:database:user:password` (`*` = any database):

```bash
nano ~/.pgpass
```

```text
<DB_HOST>:5432:*:postgres:<DB_PASSWORD>
```

If the password contains `:` or `\`, put a `\` before each of them. Then make both files private:

```bash
chmod 600 ~/.pg_service.conf ~/.pgpass
```

Create the database (only if it does not exist yet) and test:

```bash
psql "service=coep_program dbname=postgres" -c 'CREATE DATABASE coep_program;'
psql service=coep_program -c 'select current_user, current_database();'
exit
```

## Part 6 · The settings file (as `ubuntu`)

Start from the repo's example, owned by root and readable by `deploy`:

```bash
sudo install -m 0640 -o root -g deploy /opt/apps/ipp_api/.env.example /etc/apps/ipp_api.env
```

Make the secret values you will paste in (run each line, copy its output):

```bash
openssl rand -hex 32
openssl rand -base64 32
openssl rand -base64 32
```

The first is for `SESSION_SECRET`, the other two for `AADHAAR_DATA_KEY` and `AADHAAR_INDEX_KEY`. **Keep a safe
copy of the two Aadhaar keys** (for example in the team's password manager): they can never change once
students register.

Open the file and set at least these values (guide [05](05-env-settings-and-passwords.md) explains editing in
nano):

```bash
sudo nano /etc/apps/ipp_api.env
```

| Setting | Production value |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` | `5101` |
| `CORS_ORIGINS` | `https://sarthi.coeptech.ac.in` |
| `PORTAL_URL` | `https://sarthi.coeptech.ac.in` |
| `TRUST_PROXY` | `1` |
| `APP_TIMEZONE` | `Asia/Kolkata` |
| `DB_HOST` | `<DB_HOST>` |
| `DB_PORT` | `5432` |
| `DB_USER` | `postgres` |
| `DB_PASSWORD` | `'<DB_PASSWORD>'` (in single quotes) |
| `DB_NAME` | `coep_program` |
| `DB_SSL` | `true` |
| `SESSION_SECRET` | first value from above |
| `AADHAAR_DATA_KEY` | second value |
| `AADHAAR_INDEX_KEY` | third value |
| `STORAGE_DRIVER` | `s3` with `AWS_REGION`, `AWS_BUCKET_NAME` (and keys, unless the server has an AWS role), or `local` with `STORAGE_DIR=/var/lib/apps/ipp_api/storage` |
| `SMTP_…`, `SMS_…` | from the team (e-mail and SMS accounts) |

Give the app its shortcut to the file:

```bash
sudo -u deploy ln -sfn /etc/apps/ipp_api.env /opt/apps/ipp_api/.env
```

## Part 7 · Build, create the tables, start (as `deploy`)

```bash
sudo -iu deploy
```

```bash
cd /opt/apps/ipp_api
npm ci --no-audit --no-fund
npm run build
NODE_EXTRA_CA_CERTS=/etc/ssl/rds/global-bundle.pem npm run db:migrate:prod
NODE_EXTRA_CA_CERTS=/etc/ssl/rds/global-bundle.pem npm run db:seed:prod
```

`db:seed:prod` fills the master lists. It is for the first install; afterwards only when the developers ask.

The server's PM2 config file (it reuses the repo's `ecosystem.config.cjs` and adds log paths and the database
certificate setting):

```bash
nano /opt/apps/ipp_api.pm2.config.cjs
```

Paste, save, quit:

```js
// PM2 wrapper for IPP API: keeps the repo's ecosystem.config.cjs (name, memory, kill timeout) and adds server log paths.
//   pm2 startOrReload /opt/apps/ipp_api.pm2.config.cjs --update-env && pm2 save
const base = require('/opt/apps/ipp_api/ecosystem.config.cjs');
module.exports = {
  apps: base.apps.map((app) => ({
    ...app,
    cwd: '/opt/apps/ipp_api',
    out_file: '/var/log/apps/ipp_api/out.log',
    error_file: '/var/log/apps/ipp_api/error.log',
    merge_logs: true,
    // Trust Amazon RDS certificates (DB_SSL=true verifies the server certificate).
    env: { ...(app.env || {}), NODE_EXTRA_CA_CERTS: '/etc/ssl/rds/global-bundle.pem' },
  })),
};
```

Start it and save PM2's list:

```bash
pm2 start /opt/apps/ipp_api.pm2.config.cjs
pm2 save
curl -s http://127.0.0.1:5101/api/v1/health/ready; echo
```

**Expected:** `"status":"ok","database":"ok"`.

### The first panel Super Admin

Choose the login e-mail. The password is read without showing it, and never lands in the shell history:

```bash
read -rsp 'New Super Admin password: ' PANEL_PASSWORD; echo; export PANEL_PASSWORD
NODE_EXTRA_CA_CERTS=/etc/ssl/rds/global-bundle.pem npm run panel:admin -- <EMAIL> "Super Admin"
unset PANEL_PASSWORD
```

It prints the database it used and the account it made. Sign in later at `https://sarthi.coeptech.ac.in/manage/login`.

## Part 8 · Build the portal (as `deploy`)

```bash
cd /opt/apps/ipp_front
npm ci --no-audit --no-fund
exit
```

As `ubuntu`, the build setting file:

```bash
echo 'VITE_API_BASE_URL=https://api.sarthi.coeptech.ac.in/api/v1' | sudo tee /etc/apps/ipp_front.env
sudo chown root:deploy /etc/apps/ipp_front.env && sudo chmod 0640 /etc/apps/ipp_front.env
```

Build as `deploy`, publish as `ubuntu`:

```bash
sudo -iu deploy
```

```bash
cd /opt/apps/ipp_front
set -a; . /etc/apps/ipp_front.env; set +a
npm run build
exit
```

```bash
sudo rsync -a --delete --chown=deploy:www-data --chmod=D2750,F0640 /opt/apps/ipp_front/dist/ /var/www/ipp_front/
```

## Part 9 · nginx sites (as `ubuntu`)

Remove the default page:

```bash
sudo rm -f /etc/nginx/sites-enabled/default
```

The portal site:

```bash
sudo nano /etc/nginx/sites-available/sarthi.coeptech.ac.in.conf
```

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name sarthi.coeptech.ac.in;
    root /var/www/ipp_front;
    index index.html;

    location /assets/ {                       # file names change every build: cache for a year
        add_header Cache-Control "public, max-age=31536000, immutable" always;
        try_files $uri =404;
    }
    location = /index.html {
        add_header Cache-Control "no-cache" always;
    }
    location / {
        try_files $uri $uri/ /index.html;     # single-page app routes
    }
}
```

The API site:

```bash
sudo nano /etc/nginx/sites-available/api.sarthi.coeptech.ac.in.conf
```

```nginx
upstream ipp_api {
    server 127.0.0.1:5101;
    keepalive 16;
}
server {
    listen 80;
    listen [::]:80;
    server_name api.sarthi.coeptech.ac.in;
    client_max_body_size 120m;                # videos up to 50 MB

    location /api/ {
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;              # ZIP downloads
        proxy_send_timeout 300s;
        proxy_request_buffering off;          # stream large uploads to the app
        proxy_pass http://ipp_api;
    }
    location = / { default_type text/plain; return 200 "IPP API\n"; }
    location / { return 404; }
}
```

Switch both on, test, reload:

```bash
sudo ln -sf /etc/nginx/sites-available/sarthi.coeptech.ac.in.conf /etc/nginx/sites-enabled/
sudo ln -sf /etc/nginx/sites-available/api.sarthi.coeptech.ac.in.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

**Expected:** `syntax is ok` and `test is successful`.

## Part 10 · HTTPS certificates (as `ubuntu`)

Only after DNS for both names points to this server:

```bash
sudo snap install --classic certbot
sudo ln -sf /snap/bin/certbot /usr/bin/certbot
sudo certbot --nginx -d sarthi.coeptech.ac.in
sudo certbot --nginx -d api.sarthi.coeptech.ac.in
```

Answer the questions (e-mail for expiry notices, accept the terms). Certbot adds HTTPS to both site files and
renews by itself. Check renewal works:

```bash
sudo certbot renew --dry-run
```

## Part 11 · Final checks

```bash
curl -s https://api.sarthi.coeptech.ac.in/api/v1/health/ready; echo
curl -sI https://sarthi.coeptech.ac.in | head -1
sudo -iu deploy pm2 ls
```

Reboot once to prove everything comes back by itself, then check again:

```bash
sudo reboot
```

Log in again after a minute and repeat the checks above (and guide [06](06-pm2.md), "After the server
rebooted").

From now on, updates follow [guide 03](03-deploy-an-update.md).
