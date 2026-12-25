import fs from "fs";
import path from "path";
import { expect } from "chai";
import { WHITE_LABELS } from "../src/shared/WhiteLabel";
import {
  DEFAULT_CONFIG_PATH,
  HOOKDECK_API_BASE_URL,
  JINSHUJU_SOURCE_NAME,
  buildConnectionPayload,
  buildDestinationPayload,
  buildSourcePayload,
  parseCliArgs,
  parseRoutesConfig,
  redactWebhookUrl,
  syncHookdeck,
} from "./setupHookdeckJinshuju";

describe("setupHookdeckJinshuju", () => {
  describe("redactWebhookUrl", () => {
    it("redacts webhook tokens in URLs and error text", () => {
      const url = "https://yuantuapp.com/api/v1/webhooks.secret123.jinshuju";
      expect(redactWebhookUrl(url)).to.equal(
        "https://yuantuapp.com/api/v1/webhooks.<REDACTED>.jinshuju",
      );

      const errText =
        'Failed for "https://another.yuantu.deployment.com' +
        '/api/v1/webhooks.abc.jinshuju"';
      expect(redactWebhookUrl(errText)).to.equal(
        'Failed for "https://another.yuantu.deployment.com' +
          '/api/v1/webhooks.<REDACTED>.jinshuju"',
      );
    });
  });

  describe("jinshujuWebhookRoutes.template.json", () => {
    it("covers every WHITE_LABELS tenant using placeholders only", () => {
      const templatePath = path.join(
        __dirname,
        "jinshujuWebhookRoutes.template.json",
      );
      const raw = fs.readFileSync(templatePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, string>;

      expect(Object.keys(parsed).sort()).to.deep.equal(
        [...WHITE_LABELS].sort(),
      );
      expect(parsed.yuantu).to.equal(
        "https://yuantuapp.com/api/v1/webhooks.<TOKEN>.jinshuju",
      );
      for (const [tenant, url] of Object.entries(parsed)) {
        if (tenant === "yuantu") {
          continue;
        }
        expect(url, `template URL for ${tenant}`).to.equal(
          "https://<DOMAIN>/api/v1/webhooks.<TOKEN>.jinshuju",
        );
      }
    });
  });

  describe("parseRoutesConfig", () => {
    it("parses all tenants cleanly with zero warnings", () => {
      const templatePath = path.join(
        __dirname,
        "jinshujuWebhookRoutes.template.json",
      );
      const populated = fs
        .readFileSync(templatePath, "utf8")
        .replace(/<DOMAIN>/g, "another.yuantu.deployment.com")
        .replace(/<TOKEN>/g, "realToken123");

      const result = parseRoutesConfig(populated);
      expect(result.routes).to.have.lengthOf(WHITE_LABELS.length);
      expect(result.warnings).to.deep.equal([]);
    });

    it("warns when known white-label tenants are omitted", () => {
      const json = JSON.stringify({
        yuantu: "https://yuantuapp.com/api/v1/webhooks.tok1.jinshuju",
      });

      const result = parseRoutesConfig(json);
      expect(result.routes).to.deep.equal([
        {
          tenant: "yuantu",
          url: "https://yuantuapp.com/api/v1/webhooks.tok1.jinshuju",
        },
      ]);
      expect(result.warnings).to.have.lengthOf(1);
      expect(result.warnings[0]).to.include("demo");
    });

    it("rejects invalid JSON, non-object JSON, and empty config", () => {
      expect(() => parseRoutesConfig("{bad")).to.throw(/Invalid JSON/);
      expect(() => parseRoutesConfig("[]")).to.throw(/JSON object/);
      expect(() => parseRoutesConfig("{}")).to.throw(/at least one/);
    });

    it("rejects unknown tenants", () => {
      const json = JSON.stringify({
        unknown:
          "https://another.yuantu.deployment.com" +
          "/api/v1/webhooks.tok1.jinshuju",
      });
      expect(() => parseRoutesConfig(json)).to.throw(/Unknown tenant/);
    });

    it("rejects non-HTTPS, bad paths, query params, and placeholders", () => {
      expect(() =>
        parseRoutesConfig(
          JSON.stringify({
            yuantu: "http://yuantuapp.com/api/v1/webhooks.tok1.jinshuju",
          }),
        ),
      ).to.throw(/https:\/\//);

      expect(() =>
        parseRoutesConfig(
          JSON.stringify({
            yuantu: "https://yuantuapp.com/wrong/path",
          }),
        ),
      ).to.throw(/webhooks\.<TOKEN>\.jinshuju/);

      expect(() =>
        parseRoutesConfig(
          JSON.stringify({
            yuantu:
              "https://yuantuapp.com/api/v1/webhooks.tok1.jinshuju?foo=1",
          }),
        ),
      ).to.throw(/query parameters/);

      expect(() =>
        parseRoutesConfig(
          JSON.stringify({
            demo: "https://<DOMAIN>/api/v1/webhooks.tok1.jinshuju",
          }),
        ),
      ).to.throw(/placeholder/);

      expect(() =>
        parseRoutesConfig(
          JSON.stringify({
            yuantu: "https://yuantuapp.com/api/v1/webhooks.<TOKEN>.jinshuju",
          }),
        ),
      ).to.throw(/placeholder/);

      expect(() =>
        parseRoutesConfig(
          JSON.stringify({
            yuantu: "https://yuantuapp.com/api/v1/webhooks.TOKEN.jinshuju",
          }),
        ),
      ).to.throw(/placeholder token/);
    });
  });

  describe("payload builders", () => {
    it("builds POST-only source payload", () => {
      expect(buildSourcePayload()).to.deep.equal({
        name: JINSHUJU_SOURCE_NAME,
        type: "WEBHOOK",
        description: "Multi-tenant Jinshuju form webhook ingestion endpoint",
        config: {
          allowed_http_methods: ["POST"],
        },
      });
    });

    it("builds destination payload with path forwarding disabled", () => {
      const url =
        "https://another.yuantu.deployment.com/api/v1/webhooks.abc.jinshuju";
      expect(buildDestinationPayload("x", url)).to.deep.equal({
        name: "jinshuju-x",
        type: "HTTP",
        description: 'Yuantu Jinshuju webhook endpoint for tenant "x"',
        config: {
          url,
          http_method: "POST",
          path_forwarding_disabled: true,
        },
      });
    });

    it("builds connection with comma-delimited filter and 5xx retries", () => {
      expect(buildConnectionPayload("x", "src_1", "des_1")).to.deep.equal({
        name: "jinshuju-x",
        description: 'Route Jinshuju webhooks for tenant "x"',
        source_id: "src_1",
        destination_id: "des_1",
        rules: [
          {
            type: "filter",
            body: {
              entry: {
                x_field_1: {
                  $startsWith: "x,",
                },
              },
            },
          },
          {
            type: "retry",
            strategy: "exponential",
            interval: 30000,
            count: 5,
            response_status_codes: [">=500"],
          },
        ],
      });
    });
  });

  describe("parseCliArgs", () => {
    it("parses default and explicit options", () => {
      expect(parseCliArgs([])).to.deep.equal({
        configPath: DEFAULT_CONFIG_PATH,
        dryRun: false,
        help: false,
      });

      expect(
        parseCliArgs(["--config", "./custom.json", "--dry-run"]),
      ).to.deep.equal({
        configPath: path.resolve("./custom.json"),
        dryRun: true,
        help: false,
      });

      expect(parseCliArgs(["--config=./alt.json", "-h"])).to.deep.equal({
        configPath: path.resolve("./alt.json"),
        dryRun: false,
        help: true,
      });
    });

    it("rejects missing config value or unknown flags", () => {
      expect(() => parseCliArgs(["--config"])).to.throw(/Missing path/);
      expect(() => parseCliArgs(["--config="])).to.throw(/Missing path/);
      expect(() => parseCliArgs(["--bogus"])).to.throw(/Unknown argument/);
    });
  });

  describe("syncHookdeck", () => {
    it("previews without network calls in dry-run mode", async () => {
      let called = false;
      const fakeFetch: typeof fetch = () => {
        called = true;
        return Promise.reject(new Error("Should not call fetch"));
      };

      const result = await syncHookdeck({
        apiKey: "",
        dryRun: true,
        fetchImpl: fakeFetch,
        routes: [
          {
            tenant: "demo",
            url:
              "https://another.yuantu.deployment.com" +
              "/api/v1/webhooks.sec1.jinshuju",
          },
        ],
      });

      expect(called).to.be.false;
      expect(result.sourceId).to.equal("<dry-run>");
      expect(result.connections).to.deep.equal([
        {
          tenant: "demo",
          connectionName: "jinshuju-demo",
          destinationName: "jinshuju-demo",
          filterPrefix: "demo,",
          redactedUrl:
            "https://another.yuantu.deployment.com" +
            "/api/v1/webhooks.<REDACTED>.jinshuju",
        },
      ]);
    });

    it("upserts source, destinations, and connections via API", async () => {
      const calls: Array<{
        url: string;
        method: string;
        auth: string;
        body: unknown;
      }> = [];

      const fakeFetch: typeof fetch = (input, init) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({
          url,
          method: init?.method ?? "GET",
          auth: headers.Authorization ?? "",
          body,
        });

        if (url.endsWith("/sources")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "src_123",
                url: "https://hkdk.events/abc123",
              }),
              { status: 200 },
            ),
          );
        }
        if (url.endsWith("/destinations")) {
          const destBody = body as { name: string };
          return Promise.resolve(
            new Response(
              JSON.stringify({ id: `des_${destBody.name}` }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ id: "web_1" }), { status: 200 }),
        );
      };

      const result = await syncHookdeck({
        apiKey: "hd_test_key",
        fetchImpl: fakeFetch,
        routes: [
          {
            tenant: "yuantu",
            url: "https://yuantuapp.com/api/v1/webhooks.tokA.jinshuju",
          },
          {
            tenant: "demo",
            url:
              "https://another.yuantu.deployment.com" +
              "/api/v1/webhooks.tokB.jinshuju",
          },
        ],
      });

      expect(result.sourceId).to.equal("src_123");
      expect(result.sourceUrl).to.equal("https://hkdk.events/abc123");
      expect(result.connections.map((c) => c.redactedUrl)).to.deep.equal([
        "https://yuantuapp.com/api/v1/webhooks.<REDACTED>.jinshuju",
        "https://another.yuantu.deployment.com" +
          "/api/v1/webhooks.<REDACTED>.jinshuju",
      ]);

      expect(calls).to.have.lengthOf(5);
      expect(calls.map((c) => c.url)).to.deep.equal([
        `${HOOKDECK_API_BASE_URL}/sources`,
        `${HOOKDECK_API_BASE_URL}/destinations`,
        `${HOOKDECK_API_BASE_URL}/connections`,
        `${HOOKDECK_API_BASE_URL}/destinations`,
        `${HOOKDECK_API_BASE_URL}/connections`,
      ]);
      for (const call of calls) {
        expect(call.method).to.equal("PUT");
        expect(call.auth).to.equal("Bearer hd_test_key");
      }
      expect(calls[2].body).to.deep.equal(
        buildConnectionPayload("yuantu", "src_123", "des_jinshuju-yuantu"),
      );
      expect(calls[4].body).to.deep.equal(
        buildConnectionPayload("demo", "src_123", "des_jinshuju-demo"),
      );
    });

    it("redacts webhook tokens echoed in Hookdeck errors", async () => {
      const fakeFetch: typeof fetch = (input) => {
        if (String(input).endsWith("/sources")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "src_1",
                url: "https://hkdk.events/test",
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            "Invalid url https://yuantuapp.com/api/v1/webhooks.SECRET.jinshuju",
            { status: 422 },
          ),
        );
      };

      let caught: Error | undefined;
      try {
        await syncHookdeck({
          apiKey: "hd_test_key",
          fetchImpl: fakeFetch,
          routes: [
            {
              tenant: "yuantu",
              url: "https://yuantuapp.com/api/v1/webhooks.SECRET.jinshuju",
            },
          ],
        });
      } catch (err) {
        caught = err as Error;
      }

      expect(caught).to.be.an("error");
      expect(caught?.message).to.include("HTTP 422");
      expect(caught?.message).to.not.include("SECRET");
      expect(caught?.message).to.include("<REDACTED>");
    });
  });
});
