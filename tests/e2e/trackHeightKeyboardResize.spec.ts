import { env } from 'node:process';

import { stringify as superjsonStringify } from 'superjson';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS } from './e2eUtils';

const HYDRATION_ENTRY = isBuiltE2eShardRun(env)
    ? '/e2e/persisted-hydration.js'
    : '/tests/e2e/persistedHydrationEntry.ts';

test('keyboard height resize keeps the nested audio track selected and grid arrows navigate', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 680 });
    await page.addInitScript((dismissed) => {
        localStorage.setItem('wd:onboarding-completed', '1');
        localStorage.setItem('sourdaw-alpha-notice-dismissed', dismissed);
        localStorage.setItem('wd:first-load-hint-shown', '1');
        Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
            value: async () => [{ kind: 'audioinput', deviceId: 'room-mic', label: 'Room Microphone', groupId: '' }],
        });
    }, superjsonStringify(true));
    await page.goto('/');
    const app = page.frameLocator('iframe[title="Sourdaw"]');
    await expect(app.getByLabel('Sourdaw — start a project')).toBeVisible({
        timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS,
    });
    await app.locator('#launch-new-project').click();
    await expect(app.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 30_000 });
    await app.getByTestId('app-shell').evaluate(async (_, entry) => {
        const { command }: typeof import('./persistedHydrationEntry') = await import(entry);
        for (const payload of [
            { id: 'resize-folder', name: 'DRUMS', kind: 'folder' },
            { id: 'resize-kick', name: 'Kick', kind: 'audio', parentId: 'resize-folder' },
            { id: 'resize-clap', name: 'Clap', kind: 'audio', parentId: 'resize-folder' },
        ]) {
            await command.executeAppAction({ type: 'addTrack', payload });
        }
    }, HYDRATION_ENTRY);

    await expect(app.getByRole('button', { name: 'Collapse folder DRUMS' })).toBeVisible();
    const grid = app.getByRole('grid', { name: 'Track list', exact: true });
    const kick = grid.locator('[data-track-id="resize-kick"]');
    const clap = grid.locator('[data-track-id="resize-clap"]');
    const resize = kick.getByRole('separator', { name: 'Resize Kick height' });
    const input = kick.getByRole('combobox', { name: 'Audio input device' });
    await kick.click({ position: { x: 6, y: 8 } });
    await expect(kick).toHaveAttribute('aria-selected', 'true');
    await expect(input).toBeVisible();
    await resize.focus();
    await expect(resize).toBeFocused();
    await expect(resize).toHaveAttribute('aria-valuenow', '80');

    for (const [key, height] of [
        ['ArrowDown', '90'],
        ['ArrowUp', '80'],
    ] as const) {
        await page.keyboard.press(key);
        await expect(resize).toHaveAttribute('aria-valuenow', height);
        await expect(kick).toHaveAttribute('aria-selected', 'true');
        await expect(clap).toHaveAttribute('aria-selected', 'false');
        await expect(resize).toBeFocused();
        await expect(input).toBeVisible();
    }

    await kick.focus();
    await page.keyboard.press('ArrowDown');
    await expect(clap).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowUp');
    await expect(kick).toHaveAttribute('aria-selected', 'true');
});
