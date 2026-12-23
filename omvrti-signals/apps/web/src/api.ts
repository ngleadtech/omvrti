// Empty when the API serves the web app. Set VITE_API_URL for iOS and Android builds.
export const API_URL: string = import.meta.env.VITE_API_URL ?? "";

const KEY = "omvrti-token";
let token = read();

function read(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export const signedIn = () => token !== null;

export function setToken(value: string | null) {
  token = value;
  try {
    if (value) localStorage.setItem(KEY, value);
    else localStorage.removeItem(KEY);
  } catch {
    // Storage can be blocked inside an iframe; the sign-in then lasts until reload.
  }
}

export async function api<T = any>(path: string, body?: object): Promise<T> {
  const res = await fetch(`${API_URL}/api${path}`, {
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
