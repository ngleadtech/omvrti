import { App as NativeApp } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, apiFile, API_URL, setToken, signedIn, oauthReturn } from "./api";
import { inTeams, openFromTeams } from "./teams";
import { callCapture, canReadCalls, sendRecentCalls } from "./calls";
import { emptyFeed, extended, refreshed, type Feed, type Page } from "./feed";
import { Icon, lookOf, type IconName } from "./icons";
import { Recorder } from "./Recorder";
import { SignalMap } from "./SignalMap";
import { isProvider } from "./providers";

type Signal = { id: string; name: string; category: string; available: boolean; provider?: string; status: string };
type Item = {
  id: string;
  signal: string;
  occurred_at: string;
  starts_at: string | null;
  title: string;
  snippet: string;
  kind: string;
  has_body: boolean;
  attachments: Attachment[];
};
type Attachment = { id: string; name: string; size: number; type: string; saved: boolean };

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
  // The link can be made by anyone, so it must not choose which address is called.
  const provider = result.get("oauth");
  if (!isProvider(provider)) return "The account was not connected.";
  try {
    const { warning } = await api(`/oauth/${provider}/complete`, {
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
    <div className="auth">
      <Band>
        <h2 className="hero-title">Everything that reaches you, in one place.</h2>
        <p className="hero-note left">Calendar, email, messages and calls, captured as they arrive.</p>
        <SignalMap lit={() => true} label="Eight sources feeding one place">
          <Icon name="spark" size={30} />
        </SignalMap>
      </Band>
      <main>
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
          <button className="wide">{mode === "login" ? "Sign in" : "Create account"}</button>
        </form>
        <button className="link" onClick={() => (setMode(mode === "login" ? "register" : "login"), setError(""))}>
          {mode === "login" ? "New here? Create an account" : "Have an account? Sign in"}
        </button>
      </main>
    </div>
  );
}

/** The coloured band across the top of every screen. */
function Band({ action, children }: { action?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="hero">
      <div className="hero-inner">
        <header className="topbar">
          <h1 className="brand">
            <span className="brand-mark"><Icon name="wave" size={20} /></span>
            Omvrti Signals
          </h1>
          {action}
        </header>
        {children}
      </div>
    </div>
  );
}

function Home({ onSignOut }: { onSignOut: () => void }) {
  const [tab, setTab] = useState<"signals" | "feed">("signals");
  const [signals, setSignals] = useState<Signal[]>([]);
  const [feed, setFeed] = useState<Feed<Item>>(emptyFeed);
  const { items, cursor } = feed;
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState("");
  // Changes when the list should be read afresh, so a page asked for before then is dropped.
  const listVersion = useRef(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loaded, setLoaded] = useState(false);
  // Items that appeared since the last check are highlighted once.
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const seen = useRef<Set<string> | null>(null);

  const refresh = useCallback(async () => {
    const version = listVersion.current;
    try {
      const [s, page] = await Promise.all([api<Signal[]>("/signals"), api<Page<Item>>("/items")]);
      // Read before something was deleted: the next check has the right list.
      if (version !== listVersion.current) return;
      setSignals(s);
      setFeed((shown) => refreshed(shown, page));
      setFresh(new Set(page.items.filter((i) => seen.current && !seen.current.has(i.id)).map((i) => i.id)));
      seen.current = new Set(page.items.map((i) => i.id));
      setLoaded(true);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  // Deleted items can be anywhere in the list, so it starts again.
  const forgetItems = () => {
    listVersion.current++;
    setFeed(emptyFeed);
    seen.current = null;
  };

  const loadMore = async () => {
    if (!cursor) return;
    const version = listVersion.current;
    setLoadingMore(true);
    setMoreError("");
    try {
      const page = await api<Page<Item>>(`/items?cursor=${encodeURIComponent(cursor)}`);
      if (version === listVersion.current) setFeed((shown) => extended(shown, page));
    } catch (e) {
      setMoreError((e as Error).message);
    }
    setLoadingMore(false);
  };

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
  const connected = signals.filter((s) => s.status === "connected");
  const days = byDay(items);

  return (
    <>
      <Band action={<button className="link" onClick={onSignOut}>Sign out</button>}>
        {tab === "signals" && (
          <>
            <SignalMap
              lit={(id) => connected.some((s) => s.id === id)}
              label={`${connected.length} of ${signals.length || 8} sources connected: ${connected.map((s) => s.name).join(", ") || "none"}`}
            >
              <strong>{connected.length}/{signals.length || 8}</strong>
              <span>connected</span>
            </SignalMap>
            <p className="hero-note">
              {!loaded ? "Loading your sources" : connected.length ? "Lit sources are capturing." : "Connect a source to start capturing."}
            </p>
          </>
        )}
      </Band>
      <main>
        <nav className="tabs">
          <button aria-pressed={tab === "signals"} onClick={() => setTab("signals")}>Signals</button>
          <button aria-pressed={tab === "feed"} onClick={() => setTab("feed")}>
            Captured <span className="count">{items.length}{cursor ? "+" : ""}</span>
          </button>
        </nav>
        {notice && <p className="error notice">{notice}</p>}
        {error && <p className="error notice">{error}</p>}

        {/* Kept on screen when hidden, so a form being filled in is not lost. */}
        <div hidden={tab !== "signals"}>
          {[...new Set(signals.map((s) => s.category))].map((category) => (
            <section key={category} className="group">
              <h2>{category}</h2>
              <div className="stack signals">
                {signals.filter((s) => s.category === category).map((s) => (
                  <SignalCard key={s.id} signal={s} onChange={refresh} onDeleted={forgetItems} />
                ))}
              </div>
            </section>
          ))}
          <AssistantCard />
        </div>

        {tab === "feed" && loaded && items.length === 0 && (
          <div className="card empty tone-email">
            <span className="badge"><Icon name="mail" size={32} /></span>
            <h2>Nothing captured yet</h2>
            <p className="muted">Connect a source and new items appear here within a minute.</p>
            <button onClick={() => setTab("signals")}>Choose a source</button>
          </div>
        )}
        {tab === "feed" &&
          days.map(([day, entries]) => (
            <section key={day}>
              <h2 className="day">{day}</h2>
              <ol className="feed">
                {entries.map((i) => (
                  <Entry key={i.id} item={i} source={name(i.signal)} fresh={fresh.has(i.id)} />
                ))}
              </ol>
            </section>
          ))}
        {tab === "feed" && cursor && (
          <div className="more">
            {moreError && <p className="error">{moreError}</p>}
            <button onClick={loadMore} disabled={loadingMore}>{loadingMore ? "Loading" : "Load older items"}</button>
          </div>
        )}
      </main>
    </>
  );
}

/** Items arrive newest first; this labels each run of them with its day. */
function byDay(items: Item[]): [string, Item[]][] {
  const today = new Date().toDateString();
  const yesterday = new Date(Date.now() - 24 * 3600_000).toDateString();
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const date = new Date(item.occurred_at);
    const key = date.toDateString();
    const label = key === today ? "Today" : key === yesterday ? "Yesterday"
      : date.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
    groups.set(label, [...(groups.get(label) ?? []), item]);
  }
  return [...groups];
}

const KIND_ICONS: Record<string, IconName> = { call: "phone", voice_note: "wave" };

function Entry({ item, source, fresh }: { item: Item; source: string; fresh: boolean }) {
  const look = lookOf(item.signal);
  return (
    <li className={`entry tone-${look.tone}${fresh ? " fresh" : ""}`}>
      <span className="badge"><Icon name={KIND_ICONS[item.kind] ?? look.icon} size={20} /></span>
      <article className="card">
        <h3>{item.title}</h3>
        {item.starts_at && (
          <span className="starts">
            Starts {new Date(item.starts_at).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}
          </span>
        )}
        {item.snippet && <p className="snippet">{item.snippet}</p>}
        {item.has_body && <FullText id={item.id} what={item.kind === "email" ? "email" : "message"} />}
        {item.attachments.length > 0 && (item.kind === "voice_note"
          ? <Player itemId={item.id} file={item.attachments[0]} />
          : <Files itemId={item.id} files={item.attachments} />)}
        <div className="when">
          <b>{source}</b>
          <time dateTime={item.occurred_at}>{new Date(item.occurred_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</time>
        </div>
      </article>
    </li>
  );
}

/** An email's attachments. A download needs the sign-in, so the file is fetched and then saved. */
function Files({ itemId, files }: { itemId: string; files: Attachment[] }) {
  const [error, setError] = useState("");
  // The Android and iPhone web views cannot save a fetched file.
  const canSave = !Capacitor.isNativePlatform();
  const save = (file: Attachment) =>
    apiFile(`/items/${itemId}/attachments/${file.id}`)
      .then((blob) => {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = file.name;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
        setError("");
      })
      .catch((e: Error) => setError(e.message));
  return (
    <>
      <ul className="files">
        {files.map((file) => (
          <li key={file.id}>
            <span>{file.name} <small>{size(file.size)}</small></span>
            {!file.saved ? <small>Name only</small>
              : canSave ? <button className="link" onClick={() => save(file)} aria-label={`Download ${file.name}`}>Download</button>
              : <small>Download in the web app</small>}
          </li>
        ))}
      </ul>
      {error && <p className="error">{error}</p>}
    </>
  );
}

const size = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** A voice recording, fetched when the person asks to hear it. */
function Player({ itemId, file }: { itemId: string; file: Attachment }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);
  const load = () =>
    apiFile(`/items/${itemId}/attachments/${file.id}`)
      .then((blob) => (setUrl(URL.createObjectURL(new Blob([blob], { type: file.type }))), setError("")))
      .catch(() => setError("The recording could not be loaded"));
  return (
    <>
      {url ? <audio controls autoPlay src={url} /> : <button className="link" onClick={load}>Play recording</button>}
      {error && <p className="error">{error}</p>}
    </>
  );
}

/** Fetches the full text only when asked, so the list stays small. */
function FullText({ id, what }: { id: string; what: string }) {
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
      <button className="link" onClick={toggle}>{text === null ? `Show full ${what}` : `Hide full ${what}`}</button>
      {text !== null && <p className="body">{text}</p>}
      {error && <p className="error">{error}</p>}
    </>
  );
}

function SignalCard({ signal, onChange, onDeleted }: { signal: Signal; onChange: () => Promise<void>; onDeleted: () => void }) {
  const [ingestToken, setIngestToken] = useState("");
  const [leaving, setLeaving] = useState(false);
  const [inBrowser, setInBrowser] = useState(false);
  const [askPassword, setAskPassword] = useState(false);
  const [error, setError] = useState("");
  const connected = signal.status === "connected";
  const expired = signal.status === "needs_reconnect";
  const takesNotes = ["apple_siri", "android_voice"].includes(signal.id);
  const look = lookOf(signal.id);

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
      if (deleteData) onDeleted();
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
    <section className={`card signal tone-${look.tone}${connected ? " on" : ""}`}>
      <div className="signal-head">
        <span className="badge"><Icon name={look.icon} /></span>
        <div className="signal-name">
          {signal.name}
          <span className={`state${connected ? " good" : expired ? " warn" : ""}`}>
            {!signal.available ? "Needs server setup" : connected ? "Connected" : expired ? "Reconnect needed" : "Not connected"}
          </span>
        </div>
        {signal.available && !connected && <button onClick={connect}>{expired ? "Reconnect" : "Connect"}</button>}
        {(connected || expired) && !leaving && <button className="quiet" onClick={() => setLeaving(true)}>Disconnect</button>}
      </div>
      {leaving && (
        <div className="row">
          <button className="quiet" onClick={() => disconnect(false)}>Keep captured items</button>
          <button className="danger" onClick={() => disconnect(true)}>Delete them</button>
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
      {connected && takesNotes && <Recorder signalId={signal.id} onSaved={() => void onChange()} />}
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
          <p>POST to <code>{API_URL || location.origin}/api/v1/ingest</code> with JSON <code>{'{"text": "..."}'}</code> and header:</p>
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
    <section className="card tone-messaging">
      <div className="signal-head">
        <span className="badge"><Icon name="spark" /></span>
        <h2 className="signal-name">Glean and other AI assistants</h2>
      </div>
      <p>Server address: <code>{API_URL || location.origin}/mcp</code></p>
      <small>{expiresAt ? `A key is active until ${new Date(expiresAt).toLocaleDateString()}` : "No key yet"}</small>
      {key && <p>Copy this key now, as it is shown once:<br /><code>{key}</code></p>}
      <div className="row">
        <button onClick={() => call("/assistant-key", {})}>{expiresAt ? "Replace key" : "Create key"}</button>
        {expiresAt && <button className="danger" onClick={() => call("/assistant-key/revoke", {})}>Revoke key</button>}
      </div>
      <small>Anyone with the key can read your captured items and connect or disconnect signals.</small>
      {error && <p className="error">{error}</p>}
    </section>
  );
}
