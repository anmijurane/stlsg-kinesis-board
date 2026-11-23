"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";

export async function logout() {
  const store = await cookies();
  for (const name of ["t", "oauth_state", "oauth_code_verifier"]) store.delete(name);
  // The existing callback scopes the refresh cookie to /auth/token.
  store.set("refresh_token", "", { path: "/auth/token", maxAge: 0, httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" });
  redirect("/");
}
