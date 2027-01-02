import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, open_playback_options, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

async function readMetronomeVolume(page: Page): Promise<number | undefined> {
    return page.evaluate(async (entryPath) => {
        const { transport }: typeof import('./persistedHydrationEntry') = await import(entryPath);
        return transport.transportStore.value?.metronomeVolume;
    }, ENTRY);
}

test.describe('Metronome volume arm', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.locator('#main-content').click();
    });

    test('the volume is offered with the metronome off and keeps its value through a toggle', async ({ page }) => {
        const metronome = page.getByRole('button', { name: 'Metronome', exact: true });
        const volume = page.getByRole('slider', { name: 'Metronome volume', exact: true });

        await expect(metronome).toHaveAttribute('aria-pressed', 'false');

        let options = await open_playback_options(page);
        await expect(volume).toHaveAttribute('aria-label', 'Metronome volume');
        await expect(volume).toHaveAttribute('aria-valuemin', '0');
        await expect(volume).toHaveAttribute('aria-valuemax', '100');
        await expect(volume).toHaveAttribute('aria-valuenow', '50');
        await expect(volume).toHaveAttribute('aria-valuetext', '50%');
        await expect.poll(() => readMetronomeVolume(page)).toBe(0.5);

        await volume.focus();
        await page.keyboard.press('ArrowRight');
        await expect(volume).toHaveAttribute('aria-label', 'Metronome volume');
        await expect(volume).toHaveAttribute('aria-valuenow', '51');
        await expect(volume).toHaveAttribute('aria-valuetext', '51%');
        await expect.poll(() => readMetronomeVolume(page)).toBe(0.51);
        await options.close();

        await metronome.click();
        await expect(metronome).toHaveAttribute('aria-pressed', 'true');
        options = await open_playback_options(page);
        await expect(volume).toHaveAttribute('aria-label', 'Metronome volume');
        await expect(volume).toHaveAttribute('aria-valuenow', '51');
        await expect(volume).toHaveAttribute('aria-valuetext', '51%');
        await expect.poll(() => readMetronomeVolume(page)).toBe(0.51);

        await volume.focus();
        await page.keyboard.press('ArrowRight');
        await expect(volume).toHaveAttribute('aria-label', 'Metronome volume');
        await expect(volume).toHaveAttribute('aria-valuenow', '52');
        await expect(volume).toHaveAttribute('aria-valuetext', '52%');
        await expect.poll(() => readMetronomeVolume(page)).toBe(0.52);
        await options.close();

        await metronome.click();
        await expect(metronome).not.toHaveAttribute('aria-pressed', 'true');
        await open_playback_options(page);
        await expect(volume).toHaveAttribute('aria-label', 'Metronome volume');
        await expect(volume).toHaveAttribute('aria-valuenow', '52');
        await expect(volume).toHaveAttribute('aria-valuetext', '52%');
        await expect.poll(() => readMetronomeVolume(page)).toBe(0.52);
    });
});
