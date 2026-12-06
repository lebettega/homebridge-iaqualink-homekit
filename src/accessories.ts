import type { CharacteristicValue, Logging, PlatformAccessory, Service, WithUUID } from 'homebridge';

import type { AuxDevice, Body, IaquaSystem } from './api/iaqua.js';
import { SETPOINT_LIMITS } from './api/iaqua.js';
import type { IAquaLinkPlatform } from './platform.js';
import { fromCelsius, toCelsius } from './temperature.js';

/** What a cached accessory represents; persisted in accessory.context. */
export type DeviceSpec =
  | { kind: 'thermostat'; body: Body }
  | { kind: 'tempSensor'; key: 'pool_temp' | 'spa_temp' | 'air_temp' }
  | { kind: 'homeSwitch'; key: string }
  | { kind: 'aux'; key: string }
  | { kind: 'oneTouch'; key: string };

export interface AccessoryContext {
  serial: string;
  spec: DeviceSpec;
  /** Last live reading in °C, kept across restarts (the panel blanks water temp when the pump is off). */
  lastTempC?: number;
}

type TempKey = 'pool_temp' | 'spa_temp' | 'air_temp';

export interface DeviceHandler {
  /** Push the latest cached state to HomeKit. */
  update(): void;
}

abstract class BaseHandler implements DeviceHandler {
  protected readonly log: Logging;

  constructor(
    protected readonly platform: IAquaLinkPlatform,
    protected readonly accessory: PlatformAccessory<AccessoryContext>,
    protected readonly system: IaquaSystem,
  ) {
    this.log = platform.log;
    const { Service: S, Characteristic: C } = platform.api.hap;
    accessory
      .getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'Jandy / Zodiac')
      .setCharacteristic(C.Model, `iAquaLink ${spec(accessory).kind}`)
      .setCharacteristic(C.SerialNumber, `${system.serial}-${specKey(spec(accessory))}`);
  }

  abstract update(): void;

  /**
   * Temperature in °C for HomeKit. Order of preference: live reading, last
   * reading this run, last reading saved before a restart, and for water
   * with no reading ever, air temperature (HomeKit needs some number).
   */
  protected readTemp(key: TempKey): number {
    const unit = this.system.tempUnit;
    const ctx = this.accessory.context;
    if (this.system.temperatureIsLive(key)) {
      const c = toCelsius(this.system.temperature(key)!, unit);
      if (ctx.lastTempC !== c) {
        ctx.lastTempC = c;
        this.platform.api.updatePlatformAccessories([this.accessory]);
      }
      return c;
    }
    const t = this.system.temperature(key);
    if (t !== undefined) {
      return toCelsius(t, unit);
    }
    if (ctx.lastTempC !== undefined) {
      return ctx.lastTempC;
    }
    const air = key === 'air_temp' ? undefined : this.system.temperature('air_temp');
    return air === undefined ? 0 : toCelsius(air, unit);
  }

  /** Throws "No Response" to HomeKit when the controller is offline. */
  protected ensureOnline(): void {
    if (!this.system.isOnline()) {
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  /** Run a command; surface failures to HomeKit instead of crashing. */
  protected async run(what: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.log.error(`${this.accessory.displayName}: ${what} failed: ${(e as Error).message}`);
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    } finally {
      // Settle any characteristic HomeKit optimistically flipped.
      setTimeout(() => this.update(), 0);
    }
  }

  protected service(type: WithUUID<new (displayName?: string, subtype?: string) => Service>, name: string): Service {
    const svc = this.accessory.services.find((s) => s.UUID === type.UUID) ?? this.accessory.addService(new type(name));
    // Drop service types left over from a previous kind (e.g. Switch -> Lightbulb).
    for (const other of [...this.accessory.services]) {
      if (other.UUID !== svc.UUID && other.UUID !== this.platform.api.hap.Service.AccessoryInformation.UUID) {
        this.accessory.removeService(other);
      }
    }
    return svc;
  }
}

export function spec(accessory: PlatformAccessory<AccessoryContext>): DeviceSpec {
  return accessory.context.spec;
}

export function specKey(s: DeviceSpec): string {
  return s.kind === 'thermostat' ? `${s.body}_thermostat` : s.key;
}

// --------------------------------------------------------------- thermostat

