// /hotel: friends ask to stay, Kenneth approves on the Hotel tab in /admin.
//   GET  /hotel-api/calendar   away nights and taken spots, without names
//   POST /hotel-api/requests   ask for a spot; holds nothing until approved
// Both are public. Dates are YYYY-MM-DD strings and always name
// nights: a stay from first_night to last_night includes both.
// The spot column holds one or more spot ids, joined by commas: everything the
// friend ticked while pending, then what Kenneth gave them once approved.
import { kvGet, kvPut } from "./kv.js";

export const SPOTS = [
  { id: "shikifuton", name: "Shikifuton", about: "the japanese shikifuton (firm)" },
  { id: "bench", name: "Long bench", about: "this like long bench thing (kind of soft)" },
  { id: "hammock", name: "Hammock", about: "a hammock (sleeping bag available)" },
];
// Kenneth sleeps in one of the spots when he's home, so guests get the other
// two, whichever they pick. When he's away they get all three.
const HOME_SPOTS = 2;
const MAX_NIGHTS = 60;
const MAX_PENDING = 100;
const ALERT_KEY = "hotel-alert"; // { to, error }: where alerts go, and why the last one failed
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
      "CREATE TABLE IF NOT EXISTS hotel_stays (id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', spot TEXT NOT NULL, first_night TEXT NOT NULL, last_night TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL)",
    ),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS hotel_away (id TEXT PRIMARY KEY, first_night TEXT NOT NULL, last_night TEXT NOT NULL)"),
  ]);
  // Added after the first version of the table.
  const { results } = await env.DB.prepare("PRAGMA table_info(hotel_stays)").all();
  if (!results.some((c) => c.name === "contact")) {
    try {
      await env.DB.prepare("ALTER TABLE hotel_stays ADD COLUMN contact TEXT NOT NULL DEFAULT ''").run();
    } catch (e) {
      if (!/duplicate column/i.test(String(e))) throw e; // another request just added it
    }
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

// Would giving this stay `count` more spots go over the limit on any night?
function isFull(stay, stays, away, count = 1) {
  const others = stays.filter((o) => o.id !== stay.id && o.status === "approved" && overlaps(o, stay));
  for (let t = Date.parse(stay.first_night); t <= Date.parse(stay.last_night); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    const night = { first_night: d, last_night: d };
    const limit = away.some((a) => overlaps(a, night)) ? SPOTS.length : HOME_SPOTS;
    if (others.filter((o) => overlaps(o, night)).reduce((n, o) => n + spotsOf(o).length, 0) + count > limit) return true;
  }
  return false;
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

async function upcoming(env) {
  const from = today();
  const [stays, away] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM hotel_stays WHERE last_night >= ? ORDER BY first_night, created_at").bind(from),
    env.DB.prepare("SELECT * FROM hotel_away WHERE last_night >= ? ORDER BY first_night").bind(from),
  ]);
  return { stays: stays.results, away: away.results };
}

export async function handleHotel(request, env, ctx) {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/hotel-api/")) return null;
  await ensureTables(env);
  const route = `${request.method} ${pathname.replace(/\/$/, "")}`;

  if (route === "GET /hotel-api/calendar") {
    const { stays, away } = await upcoming(env);
    return json({
      today: today(),
      spots: SPOTS,
      homeSpots: HOME_SPOTS,
      away: away.map((r) => ({ first: r.first_night, last: r.last_night })),
      stays: stays.map((r) => ({ spots: spotsOf(r), first: r.first_night, last: r.last_night, approved: r.status === "approved" })),
    });
  }

  if (route === "POST /hotel-api/requests") {
    const b = await body(request);
    // Hidden from people, so only bots fill it in. Look successful to them.
    if (b?.website) return json({ ok: true }, 201);
    const name = String(b?.name ?? "").trim().slice(0, 80);
    const contact = String(b?.contact ?? "").trim().slice(0, 200);
    const note = String(b?.note ?? "").trim().slice(0, 1000);
    if (!name) return json({ error: "add your name" }, 400);
    if (!contact) return json({ error: "add a way to reach you" }, 400);
    const spots = readSpots(b.spots);
    if (!spots.length) return json({ error: "pick a spot" }, 400);
    const bad = rangeError(b.first, b.last);
    if (bad) return json({ error: bad }, 400);
    if (b.first < today()) return json({ error: "Those nights are in the past." }, 400);
    const { stays, away } = await upcoming(env);
    const want = { first_night: b.first, last_night: b.last };
    if (isFull(want, stays, away)) return json({ error: "one of those nights just filled up, pick other nights" }, 409);
    if (stays.some((r) => r.status === "approved" && overlaps(r, want) && spotsOf(r).some((id) => spots.includes(id)))) {
      return json({ error: "someone just took one of those spots, pick again" }, 409);
    }
    if (stays.filter((r) => r.status === "pending").length >= MAX_PENDING) {
      return json({ error: "i have too many requests right now, text me instead" }, 429);
    }
    await env.DB.prepare(
      "INSERT INTO hotel_stays (id, name, contact, note, spot, first_night, last_night, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
    )
      .bind(crypto.randomUUID(), name, contact, note, spots.join(","), b.first, b.last, Date.now())
      .run();
    const lines = [
      `${name} wants to stay from ${b.first} to ${b.last} (last night).`,
      `Spots: ${SPOTS.filter((s) => spots.includes(s.id)).map((s) => s.name).join(", ")}`,
      `Contact: ${contact}`,
      note && `Note: ${note}`,
      `Approve or decline: ${env.SITE_URL}/admin (Hotel tab)`,
    ];
    ctx.waitUntil(sendAlert(env, `${name.replace(/\s+/g, " ")} wants to stay`, lines.filter(Boolean).join("\n\n")));
    return json({ ok: true }, 201);
  }

  return json({ error: "Not found." }, 404);
}

