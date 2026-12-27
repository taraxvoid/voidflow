// A first test, so CI has one to run. Yours to edit.
import { expect, test } from '@playwright/test'

test('the home page loads', async ({ page }) => {
    const response = await page.goto('/')
    expect(response?.ok()).toBe(true)
    await expect(page).toHaveTitle(/\S/)
})
