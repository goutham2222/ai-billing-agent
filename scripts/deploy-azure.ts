import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import dotenv from 'dotenv';
import { deriveReadonlyDatabaseUrl } from '../src/lib/db-url.js';

dotenv.config();

function getRequiredEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    console.error(`❌ Missing required variable in .env: ${name}`);
    process.exit(1);
  }
  return val;
}

function getSshPublicKey(): string {
  const sshDir = path.join(os.homedir(), '.ssh');
  for (const file of ['id_ed25519.pub', 'id_rsa.pub']) {
    const fullPath = path.join(sshDir, file);
    if (fs.existsSync(fullPath)) {
      return fs.readFileSync(fullPath, 'utf8').trim();
    }
  }
  console.error('❌ No SSH public key found at ~/.ssh/id_ed25519.pub or ~/.ssh/id_rsa.pub.');
  console.error('   Generate one first: ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519');
  process.exit(1);
}

const location = process.env.AZURE_LOCATION || 'eastus';
const resourceGroup = process.env.AZURE_RESOURCE_GROUP || 'ai-billing-rg';
const vmSize = process.env.AZURE_VM_SIZE || 'Standard_D2s_v4';
const dnsLabelPrefix =
  process.env.AZURE_DNS_PREFIX || `kirana-billing-${crypto.randomBytes(3).toString('hex')}`;

const webhookSecret = process.env.WEBHOOK_SECRET?.trim() || crypto.randomBytes(24).toString('hex');
const adminApiKey = process.env.ADMIN_API_KEY?.trim() || crypto.randomBytes(16).toString('hex');
const postgresPassword =
  process.env.POSTGRES_PASSWORD?.trim() || crypto.randomBytes(16).toString('hex');
const evolutionApiKey =
  process.env.EVOLUTION_API_KEY?.trim() || crypto.randomBytes(24).toString('hex');

const adminDatabaseUrl = process.env.ADMIN_DATABASE_URL?.trim() || '';
const readonlyDbPassword = process.env.READONLY_DB_PASSWORD?.trim() || '';
const readonlyDatabaseUrl =
  process.env.READONLY_DATABASE_URL?.trim() ||
  (adminDatabaseUrl && readonlyDbPassword
    ? deriveReadonlyDatabaseUrl(adminDatabaseUrl, readonlyDbPassword)
    : '');

const params = {
  location: { value: location },
  vmSize: { value: vmSize },
  dnsLabelPrefix: { value: dnsLabelPrefix },
  sshPublicKey: { value: getSshPublicKey() },
  geminiApiKey: { value: getRequiredEnv('GEMINI_API_KEY') },
  supabaseUrl: { value: getRequiredEnv('SUPABASE_URL') },
  supabaseServiceRoleKey: { value: getRequiredEnv('SUPABASE_SERVICE_ROLE_KEY') },
  adminDatabaseUrl: { value: adminDatabaseUrl },
  readonlyDatabaseUrl: { value: readonlyDatabaseUrl },
  storeOwnerPhone: { value: process.env.STORE_OWNER_PHONE?.trim() || '' },
  evolutionApiKey: { value: evolutionApiKey },
  webhookSecret: { value: webhookSecret },
  adminApiKey: { value: adminApiKey },
  postgresPassword: { value: postgresPassword },
};

const tmpParamsFile = path.join(os.tmpdir(), `azure-params-${Date.now()}.json`);
fs.writeFileSync(tmpParamsFile, JSON.stringify(params), { mode: 0o600 });

try {
  console.log(`🚀 Ensuring resource group '${resourceGroup}' in '${location}'...`);
  execFileSync('az', ['group', 'create', '--name', resourceGroup, '--location', location, '-o', 'none'], {
    stdio: 'inherit',
  });

  console.log(`☁️  Deploying stack (${vmSize}) -> https://${dnsLabelPrefix}.${location}.cloudapp.azure.com ...`);
  const output = execFileSync(
    'az',
    [
      'deployment',
      'group',
      'create',
      '--resource-group',
      resourceGroup,
      '--template-file',
      'infra/azure/azuredeploy.json',
      '--parameters',
      `@${tmpParamsFile}`,
      '--query',
      'properties.outputs',
      '-o',
      'json',
    ],
    { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] }
  );

  const outputs = JSON.parse(output) as Record<string, { value: string }>;
  console.log('\n✅ Azure Deployment Complete!');
  console.log(`   Health Check : ${outputs.healthCheckUrl?.value}`);
  console.log(`   Onboard UI   : ${outputs.onboardPortalUrl?.value}`);
  console.log(`   ADMIN_API_KEY: ${adminApiKey}`);
  console.log('\n⏳ Wait ~3 minutes for cloud-init + Docker build + TLS before opening /onboard.');
} finally {
  if (fs.existsSync(tmpParamsFile)) {
    fs.unlinkSync(tmpParamsFile);
  }
}
