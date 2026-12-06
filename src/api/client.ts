/**
 * iAquaLink cloud API client.
 *
 * Ported from the auth / device-list logic of iaqualink-py
 * (https://github.com/flz/iaqualink-py, BSD-3-Clause), which is the library
 * behind Home Assistant's `iaqualink` integration. The API key and signing
 * key are the public values used by the official mobile app.
 */
import { createHmac } from 'node:crypto';

export const AQUALINK_API_KEY = 'EOOEMOW4YR6QNB07';
const AQUALINK_API_SIGNING_KEY = 'cj7iYKjiKxOqiLcN65PffA';

const LOGIN_URL = 'https://prod.zodiac-io.com/users/v1/login';
const REFRESH_URL = 'https://prod.zodiac-io.com/users/v1/refresh';
const DEVICES_URL = 'https://r-api.iaqualink.net/v2/devices.json';

const DEFAULT_HEADERS = {
  'user-agent': 'okhttp/3.14.7',
  'content-type': 'application/json',
};

export interface AqualinkLogger {
  debug(message: string, ...params: unknown[]): void;
  info(message: string, ...params: unknown[]): void;
  warn(message: string, ...params: unknown[]): void;
  error(message: string, ...params: unknown[]): void;
}

export class AqualinkError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'AqualinkError';
  }
}

/** 401 (or the device list's 404): credentials or token rejected. */
export class AqualinkAuthError extends AqualinkError {
  constructor(message = 'Unauthorized') {
    super(message, 401);
    this.name = 'AqualinkAuthError';
  }
}

/** 429: the cloud is rate-limiting us. Back off. */
export class AqualinkThrottledError extends AqualinkError {
  constructor() {
    super('Rate limited by iAquaLink cloud (429)', 429);
    this.name = 'AqualinkThrottledError';
  }
}

/** One entry from devices.json — a controller ("system") on the account. */
export interface AqualinkSystemInfo {
  serial_number: string;
  name: string;
  device_type: string;
  [key: string]: unknown;
}

export interface RequestOptions {
  method?: 'GET' | 'POST';
  query?: Record<string, string>;
  body?: unknown;
  headers?: Record<string, string>;
}

export type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

export class AqualinkClient {
  /** "session_id" from login; sent as `sessionID` on every session command. */
  sessionId = '';
  userId = '';
  idToken = '';
  country = 'us';
  private refreshToken = '';
  private loggedIn = false;
  private authInFlight: Promise<void> | null = null;

  constructor(
    private readonly username: string,
    private readonly password: string,
    private readonly log?: AqualinkLogger,
    private readonly timeoutMs = 10_000,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {}

  get isLoggedIn(): boolean {
    return this.loggedIn;
  }

  async request<T = unknown>(url: string, opts: RequestOptions = {}): Promise<T> {
    const u = new URL(url);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      u.searchParams.set(k, v);
    }
    const method = opts.method ?? 'GET';
    this.log?.debug(`-> ${method} ${u.origin}${u.pathname} ${String(opts.query?.command ?? '')}`);

    let res: Response;
    try {
      res = await this.fetchImpl(u, {
        method,
        headers: { ...DEFAULT_HEADERS, ...opts.headers },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new AqualinkError(`Request failed: ${method} ${u.origin}${u.pathname}: ${(e as Error).message}`);
    }

    this.log?.debug(`<- ${res.status} ${u.origin}${u.pathname}`);

    if (res.status === 401) {
      this.loggedIn = false;
      throw new AqualinkAuthError();
    }
    if (res.status === 429) {
      throw new AqualinkThrottledError();
    }
    if (!res.ok) {
      throw new AqualinkError(`Unexpected response: ${res.status} ${res.statusText}`, res.status);
    }

    const text = await res.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new AqualinkError(`Invalid JSON from ${u.pathname}`);
    }
  }

  async login(): Promise<void> {
    const data = await this.request<LoginResponse>(LOGIN_URL, {
      method: 'POST',
      body: { api_key: AQUALINK_API_KEY, email: this.username, password: this.password },
    });
    this.applyLogin(data, '');
    this.log?.info('Logged in to iAquaLink cloud');
  }

  private async refresh(): Promise<void> {
    if (!this.refreshToken) {
      return this.login();
    }
    try {
      const data = await this.request<LoginResponse>(REFRESH_URL, {
        method: 'POST',
        body: { email: this.username, refresh_token: this.refreshToken },
      });
      this.applyLogin(data, this.refreshToken);
      this.log?.debug('iAquaLink token refreshed');
    } catch (e) {
      if (e instanceof AqualinkAuthError) {
        this.log?.info('Refresh token expired, logging in again');
        return this.login();
      }
      throw e;
    }
  }

  /** Coalesces concurrent re-auth attempts into one request. */
  private reauth(): Promise<void> {
    if (!this.authInFlight) {
      this.authInFlight = this.refresh().finally(() => {
        this.authInFlight = null;
      });
    }
    return this.authInFlight;
  }

  private applyLogin(data: LoginResponse, refreshFallback: string): void {
    const idToken = data.userPoolOAuth?.IdToken;
    if (!idToken) {
      throw new AqualinkError('Login response missing IdToken');
    }
    this.sessionId = data.session_id;
    this.userId = String(data.id);
    this.idToken = idToken;
    this.refreshToken = data.userPoolOAuth?.RefreshToken || refreshFallback;
    this.country = (data.country || 'us').toLowerCase();
    this.loggedIn = true;
  }

  /** Run `fn` authenticated; on a 401 refresh the token once and retry. */
  async withAuth<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.loggedIn) {
      await (this.refreshToken ? this.reauth() : this.login());
    }
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof AqualinkAuthError)) {
        throw e;
      }
      this.loggedIn = false;
      await this.reauth();
      return fn();
    }
  }

  async getSystems(): Promise<AqualinkSystemInfo[]> {
    try {
      return await this.withAuth(() => {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = createHmac('sha1', AQUALINK_API_SIGNING_KEY)
          .update(`${this.userId},${timestamp}`)
          .digest('hex');
        return this.request<AqualinkSystemInfo[]>(DEVICES_URL, {
          query: { user_id: this.userId, signature, timestamp },
          headers: { api_key: AQUALINK_API_KEY, Authorization: `Bearer ${this.idToken}` },
        });
      });
    } catch (e) {
      // The device list answers 404 rather than 401 for a bad session.
      if (e instanceof AqualinkError && e.status === 404) {
        throw new AqualinkAuthError('Device list returned 404 (session rejected)');
      }
      throw e;
    }
  }
}

interface LoginResponse {
  session_id: string;
  authentication_token: string;
  id: number | string;
  country?: string;
  userPoolOAuth?: { IdToken?: string; RefreshToken?: string };
}
