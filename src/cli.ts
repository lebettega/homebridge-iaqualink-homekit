#!/usr/bin/env node
/**
 * Log in, list controllers and devices, and optionally toggle one — without
 * Homebridge. Use it to check credentials and see what the plugin will expose.
 *
 *   AQUALINK_USERNAME=me@example.com AQUALINK_PASSWORD=... npx iaqualink-discover
 *   ... npx iaqualink-discover --raw              # dump raw API screens
 *   ... npx iaqualink-discover --set aux_1 on     # toggle a device
 */
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

import { AqualinkClient } from './api/client.js';
import { IaquaSystem, SUPPORTED_DEVICE_TYPES } from './api/iaqua.js';
import { isDefaultAuxName } from './settings.js';

async function prompt(question: string, hidden = false): Promise<string> {
  const output = new Writable({
    write(chunk, _enc, cb) {
      // While hidden, show the question but not what is typed.
      if (!hidden || String(chunk).startsWith(question)) {
        process.stdout.write(chunk);
      }
      cb();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
    if (hidden) {
      process.stdout.write('\n');
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const raw = args.includes('--raw');
  const setIdx = args.indexOf('--set');

  const username = process.env.AQUALINK_USERNAME || (await prompt('iAquaLink email: '));
  const password = process.env.AQUALINK_PASSWORD || (await prompt('iAquaLink password: ', true));
  const debug = args.includes('--debug');
  const client = new AqualinkClient(username, password, {
    debug: (m) => debug && console.error(`[debug] ${m}`),
    info: (m) => console.error(m),
    warn: (m) => console.error(`WARN ${m}`),
    error: (m) => console.error(`ERROR ${m}`),
  });

  const infos = await client.getSystems();
  console.log(`\n${infos.length} controller(s) on this account:\n`);

  for (const info of infos) {
    console.log(`• ${info.name}  serial=${info.serial_number}  type=${info.device_type}`);
    if (!SUPPORTED_DEVICE_TYPES.has(info.device_type)) {
      console.log('  (not supported yet — please share this type so it can be added)\n');
      continue;
    }
    const sys = new IaquaSystem(client, info);
    if (raw) {
      for (const cmd of ['get_home', 'get_devices', 'get_onetouch']) {
        const params: Record<string, string> =
          cmd === 'get_home' ? { attached_test: 'true', country: client.country } : {};
        console.log(`\n--- ${cmd}\n${JSON.stringify(await sys.command(cmd, params), null, 2)}`);
      }
    }
    await sys.refresh();
    console.log(`  status=${sys.status}  units=°${sys.tempUnit}  system_type=${sys.systemType}`);
    if (!sys.isOnline()) {
      continue;
    }

    const t = (k: 'pool_temp' | 'spa_temp' | 'air_temp') =>
      sys.temperatureIsLive(k) ? `${sys.temperature(k)}°` : '—';
    console.log(`  pool ${t('pool_temp')} (set ${sys.home.pool_set_point || '—'}, heater=${sys.home.pool_heater || '—'})`);
    if (sys.systemType !== '1') {
      console.log(`  spa  ${t('spa_temp')} (set ${sys.home.spa_set_point || '—'}, heater=${sys.home.spa_heater || '—'})`);
    }
    console.log(`  air  ${t('air_temp')}`);
    for (const k of ['pool_pump', 'spa_pump', 'solar_heater', 'freeze_protection']) {
      if (sys.has(k)) {
        console.log(`  ${k.padEnd(18)} ${sys.home[k]}`);
      }
    }
    console.log('\n  Aux circuits:');
    for (const d of sys.aux.values()) {
      const hidden = isDefaultAuxName(d.label) ? '  (hidden by default: factory name)' : '';
      console.log(`    ${d.key.padEnd(9)} ${d.label.padEnd(18)} ${d.kind.padEnd(10)} ${d.state === '1' ? 'ON ' : 'off'}${hidden}`);
    }
    if (sys.oneTouch.size) {
      console.log('\n  OneTouch scenes:');
      for (const s of sys.oneTouch.values()) {
        console.log(`    ${s.key.padEnd(11)} ${s.label.padEnd(18)} ${s.state === '1' ? 'ON' : 'off'}`);
      }
    }

    if (setIdx >= 0) {
      const key = args[setIdx + 1] ?? '';
      const on = (args[setIdx + 2] ?? '').toLowerCase() === 'on';
      console.log(`\n  Setting ${key} -> ${on ? 'on' : 'off'} …`);
      if (key.startsWith('aux_')) {
        const dev = sys.aux.get(key);
        if (dev?.kind === 'dimmable') await sys.setDimmer(key, on ? 100 : 0);
        else if (dev?.kind === 'colorLight') await sys.setColorLight(key, on);
        else await sys.setAux(key, on);
      } else if (key.startsWith('onetouch_')) {
        await sys.setOneTouch(key, on);
      } else {
        await sys.setHomeSwitch(key, on);
      }
      await sys.refresh();
      const now = key.startsWith('aux_')
        ? sys.aux.get(key)?.state
        : key.startsWith('onetouch_')
          ? sys.oneTouch.get(key)?.state
          : sys.home[key];
      console.log(`  ${key} is now ${now}`);
    }
    console.log();
  }
}

main().catch((e: Error) => {
  console.error(`\nFailed: ${e.message}`);
  process.exit(1);
});
