// Tests for functions/q/[code].js: the tracked-QR redirect.
// Run with:  npm test
//
// Each test is one scenario from real use or from the November 2026 code
// reviews: a slow Airtable, a room scanning at once, a script making up
// addresses, a typo in a Destination cell. See harness.mjs for the pretend
// Airtable and the controlled clock.

import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import zlib from 'node:zlib'
import qrcode from 'qrcode-generator'
import { ANDROID, CODES, ENV, IPHONE, SCANS, load, setup, smallestGap, visit } from './harness.mjs'

const Q = 'functions/q/[code].js'
const HOME = 'https://mnparkinsons.org/'
const where = async (visitor) => (await visitor.response).headers.get('location')
const ip = (n) => `198.51.${Math.floor(n / 250)}.${(n % 250) + 1}`
// Total of the "NOT RECORDED · about N scans" rows.
const noted = (air) => air.markers().reduce((sum, row) => sum + Number(/about (\d+) scan/.exec(row.fields.Scan)[1]), 0)
// Scan rows that are counted against a code (everything but the notes).
const stored = (air) => air.scans.filter((row) => row.fields['QR Code'])

// ── The basics ─────────────────────────────────────────────────────────────

test('a scan redirects to the Destination with the code attached, and is stored once', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  const row = air.addCode('udall-flyer', { destination: 'https://mnparkinsons.org/#/submit' })

  const visitor = visit(route, 'udall-flyer')
  await advance(300)
  const response = await visitor.response
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('location'), 'https://mnparkinsons.org/?src=udall-flyer#/submit')
  assert.equal(response.headers.get('cache-control'), 'no-store')

  await advance(3000)
  assert.equal(air.scans.length, 1)
  const fields = air.scans[0].fields
  assert.deepEqual(fields['QR Code'], [row.id])
  assert.equal(fields.City, 'Duluth')
  assert.equal(fields.Region, 'Minnesota')
  assert.equal(fields.Country, 'US')
  assert.match(fields.Visitor, /^[0-9a-f]{12}$/)
  assert.match(fields.Scan, /^udall-flyer · \d{4}-\d\d-\d\d$/)
  assert.equal(air.sent('GET', CODES)[0].auth, 'Bearer read-token')
  assert.equal(air.sent('POST', SCANS)[0].auth, 'Bearer write-token')
})

test('odd addresses never reach Airtable and always land on the home page', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  for (const bad of ["x'or'1", '-lead', 'a'.repeat(41), 'x.gif', 'a_b', 'a b', '']) {
    assert.equal(await where(visit(route, bad)), HOME, `code ${JSON.stringify(bad)}`)
  }
  assert.equal(air.calls.length, 0)

  const post = await visit(route, 'udall-flyer', { method: 'POST' }).response
  assert.equal(post.status, 405)
  assert.equal(post.headers.get('allow'), 'GET, HEAD')

  air.addCode('udall-flyer')
  const shouting = visit(route, 'UDALL-Flyer')
  await advance(300)
  assert.equal(await where(shouting), 'https://mnparkinsons.org/?src=udall-flyer')
})

test('without the tokens a scan still redirects, and nothing is written', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })

  const readOnly = visit(route, 'poster', { env: { AIRTABLE_PAT: 'read-token', AIRTABLE_BASE_ID: 'appTEST' } })
  await advance(300)
  assert.equal(await where(readOnly), 'https://mnparkinsons.org/?src=poster#/submit')
  const unknown = visit(route, 'brand-new', { env: { AIRTABLE_PAT: 'read-token', AIRTABLE_BASE_ID: 'appTEST' } })
  await advance(5000)
  assert.equal(await where(unknown), 'https://mnparkinsons.org/?src=brand-new')
  assert.equal(air.calls.filter((call) => call.method !== 'GET').length, 0)

  const bare = visit(route, 'poster', { env: {} })
  assert.equal(await where(bare), 'https://mnparkinsons.org/?src=poster')
})

// ── What the route remembers ───────────────────────────────────────────────

test('a changed Destination takes effect within five minutes', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  const row = air.addCode('poster', { destination: '#/submit' })
  const first = visit(route, 'poster', { ip: ip(1) })
  await advance(300)
  assert.equal(await where(first), 'https://mnparkinsons.org/?src=poster#/submit')

  row.fields.Destination = '#/finder' // the owner edits the cell
  await advance(4 * 60000, 1000)
  const soon = visit(route, 'poster', { ip: ip(2) })
  await advance(300)
  assert.equal(await where(soon), 'https://mnparkinsons.org/?src=poster#/submit', 'still the remembered one at four minutes')

  await advance(2 * 60000, 1000)
  const later = visit(route, 'poster', { ip: ip(3) })
  await advance(300)
  assert.equal(await where(later), 'https://mnparkinsons.org/?src=poster#/finder', 'the new one after five')
})

test('a fresh server instance uses what the data centre already knows', async (t) => {
  const { air, advance } = setup(t)
  const one = await load(Q)
  const two = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  visit(one, 'poster', { ip: ip(1) })
  await advance(3000)
  assert.equal(air.count('GET', CODES), 1)

  const visitor = visit(two, 'poster', { ip: ip(2) })
  await advance(3000)
  assert.equal(await where(visitor), 'https://mnparkinsons.org/?src=poster#/submit')
  assert.equal(air.count('GET', CODES), 1, 'no second lookup: the edge cache answered')
  assert.equal(air.scansFor('poster').length, 2)
})

// ── A slow or silent Airtable (review: "redirect waits with no time limit") ─

test('a slow Airtable holds the visitor for at most five seconds, and the scan is still counted', async (t) => {
  const { air, advance } = setup(t, { latency: 6000 })
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })

  // Nothing is remembered about the code, so only Airtable knows where it leads.
  const visitor = visit(route, 'poster')
  await advance(4900)
  assert.equal(visitor.done, false, 'still waiting for Airtable at 4.9 s')
  await advance(300)
  assert.equal(visitor.done, true, 'sent on by 5.2 s')
  // The Destination was not known in time, so: the home page.
  assert.equal(await where(visitor), 'https://mnparkinsons.org/?src=poster')

  air.latency = 100
  await advance(8000)
  assert.equal(air.scansFor('poster').length, 1, 'counted once Airtable answered')
})

test('Airtable waking up slowly (four seconds) still gets a first scan to its Destination', async (t) => {
  const { air, advance } = setup(t, { latency: 4000 }) // its first answer after the base has sat idle
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  const visitor = visit(route, 'poster')
  await advance(4300)
  assert.equal(await where(visitor), 'https://mnparkinsons.org/?src=poster#/submit')
  air.latency = 100
  await advance(4000)
  assert.equal(air.scansFor('poster').length, 1)
})

test('a code scanned before waits one second for a slow Airtable, then uses what is remembered', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  const row = air.addCode('poster', { destination: '#/submit' })
  visit(route, 'poster', { ip: ip(1) })
  await advance(3000)
  await advance(6 * 60000, 1000) // past the five minutes an answer is trusted

  // Airtable is waking up: four seconds for this answer.
  air.latency = 4000
  const slow = visit(route, 'poster', { ip: ip(2) })
  await advance(900)
  assert.equal(slow.done, false, 'Airtable gets a second to answer')
  await advance(300)
  assert.equal(slow.done, true, 'then the remembered Destination is used')
  assert.equal(await where(slow), 'https://mnparkinsons.org/?src=poster#/submit')
  await advance(12000) // the lookup takes four seconds, and so does the write
  assert.equal(air.scansFor('poster').length, 2, 'and the scan is counted once the answer is in')

  // With Airtable quick again, a changed Destination is picked up straight away.
  air.latency = 100
  row.fields.Destination = '#/finder'
  await advance(6 * 60000, 1000)
  const quick = visit(route, 'poster', { ip: ip(3) })
  await advance(400)
  assert.equal(await where(quick), 'https://mnparkinsons.org/?src=poster#/finder')
})

test('when Airtable does not answer at all, a code scanned before still goes to its Destination', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  const first = visit(route, 'poster')
  await advance(3000)
  assert.equal(await where(first), 'https://mnparkinsons.org/?src=poster#/submit')

  await advance(6 * 60000, 1000) // past the five minutes an answer is trusted
  air.respond = (call) => (call.method === 'GET' ? { hang: true } : null)

  const second = visit(route, 'poster', { ip: ip(2) })
  await advance(1200)
  assert.equal(second.done, true)
  assert.equal(await where(second), 'https://mnparkinsons.org/?src=poster#/submit', 'the remembered Destination')
  await advance(12000)
  assert.equal(air.scansFor('poster').length, 2, 'and counted against the remembered row')

  const stranger = visit(route, 'never-seen', { ip: ip(3) })
  await advance(5200)
  assert.equal(await where(stranger), 'https://mnparkinsons.org/?src=never-seen')
  await advance(12000)
  assert.equal(air.codes.length, 1, 'nothing is created when Airtable cannot be asked')
})

test('one stuck lookup does not hold up everyone else scanning that code', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  let stuck = 1
  air.respond = (call) => (call.method === 'GET' && stuck-- > 0 ? { hang: true } : null) // only the first call hangs

  const people = []
  for (let n = 0; n < 8; n++) {
    people.push(visit(route, 'poster', { ip: ip(n) }))
    await advance(1000)
  }
  await advance(15000)
  for (const [n, person] of people.entries()) {
    assert.equal(await where(person), 'https://mnparkinsons.org/?src=poster#/submit', `person ${n + 1}`)
  }
  assert.equal(air.count('GET', CODES), 2, 'the stuck call, and one more once it looked stuck')
  assert.equal(air.scansFor('poster').length, 8)
})

test('scans that cannot be counted are owned up to in a NOT RECORDED row', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  const healthyFrom = Date.now() + 20000
  air.respond = (call) => (Date.now() < healthyFrom ? { status: 500 } : null) // Airtable is down for 20 seconds

  for (let n = 0; n < 6; n++) {
    const person = visit(route, 'poster', { ip: ip(n) })
    await advance(3000)
    assert.equal(await where(person), 'https://mnparkinsons.org/?src=poster', 'still reaches the site')
  }
  assert.equal(air.scans.length, 0)

  await advance(22000)
  visit(route, 'poster', { ip: ip(9) })
  await advance(6000)
  assert.equal(air.scansFor('poster').length, 1)
  assert.equal(air.markers().length, 1)
  assert.equal(air.markers()[0].fields.Scan, 'NOT RECORDED · about 6 scans')
  assert.ok(!('QR Code' in air.markers()[0].fields), 'the note is not counted against any code')
  assert.ok(Date.parse(air.markers()[0].fields.Time) < healthyFrom, 'and is dated when the trouble began')
})

// ── Destinations typed by hand (review: "mistyped Destination is a dead link") ─

test('a Destination that is plainly not an address falls back to the home page', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  const cases = [
    ['', 'https://mnparkinsons.org/?src=CODE'],
    ['https://mnparkinsons.org/#/activity/recUajXmBFDuLg4TW', 'https://mnparkinsons.org/?src=CODE#/activity/recUajXmBFDuLg4TW'],
    ['mnparkinsons.org/#/submit', 'https://mnparkinsons.org/?src=CODE#/submit'],
    ['#/submit', 'https://mnparkinsons.org/?src=CODE#/submit'],
    ['  #/submit  ', 'https://mnparkinsons.org/?src=CODE#/submit'],
    ['/#/finder?type=Yoga', 'https://mnparkinsons.org/?src=CODE#/finder?type=Yoga'],
    ['https://www.parkinson.org/walk?a=1', 'https://www.parkinson.org/walk?a=1'],
    ['https://example.org:8443/page', 'https://example.org:8443/page'],
    // Slips that used to become hosts like https://submit/
    ['submit', 'https://mnparkinsons.org/?src=CODE'],
    ['activity/recUajXmBFDuLg4TW', 'https://mnparkinsons.org/?src=CODE'],
    ['submit.html', 'https://mnparkinsons.org/?src=CODE'],
    ['serene.mp4', 'https://mnparkinsons.org/?src=CODE'],
    ['www.mnparkinsons', 'https://mnparkinsons.org/?src=CODE'],
    ['mnparkinsons.ogr/#/submit', 'https://mnparkinsons.org/?src=CODE'],
    ['https:/mnparkinsons.org/#/submit', 'https://mnparkinsons.org/?src=CODE'],
    ['the finder page', 'https://mnparkinsons.org/?src=CODE'],
    ['https://192.168.1.1/x', 'https://mnparkinsons.org/?src=CODE'],
    ['https://localhost/x', 'https://mnparkinsons.org/?src=CODE'],
    ['javascript:alert(1)', 'https://mnparkinsons.org/?src=CODE'],
    ['http://insecure.example/', 'https://mnparkinsons.org/?src=CODE'],
    // Another site has to be a full https:// address, or start with www.
    ['www.parkinson.org/walk', 'https://www.parkinson.org/walk'],
    ['WWW.Parkinson.org/walk?a=1', 'https://www.parkinson.org/walk?a=1'],
    ['www.parkinson.org:8443/walk', 'https://mnparkinsons.org/?src=CODE'],
    ['//www.parkinson.org/walk', 'https://mnparkinsons.org/?src=CODE'],
    ['zoom.us/j/1234567890', 'https://mnparkinsons.org/?src=CODE'],
    ['parkinson.org/walk', 'https://mnparkinsons.org/?src=CODE'],
    // Our own site over http: same page over https; but never on a port
    ['http://mnparkinsons.org/#/submit', 'https://mnparkinsons.org/?src=CODE#/submit'],
    ['mnparkinsons.org:80/#/submit', 'https://mnparkinsons.org/?src=CODE'],
    ['http://mnparkinsons.org:8080/#/submit', 'https://mnparkinsons.org/?src=CODE'],
    // An email address is not a page
    ['info@mnparkinsons.org', 'https://mnparkinsons.org/?src=CODE'],
    ['someone@gmail.com', 'https://mnparkinsons.org/?src=CODE'],
    ['mailto:someone@gmail.com', 'https://mnparkinsons.org/?src=CODE'],
    ['https://user:pw@example.org/page', 'https://mnparkinsons.org/?src=CODE'],
    // The site's other host names are still "our site": tagged, and never a loop
    ['https://www.mnparkinsons.org/#/submit', 'https://www.mnparkinsons.org/?src=CODE#/submit'],
    ['https://mnparkinsons.pages.dev/#/finder', 'https://mnparkinsons.pages.dev/?src=CODE#/finder'],
    ['https://some-branch.mnparkinsons.pages.dev/#/finder', 'https://some-branch.mnparkinsons.pages.dev/?src=CODE#/finder'],
    ['https://mnparkinsons.org/q/other', 'https://mnparkinsons.org/?src=CODE'],
    ['https://www.mnparkinsons.org/q/other', 'https://mnparkinsons.org/?src=CODE'],
    ['https://some-branch.mnparkinsons.pages.dev/q/other', 'https://mnparkinsons.org/?src=CODE'],
    ['https://mnparkinsons.org/%71/other', 'https://mnparkinsons.org/?src=CODE'],
    ['https://mnparkinsons.org//q/other', 'https://mnparkinsons.org/?src=CODE'],
    // What cannot be caught: a misspelling that still looks like an address
    ['https://mnparkinsons.ogr/#/submit', 'https://mnparkinsons.ogr/#/submit'],
  ]
  for (const [index, [destination, expected]] of cases.entries()) {
    const code = `dest-${index}`
    air.addCode(code, { destination })
    const visitor = visit(route, code, { ip: ip(index) })
    await advance(3200) // slower than the lookup ration refills
    assert.equal(await where(visitor), expected.replace('CODE', code), `Destination ${JSON.stringify(destination)}`)
  }
})

// ── Person or robot (review: "link previews count as people") ──────────────

