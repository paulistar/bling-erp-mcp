import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { blingRequest } from "../services/bling-client.js";
import { toolError, toolResult } from "../services/format.js";

const PaginationSchema = {
  pagina: z.number().int().min(1).default(1).describe("Número da página"),
  limite: z.number().int().min(1).max(100).default(100).describe("Registros por página (máx 100)"),
};

export function registerDomainTools(server: McpServer): void {
  server.registerTool(
    "bling_list_produtos",
    {
      title: "Listar produtos Bling",
      description: "Lista produtos com filtros opcionais por critério, categoria e datas.",
      inputSchema: {
        ...PaginationSchema,
        criterio: z.string().optional().describe("Busca por nome, código ou descrição"),
        idCategoria: z.number().int().optional().describe("Filtrar por ID de categoria"),
        tipo: z.enum(["T", "P", "S", "E", "V"]).optional().describe("T=Todos, P=Produto, S=Serviço, E=Composição, V=Variação"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params) => {
      try {
        const data = await blingRequest({ method: "GET", path: "/produtos", query: params });
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "bling_get_produto",
    {
      title: "Obter produto Bling",
      description: "Obtém detalhes de um produto pelo ID.",
      inputSchema: {
        id: z.number().int().describe("ID do produto no Bling"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ id }) => {
      try {
        const data = await blingRequest({ method: "GET", path: `/produtos/${id}` });
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "bling_list_contatos",
    {
      title: "Listar contatos Bling",
      description: "Lista clientes, fornecedores e outros contatos.",
      inputSchema: {
        ...PaginationSchema,
        criterio: z.string().optional().describe("Busca por nome, CPF/CNPJ, email ou telefone"),
        idTipoContato: z.number().int().optional().describe("Filtrar por tipo de contato"),
        numeroDocumento: z.string().optional().describe("CPF ou CNPJ"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params) => {
      try {
        const data = await blingRequest({ method: "GET", path: "/contatos", query: params });
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "bling_get_contato",
    {
      title: "Obter contato Bling",
      description: "Obtém detalhes de um contato pelo ID.",
      inputSchema: {
        id: z.number().int().describe("ID do contato"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ id }) => {
      try {
        const data = await blingRequest({ method: "GET", path: `/contatos/${id}` });
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "bling_list_pedidos_vendas",
    {
      title: "Listar pedidos de venda Bling",
      description: "Lista pedidos de venda com filtros por contato, datas e situação.",
      inputSchema: {
        ...PaginationSchema,
        idContato: z.number().int().optional().describe("Filtrar por ID do cliente"),
        dataInicial: z.string().optional().describe("Data inicial (YYYY-MM-DD)"),
        dataFinal: z.string().optional().describe("Data final (YYYY-MM-DD)"),
        numero: z.number().int().optional().describe("Número do pedido"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params) => {
      try {
        const data = await blingRequest({ method: "GET", path: "/pedidos/vendas", query: params });
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "bling_get_pedido_venda",
    {
      title: "Obter pedido de venda Bling",
      description: "Obtém detalhes de um pedido de venda pelo ID.",
      inputSchema: {
        id: z.number().int().describe("ID do pedido de venda"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ id }) => {
      try {
        const data = await blingRequest({ method: "GET", path: `/pedidos/vendas/${id}` });
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "bling_get_estoque_saldos",
    {
      title: "Consultar saldos de estoque Bling",
      description: "Consulta saldos de estoque por produto e depósito.",
      inputSchema: {
        ...PaginationSchema,
        idsProdutos: z.array(z.number().int()).optional().describe("IDs dos produtos"),
        codigos: z.array(z.string()).optional().describe("Códigos/SKUs dos produtos"),
        idDeposito: z.number().int().optional().describe("ID do depósito"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ idsProdutos, codigos, ...rest }) => {
      try {
        const query: Record<string, string | number | string[] | undefined> = { ...rest };
        if (idsProdutos?.length) query["idsProdutos[]"] = idsProdutos.map(String);
        if (codigos?.length) query["codigos[]"] = codigos;
        const data = await blingRequest({ method: "GET", path: "/estoques/saldos", query });
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "bling_list_depositos",
    {
      title: "Listar depósitos Bling",
      description: "Lista depósitos/almoxarifados cadastrados.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const data = await blingRequest({ method: "GET", path: "/depositos" });
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "bling_list_categorias_produtos",
    {
      title: "Listar categorias de produtos Bling",
      description: "Lista categorias de produtos.",
      inputSchema: {
        pagina: z.number().int().min(1).default(1),
        limite: z.number().int().min(1).max(100).default(100),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (params) => {
      try {
        const data = await blingRequest({ method: "GET", path: "/categorias/produtos", query: params });
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    }
  );
}
