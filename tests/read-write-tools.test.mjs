import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createAtlassianServer } from "../server/index.js";

function baseEnv() {
  return {
    ATLASSIAN_BASE_URL: "https://acme.atlassian.net",
    ATLASSIAN_EMAIL: "bot@example.com",
    ATLASSIAN_API_TOKEN: "mock-api-token",
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Atlassian read & write tools", () => {
  it("reads Jira issues and auto-paginates JQL search", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/rest/api/3/issue/PROJ-42?")) {
        return jsonResponse({
          key: "PROJ-42",
          fields: {
            summary: "Add health endpoint",
            issuetype: { name: "Story" },
            status: { name: "In Progress" },
            priority: { name: "High" },
            assignee: { displayName: "Alex Rivera" },
            parent: { key: "PROJ-40", fields: { summary: "Reliability" } },
            labels: ["api", "ops"],
            created: "2026-10-01T00:00:00Z",
            updated: "2026-10-02T00:00:00Z",
            description: {
              version: 1,
              type: "doc",
              content: [{ type: "paragraph", content: [{ type: "text", text: "Expose /healthz" }] }],
            },
          },
        });
      }
      if (url.includes("/rest/api/3/search/jql?")) {
        const token = new URL(url).searchParams.get("nextPageToken");
        if (!token) {
          return jsonResponse({
            issues: [{ key: "PROJ-42", fields: { issuetype: { name: "Story" }, status: { name: "Open" }, summary: "First" } }],
            nextPageToken: "next-tok",
          });
        }
        return jsonResponse({
          issues: [{ key: "PROJ-43", fields: { issuetype: { name: "Task" }, status: { name: "Done" }, summary: "Second" } }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const { invokeTool } = createAtlassianServer({ env: baseEnv(), dotenvPaths: false, fetchImpl });

    const issue = await invokeTool("getJiraIssue", { issueKey: "PROJ-42" });
    assert.equal(issue.isError, undefined);
    assert.match(issue.content[0].text, /# PROJ-42: Add health endpoint/);
    assert.match(issue.content[0].text, /Expose \/healthz/);

    const jqlRes = await invokeTool("searchJiraIssuesUsingJql", {
      jql: "parent = PROJ-40 ORDER BY key ASC",
      maxResults: 10,
    });
    assert.match(jqlRes.content[0].text, /2 issue\(s\) for JQL/);
    assert.match(jqlRes.content[0].text, /PROJ-42 \| Story \| Open \| First/);
    assert.match(jqlRes.content[0].text, /PROJ-43 \| Task \| Done \| Second/);
  });

  it("reads Confluence pages by id/title/cql and searches via CQL", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/wiki/rest/api/content/1201?")) {
        return jsonResponse({
          id: "1201",
          title: "Service Architecture",
          space: { key: "ENG" },
          version: { number: 7 },
          _links: { webui: "/spaces/ENG/pages/1201" },
          body: { storage: { value: "<h2>Overview</h2><p>Zero containers.</p>" } },
        });
      }
      if (url.includes("/wiki/rest/api/content?")) {
        return jsonResponse({
          results: [
            {
              id: "1202",
              title: "Deployment Runbook",
              space: { key: "ENG" },
              version: { number: 3 },
              _links: { webui: "/spaces/ENG/pages/1202" },
              body: { storage: { value: "<p>Run <code>npm test</code>.</p>" } },
            },
          ],
        });
      }
      if (url.includes("/wiki/rest/api/content/search?")) {
        return jsonResponse({
          results: [
            {
              id: "1203",
              title: "Incident Notes",
              space: { key: "OPS" },
              version: { number: 2 },
              _links: { webui: "/spaces/OPS/pages/1203" },
              body: { storage: { value: "<p>Resolved cleanly.</p>" } },
            },
          ],
        });
      }
      if (url.includes("/wiki/rest/api/search?")) {
        return jsonResponse({
          results: [
            {
              title: "@@@HL@@@Service@@@ENDHL@@@ Architecture",
              url: "/spaces/ENG/pages/1201",
              content: { id: "1201", type: "page", space: { key: "ENG" } },
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const { invokeTool } = createAtlassianServer({ env: baseEnv(), dotenvPaths: false, fetchImpl });

    const byId = await invokeTool("getConfluencePage", { pageId: "1201" });
    assert.match(byId.content[0].text, /# Service Architecture/);
    assert.match(byId.content[0].text, /\*\*Version:\*\* 7/);
    assert.match(byId.content[0].text, /## Overview\n\nZero containers\./);

    const byTitle = await invokeTool("getConfluencePage", { title: "Deployment Runbook", spaceKey: "ENG" });
    assert.match(byTitle.content[0].text, /Run `npm test`\./);

    const byCql = await invokeTool("getConfluencePage", { cql: 'type=page AND space=OPS AND title ~ "Incident"' });
    assert.match(byCql.content[0].text, /Resolved cleanly\./);

    const searched = await invokeTool("searchConfluenceUsingCql", { cql: "type=page AND space=ENG" });
    assert.match(searched.content[0].text, /1 result\(s\) for CQL/);
    assert.match(searched.content[0].text, /1201 \| page \| ENG \| /);
  });

  it("probes Confluence versions without requesting body.storage and isolates batch errors", async () => {
    const requestedUrls = [];
    const fetchImpl = async (url) => {
      requestedUrls.push(url);
      if (url.includes("/content/1201?")) {
        return jsonResponse({
          id: "1201",
          title: "Architecture",
          version: { number: 11, when: "2026-10-05T12:00:00Z" },
        });
      }
      if (url.includes("/content/9999?")) {
        return new Response("Not Found", { status: 404 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const { invokeTool } = createAtlassianServer({ env: baseEnv(), dotenvPaths: false, fetchImpl });

    const single = await invokeTool("getConfluencePageVersion", { pageId: "1201" });
    assert.equal(single.isError, undefined);
    assert.equal(single.content[0].text, "1201 | v11 | 2026-10-05T12:00:00Z | Architecture");

    const batch = await invokeTool("getConfluencePageVersion", { pageIds: ["1201", "9999"] });
    assert.equal(batch.isError, undefined);
    assert.match(batch.content[0].text, /1201 \| v11 \| 2026-10-05T12:00:00Z \| Architecture/);
    assert.match(batch.content[0].text, /9999 \| ERROR \| GET/);

    for (const url of requestedUrls) {
      assert.match(url, /\?expand=version$/);
      assert.doesNotMatch(url, /body\.storage/);
    }
  });

  it("creates Jira issues and performs mandatory read-back verification on editJiraIssue", async () => {
    const calls = [];
    let storedSummary = "Original";
    let storedDescription = null;

    const fetchImpl = async (url, init = {}) => {
      const method = init.method || "GET";
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ method, url, body });

      if (method === "POST" && url.endsWith("/rest/api/3/issue")) {
        return jsonResponse({ key: "PROJ-501" }, 201);
      }
      if (method === "PUT" && url.endsWith("/rest/api/3/issue/PROJ-501")) {
        if (body.fields.summary) storedSummary = body.fields.summary;
        if (body.fields.description) storedDescription = body.fields.description;
        return jsonResponse({ key: "PROJ-501" });
      }
      if (method === "GET" && url.includes("/rest/api/3/issue/PROJ-501?")) {
        return jsonResponse({
          key: "PROJ-501",
          fields: { summary: storedSummary, description: storedDescription },
        });
      }
      throw new Error(`Unexpected call: ${method} ${url}`);
    };

    const { invokeTool } = createAtlassianServer({ env: baseEnv(), dotenvPaths: false, fetchImpl });

    const created = await invokeTool("createJiraIssue", {
      projectKey: "PROJ",
      issueType: "Story",
      summary: "Original",
      descriptionMarkdown: "## Goal\n\nShip cleanly.",
      parentKey: "PROJ-500",
    });
    assert.match(created.content[0].text, /Created PROJ-501 \(Story in PROJ\)/);
    assert.equal(calls[0].body.fields.parent.key, "PROJ-500");

    calls.length = 0;
    const edited = await invokeTool("editJiraIssue", {
      issueKey: "PROJ-501",
      summary: "Updated Title",
      descriptionMarkdown: "# Updated\n\nVerified payload.",
    });
    assert.equal(edited.isError, undefined);
    assert.match(edited.content[0].text, /Verified read-back — summary: "Updated Title"/);
    assert.match(edited.content[0].text, /description head: # Updated Verified payload\./);
    assert.equal(calls[0].method, "PUT");
    assert.equal(calls[1].method, "GET");
    assert.match(calls[1].url, /\?fields=summary,description$/);

    const noFields = await invokeTool("editJiraIssue", { issueKey: "PROJ-501" });
    assert.equal(noFields.isError, true);
    assert.match(noFields.content[0].text, /Provide descriptionMarkdown and\/or summary/);

    const largeEdit = await invokeTool("editJiraIssue", {
      issueKey: "PROJ-501",
      descriptionMarkdown: "A".repeat(31000),
    });
    assert.equal(largeEdit.isError, undefined);
    assert.match(largeEdit.content[0].text, /Warning: serialized ADF is/);
  });

  it("creates Confluence pages, bumps optimistic version+1, and verifies read-back on updateConfluencePage", async () => {
    const calls = [];
    let currentVersion = 4;
    let currentBody = "<p>Old</p>";
    let currentTitle = "Runbook";

    const fetchImpl = async (url, init = {}) => {
      const method = init.method || "GET";
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ method, url, body });

      if (method === "POST" && url.endsWith("/wiki/rest/api/content")) {
        return jsonResponse({
          id: "2040",
          version: { number: 1 },
          _links: { webui: "/spaces/ENG/pages/2040" },
        });
      }
      if (method === "GET" && url.includes("/wiki/rest/api/content/2040?expand=version,space")) {
        return jsonResponse({
          id: "2040",
          title: currentTitle,
          version: { number: currentVersion },
        });
      }
      if (method === "PUT" && url.endsWith("/wiki/rest/api/content/2040")) {
        currentVersion = body.version.number;
        currentTitle = body.title;
        currentBody = body.body.storage.value;
        return jsonResponse({ id: "2040", version: { number: currentVersion } });
      }
      if (method === "GET" && url.includes("/wiki/rest/api/content/2040?expand=version,body.storage")) {
        return jsonResponse({
          id: "2040",
          title: currentTitle,
          version: { number: currentVersion },
          body: { storage: { value: currentBody } },
        });
      }
      throw new Error(`Unexpected call: ${method} ${url}`);
    };

    const { invokeTool } = createAtlassianServer({ env: baseEnv(), dotenvPaths: false, fetchImpl });

    const created = await invokeTool("createConfluencePage", {
      spaceKey: "ENG",
      title: "New Guide",
      bodyMarkdown: "# New Guide",
      parentId: "1201",
    });
    assert.match(created.content[0].text, /Created page "New Guide" \(id 2040\) in ENG, version 1/);

    calls.length = 0;
    const updated = await invokeTool("updateConfluencePage", {
      pageId: "2040",
      bodyMarkdown: "# Runbook\n\nUpdated body.",
    });
    assert.equal(updated.isError, undefined);
    assert.match(updated.content[0].text, /-> version 5 \(was 4\)/);
    assert.match(updated.content[0].text, /Verified read-back — stored body length:/);
    assert.deepEqual(
      calls.map((c) => c.method),
      ["GET", "PUT", "GET"]
    );
    assert.equal(calls[1].body.version.number, 5);
  });

  it("reports read-back mismatch error if Confluence returns unexpected version after PUT", async () => {
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "GET" && url.includes("expand=version,space")) {
        return jsonResponse({ id: "2041", title: "Page", version: { number: 2 } });
      }
      if (method === "PUT") {
        return jsonResponse({ id: "2041", version: { number: 3 } });
      }
      if (method === "GET" && url.includes("expand=version,body.storage")) {
        return jsonResponse({
          id: "2041",
          title: "Page",
          version: { number: 2 },
          body: { storage: { value: "<p>stale</p>" } },
        });
      }
      throw new Error(`Unexpected: ${method} ${url}`);
    };

    const { invokeTool } = createAtlassianServer({ env: baseEnv(), dotenvPaths: false, fetchImpl });
    const res = await invokeTool("updateConfluencePage", {
      pageId: "2041",
      bodyMarkdown: "Fresh text",
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Read-back verification failed.*expected version 3, found 2/);
  });
});