test('only a person opening the link is counted', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  const warm = visit(route, 'poster', { ip: ip(0) })
  await advance(3000)
  await warm.response

  const chrome =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
  const clients = [
    // People
    ['iPhone Safari', true, {}],
    ['Android Chrome', true, { ua: ANDROID }],
    ['desktop Chrome navigating', true, { ua: chrome, headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } }],
    ['a CUBOT-brand phone', true, { ua: 'Mozilla/5.0 (Linux; Android 11; CUBOT NOTE 20 PRO) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.45 Mobile Safari/537.36' }],
    ['a QR reader app that tags its browser', true, { ua: 'Mozilla/5.0 (Linux; Android 13; SM-A536U Build/TP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.0.0 Mobile Safari/537.36 QRScanner/3.2' }],
    ['a click in Word or PowerPoint (Office fetches the link itself)', true, { ua: 'Mozilla/4.0 (compatible; ms-office; MSOffice 16)', accept: '*/*' }],
    ['a click in newer Office', true, { ua: 'Microsoft Office/16.0 (Windows NT 10.0; Microsoft Word 16.0.17328; Pro)', accept: null }],
    // Not people
    ['WhatsApp link preview', false, { ua: 'WhatsApp/2.23.20.0 A', accept: null }],
    ['Signal link preview', false, { ua: 'WhatsApp/2', accept: null }],
    ['Facebook crawler', false, { ua: 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)', accept: '*/*' }],
    ['iMessage link preview', false, { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0' }],
    ['Googlebot smartphone', false, { ua: 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }],
    ['headless Chrome', false, { ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/119.0.0.0 Safari/537.36' }],
    ['curl', false, { ua: 'curl/8.4.0', accept: '*/*' }],
    ['a script wearing a browser name', false, { ua: chrome, accept: '*/*' }],
    ['okhttp', false, { ua: 'okhttp/4.12.0', accept: null }],
    ['python-requests', false, { ua: 'python-requests/2.31.0', accept: '*/*' }],
    ['no user agent', false, { ua: null }],
    ['an <img> or fetch() pointing at the link', false, { ua: chrome, headers: { 'sec-fetch-mode': 'no-cors' } }],
    ['a page that frames the link in a hidden <iframe>', false, { ua: chrome, headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' } }],
    ['a page preview marked the old way', false, { headers: { 'x-purpose': 'preview' } }],
    ['Opera Mini in extreme data-saving mode (a known gap)', false, { ua: 'Opera/9.80 (Android; Opera Mini/8.0.1807/36.1609; U; en) Presto/2.12.423 Version/12.16' }],
    ['a HEAD link check', false, { method: 'HEAD' }],
    ['a Cloudflare-verified crawler', false, { cf: { verifiedBotCategory: 'Search Engine Crawler' } }],
  ]
  for (const [index, [name, person, options]] of clients.entries()) {
    const before = air.scans.length
    const visitor = visit(route, 'poster', { ip: ip(index + 1), ...options })
    await advance(4000)
    assert.equal((await visitor.response).status, 302, `${name} is still redirected`)
    assert.equal(air.scans.length - before, person ? 1 : 0, `${name} ${person ? 'is' : 'is not'} counted`)
  }
})

test('a browser loading the link ahead of the person is told to come back when they really open it', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  const guess = await visit(route, 'poster', { headers: { 'sec-fetch-mode': 'navigate', 'sec-purpose': 'prefetch;prerender' } }).response
  assert.equal(guess.status, 503, 'declined: the browser drops its speculative copy')
  assert.equal(air.calls.length, 0)

  const real = visit(route, 'poster', { headers: { 'sec-fetch-mode': 'navigate' } })
  await advance(4000)
  assert.equal((await real.response).status, 302)
  assert.equal(air.scansFor('poster').length, 1, 'the real opening is the one that counts')
})

// ── Made-up addresses (review: "uncached lookups", "minting rows") ─────────

test('made-up addresses cannot spend the Airtable budget or mint rows freely', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)

  // Eight different made-up codes at the same instant, from a script.
  const scripted = Array.from({ length: 8 }, (_, n) => visit(route, `junk-${n}`, { ua: 'curl/8.4.0', accept: '*/*', ip: ip(n) }))
  await advance(3000)
  for (const visitor of scripted) assert.equal(await where(visitor), HOME)
  assert.ok(air.count('GET', CODES) <= 1, `robots share one lookup, saw ${air.count('GET', CODES)}`)
  assert.equal(air.codes.length, 0, 'robots never create rows')

  // The same from something that passes for a person, twenty of them.
  const before = air.calls.length
  const people = Array.from({ length: 20 }, (_, n) => visit(route, `typo-${n}`, { ip: ip(100 + n) }))
  await advance(40000)
  for (const [n, visitor] of people.entries()) assert.equal(await where(visitor), `https://mnparkinsons.org/?src=typo-${n}`)
  const calls = air.calls.slice(before)
  const lookups = calls.filter((call) => call.method === 'GET' && !/CREATED_TIME/.test(call.url.search))
  assert.ok(lookups.length <= 13, `lookups are rationed (8 at once, then one every 3 seconds), saw ${lookups.length}`)
  assert.ok(air.codes.length >= 1 && air.codes.length <= 5, `rows are rationed too, saw ${air.codes.length}`)
  // And however much there was to do, the calls were spread out: never more
  // than two in any second from one instance.
  assert.ok(smallestGap(calls) >= 500, `calls at least 500 ms apart, saw ${smallestGap(calls)}`)
})

test('new codes are capped at about twenty a day across the whole table', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  const people = []
  for (let n = 0; n < 25; n++) {
    people.push(visit(route, `new-${n}`, { ip: ip(n) }))
    await advance(15000, 250)
  }
  await advance(10000, 250)
  for (const [n, visitor] of people.entries()) assert.equal(await where(visitor), `https://mnparkinsons.org/?src=new-${n}`)
  assert.equal(air.codes.length, 20)
  assert.equal(stored(air).length, 20, 'scans of codes that were not registered are not stored')

  // A day later the window has moved on, and the five that missed out are owned up to.
  await advance(24 * 3600000, 600000)
  const later = visit(route, 'tomorrow', { ip: ip(99) })
  await advance(10000, 250)
  await later.response
  assert.equal(air.rowsFor('tomorrow').length, 1)
  assert.equal(noted(air), 5)
})

// ── A new code's first scans (review: "duplicate rows", "burst trips limit") ─

test('the first scan of a new code creates its row and is counted', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  const visitor = visit(route, 'spring-walk')
  await advance(300)
  assert.equal(await where(visitor), 'https://mnparkinsons.org/?src=spring-walk')
  await advance(6000)
  assert.equal(air.codes.length, 1)
  assert.equal(air.codes[0].fields.Code, 'spring-walk')
  assert.equal(air.codes[0].fields.Name, 'spring-walk')
  assert.match(air.codes[0].fields.Notes, /^Added automatically the first time this code was scanned \(\d{4}-\d\d-\d\d\)\.$/)
  assert.equal(air.scansFor('spring-walk').length, 1)
})

test('a room scanning a brand-new code at once makes one row and a handful of calls', async (t) => {
  const { air, advance } = setup(t)
  air.limiter = true // 5 requests a second, like the real base
  const route = await load(Q)
  const room = Array.from({ length: 30 }, (_, n) => visit(route, 'on-the-slide', { ip: ip(n) }))
  await advance(10000)
  for (const visitor of room) assert.equal(await where(visitor), 'https://mnparkinsons.org/?src=on-the-slide')
  assert.equal(air.rowsFor('on-the-slide').length, 1)
  assert.equal(air.scansFor('on-the-slide').length, 30)
  assert.equal(air.count('POST', CODES), 1)
  assert.equal(air.count('GET', CODES), 3, 'one lookup, one check before creating, one check for a twin')
  assert.ok(!air.calls.some((call) => call.status === 429), 'the base was never rate limited')
})

test('server instances in one data centre take turns registering a new code', async (t) => {
  const { air, advance } = setup(t)
  air.limiter = true // 5 requests a second, like the real base
  const instances = [await load(Q), await load(Q), await load(Q), await load(Q)]
  // A code nobody has scanned before goes up on a slide: 24 phones in three
  // seconds, served by four instances.
  const room = []
  for (let n = 0; n < 24; n++) {
    room.push(visit(instances[n % 4], 'on-the-slide', { ip: ip(n) }))
    await advance(125, 25)
  }
  await advance(12000)
  for (const visitor of room) assert.equal(await where(visitor), 'https://mnparkinsons.org/?src=on-the-slide')
  assert.equal(air.count('POST', CODES), 1, 'one instance registered it; the others waited for its row')
  assert.equal(air.rowsFor('on-the-slide').length, 1)
  assert.equal(air.scansFor('on-the-slide').length, 24, 'every scan counted against it')
  assert.ok(!air.calls.some((call) => call.status === 429), 'the base was never rate limited')
})

test('two server instances registering the same new code count against one row', async (t) => {
  const { air, cache, advance } = setup(t)
  // Neither sees the other's "registering" mark: the same instant, or two data centres.
  cache.hide = (key) => key.includes('/registering/')
  const one = await load(Q)
  const two = await load(Q)
  const a = visit(one, 'table-tent', { ip: ip(1) })
  await advance(100)
  const b = visit(two, 'table-tent', { ip: ip(2) })
  await advance(10000)
  await Promise.all([a.response, b.response])
  assert.equal(air.count('POST', CODES), 2, 'both instances did create a row (the race happened)')
  // Nothing is deleted (a row may already be in use elsewhere): one row gets
  // every scan and the other is left as a spare with none.
  assert.equal(air.count('DELETE', CODES), 0)
  const used = new Set(air.scansFor('table-tent').map((scan) => scan.fields['QR Code'][0]))
  assert.equal(air.scansFor('table-tent').length, 2)
  assert.equal(used.size, 1, 'both scans count against the same row')

  // And every later scan, from either instance, lands on that same row.
  visit(one, 'table-tent', { ip: ip(3) })
  visit(two, 'table-tent', { ip: ip(4) })
  await advance(6000)
  assert.equal(new Set(air.scansFor('table-tent').map((scan) => scan.fields['QR Code'][0])).size, 1)
  assert.equal(air.scansFor('table-tent').length, 4)
})

test('an instance that saw only the spare twin row moves to the shared one within seconds', async (t) => {
  const { air, cache, advance } = setup(t)
  cache.hide = (key) => key.includes('/registering/') // as above: the race happens
  const [one, two, three] = [await load(Q), await load(Q), await load(Q)]
  // The row made first gets the id that sorts last, so the row made second is
  // the one every lookup settles on (both are made in the same second).
  air.codeIds.push('recCzzzzzzzzzzzzzz', 'recCaaaaaaaaaaaaaa')
  await advance(300)
  visit(one, 'table-tent', { ip: ip(1) })
  await advance(900)
  visit(two, 'table-tent', { ip: ip(2) }) // checks for the row just before the first instance's lands
  // The third instance asks between the two rows appearing: it sees only the
  // row that will end up the spare.
  while (air.rowsFor('table-tent').length === 0) await advance(50)
  assert.deepEqual(air.rowsFor('table-tent').map((row) => row.id), ['recCzzzzzzzzzzzzzz'], 'one row exists when the third instance looks')
  visit(three, 'table-tent', { ip: ip(3) })
  await advance(9000)
  const made = air.rowsFor('table-tent')
  assert.equal(made.length, 2, 'the race happened, and the third instance did not add a row of its own')
  assert.equal(Math.floor(made[0].created / 1000), Math.floor(made[1].created / 1000), 'both in the same second, so the id decides')

  // Scans on the third instance over the next minutes.
  for (const [n, wait] of [0, 5000, 25000, 90000, 120000].entries()) {
    await advance(wait, 500)
    visit(three, 'table-tent', { ip: ip(10 + n) })
    await advance(6000)
  }
  const perRow = (id) => air.scans.filter((scan) => (scan.fields['QR Code'] || [])[0] === id).length
  assert.ok(perRow('recCzzzzzzzzzzzzzz') <= 1, `the spare took at most the one scan that raced it, saw ${perRow('recCzzzzzzzzzzzzzz')}`)
  assert.equal(perRow('recCaaaaaaaaaaaaaa') + perRow('recCzzzzzzzzzzzzzz'), 8)
})

test('a renamed or deleted Name or Notes column does not stop new codes registering', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.codeFields.delete('Notes')
  const visitor = visit(route, 'new-poster')
  await advance(8000)
  await visitor.response
  assert.equal(air.rowsFor('new-poster').length, 1)
  assert.deepEqual(Object.keys(air.rowsFor('new-poster')[0].fields), ['Code'])
  assert.equal(air.scansFor('new-poster').length, 1)
})

// ── Many scans (review: "unbounded rows", "full buffer", "stranded rows") ──

test('a busy code costs one lookup, and a burst is written in full, ten rows a call, a second apart', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  for (let n = 0; n < 45; n++) {
    visit(route, 'poster', { ip: ip(n) })
    await advance(110, 10)
  }
  await advance(20000)
  assert.equal(air.count('GET', CODES), 1)
  assert.equal(air.scansFor('poster').length, 45, 'nothing left behind, with no later request to rescue it')
  const writes = air.sent('POST', SCANS)
  assert.ok(writes.every((call) => call.body.records.length <= 10))
  assert.ok(smallestGap(writes) >= 1000, `writes at least a second apart, saw ${smallestGap(writes)}`)
})

test('a steady stream is batched, not one write per scan', async (t) => {
  const { air, advance } = setup(t, { latency: 60 })
  const route = await load(Q)
  air.addCode('poster')
  for (let n = 0; n < 54; n++) {
    visit(route, 'poster', { ip: ip(n) })
    await advance(226, 113)
  }
  await advance(10000)
  assert.equal(air.scansFor('poster').length, 54)
  const writes = air.sent('POST', SCANS)
  assert.ok(writes.length <= 16, `about one write a second, saw ${writes.length}`)
  assert.ok(smallestGap(writes) >= 1000)
})

test('one address repeating a scan is rationed whatever browser it claims, and every scan is stored or noted', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  for (let n = 0; n < 400; n++) {
    // One address, once a second, changing its browser name every time.
    visit(route, 'poster', { ua: `Mozilla/5.0 (Windows NT 10.0; rv:${n}.0) Gecko/20100101 Firefox/${n}.0` })
    await advance(1000, 250)
  }
  await advance(20000, 250)
  // 300 at once, then one every two minutes: three more in those 400 seconds.
  assert.equal(air.scansFor('poster').length, 303)
  assert.ok(air.markers().length >= 1, 'a note says scans went unrecorded')

  await advance(10 * 60000, 1000)
  for (let n = 0; n < 5; n++) {
    visit(route, 'poster')
    await advance(1000, 250)
  }
  await advance(20000, 250)
  assert.equal(air.scansFor('poster').length, 308, 'five more allowances came back in ten minutes')
  // Notes are at least ten minutes apart, each covering what was lost since
  // the one before. Between them they account for every scan not stored.
  assert.equal(air.scansFor('poster').length + noted(air), 405)
  assert.ok(air.markers().length <= 2)
})

test('a hall full of different people is stored in full', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('keynote')
  for (let n = 0; n < 300; n++) {
    visit(route, 'keynote', { ip: ip(n), ua: n % 2 ? IPHONE : ANDROID })
    await advance(200, 50)
  }
  await advance(40000, 250)
  assert.equal(air.scansFor('keynote').length, 300)
  assert.equal(air.markers().length, 0)
})

test('a hall of 300 phones behind one venue Wi-Fi address is stored in full', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('keynote')
  for (let n = 0; n < 300; n++) {
    visit(route, 'keynote') // every phone behind the one address
    await advance(400, 100)
  }
  await advance(40000, 250)
  assert.equal(air.scansFor('keynote').length, 300)
  assert.equal(air.markers().length, 0)
})

test('one server instance stores 600 scans at once and then 600 an hour, whoever asks', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  for (let n = 0; n < 900; n++) {
    visit(route, 'poster', { ip: ip(n) }) // every request a "different visitor"
    await advance(330, 110)
  }
  await advance(60000, 500)
  const kept = air.scansFor('poster').length
  assert.ok(kept >= 600 && kept <= 660, `600 plus what trickled back in five minutes, saw ${kept}`)
  assert.ok(air.markers().length >= 1)

  // The rest are owned up to once the next note is due.
  await advance(11 * 60000, 1000)
  visit(route, 'poster', { ip: ip(990) })
  await advance(20000, 500)
  assert.equal(air.scansFor('poster').length + noted(air), 901)
})

// ── When a write goes wrong (review: "never retried", "wedged", "stuck") ───

test('a write refused with the gateway error Airtable calls safe to retry is tried again', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  let failures = 1
  air.respond = (call) => (call.table === SCANS && failures-- > 0 ? { status: 502 } : null)
  visit(route, 'poster')
  await advance(12000)
  assert.equal(air.count('POST', SCANS), 2)
  assert.equal(air.scansFor('poster').length, 1)
})

for (const [name, failure] of [
  ['answers 503 (which can come after the rows were saved)', { status: 503 }],
  ['drops the connection', { error: true }],
  ['never answers', { hang: true }],
]) {
  test(`a write that ${name} is not sent twice; it is noted instead`, async (t) => {
    const { air, advance } = setup(t)
    const route = await load(Q)
    air.addCode('poster')
    let failures = 1
    air.respond = (call) => (call.table === SCANS && failures-- > 0 ? failure : null)
    visit(route, 'poster', { ip: ip(1) })
    await advance(30000)
    assert.equal(air.count('POST', SCANS), 1, 'one attempt only')
    assert.equal(air.scans.length, 0)

    visit(route, 'poster', { ip: ip(2) }) // the next scan brings the note with it
    await advance(6000)
    assert.equal(air.scansFor('poster').length, 1)
    assert.equal(noted(air), 1)
  })
}

test('a slow Airtable does not make the NOT RECORDED note repeat', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  // Every write takes longer than the route will wait for it.
  air.respond = (call) => (call.table === SCANS ? { hang: true } : null)
  for (let n = 0; n < 12; n++) {
    visit(route, 'poster', { ip: ip(n) })
    await advance(20000, 500)
  }
  air.respond = null
  for (let n = 0; n < 3; n++) {
    visit(route, 'poster', { ip: ip(50 + n) })
    await advance(20000, 500)
  }
  // Five minutes in all: at most one note was attempted in that time.
  const attempts = air
    .sent('POST', SCANS)
    .filter((call) => call.body.records.some((record) => String(record.fields.Scan).startsWith('NOT RECORDED')))
  assert.ok(attempts.length <= 1, `notes attempted: ${attempts.length}`)
})

