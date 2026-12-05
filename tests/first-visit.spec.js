import { expect, test } from '@playwright/test'

test('visitors can read the full notice and acknowledge it once', async ({ page }) => {
  await page.route('**/api/activities*', route => route.fulfill({ json: { records: [] } }))
  await page.route('**/api/filter-options', route => route.fulfill({ json: {} }))
  await page.goto('/')

  const notice = page.getByRole('dialog', { name: 'Before you explore' })
  const fullText = notice.getByText(/for general informational purposes only/)
  await expect(notice.getByText(/Organizations provide these listings/)).toBeVisible()
  await expect(fullText).toBeHidden()
  await notice.getByText('Read the full notice').click()
  await expect(fullText).toBeVisible()
  await expect(notice.getByText(/Inclusion in the database/)).toBeVisible()
  await notice.getByRole('button', { name: 'Continue to activities' }).click()

  await page.reload()
  await expect(notice).toHaveCount(0)
  await page.getByRole('link', { name: 'Browse all activities' }).click()
  await expect(page).toHaveURL(/#\/search$/)
})
