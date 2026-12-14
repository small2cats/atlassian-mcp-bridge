/**
 * Atlassian Document Format (ADF) JSON to Markdown converter.
 *
 * Converts Jira REST API v3 ADF descriptions into readable Markdown.
 */

export function adfToMarkdown(adf) {
  if (!adf || !Array.isArray(adf.content)) {
    return "";
  }
  return adf.content.map((node) => convertNode(node)).join("\n\n");
}

function convertNode(node) {
  if (!node || typeof node !== "object") return "";

  switch (node.type) {
    case "paragraph":
      return convertInlineContent(node.content || []);
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      const prefix = "#".repeat(level);
      const text = convertInlineContent(node.content || []);
      return `${prefix} ${text}`;
    }
    case "bulletList":
      return (node.content || []).map((item) => convertListItem(item, "- ")).join("\n");
    case "orderedList":
      return (node.content || []).map((item, i) => convertListItem(item, `${i + 1}. `)).join("\n");
    case "listItem":
      return (node.content || []).map((child) => convertNode(child)).join("\n");
    case "codeBlock": {
      const language = node.attrs?.language || "";
      const code = (node.content || []).map((n) => n.text || "").join("");
      return `\`\`\`${language}\n${code}\n\`\`\``;
    }
    case "blockquote": {
      const inner = (node.content || []).map((child) => convertNode(child)).join("\n");
      return inner
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
    }
    case "rule":
      return "---";
    case "table":
      return convertTable(node);
    case "mediaSingle":
    case "media":
      return "*(attachment)*";
    case "panel": {
      const panelType = node.attrs?.panelType || "info";
      const inner = (node.content || []).map((child) => convertNode(child)).join("\n");
      return `> **${String(panelType).toUpperCase()}:** ${inner}`;
    }
    case "expand": {
      const title = node.attrs?.title || "Details";
      const inner = (node.content || []).map((child) => convertNode(child)).join("\n\n");
      return `**${title}**\n\n${inner}`;
    }
    default:
      if (Array.isArray(node.content)) {
        return node.content.map((child) => convertNode(child)).join("\n\n");
      }
      return node.text || "";
  }
}

function convertListItem(item, prefix) {
  const lines = (item.content || []).map((child) => convertNode(child));
  const first = lines[0] || "";
  const rest = lines
    .slice(1)
    .map((l) => `  ${l}`)
    .join("\n");
  return rest ? `${prefix}${first}\n${rest}` : `${prefix}${first}`;
}

function convertInlineContent(nodes) {
  return nodes.map((node) => convertInlineNode(node)).join("");
}

function convertInlineNode(node) {
  if (!node || typeof node !== "object") return "";

  if (node.type === "text") {
    let text = node.text || "";
    if (Array.isArray(node.marks)) {
      for (const mark of node.marks) {
        switch (mark.type) {
          case "strong":
            text = `**${text}**`;
            break;
          case "em":
            text = `*${text}*`;
            break;
          case "code":
            text = `\`${text}\``;
            break;
          case "strike":
            text = `~~${text}~~`;
            break;
          case "link":
            text = `[${text}](${mark.attrs?.href || ""})`;
            break;
          case "underline":
            text = `*${text}*`;
            break;
        }
      }
    }
    return text;
  }

  if (node.type === "hardBreak") return "\n";
  if (node.type === "mention") return `@${node.attrs?.text || "user"}`;
  if (node.type === "emoji") return node.attrs?.shortName || "";
  if (node.type === "inlineCard") return `[link](${node.attrs?.url || ""})`;
  return node.text || "";
}

function convertTable(table) {
  const rows = table.content || [];
  if (rows.length === 0) return "";

  const mdRows = [];
  for (const row of rows) {
    const cells = [];
    for (const cell of row.content || []) {
      const cellContent = (cell.content || [])
        .map((child) => convertNode(child))
        .join(" ")
        .replace(/\r?\n/g, " ")
        .replace(/\|/g, "\\|")
        .trim();
      cells.push(cellContent);
    }
    mdRows.push(cells);
  }
  if (mdRows.length === 0) return "";

  const colCount = Math.max(...mdRows.map((r) => r.length));
  if (colCount === 0) return "";

  for (const row of mdRows) {
    while (row.length < colCount) row.push("");
  }

  const lines = [
    "| " + mdRows[0].join(" | ") + " |",
    "| " + mdRows[0].map(() => "---").join(" | ") + " |",
  ];
  for (let i = 1; i < mdRows.length; i++) {
    lines.push("| " + mdRows[i].join(" | ") + " |");
  }
  return lines.join("\n");
}
