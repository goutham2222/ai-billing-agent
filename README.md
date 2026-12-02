# AI-First WhatsApp Billing & CRM Agent for Kirana & Retail

[![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Fastify](https://img.shields.io/badge/Fastify-000000?style=for-the-badge&logo=fastify&logoColor=white)](https://fastify.dev/)
[![Supabase](https://img.shields.io/badge/Supabase-3ECF8E?style=for-the-badge&logo=supabase&logoColor=white)](https://supabase.com/)
[![Google Gemini](https://img.shields.io/badge/Google%20Gemini-8E75B2?style=for-the-badge&logo=google%20gemini&logoColor=white)](https://ai.google.dev/)
[![Docker](https://img.shields.io/badge/Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)](https://www.docker.com/)

A self-hosted, multi-tenant WhatsApp billing platform that turns unstructured Kirana store receipts, voice notes, and vernacular texts into structured accounting, automated PDF invoices, and real-time customer debt tracking.

---

## Architecture

### Overview
The agent runs on an event-driven, multi-tenant architecture designed for conversational retail:

- **Event-Driven Webhook Ingestion**: Receives inbound WhatsApp events from Evolution API v2 via Fastify, acknowledging with `200 OK` in <10ms to prevent Baileys retry loops.
- **Single-Chat Unified Intent Routing**: Processes all interactions inside a single store owner WhatsApp chat—routing between bill extraction, numeric confirmation shorthand (`1`, `2`, `3`), payment reminders, and Text-to-SQL analytics without state collisions.
- **Multi-Tenant Instance Isolation**: Supports N stores on a single server. Incoming webhooks resolve the store tenant via `payload.instance` and scope all database queries and notifications by `tenant_id`.
- **Zero-Tunnel Cloud Gateway**: In production (`infra/docker-compose.prod.yml`), Caddy automatically terminates Let's Encrypt HTTPS and proxies `/webhook/*`, `/onboard*`, and `/health` to Fastify while keeping Evolution API, Postgres, and Redis private inside Docker.
- **Security Hardening**: Constant-time `x-webhook-secret` verification, per-IP sliding-window rate limiting, group/broadcast filtering, owner-phone authorization on all ingestion & BI routes, read-only Text-to-SQL sandboxing, and non-enumerable invoice PDF paths.

```mermaid
flowchart TD
    User["Store Owner / Customer (WhatsApp)"]
    Caddy["Caddy HTTPS Reverse Proxy (:443)"]
    Evo["Evolution API v2 Gateway (Internal Docker)"]
    Webhook["Fastify Inbound Webhook (/webhook/billing)"]
    Onboard["Merchant QR Portal (/onboard)"]
    Router{"Unified Intent Classifier + Tenant Resolver"}

    Extractor["Gemini Multimodal Extractor"]
    StateEngine["Pending Actions State Engine"]
    ManagerSQL["Manager Text-to-SQL Engine (Read-Only PG)"]
    Reminders["Customer Reminders Engine"]
    PDFGen["PDFKit Invoice Engine"]

    subgraph Storage["Supabase Cloud"]
        DB[("PostgreSQL: tenants, customers, bills, pending_actions")]
        BucketMedia[("Storage Bucket: billing-media (Private)")]
        BucketPDF[("Storage Bucket: invoices (PDF Receipts)")]
    end

    User -->|"Voice / Image / Text / Commands"| Evo
    User -->|"Scan QR / Pairing Code"| Caddy --> Onboard
    Evo -->|"Webhook POST + x-webhook-secret"| Webhook
    Webhook --> Router

    Router -->|"Bill Ingestion (Text / Audio / Photo)"| Extractor
    Extractor -->|"Structured JSON Bill"| StateEngine
    StateEngine -->|"Save Tenant-Scoped Draft"| DB
    StateEngine -->|"Dispatch Review Card"| Evo

    Router -->|"Shorthand Reply (1, 2, 3)"| StateEngine
    StateEngine -->|"Finalize Paid / Udhaar"| DB
    StateEngine -->|"Trigger Receipt"| PDFGen
    PDFGen -->|"Save UUID PDF"| BucketPDF
    PDFGen -->|"Deliver PDF to Customer"| Evo

    Router -->|"Analytics Query (? / sales / debt)"| ManagerSQL
    ManagerSQL -->|"Tenant-Scoped SELECT Query"| DB
    ManagerSQL -->|"Natural Language Summary"| Evo

    Router -->|"Reminder Command (remind name)"| Reminders
    Reminders -->|"Fetch Tenant Pending Debt"| DB
    Reminders -->|"Polite WhatsApp Reminder"| Evo

    Extractor -.->|"Offload Media Binaries"| BucketMedia
    Evo -->|"Delivers to WhatsApp"| User
```

---

## Key Features

1. **Multimodal Ingestion**: Parses WhatsApp voice notes (`.ogg`/`.opus`), handwritten/printed receipt photos, and conversational text via Gemini (`gemini-3.8-flash` with automatic fallback).
2. **Vernacular Debt Semantics**: Understands English, Hindi, and Telugu payment/debt cues (`paid`, `jama`, `cash`, `udhaar`, `baki`, `ivvali`, `lena hai`).
3. **3-Tier Customer CRM & Udhaar Settlement**: Automatically classifies **Existing Customers** (surfacing live unpaid debt and duplicate-name warnings), **New Customers**, and **Anonymous Walk-ins** (blocking anonymous credit). Supports partial payments (`paid_amount`) and FIFO debt settlement (`settle Ramesh 500`).
4. **Atomic State Engine**: Single active draft per owner (`superseded` protection), deterministic `1`/`2`/`3` (plus silent `1n`/`2n`) shorthand, `customer <name> <phone>` attachment on active drafts, 60-second finalization lock, and quantity-prefix preservation (`"2 cold drinks 80"` won't trigger `2`).
5. **Dynamic PDFKit Invoicing, Multi-Language & Daily Summary**: Generates store-branded PDFs, supports `send bill #N to <phone>`, localizes customer captions/reminders (`English`, `Hindi`, `Telugu` via `set language`), and sends a 9:30 PM IST daily closing summary (`daily summary` on demand).
6. **Read-Only Text-to-SQL Analytics**: Translates natural language queries into `SELECT`-only SQL with AST/regex guardrails, `SET TRANSACTION READ ONLY`, 3000ms timeouts, and mandatory `tenant_id` isolation.
7. **Self-Serve Merchant Onboarding (`/onboard`)**: Browser portal for linking any number of store WhatsApp accounts via live QR code or 8-digit phone pairing code.

---

## Step-by-Step Setup & Deployment Guide

### Step 1: Clone & Create `.env`

```bash
git clone https://github.com/goutham2222/ai-billing-agent.git
cd ai-billing-agent
cp .env.example .env
npm install
```

> Never put real credentials in `.env.example`—always fill them into `.env` (gitignored).

---

### Step 2: Create Supabase Project & Gather Credentials

1. **Create a free Supabase project** at [supabase.com/dashboard](https://supabase.com/dashboard):
   - Click **New project**, select your organization, enter a **Project name** and **Database password** *(save this password for `ADMIN_DATABASE_URL`)*, choose a region close to your Azure region (e.g. `East US`), and click **Create new project**.
   - Leave all scaling add-ons, Auth, Edge Functions, and Realtime **OFF** (merchants do not need Supabase Auth accounts).

2. **Fill in `.env`** using the table below:

| `.env` Variable | Where to Get It | Notes |
| :--- | :--- | :--- |
| `SUPABASE_URL` | Supabase → **Connect** → **Server** | Project API URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → **Connect** → **Server** | Use **`SUPABASE_SECRET_KEY`** (`sb_secret_...`), never `PUBLISHABLE` |
| `ADMIN_DATABASE_URL` | Supabase → **Connect** → **Direct Connection string** → **Shared pooler** | Port `5432` IPv4 pooler; remove `[` `]` around password |
| `READONLY_DB_PASSWORD` | Password you choose (letters/numbers) | `db:migrate` auto-creates `readonly_user` and derives `READONLY_DATABASE_URL` |
| `GEMINI_API_KEY` | [aistudio.google.com](https://aistudio.google.com) → **Get API key** | Gemini API key |
| `STORE_OWNER_PHONE` | Your personal WhatsApp number | Include country code, digits only (e.g. `919876543210`) |
| `ADMIN_API_KEY` | Self-generated random string | Protects `/onboard` portal; auto-generated if left blank during Azure deploy |
| `WEBHOOK_SECRET` | Self-generated random string | Authenticates Evolution webhooks; auto-generated if left blank |
| `EVOLUTION_API_KEY` | Self-generated random string | Internal gateway key; auto-generated if left blank |
| `AZURE_DNS_PREFIX` | Any unique lowercase name | Optional; sets `https://<prefix>.eastus.cloudapp.azure.com` (auto-generated if blank) |

**Shared Pooler URI format (no square brackets around password):**

```text
ADMIN_DATABASE_URL=postgresql://postgres.<PROJECT_REF>:<ADMIN_PASSWORD>@aws-1-us-east-1.pooler.supabase.com:5432/postgres
```

**Generate random secrets (optional — `deploy:azure` auto-generates missing ones):**

```bash
openssl rand -hex 24
```

---

### Step 3: Initialize Database & Read-Only User

Run the migration command once (uses `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ADMIN_DATABASE_URL`, and `READONLY_DB_PASSWORD` from `.env`):

```bash
npm run db:migrate
```

This automatically creates `tenants`, `customers`, `bills`, `pending_actions`, the `billing-media` + `invoices` Storage buckets, **and** the locked-down `readonly_user` PostgreSQL role. *(No manual SQL Editor steps needed; [`docs/MIGRATION_READONLY.sql`](docs/MIGRATION_READONLY.sql) is kept only as a manual reference.)*

---

### Step 4: Deploy

#### Option A: 1-Command Azure Deploy (Recommended — Uses `.env`)

**Prerequisites:** [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) logged in (`az login`) and an SSH public key on your machine:

```bash
# Check existing SSH public key
cat ~/.ssh/id_ed25519.pub

# Generate one only if missing
ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519
```

Run the deploy script (auto-creates resource group `ai-billing-rg` in `eastus` if it does not exist, provisions `Standard_D2s_v4`, enables Caddy HTTPS, and prints your URLs + `ADMIN_API_KEY`):

```bash
npm run deploy:azure
```

Wait ~3 minutes for `cloud-init` and TLS, then verify:

```bash
curl -i https://<your-azure-host>/health
```

<details>
<summary>Alternative: Deploy via Azure Portal Button (Manual Form)</summary>

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fgoutham2222%2Fai-billing-agent%2Fmain%2Finfra%2Fazure%2Fazuredeploy.json)

- If no **Resource group** exists yet, click **Create new** below the dropdown (e.g. `ai-billing-rg`).
- Pick an allowed student region (`eastus`, `centralus`, `westus`, `canadacentral`, `mexicocentral`) and keep `Standard_D2s_v4`.
- Paste your `.env` values and `cat ~/.ssh/id_ed25519.pub`.

</details>

#### Option B: Local Development (Skip if Using Azure)

Requires **Node.js 22+** and **Docker**:

```bash
docker compose -f infra/docker-compose.yml up -d
npm run dev
```

---

### Step 5: Connect WhatsApp (`/onboard`)

1. **Obtain your `ADMIN_API_KEY`**:
   - If you set `ADMIN_API_KEY` in `.env`, use that value.
   - If `npm run deploy:azure` auto-generated it, copy it from the deploy output (or retrieve it from the VM):
     ```bash
     ssh azureuser@<your-azure-host> "sudo grep ADMIN_API_KEY /opt/ai-billing-agent/.env"
     ```
2. Open the onboarding portal:
   - Azure: `https://<your-azure-host>/onboard`
   - Local: `http://localhost:3000/onboard`
3. Fill in **Store Name**, **Store Owner WhatsApp Number** (the merchant's personal WhatsApp, e.g. `919876543210`), and **Invite / Admin Key** (`ADMIN_API_KEY`), then click **Generate WhatsApp QR**.
4. On the **bot phone**, open **WhatsApp → Settings → Linked Devices → Link a Device** and scan the QR code.
5. **Adding more stores:** Repeat Steps 2–4 on the **same `/onboard` URL** with each new store's name, merchant phone, and bot phone—no new VM or Supabase project needed.

---

### Step 6: Test Drive (From Merchant WhatsApp)

| Test | Send Message | Expected Result |
| :--- | :--- | :--- |
| **Bill + Paid** | `Ramesh 9876543210 2 sugar 90, 1 oil 160 paid` $\rightarrow$ `1` | Draft card $\rightarrow$ PAID confirmation + PDF to Ramesh |
| **Silent Save** | `1n` or `2n` | Saves bill in records without generating or sending a PDF |
| **Walk-in Guard** | `2 cold drinks 80` $\rightarrow$ `customer Ramesh 9876543210` | Blocks Udhaar for Walk-in; `customer ...` attaches Ramesh to the active draft |
| **Partial / Settle** | `Ramesh 500, paid 300, baki 200` $\rightarrow$ `settle Ramesh 200` | Tracks partial payment (`paid_amount`) and settles oldest pending bills FIFO |
| **Resend / Language** | `send bill #1 to 9876543210` / `set language Ramesh Telugu` | Generates/dispatches PDF on demand / updates customer message language |
| **Analytics / EOD** | `Today's sales` / `Are there any unconfirmed bills?` / `daily summary` | Tenant-scoped read-only SQL summary / unconfirmed drafts / closing report |
| **Batch Drafts** | `confirm all` / `discard all` / `D1 1n, D2 2n` | Resolves multiple unconfirmed/superseded drafts in one message |
| **Reminder** | `remind Ramesh` | Sends localized payment reminder to customer |
| **Automated Tests** | `npm test` *(local terminal)* | Runs unit tests for routing, SQL guardrails, `@lid` security, & parsers |

---

### Step 7: Clearing Out & Dismantling (Local & Azure)

- **Reset test bills, customers & PDFs in Supabase:**
  ```bash
  npm run db:clean
  ```
- **Stop & clear local Docker containers + WhatsApp sessions:**
  ```bash
  docker compose -f infra/docker-compose.yml down -v
  ```
- **Dismantle Azure VM, Public IP, Disks & Network (stops credit usage):**
  ```bash
  az group delete --name ai-billing-rg --yes --no-wait
  ```

---

## Database Schema

Auto-created on startup when `ADMIN_DATABASE_URL` is configured (`src/db/migrate.ts`):

- **`tenants`**: `id (UUID PK)`, `store_name`, `instance_name (UNIQUE)`, `owner_phone`, `created_at`
- **`customers`**: `id (UUID PK)`, `tenant_id (FK -> tenants.id)`, `name`, `phone`, `preferred_language`, `created_at`
- **`bills`**: `id (UUID PK)`, `tenant_id (FK -> tenants.id)`, `bill_no (SERIAL)`, `customer_id (FK -> customers.id)`, `total_amount`, `paid_amount`, `items (JSONB)`, `image_url`, `pdf_url`, `payment_status ('paid' | 'pending' | 'cancelled')`, `created_at`
- **`pending_actions`**: `whatsapp_message_id (PK)`, `tenant_id (FK -> tenants.id)`, `bill_data (JSONB)`, `owner_phone`, `status ('awaiting_confirmation' | 'completed' | 'cancelled' | 'superseded')`, `created_at`

---

## Project Structure

```text
src/
├── config/
│   └── env.ts                         # Zod environment variable schema & validation
├── db/
│   └── migrate.ts                     # Idempotent PostgreSQL schema & Storage bucket setup
├── lib/
│   ├── db-readonly.ts                 # Read-only PostgreSQL pool + URL normalizer
│   ├── db-url.ts                      # Connection URI normalizer & readonly URL derivation
│   ├── evolution.ts                   # Evolution API v2 WhatsApp client (text, media)
│   ├── evolution-bootstrap.ts         # Auto-creates Evolution instance & registers webhook
│   ├── gemini.ts                      # Gemini client with model fallbacks & backoff
│   ├── security.ts                    # Webhook secret auth, rate limiter, owner/group checks
│   └── supabase.ts                    # Supabase admin client (Service Role)
├── modules/
│   ├── billing/
│   │   ├── bridge.ts                  # Media binary offloader to Supabase Storage
│   │   ├── confirmations.ts           # Confirmed bill commits (`1`/`2`), `1n`/`2n`, & PDF dispatch
│   │   ├── customer-resolver.ts       # Phone normalization & 3-tier `(name + phone)` CRM lookup
│   │   ├── drafts.ts                  # `pending_actions` drafts, 2-step disambiguation, & `D1`/`D2` batch
│   │   ├── extractor.ts               # Multimodal Gemini bill parser (text, audio, image)
│   │   ├── routes.ts                  # Webhook receiver, auth, fast-ack & media handling
│   │   ├── schemas.ts                 # Zod schemas for extracted bills
│   │   ├── settlement.ts              # FIFO Udhaar debt settlement engine
│   │   ├── state.ts                   # Re-export barrel for billing state modules
│   │   └── text-handler.ts            # Deterministic command routing & text extraction
│   ├── invoicing/
│   │   ├── daily-summary.ts           # Nightly 9:30 PM IST & on-demand closing report
│   │   ├── languages.ts               # Extensible English/Hindi/Telugu message registry
│   │   ├── pdf-generator.ts           # Branded PDFKit tax receipt generator
│   │   ├── reminders.ts               # Vernacular customer payment reminder engine
│   │   ├── resender.ts                # Resend saved PDF invoices to WhatsApp numbers
│   │   └── storage.ts                 # Supabase Storage invoice bucket uploader
│   ├── manager/
│   │   ├── executor.ts                # Read-only SQL executor & WhatsApp formatter
│   │   ├── routes.ts                  # Manager query execution & authorization
│   │   ├── schema-context.ts          # PostgreSQL schema context for Gemini
│   │   └── sql-generator.ts           # Text-to-SQL generator with AST/regex & tenant guardrails
│   ├── routing/
│   │   └── classifier.ts              # Unified intent classifier (Billing vs Manager vs Reminder)
│   └── tenants/
│       ├── onboard-routes.ts          # Self-serve /onboard QR & pairing code portal
│       └── service.ts                 # Tenant lookup & provisioning
├── types/
│   └── evolution.ts                   # Evolution API webhook payload types
└── index.ts                           # Fastify server bootstrap & startup lifecycle
```