test('after a 429 this route stays silent for half a minute, then the next scan writes everything', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  let limited = 1
  air.respond = (call) => (call.table === SCANS && limited-- > 0 ? { status: 429 } : null)

  visit(route, 'poster', { ip: ip(1) })
  await advance(2000)
  const afterLimit = air.calls.length
  assert.equal(air.calls.at(-1).status, 429)

  // During the lockout: a remembered code still redirects; nothing calls Airtable.
  const remembered = visit(route, 'poster', { ip: ip(2) })
  const unknown = visit(route, 'something-else', { ip: ip(3) })
  await advance(20000)
  assert.equal(await where(remembered), 'https://mnparkinsons.org/?src=poster')
  assert.equal(await where(unknown), 'https://mnparkinsons.org/?src=something-else')
  assert.equal(air.calls.length, afterLimit, 'not one call during the lockout')

  await advance(15000)
  visit(route, 'poster', { ip: ip(4) })
  await advance(5000)
  assert.equal(air.scansFor('poster').length, 3, 'the two held rows and the new one')
  assert.equal(noted(air), 1, 'and the scan of the code that could not be looked up is owned up to')
})

test('rows held back by a 429 are written on the next ordinary page load, without another scan', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  const here = path.dirname(fileURLToPath(import.meta.url))
  // The very copy of the API middleware that the route imported.
  const middleware = await import(pathToFileURL(path.resolve(here, '../functions/api/_middleware.js')).href)
  air.addCode('poster')
  let limited = 1
  air.respond = (call) => (call.table === SCANS && limited-- > 0 ? { status: 429 } : null)
  visit(route, 'poster')
  await advance(40000)
  assert.equal(air.scansFor('poster').length, 0)

  await middleware.onRequest({
    request: new Request('https://mnparkinsons.org/api/activities', { headers: { 'user-agent': IPHONE } }),
    env: ENV,
    next: async () => new Response('{}'),
    waitUntil: () => {},
  })
  await advance(5000)
  assert.equal(air.scansFor('poster').length, 1)
})

test('a burst that meets a 429 and fills the buffer recovers, gently, once the lockout ends', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  let limited = 1
  air.respond = (call) => (call.table === SCANS && limited-- > 0 ? { status: 429 } : null)
  for (let n = 0; n < 250; n++) {
    visit(route, 'poster', { ip: ip(n) })
    await advance(80, 20)
  }
  await advance(60000, 250)
  // The requests still alive when the lockout ended started on the backlog themselves...
  assert.ok(air.scansFor('poster').length >= 40, `part of the backlog, saw ${air.scansFor('poster').length}`)
  // ...at the gentle pace: no rush back the moment the lockout lifts.
  assert.ok(smallestGap(air.sent('POST', SCANS).slice(1)) >= 1000)

  // And the instance is not wedged: the next scans are written, along with
  // whatever was still waiting. Fifty arrived while the buffer was full.
  for (let n = 0; n < 5; n++) visit(route, 'poster', { ip: ip(500 + n) })
  await advance(25000)
  assert.equal(air.scansFor('poster').length, 205)
  assert.equal(noted(air), 50)
})

test('a write run that is cut off does not stop later scans being written', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  let cutOff = 1
  // The first write never settles and cannot be cancelled: what a request
  // looks like after Cloudflare has stopped running its background work.
  air.respond = (call) => (call.table === SCANS && cutOff-- > 0 ? { hang: true, deaf: true } : null)
  visit(route, 'poster', { ip: ip(1) })
  await advance(5000)
  visit(route, 'poster', { ip: ip(2) })
  await advance(25000)
  assert.equal(air.scansFor('poster').length, 1, 'the second scan took over inside its own time')
  visit(route, 'poster', { ip: ip(3) })
  await advance(30000)
  visit(route, 'poster', { ip: ip(4) })
  await advance(6000)
  assert.equal(air.scansFor('poster').length, 3)
  assert.equal(noted(air), 1, 'the row the cut-off run was holding is owned up to')
})

test('a create that is cut off does not stop the code registering later', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  let cutOff = 1
  air.respond = (call) => (call.table === CODES && call.method === 'POST' && cutOff-- > 0 ? { hang: true, deaf: true } : null)
  visit(route, 'new-flyer', { ip: ip(1) })
  await advance(30000)
  assert.equal(air.rowsFor('new-flyer').length, 0)
  visit(route, 'new-flyer', { ip: ip(2) })
  await advance(10000)
  assert.equal(air.rowsFor('new-flyer').length, 1)
  assert.equal(air.scansFor('new-flyer').length, 1)
})

test('a scan pointing at a deleted row is dropped alone, and the code starts afresh', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('old-flyer')
  air.addCode('poster')
  visit(route, 'old-flyer', { ip: ip(1) })
  visit(route, 'poster', { ip: ip(2) })
  await advance(4000)
  assert.equal(air.scans.length, 2)

  air.codes = air.codes.filter((row) => row.fields.Code !== 'old-flyer') // the owner deletes the row
  visit(route, 'old-flyer', { ip: ip(3) }) // still remembered for a few minutes
  visit(route, 'poster', { ip: ip(4) })
  await advance(8000)
  assert.equal(air.scansFor('poster').length, 2, 'the good row in the same batch still got in')

  visit(route, 'old-flyer', { ip: ip(5) }) // no longer remembered: registers again
  await advance(8000)
  assert.equal(air.rowsFor('old-flyer').length, 1)
  assert.equal(air.scansFor('old-flyer').length, 1)
})

test('a scan table that refuses rows for another reason does not cost a lookup on every scan', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  air.scanFields.delete('City') // someone renamed a QR Scans column: every row is refused
  for (let n = 0; n < 10; n++) {
    visit(route, 'poster', { ip: ip(n) })
    await advance(5000)
  }
  await advance(25000)
  assert.equal(stored(air).length, 0)
  assert.equal(noted(air), 10, 'all ten are owned up to once the scans pause, with nobody coming by')
  assert.equal(air.markers().length, 1, 'in one note')
  assert.ok(air.count('GET', CODES) <= 2, `one lookup, and one more to check the row is still there; saw ${air.count('GET', CODES)}`)

  // And a later one, likewise.
  await advance(11 * 60000, 1000)
  visit(route, 'poster', { ip: ip(20) })
  await advance(30000)
  assert.equal(noted(air), 11, 'all eleven are owned up to')
})

// ── Found by the checks of the fix itself ──────────────────────────────────

test('a lone scan that cannot be counted is owned up to by its own request, with nobody coming by', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  for (let n = 0; n < 20; n++) air.addCode(`typed-in-${n}`) // the day's ceiling for new rows is already reached
  const person = visit(route, 'gala-table')
  await advance(300)
  assert.equal(await where(person), 'https://mnparkinsons.org/?src=gala-table', 'redirected as usual')
  await advance(9000)
  assert.equal(air.markers().length, 0, 'not yet: a note waits ten seconds for the rest of a burst')
  await advance(8000) // still inside the one request's own half minute
  assert.equal(air.rowsFor('gala-table').length, 0)
  assert.equal(air.markers().length, 1)
  assert.equal(air.markers()[0].fields.Scan, 'NOT RECORDED · about 1 scan')
})

test('a burst that cannot be counted gets one note for all of it, and the ceiling is asked about once', async (t) => {
  const lookedAtCeiling = (call) => /CREATED_TIME/.test(call.url.search)
  const { air, advance } = setup(t)
  const route = await load(Q)
  for (let n = 0; n < 20; n++) air.addCode(`typed-in-${n}`)
  for (let n = 0; n < 30; n++) {
    visit(route, 'gala-table', { ip: ip(n) })
    await advance(1300, 100)
  }
  await advance(30000) // nobody comes by afterwards
  assert.equal(air.markers().length, 1, 'one note')
  assert.equal(noted(air), 30, 'covering the whole burst')
  const reads = air.sent('GET', CODES)
  assert.equal(reads.filter(lookedAtCeiling).length, 1, 'one look at the ceiling, not one for every scan')
  // The code itself is looked up again every ten seconds, in case its row has been added by hand.
  assert.ok(reads.length <= 6, `a lookup every ten seconds at most, saw ${reads.length - 1}`)
  assert.equal(air.count('POST', CODES), 0)
})

test('the question to Airtable outlives a visitor who hangs up, and a stuck one is asked again', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  air.addCode('slide', { destination: '#/register' })
  let stuck = 1
  air.respond = (call) => (call.method === 'GET' && stuck-- > 0 ? { hang: true } : null) // the first lookup never answers

  const first = visit(route, 'slide', { ip: ip(1) })
  await settle()
  assert.equal(first.done, false)
  assert.ok(first.background.length >= 1, 'the lookup is in the platform’s care before the visitor has an answer')

  // Three more scans inside the next second, and nobody after them.
  const others = []
  for (let n = 2; n <= 4; n++) {
    await advance(300)
    others.push(visit(route, 'slide', { ip: ip(n) }))
  }
  await advance(2500)
  assert.equal(air.count('GET', CODES), 1, 'not asked again yet: a base that is slow to wake looks the same')
  await advance(1100)
  for (const person of others) {
    assert.equal(person.done, true, 'released once the stuck question was asked again')
    assert.equal(await where(person), 'https://mnparkinsons.org/?src=slide#/register')
  }
  await advance(1000)
  assert.equal(await where(first), 'https://mnparkinsons.org/?src=slide#/register', 'even the one whose own call hung')
  await advance(15000)
  assert.equal(air.count('GET', CODES), 2)
  assert.equal(air.scansFor('slide').length, 4)
})

test('a stalled edge cache does not stop Airtable being asked', async (t) => {
  const { air, cache, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  cache.stall = true
  const person = visit(route, 'poster')
  await advance(500)
  assert.equal(person.done, true, 'not held up: Airtable was asked after a moment')
  assert.equal(await where(person), 'https://mnparkinsons.org/?src=poster#/submit')
  await advance(4000)
  assert.equal(air.scansFor('poster').length, 1)

  // Nor a picture being drawn (the SVG, which is drawn without any other waiting).
  const picture = visit(route, 'poster.svg')
  await advance(400)
  assert.equal(picture.done, true, 'the picture did not wait on the cache')
  assert.equal((await picture.response).status, 200)

  // Nor does it stop a new code being registered and counted.
  visit(route, 'brand-new', { ip: ip(2) })
  await advance(8000)
  assert.equal(air.rowsFor('brand-new').length, 1)
  assert.equal(air.scansFor('brand-new').length, 1)
})

test('after a 429 an instance comes back with one lookup and one new row in hand, not a full allowance', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  let limited = 1
  air.respond = () => (limited-- > 0 ? { status: 429 } : null)
  visit(route, 'made-up-0', { ip: ip(0) }) // its lookup is the call that gets the 429
  // Made-up addresses keep coming, from something that passes for a person,
  // through the silence and for ten seconds after it.
  for (let n = 1; n <= 164; n++) {
    await advance(250, 50)
    visit(route, `made-up-${n}`, { ip: ip(n) })
  }
  const back = air.calls.slice(1)
  assert.ok(back.length > 0 && back[0].at - air.calls[0].at >= 31000, 'silent for the half minute')
  const lookups = back.filter((call) => call.method === 'GET' && !/CREATED_TIME/.test(call.url.search))
  assert.ok(lookups.length <= 5, `one lookup in hand, then one every three seconds; saw ${lookups.length}`)
  assert.ok(air.count('POST', CODES) <= 2, `one new row in hand, then one every twelve seconds; saw ${air.count('POST', CODES)}`)
})

test('one request makes at most twenty write calls, however many of its tasks are writing', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  // 190 rows are left waiting by requests that have since ended...
  air.respond = (call) => (call.table === SCANS ? { status: 502 } : null)
  for (let n = 0; n < 190; n++) {
    visit(route, 'poster', { ip: ip(n) })
    await advance(100, 50)
  }
  await advance(40000, 500)
  // ...and from now on every row is refused and has to be sent alone.
  air.respond = null
  air.scanFields.delete('City')
  const before = air.count('POST', SCANS)
  visit(route, 'poster', { ip: ip(900) }) // the only request alive: every write from here is its own
  await advance(30000)
  const made = air.count('POST', SCANS) - before
  assert.ok(made >= 15 && made <= 20, `saw ${made}`)
})

test('on a day with more than a hundred new rows, a row added by hand is still found', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  for (let n = 0; n < 125; n++) air.addCode(`import-a-${n}`)
  visit(route, 'gala-table', { ua: 'curl/8.4.0', accept: '*/*' }) // something looks the code up before it exists
  await advance(5000)
  air.addCode('gala-table', { destination: '#/submit' }) // the owner adds the row by hand
  for (let n = 0; n < 125; n++) air.addCode(`import-b-${n}`)

  const person = visit(route, 'gala-table', { ip: ip(1) }) // "no such code" is still remembered
  await advance(6000)
  await person.response
  assert.equal(air.rowsFor('gala-table').length, 1, 'no second row')
  assert.equal(air.scansFor('gala-table').length, 1, 'and the scan is counted against the hand-made one')
})

test('a note that got no clear answer is not repeated for ten minutes, and the next one says what it may repeat', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  for (let n = 0; n < 20; n++) air.addCode(`typed-in-${n}`)
  let unheard = 1
  air.respond = (call) => (call.table === SCANS && unheard-- > 0 ? { status: 503 } : null)
  for (let n = 0; n < 3; n++) visit(route, 'gala-table', { ip: ip(n) })
  await advance(30000)
  assert.equal(air.count('POST', SCANS), 1, 'the note was tried once')
  assert.equal(air.markers().length, 0)

  for (let minute = 1; minute <= 9; minute++) {
    await advance(60000, 1000)
    visit(route, 'typed-in-0', { ip: ip(10 + minute) }) // ordinary scans keep arriving
    await advance(3000)
  }
  assert.equal(air.markers().length, 0, 'not tried again inside ten minutes')

  await advance(60000, 1000)
  for (let n = 0; n < 2; n++) visit(route, 'gala-table', { ip: ip(30 + n) }) // two more that cannot be counted
  await advance(30000)
  assert.equal(air.markers()[0].fields.Scan, 'NOT RECORDED · about 3 scans (3 of them may repeat an earlier note)')
  assert.equal(noted(air), 5, 'and the two later ones are owned up to as well')
})

// ── Found by the review of the third pass ──────────────────────────────────

test('a base that is slow to wake costs one lookup per code, and leaves turns for the next code', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  for (const code of ['a', 'b', 'c', 'd']) air.addCode(code, { destination: `#/${code}` })
  // Airtable's first answers after sitting idle: three and a half seconds each.
  air.respond = (call) => (call.table === CODES ? { latency: 3500 } : null)
  const people = []
  for (const code of ['a', 'b', 'c']) for (let n = 0; n < 3; n++) people.push([code, visit(route, code, { ip: ip(people.length) })])
  await advance(2000)
  people.push(['d', visit(route, 'd', { ip: ip(99) })]) // a fourth code, two seconds in
  await advance(8000)
  for (const [code, person] of people) {
    assert.equal(await where(person), `https://mnparkinsons.org/?src=${code}#/${code}`, `a scan of ${code}`)
  }
  assert.equal(air.count('GET', CODES), 4, 'nobody asked twice while the base was waking')
  await advance(8000)
  assert.equal(stored(air).length, 10)
})

test('several new codes first scanned together cost one lookup each', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  // Five table tents, three people each, in the same instant. The lookups
  // take turns at the gate half a second apart and each takes two and a half
  // seconds, so the last answer comes 4.5 s after it was asked for but only
  // 2.5 s after it left: waiting for a turn is not being stuck.
  let slow = 5
  air.respond = (call) => (call.table === CODES && call.method === 'GET' && slow-- > 0 ? { latency: 2500 } : null)
  for (let code = 0; code < 5; code++) for (let n = 0; n < 3; n++) visit(route, `table-${code}`, { ip: ip(code * 10 + n) })
  await advance(30000)
  const asked = air.sent('GET', CODES).filter((call) => !/CREATED_TIME/.test(call.url.search))
  assert.equal(asked.length, 10, `one lookup and one check for a twin per code, saw ${asked.length}`)
  assert.equal(air.codes.length, 5)
  assert.equal(stored(air).length, 15)
})

test('a row that fails inside another request’s write is retried by the request that brought it', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  // A steady stream keeps the first request writing for the whole of its
  // life; each write takes two seconds. The stream stops, and the last write
  // that old request can start comes back 502.
  const from = Date.now() + 17400
  let failures = 1
  air.respond = (call) => {
    if (call.table !== SCANS) return null
    return Date.now() >= from && failures-- > 0 ? { status: 502, latency: 2000 } : { latency: 2000 }
  }
  for (let n = 0; n < 20; n++) {
    visit(route, 'poster', { ip: ip(n) })
    await advance(900, 100)
  }
  await advance(30000) // nobody comes by afterwards
  assert.ok(air.sent('POST', SCANS).some((call) => call.status === 502), 'the failure happened')
  assert.equal(air.scansFor('poster').length, 20, 'every row was written inside the lives of the requests that brought them')
})

test('an instance does not wait on its own “registering” mark after its own attempt failed', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  let failures = 1
  // The first scan's look at the table before creating the row fails.
  air.respond = (call) => (/CREATED_TIME/.test(call.url.search) && failures-- > 0 ? { status: 500 } : null)
  visit(route, 'slide', { ip: ip(1) })
  await advance(1000)
  assert.equal(air.rowsFor('slide').length, 0)
  visit(route, 'slide', { ip: ip(2) })
  await advance(2500)
  assert.equal(air.rowsFor('slide').length, 1, 'the second scan registers it straight away')
  await advance(8000)
  assert.equal(air.scansFor('slide').length, 1)
})

