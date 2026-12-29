// Routes, in order:
//   /logos/<name>                 logos for the icon row (logos.js)
//   /photo-api/*, /photos/img/*   photo queue (photos.js)
//   /feed-api/lately              home page "lately" feeds (feeds.js)
//   /spotify/*                    one-time Spotify connection (spotify.js)
//   /admin, /admin-api/*          editing page (admin.js)
//   /hotel-api/*                  calendar and requests for /hotel (hotel.js)
//   /bg/img-*.jpg                 background photos (backgrounds.js)
//   /friend                       a random friend's website
//   /<name>                       short links
//   anything else                 the static site, with a random background
// Short links and friends live in D1 (lists.js); links.json and friends.json
// are only the starting values.
import { handleLogos } from "./logos.js";
import { handlePhotos, scheduled as photoSchedule, syncInstagram } from "./photos.js";
import { handleFeeds, refreshFeeds } from "./feeds.js";
import { handleSpotify } from "./spotify.js";
import { handleAdmin } from "./admin.js";
import { handleHotel } from "./hotel.js";
import { getLists } from "./lists.js";
import { serveBackground, withBackground } from "./backgrounds.js";

const PHOTO_CRON = "7 17 * * *"; // 9:07 Pacific: release a queued photo if one is due

export function resolveLink(pathname, links) {
  // Only single-segment paths ("/cv", "/cv/") can be short links, so real
  // pages such as /posts/some-title are never shadowed.
  const match = pathname.match(/^\/([^/]+)\/?$/);
  if (!match) return null;
  let name;
  try {
    name = decodeURIComponent(match[1]).toLowerCase();
  } catch {
    return null;
  }
  return Object.prototype.hasOwnProperty.call(links, name) ? links[name] : null;
}

// Picks a friend the visitor hasn't been sent to yet. `seen` holds the URLs
// already visited (from a cookie); once everyone has been seen the cycle
// starts again, never repeating the friend they just visited.
export function nextFriend(list, seen = [], rand = Math.random) {
  const usable = list.filter((f) => f && /^https?:\/\//.test(f.url)).map((f) => f.url);
  if (!usable.length) return { url: null, seen: [] };
  if (usable.length === 1) return { url: usable[0], seen: [usable[0]] };
  const seenSet = new Set(seen.filter((u) => usable.includes(u)));
  let pool = usable.filter((u) => !seenSet.has(u));
  let history = [...seenSet];
  if (!pool.length) {
    const last = seen[seen.length - 1];
    pool = usable.filter((u) => u !== last);
    history = [];
  }
  const url = pool[Math.floor(rand() * pool.length)];
  return { url, seen: [...history, url] };
}

const FRIEND_COOKIE = "friends_seen";

function readSeen(request) {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${FRIEND_COOKIE}=([^;]+)`));
  if (!m) return [];
  try {
    const v = JSON.parse(decodeURIComponent(m[1]));
    return Array.isArray(v) ? v.filter((u) => typeof u === "string") : [];
  } catch {
    return [];
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const handled =
      (await handleLogos(request, env)) ||
      (await handlePhotos(request, env)) ||
      (await handleFeeds(request, env, ctx)) ||
      (await handleSpotify(request, env)) ||
      (await handleAdmin(request, env)) ||
      (await handleHotel(request, env, ctx)) ||
      (await serveBackground(request, env));
    if (handled) return handled;

    // Only single-segment paths can be short links or /friend; skip the
    // lookup for everything else (assets, posts, images).
    if (/^\/[^/]+\/?$/.test(url.pathname) && !/\.[a-z0-9]+$/i.test(url.pathname)) {
      const { links, friends } = await getLists(env);
      if (/^\/friend\/?$/.test(url.pathname)) {
        const { url: to, seen } = nextFriend(friends, readSeen(request));
        if (to) {
          const headers = new Headers({ location: to, "cache-control": "no-store" });
          headers.append(
            "set-cookie",
            `${FRIEND_COOKIE}=${encodeURIComponent(JSON.stringify(seen))}; Path=/friend; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax`,
          );
          return new Response(null, { status: 302, headers });
        }
      }
      const target = resolveLink(url.pathname, links);
      if (target) return new Response(null, { status: 302, headers: { location: target, "cache-control": "no-store" } });
    }
    return withBackground(await env.ASSETS.fetch(request), env);
  },

  async scheduled(controller, env, ctx) {
    if (controller.cron === PHOTO_CRON) {
      ctx.waitUntil(photoSchedule(env));
    } else {
      ctx.waitUntil(Promise.allSettled([refreshFeeds(env), syncInstagram(env)]));
    }
  },
};
