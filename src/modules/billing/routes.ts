import { FastifyInstance, FastifyPluginOptions, FastifyRequest, FastifyReply } from 'fastify';
import { EvolutionWebhookPayload } from '../../types/evolution.js';
import { offloadMediaToSupabase } from './bridge.js';
import { extractBillFromMedia } from './extractor.js';
import {
  createDraftAndPendingAction,
  sendConfirmationList,
  handleButtonConfirmation,
} from './state.js';
import { handleInboundTextMessage } from './text-handler.js';
import {
  verifyWebhookSecret,
  isGroupOrBroadcastJid,
  isAuthorizedOwner,
  extractSenderPhone,
} from '../../lib/security.js';
import { resolveTenantByInstance } from '../tenants/service.js';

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

  if (!isAuthorizedOwner(senderPhone, tenant.ownerPhone)) {
    log.info({ messageId, senderPhone, instance }, 'Ignoring inbound message from non-owner sender');
    return;
  }

  // 1. Check for interactive WhatsApp list or button reply events
  const msgAny = messageContent as Record<string, any>;
  const selectedActionId =
    messageContent.listResponseMessage?.singleSelectReply?.selectedRowId ||
    messageContent.listResponseMessage?.selectedRowId ||
    msgAny['list_response']?.singleSelectReply?.selectedRowId ||
    msgAny['listResponseMessage']?.singleSelectReply?.selectedRowId ||
    msgAny['interactiveResponseMessage']?.listReply?.id ||
    msgAny['interactiveResponseMessage']?.singleSelectReply?.selectedRowId ||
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

        log.info({ messageId, ownerPhone }, '💾 Persisting customer and draft pending action...');
        const { bill, pendingAction, customer } = await createDraftAndPendingAction({
          extractedBill,
          mediaUrl: media.storageUrl,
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
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log.error({ messageId, error: errMsg }, '❌ Failed to process multimodal billing message');
    }
    return;
  }

  // 3. Handle inbound text messages and commands
  const textContent = (
    messageContent.conversation || messageContent.extendedTextMessage?.text
  )?.trim();

  if (textContent) {
    await handleInboundTextMessage({
      messageId,
      textContent,
      senderPhone,
      ownerPhone,
      tenant,
      log,
    });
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

    if (!payload || !payload.data) {
      return reply.code(200).send({ status: 'ignored', reason: 'empty_payload' });
    }

    if (payload.data.key?.fromMe || isGroupOrBroadcastJid(payload.data.key?.remoteJid)) {
      return reply.code(200).send({ status: 'ignored', reason: 'from_me_or_group' });
    }

    const messageId = payload.data.key?.id || 'unknown';

    reply.code(200).send({
      status: 'received',
      messageId,
      timestamp: Date.now(),
    });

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
