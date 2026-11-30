@description('Azure region (restricted to Azure for Students allowed regions)')
@allowed([
  'eastus'
  'centralus'
  'westus'
  'canadacentral'
  'mexicocentral'
])
param location string = 'eastus'

@description('VM size (2 vCPU SKUs with active quota on Azure for Students)')
@allowed([
  'Standard_D2s_v4'
  'Standard_D2as_v4'
  'Standard_B2s_v2'
])
param vmSize string = 'Standard_D2s_v4'

@description('Unique DNS label prefix for <prefix>.<region>.cloudapp.azure.com')
param dnsLabelPrefix string

@description('SSH admin username')
param adminUsername string = 'azureuser'

@description('SSH public key for VM login')
param sshPublicKey string

@description('Git repository URL to deploy')
param repoUrl string = 'https://github.com/goutham2222/ai-billing-agent.git'

@secure()
@description('Google Gemini API Key')
param geminiApiKey string

@description('Supabase Project URL')
param supabaseUrl string

@secure()
@description('Supabase Service Role Key')
param supabaseServiceRoleKey string

@secure()
@description('Optional: Supabase Admin Postgres URL for auto schema migration on boot')
param adminDatabaseUrl string = ''

@secure()
@description('Optional: Supabase Read-Only Postgres URL for Manager Text-to-SQL')
param readonlyDatabaseUrl string = ''

@description('Default Store Owner WhatsApp number (with country code, e.g. 919876543210)')
param storeOwnerPhone string

@secure()
@description('Evolution API Key (used internally between Fastify and Evolution)')
param evolutionApiKey string

@secure()
@description('Webhook secret header (x-webhook-secret) to authenticate Evolution webhooks')
param webhookSecret string

@secure()
@description('Admin invite key to protect the /onboard merchant QR portal')
param adminApiKey string

@secure()
@description('Internal Postgres password for Evolution API container')
param postgresPassword string

var vnetName = 'ai-billing-vnet'
var nsgName = 'ai-billing-nsg'
var publicIpName = 'ai-billing-pip'
var nicName = 'ai-billing-nic'
var vmName = 'ai-billing-vm'
var fqdn = '${dnsLabelPrefix}.${location}.cloudapp.azure.com'

var cloudInitScript = '''#cloud-config
package_update: true
packages:
  - ca-certificates
  - curl
  - git
  - docker.io
  - docker-compose-v2

runcmd:
  - systemctl enable --now docker
  - usermod -aG docker ${adminUsername}
  - git clone ${repoUrl} /opt/ai-billing-agent
  - |
    cat <<'EOF' > /opt/ai-billing-agent/.env
    NODE_ENV=production
    FASTIFY_PORT=3000
    PUBLIC_DOMAIN=${fqdn}
    PUBLIC_BASE_URL=https://${fqdn}
    EVOLUTION_API_URL=http://evolution_api:8080
    EVOLUTION_API_KEY=${evolutionApiKey}
    BILLING_INSTANCE_NAME=billing-bot
    MANAGER_INSTANCE_NAME=manager-bot
    SUPABASE_URL=${supabaseUrl}
    SUPABASE_SERVICE_ROLE_KEY=${supabaseServiceRoleKey}
    SUPABASE_STORAGE_BUCKET=billing-media
    GEMINI_API_KEY=${geminiApiKey}
    GEMINI_MODEL=gemini-3.8-flash
    ADMIN_DATABASE_URL=${adminDatabaseUrl}
    READONLY_DATABASE_URL=${readonlyDatabaseUrl}
    STORE_OWNER_PHONE=${storeOwnerPhone}
    WEBHOOK_SECRET=${webhookSecret}
    ADMIN_API_KEY=${adminApiKey}
    POSTGRES_USER=evolution
    POSTGRES_PASSWORD=${postgresPassword}
    POSTGRES_DB=evolution
    EOF
  - chmod 600 /opt/ai-billing-agent/.env
  - cd /opt/ai-billing-agent && docker compose --env-file .env -f infra/docker-compose.prod.yml up -d --build
'''

resource nsg 'Microsoft.Network/networkSecurityGroups@2023-09-01' = {
  name: nsgName
  location: location
  properties: {
    securityRules: [
      {
        name: 'AllowSSH'
        properties: {
          priority: 1000
          protocol: 'Tcp'
          access: 'Allow'
          direction: 'Inbound'
          sourceAddressPrefix: '*'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '22'
        }
      }
      {
        name: 'AllowHTTP'
        properties: {
          priority: 1010
          protocol: 'Tcp'
          access: 'Allow'
          direction: 'Inbound'
          sourceAddressPrefix: '*'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '80'
        }
      }
      {
        name: 'AllowHTTPS'
        properties: {
          priority: 1020
          protocol: 'Tcp'
          access: 'Allow'
          direction: 'Inbound'
          sourceAddressPrefix: '*'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '443'
        }
      }
    ]
  }
}

resource publicIp 'Microsoft.Network/publicIPAddresses@2023-09-01' = {
  name: publicIpName
  location: location
  sku: {
    name: 'Standard'
  }
  properties: {
    publicIPAllocationMethod: 'Static'
    dnsSettings: {
      domainNameLabel: dnsLabelPrefix
    }
  }
}

resource vnet 'Microsoft.Network/virtualNetworks@2023-09-01' = {
  name: vnetName
  location: location
  properties: {
    addressSpace: {
      addressPrefixes: ['10.0.0.0/16']
    }
    subnets: [
      {
        name: 'default'
        properties: {
          addressPrefix: '10.0.0.0/24'
          networkSecurityGroup: {
            id: nsg.id
          }
        }
      }
    ]
  }
}

resource nic 'Microsoft.Network/networkInterfaces@2023-09-01' = {
  name: nicName
  location: location
  properties: {
    ipConfigurations: [
      {
        name: 'ipconfig1'
        properties: {
          subnet: {
            id: vnet.properties.subnets[0].id
          }
          privateIPAllocationMethod: 'Dynamic'
          publicIPAddress: {
            id: publicIp.id
          }
        }
      }
    ]
  }
}

resource vm 'Microsoft.Compute/virtualMachines@2023-09-01' = {
  name: vmName
  location: location
  properties: {
    hardwareProfile: {
      vmSize: vmSize
    }
    osProfile: {
      computerName: vmName
      adminUsername: adminUsername
      customData: base64(cloudInitScript)
      linuxConfiguration: {
        disablePasswordAuthentication: true
        ssh: {
          publicKeys: [
            {
              path: '/home/${adminUsername}/.ssh/authorized_keys'
              keyData: sshPublicKey
            }
          ]
        }
      }
    }
    storageProfile: {
      imageReference: {
        publisher: 'Canonical'
        offer: 'ubuntu-24_04-lts'
        sku: 'server'
        version: 'latest'
      }
      osDisk: {
        createOption: 'FromImage'
        managedDisk: {
          storageAccountType: 'StandardSSD_LRS'
        }
        diskSizeGB: 30
      }
    }
    networkProfile: {
      networkInterfaces: [
        {
          id: nic.id
        }
      ]
    }
  }
}

output publicUrl string = 'https://${fqdn}'
output onboardPortalUrl string = 'https://${fqdn}/onboard'
output healthCheckUrl string = 'https://${fqdn}/health'
