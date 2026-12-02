import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { applyPayment, recordPayment, stripeSessionUserId } from "@/lib/server/payments";
import { notifyAdmin, sendUserEmail } from "@/lib/server/notify";
import { sbGet, sbPatch, sbUpsert } from "@/lib/server/supabaseAdmin";
import { APP_URL } from "@/lib/server/appUrl";
import { BRAND, detailTable, highlightBox } from "@/lib/server/emailTemplate";

/**
 * POST /api/webhooks/stripe — Stripe sends checkout.session.completed here.
 * We verify the Stripe-Signature HMAC ourselves (no SDK), then mark the
 * profile is_paid via the service-role helper.
 */

const TOLERANCE_SEC = 300; // reject events older than 5 min (replay protection)

function verifySignature(rawBody: string, header: string, secret: string): boolean {
  // header format: t=1700000000,v1=abc123...,v1=...
  const parts = new Map<string, string>();
  for (const kv of header.split(",")) {
    const i = kv.indexOf("=");
    if (i > 0) parts.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
  }
  const t = parts.get("t");
  const v1 = parts.get("v1");
  if (!t || !v1) return false;

  const ts = parseInt(t, 10);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > TOLERANCE_SEC) return false;

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${t}.${rawBody}`)
    .digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(v1);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function stripeGet(secret: string, path: string): Promise<Record<string, unknown> | null> {
  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    headers: { Authorization: `Bearer ${secret}` },
    cache: "no-store",
  });
  if (!res.ok) return null;
  return res.json();
}

async function stripePost(
  secret: string,
  path: string,
  params: Record<string, string>
): Promise<Record<string, unknown> | null> {
  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params),
  });
  if (!res.ok) return null;
  return res.json();
}

/**
 * Email the customer that a payment failed and how to fix it. Deduped per
 * provider reference (checkout session / invoice id) via a `failed` row in
 * the payments ledger — Stripe Smart Retries fire invoice.payment_failed
 * several times per invoice, and the user must not get spammed.
 * Returns true only when this call was the first failure for the reference.
 */
async function notifyPaymentFailure(opts: {
  reference: string;
  userId?: string;
  userEmail: string;
  amount?: number | null;
  currency?: string;
  kind: "checkout" | "renewal";
  /** Stripe billing-portal URL when we could mint one (card update). */
  portalUrl?: string | null;
  paidUntil?: string | null;
}): Promise<boolean> {
  if (!opts.reference || !opts.userEmail) return false;

  const seen = await sbGet<{ id: number }>(
    "payments",
    `provider=eq.stripe&reference=eq.${encodeURIComponent(opts.reference)}&status=eq.failed&select=id&limit=1`
  );
  if (seen.length > 0) return false;

  await recordPayment({
    provider: "stripe",
    userId: opts.userId,
    userEmail: opts.userEmail,
    method: "card",
    amount: opts.amount ?? null,
    currency: opts.currency ?? "usd",
    reference: opts.reference,
    status: "failed",
    meta: { kind: opts.kind },
  });

  const amountLine =
    opts.amount != null ? `${(opts.currency ?? "usd").toUpperCase()} ${opts.amount.toFixed(2)}` : "—";
  const until = opts.paidUntil ? new Date(opts.paidUntil).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }) : "";
  const isRenewal = opts.kind === "renewal";

  await sendUserEmail({
    to: opts.userEmail,
    subject: isRenewal
      ? "Your WellSpend renewal didn't go through"
      : "Your WellSpend payment didn't complete",
    heading: isRenewal ? "Renewal payment failed" : "Payment didn't complete",
    emoji: "⚠️",
    badge: "Payment",
    badgeColor: BRAND.red,
    bodyHtml:
      `<p>Hi, we tried to process your ${isRenewal ? "monthly renewal" : "payment"} but the card was declined.</p>` +
      detailTable([
        ["Amount", amountLine],
        ["Reference", opts.reference],
        ...(until ? [["Access continues until", until] as [string, string]] : []),
      ]) +
      highlightBox(
        isRenewal
          ? "No action is needed if this was a temporary issue — we'll retry automatically. To avoid any interruption, update your card now."
          : "No money was taken. Head back to WellSpend and try again — a different card or mobile-money method often works.",
        BRAND.amber
      ),
    cta: {
      label: isRenewal ? "Update payment method" : "Try payment again",
      url: opts.portalUrl || `${APP_URL}/payment`,
    },
  });
  return true;
}

export async function POST(req: NextRequest) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "Webhook not configured" }, { status: 500 });
  }

  const rawBody = await req.text();
  const sigHeader = req.headers.get("stripe-signature") ?? "";
  if (!verifySignature(rawBody, sigHeader, secret)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let event: { type?: string; data?: { object?: Record<string, unknown> } };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }

  // Checkout Session paid (card + async methods) or invoice paid — mark unlock
  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    const session = event.data?.object ?? {};
    const meta = (session.metadata as Record<string, string> | undefined) ?? {};
    const paidStatus = session.payment_status as string | undefined;
    const paid = paidStatus === "paid" || event.type === "checkout.session.async_payment_succeeded";

    // Hostflow one-off package sale — handled FIRST, before any user
    // resolution: it has no WellSpend account, so it must never touch
    // subscription/paid state or depend on profile lookups.
    if (meta.purpose === "hostflow_package") {
      console.log("[webhook] hostflow_package event:", event.type, "paid:", paid, "session:", session.id);
      if (paid) {
        const customer = session.customer_details as Record<string, string> | undefined;
        const customerEmail =
          customer?.email ?? (session.customer_email as string) ?? meta.customer_email ?? "";
        const customerName = customer?.name ?? meta.customer_name ?? "";
        const amount = typeof session.amount_total === "number" ? session.amount_total / 100 : 100;
        await recordPayment({
          userEmail: customerEmail,
          provider: "stripe",
          method: "card",
          amount,
          currency: (session.currency as string) ?? "usd",
          reference: String(session.id ?? ""),
          status: "paid",
          meta: { product: "Hostflow Unified Package", customer_name: customerName },
        });
        await notifyAdmin("payment_success", {
          email: customerEmail,
          name: customerName,
          method: "stripe",
          detail: `Hostflow Unified Package — session ${session.id ?? ""}`,
        });
        // Customer-facing receipt — same "notify everyone" rule as WellSpend
        // payments. Stripe also sends its own receipt; this is the branded one.
        if (customerEmail) {
          await sendUserEmail({
            to: customerEmail,
            subject: "Payment received — Hostflow Unified Package",
            heading: "Payment confirmed",
            emoji: "✅",
            badge: "Payment",
            badgeColor: BRAND.green,
            bodyHtml:
              `<p>Hi${customerName ? ` ${customerName.replace(/[<>&]/g, "")}` : ""}, thank you — ` +
              `your payment for the <strong>Hostflow Unified Package</strong> was received.</p>` +
              detailTable([
                ["Amount", `$${amount.toFixed(2)} ${(session.currency as string ?? "usd").toUpperCase()}`],
                ["Product", "Hostflow Unified Package"],
                ["Reference", String(session.id ?? "")],
              ]) +
              highlightBox("Keep your Stripe receipt — it contains your payment reference."),
          });
        }
      }
      return NextResponse.json({ received: true }, { status: 200 });
    }

    // Identity comes from the session itself (reference id → metadata → payer
    // email for pay-first signup); the email fallback covers accounts created
    // after checkout. Only resolve for paid sessions to avoid needless lookups.
    const uid = paid ? await stripeSessionUserId(session) : "";

    // Per-bank unlock (free-tier users) — records the entitlement WITHOUT
    // marking the whole profile paid.
    if (meta.purpose === "banking_unlock") {
      if (uid && meta.institution_id && paid) {
        await sbUpsert(
          "banking_unlocks",
          [{
            user_key: uid,
            institution_id: meta.institution_id,
            amount_cents: Number(session.amount_total) || 0,
            currency: String(session.currency ?? "usd"),
            provider: "stripe",
            session_id: String(session.id ?? ""),
          }],
          "user_key,institution_id"
        );
        const customer = session.customer_details as Record<string, string> | undefined;
        await notifyAdmin("payment_success", {
          email: customer?.email ?? (session.customer_email as string) ?? "",
          name: customer?.name ?? "",
          method: "stripe",
          detail: `banking unlock ${meta.institution_id} — session ${session.id ?? ""}`,
        });
      }
      return NextResponse.json({ received: true }, { status: 200 });
    }

    if (uid && paid) {
      const customer = session.customer_details as Record<string, string> | undefined;
      // applyPayment dedupes on provider+reference — a replayed or duplicated
      // webhook can't extend paid_until twice for the same session.
      await applyPayment({
        userId: uid,
        userEmail: customer?.email ?? (session.customer_email as string) ?? "",
        provider: "stripe",
        method: "card",
        amount: typeof session.amount_total === "number" ? session.amount_total / 100 : null,
        currency: (session.currency as string) ?? "usd",
        reference: String(session.id ?? ""),
        meta: { subscription: String(session.subscription ?? "") },
      });
      await notifyAdmin("payment_success", {
        email: customer?.email ?? (session.customer_email as string) ?? "",
        name: customer?.name ?? "",
        method: "stripe",
        detail: `session ${session.id ?? ""}`,
      });
    }
  }

  if (event.type === "checkout.session.async_payment_failed") {
    const session = event.data?.object ?? {};
    const customer = session.customer_details as Record<string, string> | undefined;
    const email = customer?.email ?? (session.customer_email as string) ?? "";
    const sessionId = String(session.id ?? "");
    await notifyAdmin("payment_failed", {
      email,
      name: customer?.name ?? "",
      method: "stripe",
      detail: `async payment failed — session ${sessionId}`,
    });
    // Tell the customer too — the checkout session is dead, they must retry.
    await notifyPaymentFailure({
      reference: sessionId,
      userEmail: email,
      amount: typeof session.amount_total === "number" ? session.amount_total / 100 : null,
      currency: (session.currency as string) ?? "usd",
      kind: "checkout",
    });
  }

  const stripeSecret = process.env.STRIPE_SECRET_KEY;

  // Subscription renewals — the first invoice is already handled by
  // checkout.session.completed, so skip subscription_create to avoid extending
  // paid_until twice for the same month.
  if (event.type === "invoice.paid") {
    const invoice = event.data?.object ?? {};
    const billingReason = String(invoice.billing_reason ?? "");
    if (billingReason !== "subscription_create") {
      const parent = invoice.parent as Record<string, unknown> | undefined;
      const subDetails = parent?.subscription_details as Record<string, unknown> | undefined;
      const subId = String(invoice.subscription ?? subDetails?.subscription ?? "");
      let meta: Record<string, string> = {};
      if (subId && stripeSecret) {
        const sub = await stripeGet(stripeSecret, `/subscriptions/${encodeURIComponent(subId)}`);
        meta = (sub?.metadata as Record<string, string> | undefined) ?? {};
      }
      const uid = meta.user_id ?? "";
      if (uid) {
        await applyPayment({
          userId: uid,
          userEmail: meta.email ?? "",
          provider: "stripe",
          method: "card",
          amount: typeof invoice.amount_paid === "number" ? invoice.amount_paid / 100 : null,
          currency: String(invoice.currency ?? "usd"),
          reference: String(invoice.id ?? ""),
          meta: { subscription: subId, billing_reason: billingReason },
        });
        await notifyAdmin("payment_success", {
          email: meta.email ?? "",
          name: "",
          method: "stripe",
          detail: `renewal invoice ${invoice.id ?? ""}`,
        });
        // Customer-facing renewal receipt — Stripe's invoice email isn't
        // guaranteed, so send the branded confirmation ourselves.
        const amountPaid = typeof invoice.amount_paid === "number" ? invoice.amount_paid / 100 : null;
        if (meta.email) {
          await sendUserEmail({
            to: meta.email,
            subject: "Your WellSpend renewal is confirmed",
            heading: "Renewal payment received",
            emoji: "✅",
            badge: "Receipt",
            badgeColor: BRAND.green,
            bodyHtml:
              `<p>Your monthly WellSpend renewal went through — your subscription ` +
              `is active for another month.</p>` +
              detailTable([
                ["Amount", amountPaid != null ? `${String(invoice.currency ?? "usd").toUpperCase()} ${amountPaid.toFixed(2)}` : "—"],
                ["Invoice", String(invoice.id ?? "")],
              ]) +
              highlightBox("Manage or update your card any time from the billing portal link in Stripe's emails."),
            cta: { label: "Open WellSpend", url: `${APP_URL}/dashboard` },
          });
        }
      }
    }
  }

  if (event.type === "invoice.payment_failed") {
    const invoice = event.data?.object ?? {};
    const invoiceId = String(invoice.id ?? "");

    // First-invoice failures are already covered by the checkout.session
    // events (async_payment_failed / completed) — don't double-email.
    if (String(invoice.billing_reason ?? "") === "subscription_create") {
      return NextResponse.json({ received: true }, { status: 200 });
    }

    // Resolve the subscription for customer identity + a portal link.
    const parent = invoice.parent as Record<string, unknown> | undefined;
    const subDetails = parent?.subscription_details as Record<string, unknown> | undefined;
    const subId = String(invoice.subscription ?? subDetails?.subscription ?? "");
    let meta: Record<string, string> = {};
    let customerId = "";
    if (subId && stripeSecret) {
      const sub = await stripeGet(stripeSecret, `/subscriptions/${encodeURIComponent(subId)}`);
      meta = (sub?.metadata as Record<string, string> | undefined) ?? {};
      customerId = String(sub?.customer ?? "");
    }
    // Older subscriptions may lack metadata.email — fall back to the
    // Stripe customer's own email so the user still gets notified.
    let userEmail = meta.email ?? "";
    if (!userEmail && customerId && stripeSecret) {
      const cust = await stripeGet(stripeSecret, `/customers/${encodeURIComponent(customerId)}`);
      userEmail = String(cust?.email ?? "");
    }
    const uid = meta.user_id ?? "";

    await notifyAdmin("payment_failed", {
      email: userEmail,
      name: "",
      method: "stripe",
      detail: `subscription invoice failed — ${invoiceId}`,
    });

    // Access runway for the email — paid_until from the profile.
    let paidUntil: string | null = null;
    if (uid) {
      const rows = await sbGet<{ paid_until: string | null }>(
        "profiles",
        `id=eq.${encodeURIComponent(uid)}&select=paid_until&limit=1`
      );
      paidUntil = rows[0]?.paid_until ?? null;
    }

    // Stripe billing portal = one click to update the card. Fall back to
    // our payment page when the portal can't be minted.
    let portalUrl: string | null = null;
    if (customerId && stripeSecret) {
      const portal = await stripePost(stripeSecret, "/billing_portal/sessions", {
        customer: customerId,
        return_url: `${APP_URL}/dashboard`,
      });
      portalUrl = portal?.url ? String(portal.url) : null;
    }

    await notifyPaymentFailure({
      reference: invoiceId,
      userId: uid || undefined,
      userEmail,
      amount: typeof invoice.amount_due === "number" ? invoice.amount_due / 100 : null,
      currency: String(invoice.currency ?? "usd"),
      kind: "renewal",
      portalUrl,
      paidUntil,
    });
  }

  if (event.type === "customer.subscription.deleted") {
    const sub = event.data?.object ?? {};
    const meta = (sub.metadata as Record<string, string> | undefined) ?? {};
    const uid = meta.user_id ?? "";
    if (uid) {
      const rows = await sbGet<{ paid_until: string | null }>(
        "profiles",
        `id=eq.${encodeURIComponent(uid)}&select=paid_until&limit=1`
      );
      const until = rows[0]?.paid_until ? new Date(rows[0].paid_until).getTime() : 0;
      // Let any prepaid time run out naturally; only clear the paid flag once
      // the subscription has actually ended.
      if (!(until > Date.now())) {
        await sbPatch("profiles", `id=eq.${encodeURIComponent(uid)}`, { is_paid: false });
      }
      await notifyAdmin("payment_failed", {
        email: meta.email ?? "",
        name: "",
        method: "stripe",
        detail: `subscription canceled — ${sub.id ?? ""}`,
      });
    }
  }

  // Stripe expects a 2xx quickly — heavy work is already done above
  return NextResponse.json({ received: true }, { status: 200 });
}

// Webhooks need the raw body — Next route handlers already give us that via req.text()
export const runtime = "nodejs";
