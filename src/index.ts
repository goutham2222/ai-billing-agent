import Fastify from 'fastify';
import { env } from './config/env.js';
import { InMemoryRateLimiter } from './lib/security.js';
import { runStartupMigrations } from './db/migrate.js';
import { bootstrapEvolutionOnStartup } from './lib/evolution-bootstrap.js';
import { billingRoutes } from './modules/billing/routes.js';
import { managerRoutes } from './modules/manager/routes.js';
import { onboardRoutes } from './modules/tenants/onboard-routes.js';
import { startDailyClosingScheduler } from './modules/invoicing/daily-summary.js';

async function bootstrap() {
  const server = Fastify({
    logger: {
      level: env.NODE_ENV === 'development' ? 'info' : 'info',
      transport:
        env.NODE_ENV === 'development'
          ? {
              target: 'pino-pretty',
              options: {
                colorize: true,
                translateTime: 'HH:MM:ss Z',
                ignore: 'pid,hostname',
              },
            }
          : undefined,
    },
  });

  // Rate limiting on webhook and onboarding routes (skip /health)
  const apiLimiter = new InMemoryRateLimiter(120, 60_000);
  server.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/webhook') && !request.url.startsWith('/onboard')) {
      return;
    }
    const clientIp = request.ip || 'unknown';
    const result = apiLimiter.isAllowed(clientIp);
    reply.header('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      reply.header('Retry-After', String(result.retryAfterSeconds));
      return reply.status(429).send({ error: 'Too Many Requests' });
    }
  });

  // Health check endpoint
  server.get('/health', async (_req, reply) => {
    return reply.status(200).send({
      status: 'ok',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    });
  });

  // Run idempotent bucket & schema checks on boot
  try {
    await runStartupMigrations(server.log);
  } catch (err) {
    server.log.error({ err: err instanceof Error ? err.message : String(err) }, 'Startup migration warning');
  }

  // Register Webhook & Onboarding Routes
  await server.register(billingRoutes);
  await server.register(managerRoutes);
  await server.register(onboardRoutes);

  let dailyTimer: NodeJS.Timeout | undefined;

  // Graceful shutdown handling
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  for (const signal of signals) {
    process.on(signal, async () => {
      server.log.info(`Received ${signal}. Shutting down gracefully...`);
      if (dailyTimer) clearInterval(dailyTimer);
      try {
        await server.close();
        server.log.info('Server closed successfully.');
        process.exit(0);
      } catch (err) {
        server.log.error({ err }, 'Error during graceful shutdown');
        process.exit(1);
      }
    });
  }

  // Start the server
  try {
    const address = await server.listen({
      port: env.FASTIFY_PORT,
      host: '0.0.0.0',
    });
    server.log.info(`🚀 Fastify server listening at ${address}`);
    server.log.info(`📦 Billing Webhook available at: ${address}/webhook/billing`);
    server.log.info(`📊 Manager Webhook available at: ${address}/webhook/manager`);
    if (env.NODE_ENV === 'production' && !env.WEBHOOK_SECRET) {
      server.log.warn('⚠️ WEBHOOK_SECRET is not set in production! Webhook endpoints are unauthenticated.');
    }

    // Auto-configure Evolution instance + webhook in background if PUBLIC_BASE_URL is set
    bootstrapEvolutionOnStartup(server.log).catch((err) => {
      server.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Evolution bootstrap error');
    });

    // Start 9:30 PM IST daily closing summary scheduler
    dailyTimer = startDailyClosingScheduler(server.log);
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
}

bootstrap();
