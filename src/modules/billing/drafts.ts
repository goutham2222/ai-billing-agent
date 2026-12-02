import { supabase } from '../../lib/supabase.js';
import { env } from '../../config/env.js';
import { ExtractedBill } from './schemas.js';
import {
  CustomerCardInfo,
  DraftAndPendingResult,
  StoredBillData,
  resolveOrCreateCustomer,
  safeSendTextMessage,
} from './customer-resolver.js';
import { handleButtonConfirmation } from './confirmations.js';

/**
 * Persists a draft exclusively in `pending_actions` (superseding any prior active draft
 * for the owner) without writing to `bills` until confirmed.
 */
export async function createDraftAndPendingAction(params: {
  extractedBill: ExtractedBill;
  mediaUrl?: string;
  rawMessageId: string;
  ownerPhone: string;
  tenantId?: string | null;
}): Promise<DraftAndPendingResult> {
  const { extractedBill, mediaUrl, rawMessageId, ownerPhone, tenantId = null } = params;

  const customer = await resolveOrCreateCustomer({
    rawName: extractedBill.customer.name,
    rawPhone: extractedBill.customer.phone,
    tenantId,
  });

  const initialPaidAmount =
    extractedBill.paidAmount !== undefined
      ? Math.min(extractedBill.totalAmount, extractedBill.paidAmount)
      : extractedBill.paymentStatus === 'paid'
        ? extractedBill.totalAmount
        : 0;

  const last10Owner = ownerPhone ? ownerPhone.slice(-10) : '';
  if (last10Owner.length === 10) {
    await supabase
      .from('pending_actions')
      .update({ status: 'superseded' })
      .eq('status', 'awaiting_confirmation')
      .ilike('owner_phone', `%${last10Owner}`);
  } else if (ownerPhone) {
    await supabase
      .from('pending_actions')
      .update({ status: 'superseded' })
      .eq('status', 'awaiting_confirmation')
      .eq('owner_phone', ownerPhone);
  }

  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const billData: StoredBillData = {
    bill_id: '',
    customer_id: customer.id,
    customer_name: customer.name,
    customer_phone: customer.phone,
    customer_language: customer.preferredLanguage || 'English',
    customer_tier: customer.tier,
    outstanding_debt: customer.outstandingDebt,
    total_amount: extractedBill.totalAmount,
    paid_amount: initialPaidAmount,
    items: extractedBill.items,
    payment_status: extractedBill.paymentStatus,
    image_url: mediaUrl || null,
    raw_message_id: rawMessageId,
    raw_transcription: extractedBill.rawTranscriptionOrOcr,
    expires_at: expiresAt,
  };

  const { data: pendingAction, error: actionErr } = await supabase
    .from('pending_actions')
    .insert({
      whatsapp_message_id: rawMessageId,
      tenant_id: tenantId,
      bill_data: billData,
      owner_phone: ownerPhone,
      status: 'awaiting_confirmation',
    })
    .select('whatsapp_message_id, status, owner_phone')
    .single();

  if (actionErr || !pendingAction) {
    throw new Error(`Failed to insert pending action: ${actionErr?.message || 'Unknown error'}`);
  }

  return {
    customer,
    bill: {
      id: '',
      customer_id: customer.id,
      total_amount: extractedBill.totalAmount,
      payment_status: extractedBill.paymentStatus,
      items: extractedBill.items,
      image_url: mediaUrl || null,
    },
    pendingAction,
  };
}

/**
 * Formats and sends either a 2-step disambiguation prompt (when multiple customers match)
 * or the draft confirmation card (`1`/`2`/`3`/`1n`/`2n`) to the store owner.
 */
