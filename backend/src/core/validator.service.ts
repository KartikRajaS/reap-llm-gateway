import {
  GatewayAlert,
  ProviderConfig,
  StoredApiKey,
} from '../config/freeTierCatalog';
import { resolveProviderBaseUrl } from '../providers/openaiCompatible.adapter';
import { getProviderAdapter } from '../providers/provider.registry';
import { ICacheyStore } from '../storage/cachey.interface';
import { decryptSecret } from '../storage/crypto';
import { AuditLoggerService } from './auditLogger.service';

export function extractBaseUrlHostname(provider: ProviderConfig): string | null {
  try {
    return new URL(resolveProviderBaseUrl(provider)).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function getKeyRotationAge(
  key: Pick<StoredApiKey, 'createdAt'>,
  nowMs: number = Date.now(),
): { ageDays: number; rotationRecommended: boolean } {
  const createdMs = new Date(key.createdAt).getTime();
  if (!Number.isFinite(createdMs)) {
    return { ageDays: 0, rotationRecommended: false };
  }
  const ageDays = Math.max(0, Math.floor((nowMs - createdMs) / 86_400_000));
  return {
    ageDays,
    rotationRecommended: ageDays >= 90,
  };
}

export class ValidatorService {
  constructor(
    private store: ICacheyStore,
    private auditLogger: AuditLoggerService,
  ) {}

  async validateAllKeys(): Promise<StoredApiKey[]> {
    const [providers, keys] = await Promise.all([
      this.store.getProviders(),
      this.store.getApiKeys(),
    ]);
    if (!providers) return keys;

    const providerMap = new Map<string, ProviderConfig>(
      providers.map((p) => [p.id, p]),
    );

    const now = Date.now();
    const updatedKeys: StoredApiKey[] = [];

    for (const key of keys) {
      if (key.ignored && key.ignoreUntil && key.ignoreUntil <= now) {
        key.ignored = false;
        key.ignoreUntil = null;
      }

      if (key.ignored) {
        key.status = 'IGNORED';
        await this.store.removeAlertsForKey(key.id);
        updatedKeys.push(key);
        continue;
      }

      const provider = providerMap.get(key.providerId);
      if (!provider || !provider.enabled) {
        updatedKeys.push(key);
        continue;
      }

      const validated = await this.runValidation(provider, key);
      updatedKeys.push(validated);
    }

    await this.store.saveApiKeys(updatedKeys);
    this.auditLogger.emitDashboardEvent('alerts', await this.store.getAlerts());
    return updatedKeys;
  }

  async validateSingleKey(keyId: string): Promise<StoredApiKey | null> {
    const [providers, keys] = await Promise.all([
      this.store.getProviders(),
      this.store.getApiKeys(),
    ]);
    if (!providers) return null;

    const idx = keys.findIndex((k) => k.id === keyId);
    if (idx === -1) return null;

    const key = { ...keys[idx] };
    const provider = providers.find((p) => p.id === key.providerId);
    if (!provider) return null;

    if (key.ignored) {
      key.status = 'IGNORED';
      await this.store.removeAlertsForKey(key.id);
    } else {
      const validated = await this.runValidation(provider, key);
      keys[idx] = validated;
      await this.store.saveApiKeys(keys);
      this.auditLogger.emitDashboardEvent('alerts', await this.store.getAlerts());
      return validated;
    }

    keys[idx] = key;
    await this.store.saveApiKeys(keys);
    return key;
  }

  async ignoreKey(keyId: string, durationMinutes?: number): Promise<StoredApiKey | null> {
    const keys = await this.store.getApiKeys();
    const idx = keys.findIndex((k) => k.id === keyId);
    if (idx === -1) return null;

    const key = {
      ...keys[idx],
      ignored: true,
      status: 'IGNORED' as const,
      ignoreUntil:
        durationMinutes && durationMinutes > 0
          ? Date.now() + durationMinutes * 60_000
          : null,
    };
    keys[idx] = key;
    await this.store.saveApiKeys(keys);
    await this.store.removeAlertsForKey(key.id);
    this.auditLogger.emitDashboardEvent('alerts', await this.store.getAlerts());
    this.auditLogger.logSystem('info', 'API key ignored', {
      keyId: key.id,
      providerId: key.providerId,
      alias: key.alias,
      durationMinutes: durationMinutes ?? 'permanent',
    });
    return key;
  }

  async unignoreKey(keyId: string): Promise<StoredApiKey | null> {
    const keys = await this.store.getApiKeys();
    const idx = keys.findIndex((k) => k.id === keyId);
    if (idx === -1) return null;

    keys[idx] = {
      ...keys[idx],
      ignored: false,
      ignoreUntil: null,
      status: 'UNVERIFIED',
    };
    await this.store.saveApiKeys(keys);
    return this.validateSingleKey(keyId);
  }

  async markKeyInvalid(
    keyId: string,
    errorMessage: string,
    status: 'INVALID' | 'QUOTA_EXHAUSTED' = 'INVALID',
  ): Promise<void> {
    const keys = await this.store.getApiKeys();
    const idx = keys.findIndex((k) => k.id === keyId);
    if (idx === -1) return;

    const nowIso = new Date().toISOString();
    const updated: StoredApiKey = {
      ...keys[idx],
      status,
      lastError: errorMessage,
      failedAt: nowIso,
    };
    keys[idx] = updated;
    await this.store.saveApiKeys(keys);

    const alert: GatewayAlert = {
      id: `invalid-key:${updated.id}`,
      type: 'INVALID_KEY',
      providerId: updated.providerId,
      keyId: updated.id,
      keyAlias: updated.alias,
      maskedPreview: updated.maskedPreview,
      message: errorMessage,
      createdAt: nowIso,
    };
    await this.store.upsertAlert(alert);
    this.auditLogger.emitDashboardEvent('alerts', await this.store.getAlerts());
    this.auditLogger.logSystem('warn', `API key marked ${status}`, {
      providerId: updated.providerId,
      keyId: updated.id,
      alias: updated.alias,
      error: errorMessage,
    });
    void this.auditLogger.sendWebhookAlert({
      type: 'INVALID_KEY',
      providerId: updated.providerId,
      keyAlias: updated.alias,
      message: errorMessage,
    });
  }

  private async runValidation(
    provider: ProviderConfig,
    key: StoredApiKey,
  ): Promise<StoredApiKey> {
    const nowIso = new Date().toISOString();
    let plaintext = '';
    try {
      plaintext = decryptSecret(key.encryptedKey);
    } catch (err) {
      const msg = `Decryption failed: ${err instanceof Error ? err.message : String(err)}`;
      await this.store.upsertAlert({
        id: `invalid-key:${key.id}`,
        type: 'INVALID_KEY',
        providerId: key.providerId,
        keyId: key.id,
        keyAlias: key.alias,
        maskedPreview: key.maskedPreview,
        message: msg,
        createdAt: nowIso,
      });
      return {
        ...key,
        status: 'INVALID',
        lastError: msg,
        failedAt: nowIso,
        lastValidatedAt: nowIso,
      };
    }

    const currentHost = extractBaseUrlHostname(provider);
    if (key.pinnedHost && currentHost && key.pinnedHost !== currentHost) {
      const msg = `Pinned host mismatch: key locked to '${key.pinnedHost}', provider baseUrl targets '${currentHost}'`;
      await this.store.upsertAlert({
        id: `invalid-key:${key.id}`,
        type: 'INVALID_KEY',
        providerId: key.providerId,
        keyId: key.id,
        keyAlias: key.alias,
        maskedPreview: key.maskedPreview,
        message: msg,
        createdAt: nowIso,
      });
      return {
        ...key,
        status: 'INVALID',
        lastError: msg,
        failedAt: nowIso,
        lastValidatedAt: nowIso,
      };
    }

    const adapter = getProviderAdapter(provider.id);
    let result: { valid: boolean; statusCode?: number; error?: string };
    try {
      result = await adapter.validateKey(provider, plaintext);
    } catch (err) {
      result = {
        valid: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (result.valid) {
      await this.store.removeAlertsForKey(key.id);
      const age = getKeyRotationAge(key);
      if (age.rotationRecommended) {
        await this.store.upsertAlert({
          id: `rotation-due:${key.id}`,
          type: 'SYNC_WARNING',
          providerId: key.providerId,
          keyId: key.id,
          keyAlias: key.alias,
          maskedPreview: key.maskedPreview,
          message: `API key "${key.alias}" is ${age.ageDays} days old (>= 90d rotation recommended).`,
          createdAt: nowIso,
        });
        this.auditLogger.logSystem('warn', 'API key exceeds 90-day rotation threshold', {
          providerId: key.providerId,
          keyId: key.id,
          alias: key.alias,
          ageDays: age.ageDays,
        });
      }
      return {
        ...key,
        pinnedHost: key.pinnedHost || currentHost || undefined,
        status: 'ACTIVE',
        lastError: null,
        failedAt: null,
        lastValidatedAt: nowIso,
      };
    }

    const errorMessage = result.error || `Validation failed (status ${result.statusCode ?? 'unknown'})`;
    const nextStatus = result.statusCode === 402 ? 'QUOTA_EXHAUSTED' : 'INVALID';
    await this.store.upsertAlert({
      id: `invalid-key:${key.id}`,
      type: 'INVALID_KEY',
      providerId: key.providerId,
      keyId: key.id,
      keyAlias: key.alias,
      maskedPreview: key.maskedPreview,
      message: errorMessage,
      createdAt: nowIso,
    });
    this.auditLogger.logSystem('warn', 'Startup/on-demand key validation failed', {
      providerId: key.providerId,
      keyId: key.id,
      alias: key.alias,
      error: errorMessage,
    });

    return {
      ...key,
      status: nextStatus,
      lastError: errorMessage,
      failedAt: nowIso,
      lastValidatedAt: nowIso,
    };
  }
}
