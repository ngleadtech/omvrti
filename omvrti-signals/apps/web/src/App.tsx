import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, API_URL, setToken, signedIn } from "./api";

type Signal = { id: string; name: string; category: string; available: boolean; status: string };
type Item = { id: string; signal: string; occurred_at: string; title: string; snippet: string };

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
    void refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh]);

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
      {error && <p className="error">{error}</p>}
      {tab === "signals" &&
        signals.map((s) => <SignalCard key={s.id} signal={s} onChange={refresh} />)}
      {tab === "feed" && items.length === 0 && <p className="muted">Nothing captured yet.</p>}
      {tab === "feed" &&
        items.map((i) => (
          <article key={i.id} className="card">
            <strong>{i.title}</strong>
            <p>{i.snippet}</p>
            <small>{name(i.signal)} · {new Date(i.occurred_at).toLocaleString()}</small>
          </article>
        ))}
    </main>
  );
}

function SignalCard({ signal, onChange }: { signal: Signal; onChange: () => Promise<void> }) {
  const [ingestToken, setIngestToken] = useState("");
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState("");
  const connected = signal.status === "connected";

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
    run(async () => setIngestToken((await api(`/signals/${signal.id}/connect`, {})).ingestToken));
  const disconnect = (deleteData: boolean) =>
    run(async () => {
      await api(`/signals/${signal.id}/disconnect`, { deleteData });
      setLeaving(false);
      setIngestToken("");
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
          <small>{signal.category} · {!signal.available ? "Coming next" : connected ? "Connected" : "Not connected"}</small>
        </div>
        {signal.available && !connected && <button onClick={connect}>Connect</button>}
        {connected && !leaving && <button onClick={() => setLeaving(true)}>Disconnect</button>}
      </div>
      {leaving && (
        <div className="row">
          <button onClick={() => disconnect(false)}>Keep captured items</button>
          <button onClick={() => disconnect(true)}>Delete them</button>
          <button className="link" onClick={() => setLeaving(false)}>Cancel</button>
        </div>
      )}
      {connected && (
        <form onSubmit={addNote} className="row">
          <input name="text" placeholder="Type or dictate a note" aria-label="Note" maxLength={5000} required />
          <button>Save</button>
        </form>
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
