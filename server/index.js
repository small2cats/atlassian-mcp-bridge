#!/usr/bin/env node
/**
 * atlassian-mcp-bridge — Local STDIO MCP server for Jira and Confluence.
 *
 * Exposes 13 tools across Jira attachments, epic-to-Markdown local sync, Jira/Confluence
 * reads, lightweight version-only Confluence probes, and verified Jira/Confluence writes.
 * Supports hard read-only mode via ATLASSIAN_READONLY=1, MCP_READONLY=1, or --readonly.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFile, writeFile, access, mkdir } from "fs/promises";
import { constants, realpathSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { resolveConfig, loadDotEnv } from "./config.js";
import { adfToMarkdown } from "./adf-to-markdown.js";
import { registerReadTools } from "./atlassian-read-tools.js";
import { registerWriteTools } from "./atlassian-write-tools.js";
import { WRITE_MUTATE_TOOLS, guardWriteHandler, isReadOnlyMode } from "./readonly-guard.js";

function getFetch(fetchImpl) {
  return fetchImpl || globalThis.fetch;
}

async function getIssue(fetchImpl, baseUrl, authHeader, issueKey) {
  const doFetch = getFetch(fetchImpl);
  const url = `${baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=summary,description,issuetype,status,attachment`;
  const response = await doFetch(url, {
    method: "GET",
    headers: {
      Authorization: authHeader,
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Failed to get issue ${issueKey}: ${response.status} ${body}`);
  }
  return response.json();
}

async function searchIssues(fetchImpl, baseUrl, authHeader, jql, maxResults) {
  const doFetch = getFetch(fetchImpl);
  const allIssues = [];
  let truncated = false;
  let nextPageToken;

  while (true) {
    const remaining = maxResults - allIssues.length;
    const pageLimit = Math.max(1, Math.min(remaining, 50));
    const params = new URLSearchParams({
      jql,
      maxResults: String(pageLimit),
      fields: "summary,description,issuetype,status",
    });
    if (nextPageToken) {
      params.set("nextPageToken", nextPageToken);
    }

    const url = `${baseUrl}/rest/api/3/search/jql?${params.toString()}`;
    const response = await doFetch(url, {
      method: "GET",
      headers: {
        Authorization: authHeader,
        Accept: "application/json",
      },
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`JQL search failed: ${response.status} ${body}`);
    }

    const result = await response.json();
    const batch = Array.isArray(result.issues) ? result.issues : [];
    allIssues.push(...batch);

    if (allIssues.length > maxResults) {
      truncated = true;
      break;
    }
    if (allIssues.length >= maxResults && Boolean(result.nextPageToken)) {
      truncated = true;
      break;
    }
    if (!result.nextPageToken || batch.length === 0) {
      break;
    }
    nextPageToken = result.nextPageToken;
  }

  return { issues: allIssues, truncated };
}

async function deleteAttachment(fetchImpl, baseUrl, authHeader, attachmentId) {
  const doFetch = getFetch(fetchImpl);
  const url = `${baseUrl}/rest/api/3/attachment/${encodeURIComponent(attachmentId)}`;
  const response = await doFetch(url, {
    method: "DELETE",
    headers: {
      Authorization: authHeader,
    },
  });
  if (!response.ok && response.status !== 204) {
    const body = await response.text();
    throw new Error(`Failed to delete attachment ${attachmentId}: ${response.status} ${body}`);
  }
}

async function uploadAttachment(fetchImpl, baseUrl, authHeader, issueKey, filePath) {
  const doFetch = getFetch(fetchImpl);
  const fileName = path.basename(filePath);
  const fileBuffer = await readFile(filePath);
  const blob = new Blob([fileBuffer]);
  const formData = new FormData();
  formData.append("file", blob, fileName);

  const url = `${baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}/attachments`;
  const response = await doFetch(url, {
    method: "POST",
    headers: {
      Authorization: authHeader,
      "X-Atlassian-Token": "no-check",
    },
    body: formData,
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Failed to upload to ${issueKey}: ${response.status} ${body}`);
  }
  const result = await response.json();
  const uploaded = Array.isArray(result) ? result[0] : result;
  return `Uploaded ${uploaded.filename} (${uploaded.size} bytes) to ${issueKey}`;
}

function errOut(error) {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/**
 * Create a configured Atlassian MCP server instance.
 */
