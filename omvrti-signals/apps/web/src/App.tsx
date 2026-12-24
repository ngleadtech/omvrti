import { App as NativeApp } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, API_URL, setToken, signedIn, oauthReturn } from "./api";
import { inTeams, openFromTeams } from "./teams";
import { callCapture, canReadCalls, sendRecentCalls } from "./calls";

type Signal = { id: string; name: string; category: string; available: boolean; provider?: string; status: string };
type Item = {
  id: string;
  signal: string;
  occurred_at: string;
  starts_at: string | null;
  title: string;
  snippet: string;
  has_body: boolean;
};

// After a provider sign-in the browser returns with the result in the address's #fragment.
// Keep it until the user is signed in, and take it out of the address bar.
const returned = new URLSearchParams(location.hash.slice(1));
if (returned.has("oauth")) {
  oauthReturn.set(returned.toString());
  history.replaceState(null, "", location.pathname);
}

// In the phone app, sign-in happens in the phone's browser and returns through this link.
const APP_LINK = "ai.omvrti.signals://oauth?";

async function finishSignIn(): Promise<string> {
  const saved = oauthReturn.get();
  if (!saved) return "";
  oauthReturn.set(null);
  const result = new URLSearchParams(saved);
  const code = result.get("error");
  if (code) return `The account was not connected (${code.replace(/[^a-z_]/gi, "").slice(0, 40)}).`;
  try {
    const { warning } = await api(`/oauth/${result.get("oauth")}/complete`, {
      code: result.get("code"),
      state: result.get("state"),
    });
    return warning ?? "";
  } catch (e) {
    return (e as Error).message;
  }
}

export function App() {
  const [user, setUser] = useState(signedIn());
  return user ? <Home onSignOut={() => (setToken(null), setUser(false))} /> : <Auth onDone={() => setUser(true)} />;
}

function Auth({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const { token } = await api(`/auth/${mode}`, {
        email: form.get("email"),
        password: form.get("password"),
      });
      setToken(token);
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <main>
      <h1>Omvrti Signals</h1>
      <form onSubmit={submit} className="card">
        <label>
          Email
          <input name="email" type="email" autoComplete="email" required />
        </label>
        <label>
          Password (10 characters or more)
          <input name="password" type="password" minLength={10} required
            autoComplete={mode === "login" ? "current-password" : "new-password"} />
        </label>
        {oauthReturn.get() && <p>Sign in to finish connecting your account.</p>}
        {error && <p className="error">{error}</p>}
        <button>{mode === "login" ? "Sign in" : "Create account"}</button>
      </form>
      <button className="link" onClick={() => (setMode(mode === "login" ? "register" : "login"), setError(""))}>
        {mode === "login" ? "New here? Create an account" : "Have an account? Sign in"}
      </button>
    </main>
  );
}

