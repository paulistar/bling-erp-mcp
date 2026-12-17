# bling-erp-mcp

Servidor MCP (Model Context Protocol) em TypeScript para integracao completa com a **API Bling v3** (ERP brasileiro para e-commerce, varejo e servicos). Combina tools de dominio tipadas (produtos, contatos, pedidos de venda, estoques, depositos e categorias), execucao generica de qualquer endpoint v3, catalogo local de documentacao da API e fluxo OAuth 2.0 com renovacao automatica de tokens.

## Arquitetura

```mermaid
flowchart LR
    Client["Cliente MCP (Claude, IDE, Agente)"] -->|stdio ou HTTP/SSE /mcp| Server["bling-erp-mcp (McpServer)"]
    Server --> Domain["Tools de Dominio (Produtos, Pedidos, Contatos, Estoque)"]
    Server --> Generic["Tool Generica (bling_api_request) + Catalogo de Endpoints"]
    Domain --> Auth["Bling Client + OAuth2 Auto-Refresh (401 retry)"]
    Generic --> Auth
    Auth -->|Bearer JWT + enable-jwt| Bling["API Bling v3 (api.bling.com.br/Api/v3)"]
```

## Recursos Principais

- **Tools de Dominio Prontas**: `bling_list_produtos`, `bling_get_produto`, `bling_list_contatos`, `bling_get_contato`, `bling_list_pedidos_vendas`, `bling_get_pedido_venda`, `bling_get_estoque_saldos`, `bling_list_depositos` e `bling_list_categorias_produtos`.
- **Execucao Universal + Documentacao**: Consulte endpoints documentados localmente (`src/data/endpoints.json`) e execute qualquer rota da API Bling v3.
- **OAuth 2.0 com Auto-Refresh**: Suporte a `getOAuthAuthorizeUrl`, callback `/oauth/callback`, troca de codigo por token e renovacao automatica em respostas `401`.
- **Transporte Duplo**: Rode localmente via `stdio` ou em servidor remoto via HTTP/SSE (`/mcp` e `/health`).
- **Tratamento de Erros e Limites**: Mensagens orientadas a acao para `401` (token expirado), `429` (rate limit de 3 req/s e 120.000 req/dia) e truncamento seguro de respostas extensas.

## Inicio Rapido

### Local (`stdio`)

```bash
npm install
npm run build
TRANSPORT=stdio BLING_ACCESS_TOKEN=seu_token node dist/index.js
```

### Remoto (HTTP / Docker)

```bash
docker build -t bling-erp-mcp .
docker run -p 80:80 \
  -e BLING_CLIENT_ID=seu_client_id \
  -e BLING_CLIENT_SECRET=seu_client_secret \
  -e BLING_REDIRECT_URI=https://bling-mcp.example.com/oauth/callback \
  bling-erp-mcp
```

## Testes, Typecheck e Build

```bash
npm run typecheck
npm test
npm run build
```

## Licenca

MIT. Veja [LICENSE](LICENSE).

---

## English Overview

`bling-erp-mcp` is a TypeScript Model Context Protocol (MCP) server for the **Bling ERP v3 API**, widely used across Brazilian e-commerce and retail operations. It provides typed domain tools (products, contacts, sales orders, stock balances, warehouses, and categories), a generic Bling v3 request runner backed by a local endpoint catalog, OAuth 2.0 authorization with automatic token refresh on HTTP 401, and dual transport support (`stdio` and HTTP/SSE).