test('with the day’s limit reached, a row added by hand is picked up within seconds', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  for (let n = 0; n < 20; n++) air.addCode(`typed-in-${n}`)
  const first = visit(route, 'gala-table', { ip: ip(1) })
  await advance(12000)
  assert.equal(await where(first), 'https://mnparkinsons.org/?src=gala-table')
  const again = visit(route, 'gala-table', { ip: ip(2) }) // refused a second time, the limit now being remembered
  await advance(5000)
  assert.equal(await where(again), 'https://mnparkinsons.org/?src=gala-table')
  air.addCode('gala-table', { destination: '#/submit' }) // the owner adds the row by hand
  await advance(6000) // eleven seconds after that second refusal
  const third = visit(route, 'gala-table', { ip: ip(3) })
  await advance(6000)
  assert.equal(await where(third), 'https://mnparkinsons.org/?src=gala-table#/submit')
  assert.equal(air.scansFor('gala-table').length, 1)
  assert.equal(air.rowsFor('gala-table').length, 1)
})

test('after a 429 that found the lookup ration spent, the first scan after the silence is still looked up', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  let calls = 0
  air.respond = () => (++calls === 3 ? { status: 429 } : null) // the third call is refused
  for (let n = 0; n < 8; n++) visit(route, `first-${n}`, { ip: ip(n) }) // eight codes at once: the whole lookup ration
  await advance(34000)
  const before = air.calls.length
  visit(route, 'afterwards', { ip: ip(50) })
  await advance(1000)
  assert.equal(air.calls.length - before >= 1, true, 'looked up at once, not three seconds later')
})

test('a code with many rows is settled on the same row by every instance', async (t) => {
  const { air, cache, advance } = setup(t)
  cache.hide = () => true // two data centres: each instance asks Airtable itself
  const one = await load(Q)
  const two = await load(Q)
  // Eight rows for one code, made in the same second. Airtable lists them in
  // no fixed order, so the route must see all of them to pick the same one.
  const rows = Array.from({ length: 8 }, () => air.addCode('poster'))
  rows.forEach((row, n) => (row.id = `recC5${n}`))
  rows[0].id = 'recC00'
  rows[7].id = 'recC01'
  visit(one, 'poster', { ip: ip(1) })
  await advance(4000)
  visit(two, 'poster', { ip: ip(2) })
  await advance(4000)
  assert.deepEqual(air.scans.map((scan) => scan.fields['QR Code'][0]), ['recC00', 'recC00'])
})

test('when Airtable cannot say, a slow edge cache is still waited for', async (t) => {
  const { air, cache, advance } = setup(t)
  const one = await load(Q)
  const two = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  visit(one, 'poster', { ip: ip(1) })
  await advance(4000) // the data centre's cache now knows the code
  air.respond = (call) => (call.table === CODES ? { status: 500 } : null)
  cache.delay = 600
  const person = visit(two, 'poster', { ip: ip(2) }) // a fresh instance: only the cache can tell it
  await advance(1200)
  assert.equal(await where(person), 'https://mnparkinsons.org/?src=poster#/submit')
  await advance(5000)
  assert.equal(air.scansFor('poster').length, 2)
})

// ── Found by the check of the fourth pass ──────────────────────────────────

// At both speeds: an answer that takes 200 ms lands between two of a waiting
// scan's looks, which is where a scan used to give up on it.
for (const latency of [100, 200]) {
  test(`once Airtable is well again, nobody scanning a code that was stuck lands on the home page (answers take ${latency} ms)`, async (t) => {
    const { air, advance } = setup(t, { latency })
    const route = await load(Q)
    air.addCode('poster', { destination: '#/submit' })
    // One code, someone every quarter of a second for 14 seconds. Lookups sent
    // in the first four and a half seconds are lost; after that Airtable is
    // well. Nothing else is going on, so nothing but a fresh lookup can tell.
    const wellFrom = Date.now() + 4500
    air.respond = (call) => (call.table === CODES && Date.now() < wellFrom ? { hang: true } : null)
    const people = []
    for (let n = 0; n < 57; n++) {
      people.push({ at: Date.now(), visitor: visit(route, 'poster', { ip: ip(n) }) })
      await advance(250, 50)
    }
    await advance(30000)
    const lookups = air.sent('GET', CODES).map((call) => call.at - air.calls[0].at)
    assert.ok(lookups.length >= 3 && lookups[2] <= 8100, `asked again every four seconds while it was stuck: ${lookups}`)
    for (const person of people.filter((p) => p.at >= wellFrom)) {
      assert.equal(await where(person.visitor), 'https://mnparkinsons.org/?src=poster#/submit', `a scan ${person.at - people[0].at} ms in`)
    }
    assert.ok(air.scansFor('poster').length >= 55, `the scans are stored, saw ${air.scansFor('poster').length} of 57`)
  })
}

for (const offset of [99, 100, 101, 102, 103]) {
  test(`the second scanner of a brand-new code is counted whatever the timing (${offset} ms behind the first)`, async (t) => {
    const { air, cache, advance } = setup(t)
    const route = await load(Q)
    cache.delay = 5 // the edge cache takes five milliseconds
    let first = true
    // The first lookup is answered after 603 ms: just as the second scan's
    // half-second look at it ends.
    air.respond = () => (first ? ((first = false), { latency: 598 }) : null)
    visit(route, 'gala', { ip: ip(1) })
    await advance(offset, 1)
    visit(route, 'gala', { ip: ip(2) })
    await advance(700 - offset, 1)
    await advance(32000, 20)
    assert.equal(air.rowsFor('gala').length, 1)
    assert.equal(air.scansFor('gala').length, 2, 'both scans stored against the new row')
    assert.equal(air.markers().length, 0)
  })
}

test('a scan of a remembered code is written by its own request even when the fresh answer never comes', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  visit(route, 'poster', { ip: ip(0) })
  await advance(4000)
  await advance(6 * 60000, 1000) // remembered, but no longer fresh
  air.respond = (call) => (call.table === CODES ? { hang: true } : null) // every lookup hangs; writes work
  // Five people in a row. Each waits its turn to ask again, so the last of
  // them is still waiting for an answer late in its own request.
  for (let n = 1; n <= 5; n++) {
    visit(route, 'poster', { ip: ip(n) })
    await advance(300, 50)
  }
  await advance(32000) // the whole life of those requests, and nobody afterwards
  assert.equal(air.scansFor('poster').length, 6, 'all five, with no later visitor to write them')
})

// ── Found by the check of the fifth pass ───────────────────────────────────

test('in a long Airtable silence, with someone scanning every half second, every scan whose request is still alive when the answer comes is stored', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  // One code, someone every half second for 41 seconds. Every lookup sent in
  // the first 31 seconds is lost; after that Airtable is well. A request
  // lives 27 seconds, so by then the oldest waiting scans are nearly out of
  // time: one of those must not be the one that asks again, or its call is
  // cut short with it and everybody waiting on it gives up too.
  const wellFrom = Date.now() + 31000
  air.respond = (call) => (call.table === CODES && Date.now() < wellFrom ? { hang: true } : null)
  const people = []
  for (let n = 0; n < 82; n++) {
    const cf = { city: `v${n}`, region: 'Minnesota', country: 'US' }
    people.push({ at: Date.now(), tag: cf.city, visitor: visit(route, 'poster', { ip: ip(n), cf }) })
    await advance(500, 25)
  }
  await advance(70000, 250)
  const answered = air.sent('GET', CODES).find((call) => call.at >= wellFrom).at + air.latency
  const counted = stored(air).map((row) => row.fields.City)
  // Still alive when the answer came, with half a second in hand.
  const alive = people.filter((p) => p.at < wellFrom && p.at > answered - 26500)
  assert.ok(alive.length >= 40, `enough people were waiting, saw ${alive.length}`)
  const missed = alive.filter((p) => !counted.includes(p.tag))
  assert.equal(missed.length, 0, `scans not stored, from requests that began ${missed.map((p) => answered - p.at)} ms before the answer`)
  for (const person of people.filter((p) => p.at >= wellFrom)) {
    assert.equal(await where(person.visitor), 'https://mnparkinsons.org/?src=poster#/submit')
  }
  // Nothing twice, and the scans that ran out of time first are owned up to.
  assert.equal(new Set(counted).size, counted.length)
  assert.equal(counted.length + noted(air), people.length)
})

test('a remembered code whose row was replaced: the scans waiting on a lookup are counted against the new row', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  const old = air.addCode('poster', { destination: '#/old' })
  visit(route, 'poster', { ip: ip(0) })
  await advance(4000)
  await advance(6 * 60000, 1000) // remembered, but no longer fresh
  // The row is deleted and a new one made for the same code, and Airtable
  // loses every lookup for the next eight seconds.
  air.codes = air.codes.filter((row) => row !== old)
  const fresh = air.addCode('poster', { destination: '#/new' })
  const wellFrom = Date.now() + 8000
  air.respond = (call) => (call.table === CODES && Date.now() < wellFrom ? { hang: true } : null)
  const people = []
  for (let n = 1; n <= 5; n++) {
    people.push(visit(route, 'poster', { ip: ip(n) }))
    await advance(300, 50)
  }
  await advance(1000)
  for (const person of people) {
    assert.equal(await where(person), 'https://mnparkinsons.org/?src=poster#/old', 'sent on after a second with what was remembered')
  }
  // The answer arrives long after they have gone, while their requests can
  // still write. The three scans that were waiting on somebody else's lookup
  // get it. The first person's own lookup was lost before it came: that scan
  // had settled for the row it remembered, its row is refused, and it is
  // owned up to. The second asker's lookup is lost four seconds after the
  // answer, so that scan uses the answer too (the refusal of the first one's
  // row, in between, does not wipe it: see the seventh-pass tests below).
  await advance(33000)
  const onNewRow = () => air.scans.filter((row) => (row.fields['QR Code'] || [])[0] === fresh.id).length
  assert.equal(onNewRow(), 4, 'the three that were waiting, and the second asker, are counted against the row that exists now')
  const later = visit(route, 'poster', { ip: ip(9) })
  await advance(1000)
  assert.equal(await where(later), 'https://mnparkinsons.org/?src=poster#/new')
  await advance(30000)
  assert.equal(onNewRow(), 5, 'and so is the later scan')
  assert.equal(noted(air), 1, 'the first asker is in a NOT RECORDED row')
})

test('a writer with no time left for another write lets go at once', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  // The code's first answer takes six and a half seconds, and the scan's row
  // is then refused (as when the code's row has just been deleted). So the
  // scan is lost eight seconds into its request and its note falls due at
  // eighteen, with under a second of writing time left after it.
  let lookups = 0
  let writes = 0
  air.respond = (call) =>
    call.table === CODES
      ? lookups++ === 0
        ? { latency: 6500 }
        : null
      : call.table === SCANS && writes++ === 0
        ? { status: 422 }
        : null
  const visitor = visit(route, 'poster', { ip: ip(7) })
  await advance(18900, 50)
  assert.equal(air.markers().length, 1, 'the note is written by the request that lost the scan')
  let finished = false
  Promise.all(visitor.background).then(() => (finished = true))
  await settle()
  assert.ok(finished, 'the request is not kept alive for a pace wait it could not use')
})

// ── Found by the check of the sixth pass ───────────────────────────────────

// Three codes, each scanned twice, a second apart, as a 14-second silence
// begins, and then by nobody. Returns just after Airtable is well again.
async function pairsInASilence(t) {
  const { air, advance } = setup(t)
  const route = await load(Q)
  for (const code of ['a', 'b', 'c', 'd']) air.addCode(code, { destination: `#/${code}` })
  const wellFrom = Date.now() + 14000
  air.respond = (call) => (call.table === CODES && call.method === 'GET' && Date.now() < wellFrom ? { hang: true } : null)
  for (const round of [0, 1]) {
    for (const [n, code] of ['a', 'b', 'c'].entries()) {
      visit(route, code, { ip: ip(10 * round + n) })
      await advance(100)
    }
    await advance(700)
  }
  await advance(12100)
  const during = () => air.sent('GET', CODES).filter((call) => call.at < wellFrom).length
  return { air, advance, route, during }
}

test('no scan asks Airtable twice: codes scanned twice as a silence begins leave lookups for the code scanned next', async (t) => {
  // The two scans of a code must not keep its lookup going between them until
  // the ration is spent. Just after Airtable is well, somebody scans a fourth
  // code for the first time.
  const { air, advance, route, during } = await pairsInASilence(t)
  const person = visit(route, 'd', { ip: ip(99) })
  await advance(6000)
  assert.equal(during(), 6, 'each of the six scans asked once during the silence')
  assert.equal(await where(person), 'https://mnparkinsons.org/?src=d#/d')
  await advance(30000)
  assert.equal(air.scansFor('d').length, 1, 'and the scan is stored')
})

test('codes scanned twice as a silence begins: once Airtable is well, the next scan of each lands on its page', async (t) => {
  // The same start, but the people who come next scan the same three codes,
  // and then a fourth. None of the codes may be left with a spent ration, or
  // behind a question that was sent a moment ago and will never be answered.
  const { air, advance, route, during } = await pairsInASilence(t)
  const people = []
  for (const code of ['a', 'b', 'c', 'd']) {
    people.push([code, visit(route, code, { ip: ip(90 + people.length) })])
    await advance(200)
  }
  await advance(6000)
  const landed = []
  for (const [code, person] of people) {
    landed.push(`${code}:${(await where(person)) === `https://mnparkinsons.org/?src=${code}#/${code}` ? 'page' : 'HOME'}`)
  }
  assert.equal(landed.join(' '), 'a:page b:page c:page d:page', `${during()} lookups were sent during the silence`)
  await advance(30000)
  for (const [code] of people) assert.ok(air.scansFor(code).length >= 1, `the late scan of ${code} is stored`)
})

test('in a total Airtable silence, a quick burst on a remembered code costs one scan, not the burst', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  air.addCode('flyer')
  visit(route, 'poster', { ip: ip(0) })
  await advance(4000)
  await advance(6 * 60000, 1000) // remembered, but no longer fresh
  // Airtable goes silent for thirty seconds: every call hangs, lookups and
  // writes alike. Eight people scan the code within two seconds. The first
  // one's own lookup times out after eight seconds; that scan settles for the
  // row it remembers, and its row goes out alone, into the silence. That one
  // lost write is what holds the other seven rows back until Airtable answers
  // again. (When the first scan waited as long as the rest, most of the rows
  // left together in one write, and the silence took them.)
  const wellFrom = Date.now() + 30000
  air.respond = () => (Date.now() < wellFrom ? { hang: true } : null)
  const people = []
  for (let n = 1; n <= 8; n++) {
    people.push(visit(route, 'poster', { ip: ip(n) }))
    await advance(250, 50)
  }
  await advance(1000)
  for (const person of people) assert.equal(await where(person), 'https://mnparkinsons.org/?src=poster#/submit')
  await advance(60000) // their requests end; Airtable has been well for half a minute
  visit(route, 'flyer', { ip: ip(20) }) // the next visitor writes what is waiting
  await advance(40000)
  const kept = air.scansFor('poster').length - 1
  assert.equal(kept + noted(air), 8, 'every scan is stored or owned up to')
  assert.equal(kept, 7, 'one scan finds out that Airtable is silent; the other seven are stored later')
})

test('a request whose lookup ends with its time is over then, not a pooling delay later', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  // No lookup is ever answered. Six people scan at once and ask in turn, four
  // seconds apart. The last one's call is cut short by the end of its own
  // request, so its scan is given up at that moment, with no time to write.
  air.respond = (call) => (call.table === CODES ? { hang: true } : null)
  const people = []
  for (let n = 1; n <= 6; n++) people.push(visit(route, 'poster', { ip: ip(n) }))
  await advance(27100)
  assert.equal(air.sent('GET', CODES).length, 6, 'each of the six asked once')
  let over = false
  Promise.all(people.flatMap((person) => person.background)).then(() => (over = true))
  await settle()
  assert.ok(over, 'every request is over when its 27 seconds are')
})

// A lookup that stays stuck: every four seconds a newcomer asks again, and its
// request is then cut off (its call never settles, so it never comes back to
// look). One old request has waited on those lookups since `oldAt` and looks
// every half second. settle() after a visit makes its lookup start in that
// very millisecond, so the time the old request has left at each look is
// exact. Returns 20 seconds in, after the last newcomer.
async function stuckLookup(t, { oldAt, afterwards }) {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  const began = Date.now()
  const forPoster = (call) =>
    call.table === CODES && call.method === 'GET' && (call.url.searchParams.get('filterByFormula') || '').includes("='poster'")
  air.respond = (call) =>
    !forPoster(call) ? null : Date.now() - began <= 20000 ? { hang: true, deaf: true } : afterwards(Date.now() - began)
  let old
  for (let n = 0; n <= 5; n++) {
    visit(route, 'poster', { ip: ip(100 + n) })
    await settle()
    if (n === 0) {
      await advance(oldAt)
      old = visit(route, 'poster', { ip: ip(1), cf: { city: 'old', region: 'Minnesota', country: 'US' } })
      await settle()
      await advance(4000 - oldAt)
    } else if (n < 5) {
      await advance(4000)
    }
  }
  const asked = () => air.calls.filter(forPoster).map((call) => call.at - began)
  return { air, advance, settle, route, old, asked }
}
const young = { city: 'young', region: 'Minnesota', country: 'US' }

