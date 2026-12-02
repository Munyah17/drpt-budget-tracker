"use client";

import { FormEvent, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useAppData } from "@/lib/AppDataContext";
import { adminHeaders } from "@/lib/adminClient";
import Icon from "@/components/Icon";

/**
 * Hostflow Unified Package — $100 one-time Stripe Checkout link generator.
 * Admin-only: creates a payment-mode session and hands back the hosted URL
 * to send to the customer. Payment state is recorded by the Stripe webhook
 * under purpose=hostflow_package (never touches WellSpend subscriptions).
 */
export default function AdminHostflowPage() {
  const t = useTranslations("Pages.adm_hostflow");
  const { user, toast, authReady } = useAppData();
  const router = useRouter();
  const searchParams = useSearchParams();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";

  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [link, setLink] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (authReady && user && !isAdmin) router.replace("/admin");
  }, [authReady, user, isAdmin, router]);

  useEffect(() => {
    if (searchParams.get("paid") === "1") {
      toast(t("toastPaid"), "check-circle");
      router.replace("/admin/hostflow");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  async function generate(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    setLink("");
    try {
      const res = await fetch("/api/admin/hostflow", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(await adminHeaders(user?.email)) },
        body: JSON.stringify({ email: email.trim() || undefined, name: name.trim() || undefined }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.url) {
        setError(data?.error || `HTTP ${res.status}`);
        return;
      }
      setLink(data.url);
    } catch {
      setError(t("toastError"));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable */
    }
  }

  if (!isAdmin) return null;

  return (
    <>
      <div className="card-head" style={{ marginBottom: 20 }}>
        <div>
          <h2 className="section-title">{t("title")}</h2>
          <p className="section-sub">{t("subtitle")}</p>
        </div>
      </div>

      <div className="glass-card card-pad" style={{ maxWidth: 560, marginBottom: 20 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 14, marginBottom: 18 }}>
          <div className="merchant-ic"><Icon name="globe" size={20} /></div>
          <div>
            <div style={{ fontWeight: 800, fontSize: 16 }}>{t("packageName")}</div>
            <div style={{ fontSize: 13, color: "var(--ink-500)" }}>{t("packageDesc")}</div>
          </div>
          <span className="badge badge-green" style={{ marginLeft: "auto", fontSize: 14, fontWeight: 800 }}>$100</span>
        </div>

        <form onSubmit={generate}>
          <div className="field">
            <label>{t("customerEmail")}</label>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={t("emailPh")} />
          </div>
          <div className="field">
            <label>{t("customerName")}</label>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("namePh")} />
          </div>
          {error && <p style={{ color: "var(--red)", fontSize: 12.5, margin: "0 0 10px" }}>{error}</p>}
          <button className="btn btn-primary" type="submit" disabled={busy} style={{ width: "100%" }}>
            {busy ? t("generating") : t("generate")}
          </button>
        </form>
      </div>

      {link && (
        <div className="glass-card card-pad" style={{ maxWidth: 560 }}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 10 }}>{t("linkReady")}</div>
          <div style={{ display: "flex", gap: 8 }}>
            <input readOnly value={link} onFocus={(e) => e.target.select()} style={{ flex: 1, fontSize: 12 }} />
            <button className="btn btn-ghost btn-sm" onClick={copy} type="button">
              <Icon name={copied ? "check-circle" : "clipboard-check"} size={14} /> {copied ? t("copied") : t("copy")}
            </button>
            <a className="btn btn-primary btn-sm" href={link} target="_blank" rel="noreferrer">
              {t("open")} <Icon name="arrow-up-right" size={13} />
            </a>
          </div>
          <p style={{ fontSize: 12, color: "var(--ink-500)", marginTop: 10 }}>{t("linkHint")}</p>
        </div>
      )}
    </>
  );
}
