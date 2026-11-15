import { afterEach, describe, it, expect, vi } from 'vitest';
import client, {
  getSessionId,
  resolveApiBaseUrl,
  normalizeJsonResponse,
  gunzipToString,
  setSessionId,
  subscribeSessionId,
} from './client.ts';

describe('resolveApiBaseUrl', () => {
  it('returns the env value as-is when set (regression: Electron build sets VITE_API_URL=/api/v1)', () => {
    // Before the fix, the code did `${VITE_API_URL}/api/v1`, which produced
    // "/api/v1/api/v1" and caused uploads to return 404/405.
    expect(resolveApiBaseUrl('/api/v1')).toBe('/api/v1');
  });

  it('falls back to /api/v1 when env value is undefined', () => {
    expect(resolveApiBaseUrl(undefined)).toBe('/api/v1');
  });

  it('falls back to /api/v1 when env value is the empty string', () => {
    expect(resolveApiBaseUrl('')).toBe('/api/v1');
  });

  it('falls back to /api/v1 when env value is whitespace only', () => {
    expect(resolveApiBaseUrl('   ')).toBe('/api/v1');
  });

  it('preserves an absolute URL (Render deploy case)', () => {
    expect(
      resolveApiBaseUrl('https://conciliacion-api.onrender.com/api/v1'),
    ).toBe('https://conciliacion-api.onrender.com/api/v1');
  });

  it('uses a custom fallback when provided', () => {
    expect(resolveApiBaseUrl(undefined, '/custom/v2')).toBe('/custom/v2');
  });
});

describe('gzip response normalization (V6-03)', () => {
  // Compress with the native web CompressionStream (no node dependency).
  async function gzipText(text: string): Promise<Uint8Array> {
    const stream = new CompressionStream('gzip');
    const writer = stream.writable.getWriter();
    await writer.write(new TextEncoder().encode(text));
    await writer.close();
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value as Uint8Array);
    }
    const len = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(len);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }

  it('gunzipToString round-trips gzip bytes to the original UTF-8 string', async () => {
    const original = 'héllo μγ — simulation';
    const bytes = await gzipText(original);
    expect(await gunzipToString(bytes)).toBe(original);
  });

  it('decompresses a gzipped JSON Uint8Array and preserves simulation_id', async () => {
    // Simulates a body that reached the app still compressed (e.g. a service
    // worker forwarded the raw bytes). The panel must NOT receive bytes as a
    // "successful" JSON payload.
    const payload = { simulation_id: 'sim-xyz', values: [1, 2, 3] };
    const compressed = await gzipText(JSON.stringify(payload));
    const out = await normalizeJsonResponse(compressed);
    expect(out).toEqual(payload);
    expect((out as { simulation_id: string }).simulation_id).toBe('sim-xyz');
  });

  it('decompresses a gzipped JSON ArrayBuffer', async () => {
    const payload = { simulation_id: 'sim-abc', ok: true };
    const buffer = (await gzipText(JSON.stringify(payload))).buffer as ArrayBuffer;
    const out = await normalizeJsonResponse(buffer);
    expect(out).toEqual(payload);
  });

  it('passes through an already-parsed object (browser auto-decompress path)', async () => {
    const payload = { simulation_id: 'sim-parsed', values: [9] };
    await expect(normalizeJsonResponse(payload)).resolves.toBe(payload);
  });

  it('passes through a Blob (binary downloads like npz/xlsx)', async () => {
    const blob = new Blob([await gzipText(JSON.stringify({ simulation_id: 'x' }))]);
    await expect(normalizeJsonResponse(blob)).resolves.toBe(blob);
  });

  it('passes through plain (non-gzip) bytes untouched', async () => {
    const plain = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x31, 0x7d]); // {"a":1}
    await expect(normalizeJsonResponse(plain)).resolves.toBe(plain);
  });

  it('returns the original value when gzip bytes fail to parse as JSON', async () => {
    // Valid gzip stream wrapping non-JSON text.
    const compressed = await gzipText('not-json');
    await expect(normalizeJsonResponse(compressed)).resolves.toBe(compressed);
  });
});

