# atlassian-mcp-bridge

[![CI](https://github.com/small2cats/atlassian-mcp-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/small2cats/atlassian-mcp-bridge/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/small2cats/atlassian-mcp-bridge)](https://github.com/small2cats/atlassian-mcp-bridge/releases/latest)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](package.json)

A lightweight local STDIO Model Context Protocol (MCP) server for Jira Cloud and Confluence Cloud written in plain Node.js (`>=20`). No Docker containers, no local web servers, and no browser OAuth dance.

## Why This Exists

Hosted OAuth MCP connectors break at awkward moments: headless agent sessions expire tokens, account switches wipe cached credentials, and simple document sync tasks pull down huge container images just to format Jira payloads. Meanwhile, hand-rolled scripts often hit subtle failure modes when working against Atlassian APIs at scale.

`atlassian-mcp-bridge` replaces that whole stack with a small single-process STDIO server using standard Atlassian API tokens (via environment variables or a gitignored `.env`) and builds in hard safeguards learned the hard way:

- **Bidirectional Markdown conversion without dependencies:** Converts Jira Atlassian Document Format (ADF) JSON and Confluence storage XHTML cleanly into Markdown for LLM context, and compiles Markdown back into valid ADF or Confluence storage XHTML on writes—leaving `snake_case` identifiers untouched.
- **Refusal on truncated epic syncs (`sync_jira_to_local`):** Paginates through every child issue up to `ATLASSIAN_SYNC_MAX_CHILDREN` (default `1000`). If Jira still has more pages past the ceiling, the tool fails loudly and writes **zero files to disk** so a partial export never gets mistaken for a full specification.
- **Strict single-selector attachment deletion (`delete_jira_attachment`):** Refuses immediately unless **exactly one** of `attachmentId`, `filename`, or `endsWith` is supplied. Ambiguous calls never guess precedence on an irreversible delete.
- **Zero-body Confluence version probes (`getConfluencePageVersion`):** Checks `version`, `lastModified`, and `title` for one page or a batch of pages without pulling `body.storage`, cutting token and bandwidth overhead for staleness polling.
- **Mandatory read-back verification (`editJiraIssue`, `updateConfluencePage`):** Every edit immediately queries Jira or Confluence back to verify stored length, summary, and optimistic `version + 1` persistence (plus a pre-warning above 30,000 ADF chars).
- **Hard read-only mode:** Setting `ATLASSIAN_READONLY=1`, `MCP_READONLY=1`, or `--readonly` strips all 7 write/mutate tools from `tools/list` and enforces a runtime guard before any network or disk mutation can occur.

## Architecture

```mermaid
flowchart LR
    Client["MCP Client (Claude Code / Desktop / CLI)"] <-->|JSON-RPC over STDIO| Server["atlassian-mcp-bridge (Node.js >= 20)"]
    Guard["Read-Only Guard (ATLASSIAN_READONLY / --readonly)"] -.->|Filters & blocks writes| Server
    Config["Config & .env Loader (HTTPS + Basic Auth)"] --> Server
    Conv["ADF & Storage XHTML Converters"] <--> Server
    Server -->|REST API v3| Jira["Jira Cloud (/rest/api/3/*)"]
    Server -->|REST API| Conf["Confluence Cloud (/wiki/rest/api/*)"]
    Server -->|Complete epic exports| Disk["Local Markdown Files"]
```

## Quick Start

### 1. Clone and install

```bash
git clone https://github.com/small2cats/atlassian-mcp-bridge.git
cd atlassian-mcp-bridge
npm ci
```

### 2. Configure credentials

Copy `.env.example` to `.env` (gitignored) or pass the variables directly in your MCP client config:

```dotenv
ATLASSIAN_BASE_URL=https://your-domain.atlassian.net
ATLASSIAN_EMAIL=you@example.com
ATLASSIAN_API_TOKEN=your-atlassian-api-token
```

Legacy `JIRA_BASE_URL`, `JIRA_EMAIL`, and `JIRA_API_TOKEN` aliases are also accepted if `ATLASSIAN_*` variables are unset. `ATLASSIAN_BASE_URL` must use `https://`; trailing slashes are stripped automatically.

### 3. Wire into Claude Code (`.mcp.json`) or Claude Desktop

Standard read/write profile:

```json
{
  "mcpServers": {
    "atlassian": {
      "command": "node",
      "args": ["/path/to/atlassian-mcp-bridge/server/index.js"],
      "env": {
        "ATLASSIAN_BASE_URL": "https://your-domain.atlassian.net",
        "ATLASSIAN_EMAIL": "you@example.com",
        "ATLASSIAN_API_TOKEN": "your-atlassian-api-token"
      }
    }
  }
}
```

Locked-down read-only profile (exposes only the 6 read tools):

```json
{
  "mcpServers": {
    "atlassian-readonly": {
      "command": "node",
      "args": ["/path/to/atlassian-mcp-bridge/server/index.js", "--readonly"],
      "env": {
        "ATLASSIAN_BASE_URL": "https://your-domain.atlassian.net",
        "ATLASSIAN_EMAIL": "you@example.com",
        "ATLASSIAN_API_TOKEN": "your-atlassian-api-token",
        "ATLASSIAN_READONLY": "1"
      }
    }
  }
}
```

## Tool Reference (13 Tools)

| # | Tool Name | Mode | Description & Safety Guarantees |
| :--- | :--- | :---: | :--- |
| 1 | `list_jira_attachments` | Read | Lists attachment filenames, IDs, byte sizes, and creation timestamps for an issue. |
| 2 | `getJiraIssue` | Read | Fetches a Jira issue and renders its ADF description to Markdown. |
| 3 | `searchJiraIssuesUsingJql` | Read | Runs JQL queries with `nextPageToken` auto-pagination (`key \| type \| status \| summary`). |
| 4 | `getConfluencePage` | Read | Fetches a page by `pageId`, `title` (+ optional `spaceKey`), or `cql` and converts storage XHTML to Markdown. |
| 5 | `searchConfluenceUsingCql` | Read | Searches Confluence via CQL (`id \| type \| space \| title \| url`). |
| 6 | `getConfluencePageVersion` | Read | Probes version number, timestamp, and title for one `pageId` or batched `pageIds` without fetching page bodies. |
| 7 | `upload_jira_attachment` | Write | Checks file readability, deletes any existing attachment sharing the filename, then uploads via multipart `FormData`. |
| 8 | `delete_jira_attachment` | Write | Deletes attachment(s) using **exactly one** of `attachmentId`, `filename`, or `endsWith`; rejects ambiguous requests. |
| 9 | `sync_jira_to_local` | Write | Exports an epic and all child stories to `<prefix> - Epic.md` and `<prefix> - Stories.md`; aborts with zero disk writes if truncated. |
| 10 | `createJiraIssue` | Write | Creates a Jira issue (optional parent key) converting Markdown description to ADF. |
| 11 | `editJiraIssue` | Write | Updates summary/description (Markdown -> ADF, warns past 30K ADF chars) and reads the issue back to verify persistence. |
| 12 | `createConfluencePage` | Write | Creates a Confluence page (optional parent ID) converting Markdown body to storage XHTML. |
| 13 | `updateConfluencePage` | Write | Fetches current version, submits full body at `version + 1`, and reads back to confirm stored version and byte length. |

## Read-Only Mode

Activate hard read-only mode via any of:

- `ATLASSIAN_READONLY=1` (also accepts `true`, `yes`, `on`)
- `MCP_READONLY=1`
- `--readonly` CLI argument (`npm run start:readonly`)

When enabled at startup:
1. Only the 6 read tools (`list_jira_attachments`, `getJiraIssue`, `searchJiraIssuesUsingJql`, `getConfluencePage`, `searchConfluenceUsingCql`, `getConfluencePageVersion`) are registered with the MCP server (`tools/list`).
2. Every mutating handler is wrapped with `guardWriteHandler`, returning `isError: true` immediately if invoked dynamically—zero network requests or filesystem changes are made.

## Companion STDIO CLI (`bin/attach-cli.mjs`)

For shell scripts or quick checks, `bin/attach-cli.mjs` spawns the actual STDIO server (`server/index.js`) as an MCP client:

```bash
# List exposed tools (13 normally, 6 with --readonly)
node bin/attach-cli.mjs tools
node bin/attach-cli.mjs --readonly tools

# Inspect, upload, replace, or purge attachments
node bin/attach-cli.mjs list PROJ-101
node bin/attach-cli.mjs upload PROJ-101 ./docs/spec.md
node bin/attach-cli.mjs delete PROJ-101 old-spec.md
node bin/attach-cli.mjs clear-suffix PROJ-101 .docx ./docs/spec.md

# Invoke any MCP tool with a JSON argument file
node bin/attach-cli.mjs call getConfluencePageVersion ./args.json

# Run a live attachment upload/replace/delete round-trip on an issue
node bin/attach-cli.mjs selftest PROJ-101
```

## Supported Markdown Subset on Writes

The built-in `markdownToAdf` and `markdownToStorage` converters intentionally target a predictable subset without external AST packages:

- **Blocks:** `#`–`######` headings, paragraphs, `---` horizontal rules, fenced ```` ```lang ```` code blocks, `>` blockquotes, GFM pipe tables (`| h1 | h2 |` + `| --- | --- |`), and flat `-`/`*`/`+` or `1.` lists.
- **Inline:** `` `code` ``, `[text](url)`, `**bold**`, and `*italic*`.
- **Preserved literally:** `_underscore_` and `__double_underscore__` markers are left untouched so `snake_case_names` never get mangled into italics.

## Running Tests Offline

All unit and MCP integration tests mock `globalThis.fetch` / inject `fetchImpl` and run without Atlassian credentials or network access:

```bash
npm test
```

## License

Released under the [GNU General Public License v3.0](LICENSE).

## Author

**Umer Farooq Baig**
- Email: [umer.f@outlook.com](mailto:umer.f@outlook.com)
- GitHub: [github.com/small2cats](https://github.com/small2cats)
- Website: [small2cats.github.io](https://small2cats.github.io)
- LinkedIn: [linkedin.com/in/ufb](https://www.linkedin.com/in/ufb)
