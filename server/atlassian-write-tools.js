/**
 * Write Jira and Confluence MCP tools (API token / HTTP Basic auth).
 *
 * Includes Markdown -> ADF (Jira) and Markdown -> Confluence storage XHTML emitters,
 * optimistic version bumping for Confluence, and mandatory read-back verification.
 */

import { z } from "zod";
import { adfToMarkdown } from "./adf-to-markdown.js";

const MD_SUBSET =
  " MARKDOWN SUBSET (hand-rolled converter; constructs outside it are left literal): # to ###### headings, " +
  "paragraphs, --- horizontal rules, fenced ``` code blocks (optional language), > blockquotes, GFM pipe tables " +
  "(header row + |---| separator row), flat lists with - * + or 1. (nested sub-items are flattened), " +
  "inline **bold**, *italic*, `code`, and [text](url) without nested marks. " +
  "Underscore formatting (_text_ / __text__) is intentionally left literal so snake_case identifiers stay intact.";

const ADF_WARN_CHARS = 30000;

function getFetch(fetchImpl) {
  return fetchImpl || globalThis.fetch;
}

async function apiGet(fetchImpl, url, authHeader) {
  const doFetch = getFetch(fetchImpl);
  const res = await doFetch(url, {
    method: "GET",
    headers: { Authorization: authHeader, Accept: "application/json" },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${text.slice(0, 600)}`);
  return text ? JSON.parse(text) : {};
}

async function apiSend(fetchImpl, method, url, authHeader, bodyObj) {
  const doFetch = getFetch(fetchImpl);
  const res = await doFetch(url, {
    method,
    headers: {
      Authorization: authHeader,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(bodyObj),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text.slice(0, 800)}`);
  return text ? JSON.parse(text) : {};
}

function errOut(error) {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

// ─── Shared Markdown parsing ─────────────────────────────────────────────────────

function isTableStart(lines, idx) {
  return (
    /\|/.test(lines[idx]) &&
    idx + 1 < lines.length &&
    /^\s*\|?\s*:?-{2,}.*\|/.test(lines[idx + 1])
  );
}

function parseBlocks(md) {
  const lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let i = 0;
  const isBlank = (line) => /^\s*$/.test(line);

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }

    const fence = line.match(/^\s*```\s*([\w+-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || "";
      const body = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", lang, text: body.join("\n") });
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
      i++;
      continue;
    }

    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    if (isTableStart(lines, i)) {
      const splitRow = (rowLine) =>
        rowLine
          .replace(/^\s*\|/, "")
          .replace(/\|\s*$/, "")
          .split("|")
          .map((cell) => cell.trim());
      const rows = [splitRow(line)];
      i += 2;
      while (i < lines.length && /\|/.test(lines[i]) && !isBlank(lines[i])) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push({ type: "table", rows });
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ type: "quote", text: quoteLines.join("\n") });
      continue;
    }

    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    const ordered = line.match(/^\s*\d+\.\s+(.*)$/);
    if (bullet || ordered) {
      const isOrdered = Boolean(ordered);
      const items = [];
      const itemRe = isOrdered ? /^\s*\d+\.\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
      while (i < lines.length) {
        const itemMatch = lines[i].match(itemRe);
        if (itemMatch) {
          items.push(itemMatch[1].trim());
          i++;
        } else if (/^\s+\S/.test(lines[i]) && items.length) {
          items[items.length - 1] += " " + lines[i].trim();
          i++;
        } else {
          break;
        }
      }
      blocks.push({ type: "list", ordered: isOrdered, items });
      continue;
    }

    const para = [];
    while (
      i < lines.length &&
      !isBlank(lines[i]) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^\s*```/.test(lines[i]) &&
      !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]) &&
      !isTableStart(lines, i) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      para.push(lines[i].trim());
      i++;
    }
    if (para.length) {
      blocks.push({ type: "para", text: para.join("\n") });
    }
  }
  return blocks;
}

