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
import { attachToolManifestCollector, registerApiTools, registerDocsTools } from "./tools/index.js";

const SERVER_NAME = "bling-mcp-server";
const SERVER_VERSION = "1.0.0";
const MAX_SESSIONS = 100;
const SESSION_IDLE_TTL_MS = 30 * 60_000;
const SESSION_SWEEP_INTERVAL_MS = 60_000;

interface SessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastSeenAt: number;
}

const sessions = new Map<string, SessionEntry>();

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of sessions.entries()) {
    if (now - entry.lastSeenAt > SESSION_IDLE_TTL_MS) {
      sessions.delete(id);
      void entry.transport.close().catch(() => {});
    }
  }
}, SESSION_SWEEP_INTERVAL_MS).unref();

function getSessionId(req: Request): string | undefined {
  const header = req.headers["mcp-session-id"];
  return Array.isArray(header) ? header[0] : header;
}

function createServer(): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  attachToolManifestCollector(server);
  registerApiTools(server);
  registerDocsTools(server);
  registerDomainTools(server);

  return server;
}

async function evictOldestSessionIfNeeded(): Promise<void> {
  while (sessions.size >= MAX_SESSIONS) {
    let oldestId: string | undefined;
    let oldestTime = Infinity;
    for (const [id, entry] of sessions.entries()) {
      if (entry.lastSeenAt < oldestTime) {
        oldestTime = entry.lastSeenAt;
        oldestId = id;
      }
    }
    if (!oldestId) break;
    const evicted = sessions.get(oldestId);
    sessions.delete(oldestId);
    if (evicted) {
      await evicted.transport.close().catch(() => {});
    }
  }
}

async function handleMcpPost(req: Request, res: Response): Promise<void> {
  const sessionId = getSessionId(req);
  let entry: SessionEntry | undefined;

  if (sessionId) {
    entry = sessions.get(sessionId);
    if (!entry) {
      res.status(404).json({
        jsonrpc: "2.0",
        error: {
          code: -32001,
          message: "Session not found",
        },
        id: null,
      });
      return;
    }
    entry.lastSeenAt = Date.now();
  } else if (isInitializeRequest(req.body)) {
    await evictOldestSessionIfNeeded();
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableDnsRebindingProtection: false,
      onsessioninitialized: (id) => {
        sessions.set(id, entry!);
      },
    });

    entry = { server, transport, lastSeenAt: Date.now() };

    transport.onclose = () => {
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

  await entry.transport.handleRequest(req, res, req.body);
}

async function handleMcpStream(req: Request, res: Response): Promise<void> {
  const sessionId = getSessionId(req);

  if (!sessionId) {
    res.status(400).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Bad Request: sessão MCP ausente",
      },
      id: null,
    });
    return;
  }

  const entry = sessions.get(sessionId);
  if (!entry) {
    res.status(404).json({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message: "Session not found",
      },
      id: null,
    });
    return;
  }

  entry.lastSeenAt = Date.now();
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
      res.status(400).send("<h1>Estado OAuth inválido</h1><p>Inicie a autorização novamente via bling_get_oauth_url.</p>");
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

  const port = parseInt(process.env.PORT ?? "8080", 10);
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