export async function sendConfirmationList(params: {
  ownerPhone: string;
  bill: { id: string; bill_no?: number; total_amount: number };
  pendingActionId: string;
  extractedBill: ExtractedBill;
  customerInfo?: CustomerCardInfo;
  instance?: string;
}): Promise<unknown> {
  const {
    ownerPhone,
    bill,
    pendingActionId: _pendingActionId,
    extractedBill,
    customerInfo,
    instance = env.BILLING_INSTANCE_NAME,
  } = params;
  const customerName = customerInfo?.name || extractedBill.customer.name?.trim() || 'Walk-in Customer';
  const tier =
    customerInfo?.tier ||
    (extractedBill.customer.name && extractedBill.customer.name.toLowerCase() !== 'walk-in customer'
      ? 'existing'
      : 'walkin');
  const outstandingDebt = customerInfo?.outstandingDebt ?? 0;

  let customerLine = `👤 *Customer:* ${customerName}`;
  if (tier === 'existing') {
    customerLine = `👤 *Customer:* ${customerName} (Existing — Outstanding Udhaar: Rs. ${outstandingDebt})`;
  } else if (tier === 'new') {
    customerLine = `👤 *Customer:* ${customerName} [New Customer Onboarded]`;
  } else if (tier === 'walkin') {
    customerLine = `👤 *Customer:* Walk-in Customer (Anonymous)`;
  }

  const itemsText =
    extractedBill.items.length > 0
      ? extractedBill.items
          .map((it) => {
            const qty = it.quantity ? `${it.quantity}${it.unit ? ` ${it.unit}` : ''}` : '';
            const linePrice = it.totalPrice ? ` - ₹${it.totalPrice}` : '';
            return `  • ${it.name}${qty ? ` (${qty})` : ''}${linePrice}`;
          })
          .join('\n')
      : '  • No itemized lines detected';

  const statusLabel =
    extractedBill.paymentStatus === 'paid' ? '✅ Paid (Settled)' : '⏳ Udhaar / Pending';
  const amountWarning =
    extractedBill.totalAmount === 0
      ? '\n⚠️ *Warning:* Total is ₹0 / missing - please price this bill.\n'
      : '';
  const billNumberText = bill.bill_no ? ` #${bill.bill_no}` : '';

  const partialPaidLine =
    extractedBill.paidAmount &&
    extractedBill.paidAmount > 0 &&
    extractedBill.paidAmount < extractedBill.totalAmount
      ? `💵 *Paid Now:* ₹${extractedBill.paidAmount} | *Balance:* ₹${extractedBill.totalAmount - extractedBill.paidAmount}`
      : '';

  if (customerInfo?.ambiguousMatches && customerInfo.ambiguousMatches.length > 1) {
    const matchesText = customerInfo.ambiguousMatches
      .map((m) => `• ${m.name} (${m.phone})`)
      .join('\n');
    const disambiguateText = [
      `⚠️ *Multiple customers named "${customerName}" found:*`,
      matchesText,
      '',
      `🛒 *Draft Total:* ₹${extractedBill.totalAmount}`,
      itemsText,
      '',
      `👉 Reply with *customer ${customerName} <phone>* to pick the exact person first.`,
    ].join('\n');

    await safeSendTextMessage(ownerPhone, disambiguateText, instance);
    return { success: true };
  }

  const title = `📝 Confirm Bill for ${customerName}${billNumberText}`;
  const description = [
    customerLine,
    `🛒 *Items:*`,
    itemsText,
    amountWarning,
    `💰 *Total Amount:* ₹${extractedBill.totalAmount}`,
    partialPaidLine,
    `📌 *Detected Status:* ${statusLabel}`,
  ]
    .filter((line) => line !== '')
    .join('\n');

  const replyLines =
    tier === 'walkin'
      ? [
          '👉 *Reply with:*',
          '• *1* (or *paid* / *1n* silent) ➔ Confirm Paid',
          '• *3* (or *cancel* / *discard*) ➔ Discard Draft',
          '_Tip: Udhaar is disabled for Walk-in Customers._',
        ]
      : [
          '👉 *Reply with:*',
          '• *1* (or *paid* / *settled* / *jama*) ➔ Confirm Paid',
          '• *2* (or *udhaar* / *pending* / *baki*) ➔ Confirm Udhaar',
          '• *3* (or *cancel* / *reject* / *discard*) ➔ Discard Draft',
          '_(Reply *1n* or *2n* to save without generating/sending PDF)_',
        ];

  const cardText = [`*${title}*`, '', description, '', ...replyLines].join('\n');
  await safeSendTextMessage(ownerPhone, cardText, instance);
  return { success: true };
}

