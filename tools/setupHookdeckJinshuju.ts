import fs from "fs";
import path from "path";
import {
  WHITE_LABELS,
  WhiteLabel,
  zWhiteLabel,
} from "../src/shared/WhiteLabel";

export const HOOKDECK_API_BASE_URL = "https://api.hookdeck.com/2026-09-01";
export const JINSHUJU_SOURCE_NAME = "jinshuju";
export const DEFAULT_CONFIG_PATH = path.join(
  __dirname,
  "jinshujuWebhookRoutes.json",
);

// Retry 5 times with exponential backoff starting at 30s
// (30s, 60s, 120s, 240s, 480s = ~15.5 min total) so transient downstream
// errors recover within Yuantu's 30-minute x_field_1 timestamp TTL.
const RETRY_STRATEGY = "exponential" as const;
const RETRY_INTERVAL_MS = 30000;
const RETRY_COUNT = 5;
const RETRY_STATUS_CODES = [">=500"];

const WEBHOOK_PATH_REGEX = /^\/api\/v1\/webhooks\.([^./]+)\.jinshuju$/;
const WEBHOOK_TOKEN_REDACT_REGEX =
  /(\/api\/v1\/webhooks\.)[^./"'\s]+(\.jinshuju)/g;
const PLACEHOLDER_TOKENS = new Set(["TOKEN", "WEBHOOK_TOKEN", "YOUR_TOKEN"]);

export interface TenantRoute {
  tenant: WhiteLabel;
  url: string;
}

export interface ParsedRoutesConfig {
  routes: TenantRoute[];
  warnings: string[];
}

export interface HookdeckSourcePayload {
  name: string;
  type: "WEBHOOK";
  description: string;
  config: {
    allowed_http_methods: ["POST"];
  };
}

export interface HookdeckDestinationPayload {
  name: string;
  type: "HTTP";
  description: string;
  config: {
    url: string;
    http_method: "POST";
    path_forwarding_disabled: true;
  };
}

export interface HookdeckFilterRule {
  type: "filter";
  body: {
    entry: {
      x_field_1: {
        $startsWith: string;
      };
    };
  };
}

export interface HookdeckRetryRule {
  type: "retry";
  strategy: "exponential";
  interval: number;
  count: number;
  response_status_codes: string[];
}

export interface HookdeckConnectionPayload {
  name: string;
  description: string;
  source_id: string;
  destination_id: string;
  rules: [HookdeckFilterRule, HookdeckRetryRule];
}

export interface SyncedConnectionSummary {
  tenant: WhiteLabel;
  connectionName: string;
  destinationName: string;
  filterPrefix: string;
  redactedUrl: string;
}

export interface SyncResult {
  sourceId: string;
  sourceUrl: string;
  connections: SyncedConnectionSummary[];
}

export interface CliArgs {
  configPath: string;
  dryRun: boolean;
  help: boolean;
}

interface HookdeckSourceResponse {
  id: string;
  url: string;
}

interface HookdeckDestinationResponse {
  id: string;
}

/**
 * Redacts Yuantu webhook tokens from URLs or error messages before printing.
 */
export function redactWebhookUrl(text: string): string {
  return text.replace(WEBHOOK_TOKEN_REDACT_REGEX, "$1<REDACTED>$2");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates and parses a JSON file mapping WhiteLabel keys to Yuantu Jinshuju
 * webhook URLs.
 */
export function parseRoutesConfig(rawJson: string): ParsedRoutesConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in routes config: ${msg}`);
  }

  if (!isRecord(parsed)) {
    throw new Error(
      "Routes config must be a JSON object mapping tenant names to URLs.",
    );
  }

  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    throw new Error("Routes config must define at least one tenant route.");
  }

  const routes: TenantRoute[] = [];
  const warnings: string[] = [];
  const seenTenants = new Set<WhiteLabel>();

  for (const [rawKey, rawValue] of entries) {
    const tenantResult = zWhiteLabel.safeParse(rawKey);
    if (!tenantResult.success) {
      throw new Error(
        `Unknown tenant "${rawKey}". Expected one of: ` +
          `${WHITE_LABELS.join(", ")}.`,
      );
    }
    const tenant = tenantResult.data;

    if (typeof rawValue !== "string" || rawValue.trim() === "") {
      throw new Error(`Route URL for tenant "${tenant}" must be a string.`);
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawValue);
    } catch {
      throw new Error(
        `Invalid URL for tenant "${tenant}": ${redactWebhookUrl(rawValue)}`,
      );
    }

    if (parsedUrl.protocol !== "https:") {
      throw new Error(
        `Webhook URL for tenant "${tenant}" must use https://.`,
      );
    }

    if (parsedUrl.search !== "" || parsedUrl.hash !== "") {
      throw new Error(
        `Webhook URL for tenant "${tenant}" must not include query ` +
          "parameters or a fragment.",
      );
    }

    const pathMatch = WEBHOOK_PATH_REGEX.exec(parsedUrl.pathname);
    if (!pathMatch) {
      throw new Error(
        `Webhook URL for tenant "${tenant}" must end with ` +
          "/api/v1/webhooks.<TOKEN>.jinshuju.",
      );
    }

    const token = pathMatch[1];
    let decodedToken = token;
    try {
      decodedToken = decodeURIComponent(token);
    } catch {
      // Keep raw token if percent-decoding fails.
    }
    if (
      rawValue.includes("<") ||
      rawValue.includes(">") ||
      decodedToken.includes("<") ||
      decodedToken.includes(">") ||
      PLACEHOLDER_TOKENS.has(decodedToken.toUpperCase())
    ) {
      throw new Error(
        `Webhook URL for tenant "${tenant}" still contains a placeholder ` +
          "token. Replace it with the tenant's real WEBHOOK_TOKEN.",
      );
    }

    if (tenant === "xhef" && parsedUrl.hostname === "xhef.yuantuapp.com") {
      warnings.push(
        "Tenant \"xhef\" points to xhef.yuantuapp.com, which returns HTTP " +
          "301 to yuantu.xhef.org (see nginx.host0.conf) and breaks POST " +
          "webhooks. Use https://yuantu.xhef.org instead.",
      );
    }

    seenTenants.add(tenant);
    routes.push({ tenant, url: rawValue });
  }

  const missingTenants = WHITE_LABELS.filter((wl) => !seenTenants.has(wl));
  if (missingTenants.length > 0) {
    warnings.push(
      "Routes config omits known white-label tenant(s): " +
        `${missingTenants.join(", ")}.`,
    );
  }

  return { routes, warnings };
}

