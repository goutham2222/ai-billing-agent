import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { env } from '../config/env.js';

/**
 * Constant-time string comparison using SHA-256 digests so lengths never leak.
 */
function safeEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a).digest();
  const digestB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Verifies the shared webhook secret from `x-webhook-secret` header or `?secret=` query param.
 * Returns true if WEBHOOK_SECRET is not configured (local dev) or if the token matches.
 */
export function verifyWebhookSecret(request: FastifyRequest): boolean {
  if (!env.WEBHOOK_SECRET) {
    return true;
  }

  const headerSecret = request.headers['x-webhook-secret'];
  const querySecret = (request.query as Record<string, string | undefined>)?.secret;
  const candidate =
    typeof headerSecret === 'string'
      ? headerSecret
      : Array.isArray(headerSecret)
        ? headerSecret[0]
        : querySecret;

  if (!candidate) {
    return false;
  }

  return safeEqual(candidate, env.WEBHOOK_SECRET);
}

/**
 * Extracts the real numeric phone number from an Evolution message key,
 * preferring `remoteJidAlt` when WhatsApp uses `@lid` addressing mode.
 */
export function extractSenderPhone(key?: {
  remoteJid?: string;
  remoteJidAlt?: string;
}): string {
  if (!key) return '';
  const jid =
    key.remoteJid?.endsWith('@lid') && key.remoteJidAlt
      ? key.remoteJidAlt
      : key.remoteJid || key.remoteJidAlt || '';
  return jid.replace(/[^0-9]/g, '');
}

/**
 * Checks whether a WhatsApp remoteJid belongs to a group chat or broadcast/status feed.
 */
export function isGroupOrBroadcastJid(remoteJid?: string): boolean {
  if (!remoteJid) return false;
  return (
    remoteJid.endsWith('@g.us') ||
    remoteJid.endsWith('@broadcast') ||
    remoteJid === 'status@broadcast'
  );
}

/**
 * Checks whether the normalized sender phone matches the authorized store owner.
 * Accepts an optional expectedOwnerPhone override (used for multi-tenant stores).
 * If no owner phone is configured, allows requests (useful only for unconfigured local dev).
 */
export function isAuthorizedOwner(senderPhone: string, expectedOwnerPhone?: string): boolean {
  const rawOwner = expectedOwnerPhone ?? env.STORE_OWNER_PHONE;
  const ownerPhone = rawOwner ? rawOwner.replace(/[^0-9]/g, '') : '';
  if (!ownerPhone) {
    return true;
  }
  const cleanSender = senderPhone.replace(/[^0-9]/g, '');
  if (!cleanSender) {
    return false;
  }
  const ownerLast10 = ownerPhone.slice(-10);
  const senderLast10 = cleanSender.slice(-10);
  return cleanSender === ownerPhone || (ownerLast10.length === 10 && senderLast10 === ownerLast10);
}

interface RateBucket {
  count: number;
  resetAt: number;
}

/**
 * Lightweight in-memory sliding-window rate limiter keyed by client IP.
 */
export class InMemoryRateLimiter {
  private readonly buckets = new Map<string, RateBucket>();

  constructor(
    private readonly maxRequests = 120,
    private readonly windowMs = 60_000
  ) {}

  isAllowed(key: string): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
    const now = Date.now();
    const existing = this.buckets.get(key);

    if (!existing || now >= existing.resetAt) {
      if (this.buckets.size > 5000) {
        this.prune(now);
      }
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return { allowed: true, remaining: this.maxRequests - 1, retryAfterSeconds: 0 };
    }

    if (existing.count >= this.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      remaining: this.maxRequests - existing.count,
      retryAfterSeconds: 0,
    };
  }

  private prune(now: number): void {
    for (const [k, v] of this.buckets.entries()) {
      if (now >= v.resetAt) {
        this.buckets.delete(k);
      }
    }
  }
}
