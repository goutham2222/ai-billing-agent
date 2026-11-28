import axios from 'axios';
import type { FastifyBaseLogger } from 'fastify';
import { env } from '../config/env.js';

const evoAdminHttp = axios.create({
  baseURL: env.EVOLUTION_API_URL,
  headers: {
    apikey: env.EVOLUTION_API_KEY,
    'Content-Type': 'application/json',
  },
  timeout: 15000,
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForEvolutionReady(log?: FastifyBaseLogger): Promise<boolean> {
  const maxRetries = 12;
  for (let i = 1; i <= maxRetries; i++) {
    try {
      await evoAdminHttp.get('/instance/fetchInstances');
      return true;
    } catch {
      log?.info(`[Evolution Bootstrap] Waiting for Evolution API (${i}/${maxRetries})...`);
      await sleep(3000);
    }
  }
  return false;
}

/**
 * Ensures an Evolution WhatsApp instance exists and configures its billing webhook URL
 * with the shared x-webhook-secret header.
 */
export async function ensureInstanceAndWebhook(
  instanceName: string,
  log?: FastifyBaseLogger
): Promise<void> {
  const instancesResp = await evoAdminHttp.get<Array<{ name?: string; instance?: { instanceName?: string } }>>(
    '/instance/fetchInstances'
  );
  const existing = (instancesResp.data || []).some(
    (item) => item.name === instanceName || item.instance?.instanceName === instanceName
  );

  if (!existing) {
    await evoAdminHttp.post('/instance/create', {
      instanceName,
      integration: 'WHATSAPP-BAILEYS',
      qrcode: true,
    });
    log?.info({ instanceName }, '✅ [Evolution Bootstrap] Created WhatsApp instance');
  }

  if (!env.PUBLIC_BASE_URL) {
    return;
  }

  const webhookUrl = `${env.PUBLIC_BASE_URL.replace(/\/+$/, '')}/webhook/billing`;
  const headers: Record<string, string> = {};
  if (env.WEBHOOK_SECRET) {
    headers['x-webhook-secret'] = env.WEBHOOK_SECRET;
  }

  await evoAdminHttp.post(`/webhook/set/${instanceName}`, {
    webhook: {
      enabled: true,
      url: webhookUrl,
      webhookByEvents: false,
      webhookBase64: false,
      headers,
      events: ['MESSAGES_UPSERT'],
    },
  });

  log?.info({ instanceName, webhookUrl }, '✅ [Evolution Bootstrap] Configured webhook on instance');
}

/**
 * Runs non-blocking Evolution API initialization when PUBLIC_BASE_URL is configured.
 */
export async function bootstrapEvolutionOnStartup(log?: FastifyBaseLogger): Promise<void> {
  if (!env.PUBLIC_BASE_URL) {
    return;
  }

  const ready = await waitForEvolutionReady(log);
  if (!ready) {
    log?.warn('[Evolution Bootstrap] Evolution API did not become ready in time; skipping auto-setup');
    return;
  }

  try {
    await ensureInstanceAndWebhook(env.BILLING_INSTANCE_NAME, log);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log?.warn({ err: msg }, '[Evolution Bootstrap] Auto-setup failed');
  }
}
