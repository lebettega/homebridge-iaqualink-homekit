/**
 * "iaqua" system: Jandy AquaLink RS / PDA panels behind an iAquaLink 2.0 / 3.0
 * module. This is the device type most pool owners with the iAquaLink app have.
 *
 * Ported from iaqualink-py `systems/iaqua` (BSD-3-Clause). Everything goes
 * through one endpoint: GET session.json?command=<cmd>. Set commands answer
 * with the refreshed screen, so state is updated straight from the reply.
 */
import { EventEmitter } from 'node:events';

import { AQUALINK_API_KEY, AqualinkClient, AqualinkSystemInfo } from './client.js';

const SESSION_URL = 'https://p-api.iaqualink.net/v2/mobile/session.json';

export type SystemStatus = 'Online' | 'Offline' | 'Service' | 'Unknown';
export type TempUnit = 'F' | 'C';
export type Body = 'pool' | 'spa';

/** HomeKit cannot represent the full range; these are the panel's limits. */
export const SETPOINT_LIMITS: Record<TempUnit, { min: number; max: number }> = {
  F: { min: 34, max: 104 },
  C: { min: 1, max: 40 },
};

export type AuxKind = 'switch' | 'light' | 'dimmable' | 'colorLight';

export interface AuxDevice {
  /** "aux_1", "aux_B3" … */
  key: string;
  label: string;
  state: string;
  type: string;
  subtype: string;
  kind: AuxKind;
}

export interface OneTouchScene {
  key: string;
  label: string;
  state: string;
}

type Screen = Array<Record<string, unknown>>;

function flatten(screen: Screen): Record<string, unknown> {
  return Object.assign({}, ...screen) as Record<string, unknown>;
}

