/** The track column's widths and edges, which only a real layout can measure. */

import { type Locator, type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import {
    addTracks,
    boxOf,
    expectHandleClearOfControls,
    expectRowsFillColumn,
    failMasterFreeze,
    HANDLE_CHECK_WIDTHS,
    HYDRATION_ENTRY,
    NARROWEST_COLUMN,
    overlap,
    resizeHandle,
    scrollbarGutter,
    setColumnWidth,
    setTrackListScrollbar,
} from './helpers/trackListColumn';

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

async function readScrollY(page: Page): Promise<number> {
    return page.evaluate(async (entry) => {
        const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
        const state = arrangement.timelineViewStore.value;
        if (!state) {
            throw new Error('timeline view state missing');
        }
        return state.scrollY;
    }, HYDRATION_ENTRY);
}

/** Puts a four-beat clip at the start of the canvas's first row, and returns that row's track. */
async function addClipToFirstRow(page: Page): Promise<string> {
    return page.evaluate(async (entry) => {
        const { arrangement, command }: typeof import('./persistedHydrationEntry') = await import(entry);
        const first = arrangement.trackStore.value?.tracks.find((track) => track.kind !== 'master');
        if (!first) {
            throw new Error('expected a track besides the master');
        }
        await command.executeAppAction({
            type: 'addClip',
            payload: { trackId: first.id, name: 'Dragged', type: 'midi', startBeat: 0, endBeat: 4 },
        });
        return first.id;
    }, HYDRATION_ENTRY);
}

async function readClipStartBeat(page: Page, trackId: string): Promise<number> {
    return page.evaluate(
        async ({ entry, id }) => {
            const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
            const clip = arrangement.trackStore.value?.tracks.find((track) => track.id === id)?.clips[0];
            if (!clip) {
                throw new Error('expected the dragged clip');
            }
            return clip.startBeat;
        },
        { entry: HYDRATION_ENTRY, id: trackId }
    );
}

/** A section row raises the band far enough for the master's bars. */
async function addSection(page: Page): Promise<void> {
    await page.evaluate(async (entry) => {
        const { command }: typeof import('./persistedHydrationEntry') = await import(entry);
        await command.executeAppAction({ type: 'addSection', payload: { startBeat: 0, endBeat: 16, name: 'Verse' } });
    }, HYDRATION_ENTRY);
}

async function hideFirstTrack(page: Page): Promise<void> {
    await page.evaluate(async (entry) => {
        const { arrangement, command }: typeof import('./persistedHydrationEntry') = await import(entry);
        const first = arrangement.trackStore.value?.tracks.find((track) => track.kind !== 'master');
        if (!first) {
            throw new Error('expected a track besides the master');
        }
        await command.executeAppAction({ type: 'hideTrack', payload: { trackId: first.id, hidden: true } });
    }, HYDRATION_ENTRY);
}

/** The space between the last of the master's drawn bars and the left edge of a key. */
async function roomAfterBars(page: Page, key: Locator): Promise<number> {
    const bars = await boxOf(page.locator('[data-master-display] canvas'));
    const keyBox = await boxOf(key);
    return keyBox.x - (bars.x + bars.width);
}

async function barsLieUnder(page: Page, key: Locator): Promise<boolean> {
    return overlap(await boxOf(page.locator('[data-master-display] canvas')), await boxOf(key));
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

// The list's refusal of a scrollbar is under test here, and `--hide-scrollbars` would hide the one `beforeEach`
// asks for whatever the list did.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

test.describe('the track column', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await addTracks(page, 20);
        await setTrackListScrollbar(page, 'shown');
    });

    test('gives the rows the column’s whole width and still resizes from the edge', async ({ page }) => {
        const edge = await columnEdge(page);
        expect(await scrollbarGutter(page)).toBe(0);
        await expectRowsFillColumn(page);
        await expect(resizeHandle(page)).toHaveAttribute('aria-valuenow', '246');

        await dragRight(page, { x: edge.x - 6, y: edge.y });
        await expect(resizeHandle(page)).toHaveAttribute('aria-valuenow', '246');

        await dragRight(page, { x: edge.x - 2, y: edge.y });
        await expect(resizeHandle(page)).toHaveAttribute('aria-valuenow', '286');
    });

    test('keeps the list and the canvas level from the timeline’s bar, the wheel and Page Down', async ({ page }) => {
        const scroller = page.getByRole('grid', { name: 'Track list' }).locator('..');
        const bar = page.getByRole('scrollbar', { name: 'Scroll timeline vertically' });
        const listTop = (): Promise<number> => scroller.evaluate((element) => element.scrollTop);
        const expectScrolledPast = async (previous: number): Promise<number> => {
            await expect.poll(listTop).toBeGreaterThan(previous);
            await expect.poll(async () => Math.abs((await listTop()) - (await readScrollY(page)))).toBeLessThan(1);
            return listTop();
        };

        const thumb = await boxOf(bar);
        await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
        await page.mouse.down();
        await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2 + 30, { steps: 4 });
        await page.mouse.up();
        const afterDrag = await expectScrolledPast(0);

        const list = await boxOf(scroller);
        await page.mouse.move(list.x + list.width / 2, list.y + list.height / 2);
        await page.mouse.wheel(0, 100);
        const afterWheel = await expectScrolledPast(afterDrag);

        await bar.press('PageDown');
        await expectScrolledPast(afterWheel);
    });

    test('moves a clip that is dragged onto the vertical scrollbar’s thumb and released there', async ({ page }) => {
        const trackId = await addClipToFirstRow(page);
        const canvas = await boxOf(page.getByLabel('Timeline editor surface'));
        const thumb = await boxOf(page.getByRole('scrollbar', { name: 'Scroll timeline vertically' }));
        // Inside the first row and the four-beat clip.
        const from = { x: canvas.x + 24, y: canvas.y + 30 };
        const onThumb = thumb.x + thumb.width / 2;
        expect(from.y).toBeGreaterThan(thumb.y);
        expect(from.y).toBeLessThan(thumb.y + thumb.height);

        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move(onThumb, from.y, { steps: 20 });
        await page.mouse.up();

        await expect.poll(() => readClipStartBeat(page, trackId)).toBeGreaterThan(0);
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

    for (const width of HANDLE_CHECK_WIDTHS) {
        test(`leaves every control of the list clear of the resize handle at ${width}px`, async ({ page }) => {
            await failMasterFreeze(page);
            await setColumnWidth(page, width);
            expect(await scrollbarGutter(page)).toBe(0);
            await expectRowsFillColumn(page);

            await expectHandleClearOfControls(page);
        });
    }

    for (const width of [NARROWEST_COLUMN, 246]) {
        test(`keeps the master’s bars clear of the options key at ${width}px`, async ({ page }) => {
            await addSection(page);
            if (width !== 246) {
                await setColumnWidth(page, width);
            }
            const master = page.getByRole('button', { name: 'Master', exact: true });
            const options = page.getByRole('button', { name: /^Track options/ });
            const inline = page.getByRole('button', { name: 'Inline automation' });
            const expectClearOfOptions = async (): Promise<void> => {
                await expect(options).toHaveCSS('opacity', '1');
                if (width === 246) {
                    await expect.poll(() => roomAfterBars(page, options)).toBeGreaterThanOrEqual(8);
                    return;
                }
                await expect.poll(() => barsLieUnder(page, options)).toBe(false);
                await expect.poll(() => roomAfterBars(page, inline)).toBeGreaterThanOrEqual(8);
            };
            // At rest the bars reach on to the automation key, past where the options key would stand.
            const expectBarsAtRest = async (): Promise<void> => {
                await expect(options).toHaveCSS('opacity', '0');
                await expect.poll(() => roomAfterBars(page, inline)).toBeGreaterThanOrEqual(8);
                await expect.poll(() => roomAfterBars(page, inline)).toBeLessThan(11);
            };
            const band = await boxOf(master);
            await page.mouse.move(0, 0);
            await expectBarsAtRest();

            await page.mouse.move(band.x + 2, band.y + band.height - 2);
            await expectClearOfOptions();

            // A press leaves the focus on the master, which keeps no key in sight.
            await page.mouse.down();
            await page.mouse.up();
            await page.mouse.move(0, 0);
            await expectBarsAtRest();

            await hideFirstTrack(page);
            await expect(options).toHaveAccessibleName('Track options, 1 hidden track');
            await expectClearOfOptions();
        });
    }

    // 190 and 180 stand either side of the narrow layout's threshold.
    for (const width of [NARROWEST_COLUMN, 160, 180, 190, 246]) {
        test(`keeps the alert and every key whole at ${width}px`, async ({ page }) => {
            const masterId = await failMasterFreeze(page);
            if (width !== 246) {
                await setColumnWidth(page, width);
            }
            const title = page.locator('[data-onboarding="track-list"]').getByText('Master', { exact: true });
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
                for (const control of [controls[0], controls[2], controls[3]]) {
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
