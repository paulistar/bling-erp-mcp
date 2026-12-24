import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { z } from "zod";
import {
  consumeOAuthState,
  getOAuthAuthorizeUrl,
  getAuthStatus,
  normalizePath,
  resetTokenStateForTests,
  updateTokens,
  refreshAccessToken,
  blingRequest,
} from "../src/services/bling-client.js";
import {
  escapeHtml,
  isAuthorizedHttpRequest,
} from "../src/services/http-security.js";
import {
  formatResponse,
  handleToolError,
  toolError,
  toolResult,
} from "../src/services/format.js";
import { getBlingToolManifest } from "../src/tools/index.js";

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

describe("Bling OAuth2 URL and Refresh Builder", () => {
  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
  });

  it("throws when BLING_CLIENT_ID is missing", () => {
    delete process.env.BLING_CLIENT_ID;
    assert.throws(() => getOAuthAuthorizeUrl(), /BLING_CLIENT_ID/);
  });

  it("builds valid Bling OAuth2 authorize URL with default fallback redirect URI", () => {
    process.env.BLING_CLIENT_ID = "client_test_123";
    delete process.env.BLING_REDIRECT_URI;

    const url = new URL(getOAuthAuthorizeUrl());
    assert.equal(url.origin, "https://www.bling.com.br");
    assert.equal(url.pathname, "/Api/v3/oauth/authorize");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("client_id"), "client_test_123");
    assert.equal(
      url.searchParams.get("redirect_uri"),
      "https://bling-mcp.example.com/oauth/callback"
    );
    assert.ok(url.searchParams.get("state"));
  });

  it("respects custom BLING_REDIRECT_URI", () => {
    process.env.BLING_CLIENT_ID = "client_test_123";
    process.env.BLING_REDIRECT_URI = "https://erp.example.org/callback";

    const url = new URL(getOAuthAuthorizeUrl());
    assert.equal(
      url.searchParams.get("redirect_uri"),
      "https://erp.example.org/callback"
    );
  });

  it("refreshes access token via Bling OAuth token endpoint", async () => {
    process.env.BLING_CLIENT_ID = "cid";
    process.env.BLING_CLIENT_SECRET = "csecret";
    updateTokens("old_access", "old_refresh", 3600);

    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody = "";

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedAuth = headers.Authorization;
      capturedBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          access_token: "new_access_999",
          refresh_token: "new_refresh_999",
          expires_in: 21600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const refreshed = await refreshAccessToken();
    assert.equal(capturedUrl, "https://www.bling.com.br/Api/v3/oauth/token");
    assert.equal(
      capturedAuth,
      `Basic ${Buffer.from("cid:csecret").toString("base64")}`
    );
    assert.match(capturedBody, /grant_type=refresh_token/);
    assert.match(capturedBody, /refresh_token=old_refresh/);
    assert.equal(refreshed.accessToken, "new_access_999");
    assert.equal(refreshed.refreshToken, "new_refresh_999");
    assert.equal(getAuthStatus().authenticated, true);
  });
});

describe("Bling Domain Parameter Validation and Request Serialization", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = { ...originalEnv };
  });

  const ProductQuerySchema = z.object({
    pagina: z.number().int().min(1).default(1),
    limite: z.number().int().min(1).max(100).default(100),
    criterio: z.string().optional(),
    idCategoria: z.number().int().optional(),
    tipo: z.enum(["T", "P", "S", "E", "V"]).optional(),
  });

  const OrderQuerySchema = z.object({
    pagina: z.number().int().min(1).default(1),
    limite: z.number().int().min(1).max(100).default(100),
    idContato: z.number().int().optional(),
    dataInicial: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    dataFinal: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    numero: z.number().int().optional(),
  });

  const StockQuerySchema = z.object({
    pagina: z.number().int().min(1).default(1),
    limite: z.number().int().min(1).max(100).default(100),
    idsProdutos: z.array(z.number().int()).optional(),
    codigos: z.array(z.string()).optional(),
    idDeposito: z.number().int().optional(),
  });

  it("validates product, order, and stock parameter schemas", () => {
    const prod = ProductQuerySchema.parse({ criterio: "Camiseta", tipo: "P" });
    assert.equal(prod.pagina, 1);
    assert.equal(prod.limite, 100);
    assert.equal(prod.tipo, "P");

    assert.throws(() => ProductQuerySchema.parse({ limite: 250 }));
    assert.throws(() => OrderQuerySchema.parse({ dataInicial: "17/12/2026" }));

    const stock = StockQuerySchema.parse({
      idsProdutos: [101, 102],
      codigos: ["SKU-A", "SKU-B"],
      idDeposito: 5,
    });
    assert.deepEqual(stock.idsProdutos, [101, 102]);
    assert.deepEqual(stock.codigos, ["SKU-A", "SKU-B"]);
  });

  it("serializes array query parameters and normalizes /Api/v3 prefix", async () => {
    updateTokens("valid_tok", "valid_rt", 3600);
    let requestedUrl = "";

    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    await blingRequest({
      method: "GET",
      path: "/Api/v3/estoques/saldos",
      query: {
        pagina: 1,
        "idsProdutos[]": ["10", "20"],
        "codigos[]": ["SKU1", "SKU2"],
      },
    });

    const parsed = new URL(requestedUrl);
    assert.equal(parsed.pathname, "/Api/v3/estoques/saldos");
    assert.deepEqual(parsed.searchParams.getAll("idsProdutos[]"), ["10", "20"]);
    assert.deepEqual(parsed.searchParams.getAll("codigos[]"), ["SKU1", "SKU2"]);
  });
});

