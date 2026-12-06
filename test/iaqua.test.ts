import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { AqualinkAuthError, AqualinkClient, AqualinkThrottledError, FetchLike } from '../src/api/client.js';
import { IaquaSystem, auxKind } from '../src/api/iaqua.js';
import { isDefaultAuxName } from '../src/settings.js';
import { fromCelsius, toCelsius } from '../src/temperature.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(join(here, 'fixtures', `${name}.json`), 'utf8'));

const LOGIN = {
  session_id: 'sess-1',
  authentication_token: 'auth',
  id: 42,
  country: 'US',
  userPoolOAuth: { IdToken: 'id-1', RefreshToken: 'refresh-1' },
};

interface Call {
  url: URL;
  init: RequestInit;
}

/** Fake fetch: routes by path (+ `command` for session.json); records calls. */
function fakeFetch(routes: Record<string, (call: Call) => { status?: number; body?: unknown }>) {
  const calls: Call[] = [];
  const impl: FetchLike = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    const cmd = url.searchParams.get('command');
    const key = cmd ? `${url.pathname}?${cmd}` : url.pathname;
    const route = routes[key] ?? routes[cmd?.replace(/_\w+$/, '_*') ?? ''] ?? routes['*'];
    if (!route) {
      throw new Error(`unexpected request ${key}`);
    }
    const { status = 200, body = {} } = route(call);
    return new Response(JSON.stringify(body), { status });
  };
  return { impl, calls };
}

function makeSystem(routes: Parameters<typeof fakeFetch>[0]) {
  const f = fakeFetch({ '/users/v1/login': () => ({ body: LOGIN }), ...routes });
  const client = new AqualinkClient('me@example.com', 'pw', undefined, 1000, f.impl);
  const system = new IaquaSystem(client, { serial_number: 'SER1', name: 'Pool', device_type: 'iaqua' });
  return { system, client, calls: f.calls };
}

const SESSION = '/v2/mobile/session.json';
const screens = {
  [`${SESSION}?get_home`]: () => ({ body: fixture('session_get_home') }),
  [`${SESSION}?get_devices`]: () => ({ body: fixture('session_get_devices') }),
  [`${SESSION}?get_onetouch`]: () => ({ body: fixture('session_get_onetouch') }),
};

describe('AqualinkClient', () => {
  it('logs in, then signs the device list request', async () => {
    const f = fakeFetch({
      '/users/v1/login': () => ({ body: LOGIN }),
      '/v2/devices.json': () => ({ body: [{ serial_number: 'S', name: 'Pool', device_type: 'iaqua' }] }),
    });
    const client = new AqualinkClient('me@example.com', 'pw', undefined, 1000, f.impl);
    const systems = await client.getSystems();

    expect(systems).toHaveLength(1);
    const login = f.calls[0]!;
    expect(JSON.parse(String(login.init.body))).toMatchObject({ email: 'me@example.com', password: 'pw' });
    const list = f.calls[1]!.url;
    expect(list.searchParams.get('user_id')).toBe('42');
    expect(list.searchParams.get('signature')).toMatch(/^[0-9a-f]{40}$/);
    expect((f.calls[1]!.init.headers as Record<string, string>).Authorization).toBe('Bearer id-1');
    expect(client.country).toBe('us');
  });

  it('refreshes the token once on 401 and retries', async () => {
    let first = true;
    const f = fakeFetch({
      '/users/v1/login': () => ({ body: LOGIN }),
      '/users/v1/refresh': () => ({ body: { ...LOGIN, userPoolOAuth: { IdToken: 'id-2' } } }),
      '/v2/devices.json': () => {
        if (first) {
          first = false;
          return { status: 401 };
        }
        return { body: [] };
      },
    });
    const client = new AqualinkClient('me@example.com', 'pw', undefined, 1000, f.impl);
    await client.getSystems();
    expect(f.calls.map((c) => c.url.pathname)).toEqual([
      '/users/v1/login',
      '/v2/devices.json',
      '/users/v1/refresh',
      '/v2/devices.json',
    ]);
    expect(client.idToken).toBe('id-2');
  });

  it('maps bad credentials and rate limiting to typed errors', async () => {
    const bad = fakeFetch({ '/users/v1/login': () => ({ status: 401 }) });
    await expect(new AqualinkClient('a', 'b', undefined, 1000, bad.impl).getSystems()).rejects.toBeInstanceOf(
      AqualinkAuthError,
    );
    const slow = fakeFetch({ '/users/v1/login': () => ({ status: 429 }) });
    await expect(new AqualinkClient('a', 'b', undefined, 1000, slow.impl).login()).rejects.toBeInstanceOf(
      AqualinkThrottledError,
    );
  });
});

