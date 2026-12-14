#!/usr/bin/env node
/**
 * attach-cli.mjs — STDIO MCP client companion for atlassian-mcp-bridge.
 *
 * Usage:
 *   node bin/attach-cli.mjs [--readonly] tools
 *   node bin/attach-cli.mjs [--readonly] list <issueKey>
 *   node bin/attach-cli.mjs upload <issueKey> <filePath>
 *   node bin/attach-cli.mjs delete <issueKey> <filename>
 *   node bin/attach-cli.mjs clear-suffix <issueKey> <suffix> [uploadFilePath]
 *   node bin/attach-cli.mjs [--readonly] call <toolName> <argsJsonFilePath>
 *   node bin/attach-cli.mjs selftest <issueKey>
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { writeFileSync, rmSync, readFileSync } from "fs";

const BIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(BIN_DIR, "..", "server", "index.js");

const textOf = (res) => (res?.content || []).map((c) => c.text).join("\n");

function printUsage() {
  console.log(
    "usage: node bin/attach-cli.mjs [--readonly] <tools|list|upload|delete|clear-suffix|call|selftest> [args]"
  );
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const readOnly = rawArgs.includes("--readonly");
  const args = rawArgs.filter((a) => a !== "--readonly");
  const [cmd, ...rest] = args;

  if (!cmd || cmd === "--help" || cmd === "-h") {
    printUsage();
    return;
  }

  const serverArgs = readOnly ? [SERVER_PATH, "--readonly"] : [SERVER_PATH];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: serverArgs,
    stderr: "pipe",
  });
  const client = new Client({ name: "atlassian-attach-cli", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);

  try {
    const call = async (name, toolArgs) => {
      const res = await client.callTool({ name, arguments: toolArgs });
      if (res?.isError) process.exitCode = 1;
      return res;
    };

    if (cmd === "tools") {
      const list = await client.listTools();
      console.log(list.tools.map((t) => t.name).join("\n"));
    } else if (cmd === "list") {
      if (!rest[0]) {
        console.error("Error: missing <issueKey>");
        process.exitCode = 1;
        return;
      }
      console.log(textOf(await call("list_jira_attachments", { issueKey: rest[0] })));
    } else if (cmd === "upload") {
      if (!rest[0] || !rest[1]) {
        console.error("Error: usage: upload <issueKey> <filePath>");
        process.exitCode = 1;
        return;
      }
      console.log(
        textOf(await call("upload_jira_attachment", { issueKey: rest[0], filePath: path.resolve(rest[1]) }))
      );
    } else if (cmd === "delete") {
      if (!rest[0] || !rest[1]) {
        console.error("Error: usage: delete <issueKey> <filename>");
        process.exitCode = 1;
        return;
      }
      console.log(
        textOf(await call("delete_jira_attachment", { issueKey: rest[0], filename: rest[1] }))
      );
    } else if (cmd === "clear-suffix") {
      const [issueKey, suffix, uploadFilePath] = rest;
      if (!issueKey || !suffix) {
        console.error("Error: usage: clear-suffix <issueKey> <suffix> [uploadFilePath]");
        process.exitCode = 1;
        return;
      }
      console.log(`=== ${issueKey} ===`);
      console.log("[before]\n" + textOf(await call("list_jira_attachments", { issueKey })));
      if (uploadFilePath) {
        console.log(
          "\n[upload replacement]\n" +
            textOf(
              await call("upload_jira_attachment", {
                issueKey,
                filePath: path.resolve(uploadFilePath),
              })
            )
        );
      }
      console.log(
        `\n[purge *${suffix}]\n` +
          textOf(await call("delete_jira_attachment", { issueKey, endsWith: suffix }))
      );
      console.log("\n[after]\n" + textOf(await call("list_jira_attachments", { issueKey })));
    } else if (cmd === "call") {
      const [toolName, argsPath] = rest;
      if (!toolName || !argsPath) {
        console.error("Error: usage: call <toolName> <argsJsonFilePath>");
        process.exitCode = 1;
        return;
      }
      const parsedArgs = JSON.parse(readFileSync(path.resolve(argsPath), "utf-8"));
      console.log(textOf(await call(toolName, parsedArgs)));
    } else if (cmd === "selftest") {
      const issueKey = rest[0];
      if (!issueKey) {
        console.error("Error: usage: selftest <issueKey>");
        process.exitCode = 1;
        return;
      }
      const tools = (await client.listTools()).tools.map((t) => t.name);
      console.log("TOOLS LOADED: " + tools.join(", "));
      const tmpName = `atlassian-attach-selftest-${process.pid}.txt`;
      const tmpFile = path.join(os.tmpdir(), tmpName);
      writeFileSync(tmpFile, "atlassian-mcp-bridge attach-cli selftest — safe to delete\n", "utf-8");
      try {
        console.log("\n[1 list before]\n" + textOf(await call("list_jira_attachments", { issueKey })));
        console.log(
          "\n[2 upload]\n" + textOf(await call("upload_jira_attachment", { issueKey, filePath: tmpFile }))
        );
        console.log("\n[3 list after upload]\n" + textOf(await call("list_jira_attachments", { issueKey })));
        console.log(
          "\n[4 upload again -> replace]\n" +
            textOf(await call("upload_jira_attachment", { issueKey, filePath: tmpFile }))
        );
        console.log(
          "\n[5 delete]\n" +
            textOf(await call("delete_jira_attachment", { issueKey, filename: tmpName }))
        );
        console.log("\n[6 list after delete]\n" + textOf(await call("list_jira_attachments", { issueKey })));
      } finally {
        rmSync(tmpFile, { force: true });
      }
    } else {
      printUsage();
      process.exitCode = 1;
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error("attach-cli error:", error?.message || error);
  process.exit(1);
});