export class ThermostatHandler extends BaseHandler {
  private readonly svc: Service;
  private readonly body: Body;

  constructor(platform: IAquaLinkPlatform, accessory: PlatformAccessory<AccessoryContext>, system: IaquaSystem) {
    super(platform, accessory, system);
    const { Service: S, Characteristic: C } = platform.api.hap;
    this.body = (spec(accessory) as { body: Body }).body;
    this.svc = this.service(S.Thermostat, accessory.displayName);

    this.svc
      .getCharacteristic(C.TargetHeatingCoolingState)
      .setProps({ validValues: [C.TargetHeatingCoolingState.OFF, C.TargetHeatingCoolingState.HEAT] })
      .onGet(() => {
        this.ensureOnline();
        return this.targetState();
      })
      .onSet((v: CharacteristicValue) =>
        this.run('set heater', () =>
          system.setHomeSwitch(`${this.body}_heater`, v === C.TargetHeatingCoolingState.HEAT),
        ),
      );

    this.svc.getCharacteristic(C.CurrentHeatingCoolingState).onGet(() => {
      this.ensureOnline();
      return this.currentState();
    });

    this.svc.getCharacteristic(C.CurrentTemperature).onGet(() => {
      this.ensureOnline();
      return this.currentTemp();
    });

    this.svc
      .getCharacteristic(C.TargetTemperature)
      .onGet(() => {
        this.ensureOnline();
        return this.targetTemp();
      })
      .onSet((v: CharacteristicValue) =>
        this.run('set temperature', () =>
          system.setTemperature(this.body, fromCelsius(Number(v), system.tempUnit)),
        ),
      );

    this.svc.getCharacteristic(C.TemperatureDisplayUnits).onGet(() =>
      system.tempUnit === 'F' ? C.TemperatureDisplayUnits.FAHRENHEIT : C.TemperatureDisplayUnits.CELSIUS,
    );

    this.applyLimits();
  }

  private applyLimits(): void {
    const C = this.platform.api.hap.Characteristic;
    const unit = this.system.tempUnit;
    const { min, max } = SETPOINT_LIMITS[unit];
    this.svc.getCharacteristic(C.TargetTemperature).setProps({
      minValue: toCelsius(min, unit),
      maxValue: toCelsius(max, unit),
      minStep: unit === 'F' ? 0.1 : 1,
    });
  }

  private targetState(): number {
    const C = this.platform.api.hap.Characteristic;
    return this.system.heaterEnabled(this.body) ? C.TargetHeatingCoolingState.HEAT : C.TargetHeatingCoolingState.OFF;
  }

  private currentState(): number {
    const C = this.platform.api.hap.Characteristic;
    return this.system.heaterHeating(this.body) ? C.CurrentHeatingCoolingState.HEAT : C.CurrentHeatingCoolingState.OFF;
  }

  private currentTemp(): number {
    return this.readTemp(`${this.body}_temp`);
  }

  private targetTemp(): number {
    const { min } = SETPOINT_LIMITS[this.system.tempUnit];
    return toCelsius(this.system.setPoint(this.body) ?? min, this.system.tempUnit);
  }

  update(): void {
    if (!this.system.isOnline()) {
      return;
    }
    const C = this.platform.api.hap.Characteristic;
    this.applyLimits();
    this.svc.updateCharacteristic(C.TargetHeatingCoolingState, this.targetState());
    this.svc.updateCharacteristic(C.CurrentHeatingCoolingState, this.currentState());
    this.svc.updateCharacteristic(C.CurrentTemperature, this.currentTemp());
    this.svc.updateCharacteristic(C.TargetTemperature, this.targetTemp());
    this.svc.updateCharacteristic(
      C.TemperatureDisplayUnits,
      this.system.tempUnit === 'F' ? C.TemperatureDisplayUnits.FAHRENHEIT : C.TemperatureDisplayUnits.CELSIUS,
    );
  }
}

// ----------------------------------------------------------- temperature sensor

export class TemperatureSensorHandler extends BaseHandler {
  private readonly svc: Service;
  private readonly key: TempKey;

