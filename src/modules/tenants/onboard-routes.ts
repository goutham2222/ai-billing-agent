import axios from 'axios';
import crypto from 'node:crypto';
import type { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../../config/env.js';
import { ensureInstanceAndWebhook } from '../../lib/evolution-bootstrap.js';
import { createOrUpdateTenant } from './service.js';

const evoHttp = axios.create({
  baseURL: env.EVOLUTION_API_URL,
  headers: {
    apikey: env.EVOLUTION_API_KEY,
    'Content-Type': 'application/json',
  },
  timeout: 15000,
});

function verifyAdminKey(request: FastifyRequest): boolean {
  if (!env.ADMIN_API_KEY) {
    return true;
  }
  const headerKey = request.headers['x-admin-key'];
  const queryKey = (request.query as Record<string, string | undefined>)?.key;
  const candidate =
    typeof headerKey === 'string' ? headerKey : Array.isArray(headerKey) ? headerKey[0] : queryKey;
  if (!candidate) return false;

  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(env.ADMIN_API_KEY).digest();
  return crypto.timingSafeEqual(a, b);
}

function renderOnboardingHtml(requireKey: boolean): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Connect Your Store — AI Billing Agent</title>
  <style>
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0f172a; color: #f8fafc; padding: 20px; }
    .card { width: 100%; max-width: 440px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 8px; font-size: 1.35rem; }
    p { margin: 0 0 20px; color: #94a3b8; font-size: 0.92rem; line-height: 1.45; }
    label { display: block; font-size: 0.85rem; font-weight: 600; margin-bottom: 6px; color: #cbd5e1; }
    input { width: 100%; padding: 11px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; margin-bottom: 14px; font-size: 0.95rem; }
    button { width: 100%; padding: 12px; border: none; border-radius: 8px; background: #10b981; color: #052e16; font-weight: 700; font-size: 1rem; cursor: pointer; }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .qr-box { display: none; margin-top: 20px; text-align: center; padding: 16px; background: #0f172a; border-radius: 12px; border: 1px solid #334155; }
    .qr-box img { width: 220px; height: 220px; background: #fff; padding: 8px; border-radius: 8px; }
    .pairing { margin-top: 12px; font-size: 0.95rem; color: #38bdf8; font-weight: 600; }
    .status { margin-top: 12px; font-size: 0.9rem; color: #fbbf24; }
    .status.ok { color: #34d399; font-weight: 700; }
    .err { margin-top: 12px; color: #f87171; font-size: 0.88rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect Store WhatsApp</h1>
    <p>Link your Kirana store WhatsApp to start creating bills, tracking udhaar, and sending PDF receipts automatically.</p>
    <form id="onboardForm">
      <label for="storeName">Store Name</label>
      <input id="storeName" required placeholder="e.g. Sri Lakshmi Kirana" />
      <label for="ownerPhone">Store Owner WhatsApp Number (with country code)</label>
      <input id="ownerPhone" required placeholder="e.g. 919876543210" />
      ${requireKey ? '<label for="adminKey">Invite / Admin Key</label><input id="adminKey" type="password" required placeholder="Enter invite key" />' : ''}
      <button id="submitBtn" type="submit">Generate WhatsApp QR</button>
    </form>
    <div id="errBox" class="err"></div>
    <div id="qrBox" class="qr-box">
      <img id="qrImg" alt="WhatsApp QR Code" />
      <div id="pairingBox" class="pairing"></div>
      <div id="statusBox" class="status">Waiting for QR scan... (auto-refreshes)</div>
    </div>
  </div>
  <script>
    const form = document.getElementById('onboardForm');
    const qrBox = document.getElementById('qrBox');
    const qrImg = document.getElementById('qrImg');
    const pairingBox = document.getElementById('pairingBox');
    const statusBox = document.getElementById('statusBox');
    const errBox = document.getElementById('errBox');
    const submitBtn = document.getElementById('submitBtn');
    let pollTimer = null;
    let qrTimer = null;

    function headers(key) {
      const h = { 'Content-Type': 'application/json' };
      if (key) h['x-admin-key'] = key;
      return h;
    }

    async function refreshQr(instanceName, key, phone) {
      try {
        const res = await fetch('/onboard/qr/' + encodeURIComponent(instanceName) + '?number=' + encodeURIComponent(phone), { headers: headers(key) });
        if (!res.ok) return;
        const data = await res.json();
        if (data.base64) qrImg.src = data.base64.startsWith('data:') ? data.base64 : 'data:image/png;base64,' + data.base64;
        if (data.pairingCode) pairingBox.textContent = 'Or enter 8-digit pairing code: ' + data.pairingCode;
      } catch {}
    }

    async function checkStatus(instanceName, key) {
      try {
        const res = await fetch('/onboard/status/' + encodeURIComponent(instanceName), { headers: headers(key) });
        if (!res.ok) return;
        const data = await res.json();
        if (data.state === 'open') {
          statusBox.textContent = '✅ WhatsApp Connected! Send a bill in WhatsApp to test.';
          statusBox.className = 'status ok';
          clearInterval(pollTimer);
          clearInterval(qrTimer);
        }
      } catch {}
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errBox.textContent = '';
      submitBtn.disabled = true;
      submitBtn.textContent = 'Provisioning...';
      clearInterval(pollTimer);
      clearInterval(qrTimer);

      const storeName = document.getElementById('storeName').value;
      const ownerPhone = document.getElementById('ownerPhone').value;
      const keyEl = document.getElementById('adminKey');
      const key = keyEl ? keyEl.value : new URLSearchParams(location.search).get('key') || '';

      try {
        const res = await fetch('/onboard/instance', {
          method: 'POST',
          headers: headers(key),
          body: JSON.stringify({ storeName, ownerPhone }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to provision instance');

        qrBox.style.display = 'block';
        statusBox.className = 'status';
        if (data.alreadyConnected) {
          statusBox.textContent = '✅ Already connected!';
          statusBox.className = 'status ok';
          qrImg.style.display = 'none';
        } else {
          qrImg.style.display = 'inline-block';
          if (data.base64) qrImg.src = data.base64.startsWith('data:') ? data.base64 : 'data:image/png;base64,' + data.base64;
          if (data.pairingCode) pairingBox.textContent = 'Or enter 8-digit pairing code: ' + data.pairingCode;
          statusBox.textContent = 'Scan QR in WhatsApp -> Linked Devices...';
          pollTimer = setInterval(() => checkStatus(data.instanceName, key), 3000);
          qrTimer = setInterval(() => refreshQr(data.instanceName, key, ownerPhone), 40000);
        }
      } catch (err) {
        errBox.textContent = err.message;
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Generate WhatsApp QR';
      }
    });
  </script>
</body>
</html>`;
}

export async function onboardRoutes(
  fastify: FastifyInstance,
  _opts: FastifyPluginOptions
): Promise<void> {
  fastify.get('/onboard', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.type('text/html; charset=utf-8').send(renderOnboardingHtml(Boolean(env.ADMIN_API_KEY)));
  });

  fastify.post('/onboard/instance', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!verifyAdminKey(request)) {
      return reply.code(401).send({ error: 'Invalid or missing admin invite key' });
    }

    const body = (request.body as { storeName?: string; ownerPhone?: string }) || {};
    if (!body.storeName || !body.ownerPhone) {
      return reply.code(400).send({ error: 'storeName and ownerPhone are required' });
    }

    try {
      const tenant = await createOrUpdateTenant({
        storeName: body.storeName,
        ownerPhone: body.ownerPhone,
      });

      await ensureInstanceAndWebhook(tenant.instanceName, fastify.log);

      // Check if already connected
      try {
        const stateResp = await evoHttp.get<{ instance?: { state?: string } }>(
          `/instance/connectionState/${tenant.instanceName}`
        );
        if (stateResp.data?.instance?.state === 'open') {
          return reply.send({
            instanceName: tenant.instanceName,
            storeName: tenant.storeName,
            alreadyConnected: true,
          });
        }
      } catch {
        // Not connected yet; continue to fetch QR
      }

      const connectResp = await evoHttp.get<{ base64?: string; pairingCode?: string }>(
        `/instance/connect/${tenant.instanceName}`,
        { params: { number: tenant.ownerPhone } }
      );

      return reply.send({
        instanceName: tenant.instanceName,
        storeName: tenant.storeName,
        alreadyConnected: false,
        base64: connectResp.data?.base64 || null,
        pairingCode: connectResp.data?.pairingCode || null,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      fastify.log.error({ err: msg }, 'Onboarding failed');
      return reply.code(500).send({ error: msg });
    }
  });

  fastify.get('/onboard/qr/:instance', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!verifyAdminKey(request)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    const { instance } = request.params as { instance: string };
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(instance)) {
      return reply.code(400).send({ error: 'Invalid instance name' });
    }
    const { number } = request.query as { number?: string };
    const resp = await evoHttp.get<{ base64?: string; pairingCode?: string }>(
      `/instance/connect/${instance}`,
      { params: number ? { number } : undefined }
    );
    return reply.send({
      base64: resp.data?.base64 || null,
      pairingCode: resp.data?.pairingCode || null,
    });
  });

  fastify.get('/onboard/status/:instance', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!verifyAdminKey(request)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    const { instance } = request.params as { instance: string };
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(instance)) {
      return reply.code(400).send({ error: 'Invalid instance name' });
    }
    const resp = await evoHttp.get<{ instance?: { state?: string } }>(
      `/instance/connectionState/${instance}`
    );
    return reply.send({ state: resp.data?.instance?.state || 'close' });
  });
}
