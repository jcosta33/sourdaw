import { type Page } from '@playwright/test';

import { expect } from '../e2eTest';

/** Opens an Inspector fold row by its name, if it is closed, before its controls are reached. */
export async function open_inspector_row(page: Page, name: string): Promise<void> {
    const header = page
        .getByRole('complementary', { name: 'Inspector panel' })
        .locator('[data-fold-row]')
        .filter({ has: page.getByText(name, { exact: true }) });

    await expect(header).toBeVisible();
    if ((await header.getAttribute('aria-expanded')) !== 'true') {
        await header.click();
    }
    await expect(header).toHaveAttribute('aria-expanded', 'true');
}
