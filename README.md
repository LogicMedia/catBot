# catBot

catBot watches for motion on a UniFi camera and tells you when an animal (usually the cat) is at the door.

When the camera reports motion over MQTT, catBot grabs a few snapshots and crops them to the doorway. It asks Google's Gemini Decision 1 model whether an animal is in the picture. If one is, and the door is closed, it sends you a Pushover alert with the photo and can play a spoken alert on a speaker (the "meowbell"). A small web page lets you change settings and watch a live log.

## How it works

1. **Motion arrives.** catBot subscribes to `MQTT_TOPIC` (default `/motion/+`), which matches every camera. A payload of `1` means motion. I use [mqtt-unifi-protect-bridge](https://github.com/terafin/mqtt-unifi-protect-bridge) to get motion from the cameras bridge to my local MQTT server.
2. **Heartbeat for every camera.** Any motion calls `heartbeat()`, which logs it and posts to `HEARTBEAT_URL` if set. (I have a side process that will alert me after a period of time without any heartbeat calls)
3. **The cat camera gets a closer look.** Only motion on `CAT_TOPIC` (default `/motion/deck_west`) goes further.
   - If the door opened or closed in the last `DOOR_COOLDOWN` seconds (default 8), the motion is skipped. This is usually someone letting the cat out. See [Door status over MQTT](#door-status-over-mqtt).
   - If the door is open right now, catBot takes one snapshot for the log but skips the Gemini check and doesn't alert. See step 4 for how it finds out.
   - Otherwise it fetches a snapshot from `SNAPSHOT_URL` and crops it to the doorway: by default from (1334, 400) to (1920, 800), set by `CROP` in `.env`.
   - It asks Gemini whether an animal is visible. If the answer's probability meets the **threshold**, it counts as an animal.
   - It tries up to **3 times, 2 seconds apart**, and stops at the first animal.
4. **Door check.** catBot checks whether the door is open when motion arrives (before asking Gemini), and again just before alerting. It only alerts when the door is closed.
   - It uses the door state from MQTT if it has received one.
   - Otherwise it asks the alarm panel (`ALARM_STATUS_URL`) about zone `DOOR_ZONE`. If the panel can't be reached, it assumes the door is closed.
   - It also checks the cooldown again, in case the door was used during the checks.
5. **Alerts.**
   - A Pushover alert is sent at the chosen priority, with the `PUSHOVER_SOUND` sound (default: the custom `meowbell`) and the cropped photo attached.
   - If **Ring** and/or **Announce** is on, `atlasAlert()` plays `RING_SOUND` and/or says `ALERT_MESSAGE` on the speaker through the TTS server.
   - A notification is published to the smartDial display over MQTT, at the chosen level.
   - There's at most one alert every `ALERT_COOLDOWN` seconds (default 30). Animals found sooner are logged as `no alert: last alert 12.3s ago`.

## Setup

Requires Node.js 22 or newer.

```bash
npm ci
cp .env.example .env   # then fill in the values below
npm start
```

The settings page is then at `http://<host>:8080/`.

### `.env`

| Variable | Purpose | Default |
|---|---|---|
| `MQTT_URL`, `MQTT_USERNAME`, `MQTT_PASSWORD` | MQTT broker connection | `mqtt://localhost:1883` |
| `MQTT_TOPIC` | Topics to subscribe to | `/motion/+` |
| `CAT_TOPIC` | The camera that gets the animal check. Its last part (e.g. `deck_west`) names snapshots and messages. | `/motion/deck_west` |
| `SNAPSHOT_URL` | Camera snapshot (JPEG) | `http://rpi4/snap.jpeg` |
| `CROP` | Area of the snapshot to check, as `x1,y1,x2,y2` (top-left and bottom-right corners, in pixels). An invalid value stops catBot at startup with an error. | `1334,400,1920,800` |
| `OUTPUT_DIR` | Where saved snapshots go | `snapshots` |
| `GEMINI_API_KEY` | Gemini key from [Google AI Studio](https://aistudio.google.com/api-keys) | none |
| `ANIMAL_THRESHOLD` | Starting threshold until changed in the web UI | `0.65` |
| `PUSHOVER_TOKEN`, `PUSHOVER_USER` | Pushover app token and user key | none |
| `ALARM_STATUS_URL`, `DOOR_ZONE` | Alarm panel status endpoint (used until a door message arrives over MQTT) and the door's zone number | `http://alarmdecoder:10080/status`, none. Leave `DOOR_ZONE` unset to skip all door checks. |
| `DOOR_TOPIC` | MQTT topic with the door's alarm events (JSON, `fault` true = open, false = closed). Wildcards (`+`, `#`) work; only `DOOR_ZONE` events count. Must not be under `/motion/`. | none |
| `DOOR_COOLDOWN` | Seconds after the door opens or closes during which cat-camera motion is ignored. `0` turns this off. | `8` |
| `TTS_SERVER` | Speaker server for `speak()`/`say()`, e.g. `http://atlas.lan:47145/alert/` | none |
| `ALERT_COOLDOWN` | Minimum seconds between alerts. Animals seen sooner are logged but not alerted. `0` turns this off. | `30` |
| `HEARTBEAT_URL` | Gets a POST on every motion event, with form fields `name` (`catBot`), `notes` (the MQTT topic) and `server` (hostname) | none |
| `SMARTDIAL_TOPIC` | MQTT topic the smartDial display listens on for notifications, e.g. `smartdial/notify` | none |
| `WEB_PORT` | Web UI port | `8080` |
| `BRAND_NAME` | Name shown on the web UI (page title, heading, home-screen name) | `catBot` |
| `FAVICON` | Icon set to use instead of the cat: the name of a folder in `icons/`, e.g. `raccoon` | none (the cat) |
| `ALERT_MESSAGE` | Spoken by Announce, and used as the Pushover title and message | `Cat at the door` |
| `RING_SOUND` | TTS server sound played by Ring | `meowbell` |
| `PUSHOVER_SOUND` | Pushover notification sound (built-in name or custom upload) | `meowbell` |

**Optional services:**
- **No `GEMINI_API_KEY`:** AI detection is skipped, so any cat-camera motion counts as an animal.
- **No Pushover keys:** Pushover alerts are skipped.
- **No `TTS_SERVER`:** spoken alerts are skipped.
- **No `HEARTBEAT_URL`:** heartbeat posts are skipped.
- **No `DOOR_ZONE`:** door checks are skipped (no door topic, no alarm panel, no cooldown), so it alerts regardless of the door.
- **No `SMARTDIAL_TOPIC`:** smartDial notifications are skipped.

catBot logs a notice at startup for each one that's missing.

## Web UI

The page at `/` has the settings, plus a live log of the last 20 lines with times in your browser's timezone. On the log:
- Cat-camera lines are marked ❗️.
- Motion checks include a small thumbnail of the crop.

Changes save immediately to `settings.json`, which isn't committed. If you change a setting from the API or another browser, open pages update within a few seconds.

| Setting | What it does |
|---|---|
| System | Turns cat-camera processing on or off (heartbeats continue) |
| Schedule | On: System runs only during the operating hours. Outside them it acts as if System were off: no snapshots, AI checks or alerts. It never changes the System switch itself. |
| Operating hours | Start and end, 24-hour `HH:MM`, in the server's local time. The start minute is included and the end minute isn't. An end before the start (`20:00`–`06:00`) runs past midnight; the same start and end means all day. |
| Use door status | On: alert only when the door is closed, and skip motion within `DOOR_COOLDOWN` seconds of the door being used. Off: always alert. |
| AI detection | Off: every cat-camera motion alerts, with no animal check |
| Save snapshots | Keep each crop in `snapshots/animal`, `snapshots/no_animal`, `snapshots/unchecked` (AI off) or `snapshots/door_open` (door open, AI skipped) |
| Meowbell: Ring | Play the meowbell sound on the speaker when alerting |
| Meowbell: Announce | Say "Cat at the door" on the speaker when alerting (after the bell, if Ring is on too) |
| Animal threshold | 0.0–1.0. Higher means fewer, more certain alerts. |
| Pushover alert level | −1 quiet, 0 normal, 1 high (bypasses quiet hours) |
| smartDial alert level | `off`, `whisper`, `info`, `warn` or `alert`. Off sends nothing to the display. |
| Speaker volume | −1 uses the speaker's default; 0–100 sets the volume for `say()` |

The page has favicons and an iPhone home-screen icon (in `icons/`), so "Add to Home Screen" shows the cat.

## Door status over MQTT

catBot reads the door's alarm events from `DOOR_TOPIC`. This is provided by a script I have tied to an [Alarm Decoder](http://www.alarmdecoder.com/), which is tied into my home securtiy alarm system. Each message is JSON like this:

```json
{"time":1795089563839,"fault":false,"zone":4,"delayed":true,"textMode":false,"msg":"Zone Back Door (4) has been restored."}
```

`fault` gives the door state: `true` means open, `false` means closed.
- **Logging:** every message on the topic is written to the log as received.
- **Wildcards:** `DOOR_TOPIC` can be a wildcard like `/home/security/ad/+`. If it is, only events whose `zone` matches `DOOR_ZONE` change the door state; other zones are just logged.
- **Bad messages:** messages that aren't JSON or don't have a true/false `fault` are ignored, with a warning in the log. catBot uses the door state in two ways:
- **Cooldown.** Cat-camera motion within `DOOR_COOLDOWN` seconds of the door opening or closing is skipped, and the log shows `motion skipped: door used 3.2s ago`. The timer runs from the most recent open *or* close, so holding the door open for a while still gets the full cooldown after you shut it.
- **Door state.** The latest state replaces the HTTP alarm panel check.

If no door message has arrived since catBot started, it behaves as before: there's no cooldown, and the door check goes to the alarm panel over HTTP.

Retained messages give catBot the current state when it connects, but they don't start the cooldown. Otherwise every restart or reconnect would look like the door being used.

Both only apply when **Use door status** is on.

## smartDial display

Alerts are published to `SMARTDIAL_TOPIC` as:

```json
{"title":"Cat Alert","body":"A cat is at the door","level":"info","icon":"cat"}
```

Messages aren't retained and use QoS 0, so a display that was offline doesn't show old alerts when it reconnects.

## Control API

There's no authentication, so anyone on the network can use it. A GET or POST works, and every call returns the full state:

```
/api/status                              read only
/api/system/on|off
/api/doorstatus/on|off
/api/ai/on|off
/api/snapshots/on|off
/api/meowbell/on|off                     Announce
/api/ring/on|off                         Ring (speaker bell)
/api/threshold/<0-1>
/api/priority/<-1|0|1>
/api/volume/<-1..100>
/api/smartdial/off|whisper|info|warn|alert   (error = alert)
/api/schedule/on|off
/api/hours/<HH:MM-HH:MM>                 e.g. /api/hours/06:00-22:00
```

```json
{"system":"on","doorstatus":"on","ai":"on","snapshots":"on","meowbell":"off","ring":"off","schedule":"off","threshold":0.65,"priority":0,"volume":-1,"smartdial":"info","hours":"06:00-22:00","inhours":true}
```

A bad value returns `400` with an `error` message and changes nothing.

The web page also uses these internal endpoints:

| Endpoint | Purpose |
|---|---|
| `GET` / `PUT /api/settings` | Read or change the settings (JSON) |
| `GET /api/logs` | Live log stream (server-sent events) |
| `GET /api/snap/<id>.jpg` | Recent crops, kept in memory for the log thumbnails |

## Files

| File | Contents |
|---|---|
| `index.js` | Everything: MQTT, detection, alerts, web server |
| `ui.html` | The settings and log page |
| `icons/` | `cat.svg` (the source) and the rendered favicons and home-screen icon. `icons/raccoon/` holds the raccoon set (`favicon.svg` is its source), used when `FAVICON=raccoon`. |
| `.env.example` | Template for `.env` |

## Running it permanently

On the Ubuntu VM, pm2 keeps catBot running and restarts it after a reboot:

```bash
pm2 start index.js --name catbot   # run from the project folder so .env is found
pm2 startup systemd                # then run the command it prints
pm2 save
```

Run `npm ci` on the VM itself rather than copying `node_modules`, because `sharp` installs platform-specific code. In Proxmox, enable **Start at boot** for the VM.

## Notes

- **Alarm panel port:** the alarm panel is on port 10080, which Node's `fetch` refuses to connect to (it's on the web standard's "bad ports" list). The door check therefore uses Node's `http` module instead.
- **Panel response format:** the panel returns its JSON wrapped in a string, so catBot decodes it twice.
- **Stale door state:** once a door message has arrived, catBot trusts the MQTT state and stops asking the alarm panel. If the publisher stops sending, the last state it sent is used.
- **Busy while checking:** while a check sequence runs (up to about 8 seconds), further cat-camera motion is ignored.

## License

[MIT](LICENSE)