export function buildSourcePayload(): HookdeckSourcePayload {
  return {
    name: JINSHUJU_SOURCE_NAME,
    type: "WEBHOOK",
    description: "Multi-tenant Jinshuju form webhook ingestion endpoint",
    config: {
      allowed_http_methods: ["POST"],
    },
  };
}

export function buildDestinationPayload(
  tenant: WhiteLabel,
  url: string,
): HookdeckDestinationPayload {
  return {
    name: `jinshuju-${tenant}`,
    type: "HTTP",
    description: `Yuantu Jinshuju webhook endpoint for tenant "${tenant}"`,
    config: {
      url,
      http_method: "POST",
      path_forwarding_disabled: true,
    },
  };
}

export function buildConnectionPayload(
  tenant: WhiteLabel,
  sourceId: string,
  destinationId: string,
): HookdeckConnectionPayload {
  return {
    name: `jinshuju-${tenant}`,
    description: `Route Jinshuju webhooks for tenant "${tenant}"`,
    source_id: sourceId,
    destination_id: destinationId,
    rules: [
      {
        type: "filter",
        body: {
          entry: {
            x_field_1: {
              $startsWith: `${tenant},`,
            },
          },
        },
      },
      {
        type: "retry",
        strategy: RETRY_STRATEGY,
        interval: RETRY_INTERVAL_MS,
        count: RETRY_COUNT,
        response_status_codes: [...RETRY_STATUS_CODES],
      },
    ],
  };
}

