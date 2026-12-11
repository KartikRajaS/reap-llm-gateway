import cors from 'cors';
import express, { Express, NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import net from 'net';
import { env } from '../config/env';

const METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
  'fd00:ec2::254',
]);

const LOOPBACK_LITERALS = new Set(['127.0.0.1', 'localhost', 'host.docker.internal', '::1', '[::1]']);

function isPrivateOrBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function hextetsToIpv4(hHi: number, hLo: number): string {
  return `${(hHi >> 8) & 0xff}.${hHi & 0xff}.${(hLo >> 8) & 0xff}.${hLo & 0xff}`;
}

function parseIpv6Hextets(ip: string): number[] | null {
  const withoutBrackets = ip.replace(/^\[|\]$/g, '').toLowerCase();
  const zoneIdx = withoutBrackets.indexOf('%');
  const clean = zoneIdx === -1 ? withoutBrackets : withoutBrackets.slice(0, zoneIdx);
  if (!clean) return null;

  const doubleColonParts = clean.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (seg: string, allowTrailingIpv4: boolean): number[] | null => {
    if (!seg) return [];
    const tokens = seg.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes('.')) {
        if (!allowTrailingIpv4 || i !== tokens.length - 1) return null;
        const octets = tok.split('.').map((n) => (/^\d{1,3}$/.test(n) ? Number(n) : -1));
        if (octets.length !== 4 || octets.some((n) => n < 0 || n > 255)) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const hextets = parseSegment(doubleColonParts[0], true);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const left = parseSegment(doubleColonParts[0], false);
  const right = parseSegment(doubleColonParts[1], true);
  if (!left || !right) return null;
  const zeroCount = 8 - (left.length + right.length);
  if (zeroCount < 1) return null;
  return [...left, ...new Array<number>(zeroCount).fill(0), ...right];
}

function isBlockedIpv6(ip: string): boolean {
  const hextets = parseIpv6Hextets(ip);
  if (!hextets) return true;

  // Unspecified :: and Loopback ::1
  const firstSevenZero = hextets.slice(0, 7).every((h) => h === 0);
  if (firstSevenZero && (hextets[7] === 0 || hextets[7] === 1)) return true;

  // Link-local fe80::/10, Unique-local fc00::/7, Multicast ff00::/8
  const h0 = hextets[0];
  if ((h0 & 0xffc0) === 0xfe80) return true;
  if ((h0 & 0xfe00) === 0xfc00) return true;
  if ((h0 & 0xff00) === 0xff00) return true;

  // IPv4-mapped ::ffff:0:0/96
  if (
    hextets.slice(0, 5).every((h) => h === 0) &&
    hextets[5] === 0xffff
  ) {
    return isPrivateOrBlockedIpv4(hextetsToIpv4(hextets[6], hextets[7]));
  }

  // IPv4-compatible ::/96
  if (hextets.slice(0, 6).every((h) => h === 0)) {
    return isPrivateOrBlockedIpv4(hextetsToIpv4(hextets[6], hextets[7]));
  }

  // 6to4 2002::/16 (embedded IPv4 in h1, h2)
  if (h0 === 0x2002) {
    return isPrivateOrBlockedIpv4(hextetsToIpv4(hextets[1], hextets[2]));
  }

  // NAT64 well-known 64:ff9b::/96 (embedded IPv4 in h6, h7)
  if (
    h0 === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets.slice(2, 6).every((h) => h === 0)
  ) {
    return isPrivateOrBlockedIpv4(hextetsToIpv4(hextets[6], hextets[7]));
  }

  return false;
}

export class UnsafeUpstreamUrlError extends Error {
  public readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUpstreamUrlError';
  }
}

/**
 * Validate provider/webhook/proxy URLs against SSRF and cloud metadata endpoint threats.
 * Local runtimes require explicit literal loopback hosts (`127.0.0.1`, `localhost`, `host.docker.internal`).
 */
export function validateSafeUpstreamUrl(
  rawUrl: string,
  options?: { allowLoopbackHttp?: boolean; allowSocks5?: boolean; label?: string },
): URL {
  const label = options?.label || 'Upstream URL';
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new UnsafeUpstreamUrlError(`${label} is not a valid URL`);
  }

  const allowedProtocols = new Set(['https:', 'http:']);
  if (options?.allowSocks5) allowedProtocols.add('socks5:');

  if (!allowedProtocols.has(parsed.protocol)) {
    throw new UnsafeUpstreamUrlError(`${label} must use an allowed HTTP(S) scheme`);
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) {
    throw new UnsafeUpstreamUrlError(`${label} must specify a hostname`);
  }

  if (METADATA_HOSTS.has(host)) {
    throw new UnsafeUpstreamUrlError(`${label} blocks access to cloud metadata endpoints (${host})`);
  }

  const isLoopback = LOOPBACK_LITERALS.has(host) || host.endsWith('.localhost');
  if (parsed.protocol === 'http:' && !(options?.allowLoopbackHttp && isLoopback)) {
    throw new UnsafeUpstreamUrlError(
      `${label} requires HTTPS (plain HTTP allowed only for local loopback literals)`,
    );
  }

  if (isLoopback) {
    if (!options?.allowLoopbackHttp) {
      throw new UnsafeUpstreamUrlError(`${label} cannot target loopback host ${host}`);
    }
    return parsed;
  }

  const ipType = net.isIP(host.replace(/^\[|\]$/g, ''));
  if (ipType === 4 && isPrivateOrBlockedIpv4(host)) {
    throw new UnsafeUpstreamUrlError(`${label} blocks private/link-local IPv4 addresses (${host})`);
  }
  if (ipType === 6 && isBlockedIpv6(host)) {
    throw new UnsafeUpstreamUrlError(`${label} blocks private/link-local IPv6 addresses (${host})`);
  }

  return parsed;
}

export function applySecurityMiddleware(app: Express): void {
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
    }),
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        // Non-browser SDK / CLI / curl callers omit Origin header
        if (!origin) {
          callback(null, true);
          return;
        }
        if (env.corsOrigins.includes('*') || env.corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        const err = Object.assign(new Error(`Origin '${origin}' not allowed by CORS`), {
          status: 403,
        });
        callback(err);
      },
      credentials: true,
    }),
  );

  // /v1 carries chat requests with base64 photos: 14 MB fits one 10 MB photo (~13.3 MB encoded).
  const largeJsonParser = express.json({ limit: '14mb' });
  const defaultJsonParser = express.json({ limit: '1mb' });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/v1/') || req.path === '/mcp') {
      largeJsonParser(req, res, next);
      return;
    }
    defaultJsonParser(req, res, next);
  });
}

export function errorHandlerMiddleware(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const message = err instanceof Error ? err.message : 'Internal Server Error';
  const status =
    typeof (err as { status?: number })?.status === 'number'
      ? (err as { status: number }).status
      : typeof (err as { statusCode?: number })?.statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;

  if (status >= 500) {
    process.stderr.write(
      `${JSON.stringify({
        level: 50,
        time: Date.now(),
        service: 'reap-gateway',
        method: req.method,
        path: req.originalUrl || req.url,
        status,
        error: message,
        msg: 'Unhandled gateway request error',
      })}\n`,
    );
  }

  if (res.headersSent) {
    next(err);
    return;
  }

  res.status(status).json({
    error: {
      message,
      type: status === 403 ? 'forbidden_error' : 'gateway_error',
      code: status,
    },
  });
}