export function createAtlassianServer(options = {}) {
  const env = options.env || process.env;
  const argv = options.argv || process.argv.slice(2);
  const dotenvPaths = options.dotenvPaths;
  const fetchImpl = options.fetchImpl;
  const syncMaxOverride = options.syncMaxChildren;

  loadDotEnv({ env, dotenvPaths });

  const fetchFn = (...args) => getFetch(fetchImpl)(...args);
  const checkReadOnly = () => isReadOnlyMode({ env, argv });

  const getRuntimeConfig = () => {
    const cfg = resolveConfig({ env, argv, dotenvPaths: false });
    return {
      ...cfg,
      syncMaxChildren: syncMaxOverride ?? cfg.syncMaxChildren,
    };
  };

  const server = new McpServer({
    name: "atlassian-mcp-bridge",
    version: "1.0.0",
  });

  const registeredTools = [];
  const allHandlers = new Map();

  function registerTool(name, description, schema, handler) {
    const wrapped = WRITE_MUTATE_TOOLS.has(name)
      ? guardWriteHandler(name, handler, checkReadOnly)
      : handler;
    allHandlers.set(name, wrapped);

    if (checkReadOnly() && WRITE_MUTATE_TOOLS.has(name)) {
      return;
    }

    registeredTools.push(name);
    server.tool(name, description, schema, wrapped);
  }

  // ── Tool 1: Upload Jira Attachment ───────────────────────────────────────────
  registerTool(
    "upload_jira_attachment",
    "Upload a local file to a Jira issue as an attachment. Replaces any existing attachment with the same filename.",
    {
      issueKey: z.string().describe("Jira issue key, e.g. PROJ-101"),
      filePath: z.string().describe("Absolute path to the file on local disk"),
    },
    async ({ issueKey, filePath }) => {
      try {
        await access(filePath, constants.R_OK);
      } catch {
        return {
          content: [{ type: "text", text: `Error: File not found or not readable: ${filePath}` }],
          isError: true,
        };
      }

      try {
        const { baseUrl, authHeader } = getRuntimeConfig();
        const fileName = path.basename(filePath);
        const issue = await getIssue(fetchFn, baseUrl, authHeader, issueKey);
        const attachments = issue.fields?.attachment || [];
        const existing = attachments.find((a) => a.filename === fileName);

        let deletionMessage = "";
        if (existing) {
          await deleteAttachment(fetchFn, baseUrl, authHeader, existing.id);
          deletionMessage = `Deleted existing "${fileName}" (ID: ${existing.id}). `;
        }

        const uploadMessage = await uploadAttachment(fetchFn, baseUrl, authHeader, issueKey, filePath);
        return {
          content: [{ type: "text", text: `${deletionMessage}${uploadMessage}` }],
        };
      } catch (error) {
        return errOut(error);
      }
    }
  );

  // ── Tool 2: Sync Jira Epic & Child Stories to Local Markdown ─────────────────
  registerTool(
    "sync_jira_to_local",
    "Read a Jira epic and all its child issues, then write consolidated Epic and Stories Markdown files to local disk. " +
      "Paginates through every child issue and refuses outright (writing zero files) if the epic exceeds the max-children ceiling so partial reads never pose as complete specs.",
    {
      epicKey: z.string().describe("Jira epic key, e.g. PROJ-100"),
      outputDir: z.string().describe("Absolute path to the destination directory"),
      titlePrefix: z
        .string()
        .optional()
        .describe("Optional filename and heading prefix (defaults to epicKey, e.g. 'Billing Service')"),
      label: z
        .string()
        .optional()
        .describe("Optional category label inserted into filenames and heading (e.g. 'Core' -> '<prefix> - Core Epic.md')"),
    },
    async ({ epicKey, outputDir, titlePrefix, label }) => {
      try {
        const { baseUrl, authHeader, syncMaxChildren } = getRuntimeConfig();
        const prefix = String(titlePrefix || epicKey)
          .trim()
          .replace(/[/\\]+/g, "-");
        const cleanLabel = String(label || "")
          .trim()
          .replace(/[/\\]+/g, "-");
        const fileStem = cleanLabel ? `${prefix} - ${cleanLabel}` : prefix;

        console.error(`Reading epic ${epicKey}...`);
        const epic = await getIssue(fetchFn, baseUrl, authHeader, epicKey);
        const epicMarkdown = epic.fields?.description
          ? adfToMarkdown(epic.fields.description)
          : "*No description*";

        console.error(`Searching child issues of ${epicKey}...`);
        const { issues: stories, truncated } = await searchIssues(
          fetchFn,
          baseUrl,
          authHeader,
          `parent = ${epicKey} ORDER BY key ASC`,
          syncMaxChildren
        );

        if (truncated) {
          return {
            content: [
              {
                type: "text",
                text:
                  `Error: ${epicKey} exceeded the max-children ceiling of ${syncMaxChildren} ` +
                  `(fetched ${stories.length} with additional pages remaining). Nothing was written to disk: ` +
                  `a partial '${fileStem} - Stories.md' file would pose as a complete specification. ` +
                  "Raise ATLASSIAN_SYNC_MAX_CHILDREN deliberately if this epic legitimately holds more issues.",
              },
            ],
            isError: true,
          };
        }

        const today = new Date().toISOString().split("T")[0];
        const epicContent = [
          `# ${epic.fields?.summary || epicKey}`,
          "",
          `**Key:** ${epic.key || epicKey} | **Type:** ${epic.fields?.issuetype?.name || "?"} | **Status:** ${epic.fields?.status?.name || "?"}`,
          "",
          `**Synced from Jira:** ${today}`,
          "",
          "---",
          "",
          epicMarkdown,
        ].join("\n");

        const storiesHeading = cleanLabel ? `# ${prefix} — ${cleanLabel} Stories` : `# ${prefix} — Stories`;
        const storySections = [
          storiesHeading,
          "",
          `**Source epic:** ${epicKey} | **Stories:** ${stories.length} | **Synced:** ${today}`,
          "",
          "---",
        ];

        for (const story of stories) {
          const storyMd = story.fields?.description
            ? adfToMarkdown(story.fields.description)
            : "*No description*";
          storySections.push("");
          storySections.push(`## ${story.key}: ${story.fields?.summary || ""}`);
          storySections.push("");
          storySections.push(`**Status:** ${story.fields?.status?.name || "?"}`);
          storySections.push("");
          storySections.push(storyMd);
          storySections.push("");
          storySections.push("---");
        }

        const storiesContent = storySections.join("\n");
        const epicPath = path.join(outputDir, `${fileStem} - Epic.md`);
        const storiesPath = path.join(outputDir, `${fileStem} - Stories.md`);

        await mkdir(outputDir, { recursive: true });
        await writeFile(epicPath, epicContent, "utf-8");
        await writeFile(storiesPath, storiesContent, "utf-8");

        const epicSize = (await readFile(epicPath)).length;
        const storiesSize = (await readFile(storiesPath)).length;

        const summary = [
          `Synced ${epicKey} to local Markdown:`,
          "",
          `  Epic:    ${epicPath}`,
          `           ${epicSize.toLocaleString()} bytes`,
          `  Stories: ${storiesPath}`,
          `           ${storiesSize.toLocaleString()} bytes, ${stories.length} stories`,
          "",
          "Stories synced:",
          ...stories.map((s) => `  ${s.key}: ${s.fields?.summary || ""} [${s.fields?.status?.name || "?"}]`),
        ].join("\n");

        return { content: [{ type: "text", text: summary }] };
      } catch (error) {
        return errOut(error);
      }
    }
  );

  // ── Tool 3: List Jira Attachments ────────────────────────────────────────────
  registerTool(
    "list_jira_attachments",
    "List all attachments on a Jira issue (filename, ID, size in bytes, and created timestamp).",
    {
      issueKey: z.string().describe("Jira issue key, e.g. PROJ-101"),
    },
    async ({ issueKey }) => {
      try {
        const { baseUrl, authHeader } = getRuntimeConfig();
        const issue = await getIssue(fetchFn, baseUrl, authHeader, issueKey);
        const attachments = issue.fields?.attachment || [];
        if (attachments.length === 0) {
          return { content: [{ type: "text", text: `${issueKey}: no attachments.` }] };
        }
        const lines = attachments.map((a) => `  ${a.filename} | id=${a.id} | ${a.size} bytes | ${a.created}`);
        return {
          content: [{ type: "text", text: `${issueKey} attachments (${attachments.length}):\n${lines.join("\n")}` }],
        };
      } catch (error) {
        return errOut(error);
      }
    }
  );

  // ── Tool 4: Delete Jira Attachment (Strict Single-Selector Safety) ───────────
  registerTool(
    "delete_jira_attachment",
    "Delete attachment(s) from a Jira issue. Supply EXACTLY ONE selector: attachmentId, filename, or endsWith. " +
      "Providing zero or multiple selectors is refused immediately with nothing deleted.",
    {
      issueKey: z.string().describe("Jira issue key, e.g. PROJ-101"),
      attachmentId: z.string().optional().describe("Specific attachment ID to delete"),
      filename: z.string().optional().describe("Exact filename — deletes all attachments with this name"),
      endsWith: z.string().optional().describe("Suffix filter — deletes all attachments ending with this suffix (e.g. '.docx')"),
    },
    async ({ issueKey, attachmentId, filename, endsWith }) => {
      try {
        const idVal = typeof attachmentId === "string" ? attachmentId.trim() : "";
        const nameVal = typeof filename === "string" ? filename.trim() : "";
        const suffixVal = typeof endsWith === "string" ? endsWith.trim() : "";

        const given = [
          idVal ? "attachmentId" : "",
          nameVal ? "filename" : "",
          suffixVal ? "endsWith" : "",
        ].filter(Boolean);

        if (given.length === 0) {
          return {
            content: [{ type: "text", text: "Error: provide exactly one of attachmentId, filename, or endsWith." }],
            isError: true,
          };
        }
        if (given.length > 1) {
          return {
            content: [
              {
                type: "text",
                text:
                  `Error: provide exactly ONE selector; got ${given.length} (${given.join(", ")}). Nothing was deleted — ` +
                  "deletion is irreversible, so ambiguous requests are refused rather than resolved by precedence.",
              },
            ],
            isError: true,
          };
        }

        const { baseUrl, authHeader } = getRuntimeConfig();
        const deleted = [];

        if (idVal) {
          await deleteAttachment(fetchFn, baseUrl, authHeader, idVal);
          deleted.push(`id=${idVal}`);
        } else {
          const issue = await getIssue(fetchFn, baseUrl, authHeader, issueKey);
          const attachments = issue.fields?.attachment || [];
          const matches = attachments.filter((a) =>
            nameVal ? a.filename === nameVal : String(a.filename || "").endsWith(suffixVal)
          );
          if (matches.length === 0) {
            const criteria = nameVal ? `named "${nameVal}"` : `ending with "${suffixVal}"`;
            return { content: [{ type: "text", text: `${issueKey}: no attachment ${criteria} — nothing to delete.` }] };
          }
          for (const attachment of matches) {
            await deleteAttachment(fetchFn, baseUrl, authHeader, attachment.id);
            deleted.push(`${attachment.filename} (id=${attachment.id})`);
          }
        }

        return { content: [{ type: "text", text: `Deleted from ${issueKey}: ${deleted.join(", ")}` }] };
      } catch (error) {
        return errOut(error);
      }
    }
  );

  // ── Tools 5–9: Atlassian Read Tools ──────────────────────────────────────────
  registerReadTools(registerTool, { getRuntimeConfig, fetchImpl: fetchFn });

  // ── Tools 10–13: Atlassian Write Tools ───────────────────────────────────────
  registerWriteTools(registerTool, { getRuntimeConfig, fetchImpl: fetchFn });

  async function invokeTool(name, args = {}) {
    if (!allHandlers.has(name)) {
      throw new Error(`Unknown tool: ${name}`);
    }
    return allHandlers.get(name)(args, {});
  }

  return {
    server,
    registeredTools,
    invokeTool,
    isReadOnly: checkReadOnly,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(path.resolve(process.argv[1]));
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const { server, registeredTools, isReadOnly } = createAtlassianServer();
  const transport = new StdioServerTransport();
  server
    .connect(transport)
    .then(() => {
      const modeLabel = isReadOnly() ? "read-only" : "read/write";
      console.error(
        `atlassian-mcp-bridge running (${modeLabel}, ${registeredTools.length} tools): ${registeredTools.join(", ")}`
      );
    })
    .catch((error) => {
      console.error("Fatal error:", error);
      process.exit(1);
    });
}
