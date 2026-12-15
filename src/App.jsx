import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import MN_ZIP_COORDS from './mnZipCoords'
import CategoryIcon from './CategoryIcon'

// ─────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────
const LOCATIONIQ_KEY   = import.meta.env.VITE_LOCATIONIQ_KEY || '' // optional: free at locationiq.com, for zip→coords when Zippopotam is blocked

// ─────────────────────────────────────────────
// AIRTABLE — maps your exact field names
// ─────────────────────────────────────────────
const DATE_EPOCH_YMD = '1970-01-01'
const DATE_INFINITY_YMD = '9999-12-31'

function pad2(n) {
  return String(n).padStart(2, '0')
}

// Use local-date (not UTC) so "today between X and Y" behaves as humans expect.
function toLocalYMD(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function parseAirtableDateToYMD(raw) {
  if (raw == null || raw === '') return null
  // Airtable date fields arrive as plain "YYYY-MM-DD". Keep them as they are:
  // new Date("2026-10-09") means UTC midnight, which is still the previous
  // evening in Minnesota, so every listing used to appear and expire a day
  // early for the people the site is for.
  if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  const d = raw instanceof Date ? raw : new Date(raw)
  if (Number.isNaN(d.getTime())) return null
  return toLocalYMD(d)
}

function findDateFieldKey(fields, kind /* 'start' | 'end' */) {
  const entries = Object.keys(fields || {})
  const preferred = entries.find(k => {
    const kl = k.toLowerCase()
    if (!kl.includes(kind)) return false
    return /\bdate\b/i.test(k)
  })
  if (preferred) return preferred
  return entries.find(k => new RegExp(`\\b${kind}\\b`, 'i').test(k))
}

function extractStartEndYMD(fields) {
  const startKey = findDateFieldKey(fields, 'start')
  const endKey = findDateFieldKey(fields, 'end')
  const startDateYMD = parseAirtableDateToYMD(startKey ? fields[startKey] : null) || DATE_EPOCH_YMD
  const endDateYMD = parseAirtableDateToYMD(endKey ? fields[endKey] : null) || DATE_INFINITY_YMD
  return { startDateYMD, endDateYMD }
}

function getFieldValue(fields, candidateNames) {
  if (!fields) return ''
  for (const name of (candidateNames || [])) {
    if (name in fields) return fields[name]
  }
  const entries = Object.keys(fields)
  const norm = (s) => String(s || '').trim().toLowerCase()
  const wanted = new Set((candidateNames || []).map(norm).filter(Boolean))
  if (!wanted.size) return ''
  const key = entries.find(k => wanted.has(norm(k)))
  return key ? fields[key] : ''
}

function isActiveOnToday(activity, todayYMD) {
  const start = activity.startDateYMD || DATE_EPOCH_YMD
  const end = activity.endDateYMD || DATE_INFINITY_YMD
  if (start > end) return false
  // An event is listed from the moment it is entered until it is over: the
  // whole point of an upcoming event is that people see it ahead of time.
  if (isEventActivity(activity)) {
    const lastDay = activity.hasEndDate ? end : activity.hasStartDate ? start : DATE_INFINITY_YMD
    return todayYMD <= lastDay
  }
  return todayYMD >= start && todayYMD <= end
}

// ─────────────────────────────────────────────
// EVENTS
// A record tagged "Events" is a dated, one-time (or short-run) happening: a
// bowling afternoon, a symposium. Its date lives in Start Date / End Date
// and the Schedule field holds only the time ("1:30 to 3:30 PM"). The tag is
// matched exactly so a hypothetical "Special Events" type is not swept in.
// ─────────────────────────────────────────────
function isEventActivity(a) {
  const types = Array.isArray(a?.type) ? a.type : a?.type ? [a.type] : []
  return types.some(t => String(t).trim().toLowerCase() === 'events')
}

// True when a results list is filtered to Events and nothing else, which is
// when the list reads like a calendar (soonest first, "Upcoming events").
function isEventsOnlyFilter(types) {
  const list = (types || []).map(t => String(t).trim().toLowerCase()).filter(Boolean)
  return list.length > 0 && list.every(t => t === 'events')
}

// The "Browse all activities" link on an empty events list keeps the
// person's location (zip, or lat/lng/distance) and drops only the filters,
// the same as "Clear all filters" does.
function browseAllHref(params) {
  const keep = new URLSearchParams()
  if (params.get('zip')) keep.set('zip', params.get('zip'))
  else if (params.get('lat') && params.get('lng')) {
    keep.set('lat', params.get('lat'))
    keep.set('lng', params.get('lng'))
    if (params.get('distance')) keep.set('distance', params.get('distance'))
  }
  const qs = keep.toString()
  return `#/search${qs ? `?${qs}` : ''}`
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function ymdParts(ymd) {
  const [y, m, d] = String(ymd).split('-').map(Number)
  return { y, m, d, weekday: WEEKDAY_NAMES[new Date(y, m - 1, d).getDay()] }
}

// Spells out an event's date the way a person would say it. One day:
// "Friday, October 9". A range: "October 9 to 12", "October 30 to November 2",
// or, with longRange, "Friday, October 9 to Monday, October 12, 2026".
// End date only: "Through Sunday, October 12". The year is added when asked
// for, or whenever the date is not in the current year. "to" is used rather
// than a dash so screen readers and older eyes get the same sentence.
function formatEventDate(startYMD, endYMD, { withYear = false, longRange = false } = {}) {
  if (!startYMD && !endYMD) return ''
  const thisYear = new Date().getFullYear()
  const yearTail = (y) => (withYear || y !== thisYear ? `, ${y}` : '')
  const monthDay = (p) => `${MONTH_NAMES[p.m - 1]} ${p.d}`
  if (!startYMD) {
    const e = ymdParts(endYMD)
    return `Through ${e.weekday}, ${monthDay(e)}${yearTail(e.y)}`
  }
  const s = ymdParts(startYMD)
  if (!endYMD || endYMD === startYMD) {
    return `${s.weekday}, ${monthDay(s)}${yearTail(s.y)}`
  }
  const e = ymdParts(endYMD)
  if (longRange) {
    const startYear = s.y !== e.y ? `, ${s.y}` : ''
    const endYear = s.y !== e.y ? `, ${e.y}` : yearTail(e.y)
    return `${s.weekday}, ${monthDay(s)}${startYear} to ${e.weekday}, ${monthDay(e)}${endYear}`
  }
  if (s.y !== e.y) return `${monthDay(s)}, ${s.y} to ${monthDay(e)}, ${e.y}`
  if (s.m === e.m) return `${monthDay(s)} to ${e.d}${yearTail(e.y)}`
  return `${monthDay(s)} to ${monthDay(e)}${yearTail(e.y)}`
}

// For events the Schedule field should hold just the time. Older entries (and
// submitters) also type the weekday or the date in front of it; strip those
// and keep the rest only when it looks like a time of day. The site never
// invents AM or PM.
function extractEventTime(schedule) {
  let s = String(schedule || '').trim()
  s = s.replace(/^(mon|tues?|wed(nes)?|thu(rs?)?|fri|sat(ur)?|sun)(day)?s?\b\.?[,:\s-]*/i, '')
  s = s.replace(/^(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\b\.?\s*\d{1,2}(st|nd|rd|th)?(,?\s*\d{4})?[,:\s-]*/i, '')
  s = s.replace(/^[\s:,\-–—]+/, '').trim()
  if (!/\d{1,2}:\d{2}|\d{1,2}\s*(am|pm)\b|\bnoon\b/i.test(s)) return ''
  // "1:30-3:30" reads better, and is read aloud better, as "1:30 to 3:30".
  return s.replace(/(\d|[ap]m)\s*[-–—]\s*(\d|noon)/gi, '$1 to $2')
}

// "Today" on the day, "Happening now" on the later days of a multi-day event.
function eventDayPrefix(a, todayYMD) {
  const start = a.hasStartDate ? a.startDateYMD : null
  const end = a.hasEndDate ? a.endDateYMD : null
  if (start && todayYMD === start) return 'Today'
  if (!start && end && todayYMD === end) return 'Today'
  if (start && end && todayYMD > start && todayYMD <= end) return 'Happening now'
  return ''
}

function normalizeDisplayName(name) {
  let s = String(name || '')
  if (!s) return ''
  // Fix common misspelling seen in source data.
  s = s.replace(/Excerise\s*\(\s*Exercise\s*\)/gi, 'Exercise')
  s = s.replace(/Excerise/gi, 'Exercise')
  // Remove redundant "(Exercise)" and stray trailing parens.
  s = s.replace(/\(\s*Exercise\s*\)/gi, '')
  s = s.replace(/\s*\)+\s*$/, '')
  s = s.replace(/\s{2,}/g, ' ').trim()
  return s
}

function mapRecord(record) {
  const f = record.fields || {}
  const { startDateYMD, endDateYMD } = extractStartEndYMD(f)
  const typeRaw = f['Activity Type']
  const daysRaw = f['Days of Week']
  const intensityRaw = f['Intensity']
  return {
    id:               record.id,
    name:             normalizeDisplayName(f['Activity Name'] || ''),
    type:             Array.isArray(typeRaw) ? typeRaw : (typeRaw ? [typeRaw] : []),
    location:         f['Location']               || '',
    address:          f['Address']                || '',
    zip:              String(f['Activity Zip Code'] || ''),
    format:           f['Virtual/In-Person/Hybrid'] || 'In-Person',
    schedule:         String(f['Schedule'] || '').trim(),
    // Always display days Monday→Sunday regardless of the chip order stored in Airtable
    daysOfWeek:       (Array.isArray(daysRaw) ? daysRaw : String(daysRaw || '').split(/[,;]/))
                        .map(d => String(d).trim()).filter(Boolean)
                        .sort(compareByOrder(WEEKDAY_ORDER)).join(', '),
    timeOfDay:        f['Time of Day']            || '',
    intensity:        Array.isArray(intensityRaw) ? intensityRaw.join(', ') : (intensityRaw ? String(intensityRaw).trim() : ''),
    costDisplay:      f['Cost']                   || '',
    costCategory:     f['Cost Category']          || '',
    contact:          f['Program Contact']        || '',
    email:            f['Program Email Address']  || '',
    phone:            [f['Site Phone #'], f['Phone Info']].filter(Boolean).join('; '),
    registrationLink: f['Registration Link']      || '',
    howToAttend:      f['How to Attend']          || '',
    website:          f['Website']                || '',
    caregiverFriendly:f['Caregiver Friendly']     || '',
    description:      f['Description']            || '',
    additionalDetails: String(f['Additional Details'] || '').trim(),
    status:           f['Status']                 || 'Active',
    lat:              (() => { const v = f['Latitude']; const n = parseFloat(v); return v != null && !isNaN(n) ? n : null })(),
    lng:              (() => { const v = f['Longitude']; const n = parseFloat(v); return v != null && !isNaN(n) ? n : null })(),
    emoji:            f['Emoji']                   || '',
    startDateYMD,
    endDateYMD,
    hasStartDate:     startDateYMD !== DATE_EPOCH_YMD,
    hasEndDate:       endDateYMD !== DATE_INFINITY_YMD,
  }
}

async function fetchActivities(filters = {}) {
  const arr = (v) => (Array.isArray(v) ? v : v ? [v] : [])
  const params = new URLSearchParams()
  if (filters.q) params.set('q', String(filters.q).trim())
  arr(filters.type).forEach(t => params.append('type', t))
  arr(filters.intensity).forEach(i => params.append('intensity', i))
  arr(filters.cost).forEach(c => params.append('cost', c))
  arr(filters.format).forEach(f => params.append('format', f))
  arr(filters.daysOfWeek).forEach(d => params.append('daysOfWeek', d))
  // Distance filtering happens client-side below, but sending the searched
  // zip lets the server-side traffic log count where people search from.
  // Only well-formed 5-digit zips are sent; coordinates never are.
  const zipForLog = filters.zip ? String(filters.zip).trim() : ''
  if (/^\d{5}$/.test(zipForLog)) params.set('zip', zipForLog)

  const res = await fetch(`/api/activities?${params}`)
  if (!res.ok) throw new Error(`Airtable error: ${res.status}`)
  const { records } = await res.json()

  let activities = records.map(mapRecord)
  // Only show records whose date-range includes "today".
  const todayYMD = toLocalYMD(new Date())
  activities = activities.filter(a => isActiveOnToday(a, todayYMD))

  // For activities missing lat/lng, try to derive coordinates from their zip code
  activities = activities.map(a => {
    if (a.lat && a.lng) return a
    const actZip = normalizeZip(a.zip)
    if (actZip && MN_ZIP_COORDS[actZip]) {
      return { ...a, lat: MN_ZIP_COORDS[actZip][0], lng: MN_ZIP_COORDS[actZip][1] }
    }
    return a
  })

  const zipRaw = filters.zip ? String(filters.zip).trim() : ''
  const zipValid = /^\d{5}$/.test(zipRaw)
  let center = filters.coords || null
  if (!center && zipValid) center = await getZipCoords(zipRaw)

  if (center) {
    activities = activities
      .map(a => ({
        ...a,
        dist: a.lat && a.lng ? haversine(center[0], center[1], a.lat, a.lng) : null
      }))
      .sort((a, b) => {
        // Activities with distance sort first, then those without
        if (a.dist == null && b.dist == null) return 0
        if (a.dist == null) return 1
        if (b.dist == null) return -1
        return a.dist - b.dist
      })
  }

  const maxMiles = filters.maxDistance != null && Number(filters.maxDistance) > 0 ? Number(filters.maxDistance) : null
  if (maxMiles != null && center) {
    activities = activities.filter(a => {
      // Keep activities without coordinates (virtual, or missing data) — don't silently drop them
      if (!a.lat || !a.lng) return a.format === 'Virtual'
      const d = a.dist ?? haversine(center[0], center[1], a.lat, a.lng)
      return d <= maxMiles
    })
  }

  // Without a location to sort by distance, fall back to a stable A→Z order
  // instead of whatever order Airtable returns.
  if (!center) {
    activities.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
  }

  // An "Events only" list reads like a calendar: soonest first, undated last.
  // The sort is stable, so the distance or name order above breaks ties.
  if (isEventsOnlyFilter(arr(filters.type))) {
    const when = a => (a.hasStartDate ? a.startDateYMD : a.hasEndDate ? a.endDateYMD : DATE_INFINITY_YMD)
    activities.sort((a, b) => when(a).localeCompare(when(b)))
  }

  return activities
}

// The unfiltered catalog backs several screens (home categories, filter
// options, the activity count). Share one settled promise per session so
// navigating around doesn't refetch the same payload.
let catalogPromise = null
function fetchCatalog() {
  if (!catalogPromise) {
    catalogPromise = fetchActivities({}).catch(err => {
      catalogPromise = null // allow a retry after a failure
      throw err
    })
  }
  return catalogPromise
}

async function fetchActivityById(id) {
  const res = await fetch(`/api/activity/${encodeURIComponent(id)}`)
  if (!res.ok) throw new Error('Activity not found')
  const activity = mapRecord(await res.json())
  const todayYMD = toLocalYMD(new Date())
  if (isActiveOnToday(activity, todayYMD)) return activity
  // Outside its dates. Hand the page enough to explain itself: old flyer
  // links and search results for a finished event keep landing here, and a
  // class shared ahead of its first day should say so rather than claim it
  // was taken down. A record whose End Date is before its Start Date is a
  // data slip, not a finished event, so it gets the plain "not listed" page.
  const isEvent = isEventActivity(activity)
  const datesInOrder = activity.startDateYMD <= activity.endDateYMD
  return {
    ...activity,
    hidden: true,
    pastEvent: isEvent && datesInOrder,
    notYetStarted: !isEvent && datesInOrder && activity.hasStartDate && todayYMD < activity.startDateYMD,
  }
}


async function fetchFilterOptionsFromSchema() {
  try {
    const res = await fetch('/api/filter-options')
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

// Derive filter options from activity records (fallback when schema API not available)
function deriveFilterOptionsFromActivities(activities) {
  const out = { activityType: [], intensity: [], cost: [], format: [], daysOfWeek: [] }
  const typeSet = new Set(), intensitySet = new Set(), costSet = new Set(), formatSet = new Set(), daysSet = new Set()
  activities.forEach(a => {
    if (a.type) (Array.isArray(a.type) ? a.type : [a.type]).forEach(t => t && typeSet.add(String(t).trim()))
    // Split multi-select values so we only show atomic options (Light, Moderate, High), not "Light, Moderate, High"
    if (a.intensity) String(a.intensity).split(/[,;]/).map(s => s.trim()).filter(Boolean).forEach(v => intensitySet.add(v))
    if (a.costCategory) costSet.add(String(a.costCategory).trim())
    if (a.format) formatSet.add(String(a.format).trim())
    if (a.daysOfWeek) String(a.daysOfWeek).split(/[,;]/).map(s => s.trim()).filter(Boolean).forEach(d => daysSet.add(d))
  })
  out.activityType = [...typeSet].sort()
  out.intensity = [...intensitySet].sort()
  out.cost = [...costSet].sort()
  out.daysOfWeek = [...daysSet].sort(compareByOrder(WEEKDAY_ORDER))
  out.format = [...formatSet].sort()
  return out
}

// Distance in miles between two lat/lng points
function haversine(lat1, lon1, lat2, lon2) {
  const R = 3958.8
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLon = (lon2 - lon1) * Math.PI / 180
  const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180) * Math.cos(lat2*Math.PI/180) * Math.sin(dLon/2)**2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a))
}

// Normalize zip: trim and ensure 5 digits
function normalizeZip(zip) {
  const s = String(zip || '').trim()
  return /^\d{5}$/.test(s) ? s : ''
}

// One geocode call: user's zip → lat/lng. Uses local lookup table first, then
// external APIs as fallback for zips not in the table.
const zipCoordsCache = {}
async function getZipCoords(zip) {
  const z = normalizeZip(zip)
  if (!z) return null
  if (zipCoordsCache[z]) return zipCoordsCache[z]

  // Check local MN lookup table first (instant, no network call)
  if (MN_ZIP_COORDS[z]) {
    zipCoordsCache[z] = MN_ZIP_COORDS[z]
    return MN_ZIP_COORDS[z]
  }

  // Fallback: try Zippopotam.us
  try {
    const res = await fetch(`https://api.zippopotam.us/us/${z}`)
    if (res.ok) {
      const data = await res.json()
      const place = data.places?.[0]
      if (place) {
        const coords = [parseFloat(place.latitude), parseFloat(place.longitude)]
        zipCoordsCache[z] = coords
        return coords
      }
    }
  } catch (_) {}

  // Fallback: LocationIQ if key is set
  if (LOCATIONIQ_KEY) {
    try {
      const res = await fetch(
        `https://us1.locationiq.com/v1/search?key=${encodeURIComponent(LOCATIONIQ_KEY)}&q=${encodeURIComponent(z + ', USA')}&format=json&limit=1`
      )
      if (res.ok) {
        const data = await res.json()
        if (data?.[0]) {
          const coords = [parseFloat(data[0].lat), parseFloat(data[0].lon)]
          zipCoordsCache[z] = coords
          return coords
        }
      }
    } catch (_) {}
  }

  return null
}

function useUserLocation() {
  const [coords, setCoords] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const requestLocation = useCallback(() => {
    if (!navigator.geolocation) {
      setError('Geolocation not supported')
      return
    }
    setLoading(true)
    setError(null)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setCoords([pos.coords.latitude, pos.coords.longitude])
        setLoading(false)
      },
      (err) => {
        setError(err.code === 1 ? 'Location permission denied' : 'Could not get location')
        setLoading(false)
      },
      { timeout: 10000 }
    )
  }, [])
  return { coords, loading, error, requestLocation, clearError: () => setError(null) }
}

