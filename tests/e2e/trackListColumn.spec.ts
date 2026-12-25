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

const NARROWEST_COLUMN = 136;
const WIDEST_COLUMN = 400;

/** Home is the narrowest column and End the widest; an arrow press moves by 10. */
async function setColumnWidth(page: Page, width: number): Promise<void> {
    const handle = resizeHandle(page);
    if (width === NARROWEST_COLUMN) {
        await handle.press('Home');
    } else {
        await handle.press('End');
        for (let step = WIDEST_COLUMN; step > width; step -= 10) {
            await handle.press('ArrowLeft');
        }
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
            tracks: state.tracks.map((track) => {
                if (track.id !== master.id) {
                    return track;
                }
                return { ...track, freezeState: { status: 'error' as const, errorMessage: 'Disk full' } };
            }),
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

async function selectAnotherTrack(page: Page, masterId: string): Promise<string> {
    return page.evaluate(
        async ({ entry, master }) => {
            const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
            const state = arrangement.trackStore.value;
            const other = state?.tracks.find((track) => track.id !== master);
            if (!state || !other) {
                throw new Error('expected a track besides the master');
            }
            arrangement.trackStore.set({ ...state, selectedTrackId: other.id });
            return other.id;
        },
        { entry: HYDRATION_ENTRY, master: masterId }
    );
}

async function readIsPlaying(page: Page): Promise<boolean> {
    return page.evaluate(async (entry) => {
        const { transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const state = transport.transportStore.value;
        if (!state) {
            throw new Error('transport state missing');
        }
        return state.isPlaying;
    }, HYDRATION_ENTRY);
}

/** The track list stands only once there is a track; this many overflow it, so it has a scrollbar. */
async function addTracks(page: Page, count: number): Promise<void> {
    await page.evaluate(
        async ({ entry, total }) => {
            const { command }: typeof import('./persistedHydrationEntry') = await import(entry);
            for (let index = 0; index < total; index += 1) {
                await command.executeAppAction({ type: 'addTrack', payload: { kind: 'midi' } });
            }
        },
        { entry: HYDRATION_ENTRY, total: count }
    );
    await expect(resizeHandle(page)).toBeVisible();
}

/** Where the track list ends and the timeline starts: the handle lies wholly left of it. */
async function columnEdge(page: Page): Promise<{ x: number; y: number }> {
    const box = await boxOf(resizeHandle(page));
    return { x: box.x + box.width, y: box.y + box.height / 2 };
}

async function readLoop(page: Page): Promise<{ start: number; end: number }> {
    return page.evaluate(async (entry) => {
        const { transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const state = transport.transportStore.value;
        if (!state) {
            throw new Error('transport state missing');
        }
        return { start: state.loopStart, end: state.loopEnd };
    }, HYDRATION_ENTRY);
}

async function dragRight(page: Page, from: { x: number; y: number }): Promise<void> {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 40, from.y, { steps: 4 });
    await page.mouse.up();
}

// Headless Chromium hides scrollbars unless told otherwise, and the list's scrollbar is under test here.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

test.describe('the track column', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await addTracks(page, 20);
    });

    test('leaves the list its scrollbar and still resizes from the edge', async ({ page }) => {
        const edge = await columnEdge(page);
        const scroller = page.getByRole('grid', { name: 'Track list' }).locator('..');
        const scrollbarWidth = await scroller.evaluate(
            (element: HTMLElement) => element.offsetWidth - element.clientWidth
        );
        expect(scrollbarWidth).toBeGreaterThan(0);
        const list = await boxOf(scroller);

        // Near the top of the bar the thumb of a list not yet scrolled lies under the pointer.
        await page.mouse.move(edge.x - 6, list.y + list.height / 5);
        await page.mouse.down();
        await page.mouse.move(edge.x - 6, list.y + list.height / 2, { steps: 4 });
        await page.mouse.up();
        await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        await expect(resizeHandle(page)).toHaveAttribute('aria-valuenow', '246');

        await dragRight(page, { x: edge.x - 6, y: edge.y });
        await expect(resizeHandle(page)).toHaveAttribute('aria-valuenow', '246');

        await dragRight(page, { x: edge.x - 2, y: edge.y });
        await expect(resizeHandle(page)).toHaveAttribute('aria-valuenow', '286');
    });

    test('leaves bar 1 to the ruler, where a Shift-drag sets a loop from beat 0', async ({ page }) => {
        const edge = await columnEdge(page);
        const ruler = await boxOf(page.getByLabel('Beat ruler'));

        await page.keyboard.down('Shift');
        await dragRight(page, { x: edge.x + 1, y: ruler.y + ruler.height / 2 });
        await page.keyboard.up('Shift');

        await expect(resizeHandle(page)).toHaveAttribute('aria-valuenow', '246');
        await expect.poll(async () => (await readLoop(page)).end).toBeGreaterThan(0);
        expect((await readLoop(page)).start).toBe(0);
    });

    test('starts beat 1 at the same place in the arrangement and the automation panel', async ({ page }) => {
        const dock = page.getByRole('button', { name: 'Toggle bottom dock' });
        if ((await dock.getAttribute('aria-pressed')) !== 'true') {
            await dock.click();
        }
        await page
            .getByRole('tablist', { name: 'Bottom dock' })
            .getByRole('tab', { name: 'Automation', exact: true })
            .click();
        const panel = page.getByRole('tabpanel', { name: 'Automation' });
        const panelRuler = panel.getByLabel('Beat ruler');
        await expect(panelRuler).toBeVisible();

        const arrangementBox = await boxOf(page.getByLabel('Beat ruler').first());
        const panelBox = await boxOf(panelRuler);

        expect(panelBox.x).toBe(arrangementBox.x);
    });

    test('selects the master from the focused alert with Enter and with Space, without playing', async ({ page }) => {
        const masterId = await failMasterFreeze(page);
        const alert = page.getByRole('button', { name: 'Master track freeze failed' });

        for (const key of ['Enter', 'Space']) {
            const otherId = await selectAnotherTrack(page, masterId);
            await expect.poll(() => selectedTrackId(page)).toBe(otherId);
            await alert.focus();
            await expect(alert).toBeFocused();

            await page.keyboard.press(key);

            await expect.poll(() => selectedTrackId(page)).toBe(masterId);
            expect(await readIsPlaying(page)).toBe(false);
        }
    });

    // 190 and 180 stand either side of the narrow layout's threshold.
    for (const width of [NARROWEST_COLUMN, 160, 180, 190, 246]) {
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
