# AI-First WhatsApp Billing & CRM Agent for Kirana & Retail

[![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Fastify](https://img.shields.io/badge/Fastify-000000?style=for-the-badge&logo=fastify&logoColor=white)](https://fastify.dev/)
[![Supabase](https://img.shields.io/badge/Supabase-3ECF8E?style=for-the-badge&logo=supabase&logoColor=white)](https://supabase.com/)
[![Google Gemini](https://img.shields.io/badge/Google%20Gemini-8E75B2?style=for-the-badge&logo=google%20gemini&logoColor=white)](https://ai.google.dev/)
[![Docker](https://img.shields.io/badge/Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)](https://www.docker.com/)

Self-hosted, multi-tenant WhatsApp billing platform that converts voice notes, receipt photos, and vernacular text into structured accounting, PDF invoices, and customer debt (*udhaar*) tracking.

---

## Architecture

- **Webhook Ingestion**: Fastify `/webhook/billing` acknowledges Evolution API events with `200 OK` in <10ms and processes AI/PDF work asynchronously.
- **Single-Chat Unified Router**: Routes bill extraction, `1`/`2`/`3` confirmation shorthand, `remind <name>`, and `?` Text-to-SQL analytics in one chat.
- **Multi-Tenant Isolation**: Resolves each store by `payload.instance` and scopes all DB queries by `tenant_id`.
- **Zero-Tunnel Cloud Gateway**: Caddy auto-provisions Let's Encrypt HTTPS (`:443`) and proxies `/webhook/*`, `/onboard*`, and `/health` while keeping Evolution, Postgres, and Redis private.
- **Security**: `x-webhook-secret` verification, per-IP rate limiting, owner-phone checks on all routes, read-only SQL sandboxing, and UUID invoice filenames.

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
        BucketMedia[("Storage: billing-media (Private)")]
        BucketPDF[("Storage: invoices (PDF Receipts)")]
    end

    User -->|"Voice / Image / Text / Commands"| Evo
    User -->|"Scan QR / Pairing Code"| Caddy --> Onboard
    Evo -->|"Webhook POST + x-webhook-secret"| Webhook
    Webhook --> Router

    Router -->|"Bill Ingestion"| Extractor --> StateEngine
    StateEngine -->|"Save Tenant Draft"| DB
    StateEngine -->|"Send Review Card"| Evo

    Router -->|"Reply 1 / 2 / 3"| StateEngine
    StateEngine -->|"Finalize Paid / Udhaar"| DB
    StateEngine -->|"Generate Receipt"| PDFGen
    PDFGen -->|"Save PDF"| BucketPDF
    PDFGen -->|"Send PDF to Customer"| Evo

    Router -->|"Analytics Query"| ManagerSQL -->|"Tenant-Scoped SELECT"| DB
    ManagerSQL -->|"Summary"| Evo

    Router -->|"remind name"| Reminders -->|"Fetch Debt"| DB
    Reminders -->|"Send Reminder"| Evo

    Extractor -.->|"Offload Media"| BucketMedia
    Evo -->|"Deliver"| User
```

---

## Key Features

- **Multimodal & Vernacular**: Parses voice notes (`.ogg`/`.opus`), receipt images, and text; understands English, Hindi, and Telugu (`paid`, `jama`, `udhaar`, `baki`, `ivvali`).
- **3-Tier Customer CRM**: Classifies **Existing** (shows live unpaid debt), **New**, and **Anonymous Walk-in** (blocks Udhaar credit).
- **Atomic State Engine**: Single active draft per owner (`superseded`), `1`/`2`/`3` shorthand, 60s finalization lock, and quantity-prefix protection (`"2 cold drinks 80"`).
- **PDFKit Invoicing & Reminders**: Sends PDFs only to customers with deliverable numbers (zero owner PDF spam); supports `remind <name>`.
- **Read-Only Text-to-SQL**: `SELECT`-only, blocks DML/DDL & system schemas, `SET TRANSACTION READ ONLY`, 3000ms timeout, mandatory `tenant_id` filter.
- **Self-Serve `/onboard`**: Connect any number of store WhatsApp accounts via live QR or 8-digit pairing code.

---

## Quickstart & Deployment

### 1. Gather Credentials
- **Supabase** (Free plan is enough; leave all scaling/add-ons, Auth, Realtime, and Edge Functions **OFF**):
  - **Connect → Server**: Copy `SUPABASE_URL` and **`SUPABASE_SECRET_KEY`** (`sb_secret_...`) *(never use `SUPABASE_PUBLISHABLE_KEY`)*.
  - **Connect → Direct Connection string → Shared pooler**: Copy the IPv4 pooler URI (`postgres.<ref>:<DB_PASS>@aws-...pooler.supabase.com:5432/postgres`, **no brackets** around password) $\rightarrow$ `ADMIN_DATABASE_URL`.
  - *(Optional strict read-only)* Run [`docs/MIGRATION_READONLY.sql`](docs/MIGRATION_READONLY.sql) in SQL Editor, then swap `postgres.<ref>` with `readonly_user.<ref>` $\rightarrow$ `READONLY_DATABASE_URL`.
- **Gemini API Key**: [aistudio.google.com](https://aistudio.google.com) → **Get API key**.
- **SSH Public Key** (for Azure):
  ```bash
  cat ~/.ssh/id_ed25519.pub
  # If missing, generate first: ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519
  ```

### 2. Configure `.env`
```bash
git clone https://github.com/goutham2222/ai-billing-agent.git
cd ai-billing-agent
cp .env.example .env
```
Fill in `.env` with your `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ADMIN_DATABASE_URL`, `READONLY_DATABASE_URL`, and `STORE_OWNER_PHONE`. *(Never put real secrets in `.env.example`.)*

### 3. Deploy (Pick One Path)

#### Option A1: 1-Command Azure Deploy from `.env` (Recommended)
Requires [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) logged in (`az login`). Reads `.env`, auto-generates random secrets, and deploys `Standard_D2s_v4` in `eastus`:
```bash
npm install
npm run deploy:azure
```
Wait ~3 minutes for `cloud-init` + TLS, then check the printed `Health Check` URL. **Skip Option A2 & Option B.**

#### Option A2: 1-Click Azure Portal Button
[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fgoutham2222%2Fai-billing-agent%2Fmain%2Finfra%2Fazure%2Fazuredeploy.json)

- **Resource group**: Click **Create new** (e.g. `ai-billing-rg`).
- **Region**: `eastus`, `centralus`, `westus`, `canadacentral`, or `mexicocentral`.
- **VM Size**: Keep `Standard_D2s_v4`.
- **Secrets**: Paste from `.env` and generate random strings (`openssl rand -hex 24`) for `evolutionApiKey`, `webhookSecret`, `adminApiKey`, `postgresPassword`.
- Wait ~3 minutes and verify `https://<dnsLabelPrefix>.<region>.cloudapp.azure.com/health`. **Skip Option B.**

#### Option B: Local Development Only
Requires **Node.js 22+** and **Docker**:
```bash
npm install
docker compose -f infra/docker-compose.yml up -d
npm run dev
```

### 4. Connect Store WhatsApp (`/onboard`)
1. Open `https://<your-azure-host>/onboard` (or `http://localhost:3000/onboard`).
2. Enter **Store Name**, **Store Owner WhatsApp Number** (merchant's number, e.g. `919550145675`), and `ADMIN_API_KEY`.
3. Click **Generate WhatsApp QR**, then on the **bot phone** open **WhatsApp → Linked Devices → Link a Device** and scan.

### 5. Test Drive (From Merchant WhatsApp)
| Test | Send Message | Expected Result |
| :--- | :--- | :--- |
| **Bill + Paid** | `Ramesh 9876543210 2 sugar 90, 1 oil 160 paid` $\rightarrow$ `1` | Draft card $\rightarrow$ PAID confirmation + PDF to Ramesh |
| **Walk-in Guard** | `2 cold drinks 80` $\rightarrow$ `2` $\rightarrow$ `3` | Blocks Udhaar for anonymous walk-in; `3` discards |
| **Analytics** | `? Who owes more than 500 rupees?` | Tenant-scoped read-only SQL summary |
| **Reminder** | `remind Ramesh` | Sends localized payment reminder to customer |
| **Clean DB** | `npm run db:clean` *(local terminal)* | Resets tables, sequence, and storage buckets |

---

## Database Schema

Auto-created on boot when `ADMIN_DATABASE_URL` is set (`src/db/migrate.ts`):
- **`tenants`**: `id (UUID PK)`, `store_name`, `instance_name (UNIQUE)`, `owner_phone`, `created_at`
- **`customers`**: `id (UUID PK)`, `tenant_id (FK)`, `name`, `phone`, `preferred_language`, `created_at`
- **`bills`**: `id (UUID PK)`, `tenant_id (FK)`, `bill_no (SERIAL)`, `customer_id (FK)`, `total_amount`, `items (JSONB)`, `image_url`, `pdf_url`, `payment_status`, `created_at`
- **`pending_actions`**: `whatsapp_message_id (PK)`, `tenant_id (FK)`, `bill_data (JSONB)`, `owner_phone`, `status`, `created_at`

---

## Project Structure

```text
src/
├── config/env.ts                      # Zod env validation
├── db/migrate.ts                      # Idempotent Postgres schema & bucket setup
├── lib/
│   ├── db-readonly.ts                 # Read-only PG pool + URL normalizer
│   ├── evolution.ts                   # Evolution API v2 WhatsApp client
│   ├── evolution-bootstrap.ts         # Auto-creates instances & registers webhooks
│   ├── gemini.ts                      # Gemini client with fallbacks & backoff
│   ├── security.ts                    # Webhook auth, rate limiter, owner/group checks
│   └── supabase.ts                    # Supabase admin client
├── modules/
│   ├── billing/                       # bridge, extractor, routes, schemas, state
│   ├── invoicing/                     # pdf-generator, reminders, storage
│   ├── manager/                       # executor, routes, schema-context, sql-generator
│   ├── routing/classifier.ts          # Unified intent classifier
│   └── tenants/                       # onboard-routes (/onboard), service
├── types/evolution.ts                 # Webhook payload types
└── index.ts                           # Fastify bootstrap
```