// --- the Hotel tab in /admin. admin.js has already checked the password.

async function adminView(env) {
  const { stays, away } = await upcoming(env);
  return {
    today: today(),
    spots: SPOTS,
    alert: (await kvGet(env, ALERT_KEY))?.value ?? { to: "", error: null },
    away: away.map((r) => ({ id: r.id, first: r.first_night, last: r.last_night })),
    stays: stays.map((r) => ({
      id: r.id, name: r.name, contact: r.contact, note: r.note, spots: spotsOf(r), first: r.first_night, last: r.last_night, approved: r.status === "approved",
      full: isFull(r, stays, away),
    })),
  };
}

export async function handleHotelAdmin(route, request, env) {
  if (!/^[A-Z]+ \/admin-api\/hotel(\/|$)/.test(route)) return null;
  await ensureTables(env);

  if (route === "GET /admin-api/hotel") return json(await adminView(env));

  if (route === "POST /admin-api/hotel/away") {
    const b = await body(request);
    const bad = rangeError(b?.first, b?.last, { max: 366 });
    if (bad) return json({ error: bad }, 400);
    await env.DB.prepare("INSERT INTO hotel_away (id, first_night, last_night) VALUES (?, ?, ?)")
      .bind(crypto.randomUUID(), b.first, b.last)
      .run();
    return json(await adminView(env), 201);
  }

  if (route === "PUT /admin-api/hotel/alert") {
    const to = String((await body(request))?.to ?? "").trim();
    if (to && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return json({ error: "That isn't an email address." }, 400);
    await kvPut(env, ALERT_KEY, { to, error: null });
    await sendAlert(env, "hotel alerts work", "You'll get an email like this when someone asks to stay.");
    return json(await adminView(env));
  }

  const m = route.match(/^(POST|DELETE) \/admin-api\/hotel\/(away|stays)\/([0-9a-f-]{36})(\/approve)?$/);
  if (m?.[1] === "DELETE" && !m[4]) {
    const table = m[2] === "away" ? "hotel_away" : "hotel_stays";
    await env.DB.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(m[3]).run();
    return json(await adminView(env));
  }
  if (m?.[1] === "POST" && m[2] === "stays" && m[4]) {
    const spots = readSpots((await body(request))?.spots);
    if (!spots.length) return json({ error: "Tick which spot to give them first." }, 400);
    const { stays, away } = await upcoming(env);
    const stay = stays.find((r) => r.id === m[3]);
    if (stay && isFull(stay, stays, away, spots.length)) return json({ error: "Can't approve: that is more spots than you have open on one of those nights." }, 409);
    // One statement, so two quick approvals can't both take the same spot.
    const clash = spots.map(() => "instr(',' || o.spot || ',', ',' || ? || ',') > 0").join(" OR ");
    const { meta } = await env.DB.prepare(
      `UPDATE hotel_stays SET status = 'approved', spot = ? WHERE id = ?
         AND NOT EXISTS (SELECT 1 FROM hotel_stays o WHERE o.id != hotel_stays.id AND o.status = 'approved' AND (${clash})
           AND o.first_night <= hotel_stays.last_night AND hotel_stays.first_night <= o.last_night)`,
    )
      .bind(spots.join(","), m[3], ...spots)
      .run();
    if (!meta.changes) return json({ error: "Can't approve: that spot is taken or the request is gone." }, 409);
    return json(await adminView(env));
  }

  return json({ error: "Not found." }, 404);
}
