import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import {
  AccessoryContext,
  DeviceHandler,
  DeviceSpec,
  LightHandler,
  SwitchHandler,
  TemperatureSensorHandler,
  ThermostatHandler,
  specKey,
} from './accessories.js';
import { AqualinkAuthError, AqualinkClient, AqualinkThrottledError } from './api/client.js';
import { IaquaSystem, SUPPORTED_DEVICE_TYPES } from './api/iaqua.js';
import {
  DEFAULT_POLL_SECONDS,
  IAquaLinkConfig,
  MAX_BACKOFF_SECONDS,
  MIN_POLL_SECONDS,
  PLATFORM_NAME,
  PLUGIN_NAME,
  isDefaultAuxName,
} from './settings.js';

interface PlannedDevice {
  spec: DeviceSpec;
  name: string;
}

const HOME_LABELS: Record<string, string> = {
  pool_pump: 'Pool Pump',
  spa_pump: 'Spa',
  solar_heater: 'Solar Heater',
  pool_temp: 'Pool Temperature',
  spa_temp: 'Spa Temperature',
  air_temp: 'Air Temperature',
};

export class IAquaLinkPlatform implements DynamicPlatformPlugin {
  private readonly cfg: IAquaLinkConfig;
  private readonly cached = new Map<string, PlatformAccessory<AccessoryContext>>();
  private readonly handlers = new Map<string, DeviceHandler>();
  private readonly systems: IaquaSystem[] = [];
  private client?: AqualinkClient;
  private pollSeconds: number;
  private backoffSeconds = 0;
  private timer?: NodeJS.Timeout;
  private discovered = false;

