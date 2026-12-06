# Running on a Raspberry Pi with Homebridge

These steps assume the official **Homebridge Raspberry Pi image**, or any Pi where Homebridge was installed with
`hb-service`. The plugin isn't on npm yet, so you install it straight from GitHub. npm builds it during the install.

## 0. Open a terminal on the Pi

Pick one:

- **Homebridge UI** (easiest): open `http://homebridge.local:8581` (or `http://<pi-ip>:8581`), then the **⋮** menu
  (top right), then **Terminal**. If Terminal isn't listed, turn on terminal access under **Settings** first.
- **SSH**: `ssh pi@homebridge.local` (your username may differ), then run `sudo hb-shell`. This drops you into
  `/var/lib/homebridge` as the `homebridge` user with Homebridge's own Node/npm.

Check Node (needs 22 or newer; current Homebridge images ship 22 or 24):

```bash
node -v
```

## 1. Install the plugin

```bash
cd /var/lib/homebridge
npm install --save github:lebettega/homebridge-iaqualink-homekit
```

The first install takes a minute or two on a Pi, because npm compiles the TypeScript.

> **Private repository?** The Pi then needs GitHub credentials. The simplest fix is to make the repo public; it
> contains no secrets. Otherwise, on any computer with access, run `npm pack` in the project folder. Copy the
> resulting `homebridge-iaqualink-homekit-0.1.0.tgz` to the Pi (for example with `scp`) and run
> `npm install --save ./homebridge-iaqualink-homekit-0.1.0.tgz` in `/var/lib/homebridge`.

## 2. Check your iAquaLink login (optional, recommended)

```bash
node /var/lib/homebridge/node_modules/homebridge-iaqualink-homekit/dist/cli.js
```

It asks for your iAquaLink email and password; the password isn't shown as you type. It then lists your pool
controller, temperatures, aux circuits and OneTouch scenes. Every line it prints with a key like `aux_1` or
`onetouch_2` becomes a HomeKit accessory, unless it is marked "hidden".

If it says `type=` something other than `iaqua`, the controller isn't supported yet. Open an issue with that output.

## 3. Configure

In the Homebridge UI go to **Plugins**, find **iAquaLink (Jandy) for HomeKit**, then **⋮**, then **Plugin Config**.
Enter your iAquaLink email and password, then **Save**.

Or add this to `config.json` (UI, then **⋮**, then **JSON Config**) inside `"platforms": [ … ]`:

```json
{
  "platform": "IAquaLinkHomeKit",
  "name": "iAquaLink",
  "username": "you@example.com",
  "password": "your-iaqualink-password"
}
```

## 4. Restart Homebridge

Use the restart button (top right of the UI), or `sudo hb-service restart` over SSH.

Then open the **Logs** page. You should see:

```
[iAquaLink] Logged in to iAquaLink cloud
[iAquaLink] Found "<your pool>" (Online, … aux, … OneTouch)
[iAquaLink] Added Pool Heater
[iAquaLink] Added Pool Pump
…
```

The accessories appear in the Apple Home app under your Homebridge bridge. If Homebridge isn't paired yet, scan
the QR code on the Homebridge UI status page with the Home app.

### Optional: run it as a child bridge

Under **Plugins**, then **⋮**, then **Bridge Settings**, turn the plugin into a *child bridge*. It then runs in its
own process, so a cloud outage or crash can't slow down your other accessories. You pair the child bridge
separately in the Home app, using the QR code shown there.

## Updating

```bash
cd /var/lib/homebridge
npm install --save github:lebettega/homebridge-iaqualink-homekit
sudo hb-service restart   # or use the UI restart button
```

## Troubleshooting

| Log message | Meaning / fix |
|---|---|
| `rejected the username/password` | Wrong credentials. Use exactly what works in the iAquaLink app. Retries every 10 min. |
| `is Offline` | The iAquaLink module lost its internet connection. Check it in the iAquaLink app. Accessories show "No Response" until it's back. |
| `Rate-limited by iAquaLink` | Polling too often. The plugin backs off on its own; raise `pollInterval` if it keeps happening. |
| `Skipping "…" (type "…")` | That controller type isn't supported yet. Share the type. |
| Accessories show "No Response" | Check the Logs page. Most often the controller is offline or the cloud is unreachable from the Pi. |

For more detail, turn on **Homebridge Debug Mode** (UI, then **Settings**), restart, and the plugin logs every API
call (without your password).

## Uninstall

```bash
cd /var/lib/homebridge && npm uninstall --save homebridge-iaqualink-homekit
```

Remove the `IAquaLinkHomeKit` block from `config.json`, then restart.