function Home({ onSignOut }: { onSignOut: () => void }) {
  const [tab, setTab] = useState<"signals" | "feed">("signals");
  const [signals, setSignals] = useState<Signal[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const refresh = useCallback(async () => {
    try {
      const [s, feed] = await Promise.all([api<Signal[]>("/signals"), api<{ items: Item[] }>("/items")]);
      setSignals(s);
      setItems(feed.items);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  // Near real time for the MVP: check for new items every 5 seconds.
  useEffect(() => {
    void finishSignIn().then((message) => (setNotice(message), refresh()));
    const timer = setInterval(refresh, 5000);
    const link = Capacitor.isNativePlatform()
      ? NativeApp.addListener("appUrlOpen", ({ url }) => {
          if (!url.startsWith(APP_LINK)) return;
          oauthReturn.set(url.slice(APP_LINK.length));
          void Browser.close().catch(() => {}); // Android closes it by returning to the app.
          void finishSignIn().then((message) => (setNotice(message), refresh()));
        })
      : null;
    return () => {
      clearInterval(timer);
      void link?.then((listener) => listener.remove());
    };
  }, [refresh]);

  // While the app is open, new calls are sent as often as the other sources are checked.
  const phoneConnected = signals.some((s) => s.id === "android_voice" && s.status === "connected");
  useEffect(() => {
    if (!phoneConnected || !canReadCalls()) return;
    const timer = setInterval(() => {
      if (callCapture.on()) void sendRecentCalls().catch(() => {});
    }, 30_000);
    return () => clearInterval(timer);
  }, [phoneConnected]);

  const name = (id: string) => signals.find((s) => s.id === id)?.name ?? id;

  return (
    <main>
      <header>
        <h1>Omvrti Signals</h1>
        <button className="link" onClick={onSignOut}>Sign out</button>
      </header>
      <nav>
        <button aria-pressed={tab === "signals"} onClick={() => setTab("signals")}>Signals</button>
        <button aria-pressed={tab === "feed"} onClick={() => setTab("feed")}>Captured ({items.length})</button>
      </nav>
      {notice && <p className="error">{notice}</p>}
      {error && <p className="error">{error}</p>}
      {tab === "signals" &&
        signals.map((s) => <SignalCard key={s.id} signal={s} onChange={refresh} />)}
      {tab === "signals" && <AssistantCard />}
      {tab === "feed" && items.length === 0 && <p className="muted">Nothing captured yet.</p>}
      {tab === "feed" &&
        items.map((i) => (
          <article key={i.id} className="card">
            <strong>{i.title}</strong>
            {i.starts_at && <p>Starts {new Date(i.starts_at).toLocaleString()}</p>}
            {i.snippet && <p>{i.snippet}</p>}
            {i.has_body && <FullEmail id={i.id} />}
            <small>{name(i.signal)} · {new Date(i.occurred_at).toLocaleString()}</small>
          </article>
        ))}
    </main>
  );
}

/** Fetches an email's full text only when asked, so the list stays small. */
function FullEmail({ id }: { id: string }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const toggle = () => {
    if (text !== null) return setText(null);
    api<{ body: string }>(`/items/${id}`)
      .then((item) => (setText(item.body), setError("")))
      .catch((e: Error) => setError(e.message));
  };
  return (
    <>
      <button className="link" onClick={toggle}>{text === null ? "Show full email" : "Hide full email"}</button>
      {text !== null && <p className="body">{text}</p>}
      {error && <p className="error">{error}</p>}
    </>
  );
}

function SignalCard({ signal, onChange }: { signal: Signal; onChange: () => Promise<void> }) {
  const [ingestToken, setIngestToken] = useState("");
  const [leaving, setLeaving] = useState(false);
  const [inBrowser, setInBrowser] = useState(false);
  const [askPassword, setAskPassword] = useState(false);
  const [error, setError] = useState("");
  const connected = signal.status === "connected";
  const expired = signal.status === "needs_reconnect";
  const takesNotes = ["apple_siri", "android_voice"].includes(signal.id);

  async function run(action: () => Promise<unknown>) {
    try {
      await action();
      setError("");
      await onChange();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const connect = () =>
    run(async () => {
      const app = Capacitor.isNativePlatform();
      const result = await api(`/signals/${signal.id}/connect`, { app });
      if (result.needsPassword) setAskPassword(true);
      else if (!result.authUrl) setIngestToken(result.ingestToken);
      // Google refuses to sign in inside an app's own screen, so use the phone's browser.
      else if (app) await Browser.open({ url: result.authUrl });
      else if (inTeams) {
        await openFromTeams(result.authUrl);
        setInBrowser(true);
      } else location.assign(result.authUrl);
    });
  const disconnect = (deleteData: boolean) =>
    run(async () => {
      if (signal.id === "android_voice") {
        callCapture.set(false);
        setCalls("");
      }
      await api(`/signals/${signal.id}/disconnect`, { deleteData });
      setLeaving(false);
      setIngestToken("");
    });

  const [warning, setWarning] = useState("");
  function addPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void run(async () => {
      const result = await api<{ warning: string | null }>("/signals/apple_mail/credentials", {
        email: String(data.get("email")),
        password: String(data.get("password")),
      });
      setWarning(result.warning ?? "");
      setAskPassword(false);
    });
  }

  const [calls, setCalls] = useState("");
  const captureCalls = () =>
    run(async () => {
      const added = await sendRecentCalls();
      callCapture.set(true);
      setCalls(`Call capture is on. ${added} new ${added === 1 ? "call" : "calls"} from the past day.`);
    });

  function addNote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const text = String(new FormData(form).get("text"));
    void run(async () => {
      await api(`/signals/${signal.id}/notes`, { text });
      form.reset();
    });
  }

  return (
    <section className="card">
      <div className="row">
        <div>
          <strong>{signal.name}</strong>
          <small>{signal.category} · {!signal.available ? (signal.provider ? "Needs server setup" : "Coming next") : connected ? "Connected" : expired ? "Reconnect needed" : "Not connected"}</small>
        </div>
        {signal.available && !connected && <button onClick={connect}>{expired ? "Reconnect" : "Connect"}</button>}
        {(connected || expired) && !leaving && <button onClick={() => setLeaving(true)}>Disconnect</button>}
      </div>
      {leaving && (
        <div className="row">
          <button onClick={() => disconnect(false)}>Keep captured items</button>
          <button onClick={() => disconnect(true)}>Delete them</button>
          <button className="link" onClick={() => setLeaving(false)}>Cancel</button>
        </div>
      )}
      {inBrowser && !connected && (
        <p className="muted">Finish in your browser, signing in with this same Omvrti account.</p>
      )}
      {askPassword && !connected && (
        <form onSubmit={addPassword}>
          <label>iCloud email address<input name="email" type="email" required autoComplete="off" /></label>
          <label>App-specific password<input name="password" type="password" required autoComplete="off" /></label>
          <small>
            Create one at account.apple.com under Sign-In and Security, App-Specific Passwords. Do not use your Apple
            Account password. You can revoke it there at any time.
          </small>
          <div className="row">
            <button>Connect Apple Mail</button>
            <button type="button" className="link" onClick={() => setAskPassword(false)}>Cancel</button>
          </div>
        </form>
      )}
      {warning && <p className="error">{warning}</p>}
      {connected && takesNotes && (
        <form onSubmit={addNote} className="row">
          <input name="text" placeholder="Type or dictate a note" aria-label="Note" maxLength={5000} required />
          <button>Save</button>
        </form>
      )}
      {connected && signal.id === "android_voice" && canReadCalls() && (
        <>
          <button onClick={captureCalls}>Capture my call log</button>
          <small>{calls || "Numbers, names, times and durations are saved. Calls are sent while this app is open."}</small>
        </>
      )}
      {ingestToken && (
        <details>
          <summary>Send notes from a Shortcut (token shown once)</summary>
          <p>POST to <code>{API_URL || location.origin}/api/ingest</code> with JSON <code>{'{"text": "..."}'}</code> and header:</p>
          <code>Authorization: Bearer {ingestToken}</code>
        </details>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

/** Lets Glean or another AI assistant use this account through the MCP server. */
function AssistantCard() {
  const [key, setKey] = useState("");
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [error, setError] = useState("");

  const call = useCallback(async (path: string, body?: object) => {
    try {
      const result = await api<{ key?: string; expiresAt: string | null }>(path, body);
      setKey(result.key ?? "");
      setExpiresAt(result.expiresAt);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void call("/assistant-key"), [call]);

  return (
    <section className="card">
      <strong>Glean and other AI assistants</strong>
      <p>Server address: <code>{API_URL || location.origin}/mcp</code></p>
      <small>{expiresAt ? `A key is active until ${new Date(expiresAt).toLocaleDateString()}` : "No key yet"}</small>
      {key && <p>Copy this key now, as it is shown once:<br /><code>{key}</code></p>}
      <div className="row">
        <button onClick={() => call("/assistant-key", {})}>{expiresAt ? "Replace key" : "Create key"}</button>
        {expiresAt && <button onClick={() => call("/assistant-key/revoke", {})}>Revoke key</button>}
      </div>
      <small>Anyone with the key can read your captured items and connect or disconnect signals.</small>
      {error && <p className="error">{error}</p>}
    </section>
  );
}
