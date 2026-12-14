import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_SYNC_MAX_CHILDREN,
  loadDotEnv,
  normalizeBaseUrl,
  parseDotEnv,
  resolveConfig,
} from "../server/config.js";

describe("config & .env resolution", () => {
  it("normalizes valid https URLs and strips trailing slashes", () => {
    assert.equal(
      normalizeBaseUrl("https://acme.atlassian.net///"),
      "https://acme.atlassian.net"
    );
    assert.equal(
      normalizeBaseUrl("  https://acme.atlassian.net/  "),
      "https://acme.atlassian.net"
    );
  });

  it("throws clear errors on missing, non-https, or invalid base URLs", () => {
    assert.throws(() => normalizeBaseUrl(""), /Missing ATLASSIAN_BASE_URL/);
    assert.throws(() => normalizeBaseUrl("http://acme.atlassian.net"), /only https:\/\/ URLs/);
    assert.throws(() => normalizeBaseUrl("not-a-url"), /Invalid ATLASSIAN_BASE_URL/);
    assert.throws(
      () => normalizeBaseUrl("https://user:pass@acme.atlassian.net"),
      /embedded URL credentials/
    );
    assert.throws(
      () => normalizeBaseUrl("https://acme.atlassian.net?x=1"),
      /query strings and fragments/
    );
  });

  it("throws clear errors when email or API token is missing", () => {
    assert.throws(
      () =>
        resolveConfig({
          env: { ATLASSIAN_BASE_URL: "https://acme.atlassian.net" },
          argv: [],
          dotenvPaths: false,
        }),
      /Missing ATLASSIAN_EMAIL/
    );
    assert.throws(
      () =>
        resolveConfig({
          env: {
            ATLASSIAN_BASE_URL: "https://acme.atlassian.net",
            ATLASSIAN_EMAIL: "user@example.com",
          },
          argv: [],
          dotenvPaths: false,
        }),
      /Missing ATLASSIAN_API_TOKEN/
    );
  });

  it("supports JIRA_* alias fallbacks and prioritizes ATLASSIAN_* variables", () => {
    const fallbackCfg = resolveConfig({
      env: {
        JIRA_BASE_URL: "https://legacy.atlassian.net/",
        JIRA_EMAIL: "legacy@example.com",
        JIRA_API_TOKEN: "legacy-token",
      },
      argv: [],
      dotenvPaths: false,
    });
    assert.equal(fallbackCfg.baseUrl, "https://legacy.atlassian.net");
    assert.equal(fallbackCfg.email, "legacy@example.com");
    assert.equal(fallbackCfg.syncMaxChildren, DEFAULT_SYNC_MAX_CHILDREN);
    assert.equal(
      fallbackCfg.authHeader,
      "Basic " + Buffer.from("legacy@example.com:legacy-token").toString("base64")
    );

    const primaryCfg = resolveConfig({
      env: {
        ATLASSIAN_BASE_URL: "https://primary.atlassian.net/",
        JIRA_BASE_URL: "https://legacy.atlassian.net/",
        ATLASSIAN_EMAIL: "primary@example.com",
        JIRA_EMAIL: "legacy@example.com",
        ATLASSIAN_API_TOKEN: "primary-token",
        JIRA_API_TOKEN: "legacy-token",
        ATLASSIAN_SYNC_MAX_CHILDREN: "250",
      },
      argv: [],
      dotenvPaths: false,
    });
    assert.equal(primaryCfg.baseUrl, "https://primary.atlassian.net");
    assert.equal(primaryCfg.email, "primary@example.com");
    assert.equal(primaryCfg.apiToken, "primary-token");
    assert.equal(primaryCfg.syncMaxChildren, 250);
  });

  it("validates ATLASSIAN_SYNC_MAX_CHILDREN as a positive integer", () => {
    assert.throws(
      () =>
        resolveConfig({
          env: {
            ATLASSIAN_BASE_URL: "https://acme.atlassian.net",
            ATLASSIAN_EMAIL: "user@example.com",
            ATLASSIAN_API_TOKEN: "mock-token",
            ATLASSIAN_SYNC_MAX_CHILDREN: "0",
          },
          argv: [],
          dotenvPaths: false,
        }),
      /Invalid ATLASSIAN_SYNC_MAX_CHILDREN/
    );
  });

  it("loads .env fallback without overriding existing process env vars", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amb-dotenv-"));
    try {
      const envPath = path.join(tmpDir, ".env");
      await writeFile(
        envPath,
        [
          "# comment line",
          "ATLASSIAN_BASE_URL=https://from-dotenv.atlassian.net/",
          'ATLASSIAN_EMAIL="dotenv@example.com"',
          "export ATLASSIAN_API_TOKEN='dotenv-token'",
          "ATLASSIAN_READONLY=0 # inline comment",
        ].join("\n"),
        "utf-8"
      );

      const parsed = parseDotEnv("KEY_A=one\nKEY_B='two'\n");
      assert.deepEqual(parsed, { KEY_A: "one", KEY_B: "two" });

      const env = { ATLASSIAN_EMAIL: "override@example.com" };
      const loadedFrom = loadDotEnv({ env, dotenvPaths: [envPath] });
      assert.equal(loadedFrom, envPath);

      const cfg = resolveConfig({ env, argv: [], dotenvPaths: false });
      assert.equal(cfg.baseUrl, "https://from-dotenv.atlassian.net");
      assert.equal(cfg.email, "override@example.com");
      assert.equal(cfg.apiToken, "dotenv-token");
      assert.equal(cfg.readonly, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
