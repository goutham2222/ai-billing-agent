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
3. **3-Tier Customer CRM**: Automatically classifies **Existing Customers** (surfacing live unpaid debt), **New Customers**, and **Anonymous Walk-ins** (with an Udhaar guardrail blocking anonymous credit).
4. **Atomic State Engine**: Single active draft per owner (`superseded` protection), deterministic `1`/`2`/`3` shorthand, 60-second finalization lock, and quantity-prefix preservation (`"2 cold drinks 80"` won't trigger `2`).
5. **Dynamic PDFKit Invoicing & Reminders**: Generates branded PDFs, suppresses owner PDF spam (delivering PDFs only to customers with valid deliverable numbers), and supports `remind <name>` debt reminders.
6. **Read-Only Text-to-SQL Analytics**: Translates natural language queries into `SELECT`-only SQL with AST/regex guardrails, `SET TRANSACTION READ ONLY`, 3000ms timeouts, and mandatory `tenant_id` isolation.
7. **Self-Serve Merchant Onboarding (`/onboard`)**: Browser portal for linking any number of store WhatsApp accounts via live QR code or 8-digit phone pairing code.

---

## Step-by-Step Setup & Deployment Guide

### Prerequisites (Local Development Only)
- **Node.js 22+**: Required by `@supabase/supabase-js` for native `WebSocket` support (`Dockerfile` uses `node:22-alpine`).
- **Docker & Docker Compose**: If running Evolution API locally.

### Step 1: Prepare External Accounts (Required for Both Cloud & Local)

1. **Supabase Project** (Free Plan is sufficient — leave all scaling add-ons, Read Replicas, Auth, Edge Functions, and Realtime **OFF**; merchants do **not** need Supabase Auth accounts):
   - Create a free project at [supabase.com](https://supabase.com).
   - Click **`Connect`** in the top bar of your Supabase project:
     - **API Credentials (`Connect → Server`)**:
       - Copy `SUPABASE_URL` (`https://<ref>.supabase.co`).
       - Copy **`SUPABASE_SECRET_KEY`** (`sb_secret_...`) as your `SUPABASE_SERVICE_ROLE_KEY`. *(Never use `SUPABASE_PUBLISHABLE_KEY`. If using the older Project Settings → API Keys view, open the **Legacy anon, service_role API keys** tab and reveal `service_role`.)*
     - **Database Connection String (`Connect → Direct Connection string` → `Shared pooler`)**:
       - Copy the **Shared pooler** URI (`postgresql://postgres.<ref>:[YOUR-PASSWORD]@aws-1-...pooler.supabase.com:5432/postgres`) — this IPv4 pooler is required for Azure VMs and Docker.
       - Replace `[YOUR-PASSWORD]` with your database password (or click **Reset database password**) $\rightarrow$ this is **`ADMIN_DATABASE_URL`**.
   - *(Recommended for Production)* Run [`docs/MIGRATION_READONLY.sql`](docs/MIGRATION_READONLY.sql) in the Supabase **SQL Editor** to create a restricted `readonly_user`, then copy that same Shared Pooler URI and swap `postgres.<ref>` with `readonly_user.<ref>` and your chosen password $\rightarrow$ **`READONLY_DATABASE_URL`**. (If you skip this, you can reuse `ADMIN_DATABASE_URL` as `READONLY_DATABASE_URL`; the app still enforces `SET TRANSACTION READ ONLY` per session.)
   - **No manual table or bucket creation is needed**: when `ADMIN_DATABASE_URL` is provided, the backend automatically creates `tenants`, `customers`, `bills`, `pending_actions`, and the `billing-media` + `invoices` storage buckets on first boot.
2. **Google Gemini API Key**:
   - Go to [aistudio.google.com](https://aistudio.google.com) → **Get API key** → **Create API key**.

---

### Step 2: Choose Your Deployment Path

#### Option A: 1-Click Cloud Deploy on Azure (Recommended — No Tunnel Needed)

Use this path to deploy the entire stack (Fastify + Evolution API + Postgres + Redis + Caddy HTTPS) onto an Azure Ubuntu VM. **Skip Option B completely.**

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fgoutham2222%2Fai-billing-agent%2Fmain%2Finfra%2Fazure%2Fazuredeploy.json)

1. Click **Deploy to Azure** above (or deploy via Azure CLI):
   ```bash
   az group create --name ai-billing-rg --location eastus
   az deployment group create --resource-group ai-billing-rg --template-file infra/azure/main.bicep
   ```
2. Fill in the template parameters:
   - **Resource group**: If none exists yet, click **Create new** right below the dropdown (e.g., `ai-billing-rg`).
   - **Region / Location**: Pick an allowed region (e.g., `eastus`, `centralus`, `westus`, `canadacentral`, `mexicocentral`).
   - **VM Size**: Keep `Standard_D2s_v4` (2 vCPU / 8 GB RAM, verified active quota on Azure for Students; alternatives: `Standard_D2as_v4` or `Standard_B2s_v2`).
   - **DNS Label Prefix**: Any unique lowercase name (e.g., `my-kirana-bot`). Your HTTPS URL becomes `https://my-kirana-bot.eastus.cloudapp.azure.com`.
   - **SSH Public Key**: Copy your existing public key (or generate one if missing):
     ```bash
     # Print public key (or on macOS copy directly to clipboard with: pbcopy < ~/.ssh/id_ed25519.pub)
     cat ~/.ssh/id_ed25519.pub

     # Only if you do NOT have an SSH key yet:
     ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519
     ```
   - **Secrets**: Enter `geminiApiKey`, `supabaseUrl`, `supabaseServiceRoleKey`, `adminDatabaseUrl`, `readonlyDatabaseUrl`, `storeOwnerPhone`, and strong random strings for `evolutionApiKey`, `webhookSecret`, `adminApiKey`, and `postgresPassword`:
     ```bash
     # Generate a random secret (run once per secret field)
     openssl rand -hex 24
     ```
3. Wait ~3–4 minutes for `cloud-init` to install Docker, build the app, and obtain a Let's Encrypt TLS certificate via Caddy.
4. Verify the server is live by visiting `https://<dnsLabelPrefix>.<region>.cloudapp.azure.com/health`.
5. **Proceed directly to Step 3 (Connect WhatsApp).**

---

#### Option B: Local Development Setup (For Coding & Local Testing)

Use this path **only** if running on your laptop.

1. **Clone & install**:
   ```bash
   git clone https://github.com/goutham2222/ai-billing-agent.git
   cd ai-billing-agent
   npm install
   ```
2. **Configure `.env`**:
   ```bash
   cp .env.example .env
   ```
   Fill in `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ADMIN_DATABASE_URL`, `READONLY_DATABASE_URL`, `STORE_OWNER_PHONE`, `EVOLUTION_API_KEY`, and `WEBHOOK_SECRET`.
3. **Start Evolution API, Postgres & Redis locally**:
   ```bash
   docker compose -f infra/docker-compose.yml up -d
   ```
4. **Run the Fastify backend**:
   ```bash
   npm run dev
   ```
5. **Expose local port 3000** (only needed locally if Evolution runs outside Docker or for remote webhooks): point your local Evolution instance webhook to `http://host.docker.internal:3000/webhook/billing` (or your Cloudflare Tunnel URL) with header `x-webhook-secret`.

---

### Step 3: Connect Store WhatsApp Account(s)

1. Open the self-serve onboarding portal in your browser:
   - **Azure**: `https://<dnsLabelPrefix>.<region>.cloudapp.azure.com/onboard`
   - **Local**: `http://localhost:3000/onboard`
2. Fill in the form:
   - **Store Name**: e.g., `RR Agencies`
   - **Store Owner WhatsApp Number**: The **merchant's personal WhatsApp number** with country code (e.g., `919550145675`). This authorizes who can send bills, confirm `1`/`2`/`3`, and run analytics.
   - **Invite / Admin Key**: Your `ADMIN_API_KEY` (if configured).
3. Click **Generate WhatsApp QR**.
4. On the **bot phone** (the dedicated WhatsApp number acting as your store assistant): open **WhatsApp → Settings → Linked Devices → Link a Device** and scan the QR code (or enter the displayed 8-digit pairing code).
5. Once the portal shows **✅ WhatsApp Connected!**, your store is live. Repeat this step for any additional merchant stores.

---

### Step 4: Test Drive Cheat Sheet

Send these messages from the store owner's WhatsApp to the connected number:

| Action / Test Case | WhatsApp Message | Expected Behavior |
| :--- | :--- | :--- |
| **New Customer Bill** | `Ramesh 9876543210 2 kg sugar 90, 1 sunflower oil 160 paid` | Registers Ramesh, creates draft, replies with confirmation card (Total: Rs. 250). |
| **Vernacular Udhaar Bill** | `Suresh 9123456789 5 bread 200 udhaar` | Extracts items, detects `udhaar`, creates draft for Rs. 200. |
| **Confirm Paid** | `1` or `paid` | Marks PAID, delivers PDF to customer WhatsApp (or saves silently if no valid phone), sends text confirmation to owner. |
| **Confirm Udhaar** | `2` or `udhaar` | Marks PENDING UDHAAR, updates customer debt balance, delivers PDF. |
| **Discard Draft** | `3` or `cancel` | Cancels the active draft. |
| **Walk-in Udhaar Guardrail** | Send `2 cold drinks 80`, then reply `2` | Blocks Udhaar for anonymous walk-in customer; keeps draft active. |
| **Manager Analytics** | `? Who owes more than 500 rupees?` or `Aaj ka total sales kitna hai?` | Executes tenant-scoped read-only SQL and replies with formatted summary. |
| **Payment Reminder** | `remind Suresh` | Fetches Suresh's pending debt and sends a polite reminder to his WhatsApp. |
| **Reset Test Data (Local)** | `npm run db:clean` | Clears `pending_actions`, `bills`, `customers`, resets sequence, and empties buckets. |

---

## Database Schema

Auto-created on startup when `ADMIN_DATABASE_URL` is configured (`src/db/migrate.ts`):

- **`tenants`**: `id (UUID PK)`, `store_name`, `instance_name (UNIQUE)`, `owner_phone`, `created_at`
- **`customers`**: `id (UUID PK)`, `tenant_id (FK -> tenants.id)`, `name`, `phone`, `preferred_language`, `created_at`
- **`bills`**: `id (UUID PK)`, `tenant_id (FK -> tenants.id)`, `bill_no (SERIAL)`, `customer_id (FK -> customers.id)`, `total_amount`, `items (JSONB)`, `image_url`, `pdf_url`, `payment_status ('paid' | 'pending' | 'cancelled')`, `created_at`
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
│   ├── evolution.ts                   # Evolution API v2 WhatsApp client (text, media)
│   ├── evolution-bootstrap.ts         # Auto-creates Evolution instance & registers webhook
│   ├── gemini.ts                      # Gemini client with model fallbacks & backoff
│   ├── security.ts                    # Webhook secret auth, rate limiter, owner/group checks
│   └── supabase.ts                    # Supabase admin client (Service Role)
├── modules/
│   ├── billing/
│   │   ├── bridge.ts                  # Media binary offloader to Supabase Storage
│   │   ├── extractor.ts               # Multimodal Gemini bill parser (text, audio, image)
│   │   ├── routes.ts                  # Webhook receiver, tenant routing & shorthand resolver
│   │   ├── schemas.ts                 # Zod schemas for extracted bills
│   │   └── state.ts                   # Atomic draft state machine & 3-tier customer CRM
│   ├── invoicing/
│   │   ├── pdf-generator.ts           # Branded PDFKit tax receipt generator
│   │   ├── reminders.ts               # Vernacular customer payment reminder engine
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