  constructor(
    readonly log: Logging,
    config: PlatformConfig,
    readonly api: API,
  ) {
    this.cfg = config as unknown as IAquaLinkConfig;
    this.pollSeconds = Math.max(MIN_POLL_SECONDS, Number(this.cfg.pollInterval) || DEFAULT_POLL_SECONDS);

    if (!this.cfg.username || !this.cfg.password) {
      this.log.error('iAquaLink username and password are required; plugin disabled.');
      return;
    }
    this.client = new AqualinkClient(this.cfg.username, this.cfg.password, log);

    api.on('didFinishLaunching', () => void this.discover());
    api.on('shutdown', () => clearTimeout(this.timer));
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory as PlatformAccessory<AccessoryContext>);
  }

  // ---------------------------------------------------------------- discovery

  private async discover(): Promise<void> {
    if (!this.client) {
      return;
    }
    try {
      const infos = await this.client.getSystems();
      for (const info of infos) {
        if (this.cfg.serials?.length && !this.cfg.serials.includes(info.serial_number)) {
          continue;
        }
        if (!SUPPORTED_DEVICE_TYPES.has(info.device_type)) {
          this.log.warn(
            `Skipping "${info.name}" (type "${info.device_type}"): only iaqua pool/spa controllers are supported so far.`,
          );
          continue;
        }
        const system = new IaquaSystem(this.client, info);
        await system.refresh();
        this.log.info(`Found "${system.name}" (${system.status}, ${system.aux.size} aux, ${system.oneTouch.size} OneTouch)`);
        if (!system.isOnline()) {
          this.log.warn(`"${system.name}" is ${system.status}; its accessories will show "No Response" until it is back.`);
        }
        system.on('update', () => this.pushUpdates(system));
        this.systems.push(system);
      }
      this.syncAccessories();
      this.discovered = true;
      this.schedule(this.pollSeconds);
    } catch (e) {
      const retry = 60;
      if (e instanceof AqualinkAuthError) {
        this.log.error('iAquaLink rejected the username/password. Check config; retrying in 10 minutes.');
        this.schedule(600, () => this.discover());
        return;
      }
      this.log.error(`iAquaLink discovery failed: ${(e as Error).message}. Retrying in ${retry}s.`);
      this.schedule(retry, () => this.discover());
    }
  }

  /** Decide which HomeKit accessories a controller should have. */
  plan(system: IaquaSystem): PlannedDevice[] {
    const out: PlannedDevice[] = [];
    const excluded = new Set((this.cfg.exclude ?? []).map((s) => s.toLowerCase()));
    const add = (spec: DeviceSpec, name: string) => {
      if (!excluded.has(specKey(spec).toLowerCase()) && !excluded.has(name.toLowerCase())) {
        out.push({ spec, name });
      }
    };

    for (const body of ['pool', 'spa'] as const) {
      // system_type "1" = pool only; the panel still reports a spa set point there.
      if (body === 'spa' && system.systemType === '1') {
        continue;
      }
      if (system.has(`${body}_set_point`) && system.has(`${body}_heater`)) {
        add({ kind: 'thermostat', body }, body === 'pool' ? 'Pool Heater' : 'Spa Heater');
      } else if (`${body}_temp` in system.home) {
        // No heater: still show the water temperature.
        add({ kind: 'tempSensor', key: `${body}_temp` }, HOME_LABELS[`${body}_temp`]!);
      }
    }
    if (this.cfg.exposeAirTemperature !== false && 'air_temp' in system.home) {
      add({ kind: 'tempSensor', key: 'air_temp' }, HOME_LABELS.air_temp!);
    }
    for (const key of ['pool_pump', 'spa_pump', 'solar_heater']) {
      if (system.has(key)) {
        add({ kind: 'homeSwitch', key }, HOME_LABELS[key]!);
      }
    }
    for (const dev of system.aux.values()) {
      if (this.cfg.hideDefaultAuxNames !== false && isDefaultAuxName(dev.label)) {
        continue;
      }
      add({ kind: 'aux', key: dev.key }, dev.label);
    }
    if (this.cfg.exposeOneTouch !== false) {
      for (const scene of system.oneTouch.values()) {
        add({ kind: 'oneTouch', key: scene.key }, scene.label);
      }
    }
    return out;
  }

  private syncAccessories(): void {
    const wanted = new Set<string>();

    for (const system of this.systems) {
      // An offline controller returns no device lists; keep whatever was cached.
      if (!system.isOnline()) {
        for (const [uuid, acc] of this.cached) {
          if (acc.context.serial === system.serial) {
            wanted.add(uuid);
            this.attach(acc, system);
          }
        }
        continue;
      }

      for (const { spec, name } of this.plan(system)) {
        const uuid = this.api.hap.uuid.generate(`${system.serial}:${specKey(spec)}`);
        wanted.add(uuid);
        let acc = this.cached.get(uuid);
        if (!acc) {
          acc = new this.api.platformAccessory<AccessoryContext>(name, uuid);
          acc.context = { serial: system.serial, spec };
          this.attach(acc, system);
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
          this.cached.set(uuid, acc);
          this.log.info(`Added ${name}`);
        } else {
          acc.context = { ...acc.context, serial: system.serial, spec };
          this.attach(acc, system);
          this.api.updatePlatformAccessories([acc]);
        }
      }
    }

    const stale = [...this.cached.entries()].filter(([uuid]) => !wanted.has(uuid));
    if (stale.length) {
      this.api.unregisterPlatformAccessories(
        PLUGIN_NAME,
        PLATFORM_NAME,
        stale.map(([, a]) => a),
      );
      for (const [uuid, acc] of stale) {
        this.cached.delete(uuid);
        this.handlers.delete(uuid);
        this.log.info(`Removed ${acc.displayName}`);
      }
    }
  }

  private attach(acc: PlatformAccessory<AccessoryContext>, system: IaquaSystem): void {
    if (this.handlers.has(acc.UUID)) {
      return;
    }
    const spec = acc.context.spec;
    let handler: DeviceHandler;
    switch (spec.kind) {
      case 'thermostat':
        handler = new ThermostatHandler(this, acc, system);
        break;
      case 'tempSensor':
        handler = new TemperatureSensorHandler(this, acc, system);
        break;
      case 'homeSwitch':
        handler = new SwitchHandler(
          this,
          acc,
          system,
          () => system.isOn(spec.key) || (spec.key === 'solar_heater' && system.heaterEnabled('solar')),
          (on) => system.setHomeSwitch(spec.key, on),
        );
        break;
      case 'oneTouch':
        handler = new SwitchHandler(
          this,
          acc,
          system,
          () => system.oneTouch.get(spec.key)?.state === '1',
          (on) => system.setOneTouch(spec.key, on),
        );
        break;
      case 'aux': {
        const dev = system.aux.get(spec.key);
        handler =
          dev && dev.kind !== 'switch'
            ? new LightHandler(this, acc, system)
            : new SwitchHandler(
                this,
                acc,
                system,
                () => system.aux.get(spec.key)?.state === '1',
                (on) => system.setAux(spec.key, on),
              );
        break;
      }
    }
    this.handlers.set(acc.UUID, handler);
  }

  private pushUpdates(system: IaquaSystem): void {
    for (const [uuid, handler] of this.handlers) {
      if (this.cached.get(uuid)?.context.serial === system.serial) {
        handler.update();
      }
    }
  }

  // ------------------------------------------------------------------ polling

  private schedule(seconds: number, fn: () => Promise<void> = () => this.poll()): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void fn(), seconds * 1000);
  }

  private async poll(): Promise<void> {
    let throttled = false;
    for (const system of this.systems) {
      const wasOnline = system.isOnline();
      try {
        await system.refresh();
        if (!wasOnline && system.isOnline() && this.discovered) {
          this.log.info(`"${system.name}" is back online`);
          this.syncAccessories();
        }
      } catch (e) {
        throttled ||= e instanceof AqualinkThrottledError;
        this.log.warn(`Refreshing "${system.name}" failed: ${(e as Error).message}`);
      }
    }
    if (throttled) {
      this.backoffSeconds = Math.min(MAX_BACKOFF_SECONDS, Math.max(this.pollSeconds, this.backoffSeconds) * 2);
      this.log.warn(`Rate-limited by iAquaLink; next poll in ${this.backoffSeconds}s`);
      this.schedule(this.backoffSeconds);
    } else {
      this.backoffSeconds = 0;
      this.schedule(this.pollSeconds);
    }
  }
}
