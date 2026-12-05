import { expect, test } from '@playwright/test'

const activities = Array.from({ length: 24 }, (_, index) => {
  const number = String(index + 1).padStart(2, '0')
  return { id: `rec${number}`, fields: { 'Activity Name': `Class ${number}`, 'Activity Type': ['Yoga'] } }
})

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mnpc_disclaimer_accepted', 'true'))
  await page.route('**/api/activities*', route => route.fulfill({ json: { records: activities } }))
  await page.route('**/api/filter-options', route => route.fulfill({ json: {} }))
  await page.route('**/api/activity/*', route => {
    const id = new URL(route.request().url()).pathname.split('/').pop()
    return route.fulfill({ json: activities.find(activity => activity.id === id) })
  })
})

test('keyboard users can skip the desktop sidebar and continue into the results', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/#/search')
  await page.getByRole('link', { name: /Class 01/ }).waitFor()
  await page.getByRole('searchbox').focus()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Search activities' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: 'Skip to results' })).toBeFocused()
  await page.keyboard.press('Enter')
  const heading = page.getByRole('heading', { name: 'All activities' })
  await expect(heading).toBeFocused()
  await expect(heading).toBeInViewport()
  await expect(page).toHaveURL(/#\/search$/)
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: /Class 01/ })).toBeFocused()
})

test('returning from a detail restores the filtered result and its scroll position', async ({ page }) => {
  await page.goto('/#/search?type=Yoga')
  const result = page.getByRole('link', { name: /Class 18/ })
  await result.evaluate(link => link.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await result.focus()
  const originalTop = await result.evaluate(link => link.getBoundingClientRect().top)
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Back to results' }).click()
  await expect(page).toHaveURL(/#\/search\?type=Yoga$/)
  await expect(result).toBeFocused()
  await expect.poll(async () => Math.abs(await result.evaluate(link => link.getBoundingClientRect().top) - originalTop)).toBeLessThan(3)

  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: 'Class 18' })).toBeVisible()
  await page.goBack()
  await expect(result).toBeFocused()
  await expect(result).toBeInViewport()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: /Class 19/ })).toBeFocused()
})

test('a detail deep link returns to the finder without using unrelated browser history', async ({ page }) => {
  await page.goto('/#/submit')
  await page.goto('/#/activity/rec18')
  await page.getByRole('button', { name: 'Back to results' }).click()
  await expect(page).toHaveURL(/#\/search$/)
  await expect(page.getByRole('link', { name: /Class 18/ })).toBeVisible()
  await expect(page.getByRole('main')).toBeFocused()
})

test('an unavailable listing returns to the filtered results heading when the listing disappears', async ({ page }) => {
  await page.route('**/api/activity/rec18', route => route.fulfill({ status: 404, json: {} }))
  await page.goto('/#/search?type=Yoga')
  await page.getByRole('link', { name: /Class 18/ }).click()
  await page.route('**/api/activities*', route => route.fulfill({ json: { records: [] } }))
  await page.getByRole('button', { name: 'Back to search' }).click()
  await expect(page).toHaveURL(/#\/search\?type=Yoga$/)
  await expect(page.getByRole('heading', { name: 'No activities found' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Activities that match your search' })).toBeFocused()
})
