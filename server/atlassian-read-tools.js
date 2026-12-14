/**
 * Read-only Jira and Confluence MCP tools (API token / HTTP Basic auth).
 *
 * Includes Confluence storage XHTML to Markdown conversion and a metadata-only
 * page version probe for cheap staleness checks.
 */

import { z } from "zod";
import { adfToMarkdown } from "./adf-to-markdown.js";

function getFetch(fetchImpl) {
  return fetchImpl || globalThis.fetch;
}

async function apiGetJson(fetchImpl, url, authHeader) {
  const doFetch = getFetch(fetchImpl);
  const res = await doFetch(url, {
    method: "GET",
    headers: {
      Authorization: authHeader,
      Accept: "application/json",
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GET ${url} -> ${res.status} ${text.slice(0, 600)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`GET ${url} -> non-JSON response: ${text.slice(0, 300)}`);
  }
}

function errOut(error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

// ─── Confluence storage XHTML -> Markdown ────────────────────────────────────────

function htmlDecode(s) {
  if (!s) return "";
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&hellip;/g, "…")
    .replace(/&rsquo;/g, "’")
    .replace(/&lsquo;/g, "‘")
    .replace(/&rdquo;/g, "”")
    .replace(/&ldquo;/g, "“")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return "";
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return "";
      }
    })
    .replace(/&amp;/g, "&");
}

function inlineToMd(s) {
  return (s || "")
    .replace(/<\s*br\s*\/?\s*>/gi, "  \n")
    .replace(/<\/?(?:strong|b)\b[^>]*>/gi, "**")
    .replace(/<\/?(?:em|i)\b[^>]*>/gi, "*")
    .replace(/<\s*code\b[^>]*>([\s\S]*?)<\/\s*code\s*>/gi, "`$1`")
    .replace(/<\s*a\b[^>]*\bhref\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/\s*a\s*>/gi, "[$2]($1)")
    .replace(/<ac:link\b[^>]*>[\s\S]*?ri:content-title\s*=\s*"([^"]*)"[\s\S]*?<\/ac:link>/gi, "[$1]");
}

function stripInline(s) {
  return htmlDecode(inlineToMd(s).replace(/<[^>]+>/g, ""))
    .replace(/[ \t]+/g, " ")
    .trim();
}

function listItems(itemsHtml, bullet) {
  const out = [];
  const re = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
  let match;
  while ((match = re.exec(itemsHtml))) {
    out.push(bullet + stripInline(match[1]));
  }
  return out.join("\n");
}

function convertTable(tbl) {
  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let r;
  while ((r = trRe.exec(tbl))) {
    const cellRe = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi;
    let c;
    const cells = [];
    while ((c = cellRe.exec(r[1]))) {
      cells.push(stripInline(c[1]).replace(/\n/g, " ").replace(/\|/g, "\\|"));
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return "";
  const width = Math.max(...rows.map((x) => x.length));
  const fmt = (cells) =>
    "| " + Array.from({ length: width }, (_, i) => cells[i] || "").join(" | ") + " |";
  const out = [fmt(rows[0]), "| " + Array(width).fill("---").join(" | ") + " |"];
  for (let i = 1; i < rows.length; i++) {
    out.push(fmt(rows[i]));
  }
  return "\n" + out.join("\n") + "\n";
}

export function storageToMarkdown(xhtml) {
  if (!xhtml) return "*(empty page)*";
  let s = String(xhtml);

  const codeBlocks = [];
  s = s.replace(
    /<ac:structured-macro\b[^>]*ac:name="code"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_m, inner) => {
      const cdataMatch = inner.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
      const codeBody = cdataMatch ? cdataMatch[1] : "";
      const langMatch = inner.match(/ac:name="language"[^>]*>([^<]*)</i);
      const lang = langMatch ? langMatch[1].trim() : "";
      codeBlocks.push("```" + lang + "\n" + codeBody + "\n```");
      return `@@CODE${codeBlocks.length - 1}@@`;
    }
  );

  s = s.replace(/<table\b[\s\S]*?<\/table>/gi, (tbl) => convertTable(tbl));

  for (let i = 6; i >= 1; i--) {
    const re = new RegExp(`<h${i}\\b[^>]*>([\\s\\S]*?)<\\/h${i}>`, "gi");
    s = s.replace(re, (_m, c) => `\n${"#".repeat(i)} ${stripInline(c)}\n`);
  }

  s = s.replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi, (_m, items) => "\n" + listItems(items, "- ") + "\n");
  s = s.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_m, items) => "\n" + listItems(items, "1. ") + "\n");

  s = s.replace(
    /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi,
    (_m, c) => "\n> " + stripInline(c).replace(/\n/g, "\n> ") + "\n"
  );

  s = s.replace(/<p\b[^>]*>([\s\S]*?)<\/p>/gi, (_m, c) => `\n${stripInline(c)}\n`);
  s = s.replace(/<hr\s*\/?>/gi, "\n---\n");

  s = stripInline(s);

  s = s.replace(/@@CODE(\d+)@@/g, (_m, i) => "\n" + codeBlocks[Number(i)] + "\n");

  return s
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

