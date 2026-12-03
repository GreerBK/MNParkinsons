// Tests for two fixes in the older API functions, both found by the
// November 2026 review of the QR feature. Run with:  npm test

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ENV, IPHONE, load, setup } from './harness.mjs'

test('the API log starts again after a burst met a rate limit (it used to stop for good)', async (t) => {
  const { air, advance } = setup(t)
  const middleware = await load('functions/api/_middleware.js')
  const apiRequest = () =>
    middleware.onRequest({
      request: new Request('https://mnparkinsons.org/api/activities', {
        headers: { 'user-agent': IPHONE, 'CF-Connecting-IP': '203.0.113.9' },
      }),
      env: ENV,
      next: async () => new Response('{}'),
      waitUntil: () => {},
    })

  // Airtable answers 429 for the first half minute, while 60 requests arrive:
  // the buffer fills to its limit and every waiting flusher gives up.
  const lockedUntil = Date.now() + 30000
  air.respond = (call) => (call.method === 'POST' && Date.now() < lockedUntil ? { status: 429 } : null)
  for (let n = 0; n < 60; n++) {
    await apiRequest()
    await advance(150, 50)
  }
  await advance(120000, 1000)
  assert.equal(air.other.length, 0, 'nothing could be written during the lockout')

  // Ordinary traffic afterwards must get the log going again.
  for (let n = 0; n < 10; n++) {
    await apiRequest()
    await advance(20000, 1000)
  }
  assert.ok(air.other.length >= 40, `the buffered rows were written, saw ${air.other.length}`)
  assert.ok(
    air.other.some((row) => String(row.fields.Request).startsWith('LOG GAP')),
    'and a LOG GAP row owns up to what was dropped'
  )
})

test('every API request ends up as a log row or inside a LOG GAP count, even when the marker’s own batch is lost', async (t) => {
  const { air, advance, settle } = setup(t)
  const middleware = await load('functions/api/_middleware.js')
  let sent = 0
  const apiRequest = async () => {
    const n = sent++
    await middleware.onRequest({
      request: new Request(`https://mnparkinsons.org/api/activities?n=${n}`, {
        headers: { 'user-agent': IPHONE, 'CF-Connecting-IP': `203.0.113.${(n % 200) + 1}` },
      }),
      env: ENV,
      next: async () => new Response('{}'),
      waitUntil: () => {},
    })
    await settle()
  }
  // The first three log writes are answered 429, 429, 500. The second 429
  // puts its batch back; the 500 then loses that batch for good.
  const answers = [429, 429, 500]
  air.respond = (call) => {
    if (call.method !== 'POST') return null
    const status = answers.shift()
    return status ? { status } : null
  }
  // Fifty requests inside a second: forty are buffered, ten are shed.
  for (let n = 0; n < 50; n++) {
    await apiRequest()
    await advance(20, 20)
  }
  await advance(200000, 500)
  for (let n = 0; n < 12; n++) {
    await apiRequest() // ordinary traffic afterwards writes whatever is left
    await advance(20000, 1000)
  }
  await advance(60000, 1000)

  const gaps = air.other.filter((row) => row.fields.Method === 'GAP')
  const inGaps = gaps.reduce((sum, row) => sum + Number(/about (\d+) request/.exec(row.fields.Request)[1]), 0)
  const rows = air.other.length - gaps.length
  assert.equal(rows + inGaps, sent, `${rows} rows and ${inGaps} in gap counts for ${sent} requests`)
})

test('the log’s clean-up waits out the two-second gap after the write that carries it', async (t) => {
  // The pinned Math.random makes every successful write also look for old
  // rows to delete. That list used to go out the moment the write was
  // answered: two calls from the log inside one second, on top of whatever
  // the QR route in the same instance was sending.
  const { air, advance } = setup(t)
  const middleware = await load('functions/api/_middleware.js')
  await middleware.onRequest({
    request: new Request('https://mnparkinsons.org/api/activities', {
      headers: { 'user-agent': IPHONE, 'CF-Connecting-IP': '203.0.113.9' },
    }),
    env: ENV,
    next: async () => new Response('{}'),
    waitUntil: () => {},
  })
  await advance(12000, 50)
  assert.deepEqual(
    air.calls.map((call) => call.method),
    ['POST', 'GET'],
    'one write of the log row, then one list of the rows old enough to delete'
  )
  // Counted from the write's answer (the pretend Airtable takes a tenth of a
  // second over it), which is when the clean-up starts to wait.
  const gap = air.calls[1].at - air.calls[0].at - air.latency
  assert.ok(gap >= 2000, `the list waits two seconds after the write is answered; it left ${gap} ms after`)
})