test('a request with four seconds left leaves a stuck lookup to a younger one that looks a moment later', async (t) => {
  // The old request has exactly four seconds left when the lookup sent at
  // 20 s first looks stuck to it, at 24.2 s. A younger request looks 50 ms
  // later. Airtable answers lookups sent from 24.225 s on: the old request's
  // own would have hung until its request ended, and taken the question with it.
  const { air, advance, settle, route, asked } = await stuckLookup(t, {
    oldAt: 1200,
    afterwards: (at) => (at < 24225 ? { hang: true } : null),
  })
  await advance(250)
  const later = visit(route, 'poster', { ip: ip(2), cf: young })
  await settle()
  await advance(12000)
  visit(route, 'poster', { ip: ip(3) }) // somebody comes by and writes what is waiting
  await advance(45000, 250)
  assert.equal(await where(later), 'https://mnparkinsons.org/?src=poster#/submit', `lookups were sent at ${asked()}`)
  const cities = stored(air).map((row) => row.fields.City)
  assert.ok(cities.includes('young'), 'the younger scan is stored')
  assert.ok(cities.includes('old'), 'and so is the old one: its request was still alive when the answer came')
  assert.deepEqual(asked().slice(0, 7), [0, 4000, 8000, 12000, 16000, 20000, 24250], 'the younger request asked')
})

test('a request with exactly five seconds left still asks again', async (t) => {
  // Five seconds left at 24.2 s, when the lookup sent at 20 s first looks stuck.
  const five = await stuckLookup(t, { oldAt: 2200, afterwards: (at) => (at < 24100 ? { hang: true } : null) })
  await five.advance(5000)
  assert.deepEqual(five.asked(), [0, 4000, 8000, 12000, 16000, 20000, 24200], 'asked at 24.2 s')
  await five.advance(5000)
  visit(five.route, 'poster', { ip: ip(3) }) // somebody comes by and writes what is waiting
  await five.advance(45000, 250)
  assert.ok(stored(five.air).some((row) => row.fields.City === 'old'), 'and its scan is stored')
})

test('a request with four and a half seconds left does not ask again', async (t) => {
  // Five seconds left at 23.7 s (the lookup is 3.7 s old: not stuck yet), four and a half at 24.2 s.
  const { advance, asked } = await stuckLookup(t, { oldAt: 1700, afterwards: () => ({ hang: true }) })
  await advance(8500) // its request ends at 28.7 s
  assert.deepEqual(asked(), [0, 4000, 8000, 12000, 16000, 20000], 'nobody asked after the newcomers')
})

test('the time a request has left is counted from its turn at the gate', async (t) => {
  // The old request has exactly five seconds left at 24.2 s, but two other
  // codes were looked up at 24.15 s, so the next turn at the gate is 25.15 s:
  // 4.05 seconds before its request ends. The lookup sent at that turn takes
  // five seconds to answer, as a waking base does. Sent by the old request it
  // would be cut short a second before the answer, and the question dropped.
  const { air, advance, settle, route, asked } = await stuckLookup(t, { oldAt: 2200, afterwards: () => ({ latency: 5000 }) })
  air.addCode('other-1')
  air.addCode('other-2')
  await advance(250)
  visit(route, 'poster', { ip: ip(2), cf: young }) // looks 50 ms after the old request
  await settle()
  await advance(3900)
  visit(route, 'other-1', { ip: ip(4) })
  visit(route, 'other-2', { ip: ip(5) })
  await settle()
  await advance(10850)
  visit(route, 'poster', { ip: ip(3) })
  await advance(45000, 250)
  assert.deepEqual(asked().slice(0, 7), [0, 4000, 8000, 12000, 16000, 20000, 25150], 'one lookup, sent at the turn')
  assert.ok(stored(air).some((row) => row.fields.City === 'young'), `the younger scan is stored; noted ${noted(air)}`)
})

test('a scan waiting for a new code’s row takes a last look when its wait ends', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  // Two people scan a brand-new code in the same instant, and Airtable is slow
  // all the way: "no such code" after 3.2 s, the table listed in 7.95 s, the
  // first create refused after 7.95 s (as when the Name column has been
  // renamed), the second answered after 7.85 s. So the row is made 26.95 s
  // in, 50 ms before both requests' time is up and between two of the waiting
  // scan's looks.
  let gets = 0
  let posts = 0
  air.respond = (call) => {
    if (call.table !== CODES) return null
    if (call.method === 'GET') return [{ latency: 3200 }, { latency: 7950 }][gets++] || null
    return [{ status: 422, latency: 7950 }, { latency: 7850 }][posts++] || null
  }
  const began = Date.now()
  const from = (city) => ({ city, region: 'Minnesota', country: 'US' })
  visit(route, 'gala', { ip: ip(1), cf: from('creator') })
  await settle()
  visit(route, 'gala', { ip: ip(2), cf: from('waiting') })
  await settle()
  await advance(40000, 50)
  const made = air.rowsFor('gala')
  assert.equal(made.length, 1, 'the row was made')
  assert.equal(made[0].created - began, 26950, 'at 26.95 s')
  visit(route, 'gala', { ip: ip(3), cf: from('later') }) // somebody comes by and writes what is waiting
  await advance(30000, 50)
  const cities = stored(air).map((row) => row.fields.City).sort()
  assert.deepEqual(cities, ['creator', 'later', 'waiting'], `the waiting scan is counted too; noted ${noted(air)}`)
})

// ── Found by the check of the seventh pass ─────────────────────────────────

const from = (city) => ({ city, region: 'Minnesota', country: 'US' })
// A lookup of one code, as opposed to the listing of the table that is made
// before a row is created (which names the code too).
const lookupOf = (code) => (call) =>
  call.table === CODES && call.method === 'GET' && call.url.searchParams.get('filterByFormula') === `LOWER(TRIM({Code}))='${code}'`

// A brand-new code scanned by one person a second. No lookup is answered for
// the first thirty seconds, and the first one sent after that takes four
// seconds, as a waking base does. So "no such code" reaches the scan that
// asked 36 s in, when its request has one second left. `random` sets the
// pause that scan would take before registering (up to two seconds). From the
// person numbered `slowCacheFrom` on, the edge cache takes a tenth of a second
// over every read. Returns a second after the last of `count` people.
async function newCodeInASilence(t, { random, count, slowCacheFrom = -1 }) {
  const { air, cache, advance, settle } = setup(t)
  Math.random.mock.mockImplementation(() => random)
  const route = await load(Q)
  const began = Date.now()
  let woken = false
  air.respond = (call) => {
    if (call.table !== CODES || call.method !== 'GET') return null
    if (Date.now() - began < 30000) return { hang: true }
    if (woken) return null
    woken = true
    return { latency: 4000 }
  }
  const people = []
  for (let n = 0; n < count; n++) {
    if (n === slowCacheFrom) cache.delay = 100
    people.push(visit(route, 'gala', { ip: ip(n), cf: from(`p${n}`) }))
    await settle()
    await advance(1000, 50)
  }
  return { air, advance, settle, route, people }
}

// The pause would be 0.74 s, and making the row takes two calls after it: more
// than the second that scan has left. If it starts anyway, everybody who
// scanned in the meantime waits on it and is given up with it, most of their
// own time unused. It must leave the registering to a younger scan. And it
// must do so before it stands as the one registering the code: on a day when
// the edge cache is slow to answer, everybody who came to register the code
// while it asked the cache about other instances would already be waiting on
// the request that is about to give up.
for (const [when, slowCacheFrom] of [
  ['', -1],
  [' (the edge cache takes a tenth of a second to answer)', 35],
]) {
  test(`a request with too little time left does not start registering a new code, so the scans behind it are stored${when}`, async (t) => {
    const { air, advance, route, people } = await newCodeInASilence(t, { random: 0.37, count: 40, slowCacheFrom })
    await advance(60000, 250)
    visit(route, 'gala', { ip: ip(900), cf: from('later') }) // somebody comes by and writes what is waiting or owed
    await advance(40000, 250)
    assert.equal(air.rowsFor('gala').length, 1, 'one row was made')
    const counted = stored(air).map((row) => row.fields.City)
    // Everyone whose request still had four seconds or more when the answer came.
    const missed = people.map((person, n) => `p${n}`).slice(13).filter((tag) => !counted.includes(tag))
    assert.deepEqual(missed, [], `stored ${counted.length - 1} of ${people.length}; noted ${noted(air)}`)
    assert.equal(new Set(counted).size, counted.length, 'nothing twice')
    assert.equal(counted.length - 1 + noted(air), people.length, 'and the scans that ran out of time are owned up to')
  })
}

test('a request that learns too late that a code is new is over when its time is up', async (t) => {
  // The same, with the longest pause there is: two seconds. The scan that
  // hears "no such code" with a second left must not sit that pause out, a
  // second past its request's time.
  const { advance, settle, people } = await newCodeInASilence(t, { random: 0.999, count: 37 })
  await advance(100) // 37.1 s in; the scan that asked began at 10 s
  let over = false
  Promise.all(people[10].background).then(() => (over = true))
  await settle()
  assert.ok(over, 'its request is over when its 27 seconds are')
})

// A brand-new code. Newcomers ask about it every four seconds and are cut off.
// The old request (began 2.2 s in, so its time is up 29.2 s in) asks 24.2 s
// in, with five seconds left, and hears "no such code" `answerAfter` ms later.
// `random` sets the pause it would take before registering (a number, or a
// function for a draw that changes). With `secondAt`, a second old request
// begins that many ms in (after the first, before 4 s) and waits with it
// without asking. Returns 20 s in.
const REGISTERING = 'https://qr-lookup.invalid/v2/registering/gala'
async function newCodeLearnedLate(t, { answerAfter, random = 0, secondAt = 0 }) {
  // A waiting request looks every half second from when it began. One whose
  // look falls between 24.0 and 24.2 s in would ask before the old request.
  assert.ok(!secondAt || secondAt % 500 >= 200, 'the second old request would be the one that asks')
  const { air, cache, advance, settle } = setup(t)
  Math.random.mock.mockImplementation(typeof random === 'function' ? random : () => random)
  const route = await load(Q)
  const began = Date.now()
  const lookup = lookupOf('gala')
  let answered = false
  air.respond = (call) => {
    if (!lookup(call) || answered) return null
    if (Date.now() - began <= 20000) return { hang: true, deaf: true }
    answered = true
    return { latency: answerAfter }
  }
  let old
  for (let n = 0; n <= 5; n++) {
    visit(route, 'gala', { ip: ip(100 + n) })
    await settle()
    if (n === 0) {
      await advance(2200)
      old = visit(route, 'gala', { ip: ip(1), cf: from('old') })
      await settle()
      if (secondAt) {
        await advance(secondAt - 2200)
        visit(route, 'gala', { ip: ip(2), cf: from('old-2') })
        await settle()
      }
      await advance(4000 - (secondAt || 2200))
    } else if (n < 5) {
      await advance(4000)
    }
  }
  // The calls that registering a code makes: a listing of the table, then the new row.
  const registering = () =>
    air.calls.filter((call) => call.table === CODES && !lookup(call)).map((call) => `${call.method}@${call.at - began}`)
  return { air, cache, advance, settle, route, began, old, lookup, registering }
}

test('a request that hears with exactly a second left that a code is new still registers it', async (t) => {
  // Heard 28.2 s in, and no pause to take. The two calls just fit: the table
  // is listed at once and the row is asked for half a second later, with the
  // half second every call must be given.
  const { air, advance, route, began, lookup, registering } = await newCodeLearnedLate(t, { answerAfter: 4000 })
  await advance(9300) // 29.3 s in: the old request's time was up at 29.2 s
  assert.deepEqual(air.calls.filter(lookup).map((call) => call.at - began), [0, 4000, 8000, 12000, 16000, 20000, 24200], 'the old request asked at 24.2 s')
  assert.deepEqual(registering(), ['GET@28200', 'POST@28700'], 'the table was listed at once, and the row asked for half a second later')
  assert.equal(air.rowsFor('gala').length, 1, 'the row was made')
  visit(route, 'gala', { ip: ip(3), cf: from('later') }) // somebody comes by and writes what is waiting
  await advance(30000, 50)
  const cities = stored(air).map((row) => row.fields.City)
  assert.ok(cities.includes('old'), `the old scan is stored by the next request; stored ${cities}; noted ${noted(air)}`)
})

test('the pause a request has checked its time against is the pause it takes', async (t) => {
  // "No such code" is heard 27.7 s in, with a second and a half left. The
  // first draw makes the pause 0.2 s, which fits. Every later draw is the
  // longest pause there is, two seconds: a second draw for the pause itself
  // would sleep past the end of the request, and the code would not be
  // registered. (No other random draw is made on the way: none of these
  // requests has anything to write yet.)
  let draws = 0
  const { air, advance, registering } = await newCodeLearnedLate(t, { answerAfter: 3500, random: () => (draws++ === 0 ? 0.1 : 0.999) })
  await advance(9300) // 29.3 s in: the old request's time was up at 29.2 s
  assert.deepEqual(registering(), ['GET@27900', 'POST@28400'], 'the code was registered after a pause of 0.2 s')
  assert.equal(air.rowsFor('gala').length, 1, 'the row was made')
})

test('a request that hears with less than a second left that a code is new leaves it to the next scan', async (t) => {
  // Heard 28.25 s in: 950 ms left. The table could still be listed, but the
  // row could not be asked for. Starting would spend one of the instance's
  // five registrations and leave a "registering" mark that makes other
  // instances wait, for a row that cannot come.
  const { air, cache, advance, route, registering } = await newCodeLearnedLate(t, { answerAfter: 4050 })
  await advance(9300) // 29.3 s in
  assert.deepEqual(registering(), [], 'the table was not listed and no row was asked for')
  assert.equal(cache.stored.has(REGISTERING), false, 'no “registering” mark was left')
  visit(route, 'gala', { ip: ip(3), cf: from('later') })
  await advance(30000, 50)
  assert.equal(air.rowsFor('gala').length, 1, 'the next scan registers the code')
  assert.deepEqual(stored(air).map((row) => row.fields.City), ['later'], 'and is counted')
  assert.equal(noted(air), 1, 'the old scan is owned up to')
})

test('a request whose time ran out while it waited for another instance’s row does not start registering either', async (t) => {
  // "No such code" is heard 26.2 s in: three seconds left, enough for the
  // pause (one second here) and the two calls. But another instance left its
  // "registering" mark a moment ago, so the old request first waits for that
  // instance's row, until 28.2 s in. None has come, and with one second left
  // it can no longer register the code itself. It must not leave a mark of
  // its own for other instances to wait on. (Nor does it look for the row in
  // Airtable here: after its pause there would be no half second left for
  // the call. The tests further down are about the cases where it does.)
  const { air, cache, advance, settle, began, old, lookup, registering } = await newCodeLearnedLate(t, { answerAfter: 2000, random: 0.5 })
  await advance(6000) // 26 s in
  const theirs = Date.now()
  await cache.put(REGISTERING, Response.json({ at: theirs }, { headers: { 'Cache-Control': 'public, max-age=10' } }))
  await advance(3300) // 29.3 s in: the old request's time was up at 29.2 s
  assert.deepEqual(air.calls.filter(lookup).map((call) => call.at - began), [0, 4000, 8000, 12000, 16000, 20000, 24200], 'the old request asked at 24.2 s')
  assert.equal(JSON.parse(Buffer.from(cache.stored.get(REGISTERING).body).toString()).at, theirs, 'the mark is still the other instance’s')
  assert.deepEqual(registering(), [], 'and nothing was sent to register the code')
  let over = false
  Promise.all(old.background).then(() => (over = true))
  await settle()
  assert.ok(over, 'the old request is over')
})

// What the edge cache holds for a code: the row a lookup found.
const REMEMBERED = 'https://qr-lookup.invalid/v2/gala'
const theirMark = () => Response.json({ at: Date.now() }, { headers: { 'Cache-Control': 'public, max-age=10' } })

test('a request too late to register a new code still takes the row another instance is making', async (t) => {
  // "No such code" is heard 27.7 s in, with a second and a half left: too
  // little for the pause (1.8 s here) and the two calls, and the least there
  // is any waiting with. But another instance left its "registering" mark a
  // moment ago, and its row reaches the edge cache 28 s in. The old request
  // looks again half a second after it heard, finds the row, and its scan is
  // counted against it.
  const { air, cache, advance, route, registering } = await newCodeLearnedLate(t, { answerAfter: 3500, random: 0.9 })
  await advance(7000) // 27 s in
  await cache.put(REGISTERING, theirMark())
  await advance(1000) // 28 s in
  const theirs = air.addCode('gala')
  await cache.put(
    REMEMBERED,
    Response.json({ entry: { id: theirs.id, destination: '' }, at: Date.now(), life: 0 }, { headers: { 'Cache-Control': 'public, max-age=2592000' } })
  )
  await advance(1300) // 29.3 s in: the old request's time was up at 29.2 s
  assert.deepEqual(registering(), [], 'nothing was sent from here to register the code')
  visit(route, 'gala', { ip: ip(3), cf: from('later') }) // somebody comes by and writes what is waiting
  await advance(30000, 50)
  const cities = stored(air).map((row) => row.fields.City).sort()
  assert.deepEqual(cities, ['later', 'old'], `the old scan is counted against the other instance’s row; noted ${noted(air)}`)
  assert.equal(air.rowsFor('gala').length, 1, 'and no second row was made')
})

