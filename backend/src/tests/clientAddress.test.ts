import dns from 'dns';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGatewayApp } from '../app';
import {
  isLocalCaller,
  isLoopback,
  normalizeAddress,
  PeerSet,
  AccessPolicy,
} from '../middleware/clientAddress';
import { MemoryCacheyStore } from './memoryStore';

const policy = (over: Partial<AccessPolicy> = {}): AccessPolicy => ({
  allowOpenAccess: true,
  trustedProxies: [],
  localPeerHosts: [],
  publishedBindAddr: '',
  ...over,
});

describe('client address and local-caller rule (secure-by-default US2, research R2)', () => {
  it('normalizes IPv4-mapped IPv6 and brackets', () => {
    expect(normalizeAddress('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeAddress('[::1]')).toBe('::1');
  });

  it('treats loopback literals as local and private ranges as not local', () => {
    for (const a of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1']) expect(isLoopback(a)).toBe(true);
    for (const a of ['192.168.1.5', '10.0.0.2', '172.18.0.5', '']) expect(isLoopback(a)).toBe(false);
  });

  it('counts a named local peer only when the published bind address is loopback', () => {
    const peers = new PeerSet(['172.18.0.1']);
    expect(isLocalCaller('172.18.0.1', policy({ publishedBindAddr: '127.0.0.1' }), peers)).toBe(true);
    expect(isLocalCaller('172.18.0.1', policy({ publishedBindAddr: '0.0.0.0' }), peers)).toBe(false);
    expect(isLocalCaller('172.18.0.1', policy({ publishedBindAddr: '' }), peers)).toBe(false);
  });

  it('matches CIDR entries in the peer set', () => {
    const peers = new PeerSet(['10.0.0.0/8']);
    expect(peers.matches('10.4.5.6')).toBe(true);
    expect(peers.matches('11.0.0.1')).toBe(false);
  });

  it('express trust-proxy function trusts only named proxies (FR-005)', () => {
    const none = createGatewayApp(new MemoryCacheyStore(), { accessPolicy: policy() });
    const trustNone = none.app.get('trust proxy fn') as (addr: string) => boolean;
    expect(trustNone('127.0.0.1')).toBe(false);
    expect(trustNone('10.0.0.9')).toBe(false);

    const named = createGatewayApp(new MemoryCacheyStore(), { accessPolicy: policy({ trustedProxies: ['10.0.0.9'] }) });
    const trustNamed = named.app.get('trust proxy fn') as (addr: string) => boolean;
    expect(trustNamed('10.0.0.9')).toBe(true);
    expect(trustNamed('10.0.0.10')).toBe(false);
  });
});

describe('Peer resolution refresh (convergence T049, T054)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('drops an address that stops resolving and trusts the new one', async () => {
    const lookup = vi
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValueOnce([{ address: '10.1.1.1', family: 4 }] as never)
      .mockResolvedValueOnce([{ address: '10.2.2.2', family: 4 }] as never);
    const peers = new PeerSet(['peer.test']);
    await peers.refresh();
    expect(peers.matches('10.1.1.1')).toBe(true);
    await peers.refresh();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(peers.matches('10.1.1.1')).toBe(false);
    expect(peers.matches('10.2.2.2')).toBe(true);
  });

  it('keeps the last good addresses when a lookup fails', async () => {
    vi.spyOn(dns.promises, 'lookup')
      .mockResolvedValueOnce([{ address: '10.1.1.1', family: 4 }] as never)
      .mockRejectedValueOnce(new Error('ENOTFOUND'));
    const peers = new PeerSet(['peer.test']);
    await peers.refresh();
    await peers.refresh();
    expect(peers.matches('10.1.1.1')).toBe(true);
  });

  it('warns once per change, not once per failed refresh tick', async () => {
    vi.spyOn(dns.promises, 'lookup').mockRejectedValue(new Error('ENOTFOUND'));
    const warnings: string[] = [];
    const peers = new PeerSet(['peer.test']);
    await peers.refresh((m) => warnings.push(m));
    await peers.refresh((m) => warnings.push(m));
    await peers.refresh((m) => warnings.push(m));
    expect(warnings.length).toBe(1);
  });

  it('literal entries stay trusted through refreshes', async () => {
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([] as never);
    const peers = new PeerSet(['10.9.9.9', 'peer.test']);
    await peers.refresh();
    expect(peers.matches('10.9.9.9')).toBe(true);
  });
});

describe('Peer resolution startup retry (T057 finding)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('retries an unresolved host quickly until it resolves, so a late-starting proxy is trusted', async () => {
    vi.spyOn(dns.promises, 'lookup')
      .mockRejectedValueOnce(new Error('ENOTFOUND'))
      .mockResolvedValue([{ address: '10.4.4.4', family: 4 }] as never);
    const peers = new PeerSet(['reap-ui']);
    peers.start(60_000, undefined, 10);
    await new Promise((r) => setTimeout(r, 80));
    expect(peers.matches('10.4.4.4')).toBe(true);
    peers.stop();
  });
});
