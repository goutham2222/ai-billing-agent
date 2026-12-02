import test from 'node:test';
import assert from 'node:assert/strict';

// Provide safe dummy env defaults before importing modules that load src/config/env.ts
process.env.NODE_ENV ||= 'test';
process.env.EVOLUTION_API_URL ||= 'http://localhost:8080';
process.env.EVOLUTION_API_KEY ||= 'test-evolution-key';
process.env.BILLING_INSTANCE_NAME ||= 'billing-bot';
process.env.MANAGER_INSTANCE_NAME ||= 'manager-bot';
process.env.SUPABASE_URL ||= 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';
process.env.GEMINI_API_KEY ||= 'test-gemini-key';
process.env.WEBHOOK_SECRET ||= 'test-webhook-secret';
process.env.STORE_OWNER_PHONE ||= '919876543210';

const { isManagerQuery, cleanManagerQuery, isReminderCommand } = await import(
  '../src/modules/routing/classifier.js'
);
const { validateAndSanitizeSql } = await import('../src/modules/manager/sql-generator.js');
const { extractSenderPhone, isAuthorizedOwner, isGroupOrBroadcastJid, verifyWebhookSecret } =
  await import('../src/lib/security.js');
const { normalizeDatabaseUrl, deriveReadonlyDatabaseUrl } = await import('../src/lib/db-url.js');
const { normalizePhoneNumber, isValidDeliverablePhone } = await import(
  '../src/modules/billing/customer-resolver.js'
);
const { isBatchDraftCommand } = await import('../src/modules/billing/drafts.js');
const { parseSettleCommand } = await import('../src/modules/billing/settlement.js');
const { parseSendBillCommand } = await import('../src/modules/invoicing/resender.js');
const { parseSetLanguageCommand, resolveLanguagePack } = await import(
  '../src/modules/invoicing/languages.js'
);

test('Intent classifier routes queries, smart apostrophes, and reminders accurately', () => {
  assert.equal(isManagerQuery('? Total sales today?'), true);
  assert.equal(isManagerQuery('Today’s sales'), true);
  assert.equal(isManagerQuery("Yesterday's revenue"), true);
  assert.equal(isManagerQuery('ఈరోజు అమ్మకాలు ఎంత?'), true);
  assert.equal(isManagerQuery('2 cold drinks 80'), false);
  assert.equal(isManagerQuery('Ramesh 9876543210 2kg sugar 90 paid'), false);
  assert.equal(cleanManagerQuery('? Who owes udhaar?'), 'Who owes udhaar?');
  assert.equal(isReminderCommand('remind Ramesh'), true);
  assert.equal(isReminderCommand('Ramesh 2 milk 60'), false);
});

test('SQL validator blocks destructive statements, system catalogs, and multi-statements', () => {
  assert.equal(validateAndSanitizeSql('DROP TABLE bills').isValid, false);
  assert.equal(validateAndSanitizeSql('SELECT * FROM bills; DELETE FROM bills').isValid, false);
  assert.equal(validateAndSanitizeSql('SELECT * FROM pg_catalog.pg_tables').isValid, false);

  const ok = validateAndSanitizeSql(
    "SELECT SUM(total_amount) FROM bills WHERE tenant_id = 'abc' AND payment_status != 'cancelled'"
  );
  assert.equal(ok.isValid, true);

  const clamped = validateAndSanitizeSql('SELECT * FROM bills LIMIT 500');
  assert.equal(clamped.isValid, true);
  assert.match(clamped.sanitizedSql || '', /LIMIT 100$/i);
});

test('Security helpers handle @lid remoteJidAlt, group JIDs, and webhook secret', () => {
  assert.equal(
    extractSenderPhone({
      remoteJid: '111926998769752@lid',
      remoteJidAlt: '919876543210@s.whatsapp.net',
    }),
    '919876543210'
  );
  assert.equal(isAuthorizedOwner('9876543210', '919876543210'), true);
  assert.equal(isAuthorizedOwner('911111111111', '919876543210'), false);
  assert.equal(isGroupOrBroadcastJid('120363000000000@g.us'), true);
  assert.equal(isGroupOrBroadcastJid('919876543210@s.whatsapp.net'), false);

  const validReq = { headers: { 'x-webhook-secret': 'test-webhook-secret' } } as any;
  const badReq = { headers: { 'x-webhook-secret': 'wrong-secret' } } as any;
  assert.equal(verifyWebhookSecret(validReq), true);
  assert.equal(verifyWebhookSecret(badReq), false);
});

test('DB URL normalization strips brackets, encodes special chars, and derives readonly URL', () => {
  const normalized = normalizeDatabaseUrl('postgresql://postgres.ref:[p@ss&123]@aws.pooler.com:5432/postgres');
  assert.equal(normalized, 'postgresql://postgres.ref:p%40ss%26123@aws.pooler.com:5432/postgres');

  const ro = deriveReadonlyDatabaseUrl(
    'postgresql://postgres.myref:adminpw@aws-1.pooler.supabase.com:5432/postgres',
    'ro&pw'
  );
  assert.equal(ro, 'postgresql://readonly_user.myref:ro%26pw@aws-1.pooler.supabase.com:5432/postgres');
});

test('Phone normalization, deliverable check, and command parsers work as expected', () => {
  assert.equal(normalizePhoneNumber('9876543210'), '919876543210');
  assert.equal(isValidDeliverablePhone('9876543210'), true);
  assert.equal(isValidDeliverablePhone('walkin-123456'), false);
  assert.equal(isValidDeliverablePhone('newcust-123456'), false);

  assert.equal(isBatchDraftCommand('D1 2n, d2 2n'), true);
  assert.equal(isBatchDraftCommand('confirm all'), true);
  assert.equal(isBatchDraftCommand('2 cold drinks 80'), false);

  assert.deepEqual(parseSettleCommand('settle Ramesh 500'), {
    customerName: 'Ramesh',
    amount: 500,
  });
  assert.deepEqual(parseSendBillCommand('send bill #8 to 9876543210'), {
    billNo: 8,
    targetPhone: '919876543210',
  });
  const langCmd = parseSetLanguageCommand('set language Ramesh Telugu');
  assert.equal(langCmd?.customerName, 'Ramesh');
  assert.equal(langCmd?.language.canonical, 'Telugu');
  assert.equal(resolveLanguagePack('hi').canonical, 'Hindi');
});