// ─────────────────────────────────────────────
// HASH ROUTER
// ─────────────────────────────────────────────
function useRoute() {
  const [hash, setHash] = useState(window.location.hash || '#/')
  useEffect(() => {
    const handler = () => setHash(window.location.hash || '#/')
    window.addEventListener('hashchange', handler)
    return () => window.removeEventListener('hashchange', handler)
  }, [])
  return hash
}

function navigate(path) {
  window.location.hash = path
}

function parseHash(hash) {
  const [path, qs] = hash.replace('#', '').split('?')
  const params = new URLSearchParams(qs || '')
  return { path: path || '/', params }
}

// ─────────────────────────────────────────────
// ICONS (inline SVG — no dependency)
// ─────────────────────────────────────────────
// WCAG: screen reader indicator for links that open in a new tab
const ExtLink = () => <span className="sr-only"> (opens in new tab)</span>

function ensureHttpUrl(raw) {
  const value = String(raw || '').trim()
  if (!value) return ''
  if (/^(https?:\/\/|mailto:|tel:)/i.test(value)) return value
  return `https://${value}`
}

function isLikelyUrl(value) {
  const s = String(value || '').trim()
  if (!s) return false
  return /^https?:\/\//i.test(s) || /^www\./i.test(s) || /\.[a-z]{2,}(?:\/|$)/i.test(s)
}

function renderInstructionTextWithLinks(text) {
  const raw = String(text || '').trim()
  if (!raw) return null

  const markdownLinkRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi
  const plainUrlRe = /(https?:\/\/[^\s]+|www\.[^\s]+)/gi
  const lines = raw.split(/\r?\n/)

  const renderLine = (line, keyPrefix) => {
    const nodes = []
    let idx = 0
    let m
    markdownLinkRe.lastIndex = 0
    while ((m = markdownLinkRe.exec(line)) !== null) {
      if (m.index > idx) nodes.push(line.slice(idx, m.index))
      const href = ensureHttpUrl(m[2])
      nodes.push(
        <a key={`${keyPrefix}-md-${m.index}`} href={href} target="_blank" rel="noopener noreferrer">
          {m[1]}<ExtLink />
        </a>
      )
      idx = m.index + m[0].length
    }
    const afterMarkdown = line.slice(idx)
    if (!afterMarkdown) return nodes

    let urlIdx = 0
    let um
    plainUrlRe.lastIndex = 0
    while ((um = plainUrlRe.exec(afterMarkdown)) !== null) {
      if (um.index > urlIdx) nodes.push(afterMarkdown.slice(urlIdx, um.index))
      const href = ensureHttpUrl(um[0])
      nodes.push(
        <a key={`${keyPrefix}-url-${um.index}`} href={href} target="_blank" rel="noopener noreferrer">
          {um[0]}<ExtLink />
        </a>
      )
      urlIdx = um.index + um[0].length
    }
    if (urlIdx < afterMarkdown.length) nodes.push(afterMarkdown.slice(urlIdx))
    return nodes
  }

  return lines.map((line, i) => (
    <p key={`attend-line-${i}`} className="attend-line">
      {renderLine(line, `attend-${i}`)}
    </p>
  ))
}

// ─────────────────────────────────────────────
// Detail-page helpers
// ─────────────────────────────────────────────

// Split possibly-multi-number phone text ("651-698-0751; 651-448-2545")
// into a deduped list of {display, href} entries. Strings without at least
// 7 digits are discarded as non-phones.
function splitPhones(raw) {
  const parts = String(raw || '')
    .split(/[;,|/]+|(?:\s{2,})/)
    .map(s => s.trim())
    .filter(Boolean)
  const seen = new Set()
  const out = []
  for (const part of parts) {
    const digits = part.replace(/\D+/g, '')
    if (digits.length < 7) continue
    const key = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits
    if (seen.has(key)) continue
    seen.add(key)
    const tel = digits.length === 10 ? `+1${digits}` : (digits.startsWith('1') ? `+${digits}` : digits)
    out.push({ display: part, href: `tel:${tel}` })
  }
  return out
}

// Parse messy schedule text like "Tuesdays: 10-11 AM;6-7 PM ;Thursdays: 10-11"
// into [{day:'Tuesday', times:['10-11 AM','6-7 PM']}, ...]. Returns null if
// no day names found — caller should fall back to displaying raw text.
const DAY_NAME_MAP = {
  mon: 'Monday', monday: 'Monday',
  tue: 'Tuesday', tues: 'Tuesday', tuesday: 'Tuesday',
  wed: 'Wednesday', wednesday: 'Wednesday',
  thu: 'Thursday', thur: 'Thursday', thurs: 'Thursday', thursday: 'Thursday',
  fri: 'Friday', friday: 'Friday',
  sat: 'Saturday', saturday: 'Saturday',
  sun: 'Sunday', sunday: 'Sunday',
}
function parseSchedule(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  // Bail on non-weekly patterns ("1st and 3rd Tuesdays every month",
  // "Third Thursday of odd months", "2nd Friday of the month",
  // "every other Wednesday", "biweekly").
  // The day-grid view assumes a weekly recurrence — for monthly or
  // alternating schedules we let the caller fall back to showing the
  // raw text intact, which preserves the full intent.
  if (
    /\b(1st|2nd|3rd|4th|5th)\b/i.test(text) ||
    /\b(first|second|third|fourth|fifth|last)\b/i.test(text) ||
    /\b(biweekly|bi-weekly|month(s|ly)?)\b/i.test(text) ||
    /\bevery other\b/i.test(text)
  ) return null
  const dayRe = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tues|thurs|thur|mon|tue|wed|thu|fri|sat|sun)s?\b/gi
  const matches = []
  let m
  while ((m = dayRe.exec(text)) !== null) {
    matches.push({ stem: m[1].toLowerCase(), index: m.index, len: m[0].length })
  }
  if (matches.length === 0) return null
  const groups = []
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index + matches[i].len
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length
    const chunk = text.slice(start, end).replace(/^[\s:,&\-–—]+|[\s:,&\-–—]+$/g, '')
    const times = chunk
      .split(/[;,]+/)
      .map(s => s.trim())
      .filter(s => s && /\d/.test(s))
    groups.push({ day: DAY_NAME_MAP[matches[i].stem] || matches[i].stem, times })
  }
  // Merge consecutive entries for the same day
  const merged = []
  for (const g of groups) {
    const last = merged[merged.length - 1]
    if (last && last.day === g.day) last.times.push(...g.times)
    else merged.push({ day: g.day, times: [...g.times] })
  }
  // Backfill empty time slots from the next group (handles "Mon, Wed, Fri: 9AM")
  for (let i = merged.length - 2; i >= 0; i--) {
    if (merged[i].times.length === 0) {
      for (let j = i + 1; j < merged.length; j++) {
        if (merged[j].times.length > 0) {
          merged[i].times = [...merged[j].times]
          break
        }
      }
    }
  }
  return merged
}

// "https://www.example.com/some/path?x=1" → "example.com"
function getDisplayDomain(url) {
  try {
    const u = new URL(String(url || '').startsWith('http') ? url : `https://${url}`)
    return u.hostname.replace(/^www\./, '')
  } catch {
    return String(url || '')
  }
}

// Returns a safe https URL or null. Prevents javascript: and other unsafe
// schemes, and rejects URLs with embedded credentials: a bare email like
// "person@example.com" would otherwise parse as user "person" on host
// "example.com" and produce a link to the wrong place entirely.
function safeHttpUrl(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  try {
    const u = new URL(s.startsWith('http') ? s : `https://${s}`)
    if (u.username || u.password) return null
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : null
  } catch {
    return null
  }
}