function titleCase(s: string): string {
  return s
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

export function auxKind(type: string, label: string): AuxKind {
  if (type === '2') {
    return 'colorLight';
  }
  if (type === '1') {
    return 'dimmable';
  }
  return label.toUpperCase().includes('LIGHT') ? 'light' : 'switch';
}

export interface IaquaEvents {
  update: [];
}

export class IaquaSystem extends EventEmitter<IaquaEvents> {
  readonly serial: string;
  readonly name: string;

  status: SystemStatus = 'Unknown';
  tempUnit: TempUnit = 'F';
  /** "0" = shared pump spa/pool combo, "1" = pool only, "2" = dual. */
  systemType = '';
  /** Flattened home_screen: pool_temp, spa_set_point, pool_heater, … (all strings). */
  home: Record<string, string> = {};
  aux = new Map<string, AuxDevice>();
  oneTouch = new Map<string, OneTouchScene>();
  /** Last non-empty water temps: the panel blanks them when the pump is off. */
  private lastTemp: Partial<Record<'pool_temp' | 'spa_temp' | 'air_temp', number>> = {};
  private oneTouchSupported = false;

  constructor(
    private readonly client: AqualinkClient,
    info: AqualinkSystemInfo,
  ) {
    super();
    this.serial = info.serial_number;
    this.name = info.name;
  }

  // ---------------------------------------------------------------- transport

  async command(command: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
    return this.client.withAuth(() =>
      this.client.request<Record<string, unknown>>(SESSION_URL, {
        query: {
          ...params,
          actionID: 'command',
          command,
          serial: this.serial,
          sessionID: this.client.sessionId,
        },
        headers: { Authorization: `Bearer ${this.client.idToken}`, api_key: AQUALINK_API_KEY },
      }),
    );
  }

  async refresh(): Promise<void> {
    await this.refreshHome();
    if (this.status === 'Online') {
      await this.refreshDevices();
      if (this.oneTouchSupported) {
        await this.refreshOneTouch();
      }
    }
    this.emit('update');
  }

  async refreshHome(): Promise<void> {
    this.parseHome(await this.command('get_home', { attached_test: 'true', country: this.client.country }));
  }

  async refreshDevices(): Promise<void> {
    this.parseDevices(await this.command('get_devices'));
  }

  async refreshOneTouch(): Promise<void> {
    this.parseOneTouch(await this.command('get_onetouch'));
  }

  // ------------------------------------------------------------------ parsing

  parseHome(data: Record<string, unknown>): void {
    const screen = data.home_screen as Screen | undefined;
    if (!Array.isArray(screen)) {
      return;
    }
    const home = flatten(screen);
    const status = String(home.status ?? '');
    this.status = (['Online', 'Offline', 'Service'].includes(status) ? status : 'Unknown') as SystemStatus;
    if (this.status !== 'Online' || home.system_type === '') {
      return;
    }

    this.oneTouchSupported = data.onetouch === 'true';
    this.systemType = String(home.system_type ?? '');
    if (home.temp_scale === 'C' || home.temp_scale === 'F') {
      this.tempUnit = home.temp_scale;
    }

    const flat: Record<string, string> = {};
    for (const [k, v] of Object.entries(home)) {
      if (typeof v === 'string') {
        flat[k] = v;
      }
    }
    this.home = flat;

    for (const key of ['pool_temp', 'spa_temp', 'air_temp'] as const) {
      const n = Number.parseFloat(flat[key] ?? '');
      if (Number.isFinite(n)) {
        this.lastTemp[key] = n;
      }
    }
  }

  parseDevices(data: Record<string, unknown>): void {
    const screen = data.devices_screen as Screen | undefined;
    if (!Array.isArray(screen) || screen.length < 3) {
      return;
    }
    const status = String(screen[0]?.status ?? '');
    if (status === 'Offline' || status === 'Service' || status === '') {
      return;
    }
    const entries = screen.slice(3);
    const parsed: AuxDevice[] = [];
    for (const entry of entries) {
      const [key, attrList] = Object.entries(entry)[0] ?? [];
      if (!key || !Array.isArray(attrList)) {
        continue;
      }
      const attrs = flatten(attrList as Screen) as Record<string, string>;
      // A NaN anywhere means the panel is mid-update; keep the previous snapshot.
      if (attrs.state === 'NaN') {
        return;
      }
      const label = titleCase(attrs.label ?? key);
      parsed.push({
        key,
        label,
        state: attrs.state ?? '0',
        type: attrs.type ?? '0',
        subtype: attrs.subtype ?? '0',
        kind: auxKind(attrs.type ?? '0', attrs.label ?? ''),
      });
    }
    for (const dev of parsed) {
      this.aux.set(dev.key, dev);
    }
  }

  parseOneTouch(data: Record<string, unknown>): void {
    const screen = data.onetouch_screen as Screen | undefined;
    if (!Array.isArray(screen)) {
      return;
    }
    const all = flatten(screen);
    if (all.status === 'Offline' || all.status === 'Service' || all.status === '') {
      return;
    }
    for (const [key, val] of Object.entries(all)) {
      if (!key.startsWith('onetouch_') || !Array.isArray(val)) {
        continue;
      }
      const attrs = flatten(val as Screen) as Record<string, string>;
      if (attrs.status === '0') {
        // Scene slot not configured on the panel.
        this.oneTouch.delete(key);
        continue;
      }
      this.oneTouch.set(key, { key, label: attrs.label ?? key, state: attrs.state ?? '0' });
    }
  }

  // ------------------------------------------------------------------- state

  isOnline(): boolean {
    return this.status === 'Online';
  }

  /** True when the home screen reports this key at all (non-empty). */
  has(key: string): boolean {
    return (this.home[key] ?? '') !== '';
  }

  isOn(key: string): boolean {
    return this.home[key] === '1';
  }

  /** Heater: "0" off, "3" enabled (waiting / satisfied), "1" actively heating. */
  heaterEnabled(body: Body | 'solar'): boolean {
    const s = this.home[`${body}_heater`];
    return s === '1' || s === '3';
  }

  heaterHeating(body: Body | 'solar'): boolean {
    return this.home[`${body}_heater`] === '1';
  }

  /** Current temperature, falling back to the last reading when the panel blanks it. */
  temperature(key: 'pool_temp' | 'spa_temp' | 'air_temp'): number | undefined {
    const n = Number.parseFloat(this.home[key] ?? '');
    return Number.isFinite(n) ? n : this.lastTemp[key];
  }

  /** Whether the current reading is live (the pump is circulating that body). */
  temperatureIsLive(key: 'pool_temp' | 'spa_temp' | 'air_temp'): boolean {
    return Number.isFinite(Number.parseFloat(this.home[key] ?? ''));
  }

  setPoint(body: Body): number | undefined {
    const n = Number.parseFloat(this.home[`${body}_set_point`] ?? '');
    return Number.isFinite(n) ? n : undefined;
  }

  // ---------------------------------------------------------------- commands
  //
  // All panel commands are toggles, so each setter checks current state first.
  // Re-read the affected screen before toggling so a stale cache (someone used
  // the app or panel since our last poll) cannot invert the user's intent.

  /** pool_pump, spa_pump, pool_heater, spa_heater, solar_heater. */
  async setHomeSwitch(key: string, on: boolean): Promise<void> {
    await this.refreshHome();
    const current = key.endsWith('_heater') ? this.heaterEnabled(key.replace('_heater', '') as Body) : this.isOn(key);
    if (current === on) {
      return;
    }
    this.parseHome(await this.command(`set_${key}`));
    this.emit('update');
  }

  async setAux(key: string, on: boolean): Promise<void> {
    await this.refreshDevices();
    const dev = this.aux.get(key);
    if (!dev || (dev.state === '1') === on) {
      return;
    }
    this.parseDevices(await this.command(`set_aux_${key.replace(/^aux_/, '')}`));
    this.emit('update');
  }

  /** Dimmable aux lights accept 0/25/50/75/100 only. */
  async setDimmer(key: string, percent: number): Promise<void> {
    const dev = this.aux.get(key);
    if (!dev) {
      return;
    }
    const level = Math.max(0, Math.min(100, Math.round(percent / 25) * 25));
    this.parseDevices(await this.command('set_light', { aux: key.replace(/^aux_/, ''), light: String(level) }));
    this.emit('update');
  }

  /** Color lights: effect 0 = off; 1 = first color in the light's list. */
  async setColorLight(key: string, on: boolean, effectId = 1): Promise<void> {
    await this.refreshDevices();
    const dev = this.aux.get(key);
    if (!dev || (dev.state === '1') === on) {
      return;
    }
    this.parseDevices(
      await this.command('set_light', {
        aux: key.replace(/^aux_/, ''),
        light: String(on ? effectId : 0),
        subtype: dev.subtype,
      }),
    );
    this.emit('update');
  }

  async setOneTouch(key: string, on: boolean): Promise<void> {
    await this.refreshOneTouch();
    const scene = this.oneTouch.get(key);
    if (!scene || (scene.state === '1') === on) {
      return;
    }
    this.parseOneTouch(await this.command(`set_onetouch_${key.replace(/^onetouch_/, '')}`));
    this.emit('update');
  }

  /**
   * set_temps needs every set point in one call: temp1 = spa (if the system
   * has one) and temp2 = pool; pool-only systems send just temp1 = pool.
   */
  async setTemperature(body: Body, value: number): Promise<void> {
    const { min, max } = SETPOINT_LIMITS[this.tempUnit];
    const target = Math.round(Math.max(min, Math.min(max, value)));
    const hasSpa = this.has('spa_set_point');
    const spa = body === 'spa' ? target : this.setPoint('spa');
    const pool = body === 'pool' ? target : this.setPoint('pool');

    const params: Record<string, string> = {};
    if (hasSpa) {
      params.temp1 = String(spa);
      params.temp2 = String(pool);
    } else {
      params.temp1 = String(pool);
    }
    this.parseHome(await this.command('set_temps', params));
    this.emit('update');
  }
}

/** Device types the plugin knows how to drive. Others are logged and skipped. */
export const SUPPORTED_DEVICE_TYPES = new Set(['iaqua']);
