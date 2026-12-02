import { supabase } from '../../lib/supabase.js';
import { evolution } from '../../lib/evolution.js';
import { env } from '../../config/env.js';
import { ExtractedBill } from './schemas.js';
import { generateInvoicePdf, InvoiceItem } from '../invoicing/pdf-generator.js';
import { uploadInvoicePdfToStorage } from '../invoicing/storage.js';
import { resolveLanguagePack } from '../invoicing/languages.js';

export interface DraftAndPendingResult {
  customer: ResolvedCustomer;
  bill: {
    id: string;
    bill_no?: number;
    customer_id: string;
    total_amount: number;
    payment_status: string;
    items: unknown;
    image_url?: string | null;
  };
  pendingAction: {
    whatsapp_message_id: string;
    status: string;
    owner_phone: string;
  };
}

export interface StoredBillData {
  bill_id: string;
  bill_no?: number;
  customer_id: string;
  customer_name: string;
  customer_phone: string;
  customer_language?: string;
  customer_tier?: 'existing' | 'new' | 'walkin';
  outstanding_debt?: number;
  total_amount: number;
  paid_amount?: number;
  items: unknown;
  payment_status: 'paid' | 'pending';
  image_url?: string | null;
  raw_message_id: string;
  raw_transcription?: string;
  expires_at: string;
  resolved_at?: string;
}

export interface CustomerCardInfo {
  name: string;
  phone?: string;
  tier?: 'existing' | 'new' | 'walkin';
  outstandingDebt?: number;
  ambiguousMatches?: Array<{ name: string; phone: string }>;
}

/**
 * Normalizes phone numbers for WhatsApp delivery and consistent lookup.
 * Automatically adds the 91 country code to 10-digit Indian mobile numbers.
 */
export function normalizePhoneNumber(phone?: string): string {
  if (!phone) return '';
  const clean = phone.replace(/[^0-9]/g, '');
  if (clean.length === 10 && /^[6-9]/.test(clean)) {
    return `91${clean}`;
  }
  return clean;
}

/**
 * Validates if a phone number is a legitimate, deliverable WhatsApp phone number
 * (not a generated placeholder like walkin- or newcust- and having at least 10 digits).
 */
export function isValidDeliverablePhone(phone?: string): boolean {
  if (!phone) return false;
  if (phone.startsWith('walkin-') || phone.startsWith('newcust-')) return false;
  const clean = normalizePhoneNumber(phone);
  return clean.length >= 10;
}

/**
 * Safely sends a WhatsApp text message without throwing if the number is offline/invalid.
 */
