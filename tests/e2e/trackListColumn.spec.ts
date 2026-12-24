/** The track column's widths and edges, which only a real layout can measure. */

import { env } from 'node:process';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const HYDRATION_ENTRY = isBuiltE2eShardRun(env)
    ? '/e2e/persisted-hydration.js'
    : '/tests/e2e/persistedHydrationEntry.ts';

type Box = { x: number; y: number; width: number; height: number };

async function boxOf(locator: Locator): Promise<Box> {
    const box = await locator.boundingBox();
    if (!box) {
        throw new Error('expected the element to have a box');
    }
    return box;
}

const overlap = (first: Box, second: Box): boolean =>
    first.x < second.x + second.width &&
    second.x < first.x + first.width &&
    first.y < second.y + second.height &&
    second.y < first.y + first.height;

const resizeHandle = (page: Page): Locator => page.getByRole('separator', { name: 'Resize track list' });

/** Home is the narrowest column, 120px, and each arrow press adds 10. */
async function setColumnWidth(page: Page, width: number): Promise<void> {
    const handle = resizeHandle(page);
    await handle.press('Home');
    for (let step = 120; step < width; step += 10) {
        await handle.press('ArrowRight');
    }
    await expect(handle).toHaveAttribute('aria-valuenow', String(width));
}

async function failMasterFreeze(page: Page): Promise<string> {
    return page.evaluate(async (entry) => {
        const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
        const state = arrangement.trackStore.value;
        const master = state?.tracks.find((track) => track.kind === 'master');
        if (!state || !master) {
            throw new Error('expected a master track');
        }
        arrangement.trackStore.set({
            ...state,
            tracks: state.tracks.map((track) =>
                track.id === master.id
                    ? { ...track, freezeState: { status: 'error', errorMessage: 'Disk full' } }
                    : track
            ),
        });
        return master.id;
    }, HYDRATION_ENTRY);
}

async function selectedTrackId(page: Page): Promise<string | null> {
    return page.evaluate(async (entry) => {
        const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
        return arrangement.trackStore.value?.selectedTrackId ?? null;
    }, HYDRATION_ENTRY);
}

test.describe('the track column', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    // 190 and 180 stand either side of the narrow layout's threshold.
    for (const width of [120, 160, 180, 190, 246]) {
        test(`keeps the alert and every key whole at ${width}px`, async ({ page }) => {
            const masterId = await failMasterFreeze(page);
            if (width !== 246) {
                await setColumnWidth(page, width);
            }
            const title = page.getByText('Tracks', { exact: true });
            const band = title.locator('xpath=ancestor::div[contains(@class, "group/band")]');
            const alert = page.getByRole('button', { name: 'Master track freeze failed' });
            const options = page.getByRole('button', { name: /^Track options/ });
            const inline = page.getByRole('button', { name: 'Inline automation' });
            const add = page.getByRole('button', { name: 'Add track' });
            await band.hover();

            const bandBox = await boxOf(band);
            const controls = await Promise.all([alert, options, inline, add].map(boxOf));
            for (const [index, control] of controls.entries()) {
                expect(control.x).toBeGreaterThanOrEqual(bandBox.x);
                expect(control.x + control.width).toBeLessThanOrEqual(bandBox.x + bandBox.width);
                for (const other of controls.slice(index + 1)) {
                    expect(overlap(control, other)).toBe(false);
                }
            }
            // The title may be squeezed away, and the options key lies over it in the narrow layout.
            const titleBox = await title.boundingBox();
            if (titleBox && titleBox.width > 0) {
                for (const control of [controls[0]!, controls[2]!, controls[3]!]) {
                    expect(overlap(titleBox, control)).toBe(false);
                }
            }
            if (width === 246) {
                for (const control of controls) {
                    expect(control.width).toBe(34);
                }
            }

            await alert.click();
            await expect.poll(() => selectedTrackId(page)).toBe(masterId);
        });
    }
});
