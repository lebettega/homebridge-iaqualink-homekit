export const PLATFORM_NAME = 'IAquaLinkHomeKit';
export const PLUGIN_NAME = 'homebridge-iaqualink-homekit';

export interface IAquaLinkConfig {
  platform: string;
  name?: string;
  username: string;
  password: string;
  /** Seconds between cloud polls. The cloud rate-limits; keep this >= 15. */
  pollInterval?: number;
  exposeAirTemperature?: boolean;
  exposeOneTouch?: boolean;
  /** Hide aux circuits still carrying factory names ("Aux3", "Aux V1", "Extra Aux"). */
  hideDefaultAuxNames?: boolean;
  /** Device keys ("aux_3", "pool_pump") or labels ("Cleaner") to hide. */
  exclude?: string[];
  /** Only expose these controller serials (when the account has several). */
  serials?: string[];
}

export const DEFAULT_POLL_SECONDS = 30;
export const MIN_POLL_SECONDS = 15;
export const MAX_BACKOFF_SECONDS = 300;

const DEFAULT_AUX_NAME = /^(aux\s*[a-z]?\s*\d+|extra\s+aux)$/i;

export function isDefaultAuxName(label: string): boolean {
  return DEFAULT_AUX_NAME.test(label.trim());
}