// ─── Tool registration ───────────────────────────────────────────────────────────

export function registerReadTools(registerTool, { getRuntimeConfig, fetchImpl }) {
  registerTool(
    "getJiraIssue",
    "Read a single Jira issue — summary, type, status, priority, assignee, labels, parent, and the description rendered to Markdown.",
    {
      issueKey: z.string().describe("Jira issue key, e.g. PROJ-101 or ENG-42"),
    },
    async ({ issueKey }) => {
      try {
        const { baseUrl, authHeader } = getRuntimeConfig();
        const fields =
          "summary,description,issuetype,status,priority,assignee,reporter,labels,parent,created,updated";
        const d = await apiGetJson(
          fetchImpl,
          `${baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=${fields}`,
          authHeader
        );
        const f = d.fields || {};
        const lines = [
          `# ${d.key}: ${f.summary || ""}`,
          `**Type:** ${f.issuetype?.name || "?"} | **Status:** ${f.status?.name || "?"} | **Priority:** ${f.priority?.name || "—"} | **Assignee:** ${f.assignee?.displayName || "Unassigned"}`,
        ];
        if (f.parent) {
          lines.push(`**Parent:** ${f.parent.key} (${f.parent.fields?.summary || ""})`);
        }
        if (Array.isArray(f.labels) && f.labels.length) {
          lines.push(`**Labels:** ${f.labels.join(", ")}`);
        }
        lines.push(`**Created:** ${f.created || "?"} | **Updated:** ${f.updated || "?"}`, "", "---", "");
        lines.push(f.description ? adfToMarkdown(f.description) : "*No description*");
        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (error) {
        return errOut(error);
      }
    }
  );

  registerTool(
    "searchJiraIssuesUsingJql",
    "Search Jira issues using a JQL string with token-based auto-pagination. Returns `key | type | status | summary` per match.",
    {
      jql: z.string().describe('JQL string, e.g. "parent = PROJ-100 ORDER BY key ASC"'),
      maxResults: z.number().optional().describe("Maximum issues to return (default 50)"),
    },
    async ({ jql, maxResults }) => {
      try {
        const { baseUrl, authHeader } = getRuntimeConfig();
        const cap = maxResults && maxResults > 0 ? maxResults : 50;
        const all = [];
        let token;

        while (all.length < cap) {
          const params = new URLSearchParams({
            jql,
            maxResults: String(Math.min(cap - all.length, 50)),
            fields: "summary,issuetype,status",
          });
          if (token) params.set("nextPageToken", token);

          const res = await apiGetJson(
            fetchImpl,
            `${baseUrl}/rest/api/3/search/jql?${params.toString()}`,
            authHeader
          );
          const batch = Array.isArray(res.issues) ? res.issues : [];
          all.push(...batch);
          if (!res.nextPageToken || batch.length === 0) break;
          token = res.nextPageToken;
        }

        if (!all.length) {
          return { content: [{ type: "text", text: `No issues match JQL: ${jql}` }] };
        }
        const lines = all.map(
          (item) =>
            `${item.key} | ${item.fields?.issuetype?.name || "?"} | ${item.fields?.status?.name || "?"} | ${item.fields?.summary || ""}`
        );
        return {
          content: [{ type: "text", text: `${all.length} issue(s) for JQL: ${jql}\n\n${lines.join("\n")}` }],
        };
      } catch (error) {
        return errOut(error);
      }
    }
  );

  registerTool(
    "getConfluencePage",
    "Read a Confluence page by pageId, by title (+ optional spaceKey), or by CQL. Returns title, ID, space, version number, URL, and Markdown body.",
    {
      pageId: z.string().optional().describe("Confluence page ID, e.g. 1201"),
      title: z.string().optional().describe('Page title lookup, e.g. "Service Architecture"'),
      spaceKey: z.string().optional().describe("Optional space key to disambiguate title lookup, e.g. ENG"),
      cql: z.string().optional().describe('Optional CQL query to locate a single page, e.g. "type=page AND space=ENG AND title ~ \\"Runbook\\""'),
    },
    async ({ pageId, title, spaceKey, cql }) => {
      try {
        const { baseUrl, authHeader } = getRuntimeConfig();
        const wiki = `${baseUrl}/wiki`;
        let page;

        if (pageId) {
          page = await apiGetJson(
            fetchImpl,
            `${wiki}/rest/api/content/${encodeURIComponent(pageId)}?expand=body.storage,version,space`,
            authHeader
          );
        } else if (title) {
          const params = new URLSearchParams({
            title,
            expand: "body.storage,version,space",
            limit: "1",
          });
          if (spaceKey) params.set("spaceKey", spaceKey);
          const r = await apiGetJson(fetchImpl, `${wiki}/rest/api/content?${params.toString()}`, authHeader);
          page = (r.results || [])[0];
          if (!page) {
            return {
              content: [
                {
                  type: "text",
                  text: `No Confluence page titled "${title}"${spaceKey ? ` in space ${spaceKey}` : ""}.`,
                },
              ],
            };
          }
        } else if (cql) {
          const params = new URLSearchParams({
            cql,
            expand: "body.storage,version,space",
            limit: "1",
          });
          const r = await apiGetJson(
            fetchImpl,
            `${wiki}/rest/api/content/search?${params.toString()}`,
            authHeader
          );
          page = (r.results || [])[0];
          if (!page) {
            return {
              content: [{ type: "text", text: `No Confluence page matched CQL: ${cql}` }],
            };
          }
        } else {
          return {
            content: [{ type: "text", text: "Provide pageId, title (+ optional spaceKey), or cql." }],
            isError: true,
          };
        }

        const md = storageToMarkdown(page.body?.storage?.value || "");
        const url = `${wiki}${page._links?.webui || `/pages/${page.id}`}`;
        const head = [
          `# ${page.title}`,
          `**Page ID:** ${page.id} | **Space:** ${page.space?.key || "?"} | **Version:** ${page.version?.number ?? "?"}`,
          `**URL:** ${url}`,
          "",
          "---",
          "",
        ].join("\n");
        return { content: [{ type: "text", text: head + md }] };
      } catch (error) {
        return errOut(error);
      }
    }
  );

  registerTool(
    "searchConfluenceUsingCql",
    "Search Confluence with a CQL string. Returns `id | type | space | title | url` per match.",
    {
      cql: z.string().describe('CQL string, e.g. "type=page AND space=ENG AND title ~ \\"Architecture\\""'),
      limit: z.number().optional().describe("Maximum results to return (default 25)"),
    },
    async ({ cql, limit }) => {
      try {
        const { baseUrl, authHeader } = getRuntimeConfig();
        const wiki = `${baseUrl}/wiki`;
        const params = new URLSearchParams({
          cql,
          limit: String(limit && limit > 0 ? limit : 25),
          expand: "content.space",
        });
        const res = await apiGetJson(fetchImpl, `${wiki}/rest/api/search?${params.toString()}`, authHeader);
        const results = res.results || [];
        if (!results.length) {
          return { content: [{ type: "text", text: `No Confluence results for CQL: ${cql}` }] };
        }
        const lines = results.map((entry) => {
          const content = entry.content || {};
          const rel = entry.url || content._links?.webui || "";
          const url = rel ? `${wiki}${rel}` : "";
          const title = (entry.title || content.title || "")
            .replace(/<[^>]+>/g, "")
            .replace(/@@@END?HL@@@/g, "");
          return `${content.id || "?"} | ${content.type || entry.entityType || "?"} | ${content.space?.key || "?"} | ${title} | ${url}`;
        });
        return {
          content: [{ type: "text", text: `${results.length} result(s) for CQL: ${cql}\n\n${lines.join("\n")}` }],
        };
      } catch (error) {
        return errOut(error);
      }
    }
  );

  registerTool(
    "getConfluencePageVersion",
    "Lightweight metadata-only staleness probe for Confluence page(s): returns current version number, last-modified timestamp, and title with zero page body payload. Supports a single pageId or batched pageIds.",
    {
      pageId: z.string().optional().describe("Single Confluence page ID, e.g. 1201"),
      pageIds: z.array(z.string()).optional().describe("List of Confluence page IDs to probe concurrently"),
    },
    async ({ pageId, pageIds }) => {
      try {
        const { baseUrl, authHeader } = getRuntimeConfig();
        const wiki = `${baseUrl}/wiki`;
        const ids = Array.isArray(pageIds) && pageIds.length ? pageIds : pageId ? [pageId] : [];
        if (!ids.length) {
          return { content: [{ type: "text", text: "Provide pageId or pageIds[]." }], isError: true };
        }

        const probe = async (id) => {
          try {
            const d = await apiGetJson(
              fetchImpl,
              `${wiki}/rest/api/content/${encodeURIComponent(id)}?expand=version`,
              authHeader
            );
            return {
              id,
              ok: true,
              version: d.version?.number ?? null,
              when: d.version?.when || d.version?.friendlyWhen || "",
              title: d.title || "",
            };
          } catch (error) {
            return {
              id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        };

        const results = await Promise.all(ids.map(probe));
        const formatLine = (r) =>
          r.ok
            ? `${r.id} | v${r.version} | ${r.when} | ${r.title}`
            : `${r.id} | ERROR | ${(r.error || "").slice(0, 200)}`;

        if (ids.length === 1) {
          const single = results[0];
          return {
            content: [{ type: "text", text: formatLine(single) }],
            ...(single.ok ? {} : { isError: true }),
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `version probe (${results.length} pages):\n${results.map(formatLine).join("\n")}`,
            },
          ],
        };
      } catch (error) {
        return errOut(error);
      }
    }
  );
}
