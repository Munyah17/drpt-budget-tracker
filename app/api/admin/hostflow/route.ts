import { NextRequest, NextResponse } from "next/server";
import { isAdminRequest } from "@/lib/server/admin";
import { rateLimited, clientIp } from "@/lib/server/rateLimit";

export const runtime = "nodejs";

const PACKAGE_NAME = "Hostflow Unified Package";
const PACKAGE_CENTS = 10000; // $100 one-time — NOT a subscription

/**
 * POST /api/admin/hostflow { email?, name? }
 *
 * Admin-only: creates a Stripe Checkout Session (payment mode, one-off) for
 * the Hostflow Unified Package and returns the hosted URL to send to the
 * customer. The webhook records it under purpose=hostflow_package and never
 * touches WellSpend subscription state.
 */
export async function POST(req: NextRequest) {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) return NextResponse.json({ error: "Not configured" }, { status: 500 });
  if (!(await isAdminRequest(req, serviceKey))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (rateLimited(`hostflow-checkout:${clientIp(req)}`, 30, 60 * 60 * 1000)) {
    return NextResponse.json({ error: "Too many requests — try again later" }, { status: 429 });
  }

  const secret = process.env.STRIPE_SECRET_KEY;
  if (!secret) {
    return NextResponse.json({ error: "Stripe is not configured" }, { status: 500 });
  }

  const { email, name } = await req.json().catch(() => ({}));
  const customerEmail = typeof email === "string" ? email.trim() : "";
  if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
    return NextResponse.json({ error: "Invalid customer email" }, { status: 400 });
  }
  const customerName = typeof name === "string" ? name.trim().slice(0, 120) : "";

  const origin = req.nextUrl.origin;
  const body = new URLSearchParams({
    mode: "payment",
    success_url: `${origin}/admin/hostflow?paid=1`,
    cancel_url: `${origin}/admin/hostflow`,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(PACKAGE_CENTS),
    "line_items[0][price_data][product_data][name]": PACKAGE_NAME,
    "line_items[0][price_data][product_data][description]":
      "Hostflow Unified Package — one-time payment",
    "metadata[purpose]": "hostflow_package",
    "metadata[product]": PACKAGE_NAME,
    "metadata[customer_email]": customerEmail,
    "metadata[customer_name]": customerName,
    "payment_method_types[0]": "card",
  });
  if (customerEmail) body.set("customer_email", customerEmail);

  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const data = await res.json();

  if (!res.ok) {
    const stripeErr = data?.error as { message?: string; code?: string } | undefined;
    console.error("Hostflow checkout error:", stripeErr?.message ?? "Unknown", stripeErr?.code ?? "");
    return NextResponse.json(
      { error: "Could not create payment link", code: stripeErr?.code ?? "stripe_error" },
      { status: 502 }
    );
  }
  return NextResponse.json({ url: data.url, id: data.id });
}
