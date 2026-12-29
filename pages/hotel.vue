<template>
  <div class="center-container hotel">
    <h1>hotel</h1>

    <p v-if="state === 'loading'">Loading the calendar…</p>
    <p v-else-if="state === 'error'">The calendar didn't load. Reload the page to try again.</p>

    <template v-else>
      <p>Stay with me! Pick your nights, pick a spot and send a request. It isn't booked until I text you.</p>

      <section>
        <div class="month">
          <button type="button" class="step" aria-label="Previous month" :disabled="offset === 0" @click="offset--">&larr;</button>
          <h2 aria-live="polite">{{ monthName }}</h2>
          <button type="button" class="step" aria-label="Next month" :disabled="offset === 12" @click="offset++">&rarr;</button>
        </div>
        <div class="cal">
          <span v-for="(d, i) in 'SMTWTFS'" :key="'h' + i" aria-hidden="true">{{ d }}</span>
          <span v-for="i in lead" :key="'l' + i"></span>
          <button
            v-for="d in days" :key="d.date" type="button" :disabled="d.past || !d.open"
            :class="{ off: d.past || !d.open, part: d.open && d.open < cal.spots.length, sel: first && d.date >= first && d.date <= last }"
            :aria-pressed="!!first && d.date >= first && d.date <= last" @click="pick(d.date)"
          >{{ d.n }}<small v-if="!d.past">{{ d.open ? d.open + ' open' : 'closed' }}</small></button>
        </div>
        <p class="hint">{{ first ? range : 'Tap your first night, then your last night.' }}</p>
      </section>

      <form @submit.prevent="send">
        <h2>where you sleep</h2>
        <button
          v-for="s in spots" :key="s.id" type="button" class="spot" :disabled="!first || s.taken"
          :aria-pressed="spot === s.id" @click="spot = s.id"
        ><strong>{{ s.name }}</strong><span>{{ s.taken ? 'Taken on these nights.' : s.about }}<template v-if="s.asked && !s.taken"> Someone else has asked for it.</template></span></button>
        <p v-if="shared" class="warn">Another guest will be here on some of these nights.</p>
        <label>Your name<input v-model="name" required maxlength="80" autocomplete="name"></label>
        <label>Anything I should know<textarea v-model="note" rows="2" maxlength="1000"></textarea></label>
        <input v-model="website" class="trap" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
        <button type="submit" class="request" :disabled="!first || !spot || sending">{{ sending ? 'Sending…' : 'Send request' }}</button>
        <p role="status" :class="{ warn: failed }">{{ message }}</p>
      </form>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { useSeoMeta } from '#imports'

useSeoMeta({ title: 'Hotel', description: 'come stay with me' })

const state = ref('loading')
const cal = ref({ today: '', spots: [], closed: [], stays: [] })
const offset = ref(0) // months from the current one
const first = ref('')
const last = ref('')
const spot = ref('')
const name = ref('')
const note = ref('')
const website = ref('')
const message = ref('')
const failed = ref(false)
const sending = ref(false)

const api = (method, path, data) =>
  fetch('/hotel-api/' + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: data && JSON.stringify(data),
  })

async function load() {
  try {
    const res = await api('GET', 'calendar')
    if (!res.ok) throw new Error()
    cal.value = await res.json()
    state.value = 'ready'
  } catch {
    state.value = 'error'
  }
}

onMounted(load)

const overlaps = (r, a, b) => r.first <= b && a <= r.last
const pad = (n) => String(n).padStart(2, '0')

const month = computed(() => {
  const [y, m] = cal.value.today.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1 + offset.value, 1))
})
const monthName = computed(() => month.value.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }))
const lead = computed(() => month.value.getUTCDay())
const days = computed(() => {
  const y = month.value.getUTCFullYear(), m = month.value.getUTCMonth()
  const count = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
  return Array.from({ length: count }, (_, i) => {
    const date = `${y}-${pad(m + 1)}-${pad(i + 1)}`
    const taken = new Set(cal.value.stays.filter((s) => s.approved && overlaps(s, date, date)).map((s) => s.spot))
    const closed = cal.value.closed.some((r) => overlaps(r, date, date))
    return { n: i + 1, date, past: date < cal.value.today, open: closed ? 0 : cal.value.spots.length - taken.size }
  })
})

