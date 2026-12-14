import { existsSync, readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { isReadOnlyMode } from "./readonly-guard.js";

export const DEFAULT_SYNC_MAX_CHILDREN = 1000;

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SERVER_DIR, "..");

/**
 * Parse .env file content into key-value pairs without mutating process.env.
 */
export function parseDotEnv(text) {
  const result = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;

    const key = match[1];
    let val = match[2].trim();

    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      val = val.replace(/\s+#.*$/, "").trim();
    }

    result[key] = val;
  }
  return result;
}

/**
 * Load environment defaults from the first existing gitignored .env candidate.
 * Existing non-empty keys in `env` are never overwritten.
 */
export function loadDotEnv({ env = process.env, dotenvPaths } = {}) {
  if (dotenvPaths === false) return null;

  const candidates = Array.isArray(dotenvPaths)
    ? dotenvPaths
    : [path.join(REPO_ROOT, ".env"), path.join(SERVER_DIR, ".env")];

  for (const filePath of candidates) {
    if (!filePath || !existsSync(filePath)) continue;
    const parsed = parseDotEnv(readFileSync(filePath, "utf-8"));
    for (const [key, value] of Object.entries(parsed)) {
      if (env[key] === undefined || env[key] === "") {
        env[key] = value;
      }
    }
    return filePath;
  }
  return null;
}

/**
 * Validate and normalize an Atlassian Cloud base URL (requires https://, strips trailing slashes).
 */
export function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw new Error(
      "Missing ATLASSIAN_BASE_URL (or JIRA_BASE_URL) environment variable. " +
        "Set it to an https:// URL such as https://your-domain.atlassian.net."
    );
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Invalid ATLASSIAN_BASE_URL "${trimmed}". Expected a valid https:// URL such as https://your-domain.atlassian.net.`
    );
  }

  if (parsed.protocol !== "https:") {
    throw new Error(
      `Invalid ATLASSIAN_BASE_URL "${trimmed}": only https:// URLs are supported.`
    );
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid ATLASSIAN_BASE_URL "${trimmed}": hostname is required.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "Invalid ATLASSIAN_BASE_URL: embedded URL credentials are not allowed; use ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN."
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      `Invalid ATLASSIAN_BASE_URL "${trimmed}": query strings and fragments are not allowed.`
    );
  }

  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

/**
 * Resolve validated runtime configuration from env, optional .env file, and CLI args.
 */
export function resolveConfig({ env = process.env, argv = process.argv.slice(2), dotenvPaths } = {}) {
  loadDotEnv({ env, dotenvPaths });

  const baseUrl = normalizeBaseUrl(env.ATLASSIAN_BASE_URL || env.JIRA_BASE_URL || "");
  const email = String(env.ATLASSIAN_EMAIL || env.JIRA_EMAIL || "").trim();
  if (!email) {
    throw new Error(
      "Missing ATLASSIAN_EMAIL (or JIRA_EMAIL) environment variable. " +
        "Set it in your MCP configuration or local .env file."
    );
  }

  const apiToken = String(env.ATLASSIAN_API_TOKEN || env.JIRA_API_TOKEN || "").trim();
  if (!apiToken) {
    throw new Error(
      "Missing ATLASSIAN_API_TOKEN (or JIRA_API_TOKEN) environment variable. " +
        "Set it in your MCP configuration or local .env file."
    );
  }

  const authHeader = `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`;
  const readonly = isReadOnlyMode({ env, argv });

  let syncMaxChildren = DEFAULT_SYNC_MAX_CHILDREN;
  const rawMax = String(env.ATLASSIAN_SYNC_MAX_CHILDREN ?? "").trim();
  if (rawMax !== "") {
    const parsedMax = Number(rawMax);
    if (!Number.isInteger(parsedMax) || parsedMax <= 0) {
      throw new Error(
        `Invalid ATLASSIAN_SYNC_MAX_CHILDREN "${rawMax}": expected a positive integer.`
      );
    }
    syncMaxChildren = parsedMax;
  }

  return {
    baseUrl,
    email,
    apiToken,
    authHeader,
    readonly,
    syncMaxChildren,
  };
}
