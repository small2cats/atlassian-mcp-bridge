import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, access } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAtlassianServer } from "../server/index.js";

function baseEnv(extra = {}) {
  return {
    ATLASSIAN_BASE_URL: "https://acme.atlassian.net/",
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

describe("Jira attachments & truncation-safe epic sync", () => {
  it("lists populated and empty Jira attachments", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/issue/PROJ-10?")) {
        return jsonResponse({
          key: "PROJ-10",
          fields: {
            attachment: [
              { id: "4001", filename: "spec.md", size: 512, created: "2026-10-01T10:00:00Z" },
            ],
          },
        });
      }
      return jsonResponse({ key: "PROJ-11", fields: { attachment: [] } });
    };

    const { invokeTool } = createAtlassianServer({ env: baseEnv(), dotenvPaths: false, fetchImpl });

    const populated = await invokeTool("list_jira_attachments", { issueKey: "PROJ-10" });
    assert.equal(populated.isError, undefined);
    assert.match(populated.content[0].text, /PROJ-10 attachments \(1\):/);
    assert.match(populated.content[0].text, /spec\.md \| id=4001 \| 512 bytes/);

    const empty = await invokeTool("list_jira_attachments", { issueKey: "PROJ-11" });
    assert.equal(empty.content[0].text, "PROJ-11: no attachments.");
  });

  it("uploads fresh file or replaces existing attachment by filename", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amb-upload-"));
    try {
      const targetFile = path.join(tmpDir, "notes.md");
      await writeFile(targetFile, "# Notes\n", "utf-8");

      const calls = [];
      let existingAttachments = [
        { id: "3001", filename: "notes.md", size: 10, created: "2026-10-01T00:00:00Z" },
      ];

      const fetchImpl = async (url, init = {}) => {
        calls.push({ method: init.method || "GET", url, headers: init.headers });
        if ((init.method || "GET") === "GET") {
          return jsonResponse({ key: "PROJ-12", fields: { attachment: existingAttachments } });
        }
        if (init.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        if (init.method === "POST") {
          return jsonResponse([{ filename: "notes.md", size: 8 }]);
        }
        throw new Error(`Unexpected call: ${init.method} ${url}`);
      };

      const { invokeTool } = createAtlassianServer({ env: baseEnv(), dotenvPaths: false, fetchImpl });

      const replaced = await invokeTool("upload_jira_attachment", {
        issueKey: "PROJ-12",
        filePath: targetFile,
      });
      assert.equal(replaced.isError, undefined);
      assert.match(replaced.content[0].text, /Deleted existing "notes\.md" \(ID: 3001\)\. Uploaded notes\.md \(8 bytes\) to PROJ-12/);
      assert.equal(calls.filter((c) => c.method === "DELETE").length, 1);
      assert.equal(calls[2].headers["X-Atlassian-Token"], "no-check");

      calls.length = 0;
      existingAttachments = [];
      const fresh = await invokeTool("upload_jira_attachment", {
        issueKey: "PROJ-12",
        filePath: targetFile,
      });
      assert.match(fresh.content[0].text, /^Uploaded notes\.md \(8 bytes\) to PROJ-12$/);
      assert.equal(calls.filter((c) => c.method === "DELETE").length, 0);

      const missing = await invokeTool("upload_jira_attachment", {
        issueKey: "PROJ-12",
        filePath: path.join(tmpDir, "missing.md"),
      });
      assert.equal(missing.isError, true);
      assert.match(missing.content[0].text, /File not found/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses zero or multiple selectors on delete_jira_attachment with zero DELETE calls", async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push({ method: init.method || "GET", url });
      if ((init.method || "GET") === "GET") {
        return jsonResponse({
          key: "PROJ-20",
          fields: {
            attachment: [
              { id: "5001", filename: "old.docx" },
              { id: "5002", filename: "draft.docx" },
              { id: "5003", filename: "keep.md" },
            ],
          },
        });
      }
      if (init.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request: ${init.method} ${url}`);
    };

    const { invokeTool } = createAtlassianServer({ env: baseEnv(), dotenvPaths: false, fetchImpl });

    // Multi-selector refusal
    const multi = await invokeTool("delete_jira_attachment", {
      issueKey: "PROJ-20",
      filename: "old.docx",
      endsWith: ".docx",
    });
    assert.equal(multi.isError, true);
    assert.match(multi.content[0].text, /provide exactly ONE selector; got 2/);
    assert.equal(calls.length, 0);

    // Three-selector refusal
    const triple = await invokeTool("delete_jira_attachment", {
      issueKey: "PROJ-20",
      attachmentId: "5001",
      filename: "old.docx",
      endsWith: ".docx",
    });
    assert.equal(triple.isError, true);
    assert.equal(calls.length, 0);

    // Zero-selector / whitespace refusal
    const zero = await invokeTool("delete_jira_attachment", {
      issueKey: "PROJ-20",
      filename: "   ",
    });
    assert.equal(zero.isError, true);
    assert.match(zero.content[0].text, /provide exactly one of/);
    assert.equal(calls.length, 0);

    // Valid endsWith deletion
    const bySuffix = await invokeTool("delete_jira_attachment", {
      issueKey: "PROJ-20",
      endsWith: ".docx",
    });
    assert.equal(bySuffix.isError, undefined);
    assert.match(bySuffix.content[0].text, /old\.docx \(id=5001\), draft\.docx \(id=5002\)/);
    assert.equal(calls.filter((c) => c.method === "DELETE").length, 2);

    // Valid direct attachmentId deletion
    calls.length = 0;
    const byId = await invokeTool("delete_jira_attachment", {
      issueKey: "PROJ-20",
      attachmentId: "5003",
    });
    assert.equal(byId.isError, undefined);
    assert.match(byId.content[0].text, /Deleted from PROJ-20: id=5003/);
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      ["DELETE https://acme.atlassian.net/rest/api/3/attachment/5003"]
    );
  });

  it("refuses sync_jira_to_local on pagination truncation and writes zero files to disk", async () => {
    const tmpBase = await mkdtemp(path.join(os.tmpdir(), "amb-sync-trunc-"));
    const nonExistentOutputDir = path.join(tmpBase, "nested-output");

    try {
      const fetchImpl = async (url) => {
        if (url.includes("/rest/api/3/issue/PROJ-100?")) {
          return jsonResponse({
            key: "PROJ-100",
            fields: {
              summary: "Payments Epic",
              issuetype: { name: "Epic" },
              status: { name: "In Progress" },
              description: {
                version: 1,
                type: "doc",
                content: [{ type: "paragraph", content: [{ type: "text", text: "Epic body" }] }],
              },
            },
          });
        }
        if (url.includes("/rest/api/3/search/jql?")) {
          const parsed = new URL(url);
          const token = parsed.searchParams.get("nextPageToken");
          if (!token) {
            return jsonResponse({
              issues: [
                { key: "PROJ-101", fields: { summary: "S1", status: { name: "Open" } } },
                { key: "PROJ-102", fields: { summary: "S2", status: { name: "Open" } } },
              ],
              nextPageToken: "page-2",
            });
          }
          return jsonResponse({
            issues: [{ key: "PROJ-103", fields: { summary: "S3", status: { name: "Open" } } }],
            nextPageToken: "page-3",
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const { invokeTool } = createAtlassianServer({
        env: baseEnv(),
        dotenvPaths: false,
        fetchImpl,
        syncMaxChildren: 3,
      });

      const res = await invokeTool("sync_jira_to_local", {
        epicKey: "PROJ-100",
        outputDir: nonExistentOutputDir,
        titlePrefix: "Payments",
      });

      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /exceeded the max-children ceiling of 3/);
      assert.match(res.content[0].text, /Nothing was written to disk/);
      assert.equal(existsSync(nonExistentOutputDir), false);
    } finally {
      await rm(tmpBase, { recursive: true, force: true });
    }
  });

  it("syncs complete multi-page epic and child stories cleanly when within ceiling", async () => {
    const outputDir = await mkdtemp(path.join(os.tmpdir(), "amb-sync-ok-"));
    try {
      const fetchImpl = async (url) => {
        if (url.includes("/rest/api/3/issue/PROJ-200?")) {
          return jsonResponse({
            key: "PROJ-200",
            fields: {
              summary: "Billing Service",
              issuetype: { name: "Epic" },
              status: { name: "Active" },
              description: {
                version: 1,
                type: "doc",
                content: [{ type: "paragraph", content: [{ type: "text", text: "Billing epic details" }] }],
              },
            },
          });
        }
        if (url.includes("/rest/api/3/search/jql?")) {
          const token = new URL(url).searchParams.get("nextPageToken");
          if (!token) {
            return jsonResponse({
              issues: [
                {
                  key: "PROJ-201",
                  fields: {
                    summary: "Create ledger",
                    status: { name: "Done" },
                    description: {
                      version: 1,
                      type: "doc",
                      content: [{ type: "paragraph", content: [{ type: "text", text: "Ledger story" }] }],
                    },
                  },
                },
              ],
              nextPageToken: "page-two",
            });
          }
          return jsonResponse({
            issues: [
              {
                key: "PROJ-202",
                fields: {
                  summary: "Export invoices",
                  status: { name: "In Review" },
                  description: null,
                },
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const { invokeTool } = createAtlassianServer({ env: baseEnv(), dotenvPaths: false, fetchImpl });

      const res = await invokeTool("sync_jira_to_local", {
        epicKey: "PROJ-200",
        outputDir,
        titlePrefix: "Billing",
        label: "Core",
      });

      assert.equal(res.isError, undefined);
      assert.match(res.content[0].text, /2 stories/);

      const epicFile = path.join(outputDir, "Billing - Core - Epic.md");
      const storiesFile = path.join(outputDir, "Billing - Core - Stories.md");
      await access(epicFile);
      await access(storiesFile);

      const epicMd = await readFile(epicFile, "utf-8");
      const storiesMd = await readFile(storiesFile, "utf-8");
      assert.match(epicMd, /# Billing Service/);
      assert.match(epicMd, /Billing epic details/);
      assert.match(storiesMd, /# Billing — Core Stories/);
      assert.match(storiesMd, /## PROJ-201: Create ledger/);
      assert.match(storiesMd, /Ledger story/);
      assert.match(storiesMd, /## PROJ-202: Export invoices/);
      assert.match(storiesMd, /\*No description\*/);
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });
});
