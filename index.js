import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import mqtt from 'mqtt';
import sharp from 'sharp';
import { GoogleGenAI } from '@google/genai';

try {
  process.loadEnvFile('.env');
} catch {
  console.warn('No .env file found; using process environment only.');
}

const {
  MQTT_URL = 'mqtt://localhost:1883',
  MQTT_USERNAME,
  MQTT_PASSWORD,
  MQTT_TOPIC = '/home/motion/+',
  SNAPSHOT_URL = 'http://camera/snap.jpeg',
  OUTPUT_DIR = 'snapshots',
  GEMINI_API_KEY,
  ANIMAL_THRESHOLD = '0.65',
  PUSHOVER_TOKEN,
  PUSHOVER_USER,
  ALARM_STATUS_URL = 'http://alarmdecoder:10080/status',
  DOOR_ZONE,
  DOOR_TOPIC,
  DOOR_COOLDOWN = '8',
  ALERT_COOLDOWN = '30',
  CROP,
  WEB_PORT = '8080',
  TTS_SERVER,
  HEARTBEAT_URL,
  SMARTDIAL_TOPIC,
  ALERT_MESSAGE = 'Cat at the door', // spoken by Announce, and the Pushover title/message
  RING_SOUND = 'meowbell', // TTS server sound played by Ring
  PUSHOVER_SOUND = 'meowbell', // Pushover sound name (built-in or uploaded to the account)
  BRAND_NAME = 'catBot', // name shown on the web UI
  FAVICON, // optional icon set in icons/<name>/ (e.g. raccoon) served in place of the cat
} = process.env;

// ---- Log capture: keeps the last LOG_LINES console lines and streams them to the web UI ----
// Installed after the process.env dump above so secrets aren't sent to the browser.
const LOG_LINES = 20;
const logBuffer = [];
const logClients = new Set();
const terminal = {};

// extra: optional { camera, img } — camera tags the line, img is a key into recentSnaps.
function record(level, msg, extra = {}) {
  const entry = { t: Date.now(), level, msg, ...extra };
  terminal[level](`${new Date(entry.t).toLocaleString()} ${msg}`);
  logBuffer.push(entry);
  if (logBuffer.length > LOG_LINES) logBuffer.shift();
  for (const res of logClients) res.write(`event: line\ndata: ${JSON.stringify(entry)}\n\n`);
}

for (const level of ['log', 'warn', 'error']) {
  terminal[level] = console[level].bind(console);
  console[level] = (...args) => record(level, util.format(...args));
}

// Last few deck crops kept in memory for the log thumbnails (served at /api/snap/<id>.jpg).
const recentSnaps = new Map();
let snapCounter = 0;
function keepSnap(jpeg) {
  const id = String(++snapCounter);
  recentSnaps.set(id, jpeg);
  for (const key of recentSnaps.keys()) {
    if (recentSnaps.size <= LOG_LINES) break;
    recentSnaps.delete(key); // Map iterates oldest first
  }
  return id;
}

// Optional services: anything missing from .env is skipped (noted once here at startup).
const ai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY, apiVersion: 'v1beta' }) : null;
const pushoverEnabled = Boolean(PUSHOVER_TOKEN && PUSHOVER_USER);
if (!ai) console.warn('GEMINI_API_KEY not set: AI detection skipped (any deck motion counts as an animal)');
if (!pushoverEnabled) console.warn('PUSHOVER_TOKEN/PUSHOVER_USER not set: Pushover alerts skipped');
if (!TTS_SERVER) console.warn('TTS_SERVER not set: speak()/say() skipped');
if (!HEARTBEAT_URL) console.warn('HEARTBEAT_URL not set: heartbeat posts skipped');
const doorEnabled = Boolean(DOOR_ZONE);
if (!doorEnabled) console.warn('DOOR_ZONE not set: door checks skipped (alerts regardless of the door)');
if (!SMARTDIAL_TOPIC) console.warn('SMARTDIAL_TOPIC not set: smartDial notifications skipped');

