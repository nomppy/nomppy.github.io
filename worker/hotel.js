// /hotel: friends ask to stay, Kenneth approves on the Hotel tab in /admin.
//   GET  /hotel-api/calendar   spots per night and taken spots, without names
//   POST /hotel-api/requests   ask for a spot; holds nothing until approved
//   GET  /hotel-api/photos/<id>.jpg      photos of the sleeping spots
//   GET  /hotel-api/stays/<secret>.ics   approved stays, for calendar apps
// All but the last are public. Dates are YYYY-MM-DD strings and always name
// nights: a stay from first_night to last_night includes both.
// The spot column holds one or more spot ids, joined by commas: everything the
// friend ticked while pending, then what Kenneth gave them once approved.
import { kvGet, kvPut } from "./kv.js";
import { jpegSize } from "./jpeg.js";

export const SPOTS = [
  { id: "shikifuton", name: "Shikifuton", about: "the japanese shikifuton (firm)" },
  { id: "bench", name: "Long bench", about: "this like long bench thing (kind of soft)" },
  { id: "hammock", name: "Brazilian hammock", about: "the brazilian hammock (sleeping bag available)" },
];
// Kenneth sleeps in one of the spots when he's home, so guests get the other
// two, whichever they pick. Nights he sets differently in /admin are in the
// hotel_nights table, as the total for guests: 3 when he's away, 0 for not
// open.
const HOME_SPOTS = 2;
const MAX_NIGHTS = 60;
const MAX_PENDING = 100;
const ALERT_KEY = "hotel-alert"; // { to, error }: where alerts go, and why the last one failed
const PHOTOS_KEY = "hotel-photos"; // { spot id: [photo ids] }; the files are in R2 under hotel/
const MAX_PHOTOS = 6; // per spot
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
// Location and description on invites. Set in /admin, because this code is public.
const ADDRESS_KEY = "hotel-address";
const DETAILS_KEY = "hotel-invite-details";
const FEED_KEY = "hotel-feed"; // the secret part of the calendar feed address
const ALERT_FROM = { email: "hotel@sunken.fyi", name: "hotel" };

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function body(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

let tablesReady = false;
async function ensureTables(env) {
  if (tablesReady) return;
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS hotel_stays (id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', spot TEXT NOT NULL, first_night TEXT NOT NULL, last_night TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, email TEXT NOT NULL DEFAULT '', share INTEGER NOT NULL DEFAULT 1)",
    ),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS hotel_nights (night TEXT PRIMARY KEY, spots INTEGER NOT NULL, away INTEGER NOT NULL DEFAULT 0, closed_by TEXT NOT NULL DEFAULT '')"),
  ]);
  // Columns newer than the first tables. Stays from before the form asked
  // about sharing count as open to it.
  for (const [table, column, type] of [
    ["hotel_stays", "email", "TEXT NOT NULL DEFAULT ''"],
    ["hotel_stays", "share", "INTEGER NOT NULL DEFAULT 1"],
    ["hotel_nights", "closed_by", "TEXT NOT NULL DEFAULT ''"], // the stay that closed the night, if one did
  ]) {
    const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
    if (!results.some((c) => c.name === column)) await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
  }
  tablesReady = true;
}

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());

const isDate = (s) => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(s + "T00:00:00Z");
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
};
const nights = (first, last) => (Date.parse(last) - Date.parse(first)) / 86_400_000 + 1;

// Returns an error message, or null when the nights are usable.
function rangeError(first, last, { max = MAX_NIGHTS } = {}) {
  if (!isDate(first) || !isDate(last)) return "Pick a first and a last night.";
  if (last < first) return "The last night is before the first night.";
  if (last < today()) return "Those nights are in the past.";
  if (nights(first, last) > max) return `That is longer than ${max} nights.`;
  return null;
}

const spotsOf = (stay) => stay.spot.split(",");
// Known spots from a list sent by a page, without repeats; empty if any is wrong.
function readSpots(input) {
  const ids = Array.isArray(input) ? [...new Set(input)] : [];
  return ids.every((id) => SPOTS.some((s) => s.id === id)) ? ids : [];
}

const overlaps = (a, b) => a.first_night <= b.last_night && b.first_night <= a.last_night;