test('nobody waits on a request that is too late to register a code and is looking out for another instance’s row', async (t) => {
  // The same, but the other instance's row never comes. Somebody else scans
  // the code 27 s in, while the old request is still looking out for it. That
  // scan must not wait on the old request and be given up with it. It waits
  // out the other instance's mark, as any scan would, and then registers the
  // code itself.
  const { air, cache, advance, settle, route, registering } = await newCodeLearnedLate(t, { answerAfter: 2500, random: 0.9 })
  await advance(6000) // 26 s in
  await cache.put(REGISTERING, theirMark())
  await advance(1000) // 27 s in
  visit(route, 'gala', { ip: ip(3), cf: from('younger') })
  await settle()
  await advance(2300) // 29.3 s in: the old request's time was up at 29.2 s
  assert.deepEqual(registering(), [], 'the old request sent nothing to register the code')
  await advance(30000, 50)
  assert.equal(air.rowsFor('gala').length, 1, 'the younger scan registered the code')
  visit(route, 'gala', { ip: ip(4), cf: from('later') }) // somebody comes by and writes what is owed
  await advance(30000, 50)
  const cities = stored(air).map((row) => row.fields.City).sort()
  assert.deepEqual(cities, ['later', 'younger'], 'the younger scan is counted')
  assert.equal(noted(air), 1, 'and the old one is owned up to')
})

test('a request with no time left to wait for another instance’s row does not look for one', async (t) => {
  // Heard 29.1 s in, a tenth of a second before the request's time is up, on
  // a day when the edge cache has stopped answering. Asking it about another
  // instance's row would keep the request waiting past its end.
  const { cache, advance, settle, old } = await newCodeLearnedLate(t, { answerAfter: 4900 })
  await advance(9000) // 29 s in
  cache.stall = true
  await advance(300) // 29.3 s in: the old request's time was up at 29.2 s
  let over = false
  Promise.all(old.background).then(() => (over = true))
  await settle()
  assert.ok(over, 'the old request is over')
})

test('a refused scan of a replaced row does not make the route forget the new row it has learned since', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  const old = air.addCode('poster', { destination: '#/old' })
  visit(route, 'poster', { ip: ip(0) })
  await advance(4000)
  await advance(6 * 60000, 1000) // remembered, but no longer fresh
  air.codes = air.codes.filter((row) => row !== old)
  const fresh = air.addCode('poster', { destination: '#/new' })
  // The first person's lookup is dropped, so that scan settles for the row it
  // remembers. The next person's, a moment later, is answered: the new row.
  let lookups = 0
  air.respond = (call) => (call.table === CODES && lookups++ === 0 ? { error: true } : null)
  const first = visit(route, 'poster', { ip: ip(1) })
  await advance(300)
  const second = visit(route, 'poster', { ip: ip(2) })
  await advance(1000)
  assert.equal(await where(first), 'https://mnparkinsons.org/?src=poster#/old')
  assert.equal(await where(second), 'https://mnparkinsons.org/?src=poster#/new')
  // The first scan's row is refused a couple of seconds later. That says
  // nothing about the row learned since, which must still be remembered when
  // Airtable then stops answering lookups. The route does ask about the code
  // once more (a row that was replaced once may have been replaced again),
  // so the next person waits the second a remembered code waits, no longer.
  await advance(9000)
  assert.equal(air.sent('POST', SCANS).filter((call) => call.status === 422).length, 2, 'refused in the batch, then alone')
  air.respond = (call) => (call.table === CODES ? { hang: true } : null)
  const asked = air.count('GET', CODES)
  const third = visit(route, 'poster', { ip: ip(3) })
  await advance(950)
  assert.ok(!third.done, 'the next person waits while Airtable is asked again')
  await advance(150)
  assert.ok(third.done, 'for a second, and is then sent on')
  assert.equal(await where(third), 'https://mnparkinsons.org/?src=poster#/new', 'to the row learned since')
  assert.equal(air.count('GET', CODES), asked + 1, 'Airtable was asked once')
  await advance(30000)
  const onNewRow = air.scans.filter((row) => (row.fields['QR Code'] || [])[0] === fresh.id).length
  assert.equal(onNewRow, 2, 'the second and third scans are counted against the new row')
  assert.equal(noted(air), 1, 'the first is in a NOT RECORDED row')
})

test('rows a cut-off write run was holding are owned up to by the next request of any kind', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  let cutOff = 1
  // The first write never settles and cannot be cancelled: what a request
  // looks like after Cloudflare has stopped running its background work.
  air.respond = (call) => (call.table === SCANS && cutOff-- > 0 ? { hang: true, deaf: true } : null)
  visit(route, 'poster', { ip: ip(1) })
  await advance(60000)
  assert.equal(air.scans.length, 0, 'nothing was written, and nothing is owned up to yet')
  // Nobody scans again. A chat app fetches the link to build a preview: not a
  // person, so it brings no scan of its own to write.
  const preview = visit(route, 'poster', { ua: 'WhatsApp/2.23.20.0', ip: ip(2) })
  await advance(20000)
  assert.equal(await where(preview), 'https://mnparkinsons.org/?src=poster')
  assert.equal(stored(air).length, 0, 'the preview is not counted')
  assert.equal(noted(air), 1, 'the row the cut-off run was holding is owned up to')
})

test('a request whose scan is given up shortly before its time is up is over then, not a pooling delay later', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  // Six people scan at once and ask in turn, four seconds apart. Five lookups
  // hang. The sixth, sent 20.05 s in, is answered with a server error 5.55 s
  // later: 25.6 s in, 1.4 s before the requests' time is up. (In the test
  // further up where the lookup ends with the request's time, the scan is
  // given up in the very millisecond the time is up, and there waiting for
  // the end and leaving at once look the same.)
  const began = Date.now()
  let lookups = 0
  air.respond = (call) => (call.table === CODES ? (++lookups === 6 ? { status: 500, latency: 5550 } : { hang: true }) : null)
  const people = []
  for (let n = 1; n <= 6; n++) people.push(visit(route, 'poster', { ip: ip(n) }))
  await advance(25650)
  const sixth = air.sent('GET', CODES).slice(5).map((call) => `${call.at - began}:${call.status}`)
  assert.deepEqual(sixth, ['20050:500'], 'the sixth lookup failed 25.6 s in')
  let over = false
  Promise.all(people.flatMap((person) => person.background)).then(() => (over = true))
  await settle()
  assert.ok(over, 'every request is over once its scan is given up')
})

test('a scan that gets its row as its request’s time ends leaves the row for the next request, and the request is over then', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  // The timetable of the "last look" test above: the new code's row is made
  // 26.95 s in. Both scans then have a row to write and no time to write it.
  let gets = 0
  let posts = 0
  air.respond = (call) => {
    if (call.table !== CODES) return null
    if (call.method === 'GET') return [{ latency: 3200 }, { latency: 7950 }][gets++] || null
    return [{ status: 422, latency: 7950 }, { latency: 7850 }][posts++] || null
  }
  const began = Date.now()
  const people = []
  people.push(visit(route, 'gala', { ip: ip(1), cf: from('creator') }))
  await settle()
  people.push(visit(route, 'gala', { ip: ip(2), cf: from('waiting') }))
  await settle()
  await advance(27100, 50)
  const made = air.rowsFor('gala')
  assert.equal(made.length, 1, 'the row was made')
  assert.equal(made[0].created - began, 26950, 'at 26.95 s')
  let over = false
  Promise.all(people.flatMap((person) => person.background)).then(() => (over = true))
  await settle()
  assert.ok(over, 'both requests are over when their 27 seconds are')
  visit(route, 'gala', { ip: ip(3), cf: from('later') }) // somebody comes by and writes what is waiting
  await advance(30000, 50)
  const cities = stored(air).map((row) => row.fields.City).sort()
  assert.deepEqual(cities, ['creator', 'later', 'waiting'], 'and both scans are stored by the next request')
})

test('a lookup that fails does not fall back on an old “no such code” and start registering the code', async (t) => {
  const { air, cache, advance } = setup(t)
  const route = await load(Q)
  // A crawler asks for a code that has no row. It is remembered as "no such
  // code" for a minute.
  const robot = visit(route, 'ghost', { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' })
  await advance(1000)
  assert.equal(await where(robot), HOME)
  assert.equal(air.count('GET', CODES), 1)
  assert.equal(air.rowsFor('ghost').length, 0, 'a crawler does not register a code')
  await advance(2 * 60000, 1000) // two minutes later that memory is stale
  air.respond = (call) => (call.table === CODES ? { status: 500 } : null) // and Airtable is failing
  const person = visit(route, 'ghost', { ip: ip(1) })
  await advance(8000)
  assert.equal(await where(person), 'https://mnparkinsons.org/?src=ghost')
  assert.equal(air.count('GET', CODES), 2, 'one lookup for the person, and no listing of the table to register the code')
  assert.equal(cache.stored.has('https://qr-lookup.invalid/v2/registering/ghost'), false, 'no “registering” mark was left')
  await advance(11 * 60000, 1000)
  air.respond = null
  visit(route, 'ghost', { ip: ip(2) }) // Airtable is well again: this scan registers the code and writes the note
  await advance(30000)
  assert.equal(noted(air), 1, 'the scan made during the outage is owned up to')
})

test('a scan whose own lookup was lost is still counted when somebody else learns that the code is new', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  // A brand-new code and a slow Airtable. The first scanner's lookup is lost.
  // The second scanner takes the question over four seconds in and hears "no
  // such code" a second and a half later, after the first scanner has been
  // sent on. Listing the table before creating the row then takes three
  // seconds, so when the first scanner's own lookup times out, 8 s in, all
  // anybody knows is that the code has no row yet.
  let gets = 0
  air.respond = (call) => {
    if (call.table !== CODES || call.method !== 'GET') return null
    return [{ hang: true }, { latency: 1500 }, { latency: 3000 }][gets++] || null
  }
  const began = Date.now()
  visit(route, 'gala', { ip: ip(1), cf: from('first') })
  await settle()
  await advance(3900)
  visit(route, 'gala', { ip: ip(2), cf: from('second') })
  await settle()
  await advance(40000)
  const calls = air.sent('GET', CODES).map((call) => `${call.at - began}:${call.status}`)
  assert.deepEqual(calls.slice(0, 3), ['0:cancelled', '4400:200', '5900:200'], 'the first lookup was lost, the second said “no such code”, then the table was listed')
  assert.equal(air.rowsFor('gala').length, 1, 'one row was made')
  const cities = air.scansFor('gala').map((row) => row.fields.City).sort()
  assert.deepEqual(cities, ['first', 'second'], `both scans are counted; noted ${noted(air)}`)
})

// A never-seen code. N0's lookup hangs. N1 takes the question over at 4 s and
// is answered `answerAfter` ms later. B has waited since 0.1 s, was sent on
// (to the home page) at 5.1 s, and asks itself at 8.1 s, when N1's question
// has been out for 4.1 s. Two other codes were looked up at 8.0 s, so B's
// call only gets its turn at the gate at 9.0 s; it then hangs for eight
// seconds. Returns the lookups of the code, and B.
async function ownCallQueued(t, answerAfter) {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  air.addCode('other-1')
  air.addCode('other-2')
  const began = Date.now()
  const lookup = lookupOf('poster')
  let n = 0
  air.respond = (call) => (!lookup(call) ? null : [{ hang: true }, { latency: answerAfter }, { hang: true }][n++] || null)
  visit(route, 'poster', { ip: ip(100), cf: from('N0') })
  await settle()
  await advance(100)
  const b = visit(route, 'poster', { ip: ip(1), cf: from('B') })
  await settle()
  await advance(3900)
  visit(route, 'poster', { ip: ip(101), cf: from('N1') })
  await settle()
  await advance(4000)
  visit(route, 'other-1', { ip: ip(4), cf: from('o1') })
  visit(route, 'other-2', { ip: ip(5), cf: from('o2') })
  await settle()
  await advance(60000)
  visit(route, 'other-1', { ip: ip(6), cf: from('later') }) // somebody comes by and writes what is waiting or owed
  await advance(40000)
  const asked = air.calls.filter(lookup).map((call) => `${call.at - began}:${call.status}`)
  return { air, asked, b }
}

test('an answer that arrives while a scan’s own lookup waits for its turn at the gate is used when that lookup is lost', async (t) => {
  // N1 is answered 8.6 s in: after B asked (8.1 s), before B's call left (9.0 s).
  const { air, asked, b } = await ownCallQueued(t, 4600)
  assert.deepEqual(asked, ['0:cancelled', '4000:200', '9000:cancelled'], 'B asked at 8.1 s and its call left at 9.0 s')
  assert.equal(await where(b), 'https://mnparkinsons.org/?src=poster', 'B had been sent on before any answer')
  const cities = stored(air).map((row) => row.fields.City)
  assert.ok(cities.includes('B'), `B’s scan is stored: the answer was learned after it asked; stored ${cities}; noted ${noted(air)}`)
})

test('an answer learned in the very step in which a scan asks is used when that scan’s own lookup is lost', async (t) => {
  // N1 is answered 8.1 s in, in the step in which B asks.
  const { air, asked } = await ownCallQueued(t, 4100)
  assert.deepEqual(asked, ['0:cancelled', '4000:200', '9000:cancelled'], 'B did ask, in the step in which N1 was answered')
  const cities = stored(air).map((row) => row.fields.City)
  assert.ok(cities.includes('B'), `B’s scan is stored; stored ${cities}; noted ${noted(air)}`)
})

test('a request too old to ask keeps waiting on a question that has been out for over five seconds, and gets its answer', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/submit' })
  const began = Date.now()
  const lookup = lookupOf('poster')
  // Newcomers ask every four seconds and are cut off; the one at 20 s is
  // answered 5.6 s later, as a waking base answers. The old request (began
  // 1.2 s in, so four seconds left at 24.2 s) may not ask.
  air.respond = (call) => (!lookup(call) ? null : Date.now() - began < 20000 ? { hang: true, deaf: true } : { latency: 5600 })
  for (let n = 0; n <= 5; n++) {
    visit(route, 'poster', { ip: ip(100 + n) })
    await settle()
    if (n === 0) {
      await advance(1200)
      visit(route, 'poster', { ip: ip(1), cf: from('old') })
      await settle()
      await advance(2800)
    } else if (n < 5) {
      await advance(4000)
    }
  }
  await advance(20000)
  visit(route, 'poster', { ip: ip(3), cf: from('later') }) // somebody comes by and writes what is waiting
  await advance(45000, 250)
  const asked = air.calls.filter(lookup).map((call) => call.at - began)
  assert.deepEqual(asked.slice(0, 6), [0, 4000, 8000, 12000, 16000, 20000], 'nobody asked after the newcomers while the old request was alive')
  const cities = stored(air).map((row) => row.fields.City)
  assert.ok(cities.includes('old'), `the old scan is stored: the answer came 25.6 s in, 2.6 s before its request ended; stored ${cities}; noted ${noted(air)}`)
})

// ── Found by the check of the eighth pass ──────────────────────────────────

const isOver = async (visitor, settle) => {
  let over = false
  Promise.all(visitor.background).then(() => (over = true))
  await settle()
  return over
}

// "No such code" is heard 26.2 s in. Another instance left its "registering"
// mark a moment ago, so the old request waits for that instance's row until
// 28.2 s in, and then has a second left: too late to register the code. But
// the other instance made its row 27.2 s in. It is in Airtable, and reaches
// the edge cache only after that instance has checked for a twin, a second
// and more later. If the old request's pause leaves a call its half second,
// it reads the code's row when the pause is over, once. Its own scan, and the
// scan that was waiting on it, are counted against that row.
for (const [pause, random] of [
  [200, 0.1],
  [500, 0.25], // the longest pause that leaves the half second
]) {
  test(`a request whose time ran out while it waited for another instance’s row looks for it once in Airtable, and finds it (its pause is ${pause} ms)`, async (t) => {
    const { air, cache, advance, settle, route, began, lookup, registering } = await newCodeLearnedLate(t, { answerAfter: 2000, random })
    await advance(6000) // 26 s in
    const theirs = Date.now()
    await cache.put(REGISTERING, theirMark())
    await advance(1000) // 27 s in
    visit(route, 'gala', { ip: ip(3), cf: from('younger') })
    await settle()
    await advance(200) // 27.2 s in
    const row = air.addCode('gala', { created: Date.now() })
    await advance(2100) // 29.3 s in: the old request's time was up at 29.2 s
    const looked = air.calls.filter(lookup).map((call) => call.at - began).slice(6)
    assert.deepEqual(looked, [24200, 28200 + pause], 'the old request looked for the row once, when its pause was over')
    assert.deepEqual(registering(), [], 'nothing was sent to register the code')
    assert.equal(JSON.parse(Buffer.from(cache.stored.get(REGISTERING).body).toString()).at, theirs, 'and the mark is still the other instance’s')
    await advance(30000, 50)
    const counted = air.scans.filter((scan) => (scan.fields['QR Code'] || [])[0] === row.id).map((scan) => scan.fields.City)
    assert.deepEqual(counted.sort(), ['old', 'younger'], `both scans are counted against the other instance’s row; noted ${noted(air)}`)
    assert.equal(air.rowsFor('gala').length, 1, 'and no second row was made')
    // The row was a second old when it was found, so it is remembered for
    // seconds, not minutes: the instance that made it may yet settle on a twin.
    const asked = air.calls.filter(lookup).length
    visit(route, 'gala', { ip: ip(4), cf: from('later') })
    await advance(1000)
    assert.equal(air.calls.filter(lookup).length, asked + 1, 'a scan half a minute later asks about the code again')
  })
}