// One API request, as the middleware sees it. Resolves once its row is in the
// log's buffer.
const LOG = 'tblwtk9Q0bfg8uAYG'
async function apiRequest(middleware, settle, n = 0) {
  await middleware.onRequest({
    request: new Request(`https://mnparkinsons.org/api/activities?n=${n}`, {
      headers: { 'user-agent': IPHONE, 'CF-Connecting-IP': `203.0.113.${(n % 200) + 1}` },
    }),
    env: ENV,
    next: async () => new Response('{}'),
    waitUntil: () => {},
  })
  await settle()
}
const sentAt = (air, began) => air.calls.map((call) => `${call.method}@${call.at - began}`)
// The pretend Airtable has no API Log rows to list. This answers the
// clean-up's list itself, with three rows old enough to delete.
function oldRows(air) {
  const pretend = globalThis.fetch
  globalThis.fetch = (input, init = {}) => {
    if ((init.method || 'GET').toUpperCase() !== 'GET') return pretend(input, init)
    air.calls.push({ at: Date.now(), method: 'GET', table: LOG, url: new URL(String(input)), body: null, status: 200 })
    return Promise.resolve(Response.json({ records: [{ id: 'recOLD1' }, { id: 'recOLD2' }, { id: 'recOLD3' }] }))
  }
}

test('with no rate limit in the way, the log’s clean-up deletes the old rows its list found, two seconds after the list', async (t) => {
  const { air, advance, settle } = setup(t)
  const middleware = await load('functions/api/_middleware.js')
  oldRows(air)
  const began = Date.now()
  await apiRequest(middleware, settle, 1)
  await advance(30000, 50)
  assert.deepEqual(
    sentAt(air, began),
    ['POST@4000', 'GET@6100', 'DELETE@8100'],
    'the write, the list two seconds after its answer, the delete two seconds after the list'
  )
  assert.deepEqual(air.calls[2].url.searchParams.getAll('records[]'), ['recOLD1', 'recOLD2', 'recOLD3'], 'and the delete names the rows the list found')
})

test('the log’s clean-up does not list old rows when a rate limit was met while it waited', async (t) => {
  // The first write (4 s in) carries a clean-up, which waits two seconds
  // before it lists. Meanwhile the log's next write, 6 s in, is answered 429:
  // the base is rate limited and the log goes silent for a minute. The list
  // used to go out a moment later all the same, into the lockout.
  const { air, advance, settle } = setup(t)
  const middleware = await load('functions/api/_middleware.js')
  let writes = 0
  air.respond = (call) => (call.method === 'POST' && writes++ === 1 ? { status: 429, latency: 10 } : null)
  const began = Date.now()
  await apiRequest(middleware, settle, 1)
  await advance(2000)
  await apiRequest(middleware, settle, 2) // its flusher is the one that writes 6 s in
  await advance(2500)
  await apiRequest(middleware, settle, 3) // and this is the row it writes
  await advance(25500, 50) // half a minute in
  assert.deepEqual(sentAt(air, began), ['POST@4000', 'POST@6000'], 'two writes, the second answered 429, and no list')
})

test('the log’s clean-up stops deleting when a rate limit is met between two of its calls', async (t) => {
  // As above, but the rate limit is met after the list has been made, while
  // the clean-up waits its two seconds before deleting what the list found.
  const { air, advance, settle } = setup(t)
  const middleware = await load('functions/api/_middleware.js')
  let writes = 0
  air.respond = (call) => (call.method === 'POST' && writes++ === 1 ? { status: 429 } : null)
  oldRows(air)
  const began = Date.now()
  await apiRequest(middleware, settle, 1)
  await advance(3000)
  await apiRequest(middleware, settle, 2) // its flusher is the one that writes 7 s in
  await advance(2000)
  await apiRequest(middleware, settle, 3) // and this is the row it writes
  await advance(25000, 50) // half a minute in
  assert.deepEqual(
    sentAt(air, began),
    ['POST@4000', 'GET@6100', 'POST@7000'],
    'the list was made 6.1 s in, the next write was answered 429 7.1 s in, and nothing was deleted 8.1 s in'
  )
})

