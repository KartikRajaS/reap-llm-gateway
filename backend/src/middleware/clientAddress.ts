import dns from 'dns';
import net from 'net';
import { Request } from 'express';
import { env } from '../config/env';

/** Runtime access policy. Built from env by default; tests pass their own. */
export interface AccessPolicy {
  allowOpenAccess: boolean;
  trustedProxies: string[];
  localPeerHosts: string[];
  publishedBindAddr: string;
  resolveClientAddress?: (req: Request) => string;
}

export function buildAccessPolicyFromEnv(): AccessPolicy {
  return {
    allowOpenAccess: env.allowOpenAccess,
    trustedProxies: env.trustedProxies,
    localPeerHosts: env.localPeerHosts,
    publishedBindAddr: env.publishedBindAddr,
  };
}

/** Strip IPv4-mapped IPv6 prefix and surrounding brackets; lowercase. */
export function normalizeAddress(addr: string): string {
  let value = (addr || '').trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (value.startsWith('::ffff:') && net.isIPv4(value.slice(7))) value = value.slice(7);
  return value;
}

export function isLoopback(addr: string): boolean {
  const value = normalizeAddress(addr);
  if (value === '') return false;
  if (value === '::1') return true;
  return net.isIPv4(value) && value.startsWith('127.');
}

/** Address the request really came from, as seen by Express. Forwarding headers are already filtered by `trust proxy`. */
export function defaultClientAddress(req: Request): string {
  return normalizeAddress(req.ip || req.socket.remoteAddress || '');
}

/**
 * Set of IPs, CIDRs and hostnames. Literal entries are fixed. Hostname entries are resolved
 * on each refresh, and the resolved set is rebuilt from scratch so addresses that stop
 * resolving (for example a container IP reused after restart) are no longer trusted.
 * On lookup failure the last good addresses for that host are kept.
 */
export class PeerSet {
  private literals: net.BlockList;
  private current: net.BlockList;
  private hostAddrs = new Map<string, string[]>();
  private lastWarning = new Map<string, string>();
  private entries: string[];
  private timer: NodeJS.Timeout | null = null;

  constructor(entries: string[]) {
    this.entries = entries;
    this.literals = new net.BlockList();
    for (const entry of entries) {
      if (entry.includes('/')) {
        const [ip, bits] = entry.split('/');
        if (!net.isIP(ip)) throw new Error(`Invalid CIDR in peer list: ${entry}`);
        this.literals.addSubnet(normalizeAddress(ip), Number(bits), net.isIPv6(ip) ? 'ipv6' : 'ipv4');
      } else if (net.isIP(entry)) {
        this.literals.addAddress(normalizeAddress(entry), net.isIPv6(entry) ? 'ipv6' : 'ipv4');
      } else if (/^[a-z0-9.-]+$/i.test(entry)) {
        this.hostAddrs.set(entry.toLowerCase(), []);
      } else {
        throw new Error(`Invalid entry in peer list: ${entry}`);
      }
    }
    this.current = this.rebuild();
  }

  matches(addr: string): boolean {
    const value = normalizeAddress(addr);
    if (!value || !net.isIP(value)) return false;
    return this.current.check(value, net.isIPv6(value) ? 'ipv6' : 'ipv4');
  }

  private rebuild(): net.BlockList {
    const next = new net.BlockList();
    for (const rule of this.literalRules()) {
      if (rule.kind === 'address') next.addAddress(rule.value, rule.family);
      else next.addSubnet(rule.value, rule.prefix, rule.family);
    }
    for (const addrs of this.hostAddrs.values()) {
      for (const addr of addrs) next.addAddress(addr, net.isIPv6(addr) ? 'ipv6' : 'ipv4');
    }
    return next;
  }

  private literalRules(): Array<
    | { kind: 'address'; value: string; family: 'ipv4' | 'ipv6' }
    | { kind: 'subnet'; value: string; prefix: number; family: 'ipv4' | 'ipv6' }
  > {
    const rules: ReturnType<PeerSet['literalRules']> = [];
    for (const entry of this.entries) {
      if (entry.includes('/')) {
        const [ip, bits] = entry.split('/');
        rules.push({ kind: 'subnet', value: normalizeAddress(ip), prefix: Number(bits), family: net.isIPv6(ip) ? 'ipv6' : 'ipv4' });
      } else if (net.isIP(entry)) {
        rules.push({ kind: 'address', value: normalizeAddress(entry), family: net.isIPv6(entry) ? 'ipv6' : 'ipv4' });
      }
    }
    return rules;
  }

  /** Resolve hostnames and rebuild the set. A failed lookup keeps that host's last good addresses. */
  async refresh(logWarn: (msg: string) => void = () => {}): Promise<void> {
    for (const host of this.hostAddrs.keys()) {
      try {
        const records = await dns.promises.lookup(host, { all: true });
        this.hostAddrs.set(host, records.map((r) => normalizeAddress(r.address)));
        this.lastWarning.delete(host);
      } catch (err) {
        const message = `Peer host ${host} did not resolve; keeping last good addresses (${(err as Error).message})`;
        // Warn once per change, not once per refresh tick.
        if (this.lastWarning.get(host) !== message) {
          this.lastWarning.set(host, message);
          logWarn(message);
        }
      }
    }
    this.current = this.rebuild();
  }

  /**
   * Start refresh. Hosts that have never resolved are retried every `retryMs` (default 2 s) so a
   * peer that starts after the gateway (compose starts the gateway first) is trusted quickly.
   * Once every host has resolved, refresh runs every `intervalMs` (default 60 s).
   * The timer is unref'd so it never holds the process.
   */
  start(intervalMs = 60_000, logWarn?: (msg: string) => void, retryMs = 2_000): void {
    if (this.hostAddrs.size === 0 || this.timer) return;
    const tick = async () => {
      await this.refresh(logWarn);
      const allResolved = [...this.hostAddrs.values()].every((addrs) => addrs.length > 0);
      this.timer = setTimeout(() => void tick(), allResolved ? intervalMs : retryMs);
      this.timer.unref();
    };
    void tick();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

export interface ResolvedPeers {
  trustedProxies: PeerSet;
  localPeers: PeerSet;
  start(logWarn?: (msg: string) => void): void;
  stop(): void;
}

export function createResolvedPeers(policy: AccessPolicy): ResolvedPeers {
  const trustedProxies = new PeerSet(policy.trustedProxies);
  const localPeers = new PeerSet(policy.localPeerHosts);
  return {
    trustedProxies,
    localPeers,
    start(logWarn) {
      trustedProxies.start(60_000, logWarn);
      localPeers.start(60_000, logWarn);
    },
    stop() {
      trustedProxies.stop();
      localPeers.stop();
    },
  };
}

/**
 * Local caller rule (data-model §3):
 * loopback always; a named local peer (e.g. the Docker host) only when the gateway's
 * published bind address is itself loopback, so it is never reachable from the network.
 */
export function isLocalCaller(addr: string, policy: AccessPolicy, localPeers: PeerSet): boolean {
  if (isLoopback(addr)) return true;
  return isLoopback(policy.publishedBindAddr) && localPeers.matches(addr);
}
