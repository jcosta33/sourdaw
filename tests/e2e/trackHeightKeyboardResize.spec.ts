import { env } from 'node:process';

import { DEFAULT_NEW_TRACK_HEIGHT } from '../../src/utils/trackHeightLimits';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const HYDRATION_ENTRY = isBuiltE2eShardRun(env)
    ? '/e2e/persisted-hydration.js'
    : '/tests/e2e/persistedHydrationEntry.ts';

test('keyboard height resize keeps the nested audio track selected and grid arrows navigate', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 680 });
    await setupWorkspace(page);
    await launch_new_project(page);
    const app = page;
    await app.getByTestId('app-shell').evaluate(async (_, entry) => {
        const { command }: typeof import('./persistedHydrationEntry') = await import(entry);
        for (const payload of [
            { id: 'resize-folder', name: 'DRUMS', kind: 'folder' },
            { id: 'resize-kick', name: 'Kick', kind: 'audio', parentId: 'resize-folder' },
            { id: 'resize-clap', name: 'Clap', kind: 'audio', parentId: 'resize-folder' },
        ] as const) {
            await command.executeAppAction({ type: 'addTrack', payload });
        }
    }, HYDRATION_ENTRY);

    await expect(app.getByRole('button', { name: 'Collapse folder DRUMS' })).toBeVisible();
    const grid = app.getByRole('grid', { name: 'Track list', exact: true });
    const kick = grid.locator('[data-track-id="resize-kick"]');
    const clap = grid.locator('[data-track-id="resize-clap"]');
    const resize = kick.getByRole('separator', { name: 'Resize Kick height' });
    await kick.click({ position: { x: 6, y: 8 } });
    await expect(kick).toHaveAttribute('aria-selected', 'true');
    await resize.focus();
    await expect(resize).toBeFocused();
    await expect(resize).toHaveAttribute('aria-valuenow', String(DEFAULT_NEW_TRACK_HEIGHT));

    for (const [key, height] of [
        ['ArrowDown', DEFAULT_NEW_TRACK_HEIGHT + 10],
        ['ArrowUp', DEFAULT_NEW_TRACK_HEIGHT],
    ] as const) {
        await page.keyboard.press(key);
        await expect(resize).toHaveAttribute('aria-valuenow', String(height));
        await expect(kick).toHaveAttribute('aria-selected', 'true');
        await expect(clap).toHaveAttribute('aria-selected', 'false');
        await expect(resize).toBeFocused();
    }

    await kick.focus();
    await page.keyboard.press('ArrowDown');
    await expect(clap).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowUp');
    await expect(kick).toHaveAttribute('aria-selected', 'true');
});