function eachNight(first, last) {
  const out = [];
  for (let t = Date.parse(first); t <= Date.parse(last); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

// Spots given to approved guests on a night.
const usedOn = (d, stays) =>
  stays.filter((s) => s.status === "approved" && s.first_night <= d && d <= s.last_night).reduce((n, s) => n + spotsOf(s).length, 0);

// Would giving this stay `count` more spots go over the limit on any night?
function isFull(stay, stays, limits, count = 1) {
  const others = stays.filter((o) => o.id !== stay.id);
  return eachNight(stay.first_night, stay.last_night).some((d) => usedOn(d, others) + count > (limits[d] ?? HOME_SPOTS));
}

// --- email alerts

const ALERT_PROBLEMS = {
  E_SENDER_DOMAIN_NOT_AVAILABLE: "sunken.fyi isn't set up for sending in Cloudflare yet.",
  E_SENDER_DOMAIN_NOT_CONFIGURED: "sunken.fyi isn't set up for sending in Cloudflare yet.",
  E_EMAIL_SENDING_NOT_READY: "Cloudflare is still setting up sunken.fyi for sending. Try again in a few minutes.",
  E_RECIPIENT_NOT_ALLOWED: "Cloudflare hasn't verified this address yet.",
  E_RECIPIENT_PLAN_RESTRICTED: "Cloudflare hasn't verified this address yet.",
};

// Sends to the address saved in /admin and keeps the outcome, so a failure
// shows up there. Never throws: a request must go through without its alert.
async function sendAlert(env, subject, text) {
  const to = (await kvGet(env, ALERT_KEY))?.value?.to;
  if (!to) return;
  let error = null;
  try {
    if (!env.EMAIL) throw new Error("email isn't set up here.");
    await env.EMAIL.send({ to, from: ALERT_FROM, subject, text });
  } catch (e) {
    error = ALERT_PROBLEMS[e.code] || `Couldn't send: ${e.code || e.message}`;
    console.error("hotel alert", e.code, e.message);
  }
  await kvPut(env, ALERT_KEY, { to, error });
}

// --- what friends use

// --- photos of the sleeping spots

const photoKey = (id) => `hotel/${id}.jpg`;
async function spotsWithPhotos(env) {
  const photos = (await kvGet(env, PHOTOS_KEY))?.value ?? {};
  return SPOTS.map((s) => ({ ...s, photos: photos[s.id] ?? [] }));
}

const getInvite = async (env) => ({
  address: (await kvGet(env, ADDRESS_KEY))?.value ?? "",
  details: (await kvGet(env, DETAILS_KEY))?.value ?? "",
});

// The day after a night, which is when calendars say an all-day event ends.
const dayAfter = (d) => new Date(Date.parse(d) + 86_400_000).toISOString().slice(0, 10);

// Opens Google Calendar with the stay filled in and the friend as a guest.
// Google emails them the invite when Kenneth saves it.
function inviteUrl(r, { address, details }) {
  if (!r.email) return "";
  const q = new URLSearchParams({
    action: "TEMPLATE",
    text: `${r.name} @ bathhouse`,
    dates: `${r.first_night}/${dayAfter(r.last_night)}`.replaceAll("-", ""),
    location: address,
    details,
    add: r.email,
    trp: "false", // shows as free
  });
  return `https://calendar.google.com/calendar/render?${q}`;
}

// --- calendar feed: approved stays as all-day events that don't show as busy.
// It has guests' names, so the address holds a secret and only /admin shows it.

async function feedUrl(env) {
  let secret = (await kvGet(env, FEED_KEY))?.value;
  if (!secret) await kvPut(env, FEED_KEY, (secret = crypto.randomUUID().replaceAll("-", "")));
  return `${env.SITE_URL}/hotel-api/stays/${secret}.ics`;
}

const icsText = (s) => s.replace(/[\\;,]/g, "\\$&").replace(/\r?\n/g, "\\n");
// Calendar files allow 75 bytes per line; a longer one continues after a space.
function icsFold(line) {
  const size = (s) => new TextEncoder().encode(s).length;
  const out = [""];
  for (const c of line) {
    if (size(out.at(-1) + c) > 74) out.push(" ");
    out[out.length - 1] += c;
  }
  return out.join("\r\n");
}

function icsFeed(stays) {
  const day = (d) => d.replaceAll("-", "");
  const events = stays.flatMap((r) => [
    "BEGIN:VEVENT",
    `UID:${r.id}@sunken.fyi`,
    `DTSTAMP:${new Date(r.created_at).toISOString().replace(/[-:]|\.\d+/g, "")}`,
    `DTSTART;VALUE=DATE:${day(r.first_night)}`,
    // The end day is not part of the event, so this covers the last night.
    `DTEND;VALUE=DATE:${day(dayAfter(r.last_night))}`,
    `SUMMARY:${icsText(`${r.name} staying over`)}`,
    `DESCRIPTION:${icsText([SPOTS.filter((s) => spotsOf(r).includes(s.id)).map((s) => s.name).join(", "), r.note].filter(Boolean).join("\n"))}`,
    "TRANSP:TRANSPARENT",
    "END:VEVENT",
  ]);
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//sunken.fyi//hotel//EN", "X-WR-CALNAME:crash at my place", ...events, "END:VCALENDAR"];
  return lines.map(icsFold).join("\r\n") + "\r\n";
}

async function upcoming(env) {
  const from = today();
  const [stays, nights] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM hotel_stays WHERE last_night >= ? ORDER BY first_night, created_at").bind(from),
    env.DB.prepare("SELECT * FROM hotel_nights WHERE night >= ?").bind(from),
  ]);
  return {
    stays: stays.results,
    limits: Object.fromEntries(nights.results.map((r) => [r.night, r.spots])),
    away: nights.results.filter((r) => r.away).map((r) => r.night),
  };
}

