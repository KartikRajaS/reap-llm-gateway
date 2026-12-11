import { describe, expect, it } from 'vitest';
import { assertPeerListSyntax, assertStartupSecrets, DEFAULT_DEV_ENCRYPTION_KEY, isValidPeerEntry } from '../config/env';

const STRONG = 'x'.repeat(40);

describe('Startup secret guard (secure-by-default US1, FR-001/FR-002)', () => {
  it('production + default key throws', () => {
    expect(() =>
      assertStartupSecrets({ nodeEnv: 'production', encryptionKey: DEFAULT_DEV_ENCRYPTION_KEY, allowOpenAccess: false }),
    ).toThrow(/public development default/);
  });

  it('production + 31-char key throws with length', () => {
    expect(() =>
      assertStartupSecrets({ nodeEnv: 'production', encryptionKey: 'a'.repeat(31), allowOpenAccess: false }),
    ).toThrow('ENCRYPTION_KEY must be at least 32 characters (got 31).');
  });

  it('production + 32-char non-default key passes with no warnings', () => {
    const result = assertStartupSecrets({ nodeEnv: 'production', encryptionKey: 'a'.repeat(32), allowOpenAccess: false });
    expect(result.warnings).toEqual([]);
  });

  it('development + default key warns and does not throw', () => {
    const result = assertStartupSecrets({ nodeEnv: 'development', encryptionKey: DEFAULT_DEV_ENCRYPTION_KEY, allowOpenAccess: false });
    expect(result.warnings.length).toBe(1);
  });

  it('production + ALLOW_OPEN_ACCESS warns and starts', () => {
    const result = assertStartupSecrets({ nodeEnv: 'production', encryptionKey: STRONG, allowOpenAccess: true });
    expect(result.warnings.join(' ')).toMatch(/ALLOW_OPEN_ACCESS=true in production/);
  });
});

describe('Peer list syntax check (convergence T052)', () => {
  it('accepts IPs, CIDRs and hostnames', () => {
    for (const e of ['10.0.0.1', '10.0.0.0/8', '::1', 'fd00::/8', 'reap-ui', 'host.docker.internal']) {
      expect(isValidPeerEntry(e)).toBe(true);
    }
  });

  it('rejects bad prefixes and junk', () => {
    for (const e of ['10.0.0.0/33', 'fd00::/129', '10.0.0/8', 'bad entry!', '']) {
      expect(isValidPeerEntry(e)).toBe(false);
    }
  });

  it('names the variable in the error', () => {
    expect(() => assertPeerListSyntax({ trustedProxies: ['ok'], localPeerHosts: ['10.0.0.0/99'] })).toThrow(
      /LOCAL_PEER_HOSTS has an invalid entry "10.0.0.0\/99"/,
    );
    expect(() => assertPeerListSyntax({ trustedProxies: ['bad entry!'], localPeerHosts: [] })).toThrow(
      /TRUSTED_PROXIES/,
    );
  });
});
