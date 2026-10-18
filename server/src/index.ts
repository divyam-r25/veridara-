import 'dotenv/config';
import express from 'express';
import path from 'path';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import { connectDatabase, isDatabaseAvailable } from './config/database';
import { connectRedis, isRedisAvailable } from './config/redis';
import { configureSession, requireReadyDependencies } from './config/session';
import { validateRuntimeConfiguration } from './config/runtime';
import { initQueues } from './queues';
import { errorHandler } from './middleware/errorHandler';
import { authRouter } from './routes/auth';
import { repositoriesRouter } from './routes/repositories';
import { pullRequestsRouter } from './routes/pullRequests';
import { analysesRouter } from './routes/analyses';
import { webhooksRouter } from './routes/webhooks';
import { meRouter } from './routes/me';
import { logger } from './utils/logger';

const app = express();
const PORT = process.env.PORT || 3001;

// Security middleware
app.use(helmet({
  crossOriginEmbedderPolicy: false,
  contentSecurityPolicy: false
}));

// CORS
const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:3000')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
// Vercel gives every production deployment its own URL. Restrict these to
// Veridara deployments in this Vercel workspace rather than accepting every
// *.vercel.app origin (which would expose credentialed API responses).
const veridaraVercelDeployment = /^https:\/\/veridara(?:-[a-z0-9-]+)?-divyams-projects-f8cb1b3a\.vercel\.app$/i;
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin) || veridaraVercelDeployment.test(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests' } }
});
app.use('/api/', limiter);

// Redact OAuth authorization codes, state tokens, and other secrets from the
// URL that morgan logs. The GitHub callback arrives as:
//   GET /api/auth/github/callback?code=<one-time-token>&state=<csrf-token>
// Logging these verbatim would expose live OAuth credentials in Render logs.
function redactSensitiveQueryParams(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return rawUrl;
  const basePath = rawUrl.slice(0, qIdx);
  const redacted = rawUrl
    .slice(qIdx + 1)
    .replace(
      /\b(code|state|token|access_token|client_secret|password|session|cookie)\b=[^&]*/gi,
      '$1=[REDACTED]'
    );
  return `${basePath}?${redacted}`;
}

// Override the :url token for every morgan log entry before the middleware runs.
morgan.token('url', (req: express.Request) =>
  redactSensitiveQueryParams((req as any).originalUrl || req.url || '')
);

// Logging
app.use(morgan('combined', {
  stream: { write: (msg: string) => logger.info(msg.trim()) }
}));

// Health must not depend on session middleware. It is the only endpoint made
// available while a dependency is unavailable.
app.get('/api/health', (_req, res) => {
  const databaseReady = isDatabaseAvailable();
  const redisReady = isRedisAvailable();
  const ready = databaseReady && (process.env.NODE_ENV !== 'production' || redisReady);
  res.status(ready ? 200 : 503).json({
    success: true,
    data: {
      status: ready ? 'ok' : 'degraded',
      service: 'veridara-api',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      dependencies: {
        mongodb: databaseReady ? 'connected' : 'unavailable',
        redis: redisReady ? 'connected' : 'unavailable'
      }
    }
  });
});

// Prevent the Redis session store from receiving requests after an outage.
app.use(requireReadyDependencies);

// Webhook route must be BEFORE json body parser (needs raw body for signature verification)
app.use('/api/webhooks', webhooksRouter);

// Body parsing for all non-webhook routes.
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Session configuration trusts Render's proxy before secure cookies are used.
configureSession(app);

// Routes
app.use('/api/auth', authRouter);
app.use('/api/me', meRouter);
app.use('/api/repositories', repositoriesRouter);
app.use('/api/pulls', pullRequestsRouter);
app.use('/api/analyses', analysesRouter);

// In production, the Render build copies the Vite bundle here so the API and
// client share one origin. This keeps session cookies and API requests working
// without a cross-origin proxy.
if (process.env.NODE_ENV === 'production') {
  const clientDist = path.resolve(__dirname, '../public');
  app.use(express.static(clientDist));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

// Error handler (must be last)
app.use(errorHandler);

export async function start() {
  validateRuntimeConfiguration();

  // Do not accept authentication traffic until MongoDB and the Redis-backed
  // session store are ready. This prevents OAuth state saves from racing init.
  await connectDatabase();
  await connectRedis();
  await initQueues();

  app.listen(PORT, () => {
    logger.info(`🚀 Veridara server running on port ${PORT}`);
    logger.info(`   Health: http://localhost:${PORT}/api/health`);
    logger.info(`   Demo login: POST http://localhost:${PORT}/api/auth/demo-login`);
  });

}

if (require.main === module) {
  start().catch((error) => {
    logger.error('Server startup failed:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

export { app };
