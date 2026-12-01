import { supabase } from '../../lib/supabase.js';
import { evolution } from '../../lib/evolution.js';

export type SupportedLanguage = 'English' | 'Hindi' | 'Telugu';

export interface LanguagePack {
  canonical: SupportedLanguage;
  aliases: string[];
  formatInvoiceCaption: (params: {
    billNo: string;
    customerName: string;
    totalAmount: number;
    paymentStatus: 'paid' | 'pending';
  }) => string;
  formatReminderMessage: (params: {
    customerName: string;
    totalDebt: number;
    billCount: number;
    billReference: string;
  }) => string;
}

/**
 * Extensible language registry. Add new languages by appending an entry here.
 */
export const SUPPORTED_LANGUAGES: Record<SupportedLanguage, LanguagePack> = {
  English: {
    canonical: 'English',
    aliases: ['en', 'eng', 'english'],
    formatInvoiceCaption: ({ billNo, customerName, totalAmount, paymentStatus }) =>
      paymentStatus === 'paid'
        ? `🧾 *Tax Invoice / Receipt ${billNo}*\nDear ${customerName}, here is your receipt for Rs. ${totalAmount}. Payment received with thanks!`
        : `🧾 *Invoice ${billNo}*\nDear ${customerName}, here is your invoice for Rs. ${totalAmount} recorded as Pending Udhaar. Thank you!`,
    formatReminderMessage: ({ customerName, totalDebt, billCount, billReference }) =>
      `🙏 *Payment Reminder*\n\n` +
      `Dear *${customerName}*,\n` +
      `This is a gentle reminder regarding your pending balance of *Rs. ${totalDebt.toLocaleString('en-IN')}* across ${billCount} bill(s)${billReference}.\n\n` +
      `Kindly clear the due amount at your convenience.\n` +
      `Thank you for your business!`,
  },
  Hindi: {
    canonical: 'Hindi',
    aliases: ['hi', 'hin', 'hindi', 'हिंदी', 'हिन्दी'],
    formatInvoiceCaption: ({ billNo, customerName, totalAmount, paymentStatus }) =>
      paymentStatus === 'paid'
        ? `🧾 *रसीद / बिल ${billNo}*\nनमस्ते ${customerName} जी, रु. ${totalAmount} का भुगतान प्राप्त हुआ। आपका बिल संलग्न है। धन्यवाद!`
        : `🧾 *बिल ${billNo}*\nनमस्ते ${customerName} जी, रु. ${totalAmount} का उधार बिल संलग्न है। धन्यवाद!`,
    formatReminderMessage: ({ customerName, totalDebt, billReference }) =>
      `🙏 *भुगतान अनुस्मारक (Payment Reminder)*\n\n` +
      `नमस्ते *${customerName}* जी,\n` +
      `हमारी दुकान पर आपका कुल बकाया उधार *रु. ${totalDebt.toLocaleString('en-IN')}*${billReference} है।\n\n` +
      `कृपया अपनी सुविधानुसार भुगतान करने का कष्ट करें।\n` +
      `धन्यवाद!`,
  },
  Telugu: {
    canonical: 'Telugu',
    aliases: ['te', 'tel', 'telugu', 'తెలుగు'],
    formatInvoiceCaption: ({ billNo, customerName, totalAmount, paymentStatus }) =>
      paymentStatus === 'paid'
        ? `🧾 *బిల్లు / రసీదు ${billNo}*\nనమస్కారం ${customerName} గారు, రూ. ${totalAmount} చెల్లింపు అందింది. మీ బిల్లు ఇక్కడ ఉంది. ధన్యవాదాలు!`
        : `🧾 *బిల్లు ${billNo}*\nనమస్కారం ${customerName} గారు, రూ. ${totalAmount} బాకీ బిల్లు వివరాలు ఇక్కడ ఉన్నాయి. ధన్యవాదాలు!`,
    formatReminderMessage: ({ customerName, totalDebt, billReference }) =>
      `🙏 *చెల్లింపు రిమైండర్ (Payment Reminder)*\n\n` +
      `నమస్కారం *${customerName}* గారు,\n` +
      `మా దుకాణంలో మీ పెండింగ్ బాకీ మొత్తం *రూ. ${totalDebt.toLocaleString('en-IN')}*${billReference}.\n\n` +
      `దయచేసి వీలైనంత త్వరగా చెల్లించగలరు. ఏదైనా సందేహం ఉంటే సంప్రదించండి.\n` +
      `ధన్యవాదాలు!`,
  },
};

export function resolveLanguagePack(rawLang?: string | null): LanguagePack {
  const clean = (rawLang || '').trim().toLowerCase();
  for (const pack of Object.values(SUPPORTED_LANGUAGES)) {
    if (pack.aliases.some((alias) => clean === alias || clean.includes(alias))) {
      return pack;
    }
  }
  return SUPPORTED_LANGUAGES.English;
}

/**
 * Parses commands like: "set language Ramesh Telugu" or "lang Ramesh hi"
 */
export function parseSetLanguageCommand(
  text: string
): { customerName: string; language: LanguagePack } | null {
  const match = text
    .trim()
    .match(/^(?:set\s+language|language|lang)\s+(.+?)\s+(english|hindi|telugu|en|hi|te|हिंदी|हिन्दी|తెలుగు)$/i);
  if (!match || !match[1] || !match[2]) return null;

  return {
    customerName: match[1].trim(),
    language: resolveLanguagePack(match[2]),
  };
}

export async function updateCustomerLanguage(params: {
  customerName: string;
  language: LanguagePack;
  ownerPhone: string;
  instance: string;
  tenantId?: string | null;
}): Promise<void> {
  const { customerName, language, ownerPhone, instance, tenantId } = params;

  let query = supabase
    .from('customers')
    .select('id, name')
    .ilike('name', `%${customerName}%`);
  if (tenantId) {
    query = query.eq('tenant_id', tenantId);
  }
  const { data: matched } = await query.limit(1).maybeSingle();

  if (!matched) {
    await evolution.sendTextMessage(
      instance,
      ownerPhone,
      `⚠️ No customer found matching "*${customerName}*".`
    );
    return;
  }

  await supabase
    .from('customers')
    .update({ preferred_language: language.canonical })
    .eq('id', matched.id);

  await evolution.sendTextMessage(
    instance,
    ownerPhone,
    `✅ Updated language for *${matched.name}* to *${language.canonical}*.`
  );
}
