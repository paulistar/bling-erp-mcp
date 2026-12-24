import { createHash, timingSafeEqual } from "node:crypto";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function isAuthorizedHttpRequest(
  authHeader: string | undefined,
  expectedToken: string | undefined
): boolean {
  if (!expectedToken || !authHeader) {
    return false;
  }
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) {
    return false;
  }
  const providedDigest = createHash("sha256").update(authHeader.slice(prefix.length), "utf8").digest();
  const expectedDigest = createHash("sha256").update(expectedToken, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}
