import { FastifyInstance, FastifyPluginOptions, FastifyRequest, FastifyReply } from 'fastify';
import { EvolutionWebhookPayload } from '../../types/evolution.js';
import { offloadMediaToSupabase } from './bridge.js';
import { extractBillFromMedia } from './extractor.js';
import {
  createDraftAndPendingAction,
  sendConfirmationList,
  handleButtonConfirmation,
  attachCustomerToActiveDraft,
  isBatchDraftCommand,
  resolveBatchPendingDrafts,
} from './state.js';
import { parseSendBillCommand, resendSavedBillToPhone } from '../invoicing/resender.js';
import { parseSettleCommand, settleCustomerUdhaar } from './settlement.js';
import { parseSetLanguageCommand, updateCustomerLanguage } from '../invoicing/languages.js';
import { sendDailyClosingSummary } from '../invoicing/daily-summary.js';
import { supabase } from '../../lib/supabase.js';
import { evolution } from '../../lib/evolution.js';
import {
  isManagerQuery,
  cleanManagerQuery,
  isReminderCommand,
} from '../routing/classifier.js';
import { executeManagerQuery } from '../manager/routes.js';
import { handleCustomerReminder } from '../invoicing/reminders.js';
import {
  verifyWebhookSecret,
  isGroupOrBroadcastJid,
  isAuthorizedOwner,
  extractSenderPhone,
} from '../../lib/security.js';
import { resolveTenantByInstance } from '../tenants/service.js';

/**
 * Resolves the most recent pending bill action for an owner given a confirmed choice.
 * Validates that an action is currently awaiting confirmation.
 * If no active action is awaiting confirmation:
 *   - Checks if the last resolved action was completed within the last 60 seconds:
 *     if so, returns "⚠️ This bill has already been confirmed and finalized."
 *   - Otherwise returns "No pending bill awaiting confirmation."
 */