const during = computed(() => (first.value ? cal.value.stays.filter((s) => overlaps(s, first.value, last.value)) : []))
const spots = computed(() =>
  cal.value.spots.map((s) => ({
    ...s,
    taken: during.value.some((x) => x.approved && x.spot === s.id),
    asked: during.value.some((x) => !x.approved && x.spot === s.id),
  })),
)
const shared = computed(() => during.value.some((s) => s.approved))

const nice = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
const range = computed(() => {
  const next = new Date(Date.parse(last.value) + 86400000).toISOString().slice(0, 10)
  return `Arrive ${nice(first.value)}, leave ${nice(next)}.`
})

function pick(date) {
  const extend = first.value && first.value === last.value && date > first.value &&
    !cal.value.closed.some((r) => overlaps(r, first.value, date))
  if (!extend) first.value = date
  last.value = date
  message.value = ''
  if (spots.value.find((s) => s.id === spot.value)?.taken) spot.value = ''
}

async function send() {
  sending.value = true
  failed.value = false
  message.value = ''
  try {
    const res = await api('POST', 'requests', { first: first.value, last: last.value, spot: spot.value, name: name.value, note: note.value, website: website.value })
    const out = await res.json()
    if (!res.ok) throw new Error(out.error)
    message.value = "Request sent! It isn't booked until I text you."
    first.value = last.value = spot.value = note.value = ''
  } catch (e) {
    failed.value = true
    message.value = e.message || "That didn't send. Try again."
  }
  sending.value = false
  await load()
}
</script>

<style lang="scss" scoped>
.hotel {
  margin-bottom: 4em;

  h1, h2 { font-variant: small-caps; letter-spacing: 0.04em; }
  h1 { text-align: center; font-size: 2.2em; }
  h2 { font-size: 1.3em; }
  p { margin: 0.6em 0; }
}

.hint { color: var(--tertiary-text-color); }
.warn { color: #a3231b; font-weight: 600; }
.dark-mode .warn { color: #ff9a90; }

.month { display: flex; justify-content: space-between; align-items: center; margin: 1em 0 0.5em; }

button, input, textarea { font: inherit; color: var(--primary-text-color); }
button { cursor: pointer; border-radius: 6px; }
button:disabled { cursor: default; }
button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 3px solid var(--accent-text-color); outline-offset: 2px; }

.step { min-width: 44px; min-height: 44px; border: 2px solid var(--tertiary-text-color); }
.step:disabled { opacity: 0.3; }

.cal {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 4px;

  span { text-align: center; font-size: 0.75em; color: var(--tertiary-text-color); }

  button {
    min-height: 54px;
    padding: 2px 0;
    line-height: 1.2;
    background: var(--tertiary-bg-color);
    border: 2px solid transparent;
  }
  small { display: block; font-size: 0.65em; }
  .part { background: #f3d9a4; color: #111; }
  .off { background: transparent; color: var(--tertiary-text-color); }
  .sel { border-color: var(--accent-text-color); box-shadow: inset 0 0 0 2px var(--accent-text-color); }
}

.spot {
  display: block;
  width: 100%;
  margin-bottom: 0.5em;
  padding: 0.5em 0.8em;
  text-align: left;
  background: var(--tertiary-bg-color);
  border: 2px solid transparent;

  strong, span { display: block; }
  span { font-size: 0.85em; }
  &:disabled { opacity: 0.55; }
  &[aria-pressed='true'] { border-color: var(--accent-text-color); box-shadow: inset 0 0 0 2px var(--accent-text-color); }
}

label { display: block; margin: 0.7em 0; }
input, textarea {
  display: block;
  box-sizing: border-box;
  width: 100%;
  min-height: 44px;
  padding: 0.35em 0.5em;
  background: var(--tertiary-bg-color);
  border: 1px solid var(--tertiary-text-color);
  border-radius: 6px;
}

.trap { position: absolute; left: -9999px; width: 1px; }

.request {
  min-height: 44px;
  padding: 0.3em 1.1em;
  font-weight: bold;
  border: 2px solid var(--accent-text-color);
  border-radius: 999px;

  &:disabled { opacity: 0.5; }
  &:not(:disabled):hover { background: var(--accent-text-color); color: white; }
}
</style>
