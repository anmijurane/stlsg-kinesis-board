import "server-only";
import { cookies } from "next/headers";
import { CLIENT_ID, CLIENT_SECRET, OAUTH_SERVER } from "./auth";

export async function getUserName(): Promise<string> {
  const token = (await cookies()).get("t")?.value;
  if (!token || !OAUTH_SERVER) return "Usuario";
  try {
    const response = await fetch(`${OAUTH_SERVER}/oauth/introspect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, client_id: CLIENT_ID, client_secret: CLIENT_SECRET }),
      cache: "no-store",
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return "Usuario";
    const profile: unknown = await response.json();
    if (profile && typeof profile === "object" && "active" in profile && profile.active === true && "name" in profile && typeof profile.name === "string" && profile.name.trim()) {
      return profile.name.trim();
    }
  } catch { /* Keep the board usable if the identity provider is unavailable. */ }
  return "Usuario";
}
