"use client";

import { demoData } from "./demoData";
import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslations } from "next-intl";
import {
  ACCOUNTS,
  BILLS as INITIAL_BILLS,
  BUDGETS,
  INITIAL_EXPENSES,
  INITIAL_GOALS,
  INITIAL_INCOME,
} from "./data";
import { Account, Bill, Budget, ExpenseEntry, Goal, IncomeEntry, Transaction, UserProfile, UserRole, Currency } from "./types";
import { supabase } from "./supabase";
import { DEFAULT_CURRENCY, formatCurrency, setActiveCurrency } from "./format";
import { paidActive } from "./paid";
import { isUnpaidExpired } from "./unpaid";
import { clearSessionStamp, sessionStale, touchSession } from "./session";

export interface ToastItem {
  id: number;
  message: string;
  icon: string;
  leaving?: boolean;
}

interface AppDataContextValue {
  isAuthenticated: boolean;
  /** True once the initial session restore (localStorage + Supabase) has settled */
  authReady: boolean;
  user: UserProfile | null;
  /** True while browsing with the throwaway demo account — nothing is persisted */
  isDemo: boolean;
  login: (email: string, password: string, remember?: boolean) => Promise<{ success: boolean; role?: UserRole; error?: string }>;
  /** One-click demo sign-in for prospective customers — in-memory only */
  loginDemo: () => void;
  logout: () => void;

  theme: "light" | "dark";
  toggleTheme: () => void;

  month: string;
  setMonth: (m: string) => void;

  sidebarOpen: boolean;
  setSidebarOpen: (v: boolean) => void;

  toasts: ToastItem[];
  toast: (message: string, icon?: string) => void;

  currency: Currency;
  setCurrency: (c: Currency) => void;
  /** Format an amount in the active currency (user profile or selected) */
  fmt: (n: number) => string;

  /** Cloud-sync interval in minutes — how often data is pushed to the server */
  syncIntervalMin: number;
  setSyncIntervalMin: (m: number) => void;

  /** Corporate org settings (theme color, trial status) — only for corporate role */
  corporateSettings: {
    themeColor: string | null;
    trialActive: boolean;
    trialDaysLeft: number;
    plan: string;
    seats: number;
    status: string;
  } | null;
  /** Update corporate theme color */
  updateCorporateTheme: (color: string) => Promise<boolean>;

  accounts: Account[];
  addAccount: (account: Account) => void;
  updateUser: (patch: Partial<UserProfile>) => void;
  budgets: Budget[];
  updateBudget: (category: string, amount: number) => void;
  bills: Bill[];
  addBill: (bill: Omit<Bill, "id" | "status" | "daysLeft">) => void;
  markBillPaid: (id: number) => void;

  income: IncomeEntry[];
  addIncome: (entry: Omit<IncomeEntry, "id">) => void;
  updateIncome: (id: number, entry: Omit<IncomeEntry, "id">) => void;
  deleteIncome: (id: number) => void;

  expenses: ExpenseEntry[];
  addExpense: (entry: Omit<ExpenseEntry, "id">) => void;
  updateExpense: (id: number, entry: Omit<ExpenseEntry, "id">) => void;
  deleteExpense: (id: number) => void;

  goals: Goal[];
  addGoal: (goal: Omit<Goal, "id">) => void;
  updateGoal: (id: number, goal: Omit<Goal, "id">) => void;
  deleteGoal: (id: number) => void;

  totalIncome: number;
  totalExpenses: number;
  totalBalance: number;
  categorySpend: Record<string, number>;
  allTransactions: Transaction[];
}

const AppDataContext = createContext<AppDataContextValue | null>(null);

let toastSeq = 1;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "Remember me" persistence: remembered sessions live in localStorage and
 *  survive browser restarts; otherwise the profile/session sits in
 *  sessionStorage and ends when the tab closes. */
const USER_KEY = "drpatie-user";
const REMEMBER_KEY = "drpatie-remember";
const isRemembered = () =>
  typeof window !== "undefined" && localStorage.getItem(REMEMBER_KEY) === "1";