describe("Error Sanitization and Response Formatting", () => {
  it("formats 401 token errors with actionable guidance", () => {
    const msg = handleToolError(new Error("HTTP 401 invalid token"));
    assert.match(msg, /Erro de autenticação/);
    assert.match(msg, /BLING_ACCESS_TOKEN/);
    assert.match(msg, /bling_refresh_token/);
  });

  it("formats 429 rate limit errors with Bling quota details", () => {
    const msg = handleToolError(new Error("Erro HTTP 429 em GET /produtos"));
    assert.match(msg, /Limite de requisições excedido/);
    assert.match(msg, /3 req\/s/);
  });

  it("returns structured MCP toolError and toolResult payloads", () => {
    const errRes = toolError(new Error("Campo obrigatório ausente"));
    assert.equal(errRes.isError, true);
    assert.equal(errRes.content[0].type, "text");
    assert.match(errRes.content[0].text, /Campo obrigatório ausente/);

    const okRes = toolResult({ data: { id: 42 } });
    assert.deepEqual(okRes.structuredContent, { data: { id: 42 } });
    assert.match(formatResponse({ ok: true }), /"ok": true/);
  });

  it("validates and consumes OAuth state once (CSRF protection)", () => {
    process.env.BLING_CLIENT_ID = "client_csrf_test";
    const url = new URL(getOAuthAuthorizeUrl());
    const state = url.searchParams.get("state");
    assert.ok(state);
    assert.equal(consumeOAuthState(state), true);
    assert.equal(consumeOAuthState(state), false);
    assert.equal(consumeOAuthState("invalid-state"), false);
    assert.equal(consumeOAuthState(undefined), false);
  });

  it("escapes HTML characters and enforces timing-safe Bearer auth", () => {
    assert.equal(
      escapeHtml(`<script>alert("xss")</script>`),
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"
    );
    assert.equal(isAuthorizedHttpRequest("Bearer secret123", "secret123"), true);
    assert.equal(isAuthorizedHttpRequest("Bearer wrong", "secret123"), false);
    assert.equal(isAuthorizedHttpRequest("Basic secret123", "secret123"), false);
    assert.equal(isAuthorizedHttpRequest(undefined, "secret123"), false);
    assert.equal(isAuthorizedHttpRequest("Bearer secret123", undefined), false);
  });

  it("computes deterministic SHA-256 tool manifest entries for all 18 tools", () => {
    const manifest = getBlingToolManifest();
    assert.equal(manifest.length, 18);
    assert.ok(manifest.some((t) => t.name === "bling_list_produtos"));
    assert.ok(manifest.some((t) => t.name === "bling_get_tool_manifest"));
    for (const entry of manifest) {
      assert.match(entry.sha256, /^[a-f0-9]{64}$/);
      assert.ok(typeof entry.description === "string" && entry.description.length > 0);
      assert.ok(Array.isArray(entry.inputSchemaKeys));
      assert.equal(typeof entry.openWorldHint, "boolean");
    }
    const exchangeEntry = manifest.find((t) => t.name === "bling_exchange_code");
    assert.ok(exchangeEntry?.inputSchemaKeys.includes("state"));
  });
});

