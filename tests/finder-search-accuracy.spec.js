import { mock } from 'node:test'
import { expect, test } from '@playwright/test'
import { onRequestGet } from '../functions/api/activities.js'

const records = [
  { id: 'local', fields: { 'Activity Name': 'Pedal together', 'Activity Type': ['Cycling'], 'Activity Zip Code': '55401', 'Cost Category': 'Free' } },
  { id: 'remote', fields: { 'Activity Name': 'Pedal up north', 'Activity Type': ['Cycling'], 'Activity Zip Code': '55802', 'Cost Category': 'Fee' } },
]

test('keywords match activity types and still combine with other filters', async () => {
  const upstream = mock.method(globalThis, 'fetch', async () => Response.json({ records }))
  const search = async query => {
    const response = await onRequestGet({
      request: new Request(`http://localhost/api/activities?${query}`),
      env: { AIRTABLE_PAT: 'fixture', AIRTABLE_BASE_ID: 'fixture', AIRTABLE_TABLE_ID: 'fixture' },
    })
    return (await response.json()).records.map(record => record.id)
  }

  try {
    expect(await search('q=CYCLING')).toEqual(['local', 'remote'])
    expect(await search('q=cycling&cost=Free')).toEqual(['local'])
    expect(await search('q=yoga')).toEqual([])
  } finally {
    upstream.mock.restore()
  }
})

test('an unresolved ZIP offers correction or a statewide search with the same criteria', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mnpc_disclaimer_accepted', 'true'))
  await page.route('**/api/activities*', route => route.fulfill({ json: { records } }))
  await page.route('**/api/filter-options', route => route.fulfill({ json: {} }))
  await page.route('https://api.zippopotam.us/**', route => route.fulfill({
    json: { places: [{ latitude: '', longitude: 'invalid' }] },
  }))
  await page.route('https://us1.locationiq.com/**', route => route.fulfill({ json: [] }))

  const query = 'q=pedal&type=Cycling&zip=00000&distance=10'
  await page.goto(`/#/search?${query}`)
  const results = page.getByRole('region', { name: 'Activities that match your search' })
  await expect(results.getByRole('alert')).toContainText("We couldn't locate ZIP code 00000.")
  await expect(results).not.toContainText('within 10 mi')
  await expect(results.getByRole('list')).toHaveCount(0)
  await page.getByRole('button', { name: 'Change ZIP code' }).click()
  const dialog = page.getByRole('dialog', { name: 'Filters & location' })
  const zip = dialog.getByLabel('ZIP code', { exact: true })
  await expect(zip).toBeFocused()
  await expect(zip).toHaveAttribute('aria-invalid', 'true')
  await zip.fill('55401')
  await dialog.getByRole('button', { name: 'Apply filters' }).click()
  await expect(results).toContainText('1 activity found near 55401 within 10 mi')
  await expect(results.getByRole('link', { name: /Pedal together/ })).toBeVisible()

  await page.goBack()
  await results.getByRole('button', { name: 'Search statewide' }).click()
  await expect(page).toHaveURL(/#\/search\?q=pedal&type=Cycling$/)
  await expect(results).toContainText('2 activities found')
  await expect(results).not.toContainText('within')
  await expect(results.getByRole('button', { name: 'Remove Cycling filter' })).toBeVisible()
})
