import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { adfToMarkdown } from "../server/adf-to-markdown.js";
import { storageToMarkdown } from "../server/atlassian-read-tools.js";
import { markdownToAdf, markdownToStorage } from "../server/atlassian-write-tools.js";

describe("ADF & Confluence storage converters", () => {
  it("converts rich ADF structures to clean Markdown", () => {
    const doc = {
      version: 1,
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Overview" }] },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "See " },
            { type: "text", text: "service_worker", marks: [{ type: "code" }] },
            { type: "text", text: " and " },
            { type: "text", text: "bold text", marks: [{ type: "strong" }] },
            { type: "text", text: " or " },
            { type: "text", text: "italic", marks: [{ type: "em" }] },
            { type: "text", text: " or " },
            {
              type: "text",
              text: "docs",
              marks: [{ type: "link", attrs: { href: "https://example.com/docs" } }],
            },
          ],
        },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [{ type: "paragraph", content: [{ type: "text", text: "Alpha" }] }],
            },
            {
              type: "listItem",
              content: [{ type: "paragraph", content: [{ type: "text", text: "Beta" }] }],
            },
          ],
        },
        {
          type: "codeBlock",
          attrs: { language: "js" },
          content: [{ type: "text", text: "const x = 1;" }],
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Col A" }] }] },
                { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Col B" }] }] },
              ],
            },
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "a|b" }] }] },
              ],
            },
          ],
        },
        { type: "rule" },
      ],
    };

    const md = adfToMarkdown(doc);
    assert.match(md, /^## Overview/m);
    assert.match(md, /See `service_worker` and \*\*bold text\*\* or \*italic\* or \[docs\]\(https:\/\/example\.com\/docs\)/);
    assert.match(md, /- Alpha\n- Beta/);
    assert.match(md, /```js\nconst x = 1;\n```/);
    assert.match(md, /\| Col A \| Col B \|\n\| --- \| --- \|\n\| a\\\|b \|  \|/);
    assert.match(md, /^---$/m);
  });

  it("converts Markdown to ADF preserving snake_case identifiers", () => {
    const md = [
      "# Runbook",
      "",
      "Call `upload_jira_attachment` with my_custom_flag and **retry** *once* via [API](https://example.com).",
      "",
      "> Keep logs clean",
      "",
      "1. Fetch issue",
      "2. Verify output",
      "",
      "```bash",
      "npm test",
      "```",
      "",
      "| Name | Role |",
      "| --- | --- |",
      "| node | runtime |",
      "",
      "---",
    ].join("\n");

    const adf = markdownToAdf(md);
    assert.equal(adf.type, "doc");
    assert.equal(adf.version, 1);

    const roundTrip = adfToMarkdown(adf);
    assert.match(roundTrip, /# Runbook/);
    assert.match(roundTrip, /my_custom_flag/);
    assert.match(roundTrip, /\*\*retry\*\*/);
    assert.match(roundTrip, /\*once\*/);
    assert.match(roundTrip, /`upload_jira_attachment`/);
    assert.match(roundTrip, /\[API\]\(https:\/\/example\.com\)/);
    assert.match(roundTrip, /> Keep logs clean/);
    assert.match(roundTrip, /1\. Fetch issue\n2\. Verify output/);
    assert.match(roundTrip, /```bash\nnpm test\n```/);
    assert.match(roundTrip, /\| Name \| Role \|\n\| --- \| --- \|\n\| node \| runtime \|/);
  });

  it("converts Markdown to Confluence storage XHTML and back cleanly", () => {
    const md = [
      "## Architecture",
      "",
      "Use `getConfluencePageVersion` and keep snake_case_key intact with **strong** and [Home](https://example.com?a=1&b=2).",
      "",
      "- Step one",
      "- Step two",
      "",
      "```json",
      '{"ok":true,"note":"x]]>y"}',
      "```",
      "",
      "| Key | State |",
      "| --- | --- |",
      "| PROJ-1 | Done |",
    ].join("\n");

    const xhtml = markdownToStorage(md);
    assert.match(xhtml, /<h2>Architecture<\/h2>/);
    assert.match(xhtml, /<code>getConfluencePageVersion<\/code>/);
    assert.match(xhtml, /snake_case_key/);
    assert.match(xhtml, /<strong>strong<\/strong>/);
    assert.match(xhtml, /<a href="https:\/\/example\.com\?a=1&amp;b=2">Home<\/a>/);
    assert.match(xhtml, /<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">json<\/ac:parameter>/);
    assert.match(xhtml, /<table><tbody><tr><th>Key<\/th><th>State<\/th><\/tr>/);

    const backToMd = storageToMarkdown(
      xhtml + '<p>Link: <ac:link><ri:page ri:content-title="Release Guide"/></ac:link> &mdash; ready.</p>'
    );
    assert.match(backToMd, /## Architecture/);
    assert.match(backToMd, /`getConfluencePageVersion`/);
    assert.match(backToMd, /\[Home\]\(https:\/\/example\.com\?a=1&b=2\)/);
    assert.match(backToMd, /\[Release Guide\] — ready\./);
    assert.match(backToMd, /```json\n\{"ok":true,"note":"x/);
  });
});
