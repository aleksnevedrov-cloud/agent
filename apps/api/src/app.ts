import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { normalizeAccountDomain } from '@core/amo';
import Fastify, { type FastifyError, type FastifyServerOptions } from 'fastify';
import type { Deps } from './deps.ts';
import { callsReportRoutes } from './routes/calls-report.ts';
import { healthRoutes } from './routes/health.ts';
import { legalRoutes } from './routes/legal.ts';
import { mailFilesRoutes } from './routes/mail-files.ts';
import { oauthRoutes } from './routes/oauth.ts';
import { registerFormBody } from './formbody.ts';
import { salesbotRoutes } from './routes/salesbot.ts';
import { siteChatRoutes } from './routes/site-chat.ts';
import { wazzupRoutes } from './routes/wazzup.ts';
import { widgetRoutes } from './routes/widget.ts';

export async function buildApp(deps: Deps, opts: FastifyServerOptions = {}) {
  const app = Fastify({
    trustProxy: true,
    logger: {
      level: deps.env.LOG_LEVEL,
      redact: ['req.headers["x-auth-token"]', 'req.headers.authorization', 'req.query.code'],
    },
    ...opts,
  });

  // Виджет работает на домене аккаунта amo: разрешаем только такие origin.
  // RFD-SITE-CHAT-AGENT: плюс домены сайта rf-dveri.ru для окна чата (SITE_CHAT_ORIGINS).
  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) return cb(null, false);
      if (deps.env.SITE_CHAT_ORIGINS.includes(origin.toLowerCase())) return cb(null, true);
      cb(null, normalizeAccountDomain(origin, deps.env.AMO_ALLOWED_DOMAINS) !== null);
    },
    allowedHeaders: ['content-type', 'x-auth-token'],
    methods: ['GET', 'PUT', 'POST', 'DELETE'],
  });
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
  registerFormBody(app);

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error({ err }, 'unhandled error');
    return reply.code(status).send({ error: status >= 500 ? 'internal_error' : err.message });
  });

  healthRoutes(app, deps);
  callsReportRoutes(app, deps);
  legalRoutes(app);
  mailFilesRoutes(app, deps);
  oauthRoutes(app, deps);
  widgetRoutes(app, deps);
  salesbotRoutes(app, deps);
  siteChatRoutes(app, deps);
  wazzupRoutes(app, deps);
  return app;
}
