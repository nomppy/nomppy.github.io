// /hotel: friends ask to stay, Kenneth approves on the Hotel tab in /admin.
//   GET  /hotel-api/calendar   closed nights and taken spots, without names
//   POST /hotel-api/requests   ask for a spot; holds nothing until approved
// Both are public. Dates are YYYY-MM-DD strings and always name
// nights: a stay from first_night to last_night includes both.

export const SPOTS = [
  { id: "shikifuton", name: "Shikifuton", about: "Japanese floor mattress. Firm." },
  { id: "bench", name: "Long bench", about: "Kind of soft." },
  { id: "hammock", name: "Hammock", about: "Sleeping bag available." },
];
const MAX_NIGHTS = 60;
const MAX_PENDING = 100;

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

async function ensureTables(env) {
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS hotel_stays (id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', spot TEXT NOT NULL, first_night TEXT NOT NULL, last_night TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL)",
    ),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS hotel_away (id TEXT PRIMARY KEY, first_night TEXT NOT NULL, last_night TEXT NOT NULL)"),
  ]);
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

// --- what friends use

async function upcoming(env) {
  const from = today();
  const [stays, away] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM hotel_stays WHERE last_night >= ? ORDER BY first_night, created_at").bind(from),
    env.DB.prepare("SELECT * FROM hotel_away WHERE last_night >= ? ORDER BY first_night").bind(from),
  ]);
  return { stays: stays.results, away: away.results };
}

export async function handleHotel(request, env) {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/hotel-api/")) return null;
  await ensureTables(env);
  const route = `${request.method} ${pathname.replace(/\/$/, "")}`;

  if (route === "GET /hotel-api/calendar") {
    const { stays, away } = await upcoming(env);
    return json({
      today: today(),
      spots: SPOTS,
      closed: away.map((r) => ({ first: r.first_night, last: r.last_night })),
      stays: stays.map((r) => ({ spot: r.spot, first: r.first_night, last: r.last_night, approved: r.status === "approved" })),
    });
  }

  if (route === "POST /hotel-api/requests") {
    const b = await body(request);
    // Hidden from people, so only bots fill it in. Look successful to them.
    if (b?.website) return json({ ok: true }, 201);
    const name = String(b?.name ?? "").trim().slice(0, 80);
    const note = String(b?.note ?? "").trim().slice(0, 1000);
    if (!name) return json({ error: "Add your name." }, 400);
    if (!SPOTS.some((s) => s.id === b.spot)) return json({ error: "Pick a spot." }, 400);
    const bad = rangeError(b.first, b.last);
    if (bad) return json({ error: bad }, 400);
    if (b.first < today()) return json({ error: "Those nights are in the past." }, 400);
    const { stays, away } = await upcoming(env);
    const overlaps = (r) => r.first_night <= b.last && b.first <= r.last_night;
    if (away.some(overlaps)) return json({ error: "Some of those nights are closed. Pick other nights." }, 409);
    if (stays.some((r) => r.status === "approved" && r.spot === b.spot && overlaps(r))) {
      return json({ error: "That spot was just taken. Pick another one." }, 409);
    }
    if (stays.filter((r) => r.status === "pending").length >= MAX_PENDING) {
      return json({ error: "There are too many open requests. Text Kenneth instead." }, 429);
    }
    await env.DB.prepare(
      "INSERT INTO hotel_stays (id, name, note, spot, first_night, last_night, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)",
    )
      .bind(crypto.randomUUID(), name, note, b.spot, b.first, b.last, Date.now())
      .run();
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
    away: away.map((r) => ({ id: r.id, first: r.first_night, last: r.last_night })),
    stays: stays.map((r) => ({
      id: r.id, name: r.name, note: r.note, spot: r.spot, first: r.first_night, last: r.last_night, approved: r.status === "approved",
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

  const m = route.match(/^(POST|DELETE) \/admin-api\/hotel\/(away|stays)\/([0-9a-f-]{36})(\/approve)?$/);
  if (m?.[1] === "DELETE" && !m[4]) {
    const table = m[2] === "away" ? "hotel_away" : "hotel_stays";
    await env.DB.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(m[3]).run();
    return json(await adminView(env));
  }
  if (m?.[1] === "POST" && m[2] === "stays" && m[4]) {
    // One statement, so two quick approvals can't both take the same spot.
    const { meta } = await env.DB.prepare(
      `UPDATE hotel_stays SET status = 'approved' WHERE id = ?1
         AND NOT EXISTS (SELECT 1 FROM hotel_stays o WHERE o.id != hotel_stays.id AND o.status = 'approved' AND o.spot = hotel_stays.spot
           AND o.first_night <= hotel_stays.last_night AND hotel_stays.first_night <= o.last_night)
         AND NOT EXISTS (SELECT 1 FROM hotel_away a WHERE a.first_night <= hotel_stays.last_night AND hotel_stays.first_night <= a.last_night)`,
    )
      .bind(m[3])
      .run();
    if (!meta.changes) return json({ error: "Can't approve: that spot is taken, you are away, or the request is gone." }, 409);
    return json(await adminView(env));
  }

  return json({ error: "Not found." }, 404);
}