async function hookdeckPut<T>(
  fetchImpl: typeof fetch,
  apiBaseUrl: string,
  apiKey: string,
  resourcePath: string,
  payload: unknown,
): Promise<T> {
  const response = await fetchImpl(`${apiBaseUrl}${resourcePath}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const bodyText = redactWebhookUrl(await response.text());
    throw new Error(
      `Hookdeck API PUT ${resourcePath} failed with HTTP ` +
        `${response.status}: ${bodyText}`,
    );
  }

  return (await response.json()) as T;
}

export async function syncHookdeck(options: {
  apiKey: string;
  routes: TenantRoute[];
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
}): Promise<SyncResult> {
  const {
    apiKey,
    routes,
    dryRun = false,
    fetchImpl = fetch,
    apiBaseUrl = HOOKDECK_API_BASE_URL,
  } = options;

  if (dryRun) {
    return {
      sourceId: "<dry-run>",
      sourceUrl: "<dry-run>",
      connections: routes.map(({ tenant, url }) => ({
        tenant,
        connectionName: `jinshuju-${tenant}`,
        destinationName: `jinshuju-${tenant}`,
        filterPrefix: `${tenant},`,
        redactedUrl: redactWebhookUrl(url),
      })),
    };
  }

  const source = await hookdeckPut<HookdeckSourceResponse>(
    fetchImpl,
    apiBaseUrl,
    apiKey,
    "/sources",
    buildSourcePayload(),
  );

  const connections: SyncedConnectionSummary[] = [];

  for (const { tenant, url } of routes) {
    const destination = await hookdeckPut<HookdeckDestinationResponse>(
      fetchImpl,
      apiBaseUrl,
      apiKey,
      "/destinations",
      buildDestinationPayload(tenant, url),
    );

    await hookdeckPut<unknown>(
      fetchImpl,
      apiBaseUrl,
      apiKey,
      "/connections",
      buildConnectionPayload(tenant, source.id, destination.id),
    );

    connections.push({
      tenant,
      connectionName: `jinshuju-${tenant}`,
      destinationName: `jinshuju-${tenant}`,
      filterPrefix: `${tenant},`,
      redactedUrl: redactWebhookUrl(url),
    });
  }

  return {
    sourceId: source.id,
    sourceUrl: source.url,
    connections,
  };
}

export function parseCliArgs(argv: string[]): CliArgs {
  let configPath = DEFAULT_CONFIG_PATH;
  let dryRun = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--config") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing path after --config.");
      }
      configPath = path.resolve(next);
      i++;
    } else if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length);
      if (!value) {
        throw new Error("Missing path after --config=.");
      }
      configPath = path.resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { configPath, dryRun, help };
}

function printUsage(): void {
  console.log(
    [
      "Usage: yarn setup-hookdeck-jinshuju [options]",
      "",
      "Syncs the multi-tenant Jinshuju webhook source, destinations, and",
      "filtered connections to Hookdeck Event Gateway.",
      "",
      "Environment variables:",
      "  HOOKDECK_API_KEY   Hookdeck project API key (required unless",
      "                     --dry-run is set).",
      "",
      "Options:",
      "  --config <path>    Path to routes JSON file (default:",
      "                     tools/jinshujuWebhookRoutes.json).",
      "  --dry-run          Validate config and preview changes without",
      "                     calling Hookdeck.",
      "  -h, --help         Show this help message.",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  if (!fs.existsSync(args.configPath)) {
    throw new Error(
      `Routes config not found at ${args.configPath}. Copy ` +
        "tools/jinshujuWebhookRoutes.template.json to " +
        "tools/jinshujuWebhookRoutes.json and replace each <TOKEN> with " +
        "the tenant's WEBHOOK_TOKEN.",
    );
  }

  const rawJson = fs.readFileSync(args.configPath, "utf8");
  const { routes, warnings } = parseRoutesConfig(rawJson);

  for (const warning of warnings) {
    console.warn(`Warning: ${warning}`);
  }

  const apiKey = process.env.HOOKDECK_API_KEY?.trim() ?? "";
  if (!args.dryRun && !apiKey) {
    throw new Error(
      "HOOKDECK_API_KEY environment variable is required. Find it in the " +
        "Hookdeck Dashboard under Project Settings > Secrets.",
    );
  }

  const result = await syncHookdeck({
    apiKey,
    routes,
    dryRun: args.dryRun,
  });

  if (args.dryRun) {
    console.log("Dry run passed. Planned Hookdeck configuration:");
  } else {
    console.log("Hookdeck Jinshuju webhook router synced successfully.");
    console.log(`Source ID:  ${result.sourceId}`);
    console.log(`Source URL: ${result.sourceUrl}`);
  }

  console.log("");
  console.log("Tenant routes:");
  for (const conn of result.connections) {
    console.log(
      `  - ${conn.tenant}: filter x_field_1 startsWith ` +
        `"${conn.filterPrefix}" -> ${conn.redactedUrl}`,
    );
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${redactWebhookUrl(message)}`);
    process.exit(1);
  });
}
