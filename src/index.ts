#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import cors from "cors";
import express, { type Request, type Response } from "express";
import { consumeOAuthState, exchangeAuthorizationCode } from "./services/bling-client.js";
import { escapeHtml, isAuthorizedHttpRequest } from "./services/http-security.js";
import { registerDomainTools } from "./tools/domain.js";
import { registerApiTools, registerDocsTools } from "./tools/index.js";

const SERVER_NAME = "bling-mcp-server";
const SERVER_VERSION = "1.0.0";
const SSE_KEEPALIVE_MS = 25_000;

interface SessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  heartbeat?: ReturnType<typeof setInterval>;
}

const sessions = new Map<string, SessionEntry>();

function getSessionId(req: Request): string | undefined {
  const header = req.headers["mcp-session-id"];
  return Array.isArray(header) ? header[0] : header;
}

function createServer(): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  registerApiTools(server);
  registerDocsTools(server);
  registerDomainTools(server);

  return server;
}

function startSseKeepalive(entry: SessionEntry): void {
  if (entry.heartbeat) return;

  entry.heartbeat = setInterval(() => {
    try {
      const internal = (
        entry.transport as unknown as {
          _webStandardTransport?: {
            _streamMapping?: Map<string, { controller?: ReadableStreamDefaultController; encoder?: InstanceType<typeof TextEncoder> }>;
          };
        }
      )._webStandardTransport;

      const stream = internal?._streamMapping?.get("_GET_stream");
      if (stream?.controller && stream?.encoder) {
        stream.controller.enqueue(stream.encoder.encode(": keepalive\n\n"));
      }
    } catch {
      // stream pode não estar aberto ainda
    }
  }, SSE_KEEPALIVE_MS);
}

function stopSseKeepalive(entry: SessionEntry): void {
  if (!entry.heartbeat) return;
  clearInterval(entry.heartbeat);
  entry.heartbeat = undefined;
}

async function handleMcpPost(req: Request, res: Response): Promise<void> {
  const sessionId = getSessionId(req);
  let entry: SessionEntry | undefined;

  if (sessionId && sessions.has(sessionId)) {
    entry = sessions.get(sessionId);
  } else if (!sessionId && isInitializeRequest(req.body)) {
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableDnsRebindingProtection: false,
      onsessioninitialized: (id) => {
        sessions.set(id, entry!);
        startSseKeepalive(entry!);
      },
    });

    entry = { server, transport };

    transport.onclose = () => {
      stopSseKeepalive(entry!);
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
      }
    };

    await server.connect(transport);
  } else {
    res.status(400).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Bad Request: sessão MCP inválida ou ausente",
      },
      id: null,
    });
    return;
  }

  await entry!.transport.handleRequest(req, res, req.body);
}

async function handleMcpStream(req: Request, res: Response): Promise<void> {
  const sessionId = getSessionId(req);

  if (!sessionId || !sessions.has(sessionId)) {
    res.status(400).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Bad Request: sessão MCP inválida ou ausente",
      },
      id: null,
    });
    return;
  }

  const entry = sessions.get(sessionId)!;
  entry.transport.closeStandaloneSSEStream();
  await entry.transport.handleRequest(req, res);
}

async function runStdio(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`${SERVER_NAME} v${SERVER_VERSION} (stdio)`);
}

async function runHttp(): Promise<void> {
  const app = express();
  const allowedOrigins = process.env.CORS_ORIGIN?.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  app.use(cors(allowedOrigins?.length ? { origin: allowedOrigins } : { origin: false }));
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      service: SERVER_NAME,
      version: SERVER_VERSION,
      sessions: sessions.size,
    });
  });

  app.get("/oauth/callback", async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code : undefined;
    const state = typeof req.query.state === "string" ? req.query.state : undefined;
    const error = typeof req.query.error === "string" ? req.query.error : undefined;

    if (error) {
      res.status(400).send(`<h1>Erro OAuth</h1><p>${escapeHtml(error)}</p>`);
      return;
    }

    if (!consumeOAuthState(state)) {
      res.status(400).send("<h1>Estado OAuth inválido</h1><p>Inicie a autorização novamente via bling_get_auth_url.</p>");
      return;
    }

    if (!code) {
      res.status(400).send("<h1>Código não recebido</h1><p>Autorize o app no Bling primeiro.</p>");
      return;
    }

    try {
      const tokens = await exchangeAuthorizationCode(code);
      const expiresText = tokens.expiresAt
        ? escapeHtml(new Date(tokens.expiresAt).toISOString())
        : "N/A";
      res.send(`<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>MCP Bling - Autorizado</title>
<style>body{font-family:system-ui;max-width:720px;margin:40px auto;padding:0 20px}
.box{background:#f9f9f9;border:1px solid #ddd;padding:16px;border-radius:8px;margin:12px 0}</style></head>
<body>
<h1>Autorização concluída!</h1>
<div class="box">
  <p>Os tokens OAuth foram recebidos e ativados com segurança na sessão do servidor.</p>
  <p>Expiração estimada do access token: <code>${expiresText}</code></p>
</div>
<p>Você já pode fechar esta janela e usar o MCP Bling no seu cliente.</p>
</body></html>`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).send(`<h1>Erro ao trocar código</h1><p>${escapeHtml(msg)}</p>`);
    }
  });

  app.use("/mcp", (req, res, next) => {
    if (process.env.MCP_ALLOW_INSECURE_HTTP === "true") {
      next();
      return;
    }
    if (!isAuthorizedHttpRequest(req.headers.authorization, process.env.MCP_AUTH_TOKEN)) {
      res.status(401).json({ error: "Unauthorized: configure MCP_AUTH_TOKEN and send Authorization: Bearer <token>" });
      return;
    }
    next();
  });

  app.post("/mcp", handleMcpPost);
  app.get("/mcp", handleMcpStream);
  app.delete("/mcp", handleMcpStream);

  const port = parseInt(process.env.PORT ?? "80", 10);
  app.listen(port, "0.0.0.0", () => {
    console.error(`${SERVER_NAME} v${SERVER_VERSION} HTTP em :${port}/mcp (SSE com sessões)`);
  });
}

const transport = process.env.TRANSPORT ?? "http";

if (transport === "stdio") {
  runStdio().catch((error) => {
    console.error("Erro fatal:", error);
    process.exit(1);
  });
} else {
  runHttp().catch((error) => {
    console.error("Erro fatal:", error);
    process.exit(1);
  });
}