describe("Security Hardening & Property-Based Fuzz Tests", () => {
  beforeEach(() => {
    process.env = { ...originalEnv };
    resetTokenStateForTests();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    resetTokenStateForTests();
  });

  it("fuzz: normalizePath rejects traversal, query/fragment injection, and /Api/v3 prefix collisions", () => {
    assert.throws(() => normalizePath("/../../secret"));
    assert.throws(() => normalizePath("/%2e%2e/secret"));
    assert.throws(() => normalizePath("/produtos?limite=5"));
    assert.throws(() => normalizePath("/produtos#frag"));
    assert.throws(() => normalizePath("/produtos\\evil"));
    assert.equal(normalizePath("/Api/v3_teste"), "/Api/v3_teste");
    assert.equal(normalizePath("/Api/v3/produtos"), "/produtos");

    fc.assert(
      fc.property(fc.string(), (raw) => {
        const hasForbidden =
          !raw ||
          raw.includes("..") ||
          raw.includes("\\") ||
          raw.includes("?") ||
          raw.includes("#") ||
          /%(?:2e|2f|5c)/i.test(raw) ||
          /[\s\x00-\x1f\x7f]/.test(raw);
        if (hasForbidden) {
          assert.throws(() => normalizePath(raw));
        } else {
          const out = normalizePath(raw);
          assert.ok(out.startsWith("/"));
          const url = new URL(`https://api.bling.com.br/Api/v3${out}`);
          assert.equal(url.origin, "https://api.bling.com.br");
          assert.ok(url.pathname.startsWith("/Api/v3/"));
        }
      }),
      { numRuns: 200 }
    );
  });

  it("fuzz: OAuth state store enforces single-use validation and bounded capacity (100)", () => {
    process.env.BLING_CLIENT_ID = "client_fuzz_test";
    const issuedStates: string[] = [];
    for (let i = 0; i < 120; i++) {
      const url = new URL(getOAuthAuthorizeUrl());
      issuedStates.push(url.searchParams.get("state")!);
    }
    // First 20 states were evicted when cap=100 was exceeded
    for (let i = 0; i < 20; i++) {
      assert.equal(consumeOAuthState(issuedStates[i]), false);
    }
    // Last 100 states are valid once and rejected on replay
    for (let i = 20; i < 120; i++) {
      assert.equal(consumeOAuthState(issuedStates[i]), true);
      assert.equal(consumeOAuthState(issuedStates[i]), false);
    }

    fc.assert(
      fc.property(fc.string(), (randomState) => {
        if (!issuedStates.includes(randomState)) {
          assert.equal(consumeOAuthState(randomState), false);
        }
      }),
      { numRuns: 100 }
    );
  });

  it("fuzz: single-flight refreshAccessToken deduplicates concurrent refreshes", async () => {
    process.env.BLING_CLIENT_ID = "cid";
    process.env.BLING_CLIENT_SECRET = "csec";

    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 10 }), async (concurrency) => {
        resetTokenStateForTests();
        updateTokens("acc_0", "rt_single_use", 3600);
        let fetchCount = 0;

        globalThis.fetch = (async () => {
          fetchCount += 1;
          await new Promise((r) => setTimeout(r, 10));
          return new Response(
            JSON.stringify({
              access_token: "acc_rotated",
              refresh_token: "rt_rotated",
              expires_in: 3600,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }) as typeof fetch;

        const results = await Promise.all(
          Array.from({ length: concurrency }, () => refreshAccessToken())
        );
        assert.equal(fetchCount, 1);
        for (const res of results) {
          assert.equal(res.accessToken, "acc_rotated");
          assert.equal(res.refreshToken, "rt_rotated");
        }
      }),
      { numRuns: 10 }
    );
  });

  it("persists rotated tokens to BLING_TOKEN_FILE and handles non-JSON OAuth errors safely", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bling-tok-"));
    try {
      const tokenFile = join(dir, "tokens.json");
      process.env.BLING_TOKEN_FILE = tokenFile;
      process.env.BLING_CLIENT_ID = "cid";
      process.env.BLING_CLIENT_SECRET = "csec";
      updateTokens("acc_disk", "rt_disk", 0);

      const saved = JSON.parse(readFileSync(tokenFile, "utf8")) as {
        accessToken: string;
        expiresAt?: number;
      };
      assert.equal(saved.accessToken, "acc_disk");
      assert.equal(typeof saved.expiresAt, "number");

      globalThis.fetch = (async () =>
        new Response("<html>502 Bad Gateway</html>", { status: 502 })) as typeof fetch;

      await assert.rejects(() => refreshAccessToken(), /HTTP 502/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