async function resolvePendingBillAction(
  ownerPhone: string,
  choice: 'paid' | 'pending' | 'reject',
  instance: string,
  tenantId?: string | null,
  storeName?: string,
  skipCustomerDispatch = false
): Promise<boolean> {
  // 1. Look up the single most recent record in pending_actions that has status = 'awaiting_confirmation'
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

  // 2. If no action has status = 'awaiting_confirmation', check the last resolved action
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
    const elapsedSeconds = (Date.now() - resolvedTimestamp) / 1000;

    if (elapsedSeconds <= 60) {
      try {
        await evolution.sendTextMessage(
          instance,
          ownerPhone,
          '⚠️ This bill has already been confirmed and finalized.'
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[State Engine] Failed to dispatch already-finalized notice to ${ownerPhone}: ${msg}`);
      }
      return true;
    }
  }

  // 3. If no pending action and not recently finalized, return "No pending bill awaiting confirmation."
  try {
    await evolution.sendTextMessage(
      instance,
      ownerPhone,
      'No pending bill awaiting confirmation.'
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[State Engine] Failed to dispatch no-pending notice to ${ownerPhone}: ${msg}`);
  }
  return true;
}

/**
 * Background pipeline to process billing messages asynchronously
 * without delaying the webhook HTTP response.
 */
async function processInboundBillingMessage(
  payload: EvolutionWebhookPayload,
  log: FastifyInstance['log']
): Promise<void> {
  const { event, instance, data } = payload;
  const messageId = data?.key?.id || `msg-${Date.now()}`;
  const sender = data?.key?.remoteJid;
  const messageContent = data?.message;

  log.info({ event, instance, messageId, sender }, '🔄 Processing billing webhook payload in background');

  if (!messageContent) {
    log.debug({ messageId }, 'No message content found, skipping');
    return;
  }

  const tenant = await resolveTenantByInstance(instance);
  if (!tenant) {
    log.warn({ messageId, instance }, 'Ignoring webhook from unregistered Evolution instance');
    return;
  }

  const extractedPhone = extractSenderPhone(data?.key);
  const senderPhone = extractedPhone || tenant.ownerPhone;
  const ownerPhone = tenant.ownerPhone || senderPhone;

  // Authorization check: only the authorized store owner can create/confirm bills or run commands
  if (!isAuthorizedOwner(senderPhone, tenant.ownerPhone)) {
    log.info({ messageId, senderPhone, instance }, 'Ignoring inbound message from non-owner sender');
    return;
  }

  // 1. Check for interactive WhatsApp list or button reply events
  const msgAny = messageContent as Record<string, any>;
  const selectedActionId =
    // List response (singleSelectReply)
    messageContent.listResponseMessage?.singleSelectReply?.selectedRowId ||
    messageContent.listResponseMessage?.selectedRowId ||
    msgAny['list_response']?.singleSelectReply?.selectedRowId ||
    msgAny['listResponseMessage']?.singleSelectReply?.selectedRowId ||
    msgAny['interactiveResponseMessage']?.listReply?.id ||
    msgAny['interactiveResponseMessage']?.singleSelectReply?.selectedRowId ||
    // Buttons response
    messageContent.buttonsResponseMessage?.selectedButtonId ||
    messageContent.templateButtonReplyMessage?.selectedId ||
    msgAny['buttons_response']?.selectedButtonId ||
    msgAny['interactiveResponseMessage']?.buttonReply?.id;

  if (typeof selectedActionId === 'string' && selectedActionId.startsWith('action_')) {
    log.info({ messageId, selectedActionId, senderPhone }, '🔘 Received interactive list/button selection, resolving state...');
    try {
      const result = await handleButtonConfirmation({
        selectedButtonId: selectedActionId,
        senderPhone: ownerPhone,
        instance: tenant.instanceName,
        storeName: tenant.storeName,
      });
      log.info({ messageId, result }, '✅ Action confirmation resolved successfully');
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log.error({ messageId, error: errMsg }, '❌ Failed to resolve action confirmation');
    }
    return;
  }

  // 2. Offload binary media to Supabase Storage if message is an image, audio, or document
  if (
    messageContent.imageMessage ||
    messageContent.audioMessage ||
    messageContent.documentMessage
  ) {
    try {
      log.info({ messageId, instance }, '⏳ Initiating media offload to Supabase Storage...');
      const media = await offloadMediaToSupabase(instance, data);

      if (media) {
        log.info(
          {
            messageId,
            mediaType: media.mediaType,
            mimeType: media.mimeType,
            storagePath: media.storagePath,
            storageUrl: media.storageUrl,
            sizeBytes: media.buffer.length,
          },
          '✅ Media successfully persisted to Supabase Storage'
        );

        // Stage 2: Multimodal Gemini extraction
        log.info({ messageId }, '🧠 Starting Gemini multimodal bill extraction...');
        const extractedBill = await extractBillFromMedia({
          buffer: media.buffer,
          mimeType: media.mimeType,
          text: messageContent.imageMessage?.caption,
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
          '🎉 Bill successfully extracted from media'
        );

        // Stage 3: Persist draft bill & pending_action in Supabase
        log.info({ messageId, ownerPhone }, '💾 Persisting customer, draft bill, and pending action...');
        const { bill, pendingAction, customer } = await createDraftAndPendingAction({
          extractedBill,
          mediaUrl: media.storageUrl,
          rawMessageId: messageId,
          ownerPhone,
          tenantId: tenant.id,
        });

        // Stage 3: Send confirmation list to store owner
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
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log.error({ messageId, error: errMsg }, '❌ Failed to process multimodal billing message');
    }
  } else if (messageContent.conversation || messageContent.extendedTextMessage?.text) {
    const textContent = (
      messageContent.conversation || messageContent.extendedTextMessage?.text
    )?.trim();

    if (!textContent) return;

    log.info({ messageId, textContent }, '📝 Received text billing message');

    // Check if the text is a shorthand reply to a pending confirmation (e.g. "1", "2", "3", "paid", "udhaar", "cancel")
    const lowerText = textContent.toLowerCase();
    const cleanText = lowerText.replace(/[^a-z0-9]/g, '');

    const isSilentPaid =
      cleanText === '1n' ||
      cleanText === '1nobill' ||
      cleanText === 'paidnobill' ||
      lowerText === '1 n' ||
      lowerText === '1 no bill' ||
      lowerText === 'paid no bill';

    const isPaid =
      isSilentPaid ||
      lowerText === '1' ||
      cleanText === '1' ||
      cleanText === '1paid' ||
      lowerText === 'paid' ||
      cleanText === 'paid' ||
      lowerText === 'settled' ||
      cleanText === 'settled' ||
      lowerText === 'jama' ||
      cleanText === 'jama' ||
      lowerText === '1 paid' ||
      lowerText === 'confirm paid';

    const isSilentPending =
      cleanText === '2n' ||
      cleanText === '2nobill' ||
      cleanText === 'udhaarnobill' ||
      lowerText === '2 n' ||
      lowerText === '2 no bill' ||
      lowerText === 'udhaar no bill';

    const isPending =
      isSilentPending ||
      lowerText === '2' ||
      cleanText === '2' ||
      cleanText === '2udhaar' ||
      lowerText === 'udhaar' ||
      cleanText === 'udhaar' ||
      lowerText === 'pending' ||
      cleanText === 'pending' ||
      lowerText === 'baki' ||
      cleanText === 'baki' ||
      lowerText === 'baaki' ||
      cleanText === 'baaki' ||
      lowerText === '2 udhaar' ||
      lowerText === 'confirm udhaar';

    const isCancel =
      lowerText === '3' ||
      cleanText === '3' ||
      cleanText === '3cancel' ||
      lowerText === 'cancel' ||
      cleanText === 'cancel' ||
      lowerText === 'reject' ||
      cleanText === 'reject' ||
      lowerText === 'discard' ||
      cleanText === 'discard' ||
      lowerText === '3 cancel' ||
      lowerText === 'cancel draft';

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

    // Check if the text is a nightly batch draft command (e.g. "confirm all", "discard all", "D1 1n, D2 2n")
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

    // Check if the text attaches a customer to the active draft (e.g. "customer Ramesh 9876543210")
    const attachMatch = textContent.match(/^(?:customer|assign)\s+(.+)$/i);
    if (attachMatch && attachMatch[1]) {
      log.info({ messageId, senderPhone, textContent }, '👤 Attaching customer to active draft');
      await attachCustomerToActiveDraft({
        rawCustomerInput: attachMatch[1],
        ownerPhone,
        instance: tenant.instanceName,
        tenantId: tenant.id,
      });
      return;
    }

    // Check if the text is a command to send an already-saved bill (e.g. "send bill #8 to 9876543210")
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

    // Check if the text settles pending Udhaar (e.g. "settle Ramesh 500")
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

    // Check if the text updates a customer's preferred language (e.g. "set language Ramesh Telugu")
    const setLangCmd = parseSetLanguageCommand(textContent);
    if (setLangCmd) {
      log.info({ messageId, customer: setLangCmd.customerName, language: setLangCmd.language.canonical }, '🌐 Updating customer language');
      await updateCustomerLanguage({
        customerName: setLangCmd.customerName,
        language: setLangCmd.language,
        ownerPhone,
        instance: tenant.instanceName,
        tenantId: tenant.id,
      });
      return;
    }

    // Check if the text requests an on-demand daily closing summary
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

    // Check if the text is a Customer Payment Reminder command (e.g. "remind Ramesh", "send reminder to Suresh")
    if (isReminderCommand(textContent)) {
      log.info(
        { messageId, senderPhone, textContent },
        '🔔 Detected customer payment reminder command'
      );

      if (!isAuthorizedOwner(senderPhone, tenant.ownerPhone)) {
        log.warn(
          { messageId, senderPhone },
          '⛔ Unauthorized reminder attempt on primary webhook'
        );
        try {
          await evolution.sendTextMessage(
            tenant.instanceName,
            senderPhone,
            '⛔ *Access Denied*\nPayment reminder commands are restricted to the authorized store owner.'
          );
        } catch (err: unknown) {
          log.warn({ err }, 'Failed to send unauthorized notice');
        }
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

    // Intent Classification: Check if message is a Manager analytical query
    if (isManagerQuery(textContent)) {
      log.info(
        { messageId, senderPhone, textContent },
        '🧠 Classified message as Manager query on unified bot account'
      );

      // Authorization Check: Only allow if sender matches STORE_OWNER_PHONE
      if (!isAuthorizedOwner(senderPhone, tenant.ownerPhone)) {
        log.warn(
          { messageId, senderPhone },
          '⛔ Unauthorized manager query attempt on primary webhook'
        );
        try {
          await evolution.sendTextMessage(
            tenant.instanceName,
            senderPhone,
            '⛔ *Access Denied*\nManager analytical queries are strictly restricted to the authorized store owner.'
          );
        } catch (err: unknown) {
          log.warn({ err }, 'Failed to send unauthorized notice');
        }
        return;
      }

      const cleanQuery = cleanManagerQuery(textContent);
      await executeManagerQuery({
        question: cleanQuery,
        senderPhone,
        instance: tenant.instanceName,
        tenantId: tenant.id,
        log,
      });
      return;
    }

    try {
      // Stage 2: Text Gemini extraction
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

      // Stage 3: Persist draft bill & pending_action in Supabase
      log.info({ messageId, ownerPhone }, '💾 Persisting customer, draft bill, and pending action...');
      const { bill, pendingAction, customer } = await createDraftAndPendingAction({
        extractedBill,
        rawMessageId: messageId,
        ownerPhone,
        tenantId: tenant.id,
      });

      // Stage 3: Send confirmation list to store owner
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
}

export async function billingRoutes(
  fastify: FastifyInstance,
  _opts: FastifyPluginOptions
): Promise<void> {
  fastify.post('/webhook/billing', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!verifyWebhookSecret(request)) {
      fastify.log.warn({ ip: request.ip }, '⛔ Rejected webhook request: invalid or missing x-webhook-secret');
      return reply.code(401).send({ error: 'Unauthorized webhook request' });
    }

    const payload = request.body as EvolutionWebhookPayload;

    // Ignore missing payload or status check events
    if (!payload || !payload.data) {
      return reply.code(200).send({ status: 'ignored', reason: 'empty_payload' });
    }

    // Ignore messages sent by the bot itself (echo events) or group/broadcast chats
    if (payload.data.key?.fromMe || isGroupOrBroadcastJid(payload.data.key?.remoteJid)) {
      return reply.code(200).send({ status: 'ignored', reason: 'from_me_or_group' });
    }

    const messageId = payload.data.key?.id || 'unknown';

    // 1. Immediately acknowledge with HTTP 200 OK
    reply.code(200).send({
      status: 'received',
      messageId,
      timestamp: Date.now(),
    });

    // 2. Offload processing to background execution (non-blocking)
    setImmediate(() => {
      processInboundBillingMessage(payload, fastify.log).catch((err) => {
        fastify.log.error(
          { messageId, err: err instanceof Error ? err.message : String(err) },
          'Unhandled error in background billing pipeline'
        );
      });
    });
  });
}
