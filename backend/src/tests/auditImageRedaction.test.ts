import { describe, expect, it } from 'vitest';
import { AuditLoggerService, redactSecretsInText } from '../core/auditLogger.service';
import { getDefaultGatewaySettings } from '../config/freeTierCatalog';
import { MemoryCacheyStore } from './memoryStore';

const MB = 1024 * 1024;
const bigPayload = 'QUJD'.repeat((13 * MB) / 4); // ~13 MB of base64
const dataUri = `data:image/jpeg;base64,${bigPayload}`;

describe('audit log keeps image bytes out (spec FR-011, contracts C5)', () => {
  it('redactSecretsInText replaces a data URI with a type and size placeholder', () => {
    const out = redactSecretsInText(`before ${dataUri} after`);
    expect(out).not.toContain('QUJDQUJD');
    expect(out).toMatch(/\[data:image\/jpeg;base64, ~\d+ bytes omitted\]/);
    expect(out.startsWith('before ')).toBe(true);
    expect(out.endsWith(' after')).toBe(true);
  });

  async function storedPrompt(bodyMode: 'redacted' | 'metadata_only' | 'full', redact: boolean) {
    const store = new MemoryCacheyStore();
    const settings = getDefaultGatewaySettings({
      gatewayApiKeys: [],
      redactSecretsInLogs: redact,
      logRetentionMax: 5000,
      maxFailoverHops: 4,
    });
    settings.security.auditBodyMode = bodyMode;
    settings.security.redactSecretsInLogs = redact;
    await store.saveGatewaySettings(settings);
    const logger = new AuditLoggerService(store);
    await logger.recordRequestAudit({
      prompt: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this?' },
            { type: 'image_url', image_url: { url: dataUri } },
          ],
        },
      ],
      output: 'a cat',
      totalTokens: 0,
      attempts: [],
    } as never);
    const page = await store.queryAuditLogs({ page: 1, pageSize: 10 } as never);
    return JSON.stringify(page);
  }

  it('redacted mode stores no image bytes but keeps the question text', async () => {
    const stored = await storedPrompt('redacted', true);
    expect(stored).not.toContain('QUJDQUJD');
    expect(stored).toContain('what is this?');
    expect(stored.length).toBeLessThan(10_000);
  });

  it('metadata_only mode stores no prompt at all', async () => {
    const stored = await storedPrompt('metadata_only', true);
    expect(stored).not.toContain('QUJDQUJD');
    expect(stored).not.toContain('what is this?');
  });
});
