# Xorvila Pay — Production Deployment Guide

## Architecture Topology

1. **PostgreSQL 15+ Database**: Managed PostgreSQL (RDS, Neon, self-hosted with TLS) using `prisma/schema.prisma` and migrations in `prisma/migrations/`.
2. **Persistent Node.js API & Web Server** (`server.ts`): Serves Express APIs, SSE streams (`/api/funds/stream/:orderId`, `/api/admin/sync/stream`), and the built Vite React SPA (`dist/`).
3. **Persistent Background Worker Process** (`npm run worker`): Runs the continuous read-only FamApp IMAP IDLE + polling listener, payment expiry sweeps, webhook outbox retries, and reconciliation checks. **Do not** deploy the IMAP listener inside short-lived serverless functions.
4. **Nginx HTTPS Reverse Proxy**: Terminates TLS 1.3, forwards `X-Forwarded-Proto` / `X-Forwarded-For`, and disables proxy buffering for SSE streams.

---

## Private Environment Variables (Never Commit `.env`)

Configure these securely in your host environment or secrets manager:

| Variable | Description |
| :--- | :--- |
| `DATABASE_URL` | PostgreSQL connection string (`postgresql://user:pass@host:5432/xorvila?sslmode=require`) |
| `MASTER_ENCRYPTION_KEY` | 32-byte hex key (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`) |
| `PROVIDER_SETTLEMENT_SECRET` | HMAC-SHA256 shared secret verifying `/api/webhooks/payment`, `/api/webhooks/refund`, and `/api/webhooks/provider-settlement` |
| `APP_URL` | Public HTTPS origin (`https://pay.yourdomain.com`) |
| `PORT` | Internal Node listen port (default `3000`) |
| `NODE_ENV` | `production` |
| `PERMANENT_ADMIN_USERNAME` | Optional permanent Super Admin username (default `admin`) |
| `PERMANENT_ADMIN_PASSWORD` | Strong production password overriding default bootstrap credentials |

---

## 1. Database Migration & Build

```bash
npm ci
npx prisma validate
npx prisma migrate deploy
npm run build
```

Verify schema & automated test suite prior to cutover:

```bash
npx tsx --test backend/src/tests/xorvila.test.ts backend/src/tests/fundEngine.test.ts
```

---

## 2. PM2 Process Manager (API + Dedicated Worker)

Create `ecosystem.config.cjs` on the server:

```js
module.exports = {
  apps: [
    {
      name: 'xorvila-api',
      script: 'node_modules/.bin/tsx',
      args: 'server.ts',
      cwd: '/var/www/xorvila-pay',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        PORT: 3000,
      },
    },
    {
      name: 'xorvila-worker',
      script: 'node_modules/.bin/tsx',
      args: 'backend/src/workers/backgroundWorker.ts',
      cwd: '/var/www/xorvila-pay',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '384M',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
```

```bash
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
```

---

## 3. systemd Units (Alternative to PM2)

`/etc/systemd/system/xorvila-api.service`:

```ini
[Unit]
Description=Xorvila Pay API & Web Server
After=network.target postgresql.service

[Service]
Type=simple
User=www-data
WorkingDirectory=/var/www/xorvila-pay
EnvironmentFile=/etc/xorvila-pay/.env
ExecStart=/usr/bin/npx tsx server.ts
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/xorvila-worker.service`:

```ini
[Unit]
Description=Xorvila Pay Background IMAP & Webhook Worker
After=network.target postgresql.service xorvila-api.service

[Service]
Type=simple
User=www-data
WorkingDirectory=/var/www/xorvila-pay
EnvironmentFile=/etc/xorvila-pay/.env
ExecStart=/usr/bin/npx tsx backend/src/workers/backgroundWorker.ts
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now xorvila-api xorvila-worker
```

---

## 4. Nginx HTTPS Reverse Proxy (with SSE Support)

`/etc/nginx/sites-available/xorvila-pay.conf`:

```nginx
server {
    listen 80;
    server_name pay.yourdomain.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name pay.yourdomain.com;

    ssl_certificate     /etc/letsencrypt/live/pay.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/pay.yourdomain.com/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    client_max_body_size 2m;

    # Preserve SSE real-time streams without buffering
    location ~ ^/api/(funds/stream/|admin/sync/stream) {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Connection '';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
```

---

## Backup & Restore

```bash
# Automated PostgreSQL custom-format backup
pg_dump --format=custom --no-owner "$DATABASE_URL" > xorvila_backup_$(date +%F).dump

# Restore to target database
pg_restore --clean --if-exists --dbname="$DATABASE_URL" xorvila_backup_YYYY-MM-DD.dump
```

Store `MASTER_ENCRYPTION_KEY` in a separate KMS or secrets vault — without it, encrypted merchant UPI VPAs, webhook secrets, and IMAP credentials cannot be decrypted.
