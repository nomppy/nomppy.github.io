<template>
  <div class="hotel-page">
    <header class="center-container intro">
      <h1>crash at my place!</h1>
      <p>i've offered a bunch of friends to stay with me and want to make planning easier</p>
      <p>so pick your nights, where you want to sleep, and i'll text you</p>
      <p>i live in berkeley, right by <a href="https://maps.app.goo.gl/DZQESP4pCcMapLEj7">ashby bart station</a></p>
      <!-- Google moves the map only about a third of the way from the pin to ll, so ll overshoots to frame SF to Oakland. -->
      <iframe class="map" title="Map with a pin on Ashby BART station" src="https://www.google.com/maps?q=Ashby+BART+Station,+Berkeley,+CA&amp;ll=37.7405,-122.3826&amp;z=11&amp;output=embed" loading="lazy"></iframe>
    </header>

    <section v-if="state === 'ready'" aria-label="Ask to stay">
      <p class="stamp" role="status">{{ first ? `${dots(first)} > ${dots(leave)}` : 'tap your first and last night below' }}</p>
      <template v-if="first">
        <p>that's {{ count }} night{{ count > 1 ? 's' : '' }}, you'd get here {{ nice(first) }} and leave {{ nice(leave) }}.</p>
        <p v-if="away">i'm away for {{ away === count ? (count > 1 ? 'those nights' : 'that night') : 'some of those nights' }}, but you're still welcome to stay! i'll give you some instructions.</p>
        <p v-if="spots.every((s) => s.taken)">no one spot is free for that whole stretch though, try fewer nights.</p>
        <p v-if="shared">heads up, someone else is staying then too{{ share ? '' : ', so tick that you\'re open to it below or pick other nights' }}.</p>
      </template>

      <form id="ask" @submit.prevent="send">
        <p><label>hi, it's <input v-model="name" required maxlength="80" autocomplete="name" placeholder="your name"></label></p>
        <fieldset>
          <legend>i want to sleep on</legend>
          <div v-for="s in spots" :key="s.id" class="option">
            <label class="spot" :class="{ taken: s.taken }">
              <input v-model="chosen" type="checkbox" :value="s.id" :disabled="s.taken">
              <span><span class="what">{{ s.about }}</span><em v-if="s.taken"> taken</em><em v-else-if="s.asked"> someone else asked for this one too</em></span>
            </label>
            <div v-if="s.photos.length" class="pics" :class="{ one: s.photos.length === 1 }">
              <img v-for="id in s.photos" :key="id" :src="`/hotel-api/photos/${id}.jpg`" :alt="s.about">
            </div>
          </div>
        </fieldset>
        <fieldset>
          <legend>would you be open to someone else crashing while you're there too?</legend>
          <label class="spot"><input v-model="share" type="checkbox"> <span>ya, i'm open to it</span></label>
        </fieldset>
        <p><label>also, <textarea v-model="note" rows="1" maxlength="1000" placeholder="anything i should know (optional)"></textarea></label></p>
        <p><label>send a calendar invite to <input v-model="email" type="email" maxlength="200" autocomplete="email" placeholder="your email (optional)"></label></p>
        <input v-model="website" class="trap" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
      </form>
    </section>

    <section aria-label="Nights">
      <p v-if="state === 'loading'">one sec, getting the calendar...</p>
      <p v-else-if="state === 'error'">the calendar didn't load, try again in a bit</p>
      <template v-else>
        <div class="months">
          <div v-for="m in months" :key="m.name">
            <h2>{{ m.name }}</h2>
            <div class="cal">
              <span v-for="(d, i) in 'mtwtfss'" :key="'h' + i" class="dow" aria-hidden="true">{{ d }}</span>
              <template v-for="(d, i) in m.cells" :key="i">
                <span v-if="!d || d.past" class="gone">{{ d?.n }}</span>
                <button
                  v-else type="button" :disabled="!d.open" :class="{ sel: picked(d.date) }"
                  :aria-pressed="picked(d.date)" :aria-label="`${nice(d.date)}, ${d.label}`"
                  @click="pick(d.date)"
                ><span class="n">{{ d.n }}</span><small>{{ d.label }}</small></button>
              </template>
            </div>
          </div>
        </div>
        <p class="after"><a v-if="shown < 12" href="#later" @click.prevent="shown += 2">later months</a></p>
        <button type="submit" form="ask" class="ask" :disabled="!first || sending">{{ sending ? 'asking...' : 'ask to stay' }}</button>
        <p role="status" :class="{ done: message }">{{ message }}</p>
      </template>
    </section>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { useSeoMeta } from '#imports'

useSeoMeta({ title: 'Hotel', description: 'come stay with me' })

