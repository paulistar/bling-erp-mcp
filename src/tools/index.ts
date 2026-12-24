import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  blingRequest,
  consumeOAuthState,
  exchangeAuthorizationCode,
  getAuthStatus,
  getOAuthAuthorizeUrl,
  refreshAccessToken,
} from "../services/bling-client.js";
import { toolError, toolResult } from "../services/format.js";
import { registerDomainTools } from "./domain.js";

export interface ToolManifestEntry {
  name: string;
  description: string;
  inputSchemaKeys: string[];
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
  sha256: string;
}

interface RawToolRecord {
  name: string;
  description: string;
  inputSchemaKeys: string[];
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

const serverToolRecords = new WeakMap<McpServer, Map<string, RawToolRecord>>();

export function attachToolManifestCollector(server: McpServer): void {
  if (serverToolRecords.has(server)) return;
  const records = new Map<string, RawToolRecord>();
  serverToolRecords.set(server, records);

  const origRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((
    name: string,
    config: {
      description?: string;
      inputSchema?: Record<string, unknown>;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
      };
    },
    cb: unknown
  ) => {
    const inputSchemaKeys = config.inputSchema ? Object.keys(config.inputSchema).sort() : [];
    const ann = config.annotations ?? {};
    records.set(name, {
      name,
      description: config.description ?? "",
      inputSchemaKeys,
      readOnlyHint: Boolean(ann.readOnlyHint),
      destructiveHint: ann.destructiveHint !== undefined ? Boolean(ann.destructiveHint) : true,
      idempotentHint: Boolean(ann.idempotentHint),
      openWorldHint: ann.openWorldHint !== undefined ? Boolean(ann.openWorldHint) : true,
    });
    return origRegisterTool(name, config as never, cb as never);
  }) as typeof server.registerTool;
}

interface EndpointDoc {
  module: string;
  path: string;
  methods: string[];
  description: string;
  params?: string[];
  scopes?: string[];
}

const endpoints: EndpointDoc[] = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../data/endpoints.json"), "utf-8")
);

