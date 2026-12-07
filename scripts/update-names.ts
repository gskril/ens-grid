/**
 * Removes expired names from src/names.ts using the public CSV exports in
 * https://github.com/gskril/ens-data (no RPC or custom indexing needed).
 *
 * ens-data's `name_events/*.csv` (v1, priced in ETH) and `name_events_v2/*.csv`
 * (ENSv2, priced in USD stablecoins) list every .eth registration and renewal
 * with its fee and UTC date, but not the purchased duration. Rent is a fixed
 * USD rate per second by label length, so the duration is recovered from the
 * fee: v1 fees are converted to USD with the day's Chainlink ETH/USD close from
 * `daily_eth_usd.csv`. Replaying every event in order gives each name's expiry.
 *
 * Usage:
 *   git clone --depth 1 https://github.com/gskril/ens-data ../ens-data
 *   bun scripts/update-names.ts [--data ../ens-data] [--as-of YYYY-MM-DD]
 *   bun scripts/update-names.ts --check nick.eth,vitalik.eth  # print expiries only
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const DAY = 86_400_000
const YEAR_DAYS = 365
const GRACE_DAYS = 90
// Legacy auction-registrar names were migrated with this expiry.
const LEGACY_EXPIRY = Date.UTC(2020, 4, 4)

// USD per 365 days, by label length: [3 chars, 4 chars, 5+ chars]
const V1_RENT = [640, 160, 5]
const V2_RENT = [640, 160, 8]

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const root = resolve(import.meta.dir, '..')
const dataDir = join(resolve(root, arg('--data') ?? '../ens-data'), 'data')
const asOf = arg('--as-of')
  ? Date.parse(`${arg('--as-of')}T00:00:00Z`)
  : Date.now()
const namesPath = join(root, 'src/names.ts')

// Minimal RFC 4180 reader: some labels are quoted and contain commas, quotes
// or line breaks.
function readCsv(path: string): string[][] {
  const lines = readFileSync(path, 'utf8').split('\n')
  const rows: string[][] = []
  for (let i = 1; i < lines.length; i++) {
    let line = lines[i].replace(/\r$/, '')
    if (!line) continue
    if (!line.includes('"')) {
      rows.push(line.split(','))
      continue
    }
    // Join physical lines until the quotes balance.
    while ((line.match(/"/g)?.length ?? 0) % 2 === 1 && i + 1 < lines.length) {
      line += '\n' + lines[++i].replace(/\r$/, '')
    }
    const row: string[] = []
    let field = ''
    let quoted = false
    for (let j = 0; j < line.length; j++) {
      const c = line[j]
      if (quoted) {
        if (c === '"' && line[j + 1] === '"') field += line[++j]
        else if (c === '"') quoted = false
        else field += c
      } else if (c === '"') quoted = true
      else if (c === ',') {
        row.push(field)
        field = ''
      } else field += c
    }
    row.push(field)
    rows.push(row)
  }
  return rows
}

function rentFor(name: string, rates: number[]): number {
  const length = [...name.slice(0, -'.eth'.length)].length
  return rates[Math.min(Math.max(length, 3), 5) - 3]
}

// Durations are almost always whole years; snap estimates that are within a
// few percent of one to absorb intraday ETH/USD movement.
function snap(days: number): number {
  const years = Math.round(days / YEAR_DAYS)
  if (years >= 1 && Math.abs(days - years * YEAR_DAYS) <= years * 0.08 * YEAR_DAYS) {
    return years * YEAR_DAYS
  }
  return Math.round(days)
}

// --- ETH/USD by day --------------------------------------------------------

const ethUsd = new Map<string, number>()
for (const row of readCsv(join(dataDir, 'daily_eth_usd.csv'))) {
  const price = Number(row[1])
  if (row[1] && price > 0) ethUsd.set(row[0], price)
}

// --- Load events -----------------------------------------------------------

interface NameEvent {
  name: string
  register: boolean
  usd: number | null // null when no ETH/USD price is available that day
  eth: number
  date: string
}

const events: NameEvent[] = []

const v1Files = readdirSync(join(dataDir, 'name_events'))
  .filter((f) => f.endsWith('.csv'))
  .sort()
for (const file of v1Files) {
  for (const [name, event, price, date] of readCsv(join(dataDir, 'name_events', file))) {
    const eth = Number(price)
    const rate = ethUsd.get(date)
    events.push({ name, register: event === 'register', eth, usd: rate ? eth * rate : null, date })
  }
}

const v1Count = events.length
for (const file of readdirSync(join(dataDir, 'name_events_v2')).filter((f) => f.endsWith('.csv')).sort()) {
  for (const [name, event, price, , date] of readCsv(join(dataDir, 'name_events_v2', file))) {
    events.push({ name, register: event === 'register', eth: 0, usd: Number(price), date })
  }
}

// Before Chainlink history starts (Jan 2020) there is no daily price. Calibrate
// those days from the fees themselves: the most common 5+ char renewal fee on a
// day is one year of rent ($5).
const impliedEthPerYear = new Map<string, number>()
{
  const byDay = new Map<string, Map<string, number>>()
  for (let i = 0; i < v1Count; i++) {
    const e = events[i]
    if (e.usd !== null || e.register || rentFor(e.name, V1_RENT) !== 5) continue
    const counts = byDay.get(e.date) ?? new Map<string, number>()
    const key = e.eth.toPrecision(3)
    counts.set(key, (counts.get(key) ?? 0) + 1)
    byDay.set(e.date, counts)
  }
  for (const [date, counts] of byDay) {
    const [mode] = [...counts].sort((a, b) => b[1] - a[1])[0]
    impliedEthPerYear.set(date, Number(mode))
  }
}
let lastImplied = 0.04 // ~$5 at early-2019 prices
function usdPaid(e: NameEvent): number {
  if (e.usd !== null) return e.usd
  lastImplied = impliedEthPerYear.get(e.date) ?? lastImplied
  return (e.eth / lastImplied) * 5
}

// Temporary premium on names re-registered right after release (end of grace).
// v1 used a linear $2,000 premium over 28 days from July 2020, then (from late
// January 2022) an exponential premium starting at $100M and halving daily for 21
// days, as does ENSv2.
const LINEAR_PREMIUM_FROM = Date.UTC(2020, 6, 1)
const EXPONENTIAL_PREMIUM_FROM = Date.UTC(2022, 0, 29) // oracle change at block 14,098,763
function premiumUsd(releasedAt: number, time: number): number {
  const elapsedDays = (time - releasedAt) / DAY
  if (elapsedDays < 0 || time < LINEAR_PREMIUM_FROM) return 0
  if (time < EXPONENTIAL_PREMIUM_FROM) return Math.max(0, 2000 * (1 - elapsedDays / 28))
  const start = 100_000_000
  return Math.max(0, start * 0.5 ** elapsedDays - start * 0.5 ** 21)
}

// --- Replay ----------------------------------------------------------------

const expiry = new Map<string, number>()
for (let i = 0; i < events.length; i++) {
  const e = events[i]
  const day = Date.parse(`${e.date}T00:00:00Z`)
  const rent = rentFor(e.name, i >= v1Count ? V2_RENT : V1_RENT)
  const usd = usdPaid(e)
  const prev = expiry.get(e.name) ?? (e.register ? undefined : LEGACY_EXPIRY)

  if (e.register) {
    // Dates have no time of day and the replayed expiry can be off by a day,
    // so bound the premium over a few days around the registration date. With
    // no earlier event (e.g. a released legacy auction name) the release time
    // is unknown.
    let lo: number
    let hi: number
    if (prev !== undefined) {
      const releasedAt = prev + GRACE_DAYS * DAY
      // Registering before the replayed release means that expiry ran long,
      // by an unknown amount; assume the release (and premium) was long past.
      const premiums =
        releasedAt > day + DAY
          ? [0]
          : Array.from({ length: 73 }, (_, h) => premiumUsd(releasedAt, day - DAY + h * 3_600_000))
      lo = ((usd - Math.max(...premiums)) / rent) * YEAR_DAYS
      hi = ((usd - Math.min(...premiums)) / rent) * YEAR_DAYS
    } else {
      hi = (usd / rent) * YEAR_DAYS
      // Only treat it as a premium when the fee would otherwise buy a century.
      const linearEra = day >= LINEAR_PREMIUM_FROM && day < EXPONENTIAL_PREMIUM_FROM
      lo = linearEra && hi > 100 * YEAR_DAYS ? ((usd - 2000) / rent) * YEAR_DAYS : hi
    }
    let days: number
    if (hi - lo < 30) {
      days = (lo + hi) / 2
    } else {
      // Inside the premium window: take the shortest whole-year duration that
      // fits, so an uncertain premium never reads as extra years.
      const years = Math.max(1, Math.ceil(lo / YEAR_DAYS - 0.06))
      days = years * YEAR_DAYS <= hi * 1.06 ? years * YEAR_DAYS : Math.max(28, Math.min(hi, YEAR_DAYS))
    }
    // Anything past a century is an unplaced premium, not purchased time.
    if (days > 100 * YEAR_DAYS) days = YEAR_DAYS
    expiry.set(e.name, day + snap(days) * DAY)
  } else {
    // A renewal is only possible before the grace period ends, so if the
    // estimate says otherwise it was too low: extend from the renewal date.
    const base = prev! + GRACE_DAYS * DAY >= day ? prev! : day
    expiry.set(e.name, base + snap((usd / rent) * YEAR_DAYS) * DAY)
  }
}

const check = arg('--check')
if (check) {
  for (const name of check.split(',')) {
    const t = expiry.get(name)
    console.log(name, t ? new Date(t).toISOString().slice(0, 10) : 'not found')
  }
  process.exit(0)
}

// --- Filter src/names.ts ---------------------------------------------------

const source = readFileSync(namesPath, 'utf8')
const names = [...source.matchAll(/^\s*'([^']+)',$/gm)].map((m) => m[1])
const active = names.filter((name) => (expiry.get(name) ?? 0) > asOf)
const removed = names.length - active.length

const manifest = JSON.parse(readFileSync(join(dataDir, 'manifest.json'), 'utf8'))
const snapshot = new Date(manifest.end_timestamp * 1000).toISOString().slice(0, 10)
const asOfDate = new Date(asOf).toISOString().slice(0, 10)

writeFileSync(
  namesPath,
  `// Names with avatars, filtered to those unexpired as of ${asOfDate}
// Expiry derived from gskril/ens-data (snapshot through ${snapshot}) via scripts/update-names.ts
export const ensNames: string[] = [
${active.map((name) => `  '${name}',`).join('\n')}
]
`,
)

console.log(`${events.length} events, ${expiry.size} names indexed`)
console.log(`kept ${active.length} of ${names.length} names, removed ${removed} expired`)
