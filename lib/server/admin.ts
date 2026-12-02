/**
 * Server-only admin verification — shared by all /api/admin routes.
 * Never import this from client components.
 */
import { NextRequest } from "next/server";

const SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? "https://lboanbhltmblyyefzvzr.supabase.co";

// Public anon key — already shipped in the client bundle; used only as the
// apikey header when asking Supabase Auth to validate a user token.
const SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imxib2FuYmhsdG1ibHl5ZWZ6dnpyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI1NzcxMjUsImV4cCI6MjEwODE1MzEyNX0.jFWIlj53celmxym2JFP1lrjw3H_Ez7wONFoo_I5LUKE";

export const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? "munyamuzvidziwa19@gmail.com").toLowerCase();

interface AuthUser {
  id: string;
  email: string;
}

/**
 * Validate a Supabase access token against Supabase Auth itself — no local
 * JWT secret required, so admin APIs keep working even when
 * SUPABASE_JWT_SECRET isn't configured. Returns the auth user or null.
 */
async function authUserFromToken(token: string): Promise<AuthUser | null> {
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const u = (await res.json()) as { id?: string; email?: string };
    return typeof u?.id === "string" ? { id: u.id, email: (u.email ?? "").toLowerCase() } : null;
  } catch {
    return null;
  }
}

/** Profile role lookup for a verified auth user id. */
async function profileRole(
  uid: string,
  serviceKey: string
): Promise<{ role: string; email: string } | null> {
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(uid)}&select=role,email`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` }, cache: "no-store" }
    );
    const rows = await res.json();
    const row = rows?.[0];
    if (!row) return null;
    return {
      role: typeof row.role === "string" ? row.role : "",
      email: typeof row.email === "string" ? row.email.toLowerCase() : "",
    };
  } catch {
    return null;
  }
}

/**
 * Returns true when the request comes from an admin — a Supabase user whose
 * profile role is 'admin'/'super_admin' (or the founder email). The Bearer
 * token is verified by Supabase Auth; client-supplied identity headers are
 * NEVER trusted (x-admin-email was a full auth bypass — removed).
 */
export async function isAdminRequest(req: NextRequest, serviceKey: string): Promise<boolean> {
  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!token) return false;
  const user = await authUserFromToken(token);
  if (!user) return false;
  const profile = await profileRole(user.id, serviceKey);
  if (!profile) return false;
  return profile.role === "admin" || profile.role === "super_admin" || profile.email === ADMIN_EMAIL || user.email === ADMIN_EMAIL;
}

/**
 * Super-admin gate for /api/super-admin/* routes. True only for the founder:
 * profile role 'super_admin' or the founder ADMIN_EMAIL identity.
 */
export async function isSuperAdminRequest(req: NextRequest, serviceKey: string): Promise<boolean> {
  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!token) return false;
  const user = await authUserFromToken(token);
  if (!user) return false;
  const profile = await profileRole(user.id, serviceKey);
  if (!profile) return false;
  return profile.role === "super_admin" || profile.email === ADMIN_EMAIL || user.email === ADMIN_EMAIL;
}