const HttpMethodSchema = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export function registerApiTools(server: McpServer): void {
  server.registerTool(
    "bling_api_request",
    {
      title: "Requisição genérica à API Bling",
      description: `Executa qualquer endpoint da API Bling v3 (https://api.bling.com.br/Api/v3).

Use para endpoints não cobertos por tools específicas. Requer BLING_ACCESS_TOKEN configurado.

Exemplos de path: /produtos, /contatos, /pedidos/vendas, /estoques/saldos

Limites: 3 req/s, 120.000 req/dia, até 100 registros por página (parâmetro pagina).`,
      inputSchema: {
        method: HttpMethodSchema.describe("Método HTTP"),
        path: z
          .string()
          .min(1)
          .describe("Caminho do endpoint, ex: /produtos ou /pedidos/vendas/123"),
        query: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
          .optional()
          .describe("Query params, ex: { pagina: 1, limite: 50, criterio: 'camiseta' }"),
        body: z.unknown().optional().describe("Corpo JSON para POST/PUT/PATCH"),
        confirmDestructiveDelete: z
          .boolean()
          .optional()
          .describe("Obrigatório como true ao executar método DELETE"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ method, path, query, body, confirmDestructiveDelete }) => {
      try {
        if (method === "DELETE" && confirmDestructiveDelete !== true) {
          throw new Error(
            "Operação DELETE bloqueada por segurança: defina confirmDestructiveDelete=true após confirmação explícita."
          );
        }
        const data = await blingRequest({
          method,
          path,
          query,
          body,
        });
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "bling_get_auth_status",
    {
      title: "Status de autenticação Bling",
      description: "Verifica se o token de acesso está configurado e se há credenciais para renovação.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      return toolResult(getAuthStatus());
    }
  );

  server.registerTool(
    "bling_refresh_token",
    {
      title: "Renovar token de acesso Bling",
      description:
        "Renova o access_token usando refresh_token. Requer BLING_REFRESH_TOKEN, BLING_CLIENT_ID e BLING_CLIENT_SECRET.",
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const state = await refreshAccessToken();
        return toolResult({
          success: true,
          message: "Token renovado com sucesso",
          expiresAt: state.expiresAt ? new Date(state.expiresAt).toISOString() : undefined,
        });
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "bling_get_oauth_url",
    {
      title: "URL de autorização OAuth Bling",
      description:
        "Gera a URL para o usuário autorizar o aplicativo Bling. Requer BLING_CLIENT_ID e BLING_REDIRECT_URI.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const url = getOAuthAuthorizeUrl();
        return toolResult({ authorizeUrl: url, instructions: "Abra esta URL no navegador, autorize o app e use o código retornado em bling_exchange_code." });
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "bling_exchange_code",
    {
      title: "Trocar código OAuth por token",
      description: "Troca o authorization_code obtido após autorização OAuth por access_token e refresh_token.",
      inputSchema: {
        code: z.string().min(1).describe("Authorization code retornado na URL de callback"),
        state: z.string().min(1).describe("State OAuth retornado na URL de callback"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ code, state }) => {
      try {
        if (!consumeOAuthState(state)) {
          throw new Error("Estado OAuth inválido ou expirado. Gere uma nova URL via bling_get_oauth_url.");
        }
        const tokenState = await exchangeAuthorizationCode(code);
        return toolResult({
          success: true,
          message: "Tokens obtidos com sucesso. Salve BLING_ACCESS_TOKEN e BLING_REFRESH_TOKEN nas variáveis de ambiente.",
          expiresAt: tokenState.expiresAt ? new Date(tokenState.expiresAt).toISOString() : undefined,
        });
      } catch (error) {
        return toolError(error);
      }
    }
  );
}

export function registerDocsTools(server: McpServer): void {
  server.registerTool(
    "bling_search_endpoints",
    {
      title: "Buscar endpoints da API Bling",
      description:
        "Busca na documentação embutida por módulo, path ou palavra-chave. Útil para descobrir qual endpoint usar antes de chamar bling_api_request.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe("Termo de busca, ex: 'produtos', 'pedidos', 'estoque', 'nfe'"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query }) => {
      const q = query.toLowerCase();
      const results = endpoints.filter(
        (ep) =>
          ep.module.toLowerCase().includes(q) ||
          ep.path.toLowerCase().includes(q) ||
          ep.description.toLowerCase().includes(q) ||
          ep.methods.some((m) => m.toLowerCase().includes(q))
      );
      return toolResult({
        total: results.length,
        endpoints: results,
        docsUrl: "https://developer.bling.com.br/referencia",
      });
    }
  );

  server.registerTool(
    "bling_get_endpoint_info",
    {
      title: "Detalhes de um endpoint Bling",
      description: "Retorna métodos, parâmetros e descrição de um endpoint específico da API Bling.",
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe("Path do endpoint, ex: /produtos ou /pedidos/vendas"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path }) => {
      const normalized = (path.startsWith("/") ? path : `/${path}`).replace(/\/+$/, "") || "/";
      const matches =
        normalized === "/"
          ? endpoints.filter((ep) => ep.path === "/")
          : endpoints.filter(
              (ep) => ep.path === normalized || ep.path.startsWith(`${normalized}/`)
            );
      if (!matches.length) {
        return toolResult({
          found: false,
          message: `Endpoint '${path}' não encontrado na documentação local. Consulte https://developer.bling.com.br/referencia ou use bling_api_request diretamente.`,
        });
      }
      return toolResult({ found: true, endpoints: matches });
    }
  );

  server.registerTool(
    "bling_api_overview",
    {
      title: "Visão geral da API Bling",
      description: "Retorna informações gerais sobre autenticação, limites e módulos disponíveis.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const modules = [...new Set(endpoints.map((e) => e.module))];
      return toolResult({
        version: "v3",
        baseUrl: "https://api.bling.com.br/Api/v3",
        auth: "OAuth 2.0 Bearer token (JWT recomendado com header enable-jwt: 1)",
        rateLimits: { perSecond: 3, perDay: 120000 },
        pagination: { defaultPageSize: 100, param: "pagina" },
        modules,
        totalEndpoints: endpoints.length,
        documentation: "https://developer.bling.com.br/referencia",
        oauthGuide: "https://developer.bling.com.br/bling-api",
      });
    }
  );

  server.registerTool(
    "bling_get_tool_manifest",
    {
      title: "Manifesto SHA-256 das tools Bling",
      description:
        "Retorna o manifesto canônico com hashes SHA-256 e classificação de segurança das tools MCP registradas no servidor.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => toolResult({ server: "bling-mcp-server", tools: getBlingToolManifest(server) })
  );
}

export function getBlingToolManifest(server?: McpServer): ToolManifestEntry[] {
  let targetServer = server;
  if (!targetServer || !serverToolRecords.has(targetServer)) {
    targetServer = new McpServer({ name: "bling-mcp-server", version: "1.0.0" });
    attachToolManifestCollector(targetServer);
    registerApiTools(targetServer);
    registerDocsTools(targetServer);
    registerDomainTools(targetServer);
  }
  const records = serverToolRecords.get(targetServer)!;
  return [...records.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((item) => ({
      ...item,
      sha256: createHash("sha256").update(JSON.stringify(item), "utf8").digest("hex"),
    }));
}