async function safeSendTextMessage(
  phone: string,
  text: string,
  instance = env.BILLING_INSTANCE_NAME
): Promise<void> {
  try {
    if (phone) {
      await evolution.sendTextMessage(instance, phone, text);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[Evolution Notification] Message send bypassed or failed for ${phone}: ${msg}`);
  }
}

export interface ResolvedCustomer {
  id: string;
  name: string;
  phone: string;
  preferredLanguage?: string;
  tier: 'existing' | 'new' | 'walkin';
  outstandingDebt: number;
  ambiguousMatches?: Array<{ name: string; phone: string }>;
}

/**
 * Resolves an existing customer (Tier 1), creates a new customer (Tier 2),
 * or falls back to Walk-in Customer (Tier 3) when no identifier is provided.
 */
async function resolveOrCreateCustomer(params: {
  rawName?: string | null;
  rawPhone?: string | null;
  tenantId: string | null;
}): Promise<ResolvedCustomer> {
  const { tenantId } = params;
  const rawCustomerName = params.rawName?.trim() || '';
  const isAnonymousName =
    !rawCustomerName ||
    ['walk-in customer', 'walk in customer', 'walk-in', 'walkin', 'anonymous', 'customer'].includes(
      rawCustomerName.toLowerCase()
    );

  const rawPhone = params.rawPhone?.replace(/[^0-9]/g, '') || '';
  const normalizedPhone = normalizePhoneNumber(params.rawPhone || undefined);
  const hasValidPhone = normalizedPhone.length >= 7 || rawPhone.length >= 7;
  const hasNamedIdentifier = !isAnonymousName;
  const hasIdentifier = hasNamedIdentifier || hasValidPhone;

  if (!hasIdentifier) {
    let walkinQuery = supabase
      .from('customers')
      .select('id, name, phone')
      .eq('name', 'Walk-in Customer');
    if (tenantId) {
      walkinQuery = walkinQuery.eq('tenant_id', tenantId);
    }
    const { data: existingWalkin } = await walkinQuery.limit(1).maybeSingle();

    if (existingWalkin) {
      return {
        id: existingWalkin.id,
        name: 'Walk-in Customer',
        phone: existingWalkin.phone,
        tier: 'walkin',
        outstandingDebt: 0,
      };
    }

    const fallbackPhone = `walkin-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
    const { data: newWalkin, error: insertWalkinErr } = await supabase
      .from('customers')
      .insert({
        tenant_id: tenantId,
        name: 'Walk-in Customer',
        phone: fallbackPhone,
        preferred_language: 'en',
      })
      .select('id, name, phone')
      .single();

    if (insertWalkinErr || !newWalkin) {
      throw new Error(`Failed to create walk-in customer: ${insertWalkinErr?.message || 'Unknown error'}`);
    }

    return {
      id: newWalkin.id,
      name: 'Walk-in Customer',
      phone: newWalkin.phone,
      tier: 'walkin',
      outstandingDebt: 0,
    };
  }

  let existingCust: { id: string; name: string; phone: string; preferred_language?: string } | null = null;
  let ambiguousMatches: Array<{ name: string; phone: string }> | undefined;

  if (hasValidPhone && hasNamedIdentifier) {
    // Both name and phone given: match BOTH so family members / test names sharing a phone stay separate
    const last10 = normalizedPhone.slice(-10);
    let exactQuery = supabase
      .from('customers')
      .select('id, name, phone, preferred_language')
      .ilike('name', rawCustomerName);
    if (tenantId) {
      exactQuery = exactQuery.eq('tenant_id', tenantId);
    }
    exactQuery =
      last10.length === 10
        ? exactQuery.or(`phone.eq.${normalizedPhone},phone.ilike.%${last10}`)
        : exactQuery.eq('phone', normalizedPhone);

    const { data: byNameAndPhone, error: exactErr } = await exactQuery.limit(1).maybeSingle();
    if (!exactErr && byNameAndPhone) {
      existingCust = byNameAndPhone;
    }
  } else if (hasValidPhone) {
    // Phone-only lookup (no customer name supplied)
    const last10 = normalizedPhone.slice(-10);
    let phoneQuery = supabase.from('customers').select('id, name, phone, preferred_language');
    if (tenantId) {
      phoneQuery = phoneQuery.eq('tenant_id', tenantId);
    }
    phoneQuery =
      last10.length === 10
        ? phoneQuery.or(`phone.eq.${normalizedPhone},phone.ilike.%${last10}`)
        : phoneQuery.eq('phone', normalizedPhone);

    const { data: byPhones, error: phoneErr } = await phoneQuery.limit(3);
    if (!phoneErr && byPhones && byPhones.length > 0) {
      existingCust = byPhones[0] || null;
      if (byPhones.length > 1) {
        ambiguousMatches = byPhones.map((m) => ({ name: m.name, phone: m.phone }));
      }
    }
  } else if (hasNamedIdentifier) {
    let nameQuery = supabase
      .from('customers')
      .select('id, name, phone, preferred_language')
      .ilike('name', rawCustomerName);
    if (tenantId) {
      nameQuery = nameQuery.eq('tenant_id', tenantId);
    }
    const { data: byNames, error: nameErr } = await nameQuery.limit(3);
    if (!nameErr && byNames && byNames.length > 0) {
      existingCust = byNames[0] || null;
      if (byNames.length > 1) {
        ambiguousMatches = byNames.map((m) => ({ name: m.name, phone: m.phone }));
      }
    }
  }

  if (existingCust) {
    const { data: unpaidBills } = await supabase
      .from('bills')
      .select('total_amount, paid_amount')
      .eq('customer_id', existingCust.id)
      .eq('payment_status', 'pending');

    const totalDebt = (unpaidBills || []).reduce(
      (sum, b) => sum + Math.max(0, (Number(b.total_amount) || 0) - (Number((b as { paid_amount?: number }).paid_amount) || 0)),
      0
    );

    return {
      id: existingCust.id,
      name: existingCust.name,
      phone: existingCust.phone,
      preferredLanguage: existingCust.preferred_language || 'English',
      tier: 'existing',
      outstandingDebt: totalDebt,
      ambiguousMatches,
    };
  }

  const customerName = hasNamedIdentifier ? rawCustomerName : `Customer ${rawPhone.slice(-4) || 'New'}`;
  const customerPhone =
    normalizedPhone && normalizedPhone.length >= 7
      ? normalizedPhone
      : `newcust-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

  const { data: newCustomer, error: insertCustErr } = await supabase
    .from('customers')
    .insert({
      tenant_id: tenantId,
      name: customerName,
      phone: customerPhone,
      preferred_language: 'English',
    })
    .select('id, name, phone')
    .single();

  if (insertCustErr || !newCustomer) {
    throw new Error(`Failed to create new customer: ${insertCustErr?.message || 'Unknown error'}`);
  }

  return {
    id: newCustomer.id,
    name: newCustomer.name,
    phone: newCustomer.phone,
    tier: 'new',
    outstandingDebt: 0,
  };
}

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

  // 2. Stale Action Guardrail: Enforce strictly <= 1 active pending action per owner
  // Automatically mark any older unconfirmed awaiting_confirmation actions as 'superseded'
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

  // 3. Persist draft ONLY in pending_actions until confirmed (prevents unconfirmed ghost rows in bills)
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
 * Formats a WhatsApp summary card and dispatches interactive list message
 * to the store owner via Evolution API, with automatic structured text fallback.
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
  const tier = customerInfo?.tier || (extractedBill.customer.name && extractedBill.customer.name.toLowerCase() !== 'walk-in customer' ? 'existing' : 'walkin');
  const outstandingDebt = customerInfo?.outstandingDebt ?? 0;

  // Format customer display line matching 3-tier rules
  let customerLine = `👤 *Customer:* ${customerName}`;
  if (tier === 'existing') {
    customerLine = `👤 *Customer:* ${customerName} (Existing — Outstanding Udhaar: Rs. ${outstandingDebt})`;
  } else if (tier === 'new') {
    customerLine = `👤 *Customer:* ${customerName} [New Customer Onboarded]`;
  } else if (tier === 'walkin') {
    customerLine = `👤 *Customer:* Walk-in Customer (Anonymous)`;
  }

  // Build items formatted list
  const itemsText = extractedBill.items.length > 0
    ? extractedBill.items
        .map((it) => {
          const qty = it.quantity ? `${it.quantity}${it.unit ? ` ${it.unit}` : ''}` : '';
          const linePrice = it.totalPrice ? ` - ₹${it.totalPrice}` : '';
          return `  • ${it.name}${qty ? ` (${qty})` : ''}${linePrice}`;
        })
        .join('\n')
    : '  • No itemized lines detected';

  const statusLabel =
    extractedBill.paymentStatus === 'paid'
      ? '✅ Paid (Settled)'
      : '⏳ Udhaar / Pending';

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

  const hasAmbiguousCustomer = Boolean(
    customerInfo?.ambiguousMatches && customerInfo.ambiguousMatches.length > 1
  );

  // 2-step disambiguation: when multiple customers share a name, ask ONLY for phone selection first
  if (hasAmbiguousCustomer && customerInfo?.ambiguousMatches) {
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

  // 1. Title
  const title = `📝 Confirm Bill for ${customerName}${billNumberText}`;

  // 2. Description: Formatted summary card with 3-tier customer info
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

  // 3. Send clean, well-formatted WhatsApp text summary card with explicit reply instructions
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

// Aliases for backward compatibility and clean semantics
export const sendConfirmationPrompt = sendConfirmationList;
export const sendConfirmationButtons = sendConfirmationList;

/**
 * Asynchronously generates the PDF receipt, uploads it to Supabase Storage,
 * and sends it via WhatsApp document message to both store owner and customer.
 * Uses direct in-memory base64 encoding to bypass container-level HTTP fetch timeouts.
 */
async function generateAndSendInvoice(params: {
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

  // Zero-amount guardrail: Never generate or dispatch PDF invoices if total_amount <= 0
  if (totalAmount <= 0) {
    console.info(`[Invoice Engine] Skipping invoice generation: totalAmount is ${totalAmount}`);
    return;
  }

  try {
    const rawItems = Array.isArray(items) ? (items as InvoiceItem[]) : [];

    // 1. Generate PDF receipt buffer
    const pdfBuffer = await generateInvoicePdf({
      billNo: billNo || '1',
      date: new Date(),
      storeName,
      customer: {
        name: customerName,
        phone: customerPhone,
      },
      items: rawItems,
      totalAmount,
      paymentStatus,
    });

    // 2. Upload to Supabase Storage in 'invoices' bucket and save URL in bills table
    const { invoiceUrl } = await uploadInvoicePdfToStorage({
      billId,
      billNo: billNo || '1',
      pdfBuffer,
    });

    const cleanBillNo = billNo ? `#${billNo}` : '';
    const pdfBase64 = pdfBuffer.toString('base64');

    // 3. Dispatch PDF exclusively to customer if a legitimate, deliverable phone exists and dispatch is not skipped
    const hasDeliverableCustomerPhone = isValidDeliverablePhone(customerPhone);

    if (skipCustomerDispatch) {
      console.info(
        `[Invoice Engine] Bill ${cleanBillNo}: Silent confirmation requested; PDF saved to storage without WhatsApp dispatch: ${invoiceUrl}`
      );
    } else if (hasDeliverableCustomerPhone && customerPhone) {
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
      } catch (sendErr: unknown) {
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
 * Resolves an owner's button click reply and updates the pending action
 * and bill status in the database.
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

  // Match pattern: action_(paid|pending|reject)_(actionId)
  const match = selectedButtonId.match(/^action_(paid|pending|reject)_(.+)$/);
  if (!match) {
    return { success: false, message: 'Invalid button action ID format' };
  }

  const actionChoice = match[1] as 'paid' | 'pending' | 'reject';
  const pendingActionId = match[2];

  if (!pendingActionId) {
    return { success: false, message: 'Missing pending action ID' };
  }

  // 1. Query pending action by whatsapp_message_id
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

  // Walk-in Udhaar Block Guardrail: Disallow confirming Walk-in drafts as Udhaar
  if (actionChoice === 'pending') {
    const isWalkin =
      billData.customer_tier === 'walkin' ||
      customerName.toLowerCase() === 'walk-in customer' ||
      customerName.toLowerCase() === 'walk in customer' ||
      customerName.toLowerCase() === 'walk-in' ||
      customerName.toLowerCase() === 'walkin' ||
      customerName.toLowerCase() === 'anonymous' ||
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

    return {
      id: inserted.id,
      billNo: `#${inserted.bill_no}`,
      numericBillNo: inserted.bill_no,
    };
  };

  const formatConfirmation = (
    statusLabel: 'PAID' | 'UDHAAR',
    confirmedBillNo: string
  ): string => {
    const icon = statusLabel === 'PAID' ? '✅' : '⏳';
    const amountDesc =
      statusLabel === 'UDHAAR' && partialPaidAmount > 0 && partialPaidAmount < totalAmount
        ? `Rs. ${remainingUdhaar} remaining; Rs. ${partialPaidAmount} paid of Rs. ${totalAmount}`
        : `Rs. ${totalAmount}`;
    const base = `${icon} Bill ${confirmedBillNo} for ${customerName} confirmed as ${statusLabel} (${amountDesc}).`;
    if (totalAmount <= 0) {
      return `${base} (No invoice generated for ₹0 amount).`;
    }
    if (skipCustomerDispatch) {
      return `${base} Saved to records (no PDF generated).`;
    }
    if (hasDeliverableCustomerPhone) {
      return `${base} PDF invoice delivered to customer.`;
    }
    return `${base} Saved to records.`;
  };

  // 2. Perform state transitions
  if (actionChoice === 'paid') {
    const committed = await commitConfirmedBill('paid', totalAmount);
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
      .update({
        status: 'completed',
        bill_data: updatedBillData,
      })
      .eq('whatsapp_message_id', pendingActionId);

    const confirmationText = formatConfirmation('PAID', committed.billNo);
    if (!silentOwnerAck) {
      await safeSendTextMessage(senderPhone, confirmationText, instance);
    }

    // Stage 5 Hook: Generate & dispatch PDF only when a deliverable phone exists and 1n was not used
    if (shouldGeneratePdf) {
      setImmediate(() => {
        generateAndSendInvoice({
          billId: committed.id,
          billNo: committed.numericBillNo,
          customerName,
          customerPhone: billData.customer_phone,
          totalAmount,
          items: billData.items,
          paymentStatus: 'paid',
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

  if (actionChoice === 'pending') {
    const committed = await commitConfirmedBill('pending', partialPaidAmount);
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
      .update({
        status: 'completed',
        bill_data: updatedBillData,
      })
      .eq('whatsapp_message_id', pendingActionId);

    const confirmationText = formatConfirmation('UDHAAR', committed.billNo);
    if (!silentOwnerAck) {
      await safeSendTextMessage(senderPhone, confirmationText, instance);
    }

    // Stage 5 Hook: Generate & dispatch PDF only when a deliverable phone exists and 2n was not used
    if (shouldGeneratePdf) {
      setImmediate(() => {
        generateAndSendInvoice({
          billId: committed.id,
          billNo: committed.numericBillNo,
          customerName,
          customerPhone: billData.customer_phone,
          totalAmount,
          items: billData.items,
          paymentStatus: 'pending',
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

  if (actionChoice === 'reject') {
    if (billId) {
      await supabase
        .from('bills')
        .update({ payment_status: 'cancelled' })
        .eq('id', billId);
    }

    const updatedBillData: StoredBillData = {
      ...billData,
      resolved_at: new Date().toISOString(),
    };

    await supabase
      .from('pending_actions')
      .update({
        status: 'cancelled',
        bill_data: updatedBillData,
      })
      .eq('whatsapp_message_id', pendingActionId);

    const confirmationText = `❌ *Bill ${billNo} CANCELLED*\nThe draft bill for ${customerName} (₹${totalAmount}) has been cancelled.`;
    if (!silentOwnerAck) {
      await safeSendTextMessage(senderPhone, confirmationText, instance);
    }
    return { success: true, message: confirmationText };
  }

  return { success: false, message: 'Unrecognized action choice' };
}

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

  const customer = await resolveOrCreateCustomer({
    rawName,
    rawPhone,
    tenantId,
  });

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
 * Resolves today's unconfirmed/superseded pending_actions drafts in batch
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

  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(Date.now() + istOffsetMs);
  istNow.setUTCHours(0, 0, 0, 0);
  const startOfTodayIso = new Date(istNow.getTime() - istOffsetMs).toISOString();

  let draftQuery = supabase
    .from('pending_actions')
    .select('whatsapp_message_id, status, bill_data')
    .in('status', ['awaiting_confirmation', 'superseded'])
    .gte('created_at', startOfTodayIso)
    .order('created_at', { ascending: true })
    .limit(10);
  if (tenantId) {
    draftQuery = draftQuery.eq('tenant_id', tenantId);
  }
  const { data: rawDrafts } = await draftQuery;

  const drafts = (rawDrafts || []).filter((row) => {
    const bd = (row.bill_data as { bill_id?: string; total_amount?: number } | null) || {};
    return !bd.bill_id && Number(bd.total_amount || 0) > 0;
  });

  if (drafts.length === 0) {
    await safeSendTextMessage(ownerPhone, 'ℹ️ No unconfirmed drafts found for today.', instance);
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

    // Re-activate superseded row so handleButtonConfirmation processes it cleanly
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
    results.push(`• *D${idx + 1}* (${bd.customer_name || 'Walk-in'} ₹${bd.total_amount ?? 0}): ${res.success ? label : 'Failed'}`);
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

  await safeSendTextMessage(
    ownerPhone,
    `✅ *Batch Draft Update:*\n${results.join('\n')}`,
    instance
  );
  return true;
}

