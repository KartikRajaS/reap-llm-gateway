import cron, { ScheduledTask } from 'node-cron';
import {
  CatalogModelConfig,
  ProviderConfig,
  ProviderId,
} from '../config/freeTierCatalog';
import { getProviderAdapter, mergeDiscoveredModels } from '../providers/provider.registry';
import { ICacheyStore } from '../storage/cachey.interface';
import { decryptSecret } from '../storage/crypto';
import { AuditLoggerService } from './auditLogger.service';
import { CircuitBreakerService } from './circuitBreaker.service';
import { QuotaService } from './quota.service';
import { extractBaseUrlHostname } from './validator.service';

export class CatalogSyncService {
  private tasks: ScheduledTask[] = [];

  constructor(
    private store: ICacheyStore,
    private quotaService: QuotaService,
    private circuitBreaker: CircuitBreakerService,
    private auditLogger: AuditLoggerService,
  ) {}

  async syncDailyMasterCatalog(): Promise<{
    syncedAt: string;
    totalModels: number;
    syncedProviders: ProviderId[];
  }> {
    const [providers, keys, currentModels, quarantines] = await Promise.all([
      this.store.getProviders(),
      this.store.getApiKeys(),
      this.store.getModels(),
      this.store.getAllQuarantines(),
    ]);
    const quarantinedKeys = new Set(
      quarantines.filter((q) => q.status === 'QUARANTINED').map((q) => q.key),
    );

    const providerList = providers || [];
    const existingModels = currentModels || [];
    const nextModels: CatalogModelConfig[] = [];
    const syncedProviders: ProviderId[] = [];

    const settings = await this.store.getGatewaySettings();
    const keylessOptIn = settings?.routing.keylessOptIn ?? false;

    for (const provider of providerList) {
      const providerModels = existingModels.filter((m) => m.providerId === provider.id);

      if (!provider.enabled || provider.deprecated) {
        nextModels.push(...providerModels);
        continue;
      }

      if (provider.authMode === 'keyless' && !keylessOptIn) {
        nextModels.push(...providerModels);
        continue;
      }

      const candidateKeys = keys.filter(
        (k) =>
          k.providerId === provider.id &&
          !k.ignored &&
          k.status === 'ACTIVE',
      );

      let apiKeyPlain = '';
      let hasUsableKey = !provider.requiresApiKey;
      if (provider.requiresApiKey) {
        const currentHost = extractBaseUrlHostname(provider);
        for (const candidateKey of candidateKeys) {
          if (candidateKey.pinnedHost && currentHost && candidateKey.pinnedHost !== currentHost) {
            continue;
          }
          try {
            apiKeyPlain = decryptSecret(candidateKey.encryptedKey);
            hasUsableKey = true;
            break;
          } catch {
            // Skip unreadable key
          }
        }
      }

      if (provider.requiresApiKey && !hasUsableKey) {
        nextModels.push(...providerModels);
        continue;
      }

      try {
        const adapter = getProviderAdapter(provider.id);
        const discovered = await adapter.listModels(provider, apiKeyPlain);
        const merged = mergeDiscoveredModels({
          provider,
          discovered,
          existingModels,
          quarantinedKeys,
        });
        nextModels.push(...merged);
        syncedProviders.push(provider.id);
      } catch (err) {
        this.auditLogger.logSystem('warn', 'Catalog sync failed for provider; keeping existing seed/models', {
          providerId: provider.id,
          error: err instanceof Error ? err.message : String(err),
        });
        nextModels.push(...providerModels);
      }
    }

    const syncedAt = new Date().toISOString();
    await this.store.saveModels(nextModels);
    await this.store.saveMasterCatalog({ models: nextModels, syncedAt });
    this.auditLogger.emitDashboardEvent('sync', { syncedAt, syncedProviders, totalModels: nextModels.length });
    this.auditLogger.logSystem('info', 'Master free-model catalog synced', {
      syncedAt,
      syncedProviders,
      totalModels: nextModels.length,
    });

    return { syncedAt, totalModels: nextModels.length, syncedProviders };
  }

  startScheduler(): void {
    this.stopScheduler();

    // 00:05 UTC: refresh working models, reset UTC daily counters, clear expired 404 quarantines
    const utcTask = cron.schedule(
      '5 0 * * *',
      async () => {
        try {
          this.auditLogger.logSystem('info', 'Running 00:05 UTC daily catalog sync & quota reset');
          await this.circuitBreaker.clearDaily404Quarantines();
          await this.quotaService.resetDailyQuotasByTimezone('UTC');
          await this.syncDailyMasterCatalog();
        } catch (err) {
          this.auditLogger.logSystem('error', '00:05 UTC cron failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
      { timezone: 'UTC' },
    );

    // 00:05 America/Los_Angeles: reset Google AI Studio RPD counters
    const pacificTask = cron.schedule(
      '5 0 * * *',
      async () => {
        try {
          this.auditLogger.logSystem('info', 'Running 00:05 America/Los_Angeles Google AI Studio RPD reset');
          await this.quotaService.resetDailyQuotasByTimezone('America/Los_Angeles');
        } catch (err) {
          this.auditLogger.logSystem('error', '00:05 Pacific cron failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
      { timezone: 'America/Los_Angeles' },
    );

    this.tasks.push(utcTask, pacificTask);
  }

  stopScheduler(): void {
    for (const task of this.tasks) {
      task.stop();
    }
    this.tasks = [];
  }
}
