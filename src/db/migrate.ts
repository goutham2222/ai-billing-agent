import dotenv from 'dotenv';
import { Client } from 'pg';
import { createClient } from '@supabase/supabase-js';
import type { FastifyBaseLogger } from 'fastify';
import { normalizeDatabaseUrl } from '../lib/db-url.js';

dotenv.config();

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS public.tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_name TEXT NOT NULL,
  instance_name TEXT UNIQUE NOT NULL,
  owner_phone TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES public.tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  preferred_language TEXT DEFAULT 'en',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.bills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES public.tenants(id) ON DELETE CASCADE,
  bill_no SERIAL,
  customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  total_amount NUMERIC(12, 2) NOT NULL,
  paid_amount NUMERIC(12, 2) DEFAULT 0,
  items JSONB NOT NULL DEFAULT '[]',
  image_url TEXT,
  pdf_url TEXT,
  payment_status TEXT CHECK (payment_status IN ('paid', 'pending', 'cancelled')) DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.pending_actions (
  whatsapp_message_id TEXT PRIMARY KEY,
  tenant_id UUID REFERENCES public.tenants(id) ON DELETE CASCADE,
  bill_data JSONB,
  owner_phone TEXT,
  status TEXT DEFAULT 'awaiting_confirmation',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.customers DROP CONSTRAINT IF EXISTS customers_phone_key;
ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS tenant_id UUID REFERENCES public.tenants(id) ON DELETE CASCADE;
ALTER TABLE public.bills ADD COLUMN IF NOT EXISTS tenant_id UUID REFERENCES public.tenants(id) ON DELETE CASCADE;
ALTER TABLE public.bills ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12, 2) DEFAULT 0;
ALTER TABLE public.pending_actions ADD COLUMN IF NOT EXISTS tenant_id UUID REFERENCES public.tenants(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_customers_tenant ON public.customers (tenant_id);
DROP INDEX IF EXISTS idx_customers_tenant_phone;
CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_tenant_name_phone ON public.customers (COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), LOWER(name), phone);
CREATE INDEX IF NOT EXISTS idx_customers_tenant_phone_lookup ON public.customers (tenant_id, phone);
CREATE INDEX IF NOT EXISTS idx_bills_customer_status ON public.bills (customer_id, payment_status);
CREATE INDEX IF NOT EXISTS idx_bills_tenant_customer_status ON public.bills (tenant_id, customer_id, payment_status);
CREATE INDEX IF NOT EXISTS idx_pending_actions_status_created ON public.pending_actions (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pending_actions_tenant_status ON public.pending_actions (tenant_id, status, created_at DESC);
`;

async function ensureStorageBuckets(log?: FastifyBaseLogger): Promise<void> {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const mediaBucket = process.env.SUPABASE_STORAGE_BUCKET?.trim() || 'billing-media';

  if (!supabaseUrl || !supabaseKey) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required in .env');
  }

  const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: buckets, error } = await supabase.storage.listBuckets();
  if (error) {
    log?.warn({ err: error.message }, '[Migration] Could not list Supabase Storage buckets');
    return;
  }

  const requiredBuckets = [
    {
      name: mediaBucket,
      public: false,
      allowedMimeTypes: [
        'image/jpeg',
        'image/png',
        'image/webp',
        'audio/ogg',
        'audio/opus',
        'audio/mpeg',
        'application/pdf',
      ],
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

async function ensureReadonlyRole(client: Client, log?: FastifyBaseLogger): Promise<void> {
  let readonlyPassword = process.env.READONLY_DB_PASSWORD?.trim() || '';

  if (!readonlyPassword && process.env.READONLY_DATABASE_URL?.trim()) {
    try {
      const parsed = new URL(normalizeDatabaseUrl(process.env.READONLY_DATABASE_URL.trim()));
      readonlyPassword = decodeURIComponent(parsed.password || '');
    } catch {
      // ignore unparseable override
    }
  }

  if (!readonlyPassword) {
    log?.info('[Migration] READONLY_DB_PASSWORD not set; skipping automatic readonly_user setup');
    return;
  }

  const escapedPw = readonlyPassword.replace(/'/g, "''");
  const readonlySql = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'readonly_user') THEN
    CREATE ROLE readonly_user WITH LOGIN PASSWORD '${escapedPw}';
  ELSE
    ALTER ROLE readonly_user WITH LOGIN PASSWORD '${escapedPw}';
  END IF;
END $$;

GRANT CONNECT ON DATABASE postgres TO readonly_user;
GRANT USAGE ON SCHEMA public TO readonly_user;
GRANT SELECT ON TABLE public.customers, public.bills, public.pending_actions, public.tenants TO readonly_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO readonly_user;
ALTER ROLE readonly_user SET statement_timeout = '3000ms';
ALTER ROLE readonly_user SET default_transaction_read_only = 'on';
`;

  await client.query(readonlySql);
  log?.info('✅ [Migration] Provisioned/updated readonly_user role and SELECT grants');
}

async function ensureDatabaseSchema(log?: FastifyBaseLogger): Promise<void> {
  const adminDbUrl = process.env.ADMIN_DATABASE_URL?.trim();
  if (!adminDbUrl) {
    log?.info('[Migration] ADMIN_DATABASE_URL not set; skipping automatic SQL schema migration');
    return;
  }

  const client = new Client({
    connectionString: normalizeDatabaseUrl(adminDbUrl),
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
  });

  try {
    await client.connect();
    await client.query(SCHEMA_SQL);
    log?.info('✅ [Migration] Verified/applied PostgreSQL schema (tenants, customers, bills, pending_actions)');
    await ensureReadonlyRole(client, log);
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
