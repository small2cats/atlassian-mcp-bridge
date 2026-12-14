import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAtlassianServer } from "../server/index.js";
import { READ_ONLY_TOOLS, WRITE_MUTATE_TOOLS } from "../server/readonly-guard.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "attach-cli.mjs");

function baseEnv(extra = {}) {
  return {
    ATLASSIAN_BASE_URL: "https://acme.atlassian.net",
    ATLASSIAN_EMAIL: "bot@example.com",
    ATLASSIAN_API_TOKEN: "mock-api-token",
    ...extra,
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("hard read-only mode & STDIO MCP surface", () => {
  for (const modeCase of [
    { label: "ATLASSIAN_READONLY=1", env: baseEnv({ ATLASSIAN_READONLY: "1" }), argv: [] },
    { label: "MCP_READONLY=1", env: baseEnv({ MCP_READONLY: "1" }), argv: [] },
    { label: "--readonly CLI flag", env: baseEnv(), argv: ["--readonly"] },
  ]) {
    it(`exposes only the 6 read tools and blocks all writes under ${modeCase.label}`, async () => {
      const fetchCalls = [];
      const fetchImpl = async (url, init = {}) => {
        fetchCalls.push({ method: init.method || "GET", url });
        if (url.includes("/rest/api/3/issue/")) {
          return jsonResponse({
            key: "PROJ-1",
            fields: {
              summary: "Read works",
              issuetype: { name: "Task" },
              status: { name: "Open" },
              attachment: [],
            },
          });
        }
        if (url.includes("/wiki/rest/api/content/1201?expand=version")) {
          return jsonResponse({ id: "1201", title: "Spec", version: { number: 5, when: "2026-10-01T00:00:00Z" } });
        }
        return jsonResponse({ issues: [], results: [] });
      };

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const { server, invokeTool, registeredTools } = createAtlassianServer({
        env: modeCase.env,
        argv: modeCase.argv,
        dotenvPaths: false,
        fetchImpl,
      });

      assert.equal(registeredTools.length, 6);
      await server.connect(serverTransport);

      const client = new Client({ name: "readonly-test", version: "1.0.0" }, { capabilities: {} });
      await client.connect(clientTransport);

      try {
        const listed = (await client.listTools()).tools.map((t) => t.name).sort();
        assert.deepEqual(listed, [...READ_ONLY_TOOLS].sort());

        const readIssue = await client.callTool({ name: "getJiraIssue", arguments: { issueKey: "PROJ-1" } });
        assert.equal(readIssue.isError, undefined);
        assert.match(readIssue.content[0].text, /PROJ-1: Read works/);

        const readVer = await client.callTool({ name: "getConfluencePageVersion", arguments: { pageId: "1201" } });
        assert.equal(readVer.isError, undefined);
        assert.match(readVer.content[0].text, /1201 \| v5/);

        const fetchCountBeforeWrites = fetchCalls.length;
        const tempSyncDir = path.join(os.tmpdir(), `amb-ro-never-created-${Date.now()}`);

        for (const writeTool of WRITE_MUTATE_TOOLS) {
          try {
            const blocked = await client.callTool({ name: writeTool, arguments: {} });
            assert.equal(blocked.isError, true);
            assert.match(blocked.content[0].text, /not found/i);
          } catch (err) {
            assert.match(err.message, /not found/i);
          }

          const directRefusal = await invokeTool(writeTool, {
            issueKey: "PROJ-1",
            epicKey: "PROJ-1",
            outputDir: tempSyncDir,
            filePath: path.join(os.tmpdir(), "nonexistent"),
            filename: "x",
            projectKey: "PROJ",
            issueType: "Task",
            summary: "Blocked",
            spaceKey: "ENG",
            title: "Blocked",
            bodyMarkdown: "Blocked",
            pageId: "1201",
          });
          assert.equal(directRefusal.isError, true);
          assert.match(directRefusal.content[0].text, /Read-only mode is active/);
          assert.equal(existsSync(tempSyncDir), false);
        }

        assert.equal(fetchCalls.length, fetchCountBeforeWrites);
      } finally {
        await client.close();
        await server.close();
      }
    });
  }

  it("refuses writes dynamically if ATLASSIAN_READONLY=1 is flipped in runtime env", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amb-dyn-ro-"));
    try {
      const env = baseEnv();
      const fetchCalls = [];
      const fetchImpl = async (url, init = {}) => {
        fetchCalls.push({ method: init.method || "GET", url });
        return jsonResponse({});
      };

      const { invokeTool } = createAtlassianServer({ env, dotenvPaths: false, fetchImpl });
      env.ATLASSIAN_READONLY = "1";

      const refused = await invokeTool("createJiraIssue", {
        projectKey: "PROJ",
        issueType: "Task",
        summary: "Should fail",
      });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /Read-only mode is active/);
      assert.equal(fetchCalls.length, 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("exposes all 13 tools in read/write mode and 6 tools with --readonly via bin/attach-cli.mjs", async () => {
    const full = await runCli(["tools"]);
    assert.equal(full.code, 0, full.stderr);
    const fullTools = full.stdout.trim().split(/\r?\n/).filter(Boolean);
    assert.equal(fullTools.length, 13);
    for (const expected of [...READ_ONLY_TOOLS, ...WRITE_MUTATE_TOOLS]) {
      assert.ok(fullTools.includes(expected), `missing tool ${expected}`);
    }

    const ro = await runCli(["--readonly", "tools"]);
    assert.equal(ro.code, 0, ro.stderr);
    const roTools = ro.stdout.trim().split(/\r?\n/).filter(Boolean);
    assert.deepEqual(roTools.sort(), [...READ_ONLY_TOOLS].sort());
  });
});