  constructor(platform: IAquaLinkPlatform, accessory: PlatformAccessory<AccessoryContext>, system: IaquaSystem) {
    super(platform, accessory, system);
    const { Service: S, Characteristic: C } = platform.api.hap;
    this.key = (spec(accessory) as { key: TempKey }).key;
    this.svc = this.service(S.TemperatureSensor, accessory.displayName);
    this.svc
      .getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: -40, maxValue: 100 })
      .onGet(() => {
        this.ensureOnline();
        return this.value();
      });
  }

  private value(): number {
    return this.readTemp(this.key);
  }

  update(): void {
    if (this.system.isOnline()) {
      this.svc.updateCharacteristic(this.platform.api.hap.Characteristic.CurrentTemperature, this.value());
    }
  }
}

// ------------------------------------------------------------------ switches

/** Pumps and solar heater (home screen), OneTouch scenes, and plain aux relays. */
export class SwitchHandler extends BaseHandler {
  private readonly svc: Service;

  constructor(
    platform: IAquaLinkPlatform,
    accessory: PlatformAccessory<AccessoryContext>,
    system: IaquaSystem,
    private readonly getOn: () => boolean,
    setOn: (on: boolean) => Promise<void>,
  ) {
    super(platform, accessory, system);
    const { Service: S, Characteristic: C } = platform.api.hap;
    this.svc = this.service(S.Switch, accessory.displayName);
    this.svc
      .getCharacteristic(C.On)
      .onGet(() => {
        this.ensureOnline();
        return this.getOn();
      })
      .onSet((v: CharacteristicValue) => this.run('switch', () => setOn(Boolean(v))));
  }

  update(): void {
    if (this.system.isOnline()) {
      this.svc.updateCharacteristic(this.platform.api.hap.Characteristic.On, this.getOn());
    }
  }
}

// -------------------------------------------------------------------- lights

export class LightHandler extends BaseHandler {
  private readonly svc: Service;
  private readonly key: string;

  constructor(platform: IAquaLinkPlatform, accessory: PlatformAccessory<AccessoryContext>, system: IaquaSystem) {
    super(platform, accessory, system);
    const { Service: S, Characteristic: C } = platform.api.hap;
    this.key = (spec(accessory) as { key: string }).key;
    this.svc = this.service(S.Lightbulb, accessory.displayName);

    this.svc
      .getCharacteristic(C.On)
      .onGet(() => {
        this.ensureOnline();
        return this.isOn();
      })
      .onSet((v: CharacteristicValue) => this.run('light', () => this.setOn(Boolean(v))));

    if (this.dev()?.kind === 'dimmable') {
      this.svc
        .getCharacteristic(C.Brightness)
        .setProps({ minStep: 25 })
        .onGet(() => {
          this.ensureOnline();
          return this.brightness();
        })
        .onSet((v: CharacteristicValue) => this.run('brightness', () => system.setDimmer(this.key, Number(v))));
    } else if (this.svc.testCharacteristic(C.Brightness)) {
      this.svc.removeCharacteristic(this.svc.getCharacteristic(C.Brightness));
    }
  }

  private dev(): AuxDevice | undefined {
    return this.system.aux.get(this.key);
  }

  private isOn(): boolean {
    return this.dev()?.state === '1';
  }

  /** Dimmable aux lights report their level (0/25/50/75/100) in `subtype`. */
  private brightness(): number {
    const n = Number.parseInt(this.dev()?.subtype ?? '0', 10);
    return Number.isFinite(n) ? n : 0;
  }

  private async setOn(on: boolean): Promise<void> {
    const dev = this.dev();
    if (!dev) {
      return;
    }
    if (dev.kind === 'dimmable') {
      // HomeKit sends On=true alongside a Brightness write; don't clobber it with 100%.
      if (on && this.isOn()) {
        return;
      }
      await this.system.setDimmer(this.key, on ? 100 : 0);
    } else if (dev.kind === 'colorLight') {
      await this.system.setColorLight(this.key, on);
    } else {
      await this.system.setAux(this.key, on);
    }
  }

  update(): void {
    if (!this.system.isOnline()) {
      return;
    }
    const C = this.platform.api.hap.Characteristic;
    this.svc.updateCharacteristic(C.On, this.isOn());
    if (this.dev()?.kind === 'dimmable') {
      this.svc.updateCharacteristic(C.Brightness, this.brightness());
    }
  }
}