function persistUser(p: UserProfile) {
  const v = JSON.stringify(p);
  touchSession(); // any persisted activity renews the 3-day session window
  if (isRemembered()) {
    localStorage.setItem(USER_KEY, v);
    sessionStorage.removeItem(USER_KEY);
  } else {
    sessionStorage.setItem(USER_KEY, v);
    localStorage.removeItem(USER_KEY);
  }
}

/** Permanently delete the caller's own account (auth user + profile row). */
async function deleteOwnAccount(uid: string): Promise<boolean> {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await fetch(`/api/account/delete?uid=${encodeURIComponent(uid)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session?.access_token ?? ""}` },
    });
    return res.ok;
  } catch {
    return false;
  }
}

function storedUser(): string | null {
  if (typeof window === "undefined") return null;
  return (isRemembered() ? localStorage.getItem(USER_KEY) : null) ?? sessionStorage.getItem(USER_KEY);
}

function clearStoredUser() {
  if (typeof window === "undefined") return;
  localStorage.removeItem(USER_KEY);
  sessionStorage.removeItem(USER_KEY);
  localStorage.removeItem(REMEMBER_KEY);
  clearSessionStamp();
}

/** Profile used for the public "See Demo" walkthrough — regular user, paid, unsaved */
const DEMO_USER_PROFILE: UserProfile = {
  id: "demo-preview",
  email: "demo@wellspend.app",
  name: "Demo User",
  role: "user",
  currency: DEFAULT_CURRENCY,
  isPaid: true,
};