// BRAND_NAME, escaped for the {{BRAND}} placeholders in ui.html.
const BRAND_HTML = BRAND_NAME.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Icons come from icons/ (the cat), or from icons/<FAVICON>/ when that folder exists.
// The cat's SVG is icons/cat.svg; in an override folder it's favicon.svg. Other names are the same.
const ICON_OVERRIDE = await (async () => {
  if (!FAVICON) return null;
  const dir = new URL(`./icons/${FAVICON}/`, import.meta.url);
  const ok = /^[a-z0-9_-]+$/i.test(FAVICON) && (await fs.stat(dir).then((st) => st.isDirectory(), () => false));
  if (!ok) {
    console.warn(`FAVICON=${FAVICON}: no icons/${FAVICON}/ folder, using the default cat icons`);
    return null;
  }
  console.log(`FAVICON=${FAVICON}: serving icons from icons/${FAVICON}/`);
  return dir;
})();
const iconFile = (file) =>
  ICON_OVERRIDE
    ? new URL(file === 'cat.svg' ? 'favicon.svg' : file, ICON_OVERRIDE)
    : new URL(`./icons/${file}`, import.meta.url);

// Fingerprint of the icon set in use, added to the icon links in ui.html as ?v=…, so a different
// set (or a redrawn icon) gets new URLs and browsers and iOS don't keep showing a cached one.
const ICON_VERSION = createHash('sha1')
  .update(await fs.readFile(iconFile('apple-touch-icon.png')))
  .update(await fs.readFile(iconFile('favicon-32.png')))
  .digest('hex')
  .slice(0, 10);

// ---- Runtime settings (edited from the web UI, persisted to settings.json) ----
const SETTINGS_FILE = new URL('./settings.json', import.meta.url);
const UI_FILE = new URL('./ui.html', import.meta.url);

