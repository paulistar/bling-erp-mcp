# Contribuindo com bling-erp-mcp

Obrigado pelo interesse em contribuir com o `bling-erp-mcp`.

## Ambiente de Desenvolvimento

```bash
npm install
npm run typecheck
npm test
npm run build
```

## Diretrizes

1. Adicione ou atualize testes unitarios em `tests/` para qualquer nova funcionalidade.
2. Nunca versione arquivos `.env`, `BLING_CLIENT_SECRET`, `BLING_ACCESS_TOKEN`, `BLING_REFRESH_TOKEN` ou dados reais de clientes.
3. Garanta que `npm run typecheck`, `npm test` e `npm run build` passem antes de abrir um Pull Request.
