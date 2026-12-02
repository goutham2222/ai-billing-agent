import { supabase } from '../../lib/supabase.js';
import { evolution } from '../../lib/evolution.js';
import { env } from '../../config/env.js';
import { generateInvoicePdf, InvoiceItem } from '../invoicing/pdf-generator.js';
import { uploadInvoicePdfToStorage } from '../invoicing/storage.js';
import { resolveLanguagePack } from '../invoicing/languages.js';
import {
  StoredBillData,
  isValidDeliverablePhone,
  normalizePhoneNumber,
  safeSendTextMessage,
} from './customer-resolver.js';

/**
 * Asynchronously generates the PDF receipt, uploads it to Supabase Storage,
 * and sends it via WhatsApp document message to the customer.
 * Uses direct in-memory base64 encoding to bypass container-level HTTP fetch timeouts.
 */
export async function generateAndSendInvoice(params: {
  billId: string;
  billNo: number | string;
  customerName: string;
  customerPhone?: string;
  totalAmount: number;
  items: unknown;
  paymentStatus: 'paid' | 'pending';
  ownerPhone: string;
  instance?: string;
  storeName?: string;
  skipCustomerDispatch?: boolean;
  customerLanguage?: string;
}): Promise<void> {
  const {
    billId,
    billNo,
    customerName,
    customerPhone,
    totalAmount,
    items,
    paymentStatus,
    ownerPhone: _ownerPhone,
    instance = env.BILLING_INSTANCE_NAME,
    storeName,
    skipCustomerDispatch = false,
    customerLanguage,
  } = params;

  if (totalAmount <= 0) {
    console.info(`[Invoice Engine] Skipping invoice generation: totalAmount is ${totalAmount}`);
    return;
  }

  try {
    const rawItems = Array.isArray(items) ? (items as InvoiceItem[]) : [];
    const pdfBuffer = await generateInvoicePdf({
      billNo: billNo || '1',
      date: new Date(),
      storeName,
      customer: { name: customerName, phone: customerPhone },
      items: rawItems,
      totalAmount,
      paymentStatus,
    });

    const { invoiceUrl } = await uploadInvoicePdfToStorage({
      billId,
      billNo: billNo || '1',
      pdfBuffer,
    });

    const pdfBase64 = pdfBuffer.toString('base64');
    const cleanBillNo = String(billNo).startsWith('#') ? String(billNo) : `#${billNo}`;
    const hasValidPhone = isValidDeliverablePhone(customerPhone);

    if (hasValidPhone && !skipCustomerDispatch) {
      const cleanCustomerPhone = normalizePhoneNumber(customerPhone);
      const customerGreeting = resolveLanguagePack(customerLanguage).formatInvoiceCaption({
        billNo: cleanBillNo,
        customerName,
        totalAmount,
        paymentStatus,
      });

      try {
        await evolution.sendMedia(instance, {
          number: cleanCustomerPhone,
          mediatype: 'document',
          mimetype: 'application/pdf',
          media: pdfBase64,
          fileName: `Invoice_${billNo || 'bill'}.pdf`,
          caption: customerGreeting,
        });
      } catch {
        try {
          await evolution.sendMedia(instance, {
            number: cleanCustomerPhone,
            mediatype: 'document',
            mimetype: 'application/pdf',
            media: invoiceUrl,
            fileName: `Invoice_${billNo || 'bill'}.pdf`,
            caption: customerGreeting,
          });
        } catch (fallbackErr: unknown) {
          const msg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          console.warn(`[Invoice Dispatch] Failed to send PDF to customer (${cleanCustomerPhone}): ${msg}`);
        }
      }
    } else {
      console.info(
        `[Invoice Engine] Bill ${cleanBillNo}: Customer phone (${customerPhone}) is not deliverable via WhatsApp. PDF saved to storage silently: ${invoiceUrl}`
      );
    }
  } catch (err: unknown) {
    console.error(`[Invoice Hook] PDF generation or dispatch failed for bill ${billId}:`, err);
  }
}