export const sendConfirmationPrompt = sendConfirmationList;
export const sendConfirmationButtons = sendConfirmationList;

/**
 * Attaches or updates the customer on the currently active awaiting_confirmation draft
 * (e.g. "customer Ramesh 9876543210") and re-sends the updated confirmation card.
 */
export async function attachCustomerToActiveDraft(params: {
  rawCustomerInput: string;
  ownerPhone: string;
  instance: string;
  tenantId?: string | null;
}): Promise<boolean> {
  const { rawCustomerInput, ownerPhone, instance, tenantId = null } = params;

  let pendingQuery = supabase
    .from('pending_actions')
    .select('*')
    .eq('status', 'awaiting_confirmation');
  if (tenantId) {
    pendingQuery = pendingQuery.eq('tenant_id', tenantId);
  }
  const { data: latestPending } = await pendingQuery
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!latestPending) {
    await safeSendTextMessage(ownerPhone, 'No pending bill awaiting confirmation.', instance);
    return true;
  }

  const phoneMatch = rawCustomerInput.match(/(\+?\d[\d\s-]{8,14}\d)/);
  const rawPhone = phoneMatch ? phoneMatch[1] : undefined;
  const rawName = (phoneMatch ? rawCustomerInput.replace(phoneMatch[0], '') : rawCustomerInput).trim();

  if (!rawName && !rawPhone) {
    await safeSendTextMessage(
      ownerPhone,
      '⚠️ Please specify a customer name or phone (e.g. "customer Ramesh 9876543210").',
      instance
    );
    return true;
  }

  const customer = await resolveOrCreateCustomer({ rawName, rawPhone, tenantId });
  const billData = (latestPending.bill_data as StoredBillData) || {};
  if (billData.bill_id) {
    await supabase.from('bills').update({ customer_id: customer.id }).eq('id', billData.bill_id);
  }

  const updatedBillData: StoredBillData = {
    ...billData,
    customer_id: customer.id,
    customer_name: customer.name,
    customer_phone: customer.phone,
    customer_tier: customer.tier,
    outstanding_debt: customer.outstandingDebt,
  };

  await supabase
    .from('pending_actions')
    .update({ bill_data: updatedBillData })
    .eq('whatsapp_message_id', latestPending.whatsapp_message_id);

  const items = Array.isArray(billData.items) ? (billData.items as ExtractedBill['items']) : [];
  await sendConfirmationList({
    ownerPhone,
    bill: {
      id: billData.bill_id,
      bill_no: billData.bill_no,
      total_amount: billData.total_amount ?? 0,
    },
    pendingActionId: latestPending.whatsapp_message_id,
    extractedBill: {
      customer: { name: customer.name, phone: customer.phone },
      items,
      totalAmount: billData.total_amount ?? 0,
      paidAmount: billData.paid_amount,
      paymentStatus: billData.payment_status || 'pending',
      detectedLanguage: 'en',
      rawTranscriptionOrOcr: billData.raw_transcription || '',
    },
    customerInfo: customer,
    instance,
  });

  return true;
}

/**
 * Checks whether an owner reply is a nightly batch draft command
 * (e.g. "confirm all", "discard all", or "D1 1n, D2 2, D3 3").
 */
export function isBatchDraftCommand(rawText: string): boolean {
  const text = rawText.trim();
  if (/^(?:confirm\s+all|discard\s+all|cancel\s+all)$/i.test(text)) {
    return true;
  }
  return /^(?:D\d+\s+(?:1n|2n|1|2|3|paid|udhaar|pending|cancel|reject|discard)(?:[\s,;]+|$))+$/i.test(
    text
  );
}

/**
 * Resolves unconfirmed/superseded pending_actions drafts in batch
 * ("confirm all" silently, "discard all", or per-item "D1 1n, D2 2n, D3 3").
 */