const Icon = {
  search: () => (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.35-4.35" />
    </svg>
  ),
  pin: () => (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  ),
  clock: () => (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </svg>
  ),
  calendar: () => (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <line x1="8" y1="3" x2="8" y2="7" />
      <line x1="16" y1="3" x2="16" y2="7" />
      <line x1="3" y1="10" x2="21" y2="10" />
    </svg>
  ),
  dollar: () => (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <line x1="12" y1="2" x2="12" y2="22" />
      <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
    </svg>
  ),
  bolt: () => (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
    </svg>
  ),
  back: () => (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="m12 19-7-7 7-7" />
      <path d="M19 12H5" />
    </svg>
  ),
  phone: () => (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07A19.5 19.5 0 0 1 4.87 12.26 19.79 19.79 0 0 1 1.81 3.67 2 2 0 0 1 3.78 1.5h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.77-1.77a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
    </svg>
  ),
  mail: () => (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect width="20" height="16" x="2" y="4" rx="2" />
      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
    </svg>
  ),
  link: () => (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  ),
  location: () => (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  ),
  pause: () => (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="currentColor"
      stroke="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="6" y="4" width="4" height="16" rx="1" />
      <rect x="14" y="4" width="4" height="16" rx="1" />
    </svg>
  ),
  play: () => (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="currentColor"
      stroke="none"
      aria-hidden="true"
      focusable="false"
    >
      <polygon points="6 3 20 12 6 21 6 3" />
    </svg>
  ),
  share: () => (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
      <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
    </svg>
  ),
  printer: () => (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <polyline points="6 9 6 2 18 2 18 9" />
      <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
      <rect x="6" y="14" width="12" height="8" />
    </svg>
  ),
  flag: () => (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z" />
      <line x1="4" y1="22" x2="4" y2="15" />
    </svg>
  ),
}

function ScrollToTop() {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const onScroll = () => setVisible(window.scrollY > 400)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])
  return (
    <button
      className={`scroll-top ${visible ? 'visible' : ''}`}
      onClick={() => window.scrollTo({
        top: 0,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      })}
      aria-label="Scroll to top"
      tabIndex={visible ? 0 : -1}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>
    </button>
  )
}

// ─────────────────────────────────────────────
// NAV
// ─────────────────────────────────────────────
function Nav({ onBackToTop }) {
  // Use anchor tags (semantically correct for navigation) and mark the active
  // page with aria-current="page" so screen readers announce "you are here".
  const hash = useRoute()
  const { path } = parseHash(hash)
  const onHome = path === '/' || path === ''
  const onSearch = path === '/search'
  const onSubmit = path === '/submit'
  return (
    <nav aria-label="Main site navigation">
      <div className="nav-inner">
        <a
          href="#/"
          className="nav-logo"
          aria-label="MN Parkinson's Connect home"
          aria-current={onHome ? 'page' : undefined}
          onClick={onHome ? onBackToTop : undefined}
        >
          <img src="/mnpc-logo.svg" width="180" height="63" alt="MN Parkinson’s Connect" />
        </a>
        <div className="nav-links">
          <a
            href="#/submit"
            className="btn btn-outline nav-cta"
            aria-current={onSubmit ? 'page' : undefined}
          >
            Submit an activity
          </a>
          <a
            href="#/search"
            className="btn btn-outline nav-cta"
            aria-current={onSearch ? 'page' : undefined}
          >
            Find activities near you
          </a>
        </div>
      </div>
    </nav>
  )
}

// Shared footer — one copy for every page.
function SiteFooter() {
  return (
    <footer>
      <strong>MN Parkinson's Connect</strong> — Made for us. By us.<br />
      {/* TODO: add a real contact email here when one is set up */}
      <span className="footer-line">
        Know of an activity we're missing? <a href="#/submit">Submit an activity</a>.
      </span>
      <span className="footer-line">
        Powered by <a href="https://technextdoormn.com" target="_blank" rel="noopener noreferrer">Tech Next Door MN<ExtLink /></a>
      </span>
    </footer>
  )
}

// ─────────────────────────────────────────────
// HOME PAGE
// ─────────────────────────────────────────────

// Ambient hero video. Mounting waits for the window 'load' event so the
// ~8 MB file never competes with fonts, scripts, or activity data — the
// tulip poster shows until then. Skipped entirely for visitors with
// data-saver enabled (the caller already skips it for reduced motion).
function HeroVideo() {
  const [ready, setReady] = useState(() => document.readyState === 'complete')
  const [paused, setPaused] = useState(true)
  const [failed, setFailed] = useState(false)
  const videoRef = useRef(null)

  useEffect(() => {
    if (ready) return
    const onLoad = () => setReady(true)
    window.addEventListener('load', onLoad)
    if (document.readyState === 'complete') setReady(true)
    return () => window.removeEventListener('load', onLoad)
  }, [ready])

  if (!ready || failed || navigator.connection?.saveData) return null

  const toggle = () => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) v.play().catch(() => setPaused(true))
    else v.pause()
  }

  return (
    <>
      <div className="hero-video" aria-hidden="true">
        <video
          ref={videoRef}
          src="/serene.mp4"
          autoPlay
          muted
          loop
          playsInline
          disablePictureInPicture
          onPlay={() => setPaused(false)}
          onPause={() => setPaused(true)}
          onError={() => setFailed(true)}
          onCanPlay={e => e.currentTarget.classList.add('can-play')}
        />
      </div>
      {/* WCAG 2.2.2 — auto-playing motion needs a visible way to stop it */}
      <button
        type="button"
        className="hero-video-toggle"
        onClick={toggle}
        aria-label={paused ? 'Play background video' : 'Pause background video'}
      >
        {paused ? <Icon.play /> : <Icon.pause />}
      </button>
    </>
  )
}

// Use the same visible listings as the category total. Leave the number
// out until we have data, and never round up to the next ten.
function activityWays(count) {
  if (!count) return 'ways'
  if (count === 1) return '1 way'
  return count < 10 ? `${count} ways` : `${Math.floor(count / 10) * 10}+ ways`
}

function Home({ onBackToTop }) {
  const [zip, setZip] = useState('')
  const [zipError, setZipError] = useState(false)
  const [types, setTypes] = useState([])
  const [typeEmojis, setTypeEmojis] = useState({})
  const [activityCount, setActivityCount] = useState(null)
  const [catalogError, setCatalogError] = useState(false)
  const { coords: userCoords, loading: locLoading, error: locError, requestLocation, clearError } = useUserLocation()
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  )
  const categoriesHeadingRef = useRef(null)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const handleChange = () => setPrefersReducedMotion(media.matches)
    handleChange()
    media.addEventListener('change', handleChange)
    return () => media.removeEventListener('change', handleChange)
  }, [])

  useEffect(() => {
    if (!userCoords) return
    const p = new URLSearchParams()
    p.set('lat', String(userCoords[0]))
    p.set('lng', String(userCoords[1]))
    p.set('distance', '50')
    navigate(`#/search?${p.toString()}`)
  }, [userCoords])

  const loadCatalog = useCallback(() => {
    setCatalogError(false)
    fetchCatalog().then(acts => {
      const seen = new Set()
      const emojis = {}
      acts.forEach(a => {
        if (!a.type) return
        const list = Array.isArray(a.type) ? a.type : [a.type]
        list.forEach(t => {
          if (!t) return
          const name = String(t).trim()
          seen.add(name)
          // First non-empty Airtable emoji wins for each type
          if (a.emoji && !emojis[name]) emojis[name] = a.emoji
        })
      })
      setTypes(unionActivityTypes([...seen]))
      setTypeEmojis(emojis)
      setActivityCount(acts.length)
    }).catch(() => setCatalogError(true))
  }, [])

  useEffect(loadCatalog, [loadCatalog])

  const handleSearch = (e) => {
    e.preventDefault()
    const p = new URLSearchParams()
    if (userCoords) {
      p.set('lat', String(userCoords[0]))
      p.set('lng', String(userCoords[1]))
      p.set('distance', '50')
    } else {
      const zipValid = normalizeZip(zip)
      if (zipValid) p.set('zip', zipValid)
    }
    navigate(`#/search?${p.toString()}`)
  }

  // The hero's "Browse by category" cue. A plain in-page anchor is out (the
  // hash is the router), so scroll by hand: land the section just under the
  // sticky nav, whatever height the nav has on this screen, and hand focus to
  // the heading so keyboard and screen-reader users carry on from there.
  const scrollToCategories = () => {
    const heading = categoriesHeadingRef.current
    if (!heading) return
    const section = heading.closest('section') || heading
    const nav = document.querySelector('nav')
    const navHeight = nav && getComputedStyle(nav).position === 'sticky' ? nav.offsetHeight : 0
    const top = section.getBoundingClientRect().top + window.scrollY - navHeight
    heading.focus({ preventScroll: true })
    window.scrollTo({ top, behavior: prefersReducedMotion ? 'auto' : 'smooth' })
  }

  return (
    <div>
      <section className="hero">
        {!prefersReducedMotion && <HeroVideo />}
        <div className="hero-overlay" aria-hidden="true" />
        <div className="hero-content">
          <div className="hero-eyebrow">MADE FOR US. BY US.</div>
          <h1>Keep going. <em>Keep growing.</em></h1>
          <p>Discover {activityWays(activityCount)} to move, connect, and find support within Minnesota’s Parkinson’s community.</p>

          <form className="search-box" role="search" onSubmit={handleSearch}>
            <label className="zip-field" htmlFor="home-zip">
              ZIP Code
              <input
                id="home-zip"
                type="text"
                inputMode="numeric"
                pattern="\d{5}"
                placeholder="e.g. 55401"
                autoComplete="postal-code"
                value={zip}
                aria-invalid={zipError}
                aria-describedby={zipError ? 'home-zip-error' : undefined}
                onInvalid={e => {
                  e.preventDefault()
                  setZipError(true)
                  e.currentTarget.focus()
                }}
                onChange={e => {
                  setZip(e.target.value)
                  setZipError(false)
                  clearError()
                }}
                maxLength={5}
              />
            </label>
            <button
              type="button"
              onClick={() => {
                setZipError(false)
                requestLocation()
              }}
              disabled={locLoading}
              className="btn-loc"
              aria-describedby={locError && !zipError ? 'home-loc-error' : undefined}
            >
              <span className="btn-loc-icon" aria-hidden="true">{locLoading ? <span className="btn-loc-spinner" /> : <Icon.location />}</span>
              {locLoading ? 'Locating…' : 'Use My Location'}
            </button>
            {zipError ? (
              <span id="home-zip-error" className="loc-error" role="alert">
                Enter a five-digit ZIP code or leave it blank to see all activities.
              </span>
            ) : locError && (
              <span id="home-loc-error" className="loc-error" role="alert">
                {locError}. Try entering a ZIP code instead.
              </span>
            )}
            <button type="submit" className="btn btn-primary">
              LET'S GO!<span className="sr-only"> Find activities</span>
            </button>
          </form>

          {/* Scroll cue: the other way in, and a sign that the page goes on below the hero */}
          <button type="button" className="hero-scroll" onClick={scrollToCategories}>
            <span className="hero-scroll-label">Or browse by category</span>
            <span className="hero-scroll-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" focusable="false"><path d="m6 9 6 6 6-6" /></svg>
            </span>
          </button>
        </div>
      </section>

      <section className="categories container" aria-labelledby="browse-heading">
        <h2 id="browse-heading" ref={categoriesHeadingRef} tabIndex={-1}>Browse by Category</h2>
        {activityCount > 0 && (
          <p className="categories-sub">{activityCount} {activityCount === 1 ? 'activity' : 'activities'} across Minnesota</p>
        )}
        {catalogError ? (
          <div className="state-msg state-msg-error" role="alert">
            <p>We couldn’t load the activity list.</p>
            <button type="button" className="btn btn-primary" onClick={loadCatalog}>Try again</button>
          </div>
        ) : activityCount === null ? (
          <div className="state-msg" role="status"><div className="spinner" aria-hidden="true" /><p>Loading categories…</p></div>
        ) : types.length > 0 ? (
          <div className="cat-grid">
            {types.map(type => (
              <button
                type="button"
                key={type}
                className="cat-card"
                aria-label={type.trim().toLowerCase() === 'events' ? 'See upcoming events' : `Find ${type} activities`}
                onClick={() => navigate(`#/search?type=${encodeURIComponent(type)}`)}
              >
                <span className="cat-card-icon" aria-hidden="true">
                  {typeEmojis[type] || <CategoryIcon name={type} />}
                </span>
                <span>{type}</span>
              </button>
            ))}
          </div>
        ) : (
          <p className="state-msg" role="status">No categories are available right now.</p>
        )}
        {types.length > 0 && (
          <button type="button" className="back-to-top" onClick={onBackToTop}>
            Back to top
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 20V4m-7 7 7-7 7 7" />
            </svg>
          </button>
        )}
      </section>

      <SiteFooter />
    </div>
  )
}

// ─────────────────────────────────────────────
// SEARCH RESULTS PAGE
// ─────────────────────────────────────────────
const DISTANCE_MIN = 5
const DISTANCE_MAX = 100
const DISTANCE_DEFAULT = 50
const DISTANCE_QUICK = [5, 10, 25, 50, 100] // quick-select buttons

function paramToArray(val) {
  if (!val || typeof val !== 'string') return []
  return val.split(',').map(s => s.trim()).filter(Boolean)
}

const EMPTY_FILTER_OPTIONS = { activityType: [], intensity: [], cost: [], format: [], daysOfWeek: [] }

// Default options so sidebar always shows full lists even when initial results are filtered (e.g. from home page by activity type)
const DEFAULT_FILTER_OPTIONS = {
  activityType: ['Boxing', 'Yoga', 'Support Group', 'Events'],
  intensity: ['High', 'Moderate', 'Light'],
  cost: ['Free', 'Fee', 'Free Trial'],
  format: ['In-Person', 'Virtual'],
  daysOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
}
const WEEKDAY_ORDER = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

function unionValues(...lists) {
  return [...new Set(lists.flat().filter(Boolean).map(s => String(s).trim()).filter(Boolean))]
}

function unionSortedStrings(...lists) {
  return unionValues(...lists).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
}

// Comparator: items in `order` first (by position, case-insensitive), unknown values after, alphabetical
function compareByOrder(order) {
  return (a, b) => {
    const i = order.findIndex(x => x.toLowerCase() === a.toLowerCase())
    const j = order.findIndex(x => x.toLowerCase() === b.toLowerCase())
    if (i === -1 && j === -1) return a.localeCompare(b)
    if (i === -1) return 1
    if (j === -1) return -1
    return i - j
  }
}

