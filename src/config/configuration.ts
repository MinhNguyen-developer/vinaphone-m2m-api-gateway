export default () => ({
  nodeEnv: process.env.NODE_ENV || 'development',
  appEnv: process.env.APP_ENV || process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT ?? '3000', 10),
  apiPrefix: process.env.API_PREFIX || 'api/v1',
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',

  jwt: {
    secret: process.env.JWT_SECRET || 'changeme',
  },

  vinaphone: {
    baseUrl:
      process.env.VINAPHONE_API_BASE_URL ||
      'https://api-m2m.vinaphone.com.vn/api',
    oneiotBaseUrl:
      process.env.VINAPHONE_ONEIOT_BASE_URL ||
      'https://api-m2m.oneiot.com.vn/api',
    email: process.env.VINAPHONE_API_EMAIL || '',
    timeoutMs: parseInt(process.env.VINAPHONE_API_TIMEOUT_MS ?? '10000', 10),
    /** Timeout for large data fetches (quickSearch, memberOfGr) — default 2 minutes */
    dataTimeoutMs: parseInt(
      process.env.VINAPHONE_API_DATA_TIMEOUT_MS ?? '120000',
      10,
    ),
  },
  tokenEncryptionKey: process.env.VINAPHONE_TOKEN_ENCRYPTION_KEY || '',
  ai: {
    apiKey: process.env.OPENAI_API_KEY || '',
    model: process.env.OPENAI_MODEL || '',
  },

  syncCron: process.env.SYNC_CRON || '*/10 * * * *',
  /** Secret sent by Vercel Cron in the Authorization: Bearer header */
  cronSecret: process.env.CRON_SECRET || '',

  backup: {
    cron: process.env.BACKUP_CRON || '0 18 * * 1-6',
    timezone: process.env.BACKUP_TIMEZONE || 'Asia/Bangkok',
    databaseUrl: process.env.DATABASE_URL || '',
    recipientEmail: process.env.BACKUP_EMAIL_TO || 'd9.fatm@gmail.com',
    artifactPrefix: process.env.BACKUP_ARTIFACT_PREFIX || 'vinaphone-backup',
    tempDirectory: process.env.BACKUP_TEMP_DIRECTORY || '',
  },

  smtp: {
    host: process.env.SMTP_HOST || '',
    port: parseInt(process.env.SMTP_PORT ?? '587', 10),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || process.env.SMTP_USER || '',
  },

  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT ?? '6379', 10),
  },
});