describe('IaquaSystem parsing', () => {
  it('parses home, devices and onetouch screens', async () => {
    const { system, calls } = makeSystem(screens);
    await system.refresh();

    expect(system.status).toBe('Online');
    expect(system.tempUnit).toBe('F');
    expect(system.systemType).toBe('1');
    expect(system.temperature('pool_temp')).toBe(89);
    expect(system.temperatureIsLive('spa_temp')).toBe(false);
    expect(system.setPoint('pool')).toBe(48);
    expect(system.isOn('pool_pump')).toBe(true);
    expect(system.heaterEnabled('pool')).toBe(false);
    expect(system.has('spa_pump')).toBe(false);

    expect(system.aux.get('aux_1')).toMatchObject({ label: 'Cleaner', kind: 'switch', state: '0' });
    expect(system.aux.get('aux_B1')?.label).toBe('Aux V5');

    // onetouch_4 has status "0" (unconfigured) and must be dropped.
    expect([...system.oneTouch.keys()]).toEqual(['onetouch_1', 'onetouch_2', 'onetouch_3', 'onetouch_5', 'onetouch_6']);

    const home = calls.find((c) => c.url.searchParams.get('command') === 'get_home')!.url;
    expect(home.searchParams.get('sessionID')).toBe('sess-1');
    expect(home.searchParams.get('serial')).toBe('SER1');
    expect(home.searchParams.get('country')).toBe('us');
  });

  it('keeps the last water temperature when the panel blanks it', async () => {
    const home = fixture('session_get_home');
    let blank = false;
    const { system } = makeSystem({
      ...screens,
      [`${SESSION}?get_home`]: () => {
        const body = structuredClone(home);
        if (blank) {
          body.home_screen.find((x: Record<string, string>) => 'pool_temp' in x).pool_temp = '';
        }
        return { body };
      },
    });
    await system.refresh();
    blank = true;
    await system.refresh();
    expect(system.temperature('pool_temp')).toBe(89);
    expect(system.temperatureIsLive('pool_temp')).toBe(false);
  });

  it('skips device updates while the controller is offline', async () => {
    const offline = { home_screen: [{ status: 'Offline' }, { response: '' }, { system_type: '' }] };
    const { system, calls } = makeSystem({ [`${SESSION}?get_home`]: () => ({ body: offline }) });
    await system.refresh();
    expect(system.status).toBe('Offline');
    expect(calls.some((c) => c.url.searchParams.get('command') === 'get_devices')).toBe(false);
  });
});

describe('IaquaSystem commands', () => {
  it('only toggles when the state differs', async () => {
    const { system, calls } = makeSystem({ ...screens, [`${SESSION}?set_pool_pump`]: () => ({ body: fixture('session_get_home') }) });
    await system.refresh();
    await system.setHomeSwitch('pool_pump', true); // already on
    expect(calls.some((c) => c.url.searchParams.get('command') === 'set_pool_pump')).toBe(false);
    await system.setHomeSwitch('pool_pump', false);
    expect(calls.some((c) => c.url.searchParams.get('command') === 'set_pool_pump')).toBe(true);
  });

  it('sends set_aux_<n> for aux circuits', async () => {
    const { system, calls } = makeSystem({ ...screens, [`${SESSION}?set_aux_1`]: () => ({ body: fixture('session_get_devices') }) });
    await system.refresh();
    await system.setAux('aux_1', true);
    expect(calls.at(-1)!.url.searchParams.get('command')).toBe('set_aux_1');
  });

  it('sends both set points with spa first (temp1) and pool second (temp2)', async () => {
    const { system, calls } = makeSystem({ ...screens, [`${SESSION}?set_temps`]: () => ({ body: fixture('session_get_home') }) });
    await system.refresh();
    await system.setTemperature('pool', 84);
    const q = calls.at(-1)!.url.searchParams;
    expect(q.get('command')).toBe('set_temps');
    expect(q.get('temp1')).toBe('54'); // unchanged spa set point
    expect(q.get('temp2')).toBe('84');
  });

  it('clamps set points to the panel range', async () => {
    const { system, calls } = makeSystem({ ...screens, [`${SESSION}?set_temps`]: () => ({ body: fixture('session_get_home') }) });
    await system.refresh();
    await system.setTemperature('spa', 120);
    expect(calls.at(-1)!.url.searchParams.get('temp1')).toBe('104');
  });

  it('dims in 25% steps', async () => {
    const { system, calls } = makeSystem({ ...screens, [`${SESSION}?set_light`]: () => ({ body: fixture('session_get_devices') }) });
    await system.refresh();
    await system.setDimmer('aux_1', 60);
    expect(calls.at(-1)!.url.searchParams.get('light')).toBe('50');
    expect(calls.at(-1)!.url.searchParams.get('aux')).toBe('1');
  });
});

describe('helpers', () => {
  it('classifies aux circuits', () => {
    expect(auxKind('0', 'SPA LIGHT')).toBe('light');
    expect(auxKind('1', 'Pool')).toBe('dimmable');
    expect(auxKind('2', 'Pool')).toBe('colorLight');
    expect(auxKind('0', 'Cleaner')).toBe('switch');
  });

  it('recognises factory aux names', () => {
    for (const n of ['Aux3', 'Aux V12', 'AUX B1', 'Extra Aux']) {
      expect(isDefaultAuxName(n)).toBe(true);
    }
    for (const n of ['Cleaner', 'Sheer Dscnts', 'Spa Light']) {
      expect(isDefaultAuxName(n)).toBe(false);
    }
  });

  it('round-trips Fahrenheit through HomeKit Celsius', () => {
    for (let f = 34; f <= 104; f++) {
      expect(fromCelsius(toCelsius(f, 'F'), 'F')).toBe(f);
    }
  });
});
