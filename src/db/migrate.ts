import { Client } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { env } from '../config/env.js';
import { supabase } from '../lib/supabase.js';
import { normalizeDatabaseUrl } from '../lib/db-readonly.js';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS public.customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  phone TEXT UNIQUE NOT NULL,
  preferred_language TEXT DEFAULT 'en',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.bills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_no SERIAL,
  customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  total_amount NUMERIC(12, 2) NOT NULL,
  items JSONB NOT NULL DEFAULT '[]',
  image_url TEXT,
  pdf_url TEXT,
  payment_status TEXT CHECK (payment_status IN ('paid', 'pending', 'cancelled')) DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.pending_actions (
  whatsapp_message_id TEXT PRIMARY KEY,
  bill_data JSONB,
  owner_phone TEXT,
  status TEXT DEFAULT 'awaiting_confirmation',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bills_customer_status ON public.bills (customer_id, payment_status);
CREATE INDEX IF NOT EXISTS idx_pending_actions_status_created ON public.pending_actions (status, created_at DESC);
`;

async function ensureStorageBuckets(log?: FastifyBaseLogger): Promise<void> {
  const { data: buckets, error } = await supabase.storage.listBuckets();
  if (error) {
    log?.warn({ err: error.message }, '[Migration] Could not list Supabase Storage buckets');
    return;
  }

  const requiredBuckets = [
    {
      name: env.SUPABASE_STORAGE_BUCKET,
      public: false,
      allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'audio/ogg', 'audio/opus', 'audio/mpeg', 'application/pdf'],
      fileSizeLimit: 25 * 1024 * 1024,
    },
    {
      name: 'invoices',
      public: true,
      allowedMimeTypes: ['application/pdf'],
      fileSizeLimit: 10 * 1024 * 1024,
    },
  ];

  for (const reqBucket of requiredBuckets) {
    const existing = buckets?.find((b) => b.id === reqBucket.name || b.name === reqBucket.name);
    if (!existing) {
      const { error: createErr } = await supabase.storage.createBucket(reqBucket.name, {
        public: reqBucket.public,
        allowedMimeTypes: reqBucket.allowedMimeTypes,
        fileSizeLimit: reqBucket.fileSizeLimit,
      });
      if (createErr) {
        log?.warn({ bucket: reqBucket.name, err: createErr.message }, '[Migration] Failed to create storage bucket');
      } else {
        log?.info({ bucket: reqBucket.name }, '✅ [Migration] Created Supabase Storage bucket');
      }
    } else if (existing.public !== reqBucket.public) {
      await supabase.storage.updateBucket(reqBucket.name, { public: reqBucket.public });
    }
  }
}

async function ensureDatabaseSchema(log?: FastifyBaseLogger): Promise<void> {
  if (!env.ADMIN_DATABASE_URL) {
    log?.info('[Migration] ADMIN_DATABASE_URL not set; skipping automatic SQL schema migration');
    return;
  }

  const client = new Client({
    connectionString: normalizeDatabaseUrl(env.ADMIN_DATABASE_URL),
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
  });

  try {
    await client.connect();
    await client.query(SCHEMA_SQL);
    log?.info('✅ [Migration] Verified/applied PostgreSQL schema (customers, bills, pending_actions)');
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Runs idempotent storage bucket checks and PostgreSQL DDL migrations on startup.
 */
export async function runStartupMigrations(log?: FastifyBaseLogger): Promise<void> {
  await ensureStorageBuckets(log);
  await ensureDatabaseSchema(log);
}

// Allow standalone CLI execution: `tsx src/db/migrate.ts`
const isCliEntry = process.argv[1]?.endsWith('migrate.ts') || process.argv[1]?.endsWith('migrate.js');
if (isCliEntry) {
  runStartupMigrations()
    .then(() => {
      console.log('✅ Startup migrations completed.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('❌ Startup migration failed:', err);
      process.exit(1);
    });
}
