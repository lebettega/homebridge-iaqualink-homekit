# homebridge-iaqualink-homekit

Control a **Jandy iAquaLink** pool/spa system from **Apple Home / Siri** via Homebridge.

A TypeScript port of the protocol used by Home Assistant's
[`iaqualink`](https://github.com/home-assistant/core/tree/dev/homeassistant/components/iaqualink)
integration (library: [`flz/iaqualink-py`](https://github.com/flz/iaqualink-py)).

> **How it connects:** iAquaLink has no local API. The iAquaLink module on your
> network only talks to the Zodiac cloud, and the iPhone app, Home Assistant and
> this plugin all go through that cloud. You need internet access and your
> iAquaLink account. If you want control that works only on your local network,
> see [Local alternative](#local-alternative-aqualinkd).

## What shows up in HomeKit

| iAquaLink | HomeKit |
|---|---|
| Pool / Spa heater + set point + water temp | **Thermostat** (Off / Heat, target temp, current temp) |
| Pool pump, Spa (pump/valves), Solar heater | **Switch** |
| Aux circuits | **Switch**, or **Lightbulb** if it is a light (dimmable lights get 25% brightness steps) |
| OneTouch scenes (All Off, Spa Mode, …) | **Switch** |
| Air temperature (and water temp with no heater) | **Temperature Sensor** |

Notes:
- The panel blanks the water temperature when the pump is off; the plugin keeps showing the last reading.
- Aux circuits that still have factory names (`Aux3`, `Aux V1`, `Extra Aux`) are hidden by default.
- Turning a colour light on selects its first colour, as Home Assistant does. Choosing a colour is not supported yet.
- Only `iaqua` controllers (AquaLink RS/PDA panels with an iAquaLink 2.0/3.0 module) are supported for now. Other
  device types (eXO, iQPump, heat pumps, robots) are logged and skipped.

## 1. Check your account first (no Homebridge needed)

```bash
npm install && npm run build
AQUALINK_USERNAME='you@example.com' AQUALINK_PASSWORD='…' node dist/cli.js
```

This logs in, then lists your controllers (with their **type**), temperatures, aux circuits and OneTouch scenes, and
what will be hidden. You can also try a command:

```bash
node dist/cli.js --set aux_1 on        # or pool_pump / spa_heater / onetouch_2 …
node dist/cli.js --raw                 # dump the raw API responses (useful for bug reports)
```

## 2. Install into Homebridge

**Easiest:** in the Homebridge UI open **Plugins**, search for **iaqualink homekit** and click **Install**. (Once the
plugin is published to npm.)

**Raspberry Pi:** follow [docs/RASPBERRY_PI.md](docs/RASPBERRY_PI.md) for step-by-step install, configuration,
updates and troubleshooting.

Short version, on the Homebridge machine:

```bash
cd /var/lib/homebridge          # your Homebridge storage folder (~/.homebridge on manual installs)
npm install --save github:lebettega/homebridge-iaqualink-homekit
```

Then set the platform up in the Homebridge UI (the settings form comes from `config.schema.json`) or in `config.json`:

```json
{
  "platform": "IAquaLinkHomeKit",
  "name": "iAquaLink",
  "username": "you@example.com",
  "password": "…",
  "pollInterval": 30,
  "exclude": ["aux_3", "Sheer Dscnts"]
}
```

| Option | Default | |
|---|---|---|
| `pollInterval` | 30 | Seconds between cloud polls (minimum 15). Backs off automatically if the cloud rate-limits. |
| `exposeAirTemperature` | true | |
| `exposeOneTouch` | true | |
| `hideDefaultAuxNames` | true | Hide circuits still called `Aux3`, `Aux V1`, … |
| `exclude` | [] | Device keys or names to hide (the CLI lists them) |
| `serials` | [] | Only these controllers, if the account has several |

## Development

```bash
npm test          # unit tests against real captured API responses
npm run lint      # type-check
npm run build
```

Layout:

- `src/api/client.ts`: login, token refresh, signed device list
- `src/api/iaqua.ts`: the pool/spa controller: parsing screens and sending commands
- `src/platform.ts`: Homebridge discovery, accessory lifecycle, polling
- `src/accessories.ts`: HomeKit service mappings
- `src/cli.ts`: the stand-alone discovery tool

## Releasing

1. Add a `## X.Y.Z (date)` section at the top of `CHANGELOG.md`.
2. Set `"version": "X.Y.Z"` in `package.json` (or `npm version X.Y.Z --no-git-tag-version`).
3. Commit both and push to `main`.

The **Release** workflow sees a version with no release yet, creates the `vX.Y.Z` tag and the GitHub release (the
changelog section becomes the notes), and publishes to npm. npm publishing is skipped until either an `NPM_TOKEN` repository secret exists, or npm trusted publishing is set
up for `release.yml` and the repository variable `NPM_TRUSTED_PUBLISHING` is `true`.

## Local alternative: AqualinkD

If you want control that never leaves your network, [AqualinkD](https://github.com/aqualinkd/AqualinkD) talks straight
to the AquaLink panel over its RS-485 bus. It needs a small USB RS-485 adapter wired to the panel, usually on a
Raspberry Pi. It has its own Homebridge plugin (`homebridge-aqualinkd`). This plugin needs no extra hardware.

## Credits

Protocol knowledge comes from [iaqualink-py](https://github.com/flz/iaqualink-py) by Florent Thoumie (BSD-3-Clause).
See `NOTICE`. This project is not affiliated with Zodiac, Fluidra or Jandy.