function parseInline(text) {
  const out = [];
  const push = (t, marks) => {
    if (t) out.push({ text: t, marks: marks || [] });
  };
  let s = text == null ? "" : String(text);
  const tokenRe = /(`[^`]+`)|(\[[^\]]+\]\([^)]+\))|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)/;
  let match;
  while ((match = tokenRe.exec(s))) {
    if (match.index > 0) push(s.slice(0, match.index), []);
    const tok = match[0];
    if (tok.startsWith("`")) {
      push(tok.slice(1, -1), [{ type: "code" }]);
    } else if (tok.startsWith("[")) {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (lm) {
        out.push({ text: lm[1], marks: [{ type: "link", attrs: { href: lm[2] } }] });
      } else {
        push(tok, []);
      }
    } else if (tok.startsWith("**")) {
      push(tok.slice(2, -2), [{ type: "strong" }]);
    } else {
      push(tok.slice(1, -1), [{ type: "em" }]);
    }
    s = s.slice(match.index + tok.length);
  }
  push(s, []);
  return out.length ? out : [{ text: s, marks: [] }];
}

// ─── ADF emitter (Jira) ──────────────────────────────────────────────────────────

function inlineToAdf(tokens) {
  return tokens
    .filter((t) => t.text !== "")
    .map((t) =>
      t.marks && t.marks.length ? { type: "text", text: t.text, marks: t.marks } : { type: "text", text: t.text }
    );
}

function paragraphAdf(text) {
  const content = inlineToAdf(parseInline(text));
  return content.length ? { type: "paragraph", content } : { type: "paragraph" };
}

export function markdownToAdf(md) {
  const blocks = parseBlocks(md);
  const content = [];

  for (const b of blocks) {
    if (b.type === "heading") {
      const inner = inlineToAdf(parseInline(b.text));
      content.push(
        inner.length
          ? { type: "heading", attrs: { level: b.level }, content: inner }
          : { type: "heading", attrs: { level: b.level } }
      );
    } else if (b.type === "para") {
      content.push(paragraphAdf(b.text));
    } else if (b.type === "hr") {
      content.push({ type: "rule" });
    } else if (b.type === "code") {
      const node = { type: "codeBlock", attrs: b.lang ? { language: b.lang } : {} };
      if (b.text !== "") node.content = [{ type: "text", text: b.text }];
      content.push(node);
    } else if (b.type === "quote") {
      content.push({
        type: "blockquote",
        content: b.text.split("\n").map((line) => paragraphAdf(line)),
      });
    } else if (b.type === "list") {
      content.push({
        type: b.ordered ? "orderedList" : "bulletList",
        content: b.items.map((item) => ({ type: "listItem", content: [paragraphAdf(item)] })),
      });
    } else if (b.type === "table") {
      content.push({
        type: "table",
        attrs: { isNumberColumnEnabled: false, layout: "default" },
        content: b.rows.map((row, rowIndex) => ({
          type: "tableRow",
          content: row.map((cell) => ({
            type: rowIndex === 0 ? "tableHeader" : "tableCell",
            attrs: {},
            content: [paragraphAdf(cell)],
          })),
        })),
      });
    }
  }

  return {
    version: 1,
    type: "doc",
    content: content.length ? content : [{ type: "paragraph" }],
  };
}

// ─── Storage XHTML emitter (Confluence) ──────────────────────────────────────────

function escapeXml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeXmlAttr(s) {
  return escapeXml(s).replace(/"/g, "&quot;");
}

function escapeCdata(s) {
  return String(s).replace(/\]\]>/g, "]]]]><![CDATA[>");
}

function inlineToStorage(tokens) {
  return tokens
    .map((t) => {
      const txt = escapeXml(t.text);
      if (!t.marks || !t.marks.length) return txt;
      const mk = t.marks[0];
      if (mk.type === "code") return `<code>${txt}</code>`;
      if (mk.type === "strong") return `<strong>${txt}</strong>`;
      if (mk.type === "em") return `<em>${txt}</em>`;
      if (mk.type === "link") return `<a href="${escapeXmlAttr(mk.attrs.href)}">${txt}</a>`;
      return txt;
    })
    .join("");
}

const inlineMd = (text) => inlineToStorage(parseInline(text));

