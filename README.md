# Tether

```
Phone/browser ──wss──▶ tether.bunnxr.com (Worker, behind Cloudflare Access) ──▶ Hub Durable Object (one per email) ◀──wss── agent on each PC
                                                                                                 (tether.bunnxr.com/ws/agent, Access bypass)
```

The page shows a clock, CPU/RAM/uptime, launch buttons, a process list with End, and Windows notifications (vibrate + beep on Android).
The PC only makes an outbound connection, so no ports, Tailscale or tunnels are needed.

**Who sees what:** every PC belongs to one email, chosen when its agent first runs. Someone logged in through Access with that email sees and controls only that email's PCs: one person can have many PCs, and nobody sees anyone else's. Each email gets its own Hub, so PCs, notifications and commands never cross between people.

---

## 1. Cloudflare dashboard

**A. Access application (the panel)**
Zero Trust → Access → Applications → **Add an application** → **Self-hosted**
- Name: `tether`. Domain: `tether.bunnxr.com`, path left empty (covers everything)
- Policy: name `people`, action **Allow**, include **Emails** → every email that should be able to log in
- Save, then open the app's **Overview** and copy the **Application Audience (AUD) Tag**

**B. Bypass for the agent connection (a second application)**
Zero Trust → Access → Applications → **Add an application** → **Self-hosted**
- Name: `tether-agent`. Domain: `tether.bunnxr.com`, path `ws/agent`
- Policy: name `bypass`, action **Bypass**, include **Everyone**

The more specific path wins, so only `/ws/agent` skips the login. The Worker checks agents itself (step 2).

**C. Team domain**
Zero Trust → Settings shows your team domain, e.g. `bunnxr.cloudflareaccess.com`.

**D. Custom domain (after the first deploy)**
Workers & Pages → pc-panel → Settings → Domains & Routes → **Add** → **Custom domain** → `tether.bunnxr.com`. Wait until it shows **Active** (the SSL certificate takes a few minutes).

## 2. Variables (dashboard)

Workers & Pages → pc-panel → Settings → **Variables and Secrets**:

| Name | Type | Value |
|---|---|---|
| `ACCESS_TEAM_DOMAIN` | Text | `bunnxr.cloudflareaccess.com` |
| `ACCESS_AUD` | Text | the AUD tag from step 1A |
| `BUNNXR_TOKEN` | Text or Secret | `ibunnxr@gmail.com` |
| `FRIEND_TOKEN` … | Text or Secret | one per person: the email they log in with |

Any variable whose name ends in `_TOKEN` and whose value is an email lets agents register under that email. Delete a variable to cut off that person's agents. Add the same email to the Access policy in step 1A so they can log in.

`wrangler.toml` has `keep_vars = true`, so deploys never touch these.

## 3. Deploy the Worker

```bash
npm install
npx wrangler login
npx wrangler deploy
```

`workers.dev` and preview URLs are off. Apart from `/ws/agent`, the Worker refuses every request without a valid Access login (it fails closed).

## 4. Run the agent on a PC (no installs, no admin)

In PowerShell:

```powershell
irm <raw link> | iex
```

**Settings menu.** The first run asks for the email of the person who will use this PC, then shows the settings. Every later run shows the saved settings for 5 seconds: press **S** to change them, **Enter** to start now, or nothing and it starts by itself.

```
  Tether agent settings
  1) Email            ibunnxr@gmail.com
  2) Power controls   on   lock / sleep / restart / shut down from the panel
  3) Clipboard sync   on   share this PC's clipboard text with the panel
  4) Start the agent
  Choose 1-4 (Enter = start):
```

Choices are saved in `%LOCALAPPDATA%\Tether\config.json`. Power controls and clipboard sync are on by default.