// Options excluded everywhere (sidebar, home grid, URL params) by site-owner request,
// so they stay gone even if the values reappear in Airtable data or on old bookmarked links.
const HIDDEN_ACTIVITY_TYPES = new Set(['exercise'])
const HIDDEN_INTENSITIES = new Set(['heavy'])
const INTENSITY_ORDER = ['High', 'Moderate', 'Light']

function withoutHidden(list, hidden) {
  return list.filter(o => !hidden.has(String(o).toLowerCase()))
}

// Events sits first (it is a calendar, not a kind of activity); the rest A to Z.
function unionActivityTypes(...lists) {
  const isEvents = s => String(s).trim().toLowerCase() === 'events'
  return withoutHidden(unionValues(...lists), HIDDEN_ACTIVITY_TYPES).sort((a, b) => {
    if (isEvents(a) !== isEvents(b)) return isEvents(a) ? -1 : 1
    return a.localeCompare(b, undefined, { sensitivity: 'base' })
  })
}

// Intensity shows in fixed effort order (High → Moderate → Light), unknown values last
function unionIntensities(...lists) {
  return withoutHidden(unionValues(...lists), HIDDEN_INTENSITIES).sort(compareByOrder(INTENSITY_ORDER))
}

function unionDaysOfWeek(...lists) {
  return unionValues(...lists).sort(compareByOrder(WEEKDAY_ORDER))
}

function toggleMulti(arr, item) {
  if (arr.includes(item)) return arr.filter(x => x !== item)
  return [...arr, item]
}

/** Checkbox filter group; shows `initialVisible` options then "View more" for the rest (selected values outside the first chunk stay visible). */
function FilterGroupMulti({ title, options, value, onChange, initialVisible = 6 }) {
  const [expanded, setExpanded] = useState(false)

  const displayedOptions = useMemo(() => {
    if (!options?.length) return []
    if (expanded || options.length <= initialVisible) return options
    const head = new Set(options.slice(0, initialVisible))
    const extraSelected = value.filter(v => options.includes(v) && !head.has(v))
    const show = new Set([...head, ...extraSelected])
    return options.filter(o => show.has(o))
  }, [options, value, expanded, initialVisible])

  const hiddenCount = useMemo(() => {
    if (expanded || !options?.length) return 0
    return options.filter(o => !displayedOptions.includes(o)).length
  }, [options, displayedOptions, expanded])

  return (
    <fieldset className="filter-group">
      <legend className="filter-title">{title}</legend>
      {displayedOptions.map(opt => (
        <label key={opt} className="filter-option">
          <input
            type="checkbox"
            checked={value.includes(opt)}
            onChange={() => onChange(toggleMulti(value, opt))}
          />
          {opt}
        </label>
      ))}
      {!expanded && hiddenCount > 0 && (
        <button
          type="button"
          className="filter-view-more"
          onClick={() => setExpanded(true)}
        >
          View more ({hiddenCount})
        </button>
      )}
      {expanded && options.length > initialVisible && (
        <button
          type="button"
          className="filter-view-more"
          onClick={() => setExpanded(false)}
        >
          Show less
        </button>
      )}
    </fieldset>
  )
}