test('a write that starts ten seconds into its run carries no clean-up', async (t) => {
  // The clean-up waits two seconds before it lists, so it takes two seconds
  // longer than it used to. To end no later, it rides only on a write that
  // starts in the run's first ten seconds (it used to be twelve). Here the
  // run's first write takes two seconds and fails, so its second starts
  // exactly 10 s in. (21 requests at once: the two writes that fail, 4 s and
  // 8 s in, take nineteen rows between them, and the third takes the rest.)
  const { air, advance, settle } = setup(t)
  const middleware = await load('functions/api/_middleware.js')
  let writes = 0
  air.respond = (call) => {
    if (call.method !== 'POST' || writes >= 2) return null
    return writes++ === 0 ? { status: 500, latency: 2000 } : { status: 500 }
  }
  const began = Date.now()
  for (let n = 0; n < 21; n++) await apiRequest(middleware, settle, n)
  await advance(30000, 50)
  assert.deepEqual(sentAt(air, began), ['POST@4000', 'POST@8000', 'POST@10000'], 'three writes, and no list of old rows after the third')
  const gaps = air.other.filter((row) => row.fields.Method === 'GAP')
  const inGaps = gaps.reduce((sum, row) => sum + Number(/about (\d+) request/.exec(row.fields.Request)[1]), 0)
  assert.equal(air.other.length - gaps.length + inGaps, 21, 'every request is a log row or in the LOG GAP count')
})

test('a write that starts eight seconds into its run still carries the clean-up', async (t) => {
  // The other side of the ten seconds: the second write of a burst is the
  // one that normally lands there. Eleven requests at once. The first write,
  // 4 s in, takes ten rows and (on this draw) carries no clean-up. The second,
  // 8 s in, takes the last row and does: its list of old rows leaves two
  // seconds after that write is answered.
  const { air, advance, settle } = setup(t)
  let draws = 0
  Math.random.mock.mockImplementation(() => (draws++ === 0 ? 0.9 : 0))
  const middleware = await load('functions/api/_middleware.js')
  const began = Date.now()
  for (let n = 0; n < 11; n++) await apiRequest(middleware, settle, n)
  await advance(30000, 50)
  assert.deepEqual(sentAt(air, began), ['POST@4000', 'POST@8000', 'GET@10100'], 'two writes, and the list of old rows after the second')
})

test('a write that starts nine and a half seconds into its run still carries the clean-up', async (t) => {
  // One request, then 25 more 2.5 s later. The first request's run writes 4 s
  // in (ten rows; the answer takes a second and a half) and comes round again
  // 9.5 s in. In between, 6.5 s in, a run of the later requests writes ten
  // more. Six rows are left for the write 9.5 s in: it starts inside its
  // run's first ten seconds, and on this draw it carries the clean-up.
  const { air, advance, settle } = setup(t)
  let draws = 0
  Math.random.mock.mockImplementation(() => (draws++ < 2 ? 0.9 : 0))
  const middleware = await load('functions/api/_middleware.js')
  let writes = 0
  air.respond = (call) => (call.method === 'POST' && writes++ === 0 ? { latency: 1500 } : null)
  const began = Date.now()
  await apiRequest(middleware, settle, 0)
  await advance(2500)
  for (let n = 1; n <= 25; n++) await apiRequest(middleware, settle, n)
  await advance(30000, 50)
  assert.deepEqual(
    sentAt(air, began),
    ['POST@4000', 'POST@6500', 'POST@9500', 'GET@11600'],
    'three writes, and the list of old rows two seconds after the third is answered'
  )
  assert.equal(air.other.length, 26, 'every request is a log row')
})

test('the Submit form lets a room on one Wi-Fi address through, and typos do not use up the allowance', async (t) => {
  const { air, advance } = setup(t)
  const submit = await load('functions/api/submit.js')
  const form = (changes = {}) =>
    JSON.stringify({
      name: 'Chair yoga',
      activityTypes: ['Yoga'],
      description: 'A gentle seated class for all levels.',
      format: 'In-Person',
      zip: '55401',
      ...changes,
    })
  const send = async (address, body = form()) => {
    const pending = submit.onRequestPost({
      request: new Request('https://mnparkinsons.org/api/submit', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': address, 'content-type': 'application/json' },
        body,
      }),
      env: ENV,
      waitUntil: () => {},
    })
    await advance(300)
    return (await pending).status
  }

  // Thirty people at a meeting, all behind the venue's one address.
  for (let n = 0; n < 30; n++) assert.equal(await send('198.51.100.7'), 201, `submission ${n + 1}`)

  // Twenty attempts bounced for a bad zip code: they never reach Airtable and are not counted.
  for (let n = 0; n < 20; n++) assert.equal(await send('198.51.100.7', form({ zip: '5540' })), 400)

  // The allowance is 50 an hour per address.
  for (let n = 30; n < 50; n++) assert.equal(await send('198.51.100.7'), 201, `submission ${n + 1}`)
  assert.equal(await send('198.51.100.7'), 429, 'the 51st within the hour is refused')
  assert.equal(await send('198.51.100.8'), 201, 'another address is unaffected')
  assert.equal(air.other.length, 51)
})