test('a code whose registering request runs out of time twice over is still registered, by a scan with time of its own', async (t) => {
  // Two old requests. The first stands down 28.2 s in, as in the tests below.
  // The second (began 3.25 s in, so its time is up 30.25 s in) was waiting on
  // it and takes over 28.25 s in, with exactly the two seconds its pause and
  // its two calls need. It waits for the other instance's row in its turn,
  // and stands down a second later. Two younger scans have been waiting since
  // 27 s in. One noticed the first stand-down in the same moment as the second
  // old request did, the other only afterwards. Whichever way, both are
  // counted once one of them has registered the code.
  const { air, cache, advance, settle, route, registering } = await newCodeLearnedLate(t, { answerAfter: 2000, random: 0.5, secondAt: 3250 })
  await advance(6000) // 26 s in
  await cache.put(REGISTERING, theirMark())
  await advance(1000) // 27 s in
  visit(route, 'gala', { ip: ip(3), cf: from('waiting-a') })
  await settle()
  await advance(50) // 27.05 s in
  visit(route, 'gala', { ip: ip(4), cf: from('waiting-b') })
  await settle()
  await advance(3250) // 30.3 s in: both old requests' time is up
  assert.deepEqual(registering(), [], 'neither old request sent anything to register the code')
  await advance(30000, 50)
  assert.deepEqual(registering(), ['GET@34300', 'POST@34800'], 'one of the younger scans registered it')
  const cities = stored(air).map((row) => row.fields.City).sort()
  assert.deepEqual(cities, ['waiting-a', 'waiting-b'], `both younger scans are counted; noted ${noted(air)}`)
  assert.equal(noted(air), 2, 'and the two old ones are owned up to')
})

test('when the request registering a code runs out of time, a scan that was waiting on it registers the code', async (t) => {
  // As in the last test, but no row comes from the other instance, and the
  // old request's pause is a second: no call would fit after it. 28.2 s
  // in it stands down. The scan that has been waiting on it since 27 s in has
  // 26 seconds of its own left. It is not given up with the old request: it
  // starts over, waits out the other instance's mark as any scan would, and
  // registers the code itself.
  const { air, cache, advance, settle, route, old, lookup, registering } = await newCodeLearnedLate(t, { answerAfter: 2000, random: 0.5 })
  await advance(6000) // 26 s in
  await cache.put(REGISTERING, theirMark())
  await advance(1000) // 27 s in
  visit(route, 'gala', { ip: ip(3), cf: from('younger') })
  await settle()
  await advance(1250) // 28.25 s in
  assert.ok(await isOver(old, settle), 'the old request is over as soon as it stands down: it does not sit out a pause first')
  await advance(1050) // 29.3 s in: the old request's time would have been up at 29.2 s
  assert.deepEqual(registering(), [], 'the old request sent nothing to register the code')
  assert.equal(air.calls.filter(lookup).length, 7, 'and did not look for the row: no call fits after its pause')
  await advance(30000, 50)
  assert.deepEqual(registering(), ['GET@34300', 'POST@34800'], 'the scan that was waiting registered the code when the other instance’s mark had run out')
  assert.equal(air.rowsFor('gala').length, 1, 'one row was made')
  visit(route, 'gala', { ip: ip(4), cf: from('later') }) // somebody comes by and writes what is owed
  await advance(30000, 50)
  const cities = stored(air).map((row) => row.fields.City).sort()
  assert.deepEqual(cities, ['later', 'younger'], 'the scan that was waiting is counted')
  assert.equal(noted(air), 1, 'and the old one is owned up to')
})

test('a request whose pause would leave a call less than its half second does not sit the pause out', async (t) => {
  // As above with a pause of 0.55 s: 28.2 s in there is a second left, the
  // pause would end 28.75 s in, and no call may start then. The old request
  // stands down at once, not when the pause is over.
  const { air, cache, advance, settle, old, lookup, registering } = await newCodeLearnedLate(t, { answerAfter: 2000, random: 0.275 })
  await advance(6000) // 26 s in
  await cache.put(REGISTERING, theirMark())
  await advance(2250) // 28.25 s in
  assert.ok(await isOver(old, settle), 'the old request is over 28.25 s in')
  await advance(1050) // 29.3 s in
  assert.equal(air.calls.filter(lookup).length, 7, 'and it did not look for the row')
  assert.deepEqual(registering(), [], 'nor send anything to register the code')
})

// Several scans are waiting on the old request when it stands down, 28.2 s in:
// three that arrived together 27 s in and, with `straggler`, a fourth from
// 27.45 s in. Scans waiting on a registration look every tenth of a second.
// Without the fourth, the three notice the stand-down in the same moment,
// 28.3 s in, and one of them takes over. With it, the fourth notices first,
// 28.25 s in, and has taken over by the time the three look again. Returns a
// minute in.
async function waitingOnAStandDown(t, { straggler, failing = false }) {
  const world = await newCodeLearnedLate(t, { answerAfter: 2000, random: 0.5 })
  const { air, cache, advance, settle, route, lookup } = world
  if (failing) {
    // Airtable fails the listing of the table that registering a code starts with.
    const answer = air.respond
    air.respond = (call) => (call.table === CODES && !lookup(call) ? { error: true } : answer(call))
  }
  await advance(6000) // 26 s in
  await cache.put(REGISTERING, theirMark())
  await advance(1000) // 27 s in
  const waiting = ['waiting-1', 'waiting-2', 'waiting-3']
  for (const tag of waiting) visit(route, 'gala', { ip: ip(10 + waiting.indexOf(tag)), cf: from(tag) })
  await settle()
  await advance(450) // 27.45 s in
  if (straggler) {
    waiting.push('waiting-4')
    visit(route, 'gala', { ip: ip(14), cf: from('waiting-4') })
    await settle()
  }
  await advance(32550, 50) // a minute in
  return { ...world, waiting }
}

for (const [how, straggler, listed] of [
  ['they notice together', false, 34300],
  ['one notices before the rest', true, 34250],
]) {
  test(`several scans were waiting on a request that ran out of time: one registers the code and all are counted against its row (${how})`, async (t) => {
    const { air, registering, waiting } = await waitingOnAStandDown(t, { straggler })
    assert.deepEqual(registering(), [`GET@${listed}`, `POST@${listed + 500}`], 'the code was registered once')
    assert.equal(air.rowsFor('gala').length, 1, 'one row was made')
    const cities = stored(air).map((row) => row.fields.City).sort()
    assert.deepEqual(cities, waiting, `every scan that was waiting is counted; noted ${noted(air)}`)
  })

  test(`after a stand-down one scan tries to register the code; when that fails, the others do not each try in turn (${how})`, async (t) => {
    // One more attempt for the stand-down, not one for every scan that was
    // waiting: in an outage each attempt is an Airtable call that fails.
    const { air, advance, route, registering, waiting } = await waitingOnAStandDown(t, { straggler, failing: true })
    assert.deepEqual(registering(), [`GET@${listed}`], 'the table was listed once')
    air.respond = null // Airtable is well again
    visit(route, 'gala', { ip: ip(4), cf: from('later') }) // this scan registers the code and writes the note
    await advance(30000, 50)
    assert.deepEqual(stored(air).map((row) => row.fields.City), ['later'])
    assert.equal(noted(air), 1 + waiting.length, 'the old scan and those that waited are owned up to')
  })
}

test('a request too late to register a code counts its scan against a row its own instance learns of in the same moment', async (t) => {
  // The old request asked 24.2 s in and its question went unanswered for four
  // seconds, so a newcomer asked again 28.2 s in. Another instance makes the
  // code's row. The old request's answer, "no such code", and the newcomer's
  // answer, the row, land a millisecond apart, 28.71 s in. The old request has
  // half a second left: too late to register, and too late to wait on the edge
  // cache. Its instance already knows the row, and that will do.
  const { air, advance, settle, route, began, lookup, registering } = await newCodeLearnedLate(t, { answerAfter: 4510 })
  const answer = air.respond
  air.respond = (call) => (lookup(call) && call.at - began === 28200 ? { latency: 512 } : answer(call))
  await advance(8200) // 28.2 s in
  const newcomer = visit(route, 'gala', { ip: ip(3), cf: from('newcomer') })
  await settle()
  await advance(500) // 28.7 s in
  // (The pretend Airtable judges a lookup when it answers. The row appears
  // between the two answers.)
  setTimeout(() => air.addCode('gala', { destination: '#/gala', created: Date.now() }), 11)
  await advance(600) // 29.3 s in: the old request's time was up at 29.2 s
  assert.deepEqual(air.calls.filter(lookup).map((call) => call.at - began).slice(6), [24200, 28200], 'the old request and the newcomer each asked once')
  assert.equal(await where(newcomer), 'https://mnparkinsons.org/?src=gala#/gala', 'the newcomer was answered with the row')
  await advance(30000, 50)
  assert.deepEqual(registering(), [], 'nobody here registered the code')
  const cities = stored(air).map((row) => row.fields.City).sort()
  assert.deepEqual(cities, ['newcomer', 'old'], `the old scan is counted against the row; noted ${noted(air)}`)
})

test('a request whose time ran out while it waited for another instance’s row does not spend one of the five registrations', async (t) => {
  // Heard 26.2 s in, another instance's mark fresh, no row by 28.2 s, one
  // second left: the old request stands down. It must not have taken a
  // registration out of the ration first: five new codes scanned over the
  // next eight seconds are all registered.
  const { air, cache, advance, settle, route, registering } = await newCodeLearnedLate(t, { answerAfter: 2000, random: 0.5 })
  await advance(6000) // 26 s in
  await cache.put(REGISTERING, theirMark())
  await advance(4000) // 30 s in
  assert.deepEqual(registering(), [], 'nothing was sent to register the code')
  for (let n = 1; n <= 5; n++) {
    visit(route, `tent-${n}`, { ip: ip(10 + n) })
    await settle()
    await advance(2000)
  }
  await advance(30000)
  const rows = [1, 2, 3, 4, 5].map((n) => air.rowsFor(`tent-${n}`).length)
  assert.deepEqual(rows, [1, 1, 1, 1, 1], 'all five new codes were registered')
})

test('a request too late to register a code that looks out for another instance’s row is over when its time is up', async (t) => {
  // The "nobody waits on a request that is too late" case further up, without
  // the younger scan: the other instance's row never comes. The old request
  // stops looking by the end of its time.
  const { cache, advance, settle, old, registering } = await newCodeLearnedLate(t, { answerAfter: 2500, random: 0.9 })
  await advance(6000) // 26 s in
  await cache.put(REGISTERING, theirMark())
  await advance(3200) // 29.2 s in: the old request's time is up
  assert.deepEqual(registering(), [], 'the old request sent nothing to register the code')
  assert.ok(await isOver(old, settle), 'the old request is over when its 27 seconds are')
})

// A request too late to register a code looks in the edge cache for a row
// somebody else has made, if the look fits in the time it has left. The look
// is two reads (the row, then another instance's mark), and a cache that has
// stopped answering is given 0.3 s for each.
for (const [left, looks] of [
  [550, false],
  [600, true],
]) {
  test(`a request with ${left / 1000} s left ${looks ? 'still asks' : 'does not ask'} a stalled edge cache about another instance’s row, and is over when its time is up`, async (t) => {
    const { cache, advance, settle, old } = await newCodeLearnedLate(t, { answerAfter: 5000 - left })
    await advance(9150 - left) // 50 ms before it hears
    cache.stall = true
    let reads = 0
    const match = cache.match
    cache.match = (key) => (reads++, match(key))
    await advance(left) // 29.15 s in
    assert.ok(!looks || !(await isOver(old, settle)), 'it is still asking 50 ms before its time is up')
    await advance(50) // 29.2 s in: the old request's time is up
    assert.equal(reads, looks ? 2 : 0, 'reads of the edge cache')
    assert.ok(await isOver(old, settle), 'the old request is over when its 27 seconds are')
  })
}

test('a scan that starts over with 1.2 s left still takes a row that has just reached the edge cache', async (t) => {
  // Two old requests wait for another instance's row: the one registering the
  // code, and one behind it (began 2.45 s in, so its time is up 29.45 s in).
  // The first stands down 28.2 s in. In the same moment the other instance's
  // row reaches the edge cache. The second starts over 28.25 s in: too late
  // to register the code or to wait for anybody, but in time for a look in
  // the edge cache, which costs no Airtable call.
  const { air, cache, advance, route, registering } = await newCodeLearnedLate(t, { answerAfter: 2000, random: 0.5, secondAt: 2450 })
  await advance(6000) // 26 s in
  await cache.put(REGISTERING, theirMark())
  await advance(2200) // 28.2 s in: the first old request has stood down
  const theirs = air.addCode('gala')
  await cache.put(
    REMEMBERED,
    Response.json({ entry: { id: theirs.id, destination: '' }, at: Date.now(), life: 0 }, { headers: { 'Cache-Control': 'public, max-age=2592000' } })
  )
  await advance(1100) // 29.3 s in
  assert.deepEqual(registering(), [], 'nothing was sent from here to register the code')
  visit(route, 'gala', { ip: ip(3), cf: from('later') }) // somebody comes by and writes what is waiting
  await advance(30000, 50)
  const cities = stored(air).map((row) => row.fields.City).sort()
  assert.deepEqual(cities, ['later', 'old-2'], `the second old scan is counted against the other instance’s row; noted ${noted(air)}`)
  assert.equal(noted(air), 1, 'and the first is owned up to')
  assert.equal(air.rowsFor('gala').length, 1, 'no second row was made')
})

test('a request too late to register a code because of its pause sends nothing to Airtable', async (t) => {
  // Heard 26.8 s in, with 2.4 s left, and the pause it draws is 1.9 s: the
  // two calls would not fit after it. One call would (a look for a row made
  // elsewhere, 28.7 s in), and that is not made either: createCode says why.
  // Nobody else is registering the code, so there is nothing to wait for.
  const { air, cache, advance, settle, began, old, lookup, registering } = await newCodeLearnedLate(t, { answerAfter: 2600, random: 0.95 })
  await advance(6850) // 26.85 s in
  assert.ok(await isOver(old, settle), 'the old request is over as soon as it has heard')
  await advance(2450) // 29.3 s in
  assert.deepEqual(air.calls.filter(lookup).map((call) => call.at - began).slice(6), [24200], 'it asked Airtable nothing more')
  assert.deepEqual(registering(), [], 'and sent nothing to register the code')
  assert.equal(cache.stored.has(REGISTERING), false, 'no “registering” mark was left')
})

test('nobody waits on a too-late request that has stopped looking for another instance’s row (the edge cache takes a tenth of a second)', async (t) => {
  // The "nobody waits" case on a day when the edge cache is slow. The old
  // request stops looking 28.1 s in. Somebody scans the code 28.15 s in. That
  // scan must not find the old request standing as the one registering the
  // code, wait on it, and be given up 0.2 s later.
  const { air, cache, advance, settle, route, registering } = await newCodeLearnedLate(t, { answerAfter: 2500, random: 0.9 })
  await advance(6000) // 26 s in
  await cache.put(REGISTERING, theirMark())
  cache.delay = 100
  await advance(2150) // 28.15 s in
  visit(route, 'gala', { ip: ip(3), cf: from('younger') })
  await settle()
  await advance(1150) // 29.3 s in
  assert.deepEqual(registering(), [], 'the old request sent nothing to register the code')
  await advance(30000, 50)
  assert.equal(air.rowsFor('gala').length, 1, 'the younger scan registered the code')
  visit(route, 'gala', { ip: ip(4), cf: from('later') })
  await advance(30000, 50)
  const cities = stored(air).map((row) => row.fields.City).sort()
  assert.ok(cities.includes('younger'), `the younger scan is counted; stored ${cities}; noted ${noted(air)}`)
})

// A code the route remembers (not freshly) whose row the owner has replaced.
// The first person's lookup is dropped, so that scan is counted against the
// row remembered; the next person's is answered: the new row. A few seconds
// later the first scan's row is refused, in the batch and then alone. Returns
// then, with the new row.
async function replacedRow(t) {
  const { air, advance } = setup(t)
  const route = await load(Q)
  const old = air.addCode('poster', { destination: '#/old' })
  visit(route, 'poster', { ip: ip(0) })
  await advance(4000)
  await advance(6 * 60000, 1000) // remembered, but no longer fresh
  air.codes = air.codes.filter((row) => row !== old)
  const fresh = air.addCode('poster', { destination: '#/new' })
  let lookups = 0
  air.respond = (call) => (call.table === CODES && lookups++ === 0 ? { error: true } : null)
  const first = visit(route, 'poster', { ip: ip(1) })
  await advance(300)
  const second = visit(route, 'poster', { ip: ip(2) })
  await advance(1000)
  assert.equal(await where(first), 'https://mnparkinsons.org/?src=poster#/old')
  assert.equal(await where(second), 'https://mnparkinsons.org/?src=poster#/new')
  await advance(9000)
  assert.equal(air.sent('POST', SCANS).filter((call) => call.status === 422).length, 2, 'the first scan was refused in the batch, then alone')
  return { air, advance, route, fresh }
}

