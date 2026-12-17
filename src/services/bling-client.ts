import { BLING_API_BASE, BLING_OAUTH_TOKEN_URL } from "../constants.js";

export interface BlingApiResponse {
  data?: unknown;
  error?: {
    type?: string;
    message?: string;
    description?: string;
    fields?: Array<{ field: string; message: string }>;
  };
}

export interface TokenState {
  accessToken: string;
  refreshToken: string;
  expiresAt?: number;
}

let tokenState: TokenState | null = null;

function loadTokensFromEnv(): TokenState | null {
  const accessToken = process.env.BLING_ACCESS_TOKEN;
  const refreshToken = process.env.BLING_REFRESH_TOKEN;
  if (!accessToken) return null;
  return {
    accessToken,
    refreshToken: refreshToken ?? "",
  };
}

export function getTokenState(): TokenState | null {
  if (!tokenState) {
    tokenState = loadTokensFromEnv();
  }
  return tokenState;
}

export function updateTokens(accessToken: string, refreshToken: string, expiresIn?: number): void {
  tokenState = {
    accessToken,
    refreshToken,
    expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : undefined,
  };
  process.env.BLING_ACCESS_TOKEN = accessToken;
  if (refreshToken) {
    process.env.BLING_REFRESH_TOKEN = refreshToken;
  }
}

export async function refreshAccessToken(): Promise<TokenState> {
  const state = getTokenState();
  const clientId = process.env.BLING_CLIENT_ID;
  const clientSecret = process.env.BLING_CLIENT_SECRET;

  if (!state?.refreshToken) {
    throw new Error(
      "Refresh token não configurado. Defina BLING_REFRESH_TOKEN ou renove manualmente via OAuth."
    );
  }
  if (!clientId || !clientSecret) {
    throw new Error(
      "Credenciais OAuth não configuradas. Defina BLING_CLIENT_ID e BLING_CLIENT_SECRET."
    );
  }

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: state.refreshToken,
  });

  const response = await fetch(BLING_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "enable-jwt": "1",
    },
    body: body.toString(),
  });

  const json = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!response.ok || !json.access_token) {
    throw new Error(
      json.error_description ?? json.error ?? `Falha ao renovar token (HTTP ${response.status})`
    );
  }

  updateTokens(json.access_token, json.refresh_token ?? state.refreshToken, json.expires_in);
  return tokenState!;
}

async function ensureAccessToken(): Promise<string> {
  const state = getTokenState();
  if (!state?.accessToken) {
    throw new Error(
      "Token de acesso não configurado. Defina BLING_ACCESS_TOKEN nas variáveis de ambiente. " +
        "Obtenha o token via OAuth2 em https://developer.bling.com.br/bling-api"
    );
  }

  if (state.expiresAt && Date.now() >= state.expiresAt - 60_000) {
    await refreshAccessToken();
    return getTokenState()!.accessToken;
  }

  return state.accessToken;
}

export interface BlingRequestOptions {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | string[] | undefined>;
  body?: unknown;
  retryOnUnauthorized?: boolean;
}

function buildQueryString(query?: BlingRequestOptions["query"]): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        params.append(key, String(item));
      }
    } else {
      params.set(key, String(value));
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function normalizePath(path: string): string {
  const cleaned = path.startsWith("/") ? path : `/${path}`;
  if (cleaned.startsWith("/Api/v3")) {
    return cleaned.replace("/Api/v3", "");
  }
  return cleaned;
}

export async function blingRequest<T = BlingApiResponse>(
  options: BlingRequestOptions
): Promise<T> {
  const accessToken = await ensureAccessToken();
  const normalizedPath = normalizePath(options.path);
  const url = `${BLING_API_BASE}${normalizedPath}${buildQueryString(options.query)}`;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "enable-jwt": "1",
  };

  const init: RequestInit = { method: options.method, headers };

  if (options.body !== undefined && options.method !== "GET") {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }

  const response = await fetch(url, init);
  const text = await response.text();

  let parsed: T;
  try {
    parsed = text ? (JSON.parse(text) as T) : ({} as T);
  } catch {
    throw new Error(`Resposta inválida da API Bling (HTTP ${response.status}): ${text.slice(0, 500)}`);
  }

  if (response.status === 401 && options.retryOnUnauthorized !== false) {
    await refreshAccessToken();
    return blingRequest({ ...options, retryOnUnauthorized: false });
  }

  if (!response.ok) {
    const err = parsed as BlingApiResponse;
    const msg =
      err.error?.description ??
      err.error?.message ??
      `Erro HTTP ${response.status} em ${options.method} ${normalizedPath}`;
    const fields = err.error?.fields?.map((f) => `${f.field}: ${f.message}`).join("; ");
    throw new Error(fields ? `${msg} - ${fields}` : msg);
  }

  return parsed;
}

export function getAuthStatus(): {
  authenticated: boolean;
  hasRefreshToken: boolean;
  hasClientCredentials: boolean;
  tokenExpiresAt?: string;
} {
  const state = getTokenState();
  return {
    authenticated: Boolean(state?.accessToken),
    hasRefreshToken: Boolean(state?.refreshToken),
    hasClientCredentials: Boolean(process.env.BLING_CLIENT_ID && process.env.BLING_CLIENT_SECRET),
    tokenExpiresAt: state?.expiresAt ? new Date(state.expiresAt).toISOString() : undefined,
  };
}

const OAUTH_STATE_TTL_MS = 10 * 60_000;
const pendingOAuthStates = new Map<string, number>();

function pruneExpiredOAuthStates(now: number): void {
  for (const [key, expiresAt] of pendingOAuthStates.entries()) {
    if (expiresAt <= now) {
      pendingOAuthStates.delete(key);
    }
  }
}

export function consumeOAuthState(state: string | undefined): boolean {
  if (!state) return false;
  const now = Date.now();
  pruneExpiredOAuthStates(now);
  const expiresAt = pendingOAuthStates.get(state);
  if (!expiresAt || expiresAt <= now) {
    pendingOAuthStates.delete(state);
    return false;
  }
  pendingOAuthStates.delete(state);
  return true;
}

export function getOAuthAuthorizeUrl(): string {
  const clientId = process.env.BLING_CLIENT_ID;
  const redirectUri = process.env.BLING_REDIRECT_URI ?? "https://bling-mcp.example.com/oauth/callback";
  if (!clientId) {
    throw new Error("BLING_CLIENT_ID não configurado");
  }
  const state = crypto.randomUUID();
  const now = Date.now();
  pruneExpiredOAuthStates(now);
  pendingOAuthStates.set(state, now + OAUTH_STATE_TTL_MS);

  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
  });
  return `https://www.bling.com.br/Api/v3/oauth/authorize?${params.toString()}`;
}

export async function exchangeAuthorizationCode(code: string): Promise<TokenState> {
  const clientId = process.env.BLING_CLIENT_ID;
  const clientSecret = process.env.BLING_CLIENT_SECRET;
  const redirectUri = process.env.BLING_REDIRECT_URI ?? "https://bling-mcp.example.com/oauth/callback";

  if (!clientId || !clientSecret) {
    throw new Error("BLING_CLIENT_ID e BLING_CLIENT_SECRET são obrigatórios");
  }

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
  });

  const response = await fetch(BLING_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "enable-jwt": "1",
    },
    body: body.toString(),
  });

  const json = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!response.ok || !json.access_token) {
    throw new Error(
      json.error_description ?? json.error ?? `Falha ao trocar código (HTTP ${response.status})`
    );
  }

  updateTokens(json.access_token, json.refresh_token ?? "", json.expires_in);
  return tokenState!;
}
