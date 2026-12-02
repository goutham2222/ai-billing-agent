import type { FastifyInstance } from 'fastify';
import { supabase } from '../../lib/supabase.js';
import { evolution } from '../../lib/evolution.js';
import { isAuthorizedOwner } from '../../lib/security.js';
import { extractBillFromMedia } from './extractor.js';
import {
  attachCustomerToActiveDraft,
  createDraftAndPendingAction,
  handleButtonConfirmation,
  isBatchDraftCommand,
  resolveBatchPendingDrafts,
  sendConfirmationList,
} from './state.js';
import { parseSettleCommand, settleCustomerUdhaar } from './settlement.js';
import { parseSendBillCommand, resendSavedBillToPhone } from '../invoicing/resender.js';
import { parseSetLanguageCommand, updateCustomerLanguage } from '../invoicing/languages.js';
import { sendDailyClosingSummary } from '../invoicing/daily-summary.js';
import { handleCustomerReminder } from '../invoicing/reminders.js';
import { cleanManagerQuery, isManagerQuery, isReminderCommand } from '../routing/classifier.js';
import { executeManagerQuery } from '../manager/routes.js';
import type { TenantContext } from '../tenants/service.js';

const SILENT_PAID_TOKENS = new Set([
  '1n',
  '1nobill',
  'paidnobill',
  '1 n',
  '1 no bill',
  'paid no bill',
]);

const PAID_TOKENS = new Set([
  ...SILENT_PAID_TOKENS,
  '1',
  '1paid',
  'paid',
  'settled',
  'jama',
  '1 paid',
  'confirm paid',
]);

const SILENT_PENDING_TOKENS = new Set([
  '2n',
  '2nobill',
  'udhaarnobill',
  '2 n',
  '2 no bill',
  'udhaar no bill',
]);

const PENDING_TOKENS = new Set([
  ...SILENT_PENDING_TOKENS,
  '2',
  '2udhaar',
  'udhaar',
  'pending',
  'baki',
  'baaki',
  '2 udhaar',
  'confirm udhaar',
]);

const CANCEL_TOKENS = new Set(['3', '3cancel', 'cancel', 'reject', 'discard', '3 cancel', 'cancel draft']);

/**
 * Resolves the single most recent awaiting_confirmation draft for an owner,
 * or returns a 60s duplicate-confirmation / no-pending notice.
 */
async function resolvePendingBillAction(
  ownerPhone: string,
  choice: 'paid' | 'pending' | 'reject',
  instance: string,
  tenantId?: string | null,
  storeName?: string,
  skipCustomerDispatch = false
): Promise<boolean> {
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

  if (latestPending) {
    await handleButtonConfirmation({
      selectedButtonId: `action_${choice}_${latestPending.whatsapp_message_id}`,
      senderPhone: ownerPhone,
      instance,
      storeName,
      skipCustomerDispatch,
    });
    return true;
  }

  let resolvedQuery = supabase
    .from('pending_actions')
    .select('*')
    .in('status', ['completed', 'cancelled']);
  if (tenantId) {
    resolvedQuery = resolvedQuery.eq('tenant_id', tenantId);
  }
  const { data: latestResolved } = await resolvedQuery
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (latestResolved) {
    const billData = (latestResolved.bill_data as Record<string, any>) || {};
    const resolvedTimestamp = billData.resolved_at
      ? new Date(billData.resolved_at).getTime()
      : new Date(latestResolved.created_at).getTime();
    if ((Date.now() - resolvedTimestamp) / 1000 <= 60) {
      await evolution
        .sendTextMessage(instance, ownerPhone, '⚠️ This bill has already been confirmed and finalized.')
        .catch(() => {});
      return true;
    }
  }

  await evolution
    .sendTextMessage(instance, ownerPhone, 'No pending bill awaiting confirmation.')
    .catch(() => {});
  return true;
}

/**
 * Routes and executes all inbound text commands (shorthand confirmations, batch drafts,
 * customer attachment, settlements, reminders, analytics queries, and Gemini bill extraction).
 */
