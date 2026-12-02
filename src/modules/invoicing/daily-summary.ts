import type { FastifyBaseLogger } from 'fastify';
import { supabase } from '../../lib/supabase.js';
import { evolution } from '../../lib/evolution.js';
import { env } from '../../config/env.js';

/**
 * Computes and sends today's closing sales & Udhaar summary for a single store.
 */
export async function sendDailyClosingSummary(params: {
  tenantId: string | null;
  storeName: string;
  instanceName: string;
  ownerPhone: string;
}): Promise<void> {
  const { tenantId, storeName, instanceName, ownerPhone } = params;
  if (!ownerPhone) return;

  // Compute start of today in IST (Asia/Kolkata = UTC+5:30)
  const nowUtc = Date.now();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(nowUtc + istOffsetMs);
  istNow.setUTCHours(0, 0, 0, 0);
  const startOfTodayIso = new Date(istNow.getTime() - istOffsetMs).toISOString();

  let todayQuery = supabase
    .from('bills')
    .select('total_amount, paid_amount, payment_status')
    .gte('created_at', startOfTodayIso)
    .neq('payment_status', 'cancelled');
  if (tenantId) {
    todayQuery = todayQuery.eq('tenant_id', tenantId);
  }
  const { data: todayBills } = await todayQuery;

  let cashCollected = 0;
  let newUdhaar = 0;
  const billCount = (todayBills || []).length;

  for (const b of todayBills || []) {
    const total = Number(b.total_amount || 0);
    const paid = Number((b as { paid_amount?: number }).paid_amount || 0);
    if (b.payment_status === 'paid') {
      cashCollected += total;
    } else {
      cashCollected += paid;
      newUdhaar += Math.max(0, total - paid);
    }
  }

  let debtQuery = supabase
    .from('bills')
    .select('total_amount, paid_amount, customers(name)')
    .eq('payment_status', 'pending');
  if (tenantId) {
    debtQuery = debtQuery.eq('tenant_id', tenantId);
  }
  const { data: allPending } = await debtQuery;

  const debtByCustomer = new Map<string, number>();
  for (const row of allPending || []) {
    const rel = Array.isArray(row.customers) ? row.customers[0] : row.customers;
    const name = (rel as { name?: string } | null)?.name || 'Unknown';
    const owed = Math.max(0, Number(row.total_amount || 0) - Number((row as { paid_amount?: number }).paid_amount || 0));
    debtByCustomer.set(name, (debtByCustomer.get(name) || 0) + owed);
  }

  const topDebtors = [...debtByCustomer.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);

  const debtorLines =
    topDebtors.length > 0
      ? topDebtors.map(([name, amt]) => `  • ${name}: Rs. ${amt.toLocaleString('en-IN')}`).join('\n')
      : '  • None (all cleared!)';

  let pendingDraftQuery = supabase
    .from('pending_actions')
    .select('whatsapp_message_id, bill_data')
    .in('status', ['awaiting_confirmation', 'superseded'])
    .gte('created_at', startOfTodayIso)
    .order('created_at', { ascending: true })
    .limit(10);
  if (tenantId) {
    pendingDraftQuery = pendingDraftQuery.eq('tenant_id', tenantId);
  }
  const { data: rawDrafts } = await pendingDraftQuery;

  const unconfirmedDrafts = (rawDrafts || []).filter((row) => {
    const bd = (row.bill_data as { bill_id?: string; total_amount?: number } | null) || {};
    return !bd.bill_id && Number(bd.total_amount || 0) > 0;
  });

  const draftSection =
    unconfirmedDrafts.length > 0
      ? `\n\n⚠️ *Unconfirmed Drafts (${unconfirmedDrafts.length}):*\n` +
        unconfirmedDrafts
          .map((row, idx) => {
            const bd = (row.bill_data as {
              customer_name?: string;
              total_amount?: number;
              payment_status?: string;
            }) || {};
            const name = bd.customer_name || 'Walk-in';
            const amt = Number(bd.total_amount || 0);
            const tag = bd.payment_status === 'paid' ? 'Paid' : 'Udhaar';
            return `  • *D${idx + 1}:* ${name} — ₹${amt} [${tag}]`;
          })
          .join('\n') +
        `\n\nReply: *confirm all* | *discard all* | *D1 1n, D2 2n* (1/1n=Paid, 2/2n=Udhaar, 3=Cancel; *n* skips PDF)`
      : '';

  const report =
    `📊 *Daily Closing Summary — ${storeName}*\n\n` +
    `🧾 Bills Today: *${billCount}*\n` +
    `💵 Cash Collected Today: *Rs. ${cashCollected.toLocaleString('en-IN')}*\n` +
    `⏳ New Udhaar Today: *Rs. ${newUdhaar.toLocaleString('en-IN')}*\n\n` +
    `💰 *Top Pending Udhaar:*\n${debtorLines}` +
    draftSection;

  await evolution.sendTextMessage(instanceName, ownerPhone, report);
}

/**
 * Starts a lightweight interval scheduler that dispatches nightly summaries at 21:30 IST.
 */
export function startDailyClosingScheduler(log?: FastifyBaseLogger): NodeJS.Timeout {
  let lastSentDateIst = '';

  return setInterval(async () => {
    try {
      const istDate = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
      const dateKey = istDate.toISOString().slice(0, 10);
      const hour = istDate.getUTCHours();
      const minute = istDate.getUTCMinutes();

      // Trigger once per day around 21:30 IST
      if (hour !== 21 || minute < 30 || lastSentDateIst === dateKey) {
        return;
      }
      lastSentDateIst = dateKey;

      const { data: tenants } = await supabase
        .from('tenants')
        .select('id, store_name, instance_name, owner_phone');

      if (tenants && tenants.length > 0) {
        for (const t of tenants) {
          await sendDailyClosingSummary({
            tenantId: t.id,
            storeName: t.store_name,
            instanceName: t.instance_name,
            ownerPhone: t.owner_phone,
          }).catch((err) => log?.warn({ err, tenant: t.instance_name }, 'Daily summary failed'));
        }
      } else if (env.STORE_OWNER_PHONE) {
        await sendDailyClosingSummary({
          tenantId: null,
          storeName: 'Kirana Store',
          instanceName: env.BILLING_INSTANCE_NAME,
          ownerPhone: env.STORE_OWNER_PHONE,
        });
      }
    } catch (err) {
      log?.warn({ err }, 'Daily closing scheduler error');
    }
  }, 60_000);
}
