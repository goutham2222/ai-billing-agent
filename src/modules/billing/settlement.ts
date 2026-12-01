import { supabase } from '../../lib/supabase.js';
import { evolution } from '../../lib/evolution.js';
import { isValidDeliverablePhone, normalizePhoneNumber } from './state.js';

/**
 * Matches commands like: "settle Ramesh 500", "jama Ramesh 500", "settle udhaar Ramesh 500"
 */
export function parseSettleCommand(
  text: string
): { customerName: string; amount: number } | null {
  const match = text
    .trim()
    .match(/^(?:settle(?:\s+udhaar)?|jama|clear\s+udhaar)\s+(.+?)\s+(?:rs\.?\s*|₹\s*)?(\d+(?:\.\d{1,2})?)$/i);
  if (!match || !match[1] || !match[2]) return null;

  const amount = parseFloat(match[2]);
  if (!Number.isFinite(amount) || amount <= 0) return null;

  return {
    customerName: match[1].trim(),
    amount,
  };
}

/**
 * Applies a payment FIFO across a customer's oldest pending Udhaar bills.
 */
export async function settleCustomerUdhaar(params: {
  customerName: string;
  amount: number;
  ownerPhone: string;
  instance: string;
  tenantId?: string | null;
}): Promise<void> {
  const { customerName, amount, ownerPhone, instance, tenantId } = params;

  let custQuery = supabase
    .from('customers')
    .select('id, name, phone')
    .ilike('name', `%${customerName}%`);
  if (tenantId) {
    custQuery = custQuery.eq('tenant_id', tenantId);
  }
  const { data: matched } = await custQuery.limit(1).maybeSingle();

  if (!matched) {
    await evolution.sendTextMessage(
      instance,
      ownerPhone,
      `⚠️ No customer found matching "*${customerName}*".`
    );
    return;
  }

  const { data: pendingBills } = await supabase
    .from('bills')
    .select('id, bill_no, total_amount, paid_amount, created_at')
    .eq('customer_id', matched.id)
    .eq('payment_status', 'pending')
    .order('created_at', { ascending: true });

  if (!pendingBills || pendingBills.length === 0) {
    await evolution.sendTextMessage(
      instance,
      ownerPhone,
      `ℹ️ *${matched.name}* has no pending Udhaar bills to settle.`
    );
    return;
  }

  let remainingPayment = amount;
  const settledRefs: string[] = [];
  let totalOutstandingBefore = 0;

  for (const bill of pendingBills) {
    const total = Number(bill.total_amount || 0);
    const alreadyPaid = Number((bill as { paid_amount?: number }).paid_amount || 0);
    const owed = Math.max(0, total - alreadyPaid);
    totalOutstandingBefore += owed;

    if (remainingPayment <= 0 || owed <= 0) continue;

    if (remainingPayment >= owed) {
      await supabase
        .from('bills')
        .update({ payment_status: 'paid', paid_amount: total })
        .eq('id', bill.id);
      remainingPayment -= owed;
      settledRefs.push(`#${bill.bill_no} (Cleared)`);
    } else {
      await supabase
        .from('bills')
        .update({ paid_amount: alreadyPaid + remainingPayment })
        .eq('id', bill.id);
      settledRefs.push(`#${bill.bill_no} (Partial Rs. ${remainingPayment})`);
      remainingPayment = 0;
    }
  }

  const appliedAmount = amount - remainingPayment;
  const remainingDebt = Math.max(0, totalOutstandingBefore - appliedAmount);

  const ownerSummary =
    `✅ *Udhaar Payment Recorded*\n` +
    `👤 Customer: *${matched.name}*\n` +
    `💰 Received: *Rs. ${appliedAmount.toLocaleString('en-IN')}*\n` +
    `🧾 Applied to: ${settledRefs.join(', ')}\n` +
    `📌 Remaining Udhaar: *Rs. ${remainingDebt.toLocaleString('en-IN')}*` +
    (remainingPayment > 0 ? `\n_(Note: Rs. ${remainingPayment} exceeded total debt)_` : '');

  await evolution.sendTextMessage(instance, ownerPhone, ownerSummary);

  if (isValidDeliverablePhone(matched.phone)) {
    const cleanPhone = normalizePhoneNumber(matched.phone);
    const customerNotice =
      `🙏 *Payment Received*\n` +
      `Dear *${matched.name}*, we received your payment of *Rs. ${appliedAmount.toLocaleString('en-IN')}*.\n` +
      `Remaining Udhaar balance: *Rs. ${remainingDebt.toLocaleString('en-IN')}*. Thank you!`;
    await evolution.sendTextMessage(instance, cleanPhone, customerNotice).catch(() => undefined);
  }
}