describe('session identity', () => {
  const originalAdapter = client.defaults.adapter;

  afterEach(() => {
    client.defaults.adapter = originalAdapter;
    setSessionId(null);
  });

  function headerValue(headers: unknown, name: string): string | undefined {
    if (!headers || typeof headers !== 'object') return undefined;
    const bag = headers as Record<string, unknown> & { get?: (header: string) => unknown };
    const viaGetter = bag.get?.(name);
    if (typeof viaGetter === 'string') return viaGetter;
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() !== name.toLowerCase()) continue;
      const value = (headers as Record<string, unknown>)[key];
      if (typeof value === 'string') return value;
    }
    return undefined;
  }

  function installAdapter(responseSid: string | null, seen: string[]) {
    client.defaults.adapter = async (config) => {
      seen.push(headerValue(config.headers, 'X-Session-ID') ?? '');
      const headers: Record<string, string> = {};
      if (responseSid !== null) headers['x-session-id'] = responseSid;
      return { data: { ok: true }, status: 200, statusText: 'OK', headers, config };
    };
  }

  it('notifies listeners only on real changes and unsubscribes idempotently', () => {
    setSessionId(null);
    const listener = vi.fn();
    const unsubscribe = subscribeSessionId(listener);

    setSessionId(null);
    expect(listener).not.toHaveBeenCalled();

    setSessionId('session-1');
    expect(listener).toHaveBeenCalledTimes(1);
    setSessionId('session-1');
    expect(listener).toHaveBeenCalledTimes(1);

    setSessionId('session-2');
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    unsubscribe();
    setSessionId(null);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getSessionId()).toBeNull();
  });

  it('rejects a response whose SID differs from the request SID and never rolls back', async () => {
    setSessionId('session-1');
    const seen: string[] = [];
    installAdapter('session-2', seen);

    await expect(client.get('/probe')).rejects.toThrow('SESSION_ID_MISMATCH');

    expect(seen).toEqual(['session-1']);
    expect(getSessionId()).toBe('session-1');
  });

  it('accepts a response that echoes the request SID', async () => {
    setSessionId('session-1');
    const seen: string[] = [];
    installAdapter('session-1', seen);

    await expect(client.get('/probe')).resolves.toMatchObject({ data: { ok: true } });

    expect(seen).toEqual(['session-1']);
    expect(getSessionId()).toBe('session-1');
  });

  it('returns data bound to an older request without rolling the current SID back', async () => {
    setSessionId('session-2');
    const seen: string[] = [];
    installAdapter('session-1', seen);

    await expect(
      client.get('/probe', { headers: { 'X-Session-ID': 'session-1' } }),
    ).resolves.toMatchObject({ data: { ok: true } });

    expect(seen).toEqual(['session-1']);
    expect(getSessionId()).toBe('session-2');
  });

  it('accepts the server SID when a bootstrap request had no session header', async () => {
    setSessionId(null);
    const seen: string[] = [];
    installAdapter('session-9', seen);

    await client.get('/bootstrap');

    expect(seen).toEqual(['']);
    expect(getSessionId()).toBe('session-9');
  });

  it('does not let a session-less response replace an SID established meanwhile', async () => {
    setSessionId(null);
    client.defaults.adapter = async (config) => {
      setSessionId('session-1');
      return { data: { ok: true }, status: 200, statusText: 'OK', headers: { 'x-session-id': 'session-2' }, config };
    };

    await client.get('/bootstrap');

    expect(getSessionId()).toBe('session-1');
  });

  it('rejects a stale response from another session instead of returning its body', async () => {
    setSessionId('session-1');
    const seen: string[] = [];
    installAdapter('session-2', seen);

    await expect(
      client.get('/probe', { headers: { 'X-Session-ID': 'session-9' } }),
    ).rejects.toThrow('SESSION_ID_MISMATCH');

    expect(seen).toEqual(['session-9']);
    expect(getSessionId()).toBe('session-1');
  });

  it('ignores a stale error response that would roll the global session back', async () => {
    setSessionId('session-1');
    const seen: string[] = [];
    client.defaults.adapter = async (config) => {
      seen.push(headerValue(config.headers, 'X-Session-ID') ?? '');
      return Promise.reject(Object.assign(new Error('conflict'), {
        config,
        isAxiosError: true,
        response: { status: 409, headers: { 'x-session-id': 'session-2' }, data: {} },
      }));
    };

    await expect(
      client.get('/probe', { headers: { 'X-Session-ID': 'session-9' } }),
    ).rejects.toBeTruthy();

    expect(seen).toEqual(['session-9']);
    expect(getSessionId()).toBe('session-1');
  });
});
