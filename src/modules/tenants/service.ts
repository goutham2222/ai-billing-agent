import { supabase } from '../../lib/supabase.js';
import { env } from '../../config/env.js';

export interface TenantContext {
  id: string | null;
  storeName: string;
  instanceName: string;
  ownerPhone: string;
}

/**
 * Resolves a tenant from an Evolution API instance name.
 * Falls back to the default single-tenant env configuration for BILLING_INSTANCE_NAME / MANAGER_INSTANCE_NAME.
 */
export async function resolveTenantByInstance(instanceName: string): Promise<TenantContext | null> {
  const { data: tenant, error } = await supabase
    .from('tenants')
    .select('id, store_name, instance_name, owner_phone')
    .eq('instance_name', instanceName)
    .maybeSingle();

  if (!error && tenant) {
    return {
      id: tenant.id,
      storeName: tenant.store_name,
      instanceName: tenant.instance_name,
      ownerPhone: tenant.owner_phone,
    };
  }

  // Backward-compatible single-tenant fallback
  if (
    instanceName === env.BILLING_INSTANCE_NAME ||
    instanceName === env.MANAGER_INSTANCE_NAME
  ) {
    return {
      id: null,
      storeName: 'Kirana Store',
      instanceName,
      ownerPhone: env.STORE_OWNER_PHONE || '',
    };
  }

  return null;
}

/**
 * Creates or updates a merchant tenant record and returns its deterministic instance name.
 */
export async function createOrUpdateTenant(params: {
  storeName: string;
  ownerPhone: string;
}): Promise<TenantContext> {
  const cleanPhone = params.ownerPhone.replace(/[^0-9]/g, '');
  if (cleanPhone.length < 10) {
    throw new Error('A valid 10+ digit WhatsApp phone number is required');
  }

  const normalizedPhone =
    cleanPhone.length === 10 && /^[6-9]/.test(cleanPhone) ? `91${cleanPhone}` : cleanPhone;
  const instanceName = `store-${normalizedPhone.slice(-10)}`;

  const { data: existing } = await supabase
    .from('tenants')
    .select('id, store_name, instance_name, owner_phone')
    .eq('instance_name', instanceName)
    .maybeSingle();

  if (existing) {
    const { data: updated, error: updateErr } = await supabase
      .from('tenants')
      .update({
        store_name: params.storeName.trim(),
        owner_phone: normalizedPhone,
      })
      .eq('id', existing.id)
      .select('id, store_name, instance_name, owner_phone')
      .single();

    if (updateErr || !updated) {
      throw new Error(`Failed to update tenant: ${updateErr?.message}`);
    }

    return {
      id: updated.id,
      storeName: updated.store_name,
      instanceName: updated.instance_name,
      ownerPhone: updated.owner_phone,
    };
  }

  const { data: inserted, error: insertErr } = await supabase
    .from('tenants')
    .insert({
      store_name: params.storeName.trim(),
      instance_name: instanceName,
      owner_phone: normalizedPhone,
    })
    .select('id, store_name, instance_name, owner_phone')
    .single();

  if (insertErr || !inserted) {
    throw new Error(`Failed to create tenant: ${insertErr?.message}`);
  }

  return {
    id: inserted.id,
    storeName: inserted.store_name,
    instanceName: inserted.instance_name,
    ownerPhone: inserted.owner_phone,
  };
}
