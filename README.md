# PC Panel (basic test build)

```
Phone/browser ──wss──▶ pc.bunnxr.com (Worker, behind Cloudflare Access) ──▶ Hub Durable Object ◀──wss── pc-agent.ps1 on each PC
```

The page shows a clock, CPU/RAM/uptime, launch buttons, a process list with End, and Windows notifications (vibrate + beep on Android).
The PC only makes an outbound connection, so no ports, Tailscale or tunnels are needed. PCs are picked by name in the dropdown.

---

## 1. Cloudflare dashboard

**A. Service token for the agent**
Zero Trust → Access → Service Auth → **Create Service Token** → name `pc-panel-agent`, duration Non-expiring (or 1 year).
Copy the **Client ID** and **Client Secret** now. The secret is shown only once.

**B. Access application**
Zero Trust → Access → Applications → **Add an application** → **Self-hosted**
- Name: `pc-panel`. Domain: `pc.bunnxr.com`, path left empty (covers everything)
- Policy 1: name `me`, action **Allow**, include **Emails** → your email
- Policy 2: name `agent`, action **Service Auth**, include **Service Token** → `pc-panel-agent`
- Save, then open the app's **Overview** and copy the **Application Audience (AUD) Tag**

**C. Team domain**
Zero Trust → Settings → Custom Pages (or the top of Settings) shows your team domain, e.g. `bunnxr.cloudflareaccess.com`.

**D. Custom domain (after the first deploy)**
Workers & Pages → pc-panel → Settings → Domains & Routes → **Add** → **Custom domain** → the hostname you want (e.g. `pc.bunnxr.com`). Cloudflare creates the DNS record. Use the same hostname in the Access application above.

## 2. Deploy the Worker

```bash
cd worker
# ACCESS_TEAM_DOMAIN and ACCESS_AUD are set in the dashboard (Settings → Variables and Secrets, type Text);
# wrangler.toml has keep_vars = true so deploys leave them alone. The domain is added in step 1D.
npm install
npx wrangler login
npx wrangler deploy
npx wrangler secret put AGENT_TOKEN
# paste the $AgentToken value from the top of agent/pc-agent.ps1
```

(Or in the dashboard: Workers & Pages → pc-panel → Settings → Variables and Secrets → Add → type **Secret**, name `AGENT_TOKEN`.)

The Worker refuses every request that doesn't carry a valid Access JWT (it fails closed), and `workers.dev` and preview URLs are off, so there's no unprotected address.

## 3. Run the agent on the PC (no installs)

Open `agent/pc-agent.ps1`, fill in `$AccessClientId` and `$AccessClientSecret` at the top (and `$Server` if your hostname differs), then:

```powershell
powershell -ExecutionPolicy Bypass -File .\pc-agent.ps1
```

Leave that window open while testing; Ctrl+C stops it. Works in Windows PowerShell 5.1 (built in) and PowerShell 7.

Open your domain on the phone and log in through Access. The PC should appear in the dropdown. Sound (and on iPhone, keep-screen-on) starts after your first tap anywhere on the page, because browsers block them until then.

## Adding buttons

Edit `$Actions` at the top of the script and restart it. Use either:
- `open = "..."`: an app (`chrome.exe`), a folder, a file, a URL or an `ms-settings:` URI
- `run = "program.exe"; args = "arguments"`: an exact command line

The page only sends the action **id**. Nothing the browser sends is run as a command.

If you edit the script, keep it saved as **UTF-8 with BOM** (VS Code: "Save with Encoding"), or Windows PowerShell 5.1 garbles the emoji icons.

## Notes and limits

- **Vibration** works on Android Chrome only. iOS has no vibration API for web pages, so on iPhone you get the beep and screen flash.
- Tap **Start panel** after every page load (browsers need a tap before allowing sound/vibration). Keep the phone on a charger: the page holds a screen wake lock.
- **Notifications** are read from `%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db`. Only apps that show Windows toasts are captured. If an app uses its own popup, it won't appear. Do Not Disturb may suppress them too.
- Stats are only sent while a panel is open; with no panel open the agent just idles and forwards notifications.
- Ending protected processes (svchost, explorer, lsass…) is blocked in the agent. Processes running as admin can't be ended unless the script runs elevated.
- Notifications are read with Windows' built-in `winsqlite3.dll`; if that fails the log says so and everything else keeps working.
- Logs: `agent/pc-agent.log` and `npx wrangler tail`.

## Troubleshooting the agent connection

| Log says | Fix |
|---|---|
| `status code '302'` / `'403'` | Service token headers rejected: check client ID/secret and that the `Service Auth` policy is on the app |
| `status code '401'` | `$AgentToken` doesn't match the `AGENT_TOKEN` secret |
| `status code '500'` | `ACCESS_AUD` / `ACCESS_TEAM_DOMAIN` not set, or `AGENT_TOKEN` secret missing |
