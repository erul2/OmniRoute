/**
 * POST /v1/scrape
 *
 * Firecrawl-compatible scrape endpoint.
 * Accepts the Firecrawl SDK request format and returns the Firecrawl response format.
 * Delegates to the existing handleWebFetch handler internally.
 *
 * Firecrawl SDK sends: { url, ... }
 * Firecrawl response:  { success: true, data: { markdown, html, ... } }
 */

import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import { handleWebFetch } from "@omniroute/open-sse/handlers/webFetch.ts";
import * as log from "@/sse/utils/logger";
import { extractApiKey, isValidApiKey, getProviderCredentials } from "@/sse/services/auth";
import { enforceApiKeyPolicy } from "@/shared/utils/apiKeyPolicy";
import { isRequireApiKeyEnabled } from "@/shared/utils/featureFlags";

const CORS_HEADERS = {
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

export async function OPTIONS() {
  return new Response(null, { headers: CORS_HEADERS });
}

export async function POST(request: Request) {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    log.warn("SCRAPE", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  const body = rawBody as Record<string, unknown>;
  const url = body.url as string | undefined;
  if (!url || typeof url !== "string") {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "url is required");
  }

  // Optional auth check
  const apiKeyRaw = extractApiKey(request);
  if (isRequireApiKeyEnabled() && !apiKeyRaw) {
    return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Authentication required");
  }
  if (apiKeyRaw && !(await isValidApiKey(apiKeyRaw))) {
    return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
  }

  // Enforce API key policies
  const policy = await enforceApiKeyPolicy(request, "web-fetch");
  if (policy.rejection) return policy.rejection;

  // Resolve provider + credentials (auto-select from configured providers)
  const WEB_FETCH_PROVIDERS = ["firecrawl", "jina-reader", "tavily-search"] as const;
  let resolvedProvider: (typeof WEB_FETCH_PROVIDERS)[number] | undefined;
  let credentials: { apiKey?: string } = {};

  for (const pid of WEB_FETCH_PROVIDERS) {
    try {
      const creds = await getProviderCredentials(pid);
      if (creds) {
        resolvedProvider = pid;
        credentials = creds;
        break;
      }
    } catch {
      // skip
    }
  }
  if (!resolvedProvider) {
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `No credentials configured for any web-fetch provider. ` +
        `Add an API key for one of: ${WEB_FETCH_PROVIDERS.join(", ")}.`
    );
  }

  log.info("SCRAPE", `${resolvedProvider} | ${url}`);

  const result = await handleWebFetch(
    {
      url,
      format: (body.formats as string[])?.includes("html") ? "html" : "markdown",
      depth: (body.limit as number) ?? 0,
      wait_for_selector: body.waitForSelector as string | undefined,
      include_metadata: true,
    },
    credentials,
    resolvedProvider
  );

  if (!result.success) {
    return new Response(
      JSON.stringify({
        success: false,
        error: { message: result.error ?? "Scrape failed", type: "scrape_error" },
      }),
      {
        status: result.status ?? 502,
        headers: { "Content-Type": "application/json", ...CORS_HEADERS },
      }
    );
  }

  // Return in Firecrawl response format
  const data = result.data as Record<string, unknown>;
  return new Response(
    JSON.stringify({
      success: true,
      data: {
        markdown: data.content ?? "",
        html: data.html ?? "",
        metadata: data.metadata ?? {},
        links: data.links ?? [],
        screenshot_url: data.screenshot_url ?? null,
      },
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    }
  );
}
