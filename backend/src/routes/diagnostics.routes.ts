import { Router } from 'express';
import { z } from 'zod';
import { ConformanceService } from '../core/conformance.service';
import { DiagnosticsService } from '../core/diagnostics.service';
import { requireAdminRole } from '../middleware/auth.middleware';
import { ICacheyStore } from '../storage/cachey.interface';
import { asyncHandler } from './asyncHandler';

const RunConformanceSchema = z.object({
  providerId: z.string().trim().min(1).max(64).optional(),
  modelId: z.string().trim().min(1).max(160).optional(),
  probes: z
    .array(z.enum(['chat', 'streaming', 'tools', 'json_schema', 'vision', 'nonce_identity']))
    .min(1)
    .max(6)
    .optional(),
});

const ImportLocalSchema = z.object({
  providerId: z.enum(['ollama_local', 'lm_studio', 'llama_cpp', 'magnitude_local']),
  baseUrl: z.string().trim().min(1).max(256),
  models: z.array(z.string().trim().min(1).max(160)).max(50).default([]),
});

export function createDiagnosticsRoutes(deps: {
  store: ICacheyStore;
  diagnosticsService: DiagnosticsService;
  conformanceService: ConformanceService;
}): Router {
  const router = Router();
  const { store, diagnosticsService, conformanceService } = deps;

  router.get(
    '/doctor',
    asyncHandler(async (_req, res) => {
      const report = await diagnosticsService.generateDoctorReport();
      res.json(report);
    }),
  );

  router.get(
    '/conformance',
    asyncHandler(async (_req, res) => {
      const conformance = await store.getAllConformance();
      res.json({ conformance });
    }),
  );

  router.post(
    '/conformance/run',
    requireAdminRole,
    asyncHandler(async (req, res) => {
      const parsed = RunConformanceSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.flatten() });
        return;
      }

      const results = await conformanceService.runProbes({
        providerId: parsed.data.providerId,
        modelId: parsed.data.modelId,
        probes: parsed.data.probes,
      });

      res.json({
        ranAt: new Date().toISOString(),
        targetsProbed: results.length,
        results,
      });
    }),
  );

  router.get(
    '/local/discover',
    requireAdminRole,
    asyncHandler(async (_req, res) => {
      const runtimes = await diagnosticsService.discoverLocalRuntimes();
      res.json({ runtimes });
    }),
  );

  router.post(
    '/local/import',
    requireAdminRole,
    asyncHandler(async (req, res) => {
      const parsed = ImportLocalSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.flatten() });
        return;
      }
      try {
        const result = await diagnosticsService.importLocalRuntime(parsed.data);
        res.json(result);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }),
  );

  return router;
}