/**
 * Resolves an owner's confirmation choice (`1`, `2`, `3`, `1n`, `2n`) and commits
 * confirmed bills to the `bills` table.
 */
export async function handleButtonConfirmation(params: {
  selectedButtonId: string;
  senderPhone: string;
  instance?: string;
  storeName?: string;
  skipCustomerDispatch?: boolean;
  silentOwnerAck?: boolean;
}): Promise<{ success: boolean; message: string }> {
  const {
    selectedButtonId,
    senderPhone,
    instance = env.BILLING_INSTANCE_NAME,
    storeName,
    skipCustomerDispatch = false,
    silentOwnerAck = false,
  } = params;

  const match = selectedButtonId.match(/^action_(paid|pending|reject)_(.+)$/);
  if (!match) {
    return { success: false, message: 'Invalid button action ID format' };
  }

  const actionChoice = match[1] as 'paid' | 'pending' | 'reject';
  const pendingActionId = match[2];
  if (!pendingActionId) {
    return { success: false, message: 'Missing pending action ID' };
  }

  const { data: action, error: fetchErr } = await supabase
    .from('pending_actions')
    .select('*')
    .eq('whatsapp_message_id', pendingActionId)
    .maybeSingle();

  if (fetchErr || !action) {
    const alertMsg = '⚠️ Bill action record not found. It may have expired or already been processed.';
    await safeSendTextMessage(senderPhone, alertMsg);
    return { success: false, message: alertMsg };
  }

  if (action.status === 'completed' || action.status === 'cancelled') {
    const alertMsg = '⚠️ This bill has already been confirmed and finalized.';
    await safeSendTextMessage(senderPhone, alertMsg);
    return { success: false, message: alertMsg };
  }

  if (action.status === 'superseded') {
    const alertMsg = '⚠️ This bill draft has been superseded by a newer bill.';
    await safeSendTextMessage(senderPhone, alertMsg);
    return { success: false, message: alertMsg };
  }

  const billData = (action.bill_data as StoredBillData) || {};
  const billId = billData.bill_id;
  const billNo = billData.bill_no ? `#${billData.bill_no}` : '';
  const customerName = billData.customer_name || 'Customer';
  const totalAmount = billData.total_amount ?? 0;

  if (actionChoice === 'pending') {
    const isWalkin =
      billData.customer_tier === 'walkin' ||
      ['walk-in customer', 'walk in customer', 'walk-in', 'walkin', 'anonymous'].includes(
        customerName.toLowerCase()
      ) ||
      billData.customer_phone?.startsWith('walkin-');

    if (isWalkin) {
      const blockMsg =
        '⚠️ Cannot assign Udhaar to an anonymous Walk-in Customer. Please provide customer name or phone.';
      await safeSendTextMessage(senderPhone, blockMsg);
      return { success: false, message: blockMsg };
    }
  }

  const partialPaidAmount = Math.max(0, Math.min(totalAmount, Number(billData.paid_amount) || 0));
  const remainingUdhaar = Math.max(0, totalAmount - partialPaidAmount);
  const hasDeliverableCustomerPhone = isValidDeliverablePhone(billData.customer_phone);

  const commitConfirmedBill = async (
    paymentStatus: 'paid' | 'pending',
    paidAmount: number
  ): Promise<{ id: string; billNo: string; numericBillNo: number }> => {
    if (billId) {
      const { data: updated } = await supabase
        .from('bills')
        .update({ payment_status: paymentStatus, paid_amount: paidAmount })
        .eq('id', billId)
        .select('id, bill_no')
        .single();
      const num = updated?.bill_no || billData.bill_no || 1;
      return { id: billId, billNo: `#${num}`, numericBillNo: num };
    }

    const { data: inserted, error: insertErr } = await supabase
      .from('bills')
      .insert({
        tenant_id: action.tenant_id || null,
        customer_id: billData.customer_id || null,
        total_amount: totalAmount,
        paid_amount: paidAmount,
        items: billData.items || [],
        image_url: billData.image_url || null,
        payment_status: paymentStatus,
      })
      .select('id, bill_no')
      .single();

    if (insertErr || !inserted) {
      throw new Error(`Failed to commit confirmed bill: ${insertErr?.message || 'Unknown error'}`);
    }

    return { id: inserted.id, billNo: `#${inserted.bill_no}`, numericBillNo: inserted.bill_no };
  };

  const formatConfirmation = (statusLabel: 'PAID' | 'UDHAAR', confirmedBillNo: string): string => {
    const icon = statusLabel === 'PAID' ? '✅' : '⏳';
    const amountDesc =
      statusLabel === 'UDHAAR' && partialPaidAmount > 0 && partialPaidAmount < totalAmount
        ? `Rs. ${remainingUdhaar} remaining; Rs. ${partialPaidAmount} paid of Rs. ${totalAmount}`
        : `Rs. ${totalAmount}`;
    const base = `${icon} Bill ${confirmedBillNo} for ${customerName} confirmed as ${statusLabel} (${amountDesc}).`;
    if (totalAmount <= 0) return `${base} (No invoice generated for ₹0 amount).`;
    if (skipCustomerDispatch) return `${base} Saved to records (no PDF generated).`;
    if (hasDeliverableCustomerPhone) return `${base} PDF invoice delivered to customer.`;
    return `${base} Saved to records.`;
  };

  if (actionChoice === 'paid' || actionChoice === 'pending') {
    const paymentStatus = actionChoice === 'paid' ? 'paid' : 'pending';
    const paidAmount = actionChoice === 'paid' ? totalAmount : partialPaidAmount;
    const committed = await commitConfirmedBill(paymentStatus, paidAmount);
    const shouldGeneratePdf = Boolean(
      committed.id && totalAmount > 0 && hasDeliverableCustomerPhone && !skipCustomerDispatch
    );

    const updatedBillData: StoredBillData = {
      ...billData,
      bill_id: committed.id,
      bill_no: committed.numericBillNo,
      resolved_at: new Date().toISOString(),
    };

    await supabase
      .from('pending_actions')
      .update({ status: 'completed', bill_data: updatedBillData })
      .eq('whatsapp_message_id', pendingActionId);

    const confirmationText = formatConfirmation(
      actionChoice === 'paid' ? 'PAID' : 'UDHAAR',
      committed.billNo
    );
    if (!silentOwnerAck) {
      await safeSendTextMessage(senderPhone, confirmationText, instance);
    }

    if (shouldGeneratePdf) {
      setImmediate(() => {
        generateAndSendInvoice({
          billId: committed.id,
          billNo: committed.numericBillNo,
          customerName,
          customerPhone: billData.customer_phone,
          totalAmount,
          items: billData.items,
          paymentStatus,
          ownerPhone: senderPhone,
          instance,
          storeName,
          skipCustomerDispatch,
          customerLanguage: billData.customer_language,
        }).catch((err) => console.error('[Invoice Background Hook Error]:', err));
      });
    }

    return { success: true, message: confirmationText };
  }

  // Reject / Cancel draft
  if (billId) {
    await supabase.from('bills').update({ payment_status: 'cancelled' }).eq('id', billId);
  }

  await supabase
    .from('pending_actions')
    .update({
      status: 'cancelled',
      bill_data: { ...billData, resolved_at: new Date().toISOString() },
    })
    .eq('whatsapp_message_id', pendingActionId);

  const confirmationText = `❌ *Bill ${billNo} CANCELLED*\nThe draft bill for ${customerName} (₹${totalAmount}) has been cancelled.`;
  if (!silentOwnerAck) {
    await safeSendTextMessage(senderPhone, confirmationText, instance);
  }
  return { success: true, message: confirmationText };
}