const state = ref('loading')
const cal = ref({ today: '2026-01-01', spots: [], homeSpots: 2, limits: {}, away: [], stays: [] })
const shown = ref(2) // months on screen
const first = ref('')
const last = ref('')
const chosen = ref([]) // every spot they ticked
const name = ref('')
const note = ref('')
const email = ref('')
const share = ref(false)
const website = ref('')
const message = ref('')
const sending = ref(false)

async function load() {
  try {
    const res = await fetch('/hotel-api/calendar', { cache: 'no-store' })
    if (!res.ok) throw new Error()
    cal.value = await res.json()
    state.value = 'ready'
  } catch {
    state.value = 'error'
  }
}
onMounted(load)

// Dates are YYYY-MM-DD strings, which sort and compare as they are.
const overlaps = (r, a, b) => r.first <= b && a <= r.last
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10)
const eachNight = (a, b) => {
  const out = []
  for (let d = a; d <= b; d = addDays(d, 1)) out.push(d)
  return out
}
const dots = (d) => d.replaceAll('-', '.')
const nice = (d) =>
  new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }).toLowerCase()

// Guest spots on a night, unless Kenneth set it differently in /admin.
const limit = (d) => cal.value.limits[d] ?? cal.value.homeSpots
const isAway = (d) => cal.value.away.includes(d)
const open = (d) => {
  const used = cal.value.stays.filter((s) => s.approved && overlaps(s, d, d)).reduce((n, s) => n + s.spots.length, 0)
  return Math.max(0, limit(d) - used)
}

const months = computed(() => {
  const [y, m] = cal.value.today.split('-').map(Number)
  return Array.from({ length: shown.value }, (_, i) => {
    const start = new Date(Date.UTC(y, m - 1 + i, 1))
    const end = new Date(Date.UTC(y, m + i, 0)).toISOString().slice(0, 10)
    const cells = Array((start.getUTCDay() + 6) % 7).fill(null)
    for (const date of eachNight(start.toISOString().slice(0, 10), end)) {
      cells.push({ n: +date.slice(8), date, past: date < cal.value.today, open: open(date), label: open(date) ? 'open' : 'not open' })
    }
    // Skip the weeks that are already over.
    while (cells.slice(0, 7).every((c) => !c || c.past)) cells.splice(0, 7)
    return { name: start.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }), cells }
  })
})

const picked = (d) => !!first.value && d >= first.value && d <= last.value
const nights = computed(() => (first.value ? eachNight(first.value, last.value) : []))
const count = computed(() => nights.value.length)
const leave = computed(() => (last.value ? addDays(last.value, 1) : ''))
const away = computed(() => nights.value.filter(isAway).length)
const during = computed(() => (first.value ? cal.value.stays.filter((s) => overlaps(s, first.value, last.value)) : []))
const shared = computed(() => during.value.some((s) => s.approved))
const spots = computed(() =>
  cal.value.spots.map((s) => ({
    ...s,
    taken: during.value.some((x) => x.approved && x.spots.includes(s.id)),
    asked: during.value.some((x) => !x.approved && x.spots.includes(s.id)),
  })),
)

function pick(date) {
  const extend = first.value && first.value === last.value && date > first.value && eachNight(first.value, date).every(open)
  if (!extend) first.value = date
  last.value = date
  message.value = ''
  chosen.value = chosen.value.filter((id) => !spots.value.find((s) => s.id === id).taken)
}

async function send() {
  if (!chosen.value.length) return (message.value = 'tick where you want to sleep first')
  sending.value = true
  message.value = ''
  try {
    const res = await fetch('/hotel-api/requests', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ first: first.value, last: last.value, spots: chosen.value, name: name.value, note: note.value, email: email.value, share: share.value, website: website.value }),
    })
    const out = await res.json()
    if (!res.ok) throw new Error(out.error)
    message.value = "got it! i'll text you with details or if there are any issues"
    first.value = last.value = note.value = ''
    chosen.value = []
    share.value = false
  } catch (e) {
    message.value = e.message || "that didn't send, try again"
  }
  sending.value = false
  await load()
}
</script>

<style lang="scss" scoped>
.hotel-page {
  max-width: 1180px;
  margin: 0 auto 4em;
  padding: 0 1.5em;

  > section { margin-bottom: 2.5em; }

  // Lets the photos of a spot lie over the calendar pane.
  > section:has(.pics) { position: relative; z-index: 1; }
}

// Leave room for the side navigation, which is fixed on wide screens.
@media (min-width: 1070px) {
  .hotel-page {
    padding-left: 190px;
    padding-right: 2.5em;
  }
}

.intro {
  text-align: center;
  margin-bottom: 1.5em;
}

.map {
  display: block;
  box-sizing: border-box;
  width: 100%;
  height: 14em;
  margin: 0.7em 0 0.3em;
  border: 2.5px solid #111;
}

h2 {
  font-size: 1.2em;
  margin: 0 0 0.5em;
}

button, input, textarea {
  font: inherit;
  color: var(--primary-text-color);
}

