import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BLING_API_BASE, BLING_OAUTH_TOKEN_URL } from "../constants.js";

const FETCH_TIMEOUT_MS = 20_000;
const MAX_OAUTH_STATES = 100;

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
let inFlightRefresh: Promise<TokenState> | null = null;

function loadTokensFromDisk(): TokenState | null {
  const tokenFile = process.env.BLING_TOKEN_FILE?.trim();
  if (!tokenFile || !existsSync(tokenFile)) return null;
  try {
    const raw = JSON.parse(readFileSync(tokenFile, "utf8")) as Partial<TokenState>;
    if (typeof raw.accessToken === "string" && raw.accessToken) {
      return {
        accessToken: raw.accessToken,
        refreshToken: typeof raw.refreshToken === "string" ? raw.refreshToken : "",
        expiresAt: typeof raw.expiresAt === "number" ? raw.expiresAt : undefined,
      };
    }
  } catch {
    // Ignore corrupted token file and fall back to env
  }
  return null;
}

function persistTokensToDisk(state: TokenState): void {
  const tokenFile = process.env.BLING_TOKEN_FILE?.trim();
  if (!tokenFile) return;
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  const tmpFile = `${tokenFile}.tmp`;
  writeFileSync(tmpFile, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(tmpFile, 0o600);
  }
  renameSync(tmpFile, tokenFile);
}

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
    tokenState = loadTokensFromDisk() ?? loadTokensFromEnv();
  }
  return tokenState;
}

export function resetTokenStateForTests(): void {
  tokenState = null;
  inFlightRefresh = null;
}

export function updateTokens(accessToken: string, refreshToken: string, expiresIn?: number): void {
  tokenState = {
    accessToken,
    refreshToken,
    expiresAt:
      typeof expiresIn === "number" && Number.isFinite(expiresIn)
        ? Date.now() + expiresIn * 1000
        : undefined,
  };
  process.env.BLING_ACCESS_TOKEN = accessToken;
  if (refreshToken) {
    process.env.BLING_REFRESH_TOKEN = refreshToken;
  }
  persistTokensToDisk(tokenState);
}

async function parseOAuthTokenJson(
  response: Response,
  contextLabel: string
): Promise<{
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}> {
  const text = await response.text();
  try {
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new Error(
      `Resposta inválida de ${contextLabel} (HTTP ${response.status}): ${text.slice(0, 500)}`
    );
  }
}

async function performRefreshAccessToken(): Promise<TokenState> {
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
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  const json = await parseOAuthTokenJson(response, "OAuth refresh");

  if (!response.ok || !json.access_token) {
    throw new Error(
      json.error_description ?? json.error ?? `Falha ao renovar token (HTTP ${response.status})`
    );
  }

  updateTokens(json.access_token, json.refresh_token ?? state.refreshToken, json.expires_in);
  return tokenState!;
}

export async function refreshAccessToken(): Promise<TokenState> {
  if (!inFlightRefresh) {
    inFlightRefresh = performRefreshAccessToken().finally(() => {
      inFlightRefresh = null;
    });
  }
  return inFlightRefresh;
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

export function normalizePath(path: string): string {
  if (!path || typeof path !== "string") {
    throw new Error("Caminho inválido: informe um path não vazio.");
  }
  if (
    path.includes("..") ||
    path.includes("\\") ||
    path.includes("?") ||
    path.includes("#") ||
    /%(?:2e|2f|5c)/i.test(path) ||
    /[\s\x00-\x1f\x7f]/.test(path)
  ) {
    throw new Error("Caminho inválido: '..', '\\', '?', '#', espaços e caracteres de controle não são permitidos.");
  }
  const cleaned = path.startsWith("/") ? path : `/${path}`;
  if (cleaned === "/Api/v3") {
    return "/";
  }
  if (cleaned.startsWith("/Api/v3/")) {
    return cleaned.slice("/Api/v3".length);
  }
  return cleaned;
}

export async function blingRequest<T = BlingApiResponse>(
  options: BlingRequestOptions
): Promise<T> {
  const accessToken = await ensureAccessToken();
  const normalizedPath = normalizePath(options.path);
  const urlObj = new URL(`${BLING_API_BASE}${normalizedPath}${buildQueryString(options.query)}`);
  if (urlObj.origin !== "https://api.bling.com.br" || !urlObj.pathname.startsWith("/Api/v3/")) {
    throw new Error(`Path fora da raiz permitida /Api/v3/: ${urlObj.pathname}`);
  }
  const url = urlObj.toString();

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "enable-jwt": "1",
  };

  const init: RequestInit = {
    method: options.method,
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  };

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
  while (pendingOAuthStates.size >= MAX_OAUTH_STATES) {
    const oldestKey = pendingOAuthStates.keys().next().value;
    if (oldestKey === undefined) break;
    pendingOAuthStates.delete(oldestKey);
  }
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
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  const json = await parseOAuthTokenJson(response, "OAuth token exchange");

  if (!response.ok || !json.access_token) {
    throw new Error(
      json.error_description ?? json.error ?? `Falha ao trocar código (HTTP ${response.status})`
    );
  }

  updateTokens(json.access_token, json.refresh_token ?? "", json.expires_in);
  return tokenState!;
}