test('a refused scan of a replaced row sends the next scan to ask about the code again: the new row may have been replaced too', async (t) => {
  const { air, advance, route, fresh } = await replacedRow(t)
  // The owner replaces the row a second time. Nothing has been refused for
  // the second row yet, and it was learned seconds ago; without the question
  // it would be believed for five minutes.
  air.codes = air.codes.filter((row) => row !== fresh)
  const newest = air.addCode('poster', { destination: '#/newest' })
  const asked = air.count('GET', CODES)
  const third = visit(route, 'poster', { ip: ip(3) })
  await advance(1000)
  assert.equal(await where(third), 'https://mnparkinsons.org/?src=poster#/newest', 'the next person lands where the newest row leads')
  assert.equal(air.count('GET', CODES), asked + 1, 'after one question to Airtable')
  const fourth = visit(route, 'poster', { ip: ip(4) })
  await advance(50)
  assert.ok(fourth.done, 'and the person after that is sent on at once')
  assert.equal(air.count('GET', CODES), asked + 1, 'without another')
  await advance(30000)
  const onNewest = air.scans.filter((row) => (row.fields['QR Code'] || [])[0] === newest.id).length
  assert.equal(onNewest, 2, 'both are counted against the newest row')
})

test('a refused scan of a replaced row: another server instance in the data centre asks about the code again too', async (t) => {
  const { air, advance, fresh } = await replacedRow(t)
  // The owner replaces the row a second time. The edge cache's copy of the
  // second row was learned ten seconds ago. Left as it was, every instance
  // that reads it would believe it for the rest of its five minutes.
  air.codes = air.codes.filter((row) => row !== fresh)
  const newest = air.addCode('poster', { destination: '#/newest' })
  const other = await load(Q) // a second instance, with nothing in its memory
  const asked = air.count('GET', CODES)
  const third = visit(other, 'poster', { ip: ip(3) })
  await advance(1000)
  assert.equal(await where(third), 'https://mnparkinsons.org/?src=poster#/newest', 'a person it serves lands where the newest row leads')
  assert.equal(air.count('GET', CODES), asked + 1, 'because it asked Airtable')
  await advance(30000)
  const onNewest = air.scans.filter((row) => (row.fields['QR Code'] || [])[0] === newest.id).length
  assert.equal(onNewest, 1, 'and that scan is counted against the newest row')
})

test('a refused scan of a replaced row leaves the other instances the new row to fall back on', async (t) => {
  // The edge cache's copy is not thrown away (the refusal says nothing
  // against it): when Airtable then stops answering, a person served by
  // another instance waits the second a remembered code waits, and is sent
  // where the row leads.
  const { air, advance } = await replacedRow(t)
  air.respond = (call) => (call.table === CODES ? { hang: true } : null)
  const other = await load(Q)
  const third = visit(other, 'poster', { ip: ip(3) })
  await advance(950)
  assert.ok(!third.done, 'the person waits while Airtable is asked')
  await advance(150)
  assert.ok(third.done, 'for a second, and is then sent on')
  assert.equal(await where(third), 'https://mnparkinsons.org/?src=poster#/new', 'with the row the edge cache kept')
})

test('a row stays in the edge cache for another instance to fall back on long after it has stopped being believed', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster', { destination: '#/new' })
  visit(route, 'poster', { ip: ip(1) })
  await advance(60000, 1000)
  await advance(29 * 86400000, 3600000) // 29 days later: the copy is kept for 30
  // Airtable has stopped answering. A person is served by an instance with
  // nothing in its memory: it asks, waits the second a remembered code waits,
  // and sends the person where the edge cache's copy leads.
  air.respond = (call) => (call.table === CODES ? { hang: true } : null)
  const other = await load(Q)
  const person = visit(other, 'poster', { ip: ip(2) })
  await advance(950)
  assert.ok(!person.done, 'the person waits while Airtable is asked')
  await advance(150)
  assert.ok(person.done, 'for a second, and is then sent on')
  assert.equal(await where(person), 'https://mnparkinsons.org/?src=poster#/new', 'where the row in the edge cache leads')
})

test('a young row read from the edge cache is believed for the rest of its short life and the instance’s own random extra, and no longer', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  // One instance learns a row that was made a second ago. A row is believed
  // for seconds only until it is five seconds old (a twin may be on its way),
  // and the edge cache's copy carries that: here it runs out 4 s in.
  air.addCode('poster', { destination: '#/new', created: Date.now() - 1000 })
  const began = Date.now()
  visit(route, 'poster', { ip: ip(1) })
  await settle()
  await advance(1000) // 1 s in
  // Another instance reads the copy. Each instance adds a random extra of up
  // to three seconds of its own, so that they do not all ask again in the
  // same moment; this one draws nearly all of it, and believes the row until
  // 7 s in.
  Math.random.mock.mockImplementation(() => 0.999)
  const other = await load(Q)
  const asked = air.count('GET', CODES)
  const scanAt = async (ms) => {
    await advance(began + ms - Date.now())
    const person = visit(other, 'poster', { ip: ip(10 + ms / 500) })
    await advance(500)
    assert.ok(person.done, `the person who scans ${ms / 1000} s in is sent on`)
    assert.equal(await where(person), 'https://mnparkinsons.org/?src=poster#/new')
    return air.count('GET', CODES) - asked
  }
  assert.equal(await scanAt(1000), 0, 'it takes the edge cache’s word 1 s in')
  assert.equal(await scanAt(5500), 0, 'and still believes it 5.5 s in: its own extra')
  assert.equal(await scanAt(8000), 1, 'but asks Airtable again 8 s in')
})

test('a doubted row is not believed by another instance for a moment longer, even seconds after it was learned', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  const old = air.addCode('poster', { destination: '#/old' })
  visit(route, 'poster', { ip: ip(0) })
  await advance(4000)
  await advance(6 * 60000, 1000) // remembered, but no longer fresh
  air.codes = air.codes.filter((row) => row !== old)
  air.addCode('poster', { destination: '#/new' })
  // One person's lookup is dropped (counted against the row remembered); the
  // next person's is answered 0.4 s in: the new row. The first scan's row is
  // refused alone 2.7 s in, which sends the new row back to be asked about.
  let lookups = 0
  air.respond = (call) => (call.table === CODES && lookups++ === 0 ? { error: true } : null)
  visit(route, 'poster', { ip: ip(1) })
  await settle()
  await advance(300)
  visit(route, 'poster', { ip: ip(2) })
  await settle()
  await advance(2500) // 2.8 s in
  assert.equal(air.sent('POST', SCANS).filter((call) => call.status === 422).length, 2, 'refused in the batch, then alone')
  // Another instance reads the edge cache's copy 2.4 s after the row was
  // learned. Instances give a young row's life a random extra of up to three
  // seconds; this one draws nearly all of it. A doubted row gets none.
  Math.random.mock.mockImplementation(() => 0.999)
  const other = await load(Q)
  const asked = air.count('GET', CODES)
  const third = visit(other, 'poster', { ip: ip(3) })
  await advance(200)
  assert.equal(await where(third), 'https://mnparkinsons.org/?src=poster#/new')
  assert.equal(air.count('GET', CODES), asked + 1, 'the other instance asked Airtable')
})

test('scans of a replaced row that are refused one after another cause one question to Airtable, not one each', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  const old = air.addCode('poster', { destination: '#/old' })
  visit(route, 'poster', { ip: ip(0) })
  await advance(4000)
  await advance(6 * 60000, 1000) // remembered, but no longer fresh
  air.codes = air.codes.filter((row) => row !== old)
  air.addCode('poster', { destination: '#/new' })
  // Two people scan together and the one lookup made for them is dropped:
  // both are counted against the row remembered. A third person's lookup, a
  // moment later, is answered: the new row.
  let lookups = 0
  air.respond = (call) => (call.table === CODES && lookups++ === 0 ? { error: true } : null)
  const began = Date.now()
  visit(route, 'poster', { ip: ip(1) })
  visit(route, 'poster', { ip: ip(2) })
  await settle()
  await advance(300)
  visit(route, 'poster', { ip: ip(3) })
  await settle()
  // The three rows are refused together 1.6 s in, and the first of them alone
  // 2.6 s in: the route will ask about the code again. Somebody scans 3 s in,
  // and that question is asked and answered.
  await advance(2700) // 3 s in
  const asked = air.count('GET', CODES)
  const fourth = visit(route, 'poster', { ip: ip(4) })
  await settle()
  await advance(500) // 3.5 s in
  assert.equal(await where(fourth), 'https://mnparkinsons.org/?src=poster#/new')
  assert.equal(air.count('GET', CODES), asked + 1, 'the first refusal caused one question')
  // The second of them is refused alone 3.6 s in.
  await advance(500) // 4 s in
  const refused = air.sent('POST', SCANS).filter((call) => call.status === 422).map((call) => call.at - began)
  assert.deepEqual(refused, [1600, 2600, 3600], 'refused: the three together, then the two old ones alone')
  const fifth = visit(route, 'poster', { ip: ip(5) })
  await advance(50)
  assert.ok(fifth.done, 'the person after the second refusal is sent on at once')
  assert.equal(air.count('GET', CODES), asked + 1, 'it caused no second question')
})

test('a row replaced a second time after the question was answered: the refusal of the row now remembered still makes the route forget it', async (t) => {
  const { air, advance, route, fresh } = await replacedRow(t)
  // The question the refusal caused is asked by the next scan, and answered:
  // the second row is still there.
  const third = visit(route, 'poster', { ip: ip(3) })
  await advance(10000)
  assert.equal(await where(third), 'https://mnparkinsons.org/?src=poster#/new')
  // A minute later the owner replaces the row again. The next scan is counted
  // against the row the route remembers, and is refused. That refusal is
  // about the remembered row itself: it is forgotten, although a refusal has
  // already caused a question in these five minutes.
  await advance(60000, 1000)
  air.codes = air.codes.filter((row) => row !== fresh)
  const newest = air.addCode('poster', { destination: '#/newest' })
  const fourth = visit(route, 'poster', { ip: ip(4) })
  await advance(10000)
  assert.equal(await where(fourth), 'https://mnparkinsons.org/?src=poster#/new', 'still remembered')
  const fifth = visit(route, 'poster', { ip: ip(5) })
  await advance(10000)
  assert.equal(await where(fifth), 'https://mnparkinsons.org/?src=poster#/newest', 'the route asked again and found the newest row')
  const onNewest = air.scans.filter((row) => (row.fields['QR Code'] || [])[0] === newest.id).length
  assert.equal(onNewest, 1, 'and the fifth scan is counted against it')
})

test('a row replaced twice in three seconds, with scans of the first row still to be written, is not believed for five minutes', async (t) => {
  const { air, advance, settle } = setup(t)
  const route = await load(Q)
  const first = air.addCode('poster', { destination: '#/first' })
  visit(route, 'poster', { ip: ip(0) })
  await advance(60000, 1000) // remembered, and still fresh
  // The owner replaces the row. Two people scan: both are sent where the
  // remembered row leads and counted against it.
  air.codes = air.codes.filter((row) => row !== first)
  const second = air.addCode('poster', { destination: '#/second' })
  const began = Date.now()
  visit(route, 'poster', { ip: ip(1) })
  visit(route, 'poster', { ip: ip(2) })
  await settle()
  // Their rows are refused together 1.5 s later, and the first of them alone
  // 2.5 s in: the route forgets the row. A third person scans 2.7 s in and is
  // answered with the second row.
  await advance(2700)
  const third = visit(route, 'poster', { ip: ip(3) })
  await settle()
  await advance(500) // 3.2 s in
  assert.equal(await where(third), 'https://mnparkinsons.org/?src=poster#/second')
  // The owner replaces the row again. The other scan of the first row is
  // refused 3.5 s in; then the third person's, counted against the second row.
  air.codes = air.codes.filter((row) => row !== second)
  const newest = air.addCode('poster', { destination: '#/newest' })
  await advance(2800) // 6 s in
  const refused = air.sent('POST', SCANS).filter((call) => call.status === 422).map((call) => call.at - began)
  assert.deepEqual(refused, [1500, 2500, 3500, 4500], 'refused: both together, each alone, then the third person’s')
  const fourth = visit(route, 'poster', { ip: ip(4) })
  await advance(1000)
  assert.equal(await where(fourth), 'https://mnparkinsons.org/?src=poster#/newest', 'the next person lands where the newest row leads')
  await advance(30000)
  const onNewest = air.scans.filter((row) => (row.fields['QR Code'] || [])[0] === newest.id).length
  assert.equal(onNewest, 1, 'and is counted against it')
  assert.equal(noted(air), 3, 'the three refused scans are owned up to')
})

test('a refused scan does not trip the write run when what is remembered by then is “no such code”', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  const old = air.addCode('poster', { destination: '#/old' })
  visit(route, 'poster', { ip: ip(0) })
  await advance(4000)
  await advance(6 * 60000, 1000) // remembered, but no longer fresh
  air.codes = air.codes.filter((row) => row !== old) // the owner deletes the row
  // The first person's lookup is dropped, so that scan settles for the row it
  // remembers. The next person's is answered: no such code. Registering it
  // again fails (Airtable refuses new rows).
  let lookups = 0
  air.respond = (call) => {
    if (call.table !== CODES) return null
    if (call.method === 'POST') return { status: 500 }
    return lookups++ === 0 ? { error: true } : null
  }
  visit(route, 'poster', { ip: ip(1) })
  await advance(300)
  visit(route, 'poster', { ip: ip(2) })
  await advance(60000)
  assert.equal(air.sent('POST', SCANS).filter((call) => call.status === 422).length, 1, 'the first scan’s row was refused')
  const trouble = console.warn.mock.calls.map((call) => call.arguments.join(' ')).filter((text) => text.includes('qr scan log failed'))
  assert.deepEqual(trouble, [], 'the write run did not throw')
  air.respond = null
  visit(route, 'poster', { ip: ip(3) })
  await advance(30000)
  assert.equal(noted(air), 2, 'both scans are owned up to')
})

test('rows a cut-off write run was holding are owned up to by a request that comes by 15.4 s after the write began', async (t) => {
  const { air, advance } = setup(t)
  const route = await load(Q)
  air.addCode('poster')
  let cutOff = 1
  air.respond = (call) => (call.table === SCANS && cutOff-- > 0 ? { hang: true, deaf: true } : null)
  const began = Date.now()
  visit(route, 'poster', { ip: ip(1) })
  await advance(10000)
  const writes = air.sent('POST', SCANS).map((call) => call.at - began)
  assert.equal(writes.length, 1, 'one write, which never ends')
  // 15.4 s after that write's "still here" (the claim lasts 15 s), a chat app
  // fetches the link.
  await advance(writes[0] + 15400 - 10000)
  visit(route, 'poster', { ua: 'WhatsApp/2.23.20.0', ip: ip(2) })
  await advance(20000)
  assert.equal(noted(air), 1, 'the row the cut-off run was holding is owned up to')
})

// ── QR pictures (review: "picture encodes the request host") ───────────────

test('the QR picture always encodes the production address, whatever host served it', async (t) => {
  const { air } = setup(t)
  const route = await load(Q)
  const picture = async (name, host) => {
    const response = await visit(route, name, { host }).response
    assert.equal(response.status, 200)
    return response
  }
  // The first picture is asked for on a preview host, so the copy that gets
  // cached for everyone is made by the host most likely to get it wrong.
  const svg = await (await picture('udall-flyer.svg', 'some-branch.mnparkinsons.pages.dev')).text()
  for (const host of ['mnparkinsons.org', 'www.mnparkinsons.org', 'localhost:8788']) {
    assert.equal(await (await picture('udall-flyer.svg', host)).text(), svg, `same picture from ${host}`)
  }

  // Rebuild the module grid from the SVG and compare it with the QR symbol
  // for the address a printed code must point at.
  const size = Number(/viewBox="0 0 (\d+) /.exec(svg)[1])
  const drawn = Array.from({ length: size }, () => Array(size).fill(false))
  for (const [, x, y, run] of svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    for (let i = 0; i < Number(run); i++) drawn[Number(y)][Number(x) + i] = true
  }
  const qr = qrcode(0, 'Q')
  qr.addData('https://mnparkinsons.org/q/udall-flyer')
  qr.make()
  const count = qr.getModuleCount()
  assert.equal(size, count + 8, 'four quiet modules on every side')
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const inside = row >= 4 && col >= 4 && row < count + 4 && col < count + 4
      assert.equal(drawn[row][col], inside ? qr.isDark(row - 4, col - 4) : false, `module ${row},${col}`)
    }
  }

  // The PNG: unpack it and compare it with the same symbol, module by module.
  const png = new Uint8Array(await (await picture('udall-flyer.png', 'some-branch.mnparkinsons.pages.dev')).arrayBuffer())
  assert.deepEqual([...png.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const view = new DataView(png.buffer)
  const width = view.getUint32(16)
  assert.equal(view.getUint32(20), width, 'square')
  assert.deepEqual([png[24], png[25]], [1, 0], 'one bit per pixel, greyscale')
  const idatLength = view.getUint32(33)
  assert.equal(String.fromCharCode(...png.slice(37, 41)), 'IDAT')
  const pixels = zlib.inflateSync(png.slice(41, 41 + idatLength))
  const scale = width / size
  assert.ok(Number.isInteger(scale) && scale >= 4, `whole pixels per module, saw ${scale}`)
  const rowBytes = Math.ceil(width / 8) + 1
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      // The middle pixel of each module; a 0 bit is black.
      const x = col * scale + (scale >> 1)
      const y = row * scale + (scale >> 1)
      const black = (pixels[y * rowBytes + 1 + (x >> 3)] & (0x80 >> (x & 7))) === 0
      assert.equal(black, drawn[row][col], `PNG module ${row},${col}`)
    }
  }
  const other = new Uint8Array(await (await picture('udall-flyer.png', 'mnparkinsons.org')).arrayBuffer())
  assert.deepEqual([...other], [...png])
  assert.equal(air.calls.length, 0, 'pictures never touch Airtable')
})
