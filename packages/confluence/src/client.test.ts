import { describe, test, expect, mock, afterEach } from "bun:test";
import { ConfluenceClient } from "./client.js";

// Mock profile for testing (Cloud — has cloudId)
const mockProfile = {
  name: "test",
  baseUrl: "https://test.atlassian.net",
  auth: {
    type: "apiToken" as const,
    email: "test@example.com",
    token: "test-token",
  },
  cloudId: "test-cloud-id",
};

// Mock profile for Data Center/Server (no cloudId)
const mockDcProfile = {
  name: "test-dc",
  baseUrl: "https://confluence.example.com",
  auth: {
    type: "bearer" as const,
    pat: "test-pat",
  },
};

// Store original fetch once at module level
const originalFetch = globalThis.fetch;

describe("ConfluenceClient", () => {
  // Restore fetch after each test to prevent leaking into other test files
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe("rate limiting", () => {

    test("retries on 429 with Retry-After header", async () => {
      let callCount = 0;
      globalThis.fetch = mock((url: string) => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve(
            new Response("Rate limited", {
              status: 429,
              headers: { "Retry-After": "1" },
            })
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test",
              body: { storage: { value: "<p>content</p>" } },
              version: { number: 1 },
              space: { key: "TEST" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const result = await client.getPage("123");

      expect(callCount).toBe(2);
      expect(result.id).toBe("123");
    });

    test("retries on 429 with exponential backoff when no Retry-After", async () => {
      let callCount = 0;
      const timestamps: number[] = [];

      globalThis.fetch = mock((url: string) => {
        timestamps.push(Date.now());
        callCount++;
        if (callCount <= 2) {
          return Promise.resolve(
            new Response("Rate limited", { status: 429 })
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test",
              body: { storage: { value: "<p>content</p>" } },
              version: { number: 1 },
              space: { key: "TEST" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const result = await client.getPage("123");

      expect(callCount).toBe(3);
      expect(result.id).toBe("123");

      // Verify exponential backoff (delays should increase)
      if (timestamps.length >= 3) {
        const delay1 = timestamps[1] - timestamps[0];
        const delay2 = timestamps[2] - timestamps[1];
        // Second delay should be roughly 2x the first (with some tolerance)
        expect(delay2).toBeGreaterThan(delay1 * 1.5);
      }
    });

    test("throws after max retries on persistent 429", async () => {
      globalThis.fetch = mock(() => {
        return Promise.resolve(
          new Response("Rate limited", { status: 429 })
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);

      await expect(client.getPage("123")).rejects.toThrow(
        /rate limited/i
      );
    }, 15000); // Longer timeout for exponential backoff retries

    test("retries on 5xx server errors", async () => {
      let callCount = 0;
      globalThis.fetch = mock((url: string) => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve(
            new Response("Server error", { status: 500 })
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test",
              body: { storage: { value: "<p>content</p>" } },
              version: { number: 1 },
              space: { key: "TEST" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const result = await client.getPage("123");

      expect(callCount).toBe(2);
      expect(result.id).toBe("123");
    });

    test("does not retry on 4xx client errors (except 429)", async () => {
      let callCount = 0;
      globalThis.fetch = mock(() => {
        callCount++;
        return Promise.resolve(
          new Response("Not found", { status: 404 })
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);

      await expect(client.getPage("123")).rejects.toThrow(/404/);
      expect(callCount).toBe(1); // No retry
    });
  });

  describe("authentication", () => {
    test("sends Basic auth header", async () => {
      let capturedHeaders: Headers | undefined;

      globalThis.fetch = mock((url: string, options: RequestInit) => {
        capturedHeaders = new Headers(options.headers);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test",
              body: { storage: { value: "" } },
              version: { number: 1 },
              space: { key: "TEST" },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.getPage("123");

      expect(capturedHeaders?.get("Authorization")).toMatch(/^Basic /);
    });

    test("throws for non-apiToken auth type", () => {
      const oauthProfile = {
        ...mockProfile,
        auth: { type: "oauth" as const },
      };

      expect(() => new ConfluenceClient(oauthProfile as any)).toThrow(
        /OAuth is not implemented/
      );
    });
  });

  describe("API methods", () => {
    test("getPage fetches with correct expand parameters", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test Page",
              body: { storage: { value: "<p>content</p>" } },
              version: { number: 5 },
              space: { key: "TEST" },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const result = await client.getPage("123");

      expect(capturedUrl).toContain("/content/123");
      expect(capturedUrl).toContain("expand=body.storage");
      expect(result.id).toBe("123");
      expect(result.title).toBe("Test Page");
      expect(result.version).toBe(5);
    });

    test("searchPages uses CQL query", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              results: [
                { content: { id: "1", title: "Page 1" } },
                { content: { id: "2", title: "Page 2" } },
              ],
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const results = await client.searchPages("space=TEST");

      expect(capturedUrl).toContain("cql=space%3DTEST");
      expect(results.length).toBe(2);
    });

    test("createPage sends correct payload", async () => {
      let capturedBody: any;

      globalThis.fetch = mock((url: string, options: RequestInit) => {
        if (options.body) {
          capturedBody = JSON.parse(options.body as string);
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "456",
              title: "New Page",
              version: { number: 1 },
              space: { key: "TEST" },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const result = await client.createPage({
        spaceKey: "TEST",
        title: "New Page",
        storage: "<p>content</p>",
      });

      expect(capturedBody.type).toBe("page");
      expect(capturedBody.title).toBe("New Page");
      expect(capturedBody.space.key).toBe("TEST");
      expect(capturedBody.body.storage.value).toBe("<p>content</p>");
      expect(result.id).toBe("456");
    });

    test("updatePage sends version number", async () => {
      let capturedBody: any;

      globalThis.fetch = mock((url: string, options: RequestInit) => {
        if (options.body) {
          capturedBody = JSON.parse(options.body as string);
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Updated",
              version: { number: 6 },
              space: { key: "TEST" },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.updatePage({
        id: "123",
        title: "Updated",
        storage: "<p>new content</p>",
        version: 6,
      });

      expect(capturedBody.version.number).toBe(6);
      expect(capturedBody.title).toBe("Updated");
    });
  });

  describe("label operations", () => {
    test("getLabels fetches labels for a page", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              results: [
                { id: "1", name: "architecture", prefix: "global" },
                { id: "2", name: "api-docs", prefix: "global" },
              ],
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const labels = await client.getLabels("123");

      expect(capturedUrl).toContain("/content/123/label");
      expect(labels.length).toBe(2);
      expect(labels[0].name).toBe("architecture");
      expect(labels[1].name).toBe("api-docs");
    });

    test("addLabels sends correct payload", async () => {
      let capturedBody: any;
      let capturedUrl = "";
      let capturedMethod = "";

      globalThis.fetch = mock((url: string, options: RequestInit) => {
        capturedUrl = url;
        capturedMethod = options.method ?? "GET";
        if (options.body) {
          capturedBody = JSON.parse(options.body as string);
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              results: [
                { id: "1", name: "new-label", prefix: "global" },
                { id: "2", name: "another-label", prefix: "global" },
              ],
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const result = await client.addLabels("123", ["new-label", "another-label"]);

      expect(capturedUrl).toContain("/content/123/label");
      expect(capturedMethod).toBe("POST");
      expect(capturedBody).toEqual([
        { prefix: "global", name: "new-label" },
        { prefix: "global", name: "another-label" },
      ]);
      expect(result.length).toBe(2);
      expect(result[0].name).toBe("new-label");
    });

    test("removeLabel sends DELETE request", async () => {
      let capturedUrl = "";
      let capturedMethod = "";

      globalThis.fetch = mock((url: string, options: RequestInit) => {
        capturedUrl = url;
        capturedMethod = options.method ?? "GET";
        return Promise.resolve(
          new Response("", { status: 204 })
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.removeLabel("123", "old-label");

      expect(capturedUrl).toContain("/content/123/label/old-label");
      expect(capturedMethod).toBe("DELETE");
    });

    test("removeLabel encodes special characters in label name", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response("", { status: 204 })
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.removeLabel("123", "label with spaces");

      expect(capturedUrl).toContain("label%20with%20spaces");
    });

    test("getPagesByLabel uses CQL with label filter", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              results: [
                {
                  id: "1",
                  title: "Page 1",
                  version: { number: 1 },
                  space: { key: "TEST" },
                },
                {
                  id: "2",
                  title: "Page 2",
                  version: { number: 2 },
                  space: { key: "TEST" },
                },
              ],
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const pages = await client.getPagesByLabel("architecture");

      // URL encoding: spaces become + in query strings
      expect(capturedUrl).toContain('label');
      expect(capturedUrl).toContain('architecture');
      expect(capturedUrl).toContain('type');
      expect(capturedUrl).toContain('page');
      expect(pages.length).toBe(2);
      expect(pages[0].title).toBe("Page 1");
    });

    test("getPagesByLabel filters by space when provided", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({ results: [] }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.getPagesByLabel("architecture", { spaceKey: "DEV" });

      // URL encoding: spaces become + in query strings
      expect(capturedUrl).toContain('space');
      expect(capturedUrl).toContain('DEV');
    });
  });

  describe("page history operations", () => {
    test("getPageHistory fetches version history", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              results: [
                {
                  number: 3,
                  when: "2024-01-15T10:00:00Z",
                  message: "Updated content",
                  by: { displayName: "Alice" },
                },
                {
                  number: 2,
                  when: "2024-01-14T10:00:00Z",
                  message: "Initial revision",
                  by: { displayName: "Bob" },
                },
              ],
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const history = await client.getPageHistory("123");

      expect(capturedUrl).toContain("/content/123/version");
      expect(history.versions.length).toBe(2);
      expect(history.versions[0].number).toBe(3);
      expect(history.versions[0].by.displayName).toBe("Alice");
    });

    test("getPageHistory respects limit option", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({ results: [] }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.getPageHistory("123", { limit: 5 });

      expect(capturedUrl).toContain("limit=5");
    });

    test("getPageAtVersion fetches specific version", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              content: {
                id: "123",
                title: "Old Title",
                body: { storage: { value: "<p>Old content</p>" } },
                version: { number: 2 },
                space: { key: "TEST" },
              },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const page = await client.getPageAtVersion("123", 2);

      expect(capturedUrl).toContain("/content/123/version/2");
      expect(capturedUrl).toContain("expand=content");
      expect(page.title).toBe("Old Title");
      expect(page.storage).toBe("<p>Old content</p>");
      expect(page.version).toBe(2);
    });

    test("restorePageVersion creates new version with old content", async () => {
      let capturedUrls: string[] = [];
      let capturedBody: any;
      let callCount = 0;

      globalThis.fetch = mock((url: string, options: RequestInit) => {
        capturedUrls.push(url);
        callCount++;

        // First call: get page at version
        if (callCount === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                content: {
                  id: "123",
                  title: "Old Title",
                  body: { storage: { value: "<p>Old content</p>" } },
                  version: { number: 2 },
                  space: { key: "TEST" },
                },
              }),
              { status: 200 }
            )
          );
        }

        // Second call: get current page
        if (callCount === 2) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "123",
                title: "Current Title",
                body: { storage: { value: "<p>Current</p>" } },
                version: { number: 5 },
                space: { key: "TEST" },
              }),
              { status: 200 }
            )
          );
        }

        // Third call: update page
        if (options.body) {
          capturedBody = JSON.parse(options.body as string);
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Old Title",
              version: { number: 6 },
              space: { key: "TEST" },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const result = await client.restorePageVersion("123", 2, "Restored to v2");

      expect(capturedUrls[0]).toContain("/version/2");
      expect(capturedBody.body.storage.value).toBe("<p>Old content</p>");
      expect(capturedBody.version.number).toBe(6);
      expect(capturedBody.version.message).toBe("Restored to v2");
      expect(result.version).toBe(6);
    });

    test("restorePageVersion uses default message when not provided", async () => {
      let capturedBody: any;
      let callCount = 0;

      globalThis.fetch = mock((url: string, options: RequestInit) => {
        callCount++;

        if (callCount === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                content: {
                  id: "123",
                  title: "Title",
                  body: { storage: { value: "<p>content</p>" } },
                  version: { number: 2 },
                  space: { key: "TEST" },
                },
              }),
              { status: 200 }
            )
          );
        }

        if (callCount === 2) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "123",
                title: "Title",
                body: { storage: { value: "" } },
                version: { number: 5 },
                space: { key: "TEST" },
              }),
              { status: 200 }
            )
          );
        }

        if (options.body) {
          capturedBody = JSON.parse(options.body as string);
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Title",
              version: { number: 6 },
              space: { key: "TEST" },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.restorePageVersion("123", 2);

      expect(capturedBody.version.message).toContain("Restored to version 2");
    });
  });

  describe("editor version operations", () => {
    test("getEditorVersion returns v2 for new editor", async () => {
      globalThis.fetch = mock((url: string) => {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test",
              body: { storage: { value: "" } },
              version: { number: 1 },
              space: { key: "TEST" },
              metadata: {
                properties: {
                  editor: { value: "v2" },
                },
              },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const version = await client.getEditorVersion("123");

      expect(version).toBe("v2");
    });

    test("getEditorVersion returns v1 for legacy editor", async () => {
      globalThis.fetch = mock((url: string) => {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test",
              body: { storage: { value: "" } },
              version: { number: 1 },
              space: { key: "TEST" },
              metadata: {
                properties: {
                  editor: { value: "v1" },
                },
              },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const version = await client.getEditorVersion("123");

      expect(version).toBe("v1");
    });

    test("getEditorVersion returns null when not set", async () => {
      globalThis.fetch = mock((url: string) => {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test",
              body: { storage: { value: "" } },
              version: { number: 1 },
              space: { key: "TEST" },
              metadata: { properties: {} },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      const version = await client.getEditorVersion("123");

      expect(version).toBeNull();
    });

    test("getEditorVersion expands metadata.properties.editor", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test",
              metadata: { properties: {} },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.getEditorVersion("123");

      expect(capturedUrl).toContain("expand=metadata.properties.editor");
    });

    test("setEditorVersion creates property when it does not exist", async () => {
      let capturedMethod = "";
      let capturedUrl = "";
      let capturedBody: any;
      let callCount = 0;

      globalThis.fetch = mock((url: string, options: RequestInit) => {
        capturedUrl = url;
        capturedMethod = options.method ?? "GET";
        callCount++;

        // First call: GET property - returns 404
        if (callCount === 1) {
          return Promise.resolve(
            new Response(JSON.stringify({ message: "Not found" }), { status: 404 })
          );
        }

        // Second call: POST to create property
        if (options.body) {
          capturedBody = JSON.parse(options.body as string);
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ key: "editor", value: "v2" }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.setEditorVersion("123", "v2");

      expect(callCount).toBe(2);
      expect(capturedMethod).toBe("POST");
      expect(capturedBody.key).toBe("editor");
      expect(capturedBody.value).toBe("v2");
    });

    test("setEditorVersion updates property when it exists", async () => {
      let capturedMethod = "";
      let capturedBody: any;
      let callCount = 0;

      globalThis.fetch = mock((url: string, options: RequestInit) => {
        capturedMethod = options.method ?? "GET";
        callCount++;

        // First call: GET property - returns existing
        if (callCount === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ key: "editor", value: "v1", version: { number: 1 } }),
              { status: 200 }
            )
          );
        }

        // Second call: PUT to update property
        if (options.body) {
          capturedBody = JSON.parse(options.body as string);
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ key: "editor", value: "v2", version: { number: 2 } }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.setEditorVersion("123", "v2");

      expect(callCount).toBe(2);
      expect(capturedMethod).toBe("PUT");
      expect(capturedBody.key).toBe("editor");
      expect(capturedBody.value).toBe("v2");
      expect(capturedBody.version.number).toBe(2);
    });
  });

  describe("Cloud vs Data Center URL paths", () => {
    test("Cloud profile uses /wiki/rest/api in URL", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test",
              body: { storage: { value: "<p>content</p>" } },
              version: { number: 1 },
              space: { key: "TEST" },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.getPage("123");

      expect(capturedUrl).toContain("/wiki/rest/api/content/123");
    });

    test("Data Center profile uses /rest/api (no /wiki) in URL", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test",
              body: { storage: { value: "<p>content</p>" } },
              version: { number: 1 },
              space: { key: "TEST" },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockDcProfile);
      await client.getPage("123");

      expect(capturedUrl).toContain("/rest/api/content/123");
      expect(capturedUrl).not.toContain("/wiki/");
    });

    test("Data Center profile uses correct base URL", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "123",
              title: "Test",
              body: { storage: { value: "<p>content</p>" } },
              version: { number: 1 },
              space: { key: "TEST" },
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockDcProfile);
      await client.getPage("123");

      expect(capturedUrl).toStartWith("https://confluence.example.com/rest/api/");
    });

    test("Cloud profile search uses /wiki/rest/api", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({ results: [] }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockProfile);
      await client.searchPages("space=TEST");

      expect(capturedUrl).toContain("/wiki/rest/api/content/search");
    });

    test("Data Center profile search uses /rest/api (no /wiki)", async () => {
      let capturedUrl = "";

      globalThis.fetch = mock((url: string) => {
        capturedUrl = url;
        return Promise.resolve(
          new Response(
            JSON.stringify({ results: [] }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

      const client = new ConfluenceClient(mockDcProfile);
      await client.searchPages("space=TEST");

      expect(capturedUrl).toContain("/rest/api/content/search");
      expect(capturedUrl).not.toContain("/wiki/");
    });
  });

  describe("comments", () => {
    describe("Cloud (v2 API)", () => {
      test("getFooterComments uses v2 API for Cloud", async () => {
        const capturedUrls: string[] = [];

        globalThis.fetch = mock((url: string) => {
          capturedUrls.push(url);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                results: [
                  {
                    id: "c1",
                    version: { authorId: "user1", createdAt: "2026-01-01T00:00:00Z" },
                    body: { storage: { value: "<p>A comment</p>" } },
                    resolutionStatus: "open",
                  },
                ],
              }),
              { status: 200 }
            )
          );
        }) as unknown as typeof fetch;

        const client = new ConfluenceClient(mockProfile);
        const comments = await client.getFooterComments("12345");

        expect(capturedUrls[0]).toContain("/wiki/api/v2/pages/12345/footer-comments");
        expect(comments).toHaveLength(1);
        expect(comments[0].id).toBe("c1");
        expect(comments[0].body).toBe("<p>A comment</p>");
      });

      test("getInlineComments uses v2 API for Cloud", async () => {
        const capturedUrls: string[] = [];

        globalThis.fetch = mock((url: string) => {
          capturedUrls.push(url);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                results: [
                  {
                    id: "ic1",
                    version: { authorId: "user1", createdAt: "2026-01-01T00:00:00Z" },
                    body: { storage: { value: "<p>Inline comment</p>" } },
                    resolutionStatus: "open",
                    inlineCommentProperties: {
                      textSelection: "selected text",
                      textSelectionMatchCount: 1,
                      textSelectionMatchIndex: 0,
                    },
                  },
                ],
              }),
              { status: 200 }
            )
          );
        }) as unknown as typeof fetch;

        const client = new ConfluenceClient(mockProfile);
        const comments = await client.getInlineComments("12345");

        expect(capturedUrls[0]).toContain("/wiki/api/v2/pages/12345/inline-comments");
        expect(comments).toHaveLength(1);
        expect(comments[0].id).toBe("ic1");
        expect(comments[0].textSelection).toBe("selected text");
      });

      test("getAllComments fetches both footer and inline for Cloud", async () => {
        const calls: string[] = [];

        globalThis.fetch = mock((url: string) => {
          calls.push(url);
          if (url.includes("footer-comments")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  results: [
                    {
                      id: "fc1",
                      version: { authorId: "user1", createdAt: "2026-01-01T00:00:00Z" },
                      body: { storage: { value: "<p>Footer</p>" } },
                    },
                  ],
                }),
                { status: 200 }
              )
            );
          }
          // inline-comments
          return Promise.resolve(
            new Response(
              JSON.stringify({
                results: [
                  {
                    id: "ic1",
                    version: { authorId: "user1", createdAt: "2026-01-01T00:00:00Z" },
                    body: { storage: { value: "<p>Inline</p>" } },
                    inlineCommentProperties: { textSelection: "text" },
                  },
                ],
              }),
              { status: 200 }
            )
          );
        }) as unknown as typeof fetch;

        const client = new ConfluenceClient(mockProfile);
        const result = await client.getAllComments("12345");

        expect(result.pageId).toBe("12345");
        expect(result.footerComments).toHaveLength(1);
        expect(result.inlineComments).toHaveLength(1);
        expect(result.footerComments[0].id).toBe("fc1");
        expect(result.inlineComments[0].id).toBe("ic1");
      });
    });

    describe("Data Center/Server (v1 API)", () => {
      test("getFooterComments uses v1 REST API for DC/Server", async () => {
        const capturedUrls: string[] = [];

        globalThis.fetch = mock((url: string) => {
          capturedUrls.push(url);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                results: [
                  {
                    id: "c1",
                    version: {
                      by: { displayName: "John Doe", userKey: "john123" },
                      when: "2026-01-01T00:00:00Z",
                    },
                    body: { storage: { value: "<p>A DC comment</p>" } },
                    extensions: { resolution: { status: "open" } },
                  },
                ],
                size: 1,
              }),
              { status: 200 }
            )
          );
        }) as unknown as typeof fetch;

        const client = new ConfluenceClient(mockDcProfile);
        const comments = await client.getFooterComments("12345");

        // Should use v1 REST API, not v2
        expect(capturedUrls[0]).toContain("/rest/api/content/12345/child/comment");
        expect(capturedUrls[0]).not.toContain("/api/v2/");
        expect(comments).toHaveLength(1);
        expect(comments[0].id).toBe("c1");
        expect(comments[0].body).toBe("<p>A DC comment</p>");
        expect(comments[0].author.displayName).toBe("John Doe");
        expect(comments[0].author.accountId).toBe("john123");
        expect(comments[0].status).toBe("open");
      });

      test("getFooterComments parses resolved status for DC/Server", async () => {
        globalThis.fetch = mock(() => {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                results: [
                  {
                    id: "c1",
                    version: {
                      by: { displayName: "Jane", userKey: "jane" },
                      when: "2026-01-01T00:00:00Z",
                    },
                    body: { storage: { value: "<p>Resolved</p>" } },
                    extensions: { resolution: { status: "resolved" } },
                  },
                ],
                size: 1,
              }),
              { status: 200 }
            )
          );
        }) as unknown as typeof fetch;

        const client = new ConfluenceClient(mockDcProfile);
        const comments = await client.getFooterComments("12345");

        expect(comments[0].status).toBe("resolved");
      });

      test("getFooterComments fetches replies for DC/Server", async () => {
        let callCount = 0;

        globalThis.fetch = mock((url: string) => {
          callCount++;
          if (callCount === 1) {
            // First call: top-level comments
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  results: [
                    {
                      id: "c1",
                      version: {
                        by: { displayName: "Author", userKey: "author1" },
                        when: "2026-01-01T00:00:00Z",
                      },
                      body: { storage: { value: "<p>Parent comment</p>" } },
                      extensions: {},
                    },
                  ],
                  size: 1,
                }),
                { status: 200 }
              )
            );
          }
          if (callCount === 2) {
            // Second call: replies to c1
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  results: [
                    {
                      id: "c2",
                      version: {
                        by: { displayName: "Replier", userKey: "replier1" },
                        when: "2026-01-02T00:00:00Z",
                      },
                      body: { storage: { value: "<p>Reply</p>" } },
                      extensions: {},
                    },
                  ],
                  size: 1,
                }),
                { status: 200 }
              )
            );
          }
          // Third call: replies to c2 (none)
          return Promise.resolve(
            new Response(
              JSON.stringify({ results: [], size: 0 }),
              { status: 200 }
            )
          );
        }) as unknown as typeof fetch;

        const client = new ConfluenceClient(mockDcProfile);
        const comments = await client.getFooterComments("12345");

        expect(comments).toHaveLength(1);
        expect(comments[0].id).toBe("c1");
        expect(comments[0].replies).toHaveLength(1);
        expect(comments[0].replies[0].id).toBe("c2");
        expect(comments[0].replies[0].body).toBe("<p>Reply</p>");
      });

      test("getInlineComments uses v1 comments endpoint with inline location filter for DC/Server", async () => {
        const capturedUrls: string[] = [];

        globalThis.fetch = mock((url: string) => {
          capturedUrls.push(url);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                results: [
                  {
                    id: "ic1",
                    version: {
                      by: { displayName: "Inline User", userKey: "inline1" },
                      when: "2026-01-01T00:00:00Z",
                    },
                    body: { storage: { value: "<p>Inline DC comment</p>" } },
                    extensions: {
                      location: "inline",
                      inlineProperties: {
                        textSelection: "selected text",
                        textSelectionMatchCount: 1,
                        textSelectionMatchIndex: 0,
                      },
                    },
                  },
                ],
                size: 1,
              }),
              { status: 200 }
            )
          );
        }) as unknown as typeof fetch;

        const client = new ConfluenceClient(mockDcProfile);
        const comments = await client.getInlineComments("12345");

        expect(capturedUrls[0]).toContain("/rest/api/content/12345/child/comment");
        expect(capturedUrls[0]).toContain("location=inline");
        expect(capturedUrls[0]).not.toContain("/api/v2/");
        expect(comments).toHaveLength(1);
        expect(comments[0].id).toBe("ic1");
        expect(comments[0].body).toBe("<p>Inline DC comment</p>");
        expect(comments[0].textSelection).toBe("selected text");
        expect(comments[0].author.displayName).toBe("Inline User");
      });

      test("getAllComments returns footer and inline comments for DC/Server", async () => {
        globalThis.fetch = mock((url: string) => {
          const isInline = url.includes("location=inline");
          return Promise.resolve(
            new Response(
              JSON.stringify({
                results: [
                  isInline
                    ? {
                        id: "ic1",
                        version: {
                          by: { displayName: "InlineA", userKey: "inlineA" },
                          when: "2026-01-01T00:00:00Z",
                        },
                        body: { storage: { value: "<p>Inline</p>" } },
                        extensions: {
                          location: "inline",
                          inlineProperties: { textSelection: "snippet" },
                        },
                      }
                    : {
                        id: "c1",
                        version: {
                          by: { displayName: "UserA", userKey: "userA" },
                          when: "2026-01-01T00:00:00Z",
                        },
                        body: { storage: { value: "<p>Comment</p>" } },
                        extensions: {},
                      },
                ],
                size: 1,
              }),
              { status: 200 }
            )
          );
        }) as unknown as typeof fetch;

        const client = new ConfluenceClient(mockDcProfile);
        const result = await client.getAllComments("12345");

        expect(result.pageId).toBe("12345");
        expect(result.footerComments).toHaveLength(1);
        expect(result.inlineComments).toHaveLength(1);
        expect(result.footerComments[0].id).toBe("c1");
        expect(result.inlineComments[0].id).toBe("ic1");
        expect(result.inlineComments[0].textSelection).toBe("snippet");
      });

      test("getFooterComments paginates for DC/Server", async () => {
        let callCount = 0;

        globalThis.fetch = mock((url: string) => {
          callCount++;
          if (callCount === 1) {
            // First page of top-level comments
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  results: [
                    {
                      id: "c1",
                      version: {
                        by: { displayName: "User1", userKey: "u1" },
                        when: "2026-01-01T00:00:00Z",
                      },
                      body: { storage: { value: "<p>First</p>" } },
                      extensions: {},
                    },
                  ],
                  size: 1,
                }),
                { status: 200 }
              )
            );
          }
          // Subsequent calls: replies (empty) or second page (empty)
          return Promise.resolve(
            new Response(
              JSON.stringify({ results: [], size: 0 }),
              { status: 200 }
            )
          );
        }) as unknown as typeof fetch;

        const client = new ConfluenceClient(mockDcProfile);
        const comments = await client.getFooterComments("12345", { limit: 1 });

        expect(comments).toHaveLength(1);
        expect(comments[0].id).toBe("c1");
      });

      test("getFooterComments handles missing author gracefully for DC/Server", async () => {
        globalThis.fetch = mock(() => {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                results: [
                  {
                    id: "c1",
                    version: { when: "2026-01-01T00:00:00Z" },
                    body: { storage: { value: "<p>No author</p>" } },
                    extensions: {},
                  },
                ],
                size: 1,
              }),
              { status: 200 }
            )
          );
        }) as unknown as typeof fetch;

        const client = new ConfluenceClient(mockDcProfile);
        const comments = await client.getFooterComments("12345");

        expect(comments[0].author.displayName).toBe("Unknown");
      });
    });
  });
});