function SearchResults({ params }) {
  const [activities, setActivities] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [filterOptions, setFilterOptions] = useState(EMPTY_FILTER_OPTIONS)
  const [showFilters, setShowFilters] = useState(false)
  const { coords: userCoords, loading: locLoading, error: locError, requestLocation, clearError } = useUserLocation()

  // filter state (multi-select as arrays)
  const [q, setQ] = useState(params.get('q') || '')
  const [zip, setZip] = useState((params.get('zip') || '').trim())
  // Hidden values are scrubbed so stale bookmarked URLs (?type=Exercise, ?intensity=Heavy)
  // can't apply a filter the sidebar no longer offers a checkbox for
  const [selType, setSelType] = useState(withoutHidden(paramToArray(params.get('type')), HIDDEN_ACTIVITY_TYPES))
  const [selIntensity, setSelIntensity] = useState(withoutHidden(paramToArray(params.get('intensity')), HIDDEN_INTENSITIES))
  const [selCost, setSelCost] = useState(paramToArray(params.get('cost')))
  const [selFormat, setSelFormat] = useState(paramToArray(params.get('format')))
  const [selDays, setSelDays] = useState(paramToArray(params.get('days')))
  const [maxDistance, setMaxDistance] = useState(() => {
    const d = params.get('distance')
    const n = Number(d)
    if (d != null && !isNaN(n) && n >= DISTANCE_MIN && n <= DISTANCE_MAX) return n
    return (params.get('zip') || params.get('lat')) ? DISTANCE_DEFAULT : null
  })

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const typeParam = params.get('type')
      const intensityParam = params.get('intensity')
      const costParam = params.get('cost')
      const formatParam = params.get('format')
      const daysParam = params.get('days')
      const zipParam = normalizeZip(params.get('zip')) || undefined
      const latP = params.get('lat')
      const lngP = params.get('lng')
      const coords = (latP != null && lngP != null) ? (() => {
        const a = parseFloat(latP)
        const b = parseFloat(lngP)
        return (!isNaN(a) && !isNaN(b)) ? [a, b] : null
      })() : null
      const hasLocation = zipParam || coords
      const data = await fetchActivities({
        q: params.get('q') || undefined,
        zip: zipParam,
        coords: coords || undefined,
        type: typeParam ? withoutHidden(paramToArray(typeParam), HIDDEN_ACTIVITY_TYPES) : undefined,
        intensity: intensityParam ? withoutHidden(paramToArray(intensityParam), HIDDEN_INTENSITIES) : undefined,
        cost: costParam ? paramToArray(costParam) : undefined,
        format: formatParam ? paramToArray(formatParam) : undefined,
        daysOfWeek: daysParam ? paramToArray(daysParam) : undefined,
        maxDistance: params.get('distance') ? Number(params.get('distance')) : (hasLocation ? DISTANCE_DEFAULT : undefined),
      })
      setActivities(data)
    } catch(e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [params.toString()])

  useEffect(() => { load() }, [load])

  // Full catalog (ignores URL filters) so filter checklists always list every activity type / option,
  // not only values present in the current filtered result set.
  useEffect(() => {
    let cancelled = false
    fetchCatalog()
      .then(acts => {
        if (cancelled) return
        const derived = deriveFilterOptionsFromActivities(acts)
        setFilterOptions(prev => ({
          activityType: unionActivityTypes(derived.activityType, prev.activityType, DEFAULT_FILTER_OPTIONS.activityType),
          intensity: unionIntensities(derived.intensity, prev.intensity, DEFAULT_FILTER_OPTIONS.intensity),
          cost: unionSortedStrings(derived.cost, prev.cost, DEFAULT_FILTER_OPTIONS.cost),
          format: unionSortedStrings(derived.format, prev.format, DEFAULT_FILTER_OPTIONS.format),
          daysOfWeek: unionDaysOfWeek(derived.daysOfWeek, prev.daysOfWeek, DEFAULT_FILTER_OPTIONS.daysOfWeek),
        }))
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  // Fetch filter options from Airtable schema once on mount (PAT may need schema.bases:read scope).
  // Union with record-derived lists so select fields stay complete.
  useEffect(() => {
    fetchFilterOptionsFromSchema().then(opts => {
      if (!opts) return
      setFilterOptions(prev => ({
        activityType: unionActivityTypes(opts.activityType, prev.activityType),
        intensity: unionIntensities(opts.intensity, prev.intensity),
        cost: unionSortedStrings(opts.cost, prev.cost),
        format: unionSortedStrings(opts.format, prev.format),
        daysOfWeek: unionDaysOfWeek(opts.daysOfWeek, prev.daysOfWeek),
      }))
    })
  }, [])

  // Sync local filter state from URL when params change (e.g. after Apply or shared link)
  useEffect(() => {
    setQ(params.get('q') || '')
    setZip((params.get('zip') || '').trim())
    setSelType(withoutHidden(paramToArray(params.get('type')), HIDDEN_ACTIVITY_TYPES))
    setSelIntensity(withoutHidden(paramToArray(params.get('intensity')), HIDDEN_INTENSITIES))
    setSelCost(paramToArray(params.get('cost')))
    setSelFormat(paramToArray(params.get('format')))
    setSelDays(paramToArray(params.get('days')))
    const d = params.get('distance')
    const n = Number(d)
    const hasLocation = params.get('zip') || params.get('lat')
    setMaxDistance(hasLocation ? (d != null && !isNaN(n) && n >= DISTANCE_MIN && n <= DISTANCE_MAX ? n : DISTANCE_DEFAULT) : null)
  }, [params.toString()])

  const handleZipChange = (event) => {
    clearError()
    setZip(event.target.value)
  }

  const applyFilters = (closePanel = true, newCoords = null) => {
    const p = new URLSearchParams()
    const zipTrimmed = (zip && String(zip).trim()) || ''
    const zipValid = normalizeZip(zipTrimmed)
    // Don't let the debounced URL update erase a ZIP while it is being typed.
    if (zipTrimmed && !zipValid && !newCoords) {
      if (closePanel) document.getElementById(showFilters ? 'filter-zip' : 'search-zip')?.reportValidity()
      return
    }
    const qTrimmed = (q && String(q).trim()) || ''
    if (qTrimmed) p.set('q', qTrimmed)
    // The latest explicit choice replaces the other location. Both the
    // results and their heading then read the same location from the URL.
    const urlLat = params.get('lat')
    const urlLng = params.get('lng')
    if (newCoords) {
      p.set('lat', String(newCoords[0]))
      p.set('lng', String(newCoords[1]))
      p.set('distance', String(maxDistance ?? DISTANCE_DEFAULT))
    } else if (zipValid) {
      p.set('zip', zipValid)
      if (maxDistance != null) p.set('distance', String(maxDistance))
    } else if (urlLat && urlLng) {
      p.set('lat', urlLat)
      p.set('lng', urlLng)
      p.set('distance', String(maxDistance ?? DISTANCE_DEFAULT))
    }
    if (selType.length) p.set('type', selType.join(','))
    if (selIntensity.length) p.set('intensity', selIntensity.join(','))
    if (selCost.length) p.set('cost', selCost.join(','))
    if (selFormat.length) p.set('format', selFormat.join(','))
    if (selDays.length) p.set('days', selDays.join(','))
    // No-op guard: the URL→state sync effect creates fresh array references,
    // which trips the auto-apply effects on mount. If rebuilding produces the
    // current URL, skip navigating so we don't clobber params (and avoid
    // redundant history entries / reload loops).
    const next = p.toString()
    if (next === params.toString()) {
      if (closePanel) setShowFilters(false)
      return
    }
    navigate(`#/search?${next}`)
    if (closePanel) setShowFilters(false)
  }

  useEffect(() => {
    if (userCoords) applyFilters(false, userCoords)
  }, [userCoords])

  // Auto-apply when checkbox filters change (results update immediately)
  const didMountFilters = useRef(false)
  useEffect(() => {
    if (!didMountFilters.current) {
      didMountFilters.current = true
      return
    }
    applyFilters(false)
  }, [selType, selIntensity, selCost, selFormat, selDays])

  // Auto-apply distance changes with debounce so slider dragging isn't disrupted
  const didMountDistance = useRef(false)
  const distanceDebounceRef = useRef(null)
  useEffect(() => {
    if (!didMountDistance.current) {
      didMountDistance.current = true
      return
    }
    if (distanceDebounceRef.current) clearTimeout(distanceDebounceRef.current)
    distanceDebounceRef.current = setTimeout(() => {
      applyFilters(false)
      distanceDebounceRef.current = null
    }, 400)
    return () => {
      if (distanceDebounceRef.current) clearTimeout(distanceDebounceRef.current)
    }
  }, [maxDistance])

  // Auto-apply when keyword search or zip change (debounced so we don't navigate on every keystroke).
  // Scroll containment for the sidebar is handled by `overscroll-behavior` in CSS.
  const didMountSearch = useRef(false)
  const debounceRef = useRef(null)
  useEffect(() => {
    if (!didMountSearch.current) {
      didMountSearch.current = true
      return
    }
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => {
      applyFilters(false)
      debounceRef.current = null
    }, 400)
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [zip, q])

  const clearFilters = () => {
    setSelType([]); setSelIntensity([]); setSelCost([])
    setSelFormat([]); setSelDays([]); setZip(params.get('zip') || ''); setQ('')
    setMaxDistance((params.get('zip') || params.get('lat')) ? DISTANCE_DEFAULT : null)
    const keep = new URLSearchParams()
    if (params.get('zip')) keep.set('zip', params.get('zip'))
    else if (params.get('lat') && params.get('lng')) {
      keep.set('lat', params.get('lat'))
      keep.set('lng', params.get('lng'))
      keep.set('distance', params.get('distance') || String(DISTANCE_DEFAULT))
    }
    navigate('#/search' + (keep.toString() ? `?${keep.toString()}` : ''))
  }

  const activeFilterCount = selType.length + selIntensity.length + selCost.length + selFormat.length + selDays.length

  // Build list of active filter chips for display above results
  const activeChips = [
    ...selType.map(v => ({ label: v, remove: () => setSelType(selType.filter(x => x !== v)) })),
    ...selIntensity.map(v => ({ label: v, remove: () => setSelIntensity(selIntensity.filter(x => x !== v)) })),
    ...selCost.map(v => ({ label: v, remove: () => setSelCost(selCost.filter(x => x !== v)) })),
    ...selFormat.map(v => ({ label: v, remove: () => setSelFormat(selFormat.filter(x => x !== v)) })),
    ...selDays.map(v => ({ label: v, remove: () => setSelDays(selDays.filter(x => x !== v)) })),
  ]

  return (
    <div>
      <div className="search-header">
        <form
          className="search-header-inner"
          role="search"
          onSubmit={(e) => { e.preventDefault(); applyFilters() }}
        >
          <label className="sr-only" htmlFor="search-q">
            Search by activity, place, or address
          </label>
          <input
            id="search-q"
            className="q-input"
            type="search"
            placeholder="Search activities or places"
            value={q}
            onChange={e => setQ(e.target.value)}
            autoComplete="off"
          />
          <label className="sr-only" htmlFor="search-zip">
            Zip code
          </label>
          <input
            id="search-zip"
            className="zip"
            type="text"
            inputMode="numeric"
            pattern="\d{5}"
            title="Enter a five-digit ZIP code or leave it blank."
            placeholder="ZIP Code"
            autoComplete="postal-code"
            value={zip}
            onChange={handleZipChange}
            maxLength={5}
            aria-describedby={locError ? 'search-loc-error' : undefined}
          />
          <button
            type="button"
            onClick={requestLocation}
            disabled={locLoading}
            className="btn-loc"
            aria-describedby={locError ? 'search-loc-error' : undefined}
          >
            <span className="btn-loc-icon" aria-hidden="true">{locLoading ? <span className="btn-loc-spinner" /> : <Icon.location />}</span>
            <span className="btn-loc-label">{locLoading ? 'Locating…' : 'Use my location'}</span>
          </button>
          {locError && (
            <span id="search-loc-error" className="loc-error" role="alert">
              {locError}
            </span>
          )}
          <button type="submit" className="btn btn-primary">Search</button>
          <button
            type="button"
            className="btn btn-outline btn-filter-toggle"
            aria-expanded={showFilters}
            aria-controls="filters-panel"
            onClick={() => setShowFilters(f => !f)}
          >
            {showFilters ? 'Hide filters' : 'Filters'}
            {activeFilterCount > 0 && <span className="filter-badge" aria-label={`${activeFilterCount} active`}>{activeFilterCount}</span>}
          </button>
        </form>
      </div>

      <div className="results-layout">
        {/* Filters sidebar */}
        <aside
          id="filters-panel"
          className={`filters-panel ${showFilters ? 'filters-open' : ''}`}
          aria-label="Activity filters"
        >
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:'0.5rem'}}>
            <strong style={{fontSize:'0.95rem'}}>Filters</strong>
            {(selType.length > 0 || selIntensity.length > 0 || selCost.length > 0 || selFormat.length > 0 || selDays.length > 0 || (zip && maxDistance != null) || params.get('lat')) && (
              <button onClick={clearFilters} className="filters-clear">Clear all</button>
            )}
          </div>

          <FilterGroupMulti title="Activity Type" options={unionActivityTypes(filterOptions.activityType, DEFAULT_FILTER_OPTIONS.activityType)} value={selType} onChange={setSelType} initialVisible={6} />
          <FilterGroupMulti title="Intensity" options={unionIntensities(filterOptions.intensity, DEFAULT_FILTER_OPTIONS.intensity)} value={selIntensity} onChange={setSelIntensity} initialVisible={5} />
          <FilterGroupMulti title="Cost" options={unionSortedStrings(filterOptions.cost, DEFAULT_FILTER_OPTIONS.cost)} value={selCost} onChange={setSelCost} initialVisible={5} />
          <FilterGroupMulti title="Format" options={unionSortedStrings(filterOptions.format, DEFAULT_FILTER_OPTIONS.format)} value={selFormat} onChange={setSelFormat} initialVisible={5} />
          <FilterGroupMulti title="Days of week" options={unionDaysOfWeek(filterOptions.daysOfWeek, DEFAULT_FILTER_OPTIONS.daysOfWeek)} value={selDays} onChange={setSelDays} initialVisible={7} />

          <fieldset className="filter-distance" aria-describedby="distance-help">
            <legend className="filter-title">Distance from you</legend>
            <p id="distance-help" className="filter-distance-desc">Enter your zip or use your location, then choose how far you’re willing to travel.</p>
            <div style={{display:'flex',gap:'0.5rem',alignItems:'center',flexWrap:'wrap'}}>
              <label className="sr-only" htmlFor="filter-zip">
                Your zip code
              </label>
              <input
              id="filter-zip"
              type="text"
              className="filter-zip-input"
              inputMode="numeric"
              pattern="\d{5}"
              title="Enter a five-digit ZIP code or leave it blank."
              placeholder="Your ZIP code"
              autoComplete="postal-code"
              value={zip}
              onChange={handleZipChange}
              maxLength={5}
              aria-describedby={locError ? 'filter-loc-error' : undefined}
            />
              <button
                type="button"
                onClick={requestLocation}
                disabled={locLoading}
                className="btn-loc"
                aria-describedby={locError ? 'filter-loc-error' : undefined}
              >
                <span className="btn-loc-icon" aria-hidden="true">{locLoading ? <span className="btn-loc-spinner" /> : <Icon.location />}</span>
                <span className="btn-loc-label">{locLoading ? 'Locating…' : 'Use my location'}</span>
              </button>
            </div>
              {locError && <span id="filter-loc-error" className="loc-error" role="alert">{locError}</span>}
            {(normalizeZip(zip) || params.get('lat')) && (
            <>
              <div className="distance-slider-label">Within <strong>{maxDistance ?? DISTANCE_DEFAULT} miles</strong></div>
              <div className="distance-slider-wrap">
                <input
                  type="range"
                  className="distance-slider"
                  min={DISTANCE_MIN}
                  max={DISTANCE_MAX}
                  step={5}
                  value={maxDistance ?? DISTANCE_DEFAULT}
                  onChange={e => setMaxDistance(Number(e.target.value))}
                  aria-label="Maximum distance"
                  aria-valuetext={`${maxDistance ?? DISTANCE_DEFAULT} miles`}
                />
              </div>
              <div className="distance-ticks">
                {DISTANCE_QUICK.map(m => (
                  <button
                    key={m}
                    type="button"
                    className={`distance-tick ${(maxDistance ?? DISTANCE_DEFAULT) === m ? 'active' : ''}`}
                    aria-pressed={(maxDistance ?? DISTANCE_DEFAULT) === m}
                    onClick={() => setMaxDistance(m)}
                  >
                    {m} mi
                  </button>
                ))}
              </div>
            </>
            )}
          </fieldset>

          <button className="btn btn-primary" style={{width:'100%',marginTop:'1rem'}} onClick={() => applyFilters()}>
            Apply Filters
          </button>
        </aside>

        {/* Results */}
        <section aria-labelledby="results-heading">
          {loading ? (
            <div className="state-msg" role="status"><div className="spinner" aria-hidden="true"/><p>Loading activities…</p></div>
          ) : error ? (
            <div className="state-msg state-msg-error" role="alert">
              <p><strong>We couldn't load activities right now.</strong></p>
              <p style={{marginTop:'0.5rem',fontSize:'0.95rem'}}>Please check your internet connection, or try again in a few minutes.</p>
              <button className="btn btn-primary" style={{marginTop:'1.25rem'}} onClick={load}>
                Try again
              </button>
            </div>
          ) : (
            <>
              <h1 id="results-heading" className="results-heading">
                {isEventsOnlyFilter(paramToArray(params.get('type')))
                  ? 'Upcoming events'
                  : (activeFilterCount > 0 || params.get('q') || params.get('zip') || params.get('lat'))
                    ? 'Activities that match your search'
                    : 'All activities'}
              </h1>
              <div aria-live="polite" aria-atomic="true">
                <p className="results-meta">
                  <strong>{activities.length}</strong> {isEventsOnlyFilter(paramToArray(params.get('type')))
                    ? (activities.length === 1 ? 'upcoming event' : 'upcoming events')
                    : (activities.length === 1 ? 'activity' : 'activities')} found
                  {(params.get('lat') && params.get('lng')) ? ' near you' : params.get('zip') ? ` near ${params.get('zip')}` : ''}
                  {((params.get('lat') && params.get('lng')) || params.get('zip')) && ` within ${params.get('distance') || DISTANCE_DEFAULT} mi`}
                </p>
              </div>
              {activeChips.length > 0 && (
                <div className="active-chips" aria-label="Active filters">
                  {activeChips.map((c, i) => (
                    <button key={i} className="chip" onClick={c.remove} aria-label={`Remove ${c.label} filter`}>
                      {c.label} <span className="chip-x" aria-hidden="true">×</span>
                    </button>
                  ))}
                  {activeChips.length > 1 && (
                    <button className="chip" onClick={clearFilters} style={{background:'transparent',borderStyle:'dashed'}}>
                      Clear all
                    </button>
                  )}
                </div>
              )}
              {activities.length === 0 ? (
                isEventsOnlyFilter(paramToArray(params.get('type'))) ? (
                  <div className="empty-state">
                    <div className="empty-state-icon" aria-hidden="true">📅</div>
                    <h2>No upcoming events right now</h2>
                    <p>Check back soon, or browse all activities.</p>
                    <a className="btn btn-primary" href={browseAllHref(params)}>Browse all activities</a>
                  </div>
                ) : (
                  <div className="empty-state">
                    <div className="empty-state-icon" aria-hidden="true">🔍</div>
                    <h2>No activities found</h2>
                    <p>Try adjusting your filters, expanding your search distance, or searching from a different location.</p>
                    <button className="btn btn-primary" onClick={clearFilters}>Clear all filters</button>
                  </div>
                )
              ) : (
                <ul className="activity-list" role="list">
                  {activities.map(a => <ActivityCard key={a.id} activity={a} />)}
                </ul>
              )}
            </>
          )}
        </section>
      </div>

      <SiteFooter />
    </div>
  )
}

function ActivityCard({ activity: a }) {
  // The card is a list item with a real link on the activity name. A CSS
  // "stretched link" (::after covering the card) keeps the whole card
  // clickable while screen readers still get every detail line — a button
  // with aria-label would have hidden the schedule, cost, and distance.
  const isFreeCost = (() => {
    const label = String(a.costCategory || a.costDisplay || '').trim()
    return label === 'Free'
  })()

  // Events carry their date on the card, and inside the link text so a
  // keyboard or screen-reader user hears when it is without leaving the
  // link. The recurring-schedule lines are not shown for them.
  const isEvent = isEventActivity(a)
  const dateText = isEvent
    ? formatEventDate(a.hasStartDate ? a.startDateYMD : null, a.hasEndDate ? a.endDateYMD : null)
    : ''
  const timeText = isEvent ? extractEventTime(a.schedule) : ''
  // When the Schedule text is not a recognisable time ("Doors open at 6"),
  // keep showing it as typed rather than dropping it from the card.
  const scheduleFallback = isEvent && dateText && !timeText ? String(a.schedule || '').trim() : ''
  const dayPrefix = dateText ? eventDayPrefix(a, toLocalYMD(new Date())) : ''
  // The link name carries the date (so a Tab stop says when it is) but not
  // the time; the visible line below has both, so nothing is read twice.
  const spokenDate = [dayPrefix, dateText].filter(Boolean).join(', ')

  return (
    <li className="activity-card">
      <div className="card-top">
        <div>
          <h2 className="card-name">
            <a className="card-link" href={`#/activity/${a.id}`}>
              {a.name}
              <span className="sr-only">{spokenDate ? `, ${spokenDate}, view details` : ' — view details'}</span>
            </a>
          </h2>
          <div className="card-location">
            {a.format === 'Virtual' ? '🌐 Virtual' : <><Icon.pin /> {a.location || a.address || a.zip}</>}
          </div>
          {a.address && (
            <div className="card-address">{a.address}</div>
          )}
          {dateText ? (
            <>
              <div className="card-days card-event-date">
                <Icon.calendar />
                <span>
                  {dayPrefix && <span className="event-today">{dayPrefix}, </span>}
                  {dateText}{timeText && `, ${timeText}`}
                </span>
              </div>
              {scheduleFallback && <div className="card-days">Schedule: {scheduleFallback}</div>}
            </>
          ) : (a.daysOfWeek || a.schedule) ? (
            <div className="card-days">
              {a.daysOfWeek ? <>Days: {a.daysOfWeek}</> : <>Schedule: {a.schedule}</>}
            </div>
          ) : null}
        </div>
        <span className={`badge ${isFreeCost ? 'badge-cost-free' : ''}`}>
          {isFreeCost ? 'Free' : <><Icon.dollar />{a.costCategory || a.costDisplay || '—'}</>}
        </span>
      </div>
      <div className="card-meta">
        {a.schedule && !isEvent && <span className="badge"><Icon.clock />{a.schedule.split(',')[0]}</span>}
        {a.intensity && <span className="badge"><Icon.bolt />{a.intensity}</span>}
        {(Array.isArray(a.type) ? a.type.length > 0 : !!a.type) && <span className="badge blue">{Array.isArray(a.type) ? a.type.join(', ') : a.type}</span>}
        {a.dist != null && <span className="badge">{a.dist.toFixed(1)} mi away</span>}
      </div>
    </li>
  )
}

// ─────────────────────────────────────────────
// ACTIVITY DETAIL PAGE
// ─────────────────────────────────────────────

// "Report incorrect information" — a quiet disclosure at the bottom of each
// activity page. Submits to /api/report, which files the note in the Reports
// table in Airtable, linked to this activity.
function ReportIssueSection({ activity }) {
  const [open, setOpen] = useState(false)
  const [message, setMessage] = useState('')
  const [email, setEmail] = useState('')
  const [website, setWebsite] = useState('') // honeypot — humans never see it
  const [status, setStatus] = useState('idle') // idle | sending | sent | error
  const [errorMsg, setErrorMsg] = useState('')
  const textareaRef = useRef(null)
  const toggleRef = useRef(null)
  const wasOpen = useRef(false)

  // Move focus into the form when it opens, and back to the toggle on Cancel.
  useEffect(() => {
    if (open) {
      wasOpen.current = true
      textareaRef.current?.focus()
    } else if (wasOpen.current) {
      toggleRef.current?.focus()
    }
  }, [open])

  const handleSubmit = async (e) => {
    e.preventDefault()
    const msg = message.trim()
    if (msg.length < 5) {
      setStatus('error')
      setErrorMsg("Please tell us a little more about what's wrong — a few words is plenty.")
      return
    }
    setStatus('sending')
    setErrorMsg('')
    try {
      const res = await fetch('/api/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          activityId: activity.id,
          message: msg,
          email: email.trim() || undefined,
          website,
        }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || '')
      }
      setStatus('sent')
    } catch (err) {
      setStatus('error')
      setErrorMsg(err.message || "We couldn't send your report right now. Please try again in a few minutes.")
    }
  }

  if (status === 'sent') {
    return (
      <section className="report-section" aria-label="Report incorrect information">
        <p className="report-success" role="status">
          <span aria-hidden="true">✓ </span>
          Thank you — we received your note and will review this listing soon.
        </p>
      </section>
    )
  }

  return (
    <section className="report-section" aria-label="Report incorrect information">
      {!open ? (
        <button type="button" ref={toggleRef} className="report-toggle" onClick={() => setOpen(true)}>
          <Icon.flag /> See something missing, incorrect or out of date? Let us know.
        </button>
      ) : (
        <form className="report-form" onSubmit={handleSubmit}>
          <h2 className="report-title">Report incorrect information</h2>
          <p className="report-desc">
            Tell us what's wrong with the listing for <strong>{activity.name}</strong> and we'll look into it.
          </p>

          <label className="report-label" htmlFor="report-message">
            What's incorrect or out of date?
          </label>
          <textarea
            id="report-message"
            ref={textareaRef}
            rows={4}
            maxLength={2000}
            required
            value={message}
            onChange={e => setMessage(e.target.value)}
            placeholder={'For example: "This class moved to Tuesdays" or "The phone number doesn\'t work."'}
          />

          <label className="report-label" htmlFor="report-email">
            Your email <span className="report-optional">(optional — only if you'd like a reply)</span>
          </label>
          <input
            id="report-email"
            type="email"
            maxLength={254}
            autoComplete="email"
            value={email}
            onChange={e => setEmail(e.target.value)}
          />

          {/* Honeypot: off-screen and skipped by keyboard/screen readers.
              Real visitors never fill it; submissions that do are ignored. */}
          <div className="report-hp" aria-hidden="true">
            <label htmlFor="report-website">Website</label>
            <input
              id="report-website"
              type="text"
              tabIndex={-1}
              autoComplete="off"
              value={website}
              onChange={e => setWebsite(e.target.value)}
            />
          </div>

          {status === 'error' && (
            <p className="report-error" role="alert">{errorMsg}</p>
          )}

          <div className="report-actions">
            <button type="submit" className="btn btn-primary" disabled={status === 'sending'}>
              {status === 'sending' ? 'Sending…' : 'Send report'}
            </button>
            <button type="button" className="btn btn-outline" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  )
}

function ActivityDetail({ id }) {
  const [activity, setActivity] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [copied, setCopied] = useState(false)
  const copyResetRef = useRef(null)

  useEffect(() => {
    setLoading(true)
    fetchActivityById(id)
      .then(setActivity)
      .catch(e => setError(e.message))
      .finally(() => setLoading(false))
  }, [id])

  useEffect(() => () => {
    if (copyResetRef.current) clearTimeout(copyResetRef.current)
  }, [])

  // WCAG 2.4.2 — set specific page title once activity name is known
  useEffect(() => {
    if (activity?.name) {
      document.title = `${activity.name}${activity.pastEvent ? ' (past event)' : ''} — MN Parkinson's Connect`
    }
  }, [activity])

  if (loading) return <div className="state-msg" role="status" style={{padding:'4rem'}}><div className="spinner" aria-hidden="true"/><p>Loading activity details…</p></div>
  if (error) return (
    <div className="state-msg state-msg-error" role="alert" style={{padding:'4rem'}}>
      <p><strong>We couldn't load this activity.</strong></p>
      <p style={{marginTop:'0.5rem',fontSize:'0.9rem'}}>The link may be out of date or the activity is no longer listed.</p>
      <a className="state-msg-action" href="#/search">
        <Icon.back /> Back to search
      </a>
    </div>
  )
  if (!activity) return null
  if (activity.hidden && activity.notYetStarted) return (
    <div className="state-msg" role="status" style={{padding:'4rem'}}>
      <p><strong>This activity is not listed yet.</strong></p>
      <p style={{marginTop:'0.5rem',fontSize:'0.95rem'}}>It starts on {formatEventDate(activity.startDateYMD, null, { withYear: true })}. Check back then.</p>
      <a className="state-msg-action" href="#/search">
        <Icon.back /> Back to search
      </a>
    </div>
  )
  if (activity.hidden && !activity.pastEvent) return (
    <div className="state-msg state-msg-error" role="alert" style={{padding:'4rem'}}>
      <p><strong>This activity is no longer listed.</strong></p>
      <p style={{marginTop:'0.5rem',fontSize:'0.9rem'}}>It is outside the dates it runs, so it has been taken off the site.</p>
      <a className="state-msg-action" href="#/search">
        <Icon.back /> Back to search
      </a>
    </div>
  )
  if (activity.pastEvent) {
    // A finished event, reached from an old flyer, post or search result.
    // Not an error: keep the name and venue so the person recognises the
    // page, say when it was, and point at what is coming up. No contact
    // details or sign-up button, so nobody phones a venue about it.
    const start = activity.hasStartDate ? activity.startDateYMD : null
    const end = activity.hasEndDate ? activity.endDateYMD : null
    const when = start
      ? formatEventDate(start, end, { withYear: true, longRange: true })
      : end ? formatEventDate(end, end, { withYear: true }) : ''
    const types = Array.isArray(activity.type) ? activity.type.join(', ') : activity.type
    return (
      <div className="state-msg past-event">
        <div className="detail-tags past-event-tags">
          {types && <span className="badge blue">{types}</span>}
        </div>
        <h1 className="detail-title">{activity.name}</h1>
        {activity.location && (
          <p className="detail-venue"><span className="detail-venue-at">at </span>{activity.location}</p>
        )}
        <p className="past-event-note">
          {when
            ? (start ? `This event took place on ${when} and is no longer listed.` : `This event ended on ${when} and is no longer listed.`)
            : 'This event has ended and is no longer listed.'}
        </p>
        <div className="past-event-actions">
          <a className="state-msg-action" href="#/search?type=Events">See upcoming events</a>
          <a className="state-msg-link" href="#/search">Back to search</a>
        </div>
      </div>
    )
  }

  const a = activity

  // Derived view data — keeps the JSX below readable.
  const phones = splitPhones(a.phone)
  const scheduleGroups = parseSchedule(a.schedule)
  const isEvent = isEventActivity(a)
  const eventDate = isEvent
    ? formatEventDate(a.hasStartDate ? a.startDateYMD : null, a.hasEndDate ? a.endDateYMD : null, { withYear: true, longRange: true })
    : ''
  const eventTime = isEvent ? extractEventTime(a.schedule) : ''
  const eventPrefix = eventDate ? eventDayPrefix(a, toLocalYMD(new Date())) : ''
  const websiteRaw = String(a.website || '').trim()
  const websiteUrl = websiteRaw && !/^(n\/?a|none|tbd|-|—)$/i.test(websiteRaw)
    ? safeHttpUrl(websiteRaw)
    : null
  const registrationRaw = String(a.registrationLink || '').trim()
  const emailOrNull = raw => {
    const s = String(raw || '').trim().replace(/^mailto:/i, '').replace(/^<+|>+$/g, '').trim()
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null
  }
  // Some activities use the Registration Link field to hold an email
  // ("email me to sign up"). Check for an email BEFORE trying to parse a
  // URL — "person@example.com" also parses as a valid https URL with a
  // username, which used to win and produce a broken "Register now" link.
  const registrationEmail = emailOrNull(registrationRaw)
  const registrationUrl = registrationEmail ? null : safeHttpUrl(registrationRaw)
  // No registration link at all? Fall back to the Program Email Address so
  // the sidebar still offers a clear way to sign up — several activities
  // only say "email to register" inside their free-text details. Cells may
  // list several co-organizers ("a@x.com; b@y.com"); mailto accepts a
  // comma-separated list, so the button emails all of them.
  const signupEmails = registrationEmail
    ? [registrationEmail]
    : registrationUrl
      ? []
      : String(a.email || '').split(/[,;\s]+/).map(emailOrNull).filter(Boolean)
  const signupEmail = signupEmails.join(',')
  const directionsUrl = a.address
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(a.address)}`
    : null
  const hasAbout = Boolean(
    (a.description && String(a.description).trim()) ||
    (a.additionalDetails && String(a.additionalDetails).trim())
  )
  const howToAttendText = String(a.howToAttend || '').trim()
  const showHowToAttend = howToAttendText && !/^(n\/a|na|tbd|-|—)$/i.test(howToAttendText)

  // Share the page via the OS share sheet where available, otherwise copy
  // the link and confirm it ("Link copied!") both visually and to screen
  // readers via the live region below.
  const canNativeShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function'
  const handleShare = async () => {
    // A visit that began with a tracked QR code carries ?src=<code> in the
    // address. That tag describes this visit, not the link being shared.
    const shareUrl = new URL(window.location.href)
    shareUrl.searchParams.delete('src')
    const url = shareUrl.href
    if (canNativeShare) {
      try { await navigator.share({ title: `${a.name} — MN Parkinson's Connect`, url }) } catch {}
      return
    }
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      if (copyResetRef.current) clearTimeout(copyResetRef.current)
      copyResetRef.current = setTimeout(() => setCopied(false), 2500)
    } catch {}
  }

  const Row = ({ label, value, preserveNewlines = false }) => value ? (
    <div className="info-row">
      <span className="info-label">{label}</span>
      <span className="info-value" style={preserveNewlines ? { whiteSpace: 'pre-wrap' } : undefined}>
        {value}
      </span>
    </div>
  ) : null

  return (
    <div>
      <div className="detail-wrap">
        <div className="detail-topbar">
          <button className="detail-back" onClick={() => {
            // Preserve search context — go back if there's history, otherwise fall back to search
            if (window.history.length > 1) { window.history.back() } else { navigate('#/search') }
          }}>
            <Icon.back /> Back to results
          </button>
          <div className="detail-actions">
            <button type="button" className="detail-action-btn" onClick={handleShare}>
              <Icon.share /> {canNativeShare ? 'Share' : (copied ? 'Link copied!' : 'Copy link')}
            </button>
            <button type="button" className="detail-action-btn" onClick={() => window.print()}>
              <Icon.printer /> Print
            </button>
          </div>
          <span className="sr-only" role="status" aria-live="polite">
            {copied ? 'Link copied to clipboard' : ''}
          </span>
        </div>

        <div className="detail-tags">
          {(Array.isArray(a.type) ? a.type.length > 0 : !!a.type) && <span className="badge blue">{Array.isArray(a.type) ? a.type.join(', ') : a.type}</span>}
          {a.format && <span className="badge">{a.format}</span>}
          {a.status === 'Active' && <span className="badge green">Active</span>}
        </div>

        <h1 className="detail-title">{a.name}</h1>
        {a.format === 'Virtual' ? (
          <p className="detail-venue">🌐 Virtual Activity</p>
        ) : a.location ? (
          <p className="detail-venue"><span className="detail-venue-at">at </span>{a.location}</p>
        ) : null}

        <div className="detail-grid">
          {/* Left column — schedule, location, contact, about */}
          <div>
            <section className="info-card" aria-labelledby="schedule-heading">
              <h2 id="schedule-heading">{isEvent ? 'Date and time' : 'Schedule'}</h2>
              {isEvent ? (
                <>
                  <Row
                    label="Date"
                    value={eventDate ? <>{eventPrefix && <span className="event-today">{eventPrefix}, </span>}{eventDate}</> : ''}
                  />
                  <Row label="Time" value={eventTime} />
                  {!eventTime && <Row label="Days & times" value={a.schedule} preserveNewlines />}
                </>
              ) : scheduleGroups ? (
                <dl className="schedule-list">
                  {scheduleGroups.map((g, i) => (
                    <div className="schedule-row" key={i}>
                      <dt className="schedule-day">{g.day}</dt>
                      <dd className="schedule-times">
                        {g.times.length > 0
                          ? g.times.map((t, j) => <div key={j}>{t}</div>)
                          : <span aria-hidden="true">—</span>}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <Row label="Days & times" value={a.schedule} preserveNewlines />
              )}
              <Row label="Time of day" value={a.timeOfDay} />
              <Row label="Intensity" value={a.intensity} />
              <Row label="Format" value={a.format} />
              <Row label="Caregiver friendly" value={a.caregiverFriendly} />
            </section>

            {(a.location || a.address || (a.format !== 'Virtual' && a.zip)) && (
              <section className="info-card" aria-labelledby="location-heading">
                <h2 id="location-heading">Location</h2>
                <Row label="Venue" value={a.location} />
                {a.format !== 'Virtual' && a.address && (
                  <>
                    <div className="info-row">
                      <span className="info-label">Address</span>
                      <span className="info-value" style={{ whiteSpace: 'pre-wrap' }}>{a.address}</span>
                    </div>
                    {directionsUrl && (
                      <div className="info-row info-row-action">
                        <span className="info-label" aria-hidden="true"></span>
                        <a
                          className="info-value directions-link"
                          href={directionsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`Get directions to ${a.address}`}
                        >
                          <Icon.pin /> Get directions<ExtLink />
                        </a>
                      </div>
                    )}
                  </>
                )}
                {a.format !== 'Virtual' && a.zip && <Row label="Zip code" value={a.zip} />}
              </section>
            )}

            {(a.contact || phones.length > 0 || a.email) && (
              <section className="info-card" aria-labelledby="contact-heading">
                <h2 id="contact-heading">Contact</h2>
                <Row label="Contact" value={a.contact} />
                {phones.length > 0 && (
                  <div className="info-row">
                    <span className="info-label">Phone</span>
                    <div className="info-value phone-list">
                      {phones.map((p, i) => (
                        <a key={i} href={p.href} className="contact-link">
                          <Icon.phone /> {p.display}
                        </a>
                      ))}
                    </div>
                  </div>
                )}
                {a.email && (
                  <div className="info-row">
                    <span className="info-label">Email</span>
                    <a className="info-value contact-link" href={`mailto:${a.email}`}>
                      <Icon.mail /> {a.email}
                    </a>
                  </div>
                )}
              </section>
            )}

            {hasAbout && (
              <section className="info-card" aria-labelledby="about-heading">
                <h2 id="about-heading">About this activity</h2>
                {a.description && String(a.description).trim() && (
                  <div className="description-body" style={{ whiteSpace: 'pre-wrap' }}>{a.description}</div>
                )}
                {a.additionalDetails && String(a.additionalDetails).trim() && (
                  <div className="description-body" style={{ whiteSpace: 'pre-wrap', marginTop: a.description ? '0.75rem' : 0 }}>
                    {a.additionalDetails}
                  </div>
                )}
              </section>
            )}
          </div>

          {/* Right sidebar — cost & primary actions */}
          <aside aria-label={registrationUrl || signupEmails.length > 0 ? 'Cost and registration' : 'Cost'}>
            <div className="sidebar-card cost-register-card">
              <h2 className="sidebar-card-title">Cost</h2>
              <div className="cost-display">
                {a.costCategory === 'Free' ? (
                  <>
                    <span className="cost-free">Free</span>
                    {a.costDisplay && String(a.costDisplay).trim() !== 'Free' && (
                      <span className="cost-detail">{a.costDisplay}</span>
                    )}
                  </>
                ) : (
                  <>
                    {a.costDisplay && a.costCategory && String(a.costCategory).trim() !== String(a.costDisplay).trim() && (
                      <span className="cost-category">{a.costCategory}</span>
                    )}
                    <span className="cost-detail">{a.costDisplay || a.costCategory || '—'}</span>
                  </>
                )}
              </div>

              {registrationUrl && (
                <a
                  href={registrationUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="register-cta"
                  aria-label={`Register for ${a.name} (opens in a new tab)`}
                >
                  <span>Register now</span>
                  <span className="register-cta-arrow" aria-hidden="true">→</span>
                  <ExtLink />
                </a>
              )}
              {!registrationUrl && signupEmails.length > 0 && (
                <a
                  href={`mailto:${signupEmail}?subject=${encodeURIComponent('Sign-up: ' + a.name)}`}
                  className="register-cta"
                  aria-label={
                    signupEmails.length > 1
                      ? `Email the organizers to register for ${a.name}`
                      : `Email the organizer to register for ${a.name} (${signupEmail})`
                  }
                >
                  <Icon.mail />
                  <span>Email the organizer{signupEmails.length > 1 ? 's' : ''} to register</span>
                </a>
              )}

              {websiteUrl && (
                <p className="more-info">
                  {registrationUrl || signupEmails.length > 0 ? 'More info: ' : 'Learn more: '}
                  <a href={websiteUrl} target="_blank" rel="noopener noreferrer">
                    {getDisplayDomain(websiteUrl)}<ExtLink />
                  </a>
                </p>
              )}

              {showHowToAttend && (
                <div className="attend-section">
                  <h3 className="attend-title">How to attend</h3>
                  <div className="attend-content">
                    {renderInstructionTextWithLinks(howToAttendText)}
                  </div>
                </div>
              )}
            </div>
          </aside>
        </div>

        <ReportIssueSection activity={a} />
      </div>

      <SiteFooter />
    </div>
  )
}

// ─────────────────────────────────────────────
// SUBMIT ACTIVITY PAGE
// ─────────────────────────────────────────────

// Submits to /api/submit, which files the suggestion in the Submissions
// review table in Airtable. Nothing is published until it's approved there.

const EMPTY_SUBMIT_FORM = {
  name: '', types: [], otherChecked: false, otherType: '', description: '', additionalDetails: '',
  intensity: [], format: '', location: '', address: '', zip: '',
  days: [], schedule: '', startDate: '', endDate: '',
  costCategory: '', cost: '', website: '', registrationLink: '',
  contact: '', programEmail: '', phone: '',
  submitterName: '', submitterEmail: '',
}

const SUBMIT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// The server validates these against the same fixed lists (functions/api/submit.js).
// The form offers exactly what the endpoint accepts — schema-driven choices that
// the server would reject must not appear here.
const SUBMIT_FORMATS = ['In-Person', 'Virtual']
const SUBMIT_INTENSITIES = ['High', 'Moderate', 'Light']
const SUBMIT_COST_CATEGORIES = ['Free', 'Paid', 'Free Trial', 'Fee']

// Where the error-summary links send focus, per validated field.
const SUBMIT_FIELD_IDS = {
  name: 'submit-name',
  types: 'submit-types',
  otherType: 'submit-other-type',
  description: 'submit-description',
  format: 'submit-format',
  address: 'submit-address',
  zip: 'submit-zip',
  endDate: 'submit-end-date',
  programEmail: 'submit-program-email',
  submitterEmail: 'submit-your-email',
}

// Label + hint + error wiring for a single input or textarea.
function SubmitTextField({ id, label, required, hint, error, textarea, value, onChange, ...inputProps }) {
  const hintId = hint ? `${id}-hint` : null
  const errId = error ? `${id}-error` : null
  const Tag = textarea ? 'textarea' : 'input'
  return (
    <div className="submit-field">
      <label className="submit-label" htmlFor={id}>
        {label}{required && <span className="submit-req" aria-hidden="true"> *</span>}
      </label>
      {hint && <p id={hintId} className="submit-hint">{hint}</p>}
      <Tag
        id={id}
        value={value}
        onChange={e => onChange(e.target.value)}
        required={required || undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={[hintId, errId].filter(Boolean).join(' ') || undefined}
        {...inputProps}
      />
      {error && <p id={errId} className="submit-field-error" role="alert">{error}</p>}
    </div>
  )
}

// Checkbox or radio group. The first input carries `idBase` so the error
// summary can send focus into the group.
function SubmitCheckGroup({ idBase, legend, required, hint, error, options, value, onChange, type = 'checkbox' }) {
  const hintId = hint ? `${idBase}-hint` : null
  const errId = error ? `${idBase}-error` : null
  return (
    <fieldset
      className="submit-group"
      aria-describedby={[hintId, errId].filter(Boolean).join(' ') || undefined}
    >
      <legend className="submit-label">
        {legend}
        {required && <span className="submit-req" aria-hidden="true"> *</span>}
        {required && <span className="sr-only"> (required)</span>}
      </legend>
      {hint && <p id={hintId} className="submit-hint">{hint}</p>}
      <div className="submit-check-grid">
        {options.map((opt, i) => (
          <label key={opt} className="submit-check">
            <input
              type={type}
              id={i === 0 ? idBase : undefined}
              name={type === 'radio' ? idBase : undefined}
              checked={type === 'radio' ? value === opt : value.includes(opt)}
              onChange={() => onChange(type === 'radio' ? opt : toggleMulti(value, opt))}
            />
            <span>{opt}</span>
          </label>
        ))}
      </div>
      {error && <p id={errId} className="submit-field-error" role="alert">{error}</p>}
    </fieldset>
  )
}

function SubmitActivity() {
  const [form, setForm] = useState(EMPTY_SUBMIT_FORM)
  const [fax, setFax] = useState('') // honeypot — humans never see it
  const [status, setStatus] = useState('idle') // idle | sending | sent | error
  const [serverError, setServerError] = useState('')
  const [errors, setErrors] = useState({})
  const [typeOptions, setTypeOptions] = useState(DEFAULT_FILTER_OPTIONS.activityType)
  const summaryRef = useRef(null)
  const successRef = useRef(null)
  const restartedRef = useRef(false)

  const set = key => value => setForm(f => ({ ...f, [key]: value }))

  // Activity Type is the one open-ended list (the server accepts new values
  // via typecast). It comes from the same two sources as the search sidebar:
  // the activity catalog plus the Airtable schema when the API can read it.
  // Hidden legacy values stay excluded.
  useEffect(() => {
    let cancelled = false
    fetchCatalog()
      .then(acts => {
        if (cancelled) return
        const derived = deriveFilterOptionsFromActivities(acts)
        setTypeOptions(prev => unionActivityTypes(derived.activityType, prev))
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    fetchFilterOptionsFromSchema().then(opts => {
      if (!opts) return
      setTypeOptions(prev => unionActivityTypes(opts.activityType, prev))
    })
  }, [])

  // After a failed submit, send focus to the error summary so keyboard and
  // screen-reader users hear what needs fixing.
  useEffect(() => {
    if (Object.keys(errors).length > 0) summaryRef.current?.focus()
  }, [errors])

  useEffect(() => {
    if (status === 'sent') successRef.current?.focus()
    // "Submit another activity" unmounts the success panel (and the button
    // holding focus) — land keyboard users in the fresh form, not on <body>.
    if (status === 'idle' && restartedRef.current) {
      restartedRef.current = false
      document.getElementById('submit-name')?.focus()
    }
  }, [status])

  const validate = () => {
    const errs = {}
    if (form.name.trim().length < 2) {
      errs.name = 'Give the activity a name.'
    }
    if (form.types.length === 0 && !form.otherChecked) {
      errs.types = 'Pick at least one activity type.'
    } else if (form.otherChecked && !form.otherType.trim()) {
      errs.otherType = 'Tell us what kind of activity "Other" is (or uncheck it).'
    }
    if (form.description.trim().length < 10) {
      errs.description = 'Describe the activity in a sentence or two.'
    }
    if (!form.format) {
      errs.format = 'Choose whether the activity is in-person or virtual.'
    }
    // Address and zip only exist (and only matter) for in-person activities —
    // never flag values in fields the user can no longer see.
    if (form.format === 'In-Person') {
      const zipTrimmed = form.zip.trim()
      if (zipTrimmed && !/^\d{5}$/.test(zipTrimmed)) {
        errs.zip = 'Zip codes are 5 digits.'
      }
      if (!form.address.trim() && !normalizeZip(zipTrimmed)) {
        errs.address = 'Add an address or zip code so people can find the activity.'
      }
    }
    if (form.startDate && form.endDate && form.endDate < form.startDate) {
      errs.endDate = 'The end date is before the start date.'
    }
    if (form.programEmail.trim() && !SUBMIT_EMAIL_RE.test(form.programEmail.trim())) {
      errs.programEmail = 'The program email address does not look right.'
    }
    if (form.submitterEmail.trim() && !SUBMIT_EMAIL_RE.test(form.submitterEmail.trim())) {
      errs.submitterEmail = 'Your email address does not look right.'
    }
    return errs
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    const errs = validate()
    setErrors(errs)
    if (Object.keys(errs).length > 0) {
      // Don't leave a previous server error on screen next to the new summary.
      setStatus('idle')
      setServerError('')
      return
    }
    setStatus('sending')
    setServerError('')
    const orUndef = s => { const t = String(s).trim(); return t || undefined }
    const isVirtual = form.format === 'Virtual'
    try {
      let res
      try {
        res = await fetch('/api/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: form.name.trim(),
            activityTypes: form.types,
            suggestedType: form.otherChecked ? orUndef(form.otherType) : undefined,
            description: form.description.trim(),
            additionalDetails: orUndef(form.additionalDetails),
            intensity: form.intensity,
            format: form.format,
            location: orUndef(form.location),
            // A leftover address/zip typed before switching to Virtual would
            // wrongly pin a virtual activity to a physical place — drop them.
            address: isVirtual ? undefined : orUndef(form.address),
            zip: isVirtual ? undefined : orUndef(form.zip),
            daysOfWeek: form.days,
            schedule: orUndef(form.schedule),
            startDate: form.startDate || undefined,
            endDate: form.endDate || undefined,
            costCategory: form.costCategory || undefined,
            cost: orUndef(form.cost),
            website: orUndef(form.website),
            registrationLink: orUndef(form.registrationLink),
            contact: orUndef(form.contact),
            programEmail: orUndef(form.programEmail),
            phone: orUndef(form.phone),
            submitterName: orUndef(form.submitterName),
            submitterEmail: orUndef(form.submitterEmail),
            fax,
          }),
        })
      } catch {
        // Network failure — browsers throw internal strings ("Failed to
        // fetch") that shouldn't reach visitors; use the friendly fallback.
        throw new Error('')
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || '')
      }
      setStatus('sent')
    } catch (err) {
      setStatus('error')
      setServerError(err.message || "We couldn't send your submission right now. Please check your internet connection and try again in a few minutes.")
    }
  }

  const startOver = () => {
    setForm(EMPTY_SUBMIT_FORM)
    setFax('')
    setErrors({})
    setServerError('')
    restartedRef.current = true
    setStatus('idle')
  }

  const errorList = Object.entries(errors)
  const showPlaceFields = form.format !== 'Virtual'

  return (
    <div>
      <div className="submit-page">
        <h1 className="submit-title">Submit an Activity</h1>

        {status === 'sent' ? (
          <div className="submit-success" role="status" ref={successRef} tabIndex={-1}>
            <p className="submit-success-lead"><span aria-hidden="true">✓ </span>Thank you — we received your suggestion!</p>
            <p>
              We review every submission before it appears on the site.
              {form.submitterEmail.trim() ? ' If we have questions, we may reach out to the email you shared.' : ''}
            </p>
            <div className="submit-actions">
              <button type="button" className="btn btn-primary" onClick={startOver}>Submit another activity</button>
              <a className="btn btn-outline" href="#/search">Browse activities</a>
            </div>
          </div>
        ) : (
          <>
            <p className="submit-intro">
              Know of a Parkinson's-friendly class, support group, or program in Minnesota
              that isn't listed here? Tell us about it below. We review every suggestion
              before it's published. Fields marked with <span className="submit-req">*</span> are
              required — share whatever else you know, and we'll fill in the gaps.
            </p>

            <form className="submit-form" onSubmit={handleSubmit} noValidate>
              {errorList.length > 0 && (
                <div ref={summaryRef} tabIndex={-1} className="submit-error-summary" role="alert">
                  <p><strong>Please fix the following before sending:</strong></p>
                  <ul>
                    {errorList.map(([key, msg]) => (
                      <li key={key}>
                        <button
                          type="button"
                          className="submit-error-link"
                          onClick={() => document.getElementById(SUBMIT_FIELD_IDS[key])?.focus()}
                        >
                          {msg}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <fieldset className="submit-section">
                <legend>About the activity</legend>

                <SubmitTextField
                  id="submit-name"
                  label="Activity name"
                  required
                  error={errors.name}
                  value={form.name}
                  onChange={set('name')}
                  type="text"
                  maxLength={200}
                  placeholder='e.g. "Rock Steady Boxing — Woodbury"'
                />

                <fieldset
                  className="submit-group"
                  aria-describedby={['submit-types-hint', errors.types ? 'submit-types-error' : null].filter(Boolean).join(' ')}
                >
                  <legend className="submit-label">
                    Activity type
                    <span className="submit-req" aria-hidden="true"> *</span>
                    <span className="sr-only"> (required)</span>
                  </legend>
                  <p id="submit-types-hint" className="submit-hint">Check all that apply.</p>
                  <div className="submit-check-grid">
                    {typeOptions.map((opt, i) => (
                      <label key={opt} className="submit-check">
                        <input
                          type="checkbox"
                          id={i === 0 ? 'submit-types' : undefined}
                          checked={form.types.includes(opt)}
                          onChange={() => set('types')(toggleMulti(form.types, opt))}
                        />
                        <span>{opt}</span>
                      </label>
                    ))}
                    <label className="submit-check">
                      <input
                        type="checkbox"
                        checked={form.otherChecked}
                        onChange={() => set('otherChecked')(!form.otherChecked)}
                      />
                      <span>Other</span>
                    </label>
                  </div>
                  {form.otherChecked && (
                    <div className="submit-other">
                      <label className="submit-label" htmlFor="submit-other-type">What kind of activity?</label>
                      <input
                        id="submit-other-type"
                        type="text"
                        maxLength={120}
                        value={form.otherType}
                        onChange={e => set('otherType')(e.target.value)}
                        aria-invalid={errors.otherType ? true : undefined}
                        aria-describedby={errors.otherType ? 'submit-other-type-error' : undefined}
                        placeholder='e.g. "Water aerobics"'
                      />
                      {errors.otherType && (
                        <p id="submit-other-type-error" className="submit-field-error" role="alert">{errors.otherType}</p>
                      )}
                    </div>
                  )}
                  {errors.types && (
                    <p id="submit-types-error" className="submit-field-error" role="alert">{errors.types}</p>
                  )}
                </fieldset>

                <SubmitTextField
                  id="submit-description"
                  label="Description"
                  required
                  hint="What happens at this activity? Who is it for? A sentence or two is plenty."
                  error={errors.description}
                  value={form.description}
                  onChange={set('description')}
                  textarea
                  rows={4}
                  maxLength={5000}
                />

                <SubmitCheckGroup
                  idBase="submit-intensity"
                  legend="Intensity"
                  hint="How physically demanding is it? Check all that apply."
                  options={SUBMIT_INTENSITIES}
                  value={form.intensity}
                  onChange={set('intensity')}
                />
              </fieldset>

              <fieldset className="submit-section">
                <legend>Location</legend>

                <SubmitCheckGroup
                  idBase="submit-format"
                  legend="How do people attend?"
                  required
                  error={errors.format}
                  options={SUBMIT_FORMATS}
                  value={form.format}
                  onChange={set('format')}
                  type="radio"
                />

                <SubmitTextField
                  id="submit-location"
                  label="Venue or organization name"
                  value={form.location}
                  onChange={set('location')}
                  type="text"
                  maxLength={200}
                  placeholder='e.g. "YMCA Woodbury"'
                />

                {showPlaceFields && (
                  <>
                    <SubmitTextField
                      id="submit-address"
                      label="Street address"
                      error={errors.address}
                      value={form.address}
                      onChange={set('address')}
                      textarea
                      rows={2}
                      maxLength={500}
                      autoComplete="off"
                    />
                    <SubmitTextField
                      id="submit-zip"
                      label="Zip code"
                      error={errors.zip}
                      value={form.zip}
                      onChange={set('zip')}
                      type="text"
                      inputMode="numeric"
                      pattern="\d*"
                      maxLength={5}
                      autoComplete="off"
                    />
                  </>
                )}
              </fieldset>

              <fieldset className="submit-section">
                <legend>Schedule</legend>

                <SubmitCheckGroup
                  idBase="submit-days"
                  legend="Days of the week"
                  hint="Check the days it usually meets, if you know them."
                  options={WEEKDAY_ORDER}
                  value={form.days}
                  onChange={set('days')}
                />

                <SubmitTextField
                  id="submit-schedule"
                  label="Meeting times"
                  hint='e.g. "Tuesdays 10 to 11 AM", "1st and 3rd Thursdays, 6:30 PM", or for a one-time event just the time: "1:30 to 3:30 PM"'
                  value={form.schedule}
                  onChange={set('schedule')}
                  type="text"
                  maxLength={1000}
                />

                <div className="submit-row">
                  <SubmitTextField
                    id="submit-start-date"
                    label="Start date"
                    hint="For a one-time event, the event date. For classes, only if they run for a limited time."
                    value={form.startDate}
                    onChange={set('startDate')}
                    type="date"
                  />
                  <SubmitTextField
                    id="submit-end-date"
                    label="End date"
                    hint="For an event that runs more than one day, the last day. Otherwise leave blank."
                    error={errors.endDate}
                    value={form.endDate}
                    onChange={set('endDate')}
                    type="date"
                  />
                </div>
              </fieldset>

              <fieldset className="submit-section">
                <legend>Cost &amp; sign-up</legend>

                <div className="submit-field">
                  <label className="submit-label" htmlFor="submit-cost-category">Cost category</label>
                  <select
                    id="submit-cost-category"
                    className="submit-select"
                    value={form.costCategory}
                    onChange={e => set('costCategory')(e.target.value)}
                  >
                    <option value="">Not sure</option>
                    {SUBMIT_COST_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>

                <SubmitTextField
                  id="submit-cost"
                  label="Cost details"
                  hint='e.g. "$10 per class, first class free" or "Free for members"'
                  value={form.cost}
                  onChange={set('cost')}
                  type="text"
                  maxLength={500}
                />

                <SubmitTextField
                  id="submit-website"
                  label="Website"
                  value={form.website}
                  onChange={set('website')}
                  type="url"
                  maxLength={500}
                  placeholder="https://…"
                  autoComplete="off"
                />

                <SubmitTextField
                  id="submit-registration"
                  label="Registration link"
                  hint="The link (or email address) people use to sign up, if different from the website."
                  value={form.registrationLink}
                  onChange={set('registrationLink')}
                  type="text"
                  maxLength={500}
                  autoComplete="off"
                />
              </fieldset>

              <fieldset className="submit-section">
                <legend>Activity contact</legend>
                <p className="submit-section-hint">Who runs the activity? This appears on the public listing so people can get in touch.</p>

                <SubmitTextField
                  id="submit-contact"
                  label="Contact name"
                  value={form.contact}
                  onChange={set('contact')}
                  type="text"
                  maxLength={200}
                  autoComplete="off"
                />
                <SubmitTextField
                  id="submit-program-email"
                  label="Contact email"
                  error={errors.programEmail}
                  value={form.programEmail}
                  onChange={set('programEmail')}
                  type="email"
                  maxLength={254}
                  autoComplete="off"
                />
                <SubmitTextField
                  id="submit-phone"
                  label="Contact phone"
                  value={form.phone}
                  onChange={set('phone')}
                  type="tel"
                  maxLength={100}
                  autoComplete="off"
                />
              </fieldset>

              <fieldset className="submit-section">
                <legend>About you <span className="submit-optional">(optional)</span></legend>
                <p className="submit-section-hint">
                  Only so we can reach you if we have questions — never published on the site.
                </p>

                <SubmitTextField
                  id="submit-your-name"
                  label="Your name"
                  value={form.submitterName}
                  onChange={set('submitterName')}
                  type="text"
                  maxLength={100}
                  autoComplete="name"
                />
                <SubmitTextField
                  id="submit-your-email"
                  label="Your email"
                  error={errors.submitterEmail}
                  value={form.submitterEmail}
                  onChange={set('submitterEmail')}
                  type="email"
                  maxLength={254}
                  autoComplete="email"
                />
              </fieldset>

              {/* Honeypot: off-screen and skipped by keyboard/screen readers.
                  Real visitors never fill it; submissions that do are ignored. */}
              <div className="report-hp" aria-hidden="true">
                <label htmlFor="submit-fax">Fax</label>
                <input
                  id="submit-fax"
                  type="text"
                  tabIndex={-1}
                  autoComplete="off"
                  value={fax}
                  onChange={e => setFax(e.target.value)}
                />
              </div>

              {status === 'error' && (
                <p className="report-error" role="alert">{serverError}</p>
              )}

              <div className="submit-actions">
                <button type="submit" className="btn btn-primary" disabled={status === 'sending'}>
                  {status === 'sending' ? 'Sending…' : 'Send for review'}
                </button>
              </div>
            </form>
          </>
        )}
      </div>

      <SiteFooter />
    </div>
  )
}

// ─────────────────────────────────────────────
// APP ROOT
// ─────────────────────────────────────────────
// ─────────────────────────────────────────────
// DISCLAIMER MODAL — shown once before site access
// ─────────────────────────────────────────────
const DISCLAIMER_KEY = 'mnpc_disclaimer_accepted'

function DisclaimerModal({ onAccept }) {
  const btnRef = useRef(null)
  const modalRef = useRef(null)

  useEffect(() => {
    // Start at the top of long notices so the opening paragraphs stay visible.
    const modal = modalRef.current
    if (modal.scrollHeight > modal.clientHeight) modal.focus({ preventScroll: true })
    else btnRef.current.focus({ preventScroll: true })
    // Prevent background scrolling while the modal is up
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    // Focus trap: keep Tab/Shift+Tab cycling inside the modal.
    // Esc accepts the disclaimer (the only available action).
    const handleKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onAccept()
        return
      }
      if (e.key !== 'Tab' || !modalRef.current) return
      const focusables = modalRef.current.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'
      )
      if (focusables.length === 0) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (e.shiftKey && (document.activeElement === first || document.activeElement === modalRef.current)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('keydown', handleKey)
      document.body.style.overflow = prevOverflow
    }
  }, [onAccept])

  return (
    <div
      className="disclaimer-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="disclaimer-title"
      aria-describedby="disclaimer-body"
    >
      <div ref={modalRef} className="disclaimer-modal" tabIndex="-1">
        <img src="/mnpc-logo.svg" width="144" height="50" alt="MN Parkinson’s Connect" />
        <h2 id="disclaimer-title">Important Notice</h2>
        <div id="disclaimer-body" className="disclaimer-body">
          <p>
            The information on this website, including listings and descriptions of exercise programs
            for persons with Parkinson's disease, is provided by the identified organization and is
            for general informational purposes only and is not a substitute for professional medical
            advice, diagnosis, or treatment. Always seek the advice of your physician or other
            qualified healthcare provider with any questions you may have.
          </p>
          <p>
            This website makes no recommendations or representations about the appropriateness or
            quality of any program listed. Inclusion in the database does not imply competency,
            quality of services or endorsement by the site.
          </p>
        </div>
        <button
          ref={btnRef}
          className="btn-accept"
          onClick={onAccept}
        >
          I Understand — Continue
        </button>
      </div>
    </div>
  )
}

export default function App() {
  const [disclaimerAccepted, setDisclaimerAccepted] = useState(() => {
    try { return localStorage.getItem(DISCLAIMER_KEY) === 'true' } catch { return false }
  })
  const hash = useRoute()
  const { path, params } = parseHash(hash)
  const mainRef = useRef(null)

  const handleAcceptDisclaimer = useCallback(() => {
    try { localStorage.setItem(DISCLAIMER_KEY, 'true') } catch {}
    setDisclaimerAccepted(true)
  }, [])

  // Moving between pages starts at main. Query changes must leave focus
  // and scroll position alone while someone is typing or filtering.
  const focusMain = useCallback(() => {
    mainRef.current?.focus({ preventScroll: true })
    window.scrollTo({ top: 0, behavior: 'instant' })
  }, [])
  useEffect(() => {
    if (disclaimerAccepted) focusMain()
  }, [path, disclaimerAccepted, focusMain])

  // WCAG 2.4.2 — update page title on route change
  useEffect(() => {
    const base = 'MN Parkinson\'s Connect'
    if (path === '/search') {
      document.title = `Search Activities — ${base}`
    } else if (path === '/submit') {
      document.title = `Submit an Activity — ${base}`
    } else if (path.startsWith('/activity/')) {
      document.title = `Activity Details — ${base}`
    } else {
      document.title = base
    }
  }, [path])

  if (!disclaimerAccepted) {
    return <DisclaimerModal onAccept={handleAcceptDisclaimer} />
  }

  let page
  if (path === '/search') {
    page = <SearchResults params={params} />
  } else if (path === '/submit') {
    page = <SubmitActivity />
  } else if (path.startsWith('/activity/')) {
    const id = path.replace('/activity/', '')
    page = <ActivityDetail id={id} />
  } else {
    page = <Home onBackToTop={focusMain} />
  }

  return (
    <>
      <a href="#main-content" className="skip-link" onClick={e => {
        // The hash belongs to the router, including on the search page.
        e.preventDefault()
        focusMain()
      }}>
        Skip to main content
      </a>
      <Nav onBackToTop={focusMain} />
      <main
        id="main-content"
        ref={mainRef}
        tabIndex="-1"
      >
        {page}
      </main>
      {path !== '/' && <ScrollToTop />}
    </>
  )
}