export function markdownToStorage(md) {
  const blocks = parseBlocks(md);
  const out = [];

  for (const b of blocks) {
    if (b.type === "heading") {
      out.push(`<h${b.level}>${inlineMd(b.text)}</h${b.level}>`);
    } else if (b.type === "para") {
      out.push(`<p>${inlineMd(b.text).replace(/\n/g, "<br/>")}</p>`);
    } else if (b.type === "hr") {
      out.push("<hr/>");
    } else if (b.type === "code") {
      const lang = b.lang ? `<ac:parameter ac:name="language">${escapeXml(b.lang)}</ac:parameter>` : "";
      out.push(
        `<ac:structured-macro ac:name="code">${lang}<ac:plain-text-body><![CDATA[${escapeCdata(b.text)}]]></ac:plain-text-body></ac:structured-macro>`
      );
    } else if (b.type === "quote") {
      out.push(
        `<blockquote>${b.text
          .split("\n")
          .map((line) => `<p>${inlineMd(line)}</p>`)
          .join("")}</blockquote>`
      );
    } else if (b.type === "list") {
      const tag = b.ordered ? "ol" : "ul";
      out.push(`<${tag}>${b.items.map((item) => `<li>${inlineMd(item)}</li>`).join("")}</${tag}>`);
    } else if (b.type === "table") {
      const rows = b.rows.map((row, rowIndex) => {
        const cellTag = rowIndex === 0 ? "th" : "td";
        return `<tr>${row.map((cell) => `<${cellTag}>${inlineMd(cell)}</${cellTag}>`).join("")}</tr>`;
      });
      out.push(`<table><tbody>${rows.join("")}</tbody></table>`);
    }
  }

  return out.join("\n");
}

// ─── Tool registration ───────────────────────────────────────────────────────────

