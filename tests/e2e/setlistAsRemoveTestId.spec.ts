import { type Page } from '@playwright/test';

import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

async function openSetlistTab(page: Page): Promise<void> {
    const dock = page.getByTestId('toggle-bottom-dock');
    const isOpen = await dock.getAttribute('aria-pressed');
    if (isOpen === 'false') {
        await dock.click();
        await page.waitForTimeout(500);
    }

    const setlistTab = page.locator('#bottom-dock-tab-setlist');
    if (await setlistTab.isVisible().catch(() => false)) {
        await setlistTab.click();
        await page.waitForTimeout(500);
    }
}

// A single click must add exactly one item — previous attempts at double-add
// flows were flaky, so every test here works from a strict 0 → 1 transition.
async function addOneItem(page: Page): Promise<void> {
    const add = page.getByTestId('setlist-add-item');
    await expect(add).toBeVisible();
    await add.click();

    const list = page.getByRole('grid', { name: 'Setlist items' });
    await expect(list).toBeVisible();
}

test.describe('Setlist per-item controls — Stop after and Remove', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await openSetlistTab(page);
    });

    test('removing the only item restores the empty state', async ({ page }) => {
        await addOneItem(page);

        const list = page.getByRole('grid', { name: 'Setlist items' });
        const items = list.getByRole('row');
        await expect(items).toHaveCount(1);

        // The single item is named "Song 1" (addSetlistItem uses
        // `Song ${items.length + 1}`), so the Remove control is labeled
        // "Remove Song 1" — scope to the row to prove the label binds to the
        // item, not just to any Remove button in the panel.
        const row = items.filter({ hasText: 'Song 1' });
        await expect(row).toHaveCount(1);

        // The remove/move keys take no room until the row is pointed at, so the
        // row is hovered first, the way a user reaches them.
        await row.hover();

        const remove = row.getByRole('button', { name: 'Remove Song 1' });
        await expect(remove).toBeVisible();
        await remove.click();

        // With the last item gone the list unmounts and the DawEmptyState
        // ("No songs yet") takes its place, with the only Add key.
        await expect(list).toBeHidden();
        await expect(page.getByText('No songs yet')).toBeVisible();
        const add = page.getByRole('button', { name: 'Add setlist item' });
        await expect(add).toHaveCount(1);
        await expect(add).toBeVisible();
        await expect(add).toHaveText('Add');
    });

    test('Stop after toggle flips aria-pressed and keeps its name', async ({ page }) => {
        await addOneItem(page);

        const items = page.getByRole('grid', { name: 'Setlist items' }).getByRole('row');
        await expect(items).toHaveCount(1);

        // The key is shown on every row, so it is always reachable. Its name
        // says which song it belongs to, and aria-pressed mirrors item.autoStop,
        // which addSetlistItem defaults to true — start the flip from "on".
        const toggle = page.getByRole('button', { name: /^Stop after/ });
        await expect(toggle).toHaveAccessibleName('Stop after Song 1');
        await expect(toggle).toBeVisible();
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');

        await toggle.click();

        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
        await expect(toggle).toHaveAccessibleName('Stop after Song 1');

        // Round-trip back to on so both edges of the flip are covered.
        await toggle.click();

        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    });
});
