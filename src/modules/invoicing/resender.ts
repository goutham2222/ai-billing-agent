import axios from 'axios';
import { supabase } from '../../lib/supabase.js';
import { evolution } from '../../lib/evolution.js';
import { generateInvoicePdf, InvoiceItem } from './pdf-generator.js';
import { uploadInvoicePdfToStorage } from './storage.js';
import { normalizePhoneNumber } from '../billing/state.js';
import { resolveLanguagePack } from './languages.js';

/**
 * Matches commands like: "send bill #8 to 9876543210", "resend bill 8 to +91 9876543210"
 */
export function parseSendBillCommand(
  text: string
): { billNo: number; targetPhone: string } | null {
  const match = text.trim().match(/^(?:send|resend)\s+bill\s+#?(\d+)\s+to\s+([+\d\s-]+)$/i);
  if (!match || !match[1] || !match[2]) return null;

  const billNo = parseInt(match[1], 10);
  const digits = normalizePhoneNumber(match[2]);
  if (!Number.isFinite(billNo) || billNo <= 0 || digits.length < 10) {
    return null;
  }

  return { billNo, targetPhone: digits };
}

/**
 * Fetches a saved bill by bill_no, generates its PDF if needed, and sends it to the target WhatsApp number.
 */
export async function resendSavedBillToPhone(params: {
  billNo: number;
  targetPhone: string;
  ownerPhone: string;
  instance: string;
  tenantId?: string | null;
  storeName?: string;
}): Promise<void> {
  const { billNo, targetPhone, ownerPhone, instance, tenantId, storeName } = params;

  let query = supabase
    .from('bills')
    .select('id, bill_no, total_amount, items, payment_status, pdf_url, created_at, customers(name, phone, preferred_language)')
    .eq('bill_no', billNo);

  if (tenantId) {
    query = query.eq('tenant_id', tenantId);
  }

  const { data: bill, error } = await query.limit(1).maybeSingle();

  if (error || !bill) {
    await evolution.sendTextMessage(
      instance,
      ownerPhone,
      `⚠️ Bill #${billNo} was not found in your store records.`
    );
    return;
  }

  if (bill.payment_status === 'cancelled') {
    await evolution.sendTextMessage(
      instance,
      ownerPhone,
      `⚠️ Bill #${billNo} was cancelled and cannot be sent.`
    );
    return;
  }

  const totalAmount = Number(bill.total_amount || 0);
  if (totalAmount <= 0) {
    await evolution.sendTextMessage(
      instance,
      ownerPhone,
      `⚠️ Bill #${billNo} has ₹0 total, so no PDF invoice was generated.`
    );
    return;
  }

  const customerRel = Array.isArray(bill.customers) ? bill.customers[0] : bill.customers;
  const customerName = (customerRel as { name?: string } | null)?.name || 'Customer';
  const customerLanguage = (customerRel as { preferred_language?: string } | null)?.preferred_language;
  const status = bill.payment_status === 'paid' ? 'paid' : 'pending';

  let mediaPayload: string;
  if (bill.pdf_url) {
    try {
      const resp = await axios.get<ArrayBuffer>(bill.pdf_url, {
        responseType: 'arraybuffer',
        timeout: 15000,
      });
      mediaPayload = Buffer.from(resp.data).toString('base64');
    } catch {
      mediaPayload = bill.pdf_url;
    }
  } else {
    const pdfBuffer = await generateInvoicePdf({
      billNo: bill.bill_no || billNo,
      date: bill.created_at || new Date(),
      storeName,
      customer: { name: customerName, phone: targetPhone },
      items: Array.isArray(bill.items) ? (bill.items as InvoiceItem[]) : [],
      totalAmount,
      paymentStatus: status,
    });
    await uploadInvoicePdfToStorage({
      billId: bill.id,
      billNo: bill.bill_no || billNo,
      pdfBuffer,
    });
    mediaPayload = pdfBuffer.toString('base64');
  }

  const caption = resolveLanguagePack(customerLanguage).formatInvoiceCaption({
    billNo: `#${billNo}`,
    customerName,
    totalAmount,
    paymentStatus: status,
  });

  try {
    await evolution.sendMedia(instance, {
      number: targetPhone,
      mediatype: 'document',
      mimetype: 'application/pdf',
      media: mediaPayload,
      fileName: `Invoice_${billNo}.pdf`,
      caption,
    });

    await evolution.sendTextMessage(
      instance,
      ownerPhone,
      `✅ Bill #${billNo} (Rs. ${totalAmount}) sent to ${targetPhone}.`
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await evolution.sendTextMessage(
      instance,
      ownerPhone,
      `❌ Failed to send Bill #${billNo} to ${targetPhone}: ${msg}`
    );
  }
}