export function registerWriteTools(registerTool, { getRuntimeConfig, fetchImpl }) {
  registerTool(
    "createJiraIssue",
    "Create a Jira issue from project key, issue type, summary, optional Markdown description (converted to ADF), and optional parent key." +
      MD_SUBSET,
    {
      projectKey: z.string().describe("Jira project key, e.g. PROJ or ENG"),
      issueType: z.string().describe('Issue type name, e.g. "Story", "Task", "Bug", "Epic"'),
      summary: z.string().describe("Issue summary/title"),
      descriptionMarkdown: z.string().optional().describe("Optional issue description in Markdown (converted to ADF)"),
      parentKey: z.string().optional().describe("Optional parent epic or issue key"),
    },
    async ({ projectKey, issueType, summary, descriptionMarkdown, parentKey }) => {
      try {
        const { baseUrl, authHeader } = getRuntimeConfig();
        const fields = {
          project: { key: projectKey },
          issuetype: { name: issueType },
          summary,
        };
        if (descriptionMarkdown != null) {
          fields.description = markdownToAdf(descriptionMarkdown);
        }
        if (parentKey) {
          fields.parent = { key: parentKey };
        }
        const created = await apiSend(
          fetchImpl,
          "POST",
          `${baseUrl}/rest/api/3/issue`,
          authHeader,
          { fields }
        );
        const url = `${baseUrl}/browse/${created.key}`;
        return {
          content: [{ type: "text", text: `Created ${created.key} (${issueType} in ${projectKey})\n${url}` }],
        };
      } catch (error) {
        return errOut(error);
      }
    }
  );

  registerTool(
    "editJiraIssue",
    "Edit a Jira issue's description and/or summary (Markdown -> ADF), then immediately read back the stored issue to verify what Jira persisted." +
      MD_SUBSET,
    {
      issueKey: z.string().describe("Jira issue key, e.g. PROJ-101"),
      descriptionMarkdown: z
        .string()
        .optional()
        .describe("Replacement full description in Markdown (converted to ADF)"),
      summary: z.string().optional().describe("Replacement summary (optional)"),
    },
    async ({ issueKey, descriptionMarkdown, summary }) => {
      try {
        if (descriptionMarkdown == null && summary == null) {
          return {
            content: [{ type: "text", text: "Provide descriptionMarkdown and/or summary to edit." }],
            isError: true,
          };
        }
        const { baseUrl, authHeader } = getRuntimeConfig();
        const fields = {};
        let warn = "";
        if (summary != null) fields.summary = summary;
        if (descriptionMarkdown != null) {
          const adf = markdownToAdf(descriptionMarkdown);
          const adfLen = JSON.stringify(adf).length;
          if (adfLen > ADF_WARN_CHARS) {
            warn = `\nWarning: serialized ADF is ${adfLen} chars (near the ~32,767 stored ceiling).`;
          }
          fields.description = adf;
        }

        await apiSend(
          fetchImpl,
          "PUT",
          `${baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}`,
          authHeader,
          { fields }
        );

        const readBack = await apiGet(
          fetchImpl,
          `${baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=summary,description`,
          authHeader
        );
        const md = readBack.fields?.description ? adfToMarkdown(readBack.fields.description) : "(no description)";
        const head = md.replace(/\s+/g, " ").slice(0, 200);
        return {
          content: [
            {
              type: "text",
              text: `Edited ${issueKey}.${warn}\nVerified read-back — summary: "${readBack.fields?.summary || ""}"\ndescription length: ${md.length} chars\ndescription head: ${head}${md.length > 200 ? "…" : ""}`,
            },
          ],
        };
      } catch (error) {
        return errOut(error);
      }
    }
  );

  registerTool(
    "createConfluencePage",
    "Create a Confluence page (space key + title + Markdown body, optional parent ID). Converts Markdown to Confluence storage XHTML." +
      MD_SUBSET,
    {
      spaceKey: z.string().describe("Confluence space key, e.g. ENG"),
      title: z.string().describe("Page title (unique within the space)"),
      bodyMarkdown: z.string().describe("Page body in Markdown (converted to storage XHTML)"),
      parentId: z.string().optional().describe("Optional parent page ID"),
    },
    async ({ spaceKey, title, bodyMarkdown, parentId }) => {
      try {
        const { baseUrl, authHeader } = getRuntimeConfig();
        const wiki = `${baseUrl}/wiki`;
        const payload = {
          type: "page",
          title,
          space: { key: spaceKey },
          body: {
            storage: {
              value: markdownToStorage(bodyMarkdown),
              representation: "storage",
            },
          },
        };
        if (parentId) payload.ancestors = [{ id: parentId }];

        const created = await apiSend(fetchImpl, "POST", `${wiki}/rest/api/content`, authHeader, payload);
        const url = `${wiki}${created._links?.webui || `/pages/${created.id}`}`;
        return {
          content: [
            {
              type: "text",
              text: `Created page "${title}" (id ${created.id}) in ${spaceKey}, version ${created.version?.number ?? 1}\n${url}`,
            },
          ],
        };
      } catch (error) {
        return errOut(error);
      }
    }
  );

  registerTool(
    "updateConfluencePage",
    "Update a Confluence page body (Markdown -> storage XHTML). Fetches current version, bumps version+1 with the complete body, and verifies via immediate read-back." +
      MD_SUBSET,
    {
      pageId: z.string().describe("Confluence page ID"),
      bodyMarkdown: z.string().describe("Complete replacement page body in Markdown"),
      title: z.string().optional().describe("Optional new title (keeps existing title if omitted)"),
      versionMessage: z.string().optional().describe("Optional version history comment"),
    },
    async ({ pageId, bodyMarkdown, title, versionMessage }) => {
      try {
        const { baseUrl, authHeader } = getRuntimeConfig();
        const wiki = `${baseUrl}/wiki`;
        const cur = await apiGet(
          fetchImpl,
          `${wiki}/rest/api/content/${encodeURIComponent(pageId)}?expand=version,space`,
          authHeader
        );
        const currentVer = cur.version?.number ?? 0;
        const nextVer = currentVer + 1;

        const payload = {
          id: pageId,
          type: "page",
          title: title || cur.title,
          version: {
            number: nextVer,
            message: versionMessage || `Updated via atlassian-mcp-bridge on ${pageId}`,
          },
          body: {
            storage: {
              value: markdownToStorage(bodyMarkdown),
              representation: "storage",
            },
          },
        };

        await apiSend(
          fetchImpl,
          "PUT",
          `${wiki}/rest/api/content/${encodeURIComponent(pageId)}`,
          authHeader,
          payload
        );

        const readBack = await apiGet(
          fetchImpl,
          `${wiki}/rest/api/content/${encodeURIComponent(pageId)}?expand=version,body.storage`,
          authHeader
        );
        const storedVer = readBack.version?.number;
        if (storedVer !== nextVer) {
          return {
            content: [
              {
                type: "text",
                text: `Error: Read-back verification failed for page ${pageId}: expected version ${nextVer}, found ${storedVer ?? "unknown"}.`,
              },
            ],
            isError: true,
          };
        }

        const storedLen = (readBack.body?.storage?.value || "").length;
        return {
          content: [
            {
              type: "text",
              text: `Updated page "${readBack.title}" (id ${pageId}) -> version ${storedVer} (was ${currentVer}).\nVerified read-back — stored body length: ${storedLen} chars.`,
            },
          ],
        };
      } catch (error) {
        return errOut(error);
      }
    }
  );
}