export async function handleHotel(request, env, ctx) {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/hotel-api/")) return null;
  await ensureTables(env);
  const route = `${request.method} ${pathname.replace(/\/$/, "")}`;

  if (route === "GET /hotel-api/calendar") {
    const { stays, limits, away } = await upcoming(env);
    return json({
      today: today(),
      spots: await spotsWithPhotos(env),
      homeSpots: HOME_SPOTS,
      limits,
      away,
      stays: stays.map((r) => ({ spots: spotsOf(r), first: r.first_night, last: r.last_night, approved: r.status === "approved" })),
    });
  }

  const photo = route.match(/^GET \/hotel-api\/photos\/([0-9a-f-]{36})\.jpg$/);
  if (photo) {
    const file = await env.PHOTOS.get(photoKey(photo[1]));
    if (!file) return json({ error: "Not found." }, 404);
    return new Response(file.body, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=31536000, immutable" } });
  }

  const feed = route.match(/^GET \/hotel-api\/stays\/([0-9a-f]{32})\.ics$/);
  if (feed && feed[1] === (await kvGet(env, FEED_KEY))?.value) {
    // Stays with an email are left out: their invite already puts them on Kenneth's calendar.
    const { results } = await env.DB.prepare("SELECT * FROM hotel_stays WHERE status = 'approved' AND email = '' ORDER BY first_night").all();
    return new Response(icsFeed(results), { headers: { "content-type": "text/calendar; charset=utf-8", "cache-control": "no-store" } });
  }

  if (route === "POST /hotel-api/requests") {
    const b = await body(request);
    // Hidden from people, so only bots fill it in. Look successful to them.
    if (b?.website) return json({ ok: true }, 201);
    const name = String(b?.name ?? "").trim().slice(0, 80);
    const note = String(b?.note ?? "").trim().slice(0, 1000);
    if (!name) return json({ error: "add your name" }, 400);
    const email = String(b.email ?? "").trim();
    if (!email) return json({ error: "add your email" }, 400);
    if (email.length > 200 || !EMAIL.test(email)) return json({ error: "that email doesn't look right" }, 400);
    const spots = readSpots(b.spots);
    if (!spots.length) return json({ error: "pick a spot" }, 400);
    const bad = rangeError(b.first, b.last);
    if (bad) return json({ error: bad }, 400);
    if (b.first < today()) return json({ error: "Those nights are in the past." }, 400);
    const { stays, limits } = await upcoming(env);
    const want = { first_night: b.first, last_night: b.last };
    if (isFull(want, stays, limits)) return json({ error: "one of those nights just filled up, pick other nights" }, 409);
    if (stays.some((r) => r.status === "approved" && overlaps(r, want) && spotsOf(r).some((id) => spots.includes(id)))) {
      return json({ error: "someone just took one of those spots, pick again" }, 409);
    }
    if (stays.filter((r) => r.status === "pending").length >= MAX_PENDING) {
      return json({ error: "i have too many requests right now, text me instead" }, 429);
    }
    await env.DB.prepare(
      "INSERT INTO hotel_stays (id, name, note, spot, first_night, last_night, status, created_at, email, share) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
    )
      .bind(crypto.randomUUID(), name, note, spots.join(","), b.first, b.last, Date.now(), email, b.share === true ? 1 : 0)
      .run();
    const lines = [
      `${name} wants to stay from ${b.first} to ${b.last} (last night).`,
      `Spots: ${SPOTS.filter((s) => spots.includes(s.id)).map((s) => s.name).join(", ")}`,
      `Open to someone else crashing too: ${b.share === true ? "yes" : "no, so approving closes those nights"}`,
      note && `Note: ${note}`,
      `Approve or decline: ${env.SITE_URL}/admin (Hotel tab)`,
      `Once you approve, open this and press Save to send ${email} a calendar invite: ${inviteUrl({ ...want, name, email }, await getInvite(env))}`,
    ];
    ctx.waitUntil(sendAlert(env, `${name.replace(/\s+/g, " ")} wants to stay`, lines.filter(Boolean).join("\n\n")));
    return json({ ok: true }, 201);
  }

  return json({ error: "Not found." }, 404);
}

// --- the Hotel tab in /admin. admin.js has already checked the password.

async function adminView(env) {
  const invite = await getInvite(env);
  const { stays, limits, away } = await upcoming(env);
  return {
    today: today(),
    spots: await spotsWithPhotos(env),
    alert: (await kvGet(env, ALERT_KEY))?.value ?? { to: "", error: null },
    feed: await feedUrl(env),
    ...invite,
    homeSpots: HOME_SPOTS,
    limits,
    away,
    stays: stays.map((r) => ({
      id: r.id, name: r.name, contact: r.contact, email: r.email, share: !!r.share, invite: inviteUrl(r, invite), note: r.note, spots: spotsOf(r), first: r.first_night, last: r.last_night, approved: r.status === "approved",
      full: isFull(r, stays, limits),
    })),
  };
}

export async function handleHotelAdmin(route, request, env) {
  if (!/^[A-Z]+ \/admin-api\/hotel(\/|$)/.test(route)) return null;
  await ensureTables(env);

  if (route === "GET /admin-api/hotel") return json(await adminView(env));

  // Marks every night of a range open or not open. Approved stays are never
  // touched. Away nights are open with every spot, since Kenneth isn't in one.
  if (route === "PUT /admin-api/hotel/nights") {
    const b = await body(request);
    const bad = rangeError(b?.first, b?.last, { max: 366 });
    if (bad) return json({ error: bad }, 400);
    if (typeof b.open !== "boolean") return json({ error: "Pick open or not open." }, 400);
    const away = b.open && b.away === true;
    if (b.open && !away) {
      await env.DB.prepare("DELETE FROM hotel_nights WHERE night BETWEEN ? AND ?").bind(b.first, b.last).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO hotel_nights (night, spots, away) SELECT value, ?, ? FROM json_each(?) WHERE true
         ON CONFLICT(night) DO UPDATE SET spots = excluded.spots, away = excluded.away, closed_by = ''`,
      )
        .bind(away ? SPOTS.length : 0, away ? 1 : 0, JSON.stringify(eachNight(b.first, b.last)))
        .run();
    }
    return json(await adminView(env));
  }

  if (route === "PUT /admin-api/hotel/invite") {
    const b = await body(request);
    if (typeof b?.address !== "string" || typeof b?.details !== "string") return json({ error: "Couldn't read that change. Reload the page and try again." }, 400);
    await kvPut(env, ADDRESS_KEY, b.address.trim().slice(0, 200));
    await kvPut(env, DETAILS_KEY, b.details.trim().slice(0, 1000));
    return json(await adminView(env));
  }

  if (route === "PUT /admin-api/hotel/alert") {
    const to = String((await body(request))?.to ?? "").trim();
    if (to && !EMAIL.test(to)) return json({ error: "That isn't an email address." }, 400);
    await kvPut(env, ALERT_KEY, { to, error: null });
    await sendAlert(env, "hotel alerts work", "You'll get an email like this when someone asks to stay.");
    return json(await adminView(env));
  }

  // Photos of a sleeping spot. /admin shrinks them first, which also drops the
  // location a phone saves in them.
  const add = route.match(/^POST \/admin-api\/hotel\/photos\/([a-z]+)$/);
  if (add && SPOTS.some((s) => s.id === add[1])) {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!jpegSize(bytes)) return json({ error: "Send a JPEG image." }, 415);
    if (bytes.byteLength > 5 * 1024 * 1024) return json({ error: "That image is too large (5 MB max)." }, 413);
    const photos = (await kvGet(env, PHOTOS_KEY))?.value ?? {};
    const list = photos[add[1]] ?? [];
    if (list.length >= MAX_PHOTOS) return json({ error: `${MAX_PHOTOS} photos per spot is the most. Remove one first.` }, 400);
    const id = crypto.randomUUID();
    await env.PHOTOS.put(photoKey(id), bytes, { httpMetadata: { contentType: "image/jpeg" } });
    await kvPut(env, PHOTOS_KEY, { ...photos, [add[1]]: [...list, id] });
    return json(await adminView(env), 201);
  }
  const drop = route.match(/^DELETE \/admin-api\/hotel\/photos\/([0-9a-f-]{36})$/);
  if (drop) {
    const photos = (await kvGet(env, PHOTOS_KEY))?.value ?? {};
    await kvPut(env, PHOTOS_KEY, Object.fromEntries(Object.entries(photos).map(([k, ids]) => [k, ids.filter((id) => id !== drop[1])])));
    await env.PHOTOS.delete(photoKey(drop[1]));
    return json(await adminView(env));
  }

  const m = route.match(/^(POST|DELETE) \/admin-api\/hotel\/stays\/([0-9a-f-]{36})(\/approve)?$/);
  if (m?.[1] === "DELETE" && !m[3]) {
    // Nights this stay closed go back to how they were.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM hotel_nights WHERE closed_by = ? AND away = 0").bind(m[2]),
      env.DB.prepare("UPDATE hotel_nights SET spots = ?, closed_by = '' WHERE closed_by = ?").bind(SPOTS.length, m[2]),
      env.DB.prepare("DELETE FROM hotel_stays WHERE id = ?").bind(m[2]),
    ]);
    return json(await adminView(env));
  }
  if (m?.[1] === "POST" && m[3]) {
    const spots = readSpots((await body(request))?.spots);
    if (!spots.length) return json({ error: "Tick which spot to give them first." }, 400);
    const { stays, limits } = await upcoming(env);
    const stay = stays.find((r) => r.id === m[2]);
    if (stay && isFull(stay, stays, limits, spots.length)) return json({ error: "Can't approve: that is more spots than you have open on one of those nights." }, 409);
    // One statement, so two quick approvals can't both take the same spot.
    const clash = spots.map(() => "instr(',' || o.spot || ',', ',' || ? || ',') > 0").join(" OR ");
    const { meta } = await env.DB.prepare(
      `UPDATE hotel_stays SET status = 'approved', spot = ? WHERE id = ?
         AND NOT EXISTS (SELECT 1 FROM hotel_stays o WHERE o.id != hotel_stays.id AND o.status = 'approved' AND (${clash})
           AND o.first_night <= hotel_stays.last_night AND hotel_stays.first_night <= o.last_night)`,
    )
      .bind(spots.join(","), m[2], ...spots)
      .run();
    if (!meta.changes) return json({ error: "Can't approve: that spot is taken or the request is gone." }, 409);
    // They'd rather not share, so close their nights. Kenneth can reopen them.
    if (stay && !stay.share) {
      await env.DB.prepare(
        `INSERT INTO hotel_nights (night, spots, away, closed_by) SELECT value, 0, 0, ? FROM json_each(?) WHERE true
         ON CONFLICT(night) DO UPDATE SET spots = 0, closed_by = excluded.closed_by WHERE spots != 0`,
      )
        .bind(stay.id, JSON.stringify(eachNight(stay.first_night, stay.last_night)))
        .run();
    }
    return json(await adminView(env));
  }

  return json({ error: "Not found." }, 404);
}
