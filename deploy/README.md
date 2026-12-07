# Production Deployment

## Backup Email Cron

The API image now includes `pg_dump` and runs with `TZ=Asia/Bangkok` so the backup job
can enforce the Monday-Saturday 07:00-19:00 GMT+7 operating window.

No EC2-side mail server is needed. The instance only needs outbound access to your SMTP
provider on the port you configure, plus the backup and SMTP credentials below.

If you use Gmail, enable 2-Step Verification on the account first, then create an App
Password and use that value in `SMTP_PASS`. Gmail will not accept your normal account
password for SMTP.

Required environment variables:

- `BACKUP_CRON` defaults to `0 18 * * 1-6`
- `BACKUP_TIMEZONE` defaults to `Asia/Bangkok`
- `BACKUP_EMAIL_TO` defaults to `d9.fatm@gmail.com`
- `BACKUP_ARTIFACT_PREFIX` defaults to `vinaphone-backup`
- `BACKUP_TEMP_DIRECTORY` is optional
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM`

Example values for production `.env`:

```env
BACKUP_CRON=0 18 * * 1-6
BACKUP_TIMEZONE=Asia/Bangkok
BACKUP_EMAIL_TO=d9.fatm@gmail.com
BACKUP_ARTIFACT_PREFIX=vinaphone-backup
BACKUP_TEMP_DIRECTORY=

SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=yourname@gmail.com
SMTP_PASS=your_gmail_app_password
SMTP_FROM=yourname@gmail.com
```

The job runs inside the API process, writes a temporary backup artifact, emails it as an
attachment, and removes the file after delivery.
# Deployment Guide — vinaphone-m2m-api-gateway → EC2

## Architecture

```
Vercel (vinaphone-dashboard)
        │  HTTPS
        ▼
  EC2 Public IP / Domain
        │
     Nginx :443 (vinaphone-m2m-infra)
        │
     NestJS API :3000 (Docker)
        │
   PostgreSQL :5432 (Docker)
```

---

## 1. EC2 and ingress

The `vinaphone-m2m-infra` repository manages EC2 bootstrap, Nginx, DNS, TLS
and monitoring. Prepare the edge deployment to create the external
`vinaphone-edge` network before deploying this Compose configuration.
The API joins that network and keeps its default network to reach PostgreSQL.

---

## 2. GitHub repository secrets

Go to **Settings → Secrets and variables → Actions** and add:

| Secret        | Value                                                    |
| ------------- | -------------------------------------------------------- |
| `EC2_HOST`    | EC2 public IP or domain                                  |
| `EC2_USER`    | SSH username (e.g. `ubuntu`)                             |
| `EC2_SSH_KEY` | Contents of your `.pem` private key                      |
| `ENV_FILE`    | Full contents of your production `.env` file (see below) |

### Production `.env` template

```env
NODE_ENV=production
PORT=3000
API_PREFIX=api/v1
FRONTEND_URL=https://your-vercel-dashboard.vercel.app

DATABASE_URL=postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB}
POSTGRES_USER=vinaphone
POSTGRES_PASSWORD=<strong-password>
POSTGRES_DB=vinaphone_m2m

JWT_SECRET=<long-random-string>

VINAPHONE_TOKEN_ENCRYPTION_KEY=<32-byte-hex-key-from-openssl-rand-hex-32>

VINAPHONE_API_BASE_URL=https://api.vinaphone.vn/m2m/v1
VINAPHONE_API_EMAIL=<account-a-email>
VINAPHONE_API_TIMEOUT_MS=10000

SYNC_CRON=*/10 * * * *

BACKUP_CRON=0 18 * * 1-6
BACKUP_TIMEZONE=Asia/Bangkok
BACKUP_EMAIL_TO=d9.fatm@gmail.com
BACKUP_ARTIFACT_PREFIX=vinaphone-backup
BACKUP_TEMP_DIRECTORY=

SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your_smtp_user
SMTP_PASS=your_smtp_password
SMTP_FROM=your_sender@example.com

IMAGE_FULL=ghcr.io/<your-github-username>/vinaphone-m2m-api-gateway
IMAGE_TAG=latest
```

---

## 3. Deploy

Merge a pull request into `main`. GitHub Actions builds and pushes the Docker image,
then updates PostgreSQL and the API on EC2. The API container runs `prisma migrate deploy` before starting
NestJS, so all pending migrations are applied automatically. The API may be briefly
unavailable while Compose replaces the container and migrations run. If startup fails,
inspect the API container logs before retrying; do not reset the database.

Keep `VINAPHONE_TOKEN_ENCRYPTION_KEY` unchanged across restarts and deployments. The
migrations preserve existing rows and assign them to Account A. Before account B writes
business data, rollback can redeploy the previous API; after B has written data, the old
API cannot safely serve requests because it has no account filter.

---

## 4. Vercel dashboard configuration

In **vinaphone-dashboard** on Vercel, set the environment variable:

```
VITE_API_BASE_URL=https://your-domain.com/api/v1
```