:is(button, input, textarea, a):focus-visible {
  outline: 2px solid var(--accent-text-color);
  outline-offset: 2px;
}

.months {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 19em), 1fr));
  gap: 1.5em 2em;
}

// Ruled like a paper calendar.
.cal {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  .dow {
    font-weight: bold;
    border: 0;
    border-bottom: 1.5px solid #111;
  }

  > * {
    box-sizing: border-box;
    text-align: left;
    line-height: 1.2;
    padding: 0.2em 0.35em;
    border: 0 solid #111;
    border-width: 0 1.5px 1.5px 0;
    border-radius: 0;
  }

  > :nth-child(7n + 1):not(.dow) { border-left-width: 1.5px; }

  .gone { color: color-mix(in srgb, currentColor 45%, transparent); }

  button {
    display: flex;
    flex-direction: column;
    justify-content: flex-start;
    align-items: flex-start;
    min-height: 3.4em;
    cursor: pointer;
    background: transparent;

    &:active { transform: none; }
    &:not(.sel):not(:disabled):hover { color: var(--link-hover-color); text-decoration: underline; }
    &:disabled { cursor: default; }
    &:disabled .n { text-decoration: line-through; }
  }

  small {
    display: block;
    font-family: var(--serif-font-stack);
    font-size: 0.68em;
    line-height: 1.1;
  }

  .sel { background: #111; color: #ff9d2e; }
}

// The date stamp my camera prints on photos.
.stamp, .cal .sel {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
}
.stamp {
  display: inline-block;
  padding: 0.15em 0.6em;
  margin-bottom: 0.7em;
  background: #111;
  color: #ff9d2e;
}

form { margin-top: 1.2em; }

form > p { margin-bottom: 0.9em; }

.after { margin-top: 0.7em; }

// What happened after asking, as a big version of the stamp.
.done {
  margin-top: 0.8em;
  padding: 0.5em 0.7em;
  background: #111;
  color: #ff9d2e;
  font-size: 1.3em;
  font-weight: bold;
  line-height: 1.3;
}

// Blanks to fill in, not boxes.
input:not([type='checkbox']), textarea {
  width: 16em;
  max-width: 100%;
  box-sizing: border-box;
  padding: 0 0.2em;
  background: none;
  border: 0;
  border-bottom: 2px solid var(--primary-text-color);
  border-radius: 0;
  vertical-align: bottom;

  &::placeholder { color: inherit; opacity: 0.6; }
}
textarea { width: 19em; field-sizing: content; resize: none; }

fieldset {
  border: 0;
  padding: 0;
  margin: 0 0 0.9em;
}
legend { padding: 0; }

.spot {
  display: flex;
  gap: 0.6em;
  align-items: baseline;
  padding: 0.2em 0 0.2em 0.8em;
  cursor: pointer;

  input { accent-color: #111; width: 0.9em; height: 0.9em; flex: none; }

  &.taken {
    cursor: default;
    .what { text-decoration: line-through; }
  }
}

// Photos of a spot: beside the list on mouse over, or under it once ticked
// where there is no mouse.
.pics {
  display: none;
  gap: 4px;
  grid-template-columns: 1fr 1fr;
  box-sizing: border-box;
  width: 100%;
  max-width: 24em;
  margin: 0.4em 0 0.8em;
  padding: 4px;
  background: #111;

  &.one { grid-template-columns: 1fr; }

  img { display: block; width: 100%; aspect-ratio: 4 / 3; object-fit: cover; }
}
@media (hover: hover) {
  .option { position: relative; width: fit-content; }
  .pics {
    position: absolute;
    z-index: 5;
    top: 100%;
    left: 2em;
    width: 22em;
    max-width: 80vw;
    margin: 0;
    box-shadow: 6px 6px 0 rgb(0 0 0 / 0.35);
    pointer-events: none;
  }
  .spot:hover + .pics, .spot:has(:focus-visible) + .pics { display: grid; }
}
@media (hover: none) {
  .spot:has(:checked) + .pics { display: grid; }
}

.trap { position: absolute; left: -9999px; }

// A small version of the site's framed panes. Pressing it pushes it onto its shadow.
.ask {
  margin: 1em 0 0.4em;
  padding: 0.5em 1.2em;
  background: var(--primary-bg-color);
  border: 2.5px solid #111;
  border-top-width: 9px;
  border-radius: 0;
  box-shadow: 6px 6px 0 #111;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
  font-weight: bold;
  text-transform: uppercase;
  letter-spacing: 0.14em;
  cursor: pointer;

  &:not(:disabled):hover { background: #111; color: #ff9d2e; }
  &:not(:disabled):active { transform: translate(6px, 6px); box-shadow: none; }
  &:disabled { opacity: 0.45; cursor: default; }
}

@media (max-width: 480px) {
  .cal > * { padding: 0.2em 0.2em; }
  .cal small { font-size: 0.6em; }
  .stamp { font-size: 0.85em; }
}
</style>