export async function resolveBatchPendingDrafts(params: {
  text: string;
  ownerPhone: string;
  instance: string;
  tenantId?: string | null;
  storeName?: string;
}): Promise<boolean> {
  const { text, ownerPhone, instance, tenantId = null, storeName } = params;
  const trimmed = text.trim();

  let draftQuery = supabase
    .from('pending_actions')
    .select('whatsapp_message_id, status, bill_data')
    .in('status', ['awaiting_confirmation', 'superseded'])
    .order('created_at', { ascending: true })
    .limit(10);
  if (tenantId) {
    draftQuery = draftQuery.eq('tenant_id', tenantId);
  }
  const { data: rawDrafts } = await draftQuery;

  const drafts = (rawDrafts || []).filter((row) => {
    const bd = (row.bill_data as { total_amount?: number } | null) || {};
    return Number(bd.total_amount || 0) > 0;
  });

  if (drafts.length === 0) {
    await safeSendTextMessage(ownerPhone, 'ℹ️ No unconfirmed drafts found.', instance);
    return true;
  }

  const results: string[] = [];

  const applyChoice = async (
    idx: number,
    action: 'paid' | 'pending' | 'reject',
    skipPdf: boolean
  ): Promise<void> => {
    const row = drafts[idx];
    if (!row) {
      results.push(`D${idx + 1}: not found`);
      return;
    }
    const bd = (row.bill_data as StoredBillData) || {};
    const isWalkin =
      bd.customer_tier === 'walkin' ||
      (bd.customer_name || '').toLowerCase() === 'walk-in customer';
    const effectiveAction = action === 'pending' && isWalkin ? 'paid' : action;

    if (row.status === 'superseded') {
      await supabase
        .from('pending_actions')
        .update({ status: 'awaiting_confirmation' })
        .eq('whatsapp_message_id', row.whatsapp_message_id);
    }

    const res = await handleButtonConfirmation({
      selectedButtonId: `action_${effectiveAction}_${row.whatsapp_message_id}`,
      senderPhone: ownerPhone,
      instance,
      storeName,
      skipCustomerDispatch: skipPdf,
      silentOwnerAck: true,
    });
    const label =
      effectiveAction === 'paid'
        ? skipPdf
          ? 'Paid (no PDF)'
          : 'Paid'
        : effectiveAction === 'pending'
          ? skipPdf
            ? 'Udhaar (no PDF)'
            : 'Udhaar'
          : 'Discarded';
    results.push(
      `• *D${idx + 1}* (${bd.customer_name || 'Walk-in'} ₹${bd.total_amount ?? 0}): ${res.success ? label : 'Failed'}`
    );
  };

  if (/^confirm\s+all$/i.test(trimmed)) {
    for (let i = 0; i < drafts.length; i++) {
      const bd = (drafts[i]?.bill_data as StoredBillData | undefined) || ({} as StoredBillData);
      const detected: 'paid' | 'pending' = bd.payment_status === 'paid' ? 'paid' : 'pending';
      await applyChoice(i, detected, true);
    }
  } else if (/^(?:discard|cancel)\s+all$/i.test(trimmed)) {
    for (let i = 0; i < drafts.length; i++) {
      await applyChoice(i, 'reject', true);
    }
  } else {
    const pairRegex = /D(\d+)\s+(1n|2n|1|2|3|paid|udhaar|pending|cancel|reject|discard)/gi;
    let match: RegExpExecArray | null;
    while ((match = pairRegex.exec(trimmed)) !== null) {
      const draftIdx = parseInt(match[1] || '0', 10) - 1;
      const token = (match[2] || '').toLowerCase();
      const skipPdf = token === '1n' || token === '2n';
      const action: 'paid' | 'pending' | 'reject' =
        token === '1' || token === '1n' || token === 'paid'
          ? 'paid'
          : token === '2' || token === '2n' || token === 'udhaar' || token === 'pending'
            ? 'pending'
            : 'reject';
      await applyChoice(draftIdx, action, skipPdf);
    }
  }

  await safeSendTextMessage(ownerPhone, `✅ *Batch Draft Update:*\n${results.join('\n')}`, instance);
  return true;
}