export function AppDataProvider({ children }: { children: ReactNode }) {
  const tAuth = useTranslations("Pages.components");
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [isDemo, setIsDemo] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [month, setMonth] = useState(() => new Date().toLocaleString("en-GB", { month: "long", year: "numeric" }));
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [currency, setCurrencyState] = useState<Currency>(DEFAULT_CURRENCY);
  const timers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const [syncIntervalMin, setSyncIntervalMinState] = useState(15);
  const [corporateSettings, setCorporateSettings] = useState<{
    themeColor: string | null;
    trialActive: boolean;
    trialDaysLeft: number;
    plan: string;
    seats: number;
    status: string;
  } | null>(null);
  const [accounts, setAccounts] = useState<Account[]>(ACCOUNTS);
  const [income, setIncome] = useState<IncomeEntry[]>(INITIAL_INCOME);
  const [expenses, setExpenses] = useState<ExpenseEntry[]>(INITIAL_EXPENSES);
  const [goals, setGoals] = useState<Goal[]>(INITIAL_GOALS);
  const [bills, setBills] = useState<Bill[]>(INITIAL_BILLS);
  const [budgets, setBudgets] = useState<Budget[]>(BUDGETS);

  useEffect(() => {
    const saved = localStorage.getItem("drpatie-theme");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time sync from browser storage on mount
    if (saved === "dark" || saved === "light") setTheme(saved);

    // Restore chosen display currency
    const savedCurrency = localStorage.getItem("drpatie-currency");
    if (savedCurrency) setCurrencyState(savedCurrency);

    // Restore cloud-sync interval preference
    const savedSync = parseInt(localStorage.getItem("drpatie-sync-interval") || "15", 10);
    if ([15, 30, 60, 360].includes(savedSync)) {
      setSyncIntervalMinState(savedSync);
    }

    // Sessions saved before "Remember me" existed are force-cleared once, so
    // nobody is silently auto-logged-in from a stale always-on token.
    const flag = localStorage.getItem(REMEMBER_KEY);
    if (flag !== "1" && flag !== "0") {
      void supabase.auth.signOut();
      clearStoredUser();
    }

    // Restore the persisted profile — but only while the session is fresh
    // (3-day sliding window) and, for real accounts, the Supabase session is
    // still valid. Stale or revoked sessions are dropped so the user simply
    // signs in again instead of wandering around as a ghost.
    const checkSession = async () => {
      try {
        const raw = storedUser();
        const profile = raw ? (JSON.parse(raw) as UserProfile) : null;

        // Freshness gate: sessions idle for more than 3 days are dropped.
        // (A missing stamp predates freshness tracking — it gets stamped
        // below once the session verifies, so nobody is logged out twice.)
        if (profile && sessionStale()) {
          clearStoredUser();
          setAuthReady(true);
          return;
        }

        // The Supabase session is the source of truth for real accounts —
        // it also covers fresh logins and engineer impersonation, where no
        // profile is stored yet.
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.user) {
          const { data: p } = await supabase
            .from('profiles')
            .select('*')
            .eq('id', session.user.id)
            .single();
          if (p) {
            // Unpaid accounts are temporary — once the grace window lapses
            // with no payment, discard the account instead of restoring it.
            const candidate = {
              isPaid: paidActive(p),
              paidUntil: p.paid_until ?? null,
              createdAt: p.created_at ?? undefined,
              platform: p.platform ?? undefined,
              paidOverride: p.paid_override ?? null,
            };
            if (isUnpaidExpired(candidate)) {
              await deleteOwnAccount(session.user.id);
              await supabase.auth.signOut();
              clearStoredUser();
              setAuthReady(true);
              return;
            }
            touchSession(); // verified open renews the 3-day window
            setUser({
              id: session.user.id,
              email: session.user.email!,
              name: p.name || 'User',
              role: p.role || 'user',
              currency: p.currency || DEFAULT_CURRENCY,
              isPaid: candidate.isPaid,
              paidUntil: candidate.paidUntil,
              country: p.country ?? undefined,
              createdAt: p.created_at ?? undefined,
            });
            setIsAuthenticated(true);
            setAuthReady(true);
            return;
          }
        }

        // No live Supabase session — only hardcoded demo/admin/corporate/
        // employee accounts may fall back to their local profile (they have
        // no auth session by design). Real accounts with a dead session are
        // signed out.
        if (profile && !UUID_RE.test(profile.id)) {
          touchSession();
          setUser(profile);
          setIsAuthenticated(true);
        } else if (profile) {
          clearStoredUser();
        }
      } catch (err) {
        console.error('Session check failed:', err);
        clearStoredUser();
      } finally {
        setAuthReady(true);
      }
    };
    checkSession();
  }, []);

  // Fetch corporate settings when user is corporate role
  useEffect(() => {
    if (!user || user.role !== "corporate") {
      setCorporateSettings(null);
      return;
    }

    const fetchCorporateSettings = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;
        const headers: Record<string, string> = {};
        if (token) headers["Authorization"] = `Bearer ${token}`;
        if (user.email === "hr@acme.com") headers["x-admin-email"] = "admin@drpatie.com";

        const res = await fetch(`/api/corporate/settings?uid=${encodeURIComponent(user.id)}`, { headers });
        if (res.ok) {
          const data = await res.json();
          setCorporateSettings({
            themeColor: data.theme_color ?? null,
            trialActive: data.trial_active ?? false,
            trialDaysLeft: data.trial_days_left ?? 0,
            plan: data.plan ?? "Growth",
            seats: data.seats ?? 25,
            status: data.status ?? "Onboarding",
          });
        }
      } catch (err) {
        console.error("Failed to fetch corporate settings:", err);
      }
    };

    fetchCorporateSettings();
  }, [user]);

  // Apply corporate theme color via CSS variables
  useEffect(() => {
    if (!corporateSettings?.themeColor) {
      // Reset to default rose theme
      document.documentElement.style.removeProperty("--rose-600");
      document.documentElement.style.removeProperty("--rose-500");
      document.documentElement.style.removeProperty("--rose-400");
      document.documentElement.style.removeProperty("--rose-300");
      document.documentElement.style.removeProperty("--rose-200");
      document.documentElement.style.removeProperty("--rose-100");
      document.documentElement.style.removeProperty("--rose-50");
      document.documentElement.style.removeProperty("--pink-100");
      document.documentElement.style.removeProperty("--pink-50");
      return;
    }

    // Convert hex to RGB for CSS variables
    const hex = corporateSettings.themeColor.replace("#", "");
    const r = parseInt(hex.substring(0, 2), 16);
    const g = parseInt(hex.substring(2, 4), 16);
    const b = parseInt(hex.substring(4, 6), 16);

    // Generate shade variations (simplified - just use the base color for all shades)
    const color = `rgb(${r}, ${g}, ${b})`;
    const colorLight = `rgb(${Math.min(r + 40, 255)}, ${Math.min(g + 40, 255)}, ${Math.min(b + 40, 255)})`;
    const colorDark = `rgb(${Math.max(r - 40, 0)}, ${Math.max(g - 40, 0)}, ${Math.max(b - 40, 0)})`;

    document.documentElement.style.setProperty("--rose-600", color);
    document.documentElement.style.setProperty("--rose-500", color);
    document.documentElement.style.setProperty("--rose-400", colorLight);
    document.documentElement.style.setProperty("--rose-300", colorLight);
    document.documentElement.style.setProperty("--rose-200", `rgba(${r}, ${g}, ${b}, 0.2)`);
    document.documentElement.style.setProperty("--rose-100", `rgba(${r}, ${g}, ${b}, 0.1)`);
    document.documentElement.style.setProperty("--rose-50", `rgba(${r}, ${g}, ${b}, 0.05)`);
    document.documentElement.style.setProperty("--pink-100", `rgba(${r}, ${g}, ${b}, 0.1)`);
    document.documentElement.style.setProperty("--pink-50", `rgba(${r}, ${g}, ${b}, 0.05)`);
  }, [corporateSettings?.themeColor]);

  // DB-truth sync: once booted, pull is_paid/role straight from the profiles
  // table (service-role endpoint) so a locally tampered drpatie-user can never
  // fake paid access. Runs once per mount; hardcoded demo/admin ids skip it.
  const dbSynced = useRef(false);
  useEffect(() => {
    if (dbSynced.current || !authReady || !isAuthenticated || !user) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(user.id)) return;
    dbSynced.current = true;
    const uid = user.id;
    supabase.auth.getSession()
      .then(({ data: { session } }) => {
        if (!session?.access_token) return null; // no live session → keep stored values
        return fetch(`/api/me?uid=${encodeURIComponent(uid)}`, {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
      })
      .then((r) => (r ? r.json() : null))
      .then((d: { paid?: boolean; paidUntil?: string | null; role?: UserRole; name?: string; currency?: string; error?: string } | null) => {
        if (!d || d.error) return; // server unreachable — keep stored values
        setUser((prev) => {
          if (!prev || prev.id !== uid) return prev;
          const next: UserProfile = {
            ...prev,
            isPaid: d.paid === true,
            paidUntil: d.paidUntil ?? prev.paidUntil,
            role: d.role ?? prev.role,
            name: d.name || prev.name,
            currency: (d.currency as UserProfile["currency"]) || prev.currency,
          };
          persistUser(next);
          return next;
        });
      })
      .catch(() => {});
  }, [authReady, isAuthenticated, user]);

  // ---- Cloud sync (paid, real accounts only — demo/admin ids aren't uuids) ----
  const hydrated = useRef(false); // pull completed → safe to push
  const syncing = useRef(false);
  const suppressPush = useRef(false); // skip the push echo after hydration
  const dataSynced = useRef(false); // initial pull ran this mount
  const userRef = useRef<UserProfile | null>(null);
  const tokenRef = useRef<string | null>(null);
  const snapRef = useRef({ accounts, income, expenses, goals, bills, budgets });

  useEffect(() => { userRef.current = user; }, [user]);

  const applySnapshot = useCallback((d: Record<string, unknown>) => {
    suppressPush.current = true;
    if (Array.isArray(d.accounts)) setAccounts(d.accounts as Account[]);
    if (Array.isArray(d.income)) setIncome(d.income as IncomeEntry[]);
    if (Array.isArray(d.expenses)) setExpenses(d.expenses as ExpenseEntry[]);
    if (Array.isArray(d.goals)) setGoals(d.goals as Goal[]);
    if (Array.isArray(d.bills)) setBills(d.bills as Bill[]);
    if (Array.isArray(d.budgets)) setBudgets(d.budgets as Budget[]);
  }, []);

  const pullNow = useCallback(async () => {
    const u = userRef.current;
    if (!u || syncing.current || !UUID_RE.test(u.id)) return;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      tokenRef.current = session.access_token;
      const res = await fetch(`/api/sync?uid=${encodeURIComponent(u.id)}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const d = await res.json();
      hydrated.current = true;
      if (d?.data && typeof d.data === "object") applySnapshot(d.data as Record<string, unknown>);
    } catch { /* offline — next interval retries */ }
  }, [applySnapshot]);

  const pushNow = useCallback(async () => {
    const u = userRef.current;
    if (!u || syncing.current || !hydrated.current || !UUID_RE.test(u.id)) return;
    syncing.current = true;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      tokenRef.current = session.access_token;
      await fetch(`/api/sync?uid=${encodeURIComponent(u.id)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ data: snapRef.current }),
      });
    } catch { /* offline — next interval retries */ }
    finally { syncing.current = false; }
  }, []);

  // Initial pull — once per mount, only for real paid users
  useEffect(() => {
    if (dataSynced.current || !authReady || !isAuthenticated || !user?.isPaid) return;
    if (!UUID_RE.test(user.id)) return;
    dataSynced.current = true;
    pullNow();
  }, [authReady, isAuthenticated, user, pullNow]);

  // Periodic failsafe — push if hydrated, otherwise retry the initial pull
  useEffect(() => {
    if (!authReady || !isAuthenticated || !user?.isPaid || !UUID_RE.test(user.id)) return;
    const t = setInterval(() => { (hydrated.current ? pushNow : pullNow)(); }, Math.max(1, syncIntervalMin) * 60_000);
    return () => clearInterval(t);
  }, [authReady, isAuthenticated, user?.isPaid, user?.id, syncIntervalMin, pushNow, pullNow]);

  // Keep the snapshot ref current; push 30s after the last edit
  useEffect(() => {
    snapRef.current = { accounts, income, expenses, goals, bills, budgets };
    if (suppressPush.current) { suppressPush.current = false; return; }
    const t = setTimeout(pushNow, 30_000);
    return () => clearTimeout(t);
  }, [accounts, income, expenses, goals, bills, budgets, pushNow]);

  // Flush on tab close — keepalive fetch survives page unload
  useEffect(() => {
    const flush = () => {
      const u = userRef.current;
      const tok = tokenRef.current;
      if (!u || !tok || !hydrated.current || !UUID_RE.test(u.id)) return;
      fetch(`/api/sync?uid=${encodeURIComponent(u.id)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ data: snapRef.current }),
        keepalive: true,
      }).catch(() => {});
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, []);

  const setSyncIntervalMin = useCallback((m: number) => {
    setSyncIntervalMinState(m);
    localStorage.setItem("drpatie-sync-interval", String(m));
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  // No explicit choice saved → mirror the device's light/dark preference.
  // toggleTheme writes drpatie-theme, which always wins over the OS setting.
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const saved = localStorage.getItem("drpatie-theme");
      if (saved === "dark" || saved === "light") return;
      setTheme(mq.matches ? "dark" : "light");
    };
    mq.addEventListener("change", apply);
    apply();
    return () => mq.removeEventListener("change", apply);
  }, []);

  // Keep module-level active currency in sync for the shorthand formatters
  useEffect(() => {
    setActiveCurrency(user?.currency || currency);
  }, [user?.currency, currency]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      localStorage.setItem("drpatie-theme", next);
      return next;
    });
  }, []);

  const toast = useCallback((message: string, icon = "check-circle") => {
    const id = toastSeq++;
    setToasts((prev) => [...prev, { id, message, icon }]);
    const leaveTimer = setTimeout(() => {
      setToasts((prev) => prev.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
      const removeTimer = setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
        timers.current.delete(id);
      }, 300);
      timers.current.set(id, removeTimer);
    }, 2800);
    timers.current.set(id, leaveTimer);
  }, []);

  useEffect(() => {
    const map = timers.current;
    return () => {
      map.forEach((t) => clearTimeout(t));
    };
  }, []);

  const addIncome = useCallback((entry: Omit<IncomeEntry, "id">) => {
    setIncome((prev) => [{ id: Date.now(), ...entry }, ...prev]);
  }, []);
  const updateIncome = useCallback((id: number, entry: Omit<IncomeEntry, "id">) => {
    setIncome((prev) => prev.map((i) => (i.id === id ? { id, ...entry } : i)));
  }, []);
  const deleteIncome = useCallback((id: number) => {
    setIncome((prev) => prev.filter((i) => i.id !== id));
  }, []);

  const addExpense = useCallback((entry: Omit<ExpenseEntry, "id">) => {
    setExpenses((prev) => [{ id: Date.now(), ...entry }, ...prev]);
  }, []);
  const updateExpense = useCallback((id: number, entry: Omit<ExpenseEntry, "id">) => {
    setExpenses((prev) => prev.map((e) => (e.id === id ? { id, ...entry } : e)));
  }, []);
  const deleteExpense = useCallback((id: number) => {
    setExpenses((prev) => prev.filter((e) => e.id !== id));
  }, []);

  const addGoal = useCallback((goal: Omit<Goal, "id">) => {
    setGoals((prev) => [...prev, { id: Date.now(), ...goal }]);
  }, []);
  const updateGoal = useCallback((id: number, goal: Omit<Goal, "id">) => {
    setGoals((prev) => prev.map((g) => (g.id === id ? { id, ...goal } : g)));
  }, []);
  const deleteGoal = useCallback((id: number) => {
    setGoals((prev) => prev.filter((g) => g.id !== id));
  }, []);

  const updateBudget = useCallback((category: string, amount: number) => {
    setBudgets((prev) => prev.map((b) => (b.category === category ? { ...b, budget: amount } : b)));
  }, []);

  const addAccount = useCallback((account: Account) => {
    setAccounts((prev) => [...prev, account]);
  }, []);

  const updateUser = useCallback((patch: Partial<UserProfile>) => {
    setUser((prev) => {
      if (!prev) return prev;
      const next = { ...prev, ...patch };
      // Demo sessions are never persisted
      if (next.id !== DEMO_USER_PROFILE.id) {
        persistUser(next);
      }
      return next;
    });
  }, []);

  const addBill = useCallback((bill: Omit<Bill, "id" | "status" | "daysLeft">) => {
    const daysLeft = Math.max(0, Math.ceil((new Date(bill.due).getTime() - Date.now()) / 86400000));
    setBills((prev) => [...prev, { id: Date.now(), status: "upcoming" as const, daysLeft, ...bill }]);
  }, []);

  const markBillPaid = useCallback((id: number) => {
    setBills((prev) => prev.map((b) => (b.id === id ? { ...b, status: "paid" as const, daysLeft: 0 } : b)));
  }, []);

  const totalIncome = useMemo(() => income.reduce((s, i) => s + i.amount, 0), [income]);
  const totalExpenses = useMemo(() => expenses.reduce((s, e) => s + e.amount, 0), [expenses]);
  // What the person actually has: opening balances plus everything earned minus everything spent.
  const totalBalance = useMemo(() => accounts.reduce((s, a) => s + a.balance, 0) + totalIncome - totalExpenses, [accounts, totalIncome, totalExpenses]);
  const categorySpend = useMemo(() => {
    const map: Record<string, number> = {};
    expenses.forEach((e) => {
      map[e.category] = (map[e.category] || 0) + e.amount;
    });
    return map;
  }, [expenses]);

  const allTransactions = useMemo<Transaction[]>(() => {
    const inc: Transaction[] = income.map((i) => ({
      id: "in" + i.id,
      name: i.source,
      category: i.category,
      date: i.date,
      amount: i.amount,
      type: "income",
      account: "Barclays Current",
    }));
    const exp: Transaction[] = expenses.map((e) => ({
      id: "ex" + e.id,
      name: e.merchant,
      category: e.category,
      date: e.date,
      amount: -e.amount,
      type: "expense",
      account: e.account,
    }));
    return [...inc, ...exp].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }, [income, expenses]);

  const login = useCallback(async (email: string, password: string, remember = true): Promise<{ success: boolean; role?: UserRole; error?: string }> => {
    try {
      // Record the choice BEFORE signing in — the Supabase storage adapter
      // routes the token to localStorage or sessionStorage off this flag.
      localStorage.setItem(REMEMBER_KEY, remember ? "1" : "0");

      // Drop any pre-existing session first — a stale session would otherwise
      // override this identity on the next refresh via checkSession().
      await supabase.auth.signOut();

      // For demo purposes, check hardcoded credentials first
      const ADMIN_EMAIL = "munyamuzvidziwa19@gmail.com";
      const ADMIN_PASSWORD = "***REMOVED***";
      const DEMO_EMAIL = "user@demo.com";
      const DEMO_PASSWORD = "***REMOVED***";
      const CORPORATE_EMAIL = "corp@demo.com";
      const CORPORATE_PASSWORD = "***REMOVED***";
      const EMPLOYEE_EMAIL = "employee@acme.com";
      const EMPLOYEE_PASSWORD = "***REMOVED***";

      if (email === EMPLOYEE_EMAIL && password === EMPLOYEE_PASSWORD) {
        // Employee accounts are issued by a corporate company — tied to an organisation
        const userProfile: UserProfile = {
          id: "emp-001",
          email: EMPLOYEE_EMAIL,
          name: "Emma Wilson",
          role: "employee",
          currency: DEFAULT_CURRENCY,
          isPaid: true,
          organisation: "Acme Corporation",
        };
        setUser(userProfile);
        setIsAuthenticated(true);
        persistUser(userProfile);
        return { success: true, role: "employee" };
      }

      if (email === CORPORATE_EMAIL && password === CORPORATE_PASSWORD) {
        const userProfile: UserProfile = {
          id: "corp-001",
          email: CORPORATE_EMAIL,
          name: "Corporate Admin",
          role: "corporate",
          currency: DEFAULT_CURRENCY,
          isPaid: true,
        };
        setUser(userProfile);
        setIsAuthenticated(true);
        persistUser(userProfile);
        return { success: true, role: "corporate" };
      }

      if (email === ADMIN_EMAIL && password === ADMIN_PASSWORD) {
        // Founder / super admin login — same admin console as admins.
        const userProfile: UserProfile = {
          id: "admin-001",
          email: ADMIN_EMAIL,
          name: "Munyah Griezmann",
          role: "super_admin",
          currency: DEFAULT_CURRENCY,
          isPaid: true,
        };
        setUser(userProfile);
        setIsAuthenticated(true);
        persistUser(userProfile);
        return { success: true, role: "super_admin" };
      }

      if (email === DEMO_EMAIL && password === DEMO_PASSWORD) {
        // Demo user login
        const userProfile: UserProfile = {
          id: "demo-001",
          email: DEMO_EMAIL,
          name: "Demo User",
          role: "user",
          currency: DEFAULT_CURRENCY,
          isPaid: true,
        };
        setUser(userProfile);
        setIsAuthenticated(true);
        persistUser(userProfile);
        return { success: true, role: "user" };
      }

      // Try Supabase auth for other users
      let { data, error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });

      // "Email not confirmed" — accounts created while confirmation is
      // required can never sign in. Confirm server-side, then retry once.
      if (error && /confirm/i.test(error.message)) {
        await fetch("/api/auth/confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email }),
        }).catch(() => null);
        ({ data, error } = await supabase.auth.signInWithPassword({ email, password }));
      }

      if (error) {
        console.error('Login error:', error);
        return { success: false, error: error.message };
      }

      if (data.user) {
        let { data: profile } = await supabase
          .from('profiles')
          .select('*')
          .eq('id', data.user.id)
          .single();

        // Older approvals/provisioning failures can leave an auth user with
        // no profiles row. Heal it once via the service route, then re-read
        // so role/paid state are correct instead of signing the user out.
        if (!profile) {
          await fetch("/api/auth/confirm", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              userId: data.user.id,
              email: data.user.email,
              name: typeof data.user.user_metadata?.name === "string" ? data.user.user_metadata.name : undefined,
            }),
          }).catch(() => null);
          ({ data: profile } = await supabase
            .from('profiles')
            .select('*')
            .eq('id', data.user.id)
            .single());
        }

        const userRole: UserRole = profile?.role || 'user';
        const isPaid = paidActive(profile);
        const paidUntil = profile?.paid_until ?? null;
        const createdAt = profile?.created_at ?? undefined;
        const platform = profile?.platform ?? undefined;

        // Unpaid accounts are temporary — once the grace window lapses with
        // no payment, discard the account instead of letting them in.
        if (isUnpaidExpired({ isPaid, paidUntil, createdAt, platform, paidOverride: profile?.paid_override ?? null })) {
          await deleteOwnAccount(data.user.id);
          await supabase.auth.signOut();
          clearStoredUser();
          return { success: false, error: tAuth("accountExpired") };
        }

        const userProfile: UserProfile = {
          id: data.user.id,
          email: data.user.email!,
          name: profile?.name || 'User',
          role: userRole,
          currency: profile?.currency || DEFAULT_CURRENCY,
          isPaid,
          paidUntil,
          country: profile?.country ?? undefined,
          createdAt,
        };
        setUser(userProfile);
        setIsAuthenticated(true);
        persistUser(userProfile);
        return { success: true, role: userRole };
      }

      return { success: false, error: tAuth("signInFailed") };
    } catch (error) {
      console.error('Login error:', error);
      return { success: false, error: error instanceof Error ? error.message : tAuth("signInFailed") };
    }
  }, [tAuth]);

  const setCurrency = useCallback((c: Currency) => {
    setCurrencyState(c);
    localStorage.setItem("drpatie-currency", c);
    setUser((prev) => (prev ? { ...prev, currency: c } : prev));
  }, []);

  const fmt = useCallback(
    (n: number) => formatCurrency(n, user?.currency || currency),
    [user?.currency, currency]
  );

  const loginDemo = useCallback(() => {
    // In-memory only: no Supabase session, no localStorage — refresh/logout ends it
    setIsDemo(true);
    const demo = demoData();
    setIncome(demo.income);
    setExpenses(demo.expenses);
    setGoals(demo.goals);
    setBills(demo.bills);
    setBudgets(demo.budgets);
    setUser(DEMO_USER_PROFILE);
    setIsAuthenticated(true);
    setAuthReady(true);
  }, []);

  const logout = useCallback(async () => {
    if (!isDemo) await supabase.auth.signOut();
    if (isDemo) {
      // Sample data must never leak into the next real session.
      setIncome(INITIAL_INCOME);
      setExpenses(INITIAL_EXPENSES);
      setGoals(INITIAL_GOALS);
      setBills(INITIAL_BILLS);
      setBudgets(BUDGETS);
    }
    setUser(null);
    setIsAuthenticated(false);
    setIsDemo(false);
    clearStoredUser();
    // Reset sync state so the next login re-pulls its own snapshot
    hydrated.current = false;
    dataSynced.current = false;
    tokenRef.current = null;
  }, [isDemo]);

  const updateCorporateTheme = useCallback(async (color: string): Promise<boolean> => {
    if (!user || user.role !== "corporate") return false;

    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (token) headers["Authorization"] = `Bearer ${token}`;
      if (user.email === "hr@acme.com") headers["x-admin-email"] = "admin@drpatie.com";

      const res = await fetch("/api/corporate/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ uid: user.id, theme_color: color }),
      });

      if (res.ok) {
        setCorporateSettings((prev) => prev ? { ...prev, themeColor: color || null } : null);
        return true;
      }
      return false;
    } catch (err) {
      console.error("Failed to update corporate theme:", err);
      return false;
    }
  }, [user]);

  const value: AppDataContextValue = {
    isAuthenticated,
    authReady,
    user,
    isDemo,
    login,
    loginDemo,
    logout,
    theme,
    toggleTheme,
    month,
    setMonth,
    sidebarOpen,
    setSidebarOpen,
    toasts,
    toast,
    currency,
    setCurrency,
    fmt,
    syncIntervalMin,
    setSyncIntervalMin,
    corporateSettings,
    updateCorporateTheme,
    accounts,
    addAccount,
    updateUser,
    budgets,
    updateBudget,
    bills,
    addBill,
    markBillPaid,
    income,
    addIncome,
    updateIncome,
    deleteIncome,
    expenses,
    addExpense,
    updateExpense,
    deleteExpense,
    goals,
    addGoal,
    updateGoal,
    deleteGoal,
    totalIncome,
    totalExpenses,
    totalBalance,
    categorySpend,
    allTransactions,
  };

  return <AppDataContext.Provider value={value}>{children}</AppDataContext.Provider>;
}

export function useAppData() {
  const ctx = useContext(AppDataContext);
  if (!ctx) throw new Error("useAppData must be used within AppDataProvider");
  return ctx;
}
