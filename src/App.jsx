import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import MN_ZIP_COORDS from './mnZipCoords'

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
  return todayYMD >= start && todayYMD <= end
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

  const center = filters.coords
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
  return isActiveOnToday(activity, todayYMD) ? activity : null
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

function parseCoordinates(lat, lng) {
  if (lat == null || lng == null || !String(lat).trim() || !String(lng).trim()) return null
  const latitude = Number(lat)
  const longitude = Number(lng)
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? [latitude, longitude] : null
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
      const coords = parseCoordinates(place?.latitude, place?.longitude)
      if (coords) {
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
        const coords = parseCoordinates(data?.[0]?.lat, data?.[0]?.lon)
        if (coords) {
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
  return { coords, loading, error, requestLocation }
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
  forward: () => (
    <svg className="action-arrow" width="16" height="16" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"
      strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M5 12h14m-7-7 7 7-7 7" />
    </svg>
  ),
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

// Auto-match category names to emojis via keyword matching
// Works with any category from Airtable — no hardcoding needed
const EMOJI_KEYWORDS = [
  [/box/i, '🥊'], [/yoga/i, '🧘'], [/exercis|workout|fitness|gym/i, '🏋️'],
  [/support|group|community/i, '🤝'], [/danc/i, '💃'], [/cycl|bik/i, '🚴'],
  [/swim|aqua|pool|water/i, '🏊'], [/walk|hik/i, '🚶'], [/tai.?chi|qigong/i, '🧎'],
  [/pilates|stretch/i, '🤸'], [/music|sing|choir/i, '🎵'], [/art|paint|craft/i, '🎨'],
  [/speech|voice|talk/i, '🗣️'], [/meditat|mindful/i, '🧠'], [/garden/i, '🌱'],
  [/row/i, '🚣'], [/climb/i, '🧗'], [/run|jog/i, '🏃'], [/martial|karate|judo/i, '🥋'],
  [/tennis|racquet|pickleball/i, '🎾'], [/golf/i, '⛳'], [/horse|equine|equestrian/i, '🐴'],
  [/cook|nutrition|food/i, '🍳'], [/read|book/i, '📚'], [/tech|computer/i, '💻'],
  [/game|play/i, '🎲'], [/photo/i, '📷'], [/volunt/i, '❤️'], [/social|meet/i, '👋'],
]
function getCategoryEmoji(name) {
  for (const [pattern, emoji] of EMOJI_KEYWORDS) {
    if (pattern.test(name)) return emoji
  }
  return '✨' // friendly fallback for unmatched categories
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
function Nav() {
  const hash = useRoute()
  const { path } = parseHash(hash)
  const onHome = path === '/' || path === ''
  const onSearch = path === '/search'
  const onSubmit = path === '/submit'
  return (
    <nav className="site-nav" aria-label="Main site navigation">
      <div className="site-nav-inner">
        <a
          href="#/"
          className="site-brand"
          aria-label="MN Parkinson's Connect home"
          aria-current={onHome ? 'page' : undefined}
        >
          <span className="site-brand-mark" aria-hidden="true">MN</span>
          <span className="site-brand-name">Parkinson's <strong>Connect</strong><small>Minnesota</small></span>
        </a>
        <div className="site-nav-links">
          <a
            href="#/search"
            className="site-nav-link site-nav-link-primary"
            aria-current={onSearch ? 'page' : undefined}
          >
            Find activities <Icon.forward />
          </a>
          <a
            href="#/submit"
            className="site-nav-link site-nav-link-secondary"
            aria-current={onSubmit ? 'page' : undefined}
          >
            Submit an activity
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
      <strong>MN Parkinson's Connect</strong> — Helping you connect with community.<br />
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
// gradient backdrop shows until then. Skipped entirely for visitors with
// data-saver enabled (the caller already skips it for reduced motion).
function HeroVideo() {
  const [ready, setReady] = useState(() => document.readyState === 'complete')
  const [paused, setPaused] = useState(false)
  const videoRef = useRef(null)

  useEffect(() => {
    if (ready) return
    const onLoad = () => setReady(true)
    window.addEventListener('load', onLoad)
    if (document.readyState === 'complete') setReady(true)
    return () => window.removeEventListener('load', onLoad)
  }, [ready])

  if (!ready || navigator.connection?.saveData) return null

  const toggle = () => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) {
      v.play().catch(() => {})
      setPaused(false)
    } else {
      v.pause()
      setPaused(true)
    }
  }

  return (
    <>
      <div className="home-video" aria-hidden="true">
        <video
          ref={videoRef}
          src="/serene.mp4"
          autoPlay
          muted
          loop
          playsInline
          disablePictureInPicture
          onCanPlay={e => e.currentTarget.classList.add('can-play')}
        />
      </div>
      {/* WCAG 2.2.2 — auto-playing motion needs a visible way to stop it */}
      <button
        type="button"
        className="home-video-toggle"
        onClick={toggle}
        aria-label={paused ? 'Play background video' : 'Pause background video'}
      >
        {paused ? <Icon.play /> : <Icon.pause />}
      </button>
    </>
  )
}

function Home() {
  const [zip, setZip] = useState('')
  const [zipError, setZipError] = useState('')
  const zipInputRef = useRef(null)
  const [types, setTypes] = useState([])
  const [typeEmojis, setTypeEmojis] = useState({})
  const [activityCount, setActivityCount] = useState(null)
  const [categoryStatus, setCategoryStatus] = useState('loading')
  const [categoryRequest, setCategoryRequest] = useState(0)
  const { coords: userCoords, loading: locLoading, error: locError, requestLocation } = useUserLocation()
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  )

  // When user allows location on home, go straight to search with "near you"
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

  useEffect(() => {
    let cancelled = false
    setCategoryStatus('loading')
    fetchCatalog().then(acts => {
      if (cancelled) return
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
      setTypes(withoutHidden([...seen], HIDDEN_ACTIVITY_TYPES).sort())
      setTypeEmojis(emojis)
      setActivityCount(acts.length)
      setCategoryStatus('ready')
    }).catch(() => {
      if (!cancelled) setCategoryStatus('error')
    })
    return () => { cancelled = true }
  }, [categoryRequest])

  const handleSearch = (e) => {
    e.preventDefault()
    const zipValid = normalizeZip(zip)
    if (!zipValid) {
      setZipError('Enter a 5-digit ZIP code to search nearby.')
      zipInputRef.current?.focus()
      return
    }
    setZipError('')
    const p = new URLSearchParams()
    p.set('zip', zipValid)
    navigate(`#/search?${p.toString()}`)
  }

  return (
    <div className="home-page">
      <section className="home-hero" aria-labelledby="home-title">
        <div className="home-hero-media">
          {!prefersReducedMotion && <HeroVideo />}
        </div>
        <div className="home-hero-wash" aria-hidden="true" />
        <div className="home-hero-inner">
          <div className="home-hero-copy">
            <h1 id="home-title">Find your <em>community</em> in Minnesota.</h1>
            <p>Discover activities, support groups, and local connections for people with Parkinson's and their caregivers across the state.</p>
            <div className="home-hero-links">
              <a href="#/search" className="home-browse-all"><span>Browse all activities</span><Icon.forward /></a>
              <button
                type="button"
                className="home-category-jump"
                onClick={() => {
                  document.getElementById('home-categories-title')?.focus({ preventScroll: true })
                  document.getElementById('home-categories')?.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth', block: 'start' })
                }}
              >
                <span>Explore activity types</span><Icon.forward />
              </button>
            </div>
          </div>

          <div className="home-finder-card">
            <h2>Find activities near you</h2>
            <form noValidate onSubmit={handleSearch}>
              <label htmlFor="home-zip">ZIP code</label>
              <div className="home-zip-row">
                <input
                  ref={zipInputRef}
                  id="home-zip"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]{5}"
                  placeholder="e.g. 55401"
                  autoComplete="postal-code"
                  value={zip}
                  onChange={e => { setZip(e.target.value); setZipError('') }}
                  maxLength={5}
                  aria-invalid={zipError ? true : undefined}
                  aria-describedby={zipError ? 'home-zip-error' : undefined}
                />
                <button type="submit" className="home-zip-submit">Search by ZIP</button>
              </div>
              {zipError && <p id="home-zip-error" className="home-search-error" role="alert">{zipError}</p>}
            </form>
            <div className="home-search-divider" aria-hidden="true"><span>or</span></div>
            <button
              type="button"
              onClick={requestLocation}
              disabled={locLoading}
              className="home-location-action"
              aria-describedby={locError ? 'home-loc-error' : undefined}
            >
              <Icon.location /> {locLoading ? 'Finding your location…' : 'Use my location'}
            </button>
            {locError && <p id="home-loc-error" className="home-search-error" role="alert">{locError}</p>}
          </div>
        </div>
      </section>

      <section id="home-categories" className="home-categories" aria-labelledby="home-categories-title">
        <div className="home-categories-inner">
          <div className="home-categories-heading">
            <div>
              <h2 id="home-categories-title" tabIndex="-1">Explore by activity type</h2>
              {activityCount > 0 && <p>{activityCount} {activityCount === 1 ? 'activity' : 'activities'} across Minnesota</p>}
            </div>
            <a href="#/search" className="home-categories-all"><span>View all activities</span><Icon.forward /></a>
          </div>
          {categoryStatus === 'loading' ? (
            <div className="home-category-state" role="status"><div className="spinner" aria-hidden="true" /><p>Loading activity types…</p></div>
          ) : categoryStatus === 'error' ? (
            <div className="home-category-state" role="alert">
              <h3>We couldn't load activity types right now.</h3>
              <p>Please try again in a moment.</p>
              <button type="button" className="home-state-action" onClick={() => setCategoryRequest(n => n + 1)}>Try again</button>
            </div>
          ) : types.length > 0 ? (
            <div className="home-category-grid">
              {types.map(type => (
                <button
                  type="button"
                  key={type}
                  className="home-category-card"
                  aria-label={`Find ${type} activities`}
                  onClick={() => navigate(`#/search?type=${encodeURIComponent(type)}`)}
                >
                  <span className="home-category-icon" aria-hidden="true">{typeEmojis[type] || getCategoryEmoji(type)}</span>
                  <span className="home-category-name">{type}</span>
                  <Icon.forward />
                </button>
              ))}
            </div>
          ) : (
            <div className="home-category-state">
                <h3>{activityCount === 0 ? 'No activities are listed yet.' : "Activity types aren't available right now."}</h3>
              <p>{activityCount === 0 ? 'Know of a local activity? You can suggest one for the directory.' : 'You can still browse all activities.'}</p>
              <a className="home-state-action" href={activityCount === 0 ? '#/submit' : '#/search'}>{activityCount === 0 ? 'Submit an activity' : 'Browse all activities'}</a>
            </div>
          )}
        </div>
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

class SearchLocationError extends Error {}

async function resolveSearchLocation(params) {
  const zip = params.get('zip')?.trim()
  const hasCoordinates = params.has('lat') || params.has('lng')
  let coords = parseCoordinates(params.get('lat'), params.get('lng'))
  let label = 'near you'

  if (!coords && zip) {
    if (!normalizeZip(zip)) throw new SearchLocationError('Enter a five-digit ZIP code to search nearby.')
    coords = await getZipCoords(zip)
    if (!coords) throw new SearchLocationError(`We couldn't locate ZIP code ${zip}.`)
    label = `near ${zip}`
  }
  if (!coords) {
    if (hasCoordinates) throw new SearchLocationError("We couldn't use the location in this link.")
    return null
  }

  const requestedDistance = Number(params.get('distance'))
  const distance = requestedDistance >= DISTANCE_MIN && requestedDistance <= DISTANCE_MAX
    ? requestedDistance : DISTANCE_DEFAULT
  return { coords, distance, summary: `${label} within ${distance} mi` }
}

function paramToArray(val) {
  if (!val || typeof val !== 'string') return []
  return val.split(',').map(s => s.trim()).filter(Boolean)
}

const EMPTY_FILTER_OPTIONS = { activityType: [], intensity: [], cost: [], format: [], daysOfWeek: [] }

// Default options so sidebar always shows full lists even when initial results are filtered (e.g. from home page by activity type)
const DEFAULT_FILTER_OPTIONS = {
  activityType: ['Boxing', 'Yoga', 'Support Group'],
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

function unionActivityTypes(...lists) {
  return withoutHidden(unionSortedStrings(...lists), HIDDEN_ACTIVITY_TYPES)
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
function FilterGroupMulti({ title, options, value, onChange, initialVisible = 6, compact = false }) {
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
    <fieldset className={compact ? 'filter-group filter-group-compact' : 'filter-group'}>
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

function SearchResults({ params, returnSelection }) {
  const [activities, setActivities] = useState([])
  const [locationSummary, setLocationSummary] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [filterOptions, setFilterOptions] = useState(EMPTY_FILTER_OPTIONS)
  const [showFilters, setShowFilters] = useState(false)
  const { coords: userCoords, loading: locLoading, error: locError, requestLocation } = useUserLocation()
  const filterDialogRef = useRef(null)
  const filterToggleRef = useRef(null)
  const desktopZipRef = useRef(null)
  const mobileZipRef = useRef(null)
  const locationRequestPendingRef = useRef(false)
  const resultsHeadingRef = useRef(null)
  const pendingReturn = useRef(returnSelection)
  const [zipError, setZipError] = useState(false)

  // filter state (multi-select as arrays)
  const [q, setQ] = useState(params.get('q') || '')
  const [zip, setZip] = useState((params.get('zip') || '').trim())
  const [locationMode, setLocationMode] = useState(() =>
    params.get('lat') && params.get('lng') ? 'coords' : params.get('zip') ? 'zip' : 'none'
  )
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

  const latestLoadRef = useRef(0)
  const load = useCallback(async () => {
    const requestId = ++latestLoadRef.current
    setLoading(true)
    setError(null)
    try {
      const typeParam = params.get('type')
      const intensityParam = params.get('intensity')
      const costParam = params.get('cost')
      const formatParam = params.get('format')
      const daysParam = params.get('days')
      const location = await resolveSearchLocation(params)
      const data = await fetchActivities({
        q: params.get('q') || undefined,
        coords: location?.coords,
        type: typeParam ? withoutHidden(paramToArray(typeParam), HIDDEN_ACTIVITY_TYPES) : undefined,
        intensity: intensityParam ? withoutHidden(paramToArray(intensityParam), HIDDEN_INTENSITIES) : undefined,
        cost: costParam ? paramToArray(costParam) : undefined,
        format: formatParam ? paramToArray(formatParam) : undefined,
        daysOfWeek: daysParam ? paramToArray(daysParam) : undefined,
        maxDistance: location?.distance,
      })
      if (requestId === latestLoadRef.current) {
        setActivities(data)
        setLocationSummary(location?.summary || '')
      }
    } catch(e) {
      if (requestId === latestLoadRef.current) setError(e)
    } finally {
      if (requestId === latestLoadRef.current) setLoading(false)
    }
  }, [params.toString()])

  useEffect(() => {
    load()
    return () => { latestLoadRef.current++ }
  }, [load])

  useEffect(() => {
    const selection = pendingReturn.current
    if (loading || !selection) return
    pendingReturn.current = null
    // Do not interrupt someone who started using the finder while results loaded.
    if (document.activeElement !== document.getElementById('main-content')) return
    const link = document.getElementById(`finder-result-${selection.id}`)
    if (!link) {
      focusResultsHeading()
      return
    }
    link.focus({ preventScroll: true })
    const navBottom = document.querySelector('.site-nav')?.getBoundingClientRect().bottom || 0
    const top = Math.max(navBottom + 8, Math.min(selection.top, window.innerHeight - link.offsetHeight - 8))
    window.scrollBy({ top: link.getBoundingClientRect().top - top, behavior: 'instant' })
  }, [loading])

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
    setZipError(false)
    setLocationMode(params.get('lat') && params.get('lng') ? 'coords' : params.get('zip') ? 'zip' : 'none')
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

  useEffect(() => {
    if (!userCoords || !locationRequestPendingRef.current) return
    locationRequestPendingRef.current = false
    setLocationMode('coords')
    setZip('')
    setZipError(false)
    setMaxDistance(distance => distance ?? DISTANCE_DEFAULT)
  }, [userCoords])

  useEffect(() => {
    const media = window.matchMedia('(min-width: 701px)')
    const closeOnDesktop = () => {
      if (media.matches && filterDialogRef.current?.open) filterDialogRef.current.close()
    }
    media.addEventListener('change', closeOnDesktop)
    return () => media.removeEventListener('change', closeOnDesktop)
  }, [])

  const closeFilters = () => {
    if (filterDialogRef.current?.open) filterDialogRef.current.close()
    setShowFilters(false)
  }

  function focusResultsHeading() {
    resultsHeadingRef.current?.focus({ preventScroll: true })
    resultsHeadingRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' })
  }

  const cancelFilters = () => {
    locationRequestPendingRef.current = false
    setZip((params.get('zip') || '').trim())
    setZipError(false)
    setLocationMode(params.get('lat') && params.get('lng') ? 'coords' : params.get('zip') ? 'zip' : 'none')
    setSelType(withoutHidden(paramToArray(params.get('type')), HIDDEN_ACTIVITY_TYPES))
    setSelIntensity(withoutHidden(paramToArray(params.get('intensity')), HIDDEN_INTENSITIES))
    setSelCost(paramToArray(params.get('cost')))
    setSelFormat(paramToArray(params.get('format')))
    setSelDays(paramToArray(params.get('days')))
    const distance = Number(params.get('distance'))
    setMaxDistance(params.get('zip') || params.get('lat')
      ? distance >= DISTANCE_MIN && distance <= DISTANCE_MAX ? distance : DISTANCE_DEFAULT
      : null)
    closeFilters()
  }

  const openFilters = () => {
    if (!filterDialogRef.current?.open) filterDialogRef.current?.showModal()
    setShowFilters(true)
  }

  const changeSearchZip = () => {
    const mobile = window.matchMedia('(max-width: 700px)').matches
    if (mobile) openFilters()
    const input = mobile ? mobileZipRef.current : desktopZipRef.current
    input?.focus()
    input?.select()
  }

  const searchStatewide = () => {
    const next = new URLSearchParams(params)
    for (const key of ['zip', 'lat', 'lng', 'distance']) next.delete(key)
    const query = next.toString()
    resultsHeadingRef.current?.focus({ preventScroll: true })
    navigate(`#/search${query ? `?${query}` : ''}`)
  }

  const handleZipChange = event => {
    locationRequestPendingRef.current = false
    const next = event.target.value.replace(/\D/g, '').slice(0, 5)
    setZip(next)
    setLocationMode(next ? 'zip' : 'none')
    setZipError(false)
    if (next && maxDistance == null) setMaxDistance(DISTANCE_DEFAULT)
  }

  const handleUseLocation = () => {
    locationRequestPendingRef.current = true
    requestLocation()
  }

  const applyFilters = () => {
    locationRequestPendingRef.current = false
    const cleanedZip = zip.trim()
    if (locationMode === 'zip' && !/^\d{5}$/.test(cleanedZip)) {
      setZipError(true)
      ;(filterDialogRef.current?.open ? mobileZipRef : desktopZipRef).current?.focus()
      return
    }

    const next = new URLSearchParams()
    if (q.trim()) next.set('q', q.trim())
    if (locationMode === 'zip') {
      next.set('zip', cleanedZip)
      next.set('distance', String(maxDistance ?? DISTANCE_DEFAULT))
    } else if (locationMode === 'coords') {
      const coords = userCoords || (params.get('lat') && params.get('lng')
        ? [params.get('lat'), params.get('lng')]
        : null)
      if (coords) {
        next.set('lat', String(coords[0]))
        next.set('lng', String(coords[1]))
        next.set('distance', String(maxDistance ?? DISTANCE_DEFAULT))
      }
    }
    if (selType.length) next.set('type', selType.join(','))
    if (selIntensity.length) next.set('intensity', selIntensity.join(','))
    if (selCost.length) next.set('cost', selCost.join(','))
    if (selFormat.length) next.set('format', selFormat.join(','))
    if (selDays.length) next.set('days', selDays.join(','))

    const query = next.toString()
    if (query !== params.toString()) navigate(`#/search${query ? `?${query}` : ''}`)
    else if (error instanceof SearchLocationError) load()
    closeFilters()
  }

  const clearFilters = () => {
    locationRequestPendingRef.current = false
    setSelType([]); setSelIntensity([]); setSelCost([])
    setSelFormat([]); setSelDays([]); setZip(''); setQ('')
    setLocationMode('none'); setMaxDistance(null); setZipError(false)
    if (params.toString()) navigate('#/search')
    closeFilters()
  }

  const removeAppliedFilter = (key, value) => {
    const next = new URLSearchParams(params.toString())
    const remaining = paramToArray(next.get(key)).filter(item => item !== value)
    if (remaining.length) next.set(key, remaining.join(','))
    else next.delete(key)
    navigate(`#/search${next.toString() ? `?${next}` : ''}`)
  }

  const appliedFilterCount = ['type', 'intensity', 'cost', 'format', 'days']
    .reduce((count, key) => count + paramToArray(params.get(key)).length, 0)
  const activeFilterCount = appliedFilterCount + (params.get('zip') || params.get('lat') ? 1 : 0)
  const hasAppliedSearch = activeFilterCount > 0 || Boolean(params.get('q'))
  const locationError = error instanceof SearchLocationError ? error.message : ''
  const zipMessage = zipError ? 'Enter a five-digit ZIP code.'
    : locationMode === 'zip' && zip === params.get('zip') ? locationError : ''
  const hasDraftLocation = locationMode === 'zip' && /^\d{5}$/.test(zip)
    || locationMode === 'coords' && Boolean(userCoords || params.get('lat'))
  const canClearDraft = Boolean(q || zip || locationMode === 'coords'
    || selType.length || selIntensity.length || selCost.length || selFormat.length || selDays.length)

  const activeChips = ['type', 'intensity', 'cost', 'format', 'days'].flatMap(key =>
    paramToArray(params.get(key)).map(value => ({ key, value }))
  )

  const renderFilterControls = (idPrefix, mobile = false) => (
    <form className="finder-filter-form" noValidate onSubmit={event => { event.preventDefault(); applyFilters() }}>
      <div className="finder-filter-heading">
        <div>
          <h2 id={`${idPrefix}-title`}>Filters &amp; location</h2>
        </div>
        {mobile && (
          <button type="button" className="finder-sheet-close" onClick={cancelFilters} aria-label="Close filters">
            <span aria-hidden="true">×</span>
          </button>
        )}
      </div>
      <div className="finder-filter-content">
        <fieldset className="finder-location">
          <legend className="filter-title">Location</legend>
          <label className="finder-field-label" htmlFor={`${idPrefix}-zip`}>ZIP code</label>
          <div className="finder-location-inputs">
            <input
              id={`${idPrefix}-zip`}
              ref={mobile ? mobileZipRef : desktopZipRef}
              className="finder-zip-input"
              type="text"
              inputMode="numeric"
              pattern="[0-9]{5}"
              autoComplete="postal-code"
              placeholder="e.g. 55401"
              value={zip}
              onChange={handleZipChange}
              maxLength={5}
              aria-invalid={zipMessage ? true : undefined}
              aria-describedby={zipMessage ? `${idPrefix}-zip-error` : undefined}
            />
            <button type="button" className="finder-location-button" onClick={handleUseLocation} disabled={locLoading}>
              <Icon.location />
              <span>{locLoading ? 'Locating…' : 'Use my location'}</span>
            </button>
          </div>
          {zipMessage && <p id={`${idPrefix}-zip-error`} className="finder-field-error" role={zipError ? 'alert' : undefined}>{zipMessage}</p>}
          {locError && <p className="finder-field-error" role="alert">{locError}</p>}
          {locationMode === 'coords' && (
            <p className="finder-location-status" role="status">Current location selected. Apply filters to search nearby.</p>
          )}
          {locationMode !== 'none' && (
            <button
              type="button"
              className="finder-clear-location"
              onClick={() => { setLocationMode('none'); setZip(''); setMaxDistance(null); setZipError(false) }}
            >
              Clear location
            </button>
          )}
          {hasDraftLocation && (
            <div className="finder-distance">
              <label className="distance-slider-label" htmlFor={`${idPrefix}-distance`}>
                Search within <strong>{maxDistance ?? DISTANCE_DEFAULT} miles</strong>
              </label>
              <input
                id={`${idPrefix}-distance`}
                type="range"
                className="distance-slider"
                min={DISTANCE_MIN}
                max={DISTANCE_MAX}
                step={5}
                value={maxDistance ?? DISTANCE_DEFAULT}
                onChange={event => setMaxDistance(Number(event.target.value))}
                aria-valuetext={`${maxDistance ?? DISTANCE_DEFAULT} miles`}
              />
              <div className="distance-ticks" aria-label="Quick distance choices">
                {DISTANCE_QUICK.map(miles => (
                  <button
                    key={miles}
                    type="button"
                    className={`distance-tick ${(maxDistance ?? DISTANCE_DEFAULT) === miles ? 'active' : ''}`}
                    aria-pressed={(maxDistance ?? DISTANCE_DEFAULT) === miles}
                    onClick={() => setMaxDistance(miles)}
                  >
                    {miles} mi
                  </button>
                ))}
              </div>
            </div>
          )}
        </fieldset>
        <div className="finder-filter-groups">
          <FilterGroupMulti title="Activity type" options={unionActivityTypes(filterOptions.activityType, DEFAULT_FILTER_OPTIONS.activityType)} value={selType} onChange={setSelType} initialVisible={6} />
          <FilterGroupMulti compact title="Intensity" options={unionIntensities(filterOptions.intensity, DEFAULT_FILTER_OPTIONS.intensity)} value={selIntensity} onChange={setSelIntensity} initialVisible={5} />
          <FilterGroupMulti compact title="Cost" options={unionSortedStrings(filterOptions.cost, DEFAULT_FILTER_OPTIONS.cost)} value={selCost} onChange={setSelCost} initialVisible={5} />
          <FilterGroupMulti compact title="Format" options={unionSortedStrings(filterOptions.format, DEFAULT_FILTER_OPTIONS.format)} value={selFormat} onChange={setSelFormat} initialVisible={5} />
          <FilterGroupMulti compact title="Days of week" options={unionDaysOfWeek(filterOptions.daysOfWeek, DEFAULT_FILTER_OPTIONS.daysOfWeek)} value={selDays} onChange={setSelDays} initialVisible={7} />
        </div>
      </div>
      <div className="finder-filter-actions">
        {canClearDraft && <button type="button" className="finder-reset" onClick={clearFilters}>Clear all</button>}
        <button type="submit" className="btn btn-primary" disabled={locLoading}>Apply filters</button>
      </div>
    </form>
  )

  return (
    <div className="finder-page">
      <header className="search-header">
        <div className="finder-search-heading">
          <h1>Find an activity that fits your life</h1>
          <p>Search local programs, then narrow results by location, schedule, cost, and more.</p>
        </div>
        <form
          className="search-header-inner"
          role="search"
          onSubmit={event => { event.preventDefault(); applyFilters() }}
        >
          <label className="finder-search-label" htmlFor="search-q">What are you looking for?</label>
          <div className="finder-search-controls">
            <input
              id="search-q"
              className="q-input"
              type="search"
              placeholder="Try boxing, yoga, or a place"
              value={q}
              onChange={event => setQ(event.target.value)}
              autoComplete="off"
            />
            <button type="submit" className="btn btn-primary" disabled={locLoading}>Search activities</button>
            <button
              ref={filterToggleRef}
              type="button"
              className="btn btn-outline btn-filter-toggle"
              aria-expanded={showFilters}
              aria-controls="mobile-filters"
              onClick={openFilters}
            >
              Filters &amp; location
              {activeFilterCount > 0 && <span className="filter-badge" aria-label={`${activeFilterCount} active`}>{activeFilterCount}</span>}
            </button>
          </div>
          <a href="#results-heading" className="skip-link finder-skip-results" onClick={event => {
            event.preventDefault()
            focusResultsHeading()
          }}>
            Skip to results
          </a>
        </form>
      </header>

      <dialog
        id="mobile-filters"
        ref={filterDialogRef}
        className="finder-sheet"
        aria-labelledby="mobile-filters-title"
        onCancel={event => { event.preventDefault(); cancelFilters() }}
        onClose={() => {
          setShowFilters(false)
          if (window.matchMedia('(max-width: 700px)').matches) filterToggleRef.current?.focus()
        }}
      >
        {renderFilterControls('mobile-filters', true)}
      </dialog>

      <div className="results-layout">
        <aside className="finder-sidebar" aria-labelledby="desktop-filters-title">
          {renderFilterControls('desktop-filters')}
        </aside>

        {/* Results */}
        <section className="finder-results" aria-labelledby="results-heading">
          <div className="finder-results-title">
            <h2 id="results-heading" className="results-heading" tabIndex={-1} ref={resultsHeadingRef}>
              {hasAppliedSearch ? 'Activities that match your search' : 'All activities'}
            </h2>
          </div>
          {loading ? (
            <div className="state-msg" role="status"><div className="spinner" aria-hidden="true"/><p>Loading activities…</p></div>
          ) : locationError ? (
            <div className="state-msg" role="alert">
              <p><strong>{locationError}</strong></p>
              <p>Enter another ZIP code or search statewide with your current filters.</p>
              <div className="finder-location-recovery">
                <button type="button" className="btn btn-primary" onClick={changeSearchZip}>Change ZIP code</button>
                <button type="button" className="btn btn-outline" onClick={searchStatewide}>Search statewide</button>
              </div>
            </div>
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
              <div aria-live="polite" aria-atomic="true">
                <p className="results-meta">
                  <strong>{activities.length}</strong> {activities.length === 1 ? 'activity' : 'activities'} found
                  {locationSummary && ` ${locationSummary}`}
                </p>
              </div>
              {activeChips.length > 0 && (
                <div className="active-chips" aria-label="Active filters">
                  {activeChips.map(({ key, value }) => (
                    <button key={`${key}-${value}`} type="button" className="chip" onClick={() => removeAppliedFilter(key, value)} aria-label={`Remove ${value} filter`}>
                      {value} <span className="chip-x" aria-hidden="true">×</span>
                    </button>
                  ))}
                  {activeChips.length > 1 && (
                    <button type="button" className="chip finder-chip-clear" onClick={clearFilters}>
                      Clear all
                    </button>
                  )}
                </div>
              )}
              {activities.length === 0 ? (
                <div className="empty-state">
                  <div className="empty-state-icon" aria-hidden="true">🔍</div>
                  <h2>No activities found</h2>
                  <p>Try another search, choose a wider distance, or clear your filters to see more options.</p>
                  {hasAppliedSearch && <button type="button" className="btn btn-primary" onClick={clearFilters}>Show all activities</button>}
                </div>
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
  const openResult = event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    const link = event.currentTarget
    // Keep the return point on this specific finder history entry, including its filters.
    const finderSelection = { id: a.id, top: link.getBoundingClientRect().top }
    window.history.replaceState({ ...window.history.state, finderSelection }, '')
    navigate(link.hash)
    window.history.replaceState({ ...window.history.state, fromFinder: true }, '')
  }
  const types = Array.isArray(a.type) ? a.type.join(' · ') : a.type
  const cost = a.costCategory || a.costDisplay
  const venue = a.format === 'Virtual' ? 'Online' : a.location
  const address = a.address || (!venue && a.zip)
  const schedule = a.schedule || a.daysOfWeek
  // Some organizers supply a time with no day, others include the entire
  // weekly schedule. Show the day field when it adds information.
  const showDays = a.schedule && a.daysOfWeek && a.daysOfWeek.split(', ').some(
    day => !a.schedule.toLowerCase().includes(day.toLowerCase())
  )

  return (
    <li className="activity-card result-card">
      <div className="result-card-heading">
        {types && <p className="result-card-type">{types}</p>}
        <h2 className="card-name">
          <a id={`finder-result-${a.id}`} className="card-link" href={`#/activity/${a.id}`} onClick={openResult}>
            {a.name}<span className="sr-only"> — view details</span>
          </a>
        </h2>
        {cost && <span className={`result-card-cost ${cost === 'Free' ? 'is-free' : ''}`}>
          <span className="sr-only">Cost: </span>{cost}
        </span>}
      </div>
      {schedule && <div className="result-card-fact">
        <Icon.clock />
        <div><span className="sr-only">Schedule: </span>
          {showDays && <span className="result-card-days">{a.daysOfWeek} · </span>}{schedule}
        </div>
      </div>}
      {(venue || address || a.dist != null) && <div className="result-card-fact">
        <Icon.pin />
        <div>
          {venue && <span>{venue}</span>}
          {a.dist != null && <span className="result-card-distance">{venue ? ' · ' : ''}{a.dist.toFixed(1)} mi away</span>}
          {address && address !== venue && <span className="result-card-address">{address}</span>}
        </div>
      </div>}
      <div className="result-card-footer">
        <span>{[a.format, a.intensity && `${a.intensity} intensity`].filter(Boolean).join(' · ')}</span>
        <span className="result-card-details" aria-hidden="true">View details <span>→</span></span>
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

  const backToResults = () => {
    if (window.history.state?.fromFinder) window.history.back()
    else navigate('#/search')
  }

  useEffect(() => {
    let current = true
    setLoading(true)
    setError(null)
    fetchActivityById(id)
      .then(record => { if (current) setActivity(record) })
      .catch(e => { if (current) setError(e.message) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [id])

  useEffect(() => () => {
    if (copyResetRef.current) clearTimeout(copyResetRef.current)
  }, [])

  // WCAG 2.4.2 — set specific page title once activity name is known
  useEffect(() => {
    if (activity?.name) {
      document.title = `${activity.name} — MN Parkinson's Connect`
    }
  }, [activity])

  if (loading) return <div className="state-msg" role="status" style={{padding:'4rem'}}><div className="spinner" aria-hidden="true"/><p>Loading activity details…</p></div>
  if (error || !activity) return (
    <div className="state-msg state-msg-error" role="alert" style={{padding:'4rem'}}>
      <p><strong>We couldn't load this activity.</strong></p>
      <p style={{marginTop:'0.5rem',fontSize:'0.9rem'}}>The link may be out of date or the activity is no longer listed.</p>
      <button type="button" className="state-msg-action" onClick={backToResults}>
        <Icon.back /> Back to search
      </button>
    </div>
  )
  const a = activity
  const types = Array.isArray(a.type) ? a.type.join(' · ') : a.type

  // Derived view data — keeps the JSX below readable.
  const phones = splitPhones(a.phone)
  const scheduleGroups = parseSchedule(a.schedule)
  const websiteRaw = String(a.website || '').trim()
  const websiteUrl = websiteRaw && !/^(n\/?a|none|tbd|-|—)$/i.test(websiteRaw)
    ? safeHttpUrl(websiteRaw)
    : null
  const registrationRaw = String(a.registrationLink || '').trim()
  // Some activities use the Registration Link field to hold an email
  // ("email me to sign up"). Check for an email BEFORE trying to parse a
  // URL — "person@example.com" also parses as a valid https URL with a
  // username, which used to win and produce a broken "Register now" link.
  const registrationEmail = (() => {
    const s = registrationRaw.replace(/^mailto:/i, '').trim()
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null
  })()
  const registrationUrl = registrationEmail ? null : safeHttpUrl(registrationRaw)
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
    const url = window.location.href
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
      <div className="detail-wrap listing-page">
        <div className="detail-topbar">
          <button className="detail-back" onClick={backToResults}>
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

        <header className="listing-intro">
          {types && <p className="listing-type">{types}</p>}
          <h1 className="detail-title">{a.name}</h1>
          {(a.format === 'Virtual' || a.location) && (
            <p className="listing-venue"><Icon.pin /> {a.format === 'Virtual' ? 'Online activity' : a.location}</p>
          )}
          <div className="listing-meta">
            {a.format && <span>{a.format}</span>}
            {a.status === 'Active' && <span className="listing-active">Active</span>}
          </div>
        </header>

        <div className="detail-grid">
          <aside aria-label={(registrationUrl || registrationEmail) ? 'Cost and registration' : 'Cost'}>
            <div className="sidebar-card cost-register-card">
              <h2 className="sidebar-card-title">Cost</h2>
              <div className="cost-display">
                {a.costCategory === 'Free' ? (
                  <>
                    <span className="cost-free">Free</span>
                    {a.costDisplay && a.costDisplay !== 'Free' && <span className="cost-detail">{a.costDisplay}</span>}
                  </>
                ) : (
                  <>
                    {a.costDisplay && a.costCategory && String(a.costCategory).trim() !== String(a.costDisplay).trim() && (
                      <span className="cost-category">{a.costCategory}</span>
                    )}
                    <span className="cost-detail">{a.costDisplay || a.costCategory || 'Contact the organizer for pricing'}</span>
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
              {!registrationUrl && registrationEmail && (
                <a
                  href={`mailto:${registrationEmail}?subject=${encodeURIComponent('Sign-up: ' + a.name)}`}
                  className="register-cta"
                  aria-label={`Email ${registrationEmail} to register for ${a.name}`}
                >
                  <Icon.mail />
                  <span>Email to register</span>
                </a>
              )}

              {websiteUrl && (
                <p className="more-info">
                  {registrationUrl ? 'More info: ' : 'Learn more: '}
                  <a href={websiteUrl} target="_blank" rel="noopener noreferrer">
                    {getDisplayDomain(websiteUrl)}<ExtLink />
                  </a>
                </p>
              )}
            </div>
          </aside>
          <div className="listing-information">
            <section className="info-card" aria-labelledby="schedule-heading">
              <h2 id="schedule-heading">Schedule</h2>
              {scheduleGroups ? (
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
                <>
                  <Row label="Days" value={a.daysOfWeek} />
                  <Row label="Schedule" value={a.schedule} preserveNewlines />
                </>
              )}
              <Row label="Time of day" value={a.timeOfDay} />
              <Row label="Intensity" value={a.intensity} />
              <Row label="Format" value={a.format} />
              <Row label="Caregiver friendly" value={a.caregiverFriendly} />
            </section>

            {showHowToAttend && (
              <section className="info-card" aria-labelledby="attend-heading">
                <h2 id="attend-heading">How to attend</h2>
                <div className="attend-content">{renderInstructionTextWithLinks(howToAttendText)}</div>
              </section>
            )}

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
                  hint='e.g. "Tuesdays 10–11 AM" or "1st and 3rd Thursdays, 6:30 PM"'
                  value={form.schedule}
                  onChange={set('schedule')}
                  type="text"
                  maxLength={1000}
                />

                <div className="submit-row">
                  <SubmitTextField
                    id="submit-start-date"
                    label="Start date"
                    hint="Only for programs that run for a limited time."
                    value={form.startDate}
                    onChange={set('startDate')}
                    type="date"
                  />
                  <SubmitTextField
                    id="submit-end-date"
                    label="End date"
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
  const modalRef = useRef(null)

  useEffect(() => {
    const dialog = modalRef.current
    dialog.showModal()
    return () => dialog.close()
  }, [])

  return (
    <dialog
      ref={modalRef}
      className="disclaimer-modal"
      onCancel={event => event.preventDefault()}
      aria-labelledby="disclaimer-title"
    >
        <p className="disclaimer-brand">MN Parkinson’s Connect</p>
        <h2 id="disclaimer-title" tabIndex={-1} autoFocus>Before you explore</h2>
        <p className="disclaimer-summary">
          Organizations provide these listings for general information. Listing a program here does not mean we endorse it.
          Ask your healthcare provider which activities are right for you.
        </p>
        <details className="disclaimer-body">
          <summary>Read the full notice</summary>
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
        </details>
        <p className="disclaimer-acknowledgement">By continuing, you acknowledge this notice.</p>
        <button
          className="btn-accept"
          onClick={onAccept}
        >
          Continue to activities
        </button>
    </dialog>
  )
}

export default function App() {
  const [disclaimerAccepted, setDisclaimerAccepted] = useState(() => {
    try { return localStorage.getItem(DISCLAIMER_KEY) === 'true' } catch { return false }
  })
  const hash = useRoute()
  const { path, params } = parseHash(hash)
  const mainRef = useRef(null)
  const previousPath = useRef(path)

  const handleAcceptDisclaimer = useCallback(() => {
    try { localStorage.setItem(DISCLAIMER_KEY, 'true') } catch {}
    setDisclaimerAccepted(true)
  }, [])

  // Move focus to main on every route change so screen-reader users
  // start at the new page content (not stuck on the previous page's
  // last-focused element). Also fires once after the disclaimer is
  // dismissed so users land in the content, not at document.body.
  useEffect(() => {
    if (disclaimerAccepted && mainRef.current) {
      mainRef.current.focus({ preventScroll: true })
      if (previousPath.current !== path) window.scrollTo({ top: 0, behavior: 'instant' })
    }
    previousPath.current = path
  }, [path, disclaimerAccepted])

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
  if (path === '/' || path === '') {
    page = <Home />
  } else if (path === '/search') {
    const selection = window.history.state?.finderSelection
    const returnSelection = selection && previousPath.current === `/activity/${selection.id}` ? selection : null
    page = <SearchResults params={params} returnSelection={returnSelection} />
  } else if (path === '/submit') {
    page = <SubmitActivity />
  } else if (path.startsWith('/activity/')) {
    const id = path.replace('/activity/', '')
    page = <ActivityDetail id={id} />
  } else {
    page = <Home />
  }

  return (
    <>
      <a href="#main-content" className="skip-link" onClick={event => {
        // The hash belongs to the router. Stay on the current page when skipping the nav.
        event.preventDefault()
        mainRef.current?.focus()
        mainRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' })
      }}>
        Skip to main content
      </a>
      <Nav />
      <main
        id="main-content"
        ref={mainRef}
        tabIndex="-1"
      >
        {page}
      </main>
      <ScrollToTop />
    </>
  )
}
