import Busboy from "busboy";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { authContext, requireRole } from "../auth/middleware.js";
import type { GatewayConfig } from "../config.js";
import { HttpError } from "../errors.js";
import { aiServiceError, type AiServiceClient } from "../services/ai-client.js";
import { validate, validated } from "../validation.js";

const limitQuery = z.coerce.number().int().min(1).max(500).optional();

const hazardsQuery = z.strictObject({
  limit: limitQuery,
  max_distance_km: z.coerce.number().min(0).max(20_000).optional(),
});

const weatherQuery = z.strictObject({
  site_id: z.string().trim().min(1).max(128),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const predictionsQuery = z.strictObject({
  site_id: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const documentsQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const hazardIngestBody = z.strictObject({
  limit: z.number().int().min(1).max(500).optional(),
});

const weatherIngestBody = z.strictObject({
  site_ids: z.array(z.string().trim().min(1).max(128)).min(1).max(100).optional(),
  hours: z.number().int().min(1).max(96).optional(),
  past_days: z.number().int().min(0).max(2).optional(),
});

const observationSchema = z.strictObject({
  observed_at: z
    .string()
    .min(10)
    .max(40)
    .refine((value) => !Number.isNaN(Date.parse(value)), "must be an ISO 8601 datetime"),
  temp_c: z.number().nullable().optional(),
  wind_kmh: z.number().nullable().optional(),
  wind_gust_kmh: z.number().nullable().optional(),
  precip_mm: z.number().nullable().optional(),
  pressure_hpa: z.number().nullable().optional(),
  visibility_m: z.number().nullable().optional(),
  weather_code: z.number().int().nullable().optional(),
});

const createSiteBody = z.strictObject({
  name: z.string().trim().min(1).max(120),
  site_type: z.string().trim().min(1).max(60),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  risk_thresholds: z
    .record(z.string().trim().min(1).max(64), z.number().min(0).max(1_000_000))
    .refine((value) => Object.keys(value).length <= 32, "at most 32 thresholds")
    .optional(),
  webhook_url: z
    .string()
    .trim()
    .max(2000)
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:";
      } catch {
        return false;
      }
    }, "must be an http or https URL")
    .nullable()
    .optional(),
});

const predictBody = z.strictObject({
  site_id: z.string().trim().min(1).max(128).optional(),
  window: z.array(observationSchema).min(1).max(500).optional(),
});

const sopSearchBody = z.strictObject({
  query: z.string().trim().min(1).max(2000),
  mode: z.enum(["dense", "lexical", "hybrid"]).default("hybrid"),
  limit: z.number().int().min(1).max(20).default(5),
  use_reranker: z.boolean().default(false),
});

interface UploadOutcome {
  status: number;
  body: unknown;
  ok: boolean;
}

/**
 * Stream one PDF from a multipart form to the AI service without buffering it.
 * Text fields that arrive before the file part (the normal FormData order) are
 * forwarded; `title` must precede `file` to take effect.
 */
function sopUploadHandler(ai: AiServiceClient, config: GatewayConfig): RequestHandler {
  return (req, res, next) => {
    let workspaceSlug: string;
    try {
      workspaceSlug = authContext(req).workspaceSlug;
    } catch (error) {
      next(error);
      return;
    }
    const contentType = req.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      next(new HttpError(415, "unsupported_media_type", "expected multipart/form-data"));
      return;
    }
    let parser: Busboy.Busboy;
    try {
      parser = Busboy({
        headers: req.headers,
        limits: {
          fileSize: config.maxUploadMb * 1024 * 1024,
          files: 1,
          fields: 8,
          fieldSize: 4096,
          parts: 12,
        },
      });
    } catch (error) {
      next(
        new HttpError(
          400,
          "invalid_multipart",
          error instanceof Error ? error.message : "invalid multipart body",
        ),
      );
      return;
    }

    let title: string | null = null;
    let uploadPromise: Promise<UploadOutcome | null> | null = null;
    let tooLarge = false;
    let fileError: string | null = null;
    let handled = false;

    parser.on("field", (name, value) => {
      if (name === "title") {
        const cleaned = value.trim().slice(0, 200);
        title = cleaned || null;
      }
    });
    parser.on("file", (name, stream, info) => {
      if (name !== "file" || uploadPromise) {
        fileError = fileError ?? "only one file can be uploaded";
        stream.resume();
        return;
      }
      const filename = (info.filename || "sop.pdf").slice(0, 200);
      const mimeType = info.mimeType || "application/octet-stream";
      const looksLikePdf = mimeType === "application/pdf" || filename.toLowerCase().endsWith(".pdf");
      if (!looksLikePdf) {
        fileError = "only PDF files are accepted";
        stream.resume();
        return;
      }
      const controller = new AbortController();
      stream.on("limit", () => {
        tooLarge = true;
        controller.abort();
        stream.resume();
      });
      const pending = ai
        .uploadSop({
          workspace: workspaceSlug,
          title,
          filename,
          contentType: "application/pdf",
          fileStream: stream,
          signal: controller.signal,
        })
        .then(
          (result) => (tooLarge ? null : result),
          (error: unknown) => {
            if (controller.signal.aborted) return null;
            throw error;
          },
        );
      // The client may disconnect before we await this; avoid an unhandled rejection.
      pending.catch(() => undefined);
      uploadPromise = pending;
    });
    parser.on("filesLimit", () => {
      fileError = fileError ?? "only one file can be uploaded";
    });
    parser.on("partsLimit", () => {
      fileError = fileError ?? "too many multipart parts";
    });
    parser.on("fieldsLimit", () => {
      fileError = fileError ?? "too many form fields";
    });
    parser.on("error", (error: unknown) => {
      if (handled) return;
      handled = true;
      next(
        new HttpError(
          400,
          "invalid_multipart",
          error instanceof Error ? error.message : "invalid multipart body",
        ),
      );
    });
    parser.on("close", () => {
      void (async () => {
        if (handled) return;
        try {
          if (tooLarge) {
            if (uploadPromise) await uploadPromise.catch(() => null);
            throw new HttpError(
              413,
              "payload_too_large",
              `file exceeds the ${config.maxUploadMb} MB upload limit`,
            );
          }
          if (uploadPromise) {
            const result = await uploadPromise;
            if (!result) {
              throw new HttpError(
                413,
                "payload_too_large",
                `file exceeds the ${config.maxUploadMb} MB upload limit`,
              );
            }
            if (fileError) throw new HttpError(400, "invalid_multipart", fileError);
            if (!result.ok) throw aiServiceError(result.status, result.body);
            handled = true;
            res.status(result.status).json(result.body);
            return;
          }
          if (fileError) throw new HttpError(415, "unsupported_media_type", fileError);
          throw new HttpError(400, "missing_file", "multipart field 'file' is required");
        } catch (error) {
          handled = true;
          next(error);
        }
      })();
    });

    req.pipe(parser);
  };
}

