import type { TempUnit } from './api/iaqua.js';

/** HomeKit always speaks Celsius; the panel speaks whatever it is set to. */
export function toCelsius(value: number, unit: TempUnit): number {
  const c = unit === 'F' ? ((value - 32) * 5) / 9 : value;
  return Math.round(c * 10) / 10;
}

export function fromCelsius(celsius: number, unit: TempUnit): number {
  return unit === 'F' ? Math.round((celsius * 9) / 5 + 32) : Math.round(celsius);
}
