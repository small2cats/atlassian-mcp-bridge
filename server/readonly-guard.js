/**
 * Unified read-only guard for atlassian-mcp-bridge.
 *
 * Activated via ATLASSIAN_READONLY=1, MCP_READONLY=1, or CLI flag --readonly.
 */

export const READ_ONLY_TOOLS = new Set([
  "list_jira_attachments",
  "getJiraIssue",
  "searchJiraIssuesUsingJql",
  "getConfluencePage",
  "searchConfluenceUsingCql",
  "getConfluencePageVersion",
]);

export const WRITE_MUTATE_TOOLS = new Set([
  "upload_jira_attachment",
  "delete_jira_attachment",
  "sync_jira_to_local",
  "createJiraIssue",
  "editJiraIssue",
  "createConfluencePage",
  "updateConfluencePage",
]);

const TRUTHY_RE = /^(1|true|yes|on)$/i;

/**
 * Determine whether hard read-only mode is active from environment or argv.
 */
export function isReadOnlyMode({ env = process.env, argv = process.argv.slice(2) } = {}) {
  if (Array.isArray(argv) && argv.includes("--readonly")) {
    return true;
  }
  const atl = String(env?.ATLASSIAN_READONLY ?? "").trim();
  const mcp = String(env?.MCP_READONLY ?? "").trim();
  return TRUTHY_RE.test(atl) || TRUTHY_RE.test(mcp);
}

/**
 * Standard MCP error payload returned when a write or mutate tool is blocked.
 */
export function readOnlyRefusalResult(toolName) {
  return {
    content: [
      {
        type: "text",
        text: `Error: Read-only mode is active (ATLASSIAN_READONLY). Tool '${toolName}' is disabled; only read operations are permitted.`,
      },
    ],
    isError: true,
  };
}

/**
 * Wrap a mutating tool handler so read-only checks happen before any I/O.
 */
export function guardWriteHandler(toolName, handler, isReadOnlyFn) {
  return async (args, extra) => {
    if (isReadOnlyFn()) {
      return readOnlyRefusalResult(toolName);
    }
    return handler(args, extra);
  };
}