For scripts or shortcuts, the same can be set without the menu (`iex` can't pass parameters, so this uses the longer form):

```powershell
& ([scriptblock]::Create((irm <raw link>))) -Reset        # ask for the email again
& ([scriptblock]::Create((irm <raw link>))) -Power off    # or -Power on
```

`<raw link>` is the raw GitHub URL of `agent/agent.ps1`, https://raw.githubusercontent.com/bunnxr/tether/main/agent/agent.ps1, (or your shortener link that forwards to it). The script holds no secrets, so it can be public. It connects to `$Server` at the top (`wss://tether.bunnxr.com/ws/agent`). Leave the window open; Ctrl+C stops it. Use **Windows PowerShell 5.1** (the built-in blue one), where everything works. In PowerShell 7 the title and artist of what's playing can't be read; the media buttons still work through media keys.

A local copy also works: `powershell -ExecutionPolicy Bypass -File .\agent\agent.ps1`.

Open the domain on your phone and log in through Access. Your PCs appear in the dropdown. Sound (and on iPhone, keep-screen-on) starts after your first tap anywhere on the page, because browsers block them until then.

## Removing a PC

**Remove** next to the PC dropdown (tap twice) disconnects that PC and blocks its name for your email, so it can't reconnect. Blocked PCs are listed under Settings → **Removed PCs** with an **Allow** button. A real PC you allow again reconnects by itself within 30 seconds.

Agents prove their owner only by email. Someone who knows your email could connect a junk "PC" to your list, but they can't log in to your panel, see your PCs or control them. Remove it if that happens.

## What the panel shows and does

- **Stats:** CPU, RAM and GPU load with live charts, GPU temperature and memory (NVIDIA cards, through `nvidia-smi`, which comes with the driver), network down/up speed, free space on every local disk, uptime, the Windows version and the PC's local IP address (tap it to copy).
- **Now playing:** title, artist and app from the Windows media session, with previous / play-pause / next, the master volume slider, mute and microphone mute.
- **Launch:** the buttons from `$Actions`.
- **Power:** lock, sleep, restart, shut down and cancel. On by default and needs no admin rights; the PC owner can turn it off in the agent's settings menu (option 2). Every action needs two taps; restart and shut down wait 30 seconds (`$ShutdownDelay`) so they can be cancelled from the panel or with `shutdown /a`.
- **Clipboard:** the PC's clipboard text appears in the panel when it changes. **Sync clipboards** reads the phone's clipboard and compares both with what was last synced: if only the phone changed, its text goes to the PC; if only the PC changed, its text is copied to the phone; if both changed, it asks which to keep. **PC → phone** and **Phone → PC** copy one way. Browsers only let a page touch the phone's clipboard when you tap a button (and ask permission the first time), so the phone side can't sync on its own. Text only, up to 100,000 characters. Turn it off per PC in the agent's settings menu (option 3).
- **Theme:** Light, Dark or OLED (pure black) in Settings, saved on each device.

## Adding buttons

Edit `$Actions` near the top of `agent/agent.ps1` and push it; each PC picks it up the next time it runs the command. Use either:
- `open = "..."`: an app (`chrome.exe`), a folder, a file, a URL or an `ms-settings:` URI
- `run = "program.exe"; args = "arguments"`: an exact command line

The page only sends the action **id**. Nothing the browser sends is run as a command.

## Notes and limits

- **Vibration** works on Android Chrome only. iOS has no vibration API for web pages, so on iPhone you get the beep and screen flash.
- Keep the phone on a charger: the page holds a screen wake lock.
- **Time format** (12/24 hour) is in Settings and saved on each device.
- **Notifications** are read from `%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db`. Only apps that show Windows toasts are captured. Do Not Disturb may suppress them too.
- Stats are only sent while a panel is open; with no panel open the agent just idles and forwards notifications.
- Ending protected processes (svchost, explorer, lsass…) is blocked in the agent. Processes running as admin can't be ended unless the script runs elevated.
- Logs: `%LOCALAPPDATA%\Tether\agent.log` and `npx wrangler tail`.

## Troubleshooting the agent connection

| Log says | Fix |
|---|---|
| `status code '302'` | The `tether-agent` bypass application (step 1B) is missing or its path isn't `ws/agent` |
| `status code '401'` | The email isn't the value of any `*_TOKEN` variable. Add it, or run with `-Reset` to fix a typo |
| `status code '403'` | You removed this PC in the panel. Allow it under Settings → Removed PCs |
| SSL / handshake error | The custom domain's certificate isn't active yet (step 1D) |
