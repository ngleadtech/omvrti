// Empty when the API serves the web app. Set VITE_API_URL for iOS and Android builds.
export const API_URL: string = import.meta.env.VITE_API_URL ?? "";

const KEY = "omvrti-token";
/** Whether this phone sends its call log. It belongs to one sign-in. */
export const CALLS_KEY = "omvrti-call-log";
let token = read();

function read(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export const signedIn = () => token !== null;

/** Holds a provider sign-in result until the user is signed in. Works with storage blocked. */
const RETURN_KEY = "oauth-return";
let held: string | null = null;
export const oauthReturn = {
  get(): string | null {
    try {
      return sessionStorage.getItem(RETURN_KEY) ?? held;
    } catch {
      return held;
    }
  },
  set(value: string | null) {
    held = value;
    try {
      if (value) sessionStorage.setItem(RETURN_KEY, value);
      else sessionStorage.removeItem(RETURN_KEY);
    } catch {
      // Blocked inside some iframes, such as a Teams tab in a private window.
    }
  },
};

export function setToken(value: string | null) {
  token = value;
  try {
    // Another person signing in on this phone must turn call capture on for themselves.
    localStorage.removeItem(CALLS_KEY);
    if (value) localStorage.setItem(KEY, value);
    else localStorage.removeItem(KEY);
  } catch {
    // Storage can be blocked inside an iframe; the sign-in then lasts until reload.
  }
}

export async function api<T = any>(path: string, body?: object): Promise<T> {
  const res = await fetch(`${API_URL}/api/v1${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && token) {
      setToken(null);
      location.reload();
    }
    throw new Error(data.message ?? "Something went wrong");
  }
  return data as T;
}

export async function apiFile(path: string): Promise<Blob> {
  const res = await fetch(`${API_URL}/api/v1${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new Error("The file could not be downloaded");
  return res.blob();
}

/** Sends a recording; the file itself is the request body. */
export async function apiUpload(path: string, file: Blob): Promise<void> {
  const res = await fetch(`${API_URL}/api/v1${path}`, {
    method: "POST",
    headers: { "content-type": file.type, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: file,
  });
  if (res.ok) return;
  if (res.status === 401 && token) {
    setToken(null);
    location.reload();
  }
  throw new Error((await res.json().catch(() => ({}))).message ?? "Something went wrong");
}