export function createProxyRouter(deps: {
  ai: AiServiceClient;
  config: GatewayConfig;
}): Router {
  const { ai, config } = deps;
  const router = Router();

  router.get("/sites", async (_req, res) => {
    res.json(await ai.listSites());
  });

  router.post("/sites/seed", requireRole("admin"), async (_req, res) => {
    res.json(await ai.seedSites());
  });

  router.post(
    "/sites",
    requireRole("operator"),
    validate({ body: createSiteBody }),
    async (req, res) => {
      const body = validated<z.infer<typeof createSiteBody>>(req).body;
      res.status(201).json(
        await ai.createSite({
          ...body,
          risk_thresholds: body.risk_thresholds ?? {},
        }),
      );
    },
  );

  router.get("/hazards", validate({ query: hazardsQuery }), async (req, res) => {
    const query = validated<undefined, z.infer<typeof hazardsQuery>>(req).query;
    res.json(await ai.listHazards({ limit: query.limit, maxDistanceKm: query.max_distance_km }));
  });

  router.post(
    "/hazards/ingest",
    requireRole("operator"),
    validate({ body: hazardIngestBody }),
    async (req, res) => {
      const body = validated<z.infer<typeof hazardIngestBody>>(req).body;
      res.json(await ai.ingestHazards({ limit: body.limit }));
    },
  );

  router.get("/weather", validate({ query: weatherQuery }), async (req, res) => {
    const query = validated<undefined, z.infer<typeof weatherQuery>>(req).query;
    res.json(await ai.listSnapshots(query.site_id, query.limit));
  });

  router.post(
    "/weather/ingest",
    requireRole("operator"),
    validate({ body: weatherIngestBody }),
    async (req, res) => {
      const body = validated<z.infer<typeof weatherIngestBody>>(req).body;
      res.json(await ai.ingestWeather(body));
    },
  );

  router.get("/predictions", validate({ query: predictionsQuery }), async (req, res) => {
    const query = validated<undefined, z.infer<typeof predictionsQuery>>(req).query;
    res.json(await ai.listPredictions({ siteId: query.site_id, limit: query.limit }));
  });

  router.post(
    "/risk/predict",
    requireRole("operator"),
    validate({ body: predictBody }),
    async (req, res) => {
      const body = validated<z.infer<typeof predictBody>>(req).body;
      res.json(await ai.predictRisk(body));
    },
  );

  router.get("/sops", validate({ query: documentsQuery }), async (req, res) => {
    const auth = authContext(req);
    const query = validated<undefined, z.infer<typeof documentsQuery>>(req).query;
    res.json(await ai.listSopDocuments(auth.workspaceSlug, query.limit));
  });

  router.post(
    "/sops",
    requireRole("operator"),
    sopUploadHandler(ai, config),
  );

  router.post(
    "/sops/search",
    validate({ body: sopSearchBody }),
    async (req, res) => {
      const auth = authContext(req);
      const body = validated<z.infer<typeof sopSearchBody>>(req).body;
      // The workspace always comes from the token, never from the request body.
      res.json(await ai.searchSops({ ...body, workspace: auth.workspaceSlug }));
    },
  );

  return router;
}
