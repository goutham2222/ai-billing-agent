import { supabase } from '../../lib/supabase.js';
import { evolution } from '../../lib/evolution.js';
import { env } from '../../config/env.js';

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
export async function safeSendTextMessage(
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

/**
 * Resolves an existing customer (Tier 1), creates a new customer (Tier 2),
 * or falls back to Walk-in Customer (Tier 3) when no identifier is provided.
 */
export async function resolveOrCreateCustomer(params: {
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