// Icons served from icons/. iOS also asks for /apple-touch-icon*.png on its own, and some
// browsers ask for /favicon.ico regardless of the page's <link> tags (a PNG is fine there).
const ICONS = {
  '/favicon.svg': ['cat.svg', 'image/svg+xml'],
  '/favicon-32.png': ['favicon-32.png', 'image/png'],
  '/favicon-16.png': ['favicon-16.png', 'image/png'],
  '/favicon.ico': ['favicon-32.png', 'image/png'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
  '/apple-touch-icon-precomposed.png': ['apple-touch-icon.png', 'image/png'],
};

// smartDial notification levels, as the display's firmware names them; 'off' sends nothing.
const DIAL_LEVELS = ['off', 'whisper', 'info', 'warn', 'alert'];

let settings = {
  enabled: true, // whole system on/off
  useDoorStatus: true, // only alert when the door is closed
  useAI: true, // off = every deck motion counts as an animal
  threshold: Number(ANIMAL_THRESHOLD),
  priority: 0, // Pushover priority: -1, 0, or 1
  saveSnapshots: true, // write crops to OUTPUT_DIR
  meowbell: false, // call atlasAlert() on an animal detection
  ring: false, // play the meowbell sound on the speaker (meowbell = Announce: say "Cat at the door")
  volume: -1, // say() volume 0–100; -1 = don't send, use the TTS server's default
  smartDial: 'info', // one of DIAL_LEVELS
  schedule: false, // only run during operating hours (scheduleStart–scheduleEnd, server time)
  scheduleStart: '06:00', // 24-hour HH:MM
  scheduleEnd: '22:00', // HH:MM; earlier than start = runs past midnight; same as start = all day
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

// True if the schedule is off, or `now` (server local time) is inside the operating hours.
// The start minute is inside, the end minute is not.
function withinHours(s, now = new Date()) {
  if (!s.schedule) return true;
  const t = now.getHours() * 60 + now.getMinutes();
  const start = minutesOf(s.scheduleStart);
  const end = minutesOf(s.scheduleEnd);
  if (start === end) return true;
  return start < end ? t >= start && t < end : t >= start || t < end;
}

// Whether cat-camera motion is being processed right now: System on and inside operating hours.
const running = (s = settings) => s.enabled && withinHours(s);

// Settings as sent to the web page: the saved ones plus the live schedule state and server time.
function publicSettings() {
  const now = new Date();
  const serverTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  return { ...settings, inHours: withinHours(settings, now), serverTime };
}

// Validates a partial update; returns the cleaned fields or throws.
function validateSettings(input) {
  const out = {};
  for (const key of ['enabled', 'useDoorStatus', 'useAI', 'saveSnapshots', 'meowbell', 'ring', 'schedule']) {
    if (key in input) {
      if (typeof input[key] !== 'boolean') throw new Error(`${key} must be true or false`);
      out[key] = input[key];
    }
  }
  if ('threshold' in input) {
    const t = Number(input.threshold);
    if (!Number.isFinite(t) || t < 0 || t > 1) throw new Error('threshold must be 0.0–1.0');
    out.threshold = t;
  }
  if ('priority' in input) {
    const p = Number(input.priority);
    if (![-1, 0, 1].includes(p)) throw new Error('priority must be -1, 0, or 1');
    out.priority = p;
  }
  if ('volume' in input) {
    const v = Number(input.volume);
    if (!Number.isInteger(v) || v < -1 || v > 100) throw new Error('volume must be a whole number from -1 to 100');
    out.volume = v;
  }
  for (const key of ['scheduleStart', 'scheduleEnd']) {
    if (key in input) {
      const v = String(input[key]).trim();
      if (!HHMM.test(v)) throw new Error(`${key} must be a 24-hour time like 06:00 or 22:30`);
      out[key] = v;
    }
  }
  if ('smartDial' in input) {
    const level = input.smartDial === 'error' ? 'alert' : input.smartDial; // the display calls it "alert"
    if (!DIAL_LEVELS.includes(level)) throw new Error(`smartDial must be one of: ${DIAL_LEVELS.join(', ')}`);
    out.smartDial = level;
  }
  return out;
}

try {
  settings = { ...settings, ...validateSettings(JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8'))) };
} catch (err) {
  if (err.code !== 'ENOENT') console.error('Ignoring bad settings.json:', err.message);
}

async function saveSettings() {
  const tmp = new URL('./settings.json.tmp', import.meta.url);
  await fs.writeFile(tmp, JSON.stringify(settings, null, 2));
  await fs.rename(tmp, SETTINGS_FILE);
}

// Only this camera's motion gets the snapshot + animal check.
const CAT_TOPIC = process.env.CAT_TOPIC || '/motion/deck_west';
const CAT_CAMERA = CAT_TOPIC.split('/').pop(); // e.g. "deck_west"
const CAT_CAMERA_NAME = CAT_CAMERA.replace(/[_-]+/g, ' '); // e.g. "deck west", for messages

// Region to isolate, from CROP="x1,y1,x2,y2" (top-left and bottom-right corners, in pixels).
const REGION = ((crop = CROP || '1334,400,1920,800') => {
  const n = crop.split(',').map((v) => Number(v.trim()));
  const [x1, y1, x2, y2] = n;
  if (n.length !== 4 || !n.every((v) => Number.isInteger(v) && v >= 0) || x2 <= x1 || y2 <= y1) {
    console.error(`Invalid CROP "${crop}": expected x1,y1,x2,y2 with x2 > x1 and y2 > y1, e.g. 1334,400,1920,800`);
    process.exit(1);
  }
  return { left: x1, top: y1, width: x2 - x1, height: y2 - y1 };
})();

let busy = false;

async function captureAndCrop() {
  const res = await fetch(SNAPSHOT_URL, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Snapshot request failed: ${res.status} ${res.statusText}`);
  const full = Buffer.from(await res.arrayBuffer());

  return sharp(full).extract(REGION).jpeg({ quality: 90 }).toBuffer();
}

async function detectAnimal(jpeg) {
  const result = await ai.decisions.create({
    model: 'gemini-decision-1',
    input: [{ type: 'image', data: jpeg.toString('base64'), mime_type: 'image/jpeg' }],
    questions: {
      has_animal: {
        type: 'noul',
        instructions: 'Is there an animal other than a bird visible in this image? Birds do not count.',
        criteria: {
          true_description:
            'A cat, dog, raccoon, squirrel, or any other non-bird animal is visible, even partially.',
          false_description:
            'No animal other than birds: only birds, the deck, furniture, plants, shadows, lighting changes, or people.',
        },
      },
    },
  });
  return result.answers.has_animal.noul; // P(yes), 0.01–0.99
}

// Returns true only if the alarm panel positively reports the door zone as open.
// Missing zone, bad response, or unreachable panel => treated as closed.
// Uses node:http rather than fetch: fetch refuses port 10080 (on the spec's "bad ports" list).
function httpGetText(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve(body));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// Door state from DOOR_TOPIC: a JSON alarm event whose "fault" is true (open) or false (closed),
// e.g. {"time":...,"fault":false,"zone":4,...,"msg":"Zone ... has been restored."}.
// null until the first message arrives, in which case the HTTP alarm panel check is used instead.
const DOOR_COOLDOWN_MS = Math.max(0, Number(DOOR_COOLDOWN) || 0) * 1000;
let mqttDoorOpen = null;
let lastDoorChangeAt = 0; // last open/close seen live (retained messages don't count)

// True if `topic` matches the MQTT subscription `filter` (supports + and # wildcards).
function topicMatches(filter, topic) {
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length || (f[i] !== '+' && f[i] !== t[i])) return false;
  }
  return f.length === t.length;
}

// Every message on DOOR_TOPIC is logged. Only events for DOOR_ZONE change the door state
// (DOOR_TOPIC may be a wildcard that carries other zones too).
function handleDoorMessage(topic, payload, retain) {
  const text = payload.toString().trim();
  const short = text.length > 300 ? text.slice(0, 300) + '…' : text;
  let event;
  try {
    event = JSON.parse(text);
  } catch {
    console.warn(`Ignoring non-JSON ${topic} payload`);
    return;
  }
  if (event?.zone !== undefined && String(event.zone) !== DOOR_ZONE) return; // another zone
  record('log', `mqtt ${topic}${retain ? ' (retained)' : ''}: ${short}`, { camera: 'door' });
  if (typeof event?.fault !== 'boolean') {
    console.warn(`Ignoring ${topic} payload without a true/false "fault"`);
    return;
  }
  mqttDoorOpen = event.fault;
  const state = event.fault ? 'open' : 'closed';
  const note = typeof event.msg === 'string' && event.msg ? `: ${event.msg}` : '';
  if (retain) {
    // Just the last known state on (re)connect, not a live change, so no cooldown.
    record('log', `door ${state} (mqtt, retained, no cooldown)${note}`, { camera: 'door' });
    return;
  }
  lastDoorChangeAt = Date.now();
  record('log', `door ${state} (mqtt)${note}`, { camera: 'door' });
}

// Seconds since the door last opened or closed, if within DOOR_COOLDOWN; otherwise null.
function doorCooldownLeft() {
  if (!DOOR_COOLDOWN_MS || !lastDoorChangeAt) return null;
  const ago = Date.now() - lastDoorChangeAt;
  return ago < DOOR_COOLDOWN_MS ? ago / 1000 : null;
}

async function isDoorOpen() {
  if (mqttDoorOpen !== null) return mqttDoorOpen;
  try {
    let zones = JSON.parse(await httpGetText(ALARM_STATUS_URL, 5_000));
    if (typeof zones === 'string') zones = JSON.parse(zones); // endpoint double-encodes its JSON
    const zone = Array.isArray(zones) ? zones.find((z) => String(z.zone) === DOOR_ZONE) : undefined;
    return zone?.open === true;
  } catch (err) {
    console.error('Alarm status check failed, assuming door closed:', err.message);
    return false;
  }
}

// category: 'animal' | 'no_animal' | 'unchecked' (AI off) | 'door_open' (AI skipped). probability is null when AI is off.
async function saveCrop(jpeg, category, probability) {
  // Sorted into folders so you can review and tune the threshold.
  const dir = path.join(OUTPUT_DIR, category);
  await fs.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = probability == null ? '' : `_p${probability.toFixed(2)}`;
  const file = path.join(dir, `${CAT_CAMERA}_${stamp}${suffix}.jpg`);
  await fs.writeFile(file, jpeg);
  return file;
}

// POSTs name/notes/server as form fields to HEARTBEAT_URL, if set.
async function sendAPIHeartbeat(zone) {
  if (!HEARTBEAT_URL) return; // not configured (noted at startup)
  try {
    const res = await fetch(HEARTBEAT_URL, {
      method: 'POST',
      body: new URLSearchParams({ name: 'catBot', notes: zone, server: os.hostname() }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.error(`Error posting to heartbeat: ${res.status} ${res.statusText}`);
  } catch (err) {
    console.error('Error posting to heartbeat:', err.message);
  }
}

// probability is null when AI detection is off (alerting on any motion).
async function notifyAnimal(jpeg, probability, priority) {
  if (!pushoverEnabled) return; // not configured (noted at startup)
  const form = new FormData();
  form.append('token', PUSHOVER_TOKEN);
  form.append('user', PUSHOVER_USER);
  form.append('priority', String(priority));
  form.append('sound', PUSHOVER_SOUND);
  form.append('title', ALERT_MESSAGE);
  const detail = probability == null ? 'AI detection off' : `p=${probability.toFixed(2)}`;
  form.append('message', `${ALERT_MESSAGE} (${CAT_CAMERA_NAME}, ${detail}).`);
  form.append('attachment', new Blob([jpeg], { type: 'image/jpeg' }), `${CAT_CAMERA}.jpg`);
  try {
    const res = await fetch('https://api.pushover.net/1/messages.json', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) console.error(`Pushover failed: ${res.status} ${await res.text()}`);
  } catch (err) {
    console.error('Pushover failed:', err.message);
  }
}

const client = mqtt.connect(MQTT_URL, {
  username: MQTT_USERNAME || undefined,
  password: MQTT_PASSWORD || undefined,
  reconnectPeriod: 5000,
});

client.on('connect', () => {
  console.log(`Connected to ${MQTT_URL}`);
  client.subscribe(MQTT_TOPIC, (err) => {
    if (err) console.error(`Subscribe to ${MQTT_TOPIC} failed:`, err.message);
    else console.log(`Subscribed to ${MQTT_TOPIC}`);
  });
  if (doorEnabled && DOOR_TOPIC) {
    client.subscribe(DOOR_TOPIC, (err) => {
      if (err) console.error(`Subscribe to ${DOOR_TOPIC} failed:`, err.message);
      else console.log(`Subscribed to ${DOOR_TOPIC}`);
    });
  }
});


// Asks the TTS server to speak `text`: GET TTS_SERVER + text, with spaces turned into dashes.
async function speak(text) {
  if (!TTS_SERVER) return; // not configured (noted at startup)
  const slug = encodeURIComponent(text.trim().replace(/\s+/g, '-'));
  try {
    const res = await fetch(TTS_SERVER + slug, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) console.error(`speak() failed: ${res.status} ${res.statusText}`);
  } catch (err) {
    console.error('speak() failed:', err.message);
  }
}

// Plays sounds and/or speech in order on the TTS server: POST <TTS_SERVER host>/say.
// items: array of { sound: 'ding' } or { text: 'Hello' }; a plain string counts as text.
// options: { volume, overrideVolume, force } — only the ones you pass are sent, except that
// volume falls back to the web UI's volume setting (-1 there = leave it out entirely).
// Examples:
//   say([{ sound: 'ding' }]);
//   say([{ sound: 'ding' }, 'Hello there', { sound: 'rimshot' }], { volume: 50 });
async function say(items, { volume, overrideVolume, force } = {}) {
  if (!TTS_SERVER) return; // not configured (noted at startup)
  const list = (Array.isArray(items) ? items : [items]).map((item) =>
    typeof item === 'string' ? { text: item } : item,
  );
  const body = { say: list };
  if (volume === undefined && settings.volume >= 0) volume = settings.volume;
  if (volume !== undefined) body.volume = volume;
  if (overrideVolume !== undefined) body.overrideVolume = overrideVolume;
  if (force !== undefined) body.force = force;
  try {
    const url = new URL('/say', TTS_SERVER); // same host and port as TTS_SERVER
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) console.error(`say() failed: ${res.status} ${res.statusText}`);
  } catch (err) {
    console.error('say() failed:', err.message);
  }
}

// Meowbell on the speaker: called on an animal detection when Ring and/or Announce is on.
// Ring plays RING_SOUND; Announce says ALERT_MESSAGE (after the sound if both).
async function atlasAlert({ ring, announce }) {
  console.log(`meowbell: atlasAlert(${[ring && 'ring', announce && 'announce'].filter(Boolean).join(' + ')})`);
  // await speak("meowbell");
  const items = [];
  if (ring) items.push({ sound: RING_SOUND });
  if (announce) items.push(ALERT_MESSAGE);
  await say(items); // volume comes from the web UI setting

}

// Called for motion on any camera.
function heartbeat(topic) {
  const camera = topic.split('/').pop();
  // TODO: implement
  record('log', `heartbeat: motion on ${camera}`, { camera, flag: topic === CAT_TOPIC });
  sendAPIHeartbeat(topic);
}

client.on('message', async (topic, payload, packet) => {
  if (doorEnabled && DOOR_TOPIC && topicMatches(DOOR_TOPIC, topic)) return handleDoorMessage(topic, payload, packet.retain);
  if (payload.toString().trim() !== '1') return;

  heartbeat(topic);

  if (topic !== CAT_TOPIC) return;
  if (!running()) return; // system switched off in the web UI, or outside operating hours
  const useDoor = settings.useDoorStatus && doorEnabled; // no DOOR_ZONE => door check off
  if (useDoor && skipForDoor('motion skipped')) return;
  if (busy) return; // skip if a capture is already in progress
  busy = true;
  const s = { ...settings, useDoorStatus: useDoor }; // one consistent set of settings for this event
  try {
    // Door already open: someone's there, so take one snapshot for the log but skip Gemini.
    if (s.useDoorStatus && (await isDoorOpen())) {
      await snapshotDoorOpen(s);
      return;
    }
    // Up to CHECK_ATTEMPTS snapshots, CHECK_INTERVAL_MS apart; stop at the first animal.
    for (let attempt = 1; attempt <= CHECK_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        await sleep(CHECK_INTERVAL_MS);
        if (!running()) break; // switched off, or operating hours ended, mid-sequence
      }
      const found = await checkOnce(s, attempt);
      if (found) {
        await alertIfDoorClosed(s, found);
        break;
      }
    }
  } finally {
    busy = false;
  }
});

// Logs and returns true if the door opened or closed within DOOR_COOLDOWN seconds
// (e.g. someone just let the cat out, and the motion is them).
function skipForDoor(what) {
  const ago = doorCooldownLeft();
  if (ago === null) return false;
  record('log', `${what}: door used ${ago.toFixed(1)}s ago`, { camera: CAT_CAMERA, flag: true });
  return true;
}

const CHECK_ATTEMPTS = 3;
const CHECK_INTERVAL_MS = 2000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One snapshot for the log (and snapshots/door_open, if saving), with no animal check or alert.
async function snapshotDoorOpen(s) {
  try {
    const cropped = await captureAndCrop();
    const file = s.saveSnapshots ? await saveCrop(cropped, 'door_open', null) : null;
    record('log', `motion -> door open, AI check skipped, ${file ? `saved ${file}` : 'not saved'}`, {
      camera: CAT_CAMERA,
      flag: true,
      img: keepSnap(cropped),
    });
  } catch (err) {
    record('error', `Capture failed (door open): ${err.message}`, { camera: CAT_CAMERA, flag: true });
  }
}

// One snapshot + animal check. Returns { cropped, probability } if an animal was found
// (or AI is off, where any motion counts), otherwise null. Never throws.
async function checkOnce(s, attempt) {
  const tag = `(${attempt}/${CHECK_ATTEMPTS})`;
  try {
    const cropped = await captureAndCrop();
    const useAI = s.useAI && ai !== null; // no GEMINI_API_KEY => behave as if AI were off
    let probability = null;
    let isAnimal = true; // AI off => any motion counts
    if (useAI) {
      probability = await detectAnimal(cropped);
      isAnimal = probability >= s.threshold;
    }
    const category = !useAI ? 'unchecked' : isAnimal ? 'animal' : 'no_animal';
    const file = s.saveSnapshots ? await saveCrop(cropped, category, probability) : null;
    const result = useAI
      ? `${isAnimal ? 'ANIMAL' : 'no animal'} (p=${probability.toFixed(2)})`
      : s.useAI ? 'AI skipped (no GEMINI_API_KEY)' : 'AI off';
    record('log', `motion ${tag} -> ${result}, ${file ? `saved ${file}` : 'not saved'}`, {
      camera: CAT_CAMERA,
      flag: true,
      img: keepSnap(cropped),
    });
    return isAnimal ? { cropped, probability } : null;
  } catch (err) {
    record('error', `Capture failed ${tag}: ${err.message}`, { camera: CAT_CAMERA, flag: true });
    return null;
  }
}

// Shows the alert on the smartDial display. Not retained (the display ignores retained messages)
// and QoS 0, so the broker doesn't hold alerts and show old ones when the display comes back online.
function notifyDial(level) {
  if (!SMARTDIAL_TOPIC || level === 'off') return;
  if (!client.connected) {
    console.error('smartDial notification skipped: MQTT not connected');
    return;
  }
  const message = { title: 'Cat Alert', body: 'A cat is at the door', level, icon: 'cat' };
  client.publish(SMARTDIAL_TOPIC, JSON.stringify(message), { qos: 0, retain: false }, (err) => {
    if (err) console.error('smartDial notification failed:', err.message);
    else console.log(`smartDial notified (${level})`);
  });
}

// At most one alert per ALERT_COOLDOWN seconds.
const ALERT_COOLDOWN_MS = Math.max(0, Number(ALERT_COOLDOWN) || 0) * 1000;
let lastAlertAt = 0;

// The door is checked again at alert time, in case it opened during the checks.
async function alertIfDoorClosed(s, { cropped, probability }) {
  if (!running()) {
    record('log', 'no alert: system off or outside operating hours', { camera: CAT_CAMERA, flag: true });
    return;
  }
  if (s.useDoorStatus && skipForDoor('no alert')) return; // door used during the checks
  const doorOpen = s.useDoorStatus ? await isDoorOpen() : false;
  const door = s.useDoorStatus ? `door ${doorOpen ? 'open' : 'closed'}` : 'door check off';
  if (doorOpen) {
    record('log', `${door}, no alert`, { camera: CAT_CAMERA, flag: true });
    return;
  }
  const sinceLast = Date.now() - lastAlertAt;
  if (lastAlertAt && sinceLast < ALERT_COOLDOWN_MS) {
    record('log', `${door}, no alert: last alert ${(sinceLast / 1000).toFixed(1)}s ago`, { camera: CAT_CAMERA, flag: true });
    return;
  }
  lastAlertAt = Date.now();
  record('log', `${door}, alerting`, { camera: CAT_CAMERA, flag: true });
  await Promise.all([
    notifyAnimal(cropped, probability, s.priority),
    notifyDial(s.smartDial),
    (s.ring || s.meowbell) &&
      atlasAlert({ ring: s.ring, announce: s.meowbell }).catch((err) => console.error('atlasAlert failed:', err.message)),
  ]);
}

client.on('reconnect', () => console.log('Reconnecting to MQTT...'));
client.on('error', (err) => console.error('MQTT error:', err.message));

// Applies a validated update, saves it, logs it, and pushes it to open web pages.
async function applySettings(update) {
  settings = { ...settings, ...update };
  await saveSettings();
  console.log('settings updated:', JSON.stringify(update));
  broadcastSettings();
  checkSchedule();
}

function broadcastSettings() {
  for (const res of logClients) res.write(`event: settings\ndata: ${JSON.stringify(publicSettings())}\n\n`);
}

// Logs when operating hours start or end, and updates open pages. Checked every 15 seconds.
let wasInHours = withinHours(settings);
function checkSchedule() {
  const now = withinHours(settings);
  if (now === wasInHours) return;
  wasInHours = now;
  console.log(`schedule: ${now ? 'inside' : 'outside'} operating hours (${settings.scheduleStart}–${settings.scheduleEnd})`);
  broadcastSettings();
}
setInterval(checkSchedule, 15_000);
if (settings.schedule) {
  console.log(`schedule: ${settings.scheduleStart}–${settings.scheduleEnd}, now ${wasInHours ? 'inside' : 'outside'} operating hours`);
}

// ---- Simple control API: /api/<name>/on|off, /api/threshold/<0-1>, /api/priority/<-1|0|1> ----
// Friendly name -> settings key, for the on/off switches.
const SWITCHES = {
  system: 'enabled',
  doorstatus: 'useDoorStatus',
  ai: 'useAI',
  snapshots: 'saveSnapshots',
  meowbell: 'meowbell',
  ring: 'ring',
  schedule: 'schedule',
};

function statusReport() {
  const out = {};
  for (const [name, key] of Object.entries(SWITCHES)) out[name] = settings[key] ? 'on' : 'off';
  out.threshold = settings.threshold;
  out.priority = settings.priority;
  out.volume = settings.volume;
  out.smartdial = settings.smartDial;
  out.hours = `${settings.scheduleStart}-${settings.scheduleEnd}`;
  out.inhours = withinHours(settings);
  return out;
}

// Returns a settings update for /api/<name>/<value>, null if the path isn't a control call,
// or throws for a bad value.
function parseControlPath(pathname) {
  const m = pathname.match(/^\/api\/([a-z]+)\/([^/]+)\/?$/i);
  if (!m) return null;
  const name = m[1].toLowerCase();
  const value = decodeURIComponent(m[2]).toLowerCase();
  if (name in SWITCHES) {
    if (value !== 'on' && value !== 'off') throw new Error(`${name} must be on or off`);
    return { [SWITCHES[name]]: value === 'on' };
  }
  if (name === 'threshold') return validateSettings({ threshold: value === '' ? NaN : Number(value) });
  if (name === 'priority') return validateSettings({ priority: value === '' ? NaN : Number(value) });
  if (name === 'volume') return validateSettings({ volume: value === '' ? NaN : Number(value) });
  if (name === 'smartdial') return validateSettings({ smartDial: value });
  if (name === 'hours') {
    const [scheduleStart, scheduleEnd = ''] = value.split('-');
    return validateSettings({ scheduleStart, scheduleEnd });
  }
  return null;
}

// ---- Web UI: GET / (page), GET/PUT /api/settings, GET /api/logs (server-sent events) ----
const web = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/api/logs') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    // Full backlog first, so a reconnecting page replaces its list instead of duplicating it.
    // Fingerprint of ui.html: a page that sees it change across a reconnect reloads itself.
    const ui = await fs
      .readFile(UI_FILE)
      .then((buf) => createHash('sha1').update(buf).digest('hex').slice(0, 12))
      .catch(() => 'unknown');
    res.write(`event: hello\ndata: ${JSON.stringify({ ui })}\n\n`);
    res.write(`event: backlog\ndata: ${JSON.stringify(logBuffer)}\n\n`);
    res.write(`event: settings\ndata: ${JSON.stringify(publicSettings())}\n\n`);
    logClients.add(res);
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(keepAlive);
      logClients.delete(res);
    });
    return;
  }

  const send = (status, body, type = 'application/json') => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  try {
    if (req.method === 'GET' && req.url === '/') {
      const page = (await fs.readFile(UI_FILE, 'utf8')).replaceAll('{{BRAND}}', BRAND_HTML).replaceAll('{{ICON_VERSION}}', ICON_VERSION);
      return send(200, page, 'text/html; charset=utf-8');
    }
    const icon = req.method === 'GET' && ICONS[req.url.split('?')[0]];
    if (icon) {
      const [file, type] = icon;
      // Versioned links (?v=…) can be cached for good; bare URLs, which iOS also asks for on its
      // own, are rechecked so switching FAVICON shows up straight away.
      const cache = /[?&]v=/.test(req.url) ? 'public, max-age=31536000, immutable' : 'no-cache';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
      return res.end(await fs.readFile(iconFile(file)));
    }
    const snap = req.method === 'GET' && req.url.match(/^\/api\/snap\/(\d+)\.jpg$/);
    if (snap) {
      const jpeg = recentSnaps.get(snap[1]);
      if (!jpeg) return send(404, { error: 'Snapshot expired' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
      return res.end(jpeg);
    }
    if (req.url === '/api/settings' && req.method === 'GET') return send(200, publicSettings());
    if (req.url === '/api/settings' && req.method === 'PUT') {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 10_000) return send(413, { error: 'Request too large' });
      }
      let update;
      try {
        update = validateSettings(JSON.parse(body));
      } catch (err) {
        return send(400, { error: err.message });
      }
      await applySettings(update);
      return send(200, publicSettings());
    }

    // Control API (GET or POST, no auth): returns every option's state.
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && pathname.replace(/\/$/, '') === '/api/status') {
      return send(200, statusReport());
    }
    if (req.method === 'GET' || req.method === 'POST') {
      let update;
      try {
        update = parseControlPath(pathname);
      } catch (err) {
        return send(400, { error: err.message, ...statusReport() });
      }
      if (update) {
        await applySettings(update);
        return send(200, statusReport());
      }
    }
    send(404, { error: 'Not found' });
  } catch (err) {
    console.error('Web UI error:', err.message);
    send(500, { error: 'Server error' });
  }
});
web.listen(Number(WEB_PORT), () => console.log(`Web UI at http://localhost:${WEB_PORT}/`));

process.on('SIGINT', () => {
  for (const res of logClients) res.end();
  web.close();
  client.end(false, () => process.exit(0));
});
