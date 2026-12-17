import { CHARACTER_LIMIT } from "../constants.js";

export function formatResponse(data: unknown, truncated = false, message?: string): string {
  const json = JSON.stringify(data, null, 2);
  if (json.length <= CHARACTER_LIMIT) {
    return truncated && message ? `${message}\n\n${json}` : json;
  }

  const truncatedJson = json.slice(0, CHARACTER_LIMIT);
  return (
    (message ? `${message}\n\n` : "") +
    truncatedJson +
    `\n\n... [Resposta truncada em ${CHARACTER_LIMIT} caracteres. Use filtros ou paginação para reduzir o volume.]`
  );
}

export function handleToolError(error: unknown): string {
  if (error instanceof Error) {
    if (error.message.includes("401") || error.message.includes("token")) {
      return (
        `Erro de autenticação: ${error.message}\n\n` +
        "Sugestões:\n" +
        "1. Verifique se BLING_ACCESS_TOKEN está válido\n" +
        "2. Use bling_refresh_token para renovar\n" +
        "3. Reautorize o app em https://developer.bling.com.br/aplicativos"
      );
    }
    if (error.message.includes("429")) {
      return (
        `Limite de requisições excedido: ${error.message}\n\n` +
        "A API Bling permite até 3 req/s e 120.000 req/dia. Aguarde e tente novamente."
      );
    }
    return `Erro: ${error.message}`;
  }
  return `Erro inesperado: ${String(error)}`;
}

export function toolResult(data: unknown, text?: string) {
  const output = typeof data === "object" && data !== null ? data : { result: data };
  const textContent = text ?? formatResponse(output);
  return {
    content: [{ type: "text" as const, text: textContent }],
    structuredContent: output as Record<string, unknown>,
  };
}

export function toolError(error: unknown) {
  return {
    content: [{ type: "text" as const, text: handleToolError(error) }],
    isError: true,
  };
}
