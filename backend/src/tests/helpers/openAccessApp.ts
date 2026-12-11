import { createGatewayApp, GatewayContainer } from '../../app';
import { ExternalAuthHook } from '../../middleware/auth.middleware';
import { ICacheyStore } from '../../storage/cachey.interface';

/**
 * Builds the gateway with keyless open access explicitly ON.
 * Tests that rely on keyless access MUST use this helper (secure-by-default FR-015),
 * so the opt-in is visible in the test, never implied by a default.
 */
export function openAccessApp(
  store: ICacheyStore,
  options?: { externalAuthHook?: ExternalAuthHook },
): GatewayContainer {
  return createGatewayApp(store, {
    externalAuthHook: options?.externalAuthHook,
    accessPolicy: {
      allowOpenAccess: true,
      trustedProxies: [],
      localPeerHosts: [],
      publishedBindAddr: '',
    },
  });
}