export async function handleInboundTextMessage(params: {
  messageId: string;
  textContent: string;
  senderPhone: string;
  ownerPhone: string;
  tenant: TenantContext;
  log: FastifyInstance['log'];
}): Promise<void> {
  const { messageId, textContent, senderPhone, ownerPhone, tenant, log } = params;
  log.info({ messageId, textContent }, '📝 Received text billing message');

  const lowerText = textContent.toLowerCase();
  const cleanText = lowerText.replace(/[^a-z0-9]/g, '');

  const isSilentPaid = SILENT_PAID_TOKENS.has(lowerText) || SILENT_PAID_TOKENS.has(cleanText);
  const isPaid = isSilentPaid || PAID_TOKENS.has(lowerText) || PAID_TOKENS.has(cleanText);
  const isSilentPending =
    SILENT_PENDING_TOKENS.has(lowerText) || SILENT_PENDING_TOKENS.has(cleanText);
  const isPending =
    isSilentPending || PENDING_TOKENS.has(lowerText) || PENDING_TOKENS.has(cleanText);
  const isCancel = CANCEL_TOKENS.has(lowerText) || CANCEL_TOKENS.has(cleanText);

  if (isPaid || isPending || isCancel) {
    const choice = isPaid ? 'paid' : isPending ? 'pending' : 'reject';
    const skipCustomerDispatch = isSilentPaid || isSilentPending;
    log.info(
      { messageId, choice, skipCustomerDispatch, senderPhone },
      '🔘 Resolving pending bill action via text shorthand'
    );
    const resolved = await resolvePendingBillAction(
      ownerPhone,
      choice,
      tenant.instanceName,
      tenant.id,
      tenant.storeName,
      skipCustomerDispatch
    );
    if (resolved) return;
  }

  if (isBatchDraftCommand(textContent)) {
    log.info({ messageId, senderPhone, textContent }, '📋 Resolving batch unconfirmed drafts');
    await resolveBatchPendingDrafts({
      text: textContent,
      ownerPhone,
      instance: tenant.instanceName,
      tenantId: tenant.id,
      storeName: tenant.storeName,
    });
    return;
  }

  const attachMatch = textContent.match(/^(?:customer|assign)\s+(.+)$/i);
  if (attachMatch?.[1]) {
    log.info({ messageId, senderPhone, textContent }, '👤 Attaching customer to active draft');
    await attachCustomerToActiveDraft({
      rawCustomerInput: attachMatch[1],
      ownerPhone,
      instance: tenant.instanceName,
      tenantId: tenant.id,
    });
    return;
  }

  const sendBillCmd = parseSendBillCommand(textContent);
  if (sendBillCmd) {
    log.info({ messageId, ...sendBillCmd }, '📤 Dispatching saved bill PDF to customer');
    await resendSavedBillToPhone({
      billNo: sendBillCmd.billNo,
      targetPhone: sendBillCmd.targetPhone,
      ownerPhone,
      instance: tenant.instanceName,
      tenantId: tenant.id,
      storeName: tenant.storeName,
    });
    return;
  }

  const settleCmd = parseSettleCommand(textContent);
  if (settleCmd) {
    log.info({ messageId, ...settleCmd }, '💸 Settling customer Udhaar FIFO');
    await settleCustomerUdhaar({
      customerName: settleCmd.customerName,
      amount: settleCmd.amount,
      ownerPhone,
      instance: tenant.instanceName,
      tenantId: tenant.id,
    });
    return;
  }

  const setLangCmd = parseSetLanguageCommand(textContent);
  if (setLangCmd) {
    log.info(
      { messageId, customer: setLangCmd.customerName, language: setLangCmd.language.canonical },
      '🌐 Updating customer language'
    );
    await updateCustomerLanguage({
      customerName: setLangCmd.customerName,
      language: setLangCmd.language,
      ownerPhone,
      instance: tenant.instanceName,
      tenantId: tenant.id,
    });
    return;
  }

  if (/^(?:daily\s+summary|closing\s+(?:report|summary)|eod\s+summary)$/i.test(textContent)) {
    log.info({ messageId, instance: tenant.instanceName }, '📊 Generating on-demand daily closing summary');
    await sendDailyClosingSummary({
      tenantId: tenant.id,
      storeName: tenant.storeName,
      instanceName: tenant.instanceName,
      ownerPhone,
    });
    return;
  }

  if (isReminderCommand(textContent)) {
    log.info({ messageId, senderPhone, textContent }, '🔔 Detected customer payment reminder command');
    if (!isAuthorizedOwner(senderPhone, tenant.ownerPhone)) {
      log.warn({ messageId, senderPhone }, '⛔ Unauthorized reminder attempt on primary webhook');
      await evolution
        .sendTextMessage(
          tenant.instanceName,
          senderPhone,
          '⛔ *Access Denied*\nPayment reminder commands are restricted to the authorized store owner.'
        )
        .catch(() => {});
      return;
    }
    await handleCustomerReminder({
      rawCommand: textContent,
      ownerPhone: senderPhone,
      instance: tenant.instanceName,
      tenantId: tenant.id,
    });
    return;
  }

  if (isManagerQuery(textContent)) {
    log.info({ messageId, senderPhone, textContent }, '🧠 Classified message as Manager query on unified bot account');
    if (!isAuthorizedOwner(senderPhone, tenant.ownerPhone)) {
      log.warn({ messageId, senderPhone }, '⛔ Unauthorized manager query attempt on primary webhook');
      await evolution
        .sendTextMessage(
          tenant.instanceName,
          senderPhone,
          '⛔ *Access Denied*\nManager analytical queries are strictly restricted to the authorized store owner.'
        )
        .catch(() => {});
      return;
    }
    await executeManagerQuery({
      question: cleanManagerQuery(textContent),
      senderPhone,
      instance: tenant.instanceName,
      tenantId: tenant.id,
      log,
    });
    return;
  }

  try {
    log.info({ messageId }, '🧠 Starting Gemini text bill extraction...');
    const extractedBill = await extractBillFromMedia({
      text: textContent,
      mimeType: 'text/plain',
    });

    log.info(
      {
        messageId,
        customer: extractedBill.customer,
        totalAmount: extractedBill.totalAmount,
        paymentStatus: extractedBill.paymentStatus,
        detectedLanguage: extractedBill.detectedLanguage,
        itemsCount: extractedBill.items.length,
      },
      '🎉 Bill successfully extracted from text'
    );

    log.info({ messageId, ownerPhone }, '💾 Persisting customer and draft pending action...');
    const { bill, pendingAction, customer } = await createDraftAndPendingAction({
      extractedBill,
      rawMessageId: messageId,
      ownerPhone,
      tenantId: tenant.id,
    });

    if (ownerPhone) {
      log.info({ messageId, ownerPhone, billId: bill.id }, '📤 Sending WhatsApp confirmation list to owner...');
      await sendConfirmationList({
        ownerPhone,
        bill,
        pendingActionId: pendingAction.whatsapp_message_id,
        extractedBill,
        customerInfo: customer,
        instance: tenant.instanceName,
      });
      log.info({ messageId, ownerPhone }, '✅ Confirmation list successfully dispatched');
    }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log.error({ messageId, error: errMsg }, '❌ Failed to process text billing message');
  }
}
