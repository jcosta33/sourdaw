import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { add_midi_track, launch_new_project, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

/** How far inside a row's edge the presses land: less than any header row moves the lanes. */
const EDGE_INSET = 4;

type HeaderRows = { section: boolean; layer: boolean; chords: boolean };

async function addSecondTrack(page: Page): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
    await page.getByRole('option', { name: 'Add MIDI Track' }).click();
    await expect(trackRows(page)).toHaveCount(2);
}

/** Shows header rows by app actions, which move no pointer over the timeline. */
async function showHeaderRows(page: Page, rows: HeaderRows): Promise<void> {
    await page.evaluate(async (wanted) => {
        const { executeAppAction }: typeof import('../../src/modules/Command/useCases') =
            await import('/src/modules/Command/useCases/index.ts');
        if (wanted.section) {
            await executeAppAction({ type: 'addSection', payload: { startBeat: 4, endBeat: 20, name: 'Verse' } });
        }
        if (wanted.layer) {
            await executeAppAction({
                type: 'createAdjustmentLayer',
                payload: { name: 'Volume Layer', effectType: 'volume' },
            });
        }
        if (wanted.chords) {
            await executeAppAction({ type: 'toggleChordTrack', payload: { enabled: true } });
        }
    }, rows);
    await expect(page.getByRole('region', { name: 'Arrangement sections' })).toHaveCount(rows.section ? 1 : 0);
    await expect(page.getByRole('region', { name: 'Adjustment layers' })).toHaveCount(rows.layer ? 1 : 0);
    await expect(page.getByRole('region', { name: 'Chord track' })).toHaveCount(rows.chords ? 1 : 0);
}

function trackRows(page: Page) {
    return page
        .getByRole('grid', { name: /Track list/i })
        .first()
        .locator('[data-track-id]');
}

async function readTrackIds(page: Page): Promise<string[]> {
    return trackRows(page).evaluateAll((rows) => rows.map((row) => row.getAttribute('data-track-id') ?? ''));
}

async function selectTrackById(page: Page, trackId: string): Promise<void> {
    await page.evaluate(async (id) => {
        const { selectTrack }: typeof import('../../src/modules/Arrangement/useCases') =
            await import('/src/modules/Arrangement/useCases/index.ts');
        selectTrack(id);
    }, trackId);
}

async function readSelectedTrackId(page: Page): Promise<string | null | undefined> {
    return page.evaluate(async () => {
        const { trackStore }: typeof import('../../src/modules/Arrangement/stores') =
            await import('/src/modules/Arrangement/stores/index.ts');
        return trackStore.value?.selectedTrackId;
    });
}

async function boxOf(page: Page, target: ReturnType<Page['locator']>) {
    await expect(target).toBeVisible();
    const box = await target.boundingBox();
    if (!box) {
        throw new Error('Element has no bounds');
    }
    return box;
}

const canvasOf = (page: Page) => page.getByLabel('Timeline editor surface');

test.describe('Timeline header rows', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_midi_track(page);
        await addSecondTrack(page);
    });

    const states: [string, HeaderRows][] = [
        ['no header row', { section: false, layer: false, chords: false }],
        ['a section', { section: true, layer: false, chords: false }],
        ['an adjustment layer', { section: false, layer: true, chords: false }],
        ['the chord row', { section: false, layer: false, chords: true }],
        ['every header row', { section: true, layer: true, chords: true }],
    ];

    for (const [name, rows] of states) {
        test(`each track row is level with its lane with ${name}`, async ({ page }) => {
            await showHeaderRows(page, rows);
            const trackIds = await readTrackIds(page);
            const canvas = await boxOf(page, canvasOf(page));

            let laneTop = canvas.y;
            for (const [index, trackId] of trackIds.entries()) {
                const row = await boxOf(page, trackRows(page).nth(index));
                expect(Math.abs(row.y - laneTop), `row ${index + 1} and its lane`).toBeLessThanOrEqual(1);
                laneTop += row.height;

                const otherId = trackIds.find((id) => id !== trackId) ?? '';
                for (const y of [row.y + EDGE_INSET, row.y + row.height - EDGE_INSET]) {
                    await selectTrackById(page, otherId);
                    await page.mouse.click(canvas.x + 24, y);
                    await expect.poll(() => readSelectedTrackId(page)).toBe(trackId);
                }
            }
        });
    }

    test('a lane press lands on its track after a header row moves a timeline at its least height', async ({
        page,
    }) => {
        // A dock dragged as tall as it goes leaves the arrangement its least height, so a new header row
        // moves the canvas without resizing it.
        await page.getByRole('button', { name: 'Toggle bottom dock' }).click();
        const handle = await boxOf(page, page.getByRole('separator', { name: 'Resize mixer panel' }));
        await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
        await page.mouse.down();
        await page.mouse.move(handle.x + handle.width / 2, 0, { steps: 8 });
        await page.mouse.up();

        const [firstId = '', secondId = ''] = await readTrackIds(page);
        const rowHeight = (await boxOf(page, trackRows(page).first())).height;
        const before = await boxOf(page, canvasOf(page));
        await page.mouse.click(before.x + 24, before.y + EDGE_INSET);
        await expect.poll(() => readSelectedTrackId(page)).toBe(firstId);

        await showHeaderRows(page, { section: true, layer: false, chords: false });
        await expect.poll(async () => (await boxOf(page, canvasOf(page))).y).toBeGreaterThan(before.y);
        const after = await boxOf(page, canvasOf(page));
        // The premise: only the place changed, which no resize observer reports.
        expect(after.height).toBe(before.height);
        expect(after.width).toBe(before.width);

        await selectTrackById(page, secondId);
        await page.mouse.click(after.x + 24, after.y + rowHeight - EDGE_INSET);

        await expect.poll(() => readSelectedTrackId(page)).toBe(firstId);
    });

    test.describe('the keys of an adjustment layer row', () => {
        /** The keys lie over this much of the row's right end. */
        const KEYS_WIDTH = 72;

        const layerRow = (page: Page) => page.getByRole('row', { name: 'Volume Layer adjustment layer' });
        const layerKey = (page: Page, name: string) => layerRow(page).getByRole('button', { name, exact: true });

        /** Adds a region from beat 0 that ends this many pixels short of the row's right end. */
        async function addRegionEndingShortOfTheRight(page: Page, short: number): Promise<void> {
            const row = await boxOf(page, layerRow(page));
            await page.evaluate(async (endPx) => {
                const {
                    adjustmentLayerStore,
                    timelineViewStore,
                }: typeof import('../../src/modules/Arrangement/stores') =
                    await import('/src/modules/Arrangement/stores/index.ts');
                const { executeAppAction }: typeof import('../../src/modules/Command/useCases') =
                    await import('/src/modules/Command/useCases/index.ts');
                const view = timelineViewStore.value;
                const layerId = adjustmentLayerStore.value?.layers[0]?.id;
                if (!view || !layerId) {
                    throw new Error('No layer to add a region to');
                }
                const endBeat = (endPx + view.scrollX) / view.pixelsPerBeat;
                await executeAppAction({
                    type: 'addAdjustmentRegion',
                    payload: { layerId, startBeat: 0, endBeat, blend: 1 },
                });
            }, row.width - short);
        }

        const readRegionEnd = (page: Page) =>
            page.evaluate(async () => {
                const { adjustmentLayerStore }: typeof import('../../src/modules/Arrangement/stores') =
                    await import('/src/modules/Arrangement/stores/index.ts');
                return adjustmentLayerStore.value?.layers[0]?.regions[0]?.endBeat;
            });

        test.beforeEach(async ({ page }) => {
            await showHeaderRows(page, { section: false, layer: true, chords: false });
        });

        test('a region under the row’s right end takes the drag there', async ({ page }) => {
            await addRegionEndingShortOfTheRight(page, KEYS_WIDTH / 3);
            const before = await readRegionEnd(page);
            const edge = await boxOf(page, layerRow(page).getByRole('separator', { name: 'Region end' }));
            const x = edge.x + edge.width / 2;
            const y = edge.y + edge.height / 2;

            await page.mouse.move(x, y);
            await expect(layerKey(page, 'Disable layer')).toHaveCSS('opacity', '0');
            await page.mouse.down();
            await page.mouse.move(x - 60, y, { steps: 6 });
            await page.mouse.up();

            await expect.poll(() => readRegionEnd(page)).toBeLessThan(before ?? 0);
        });

        test('with the row focused by key, a drag at the region’s end still resizes the region', async ({ page }) => {
            await addRegionEndingShortOfTheRight(page, KEYS_WIDTH / 3);
            const before = await readRegionEnd(page);
            const edge = await boxOf(page, layerRow(page).getByRole('separator', { name: 'Region end' }));
            const x = edge.x + edge.width / 2;
            const y = edge.y + edge.height / 2;
            // Out to the first key and back, so that the row holds a keyboard focus.
            await layerRow(page).focus();
            await page.keyboard.press('Tab');
            await page.keyboard.press('Shift+Tab');
            await expect(layerRow(page)).toBeFocused();
            expect(await layerRow(page).evaluate((row) => row.matches(':focus-visible'))).toBe(true);

            await page.mouse.move(x, y);
            await expect(layerKey(page, 'Remove layer')).toHaveCSS('opacity', '0');
            await page.mouse.down();
            await page.mouse.move(x - 60, y, { steps: 6 });
            await page.mouse.up();

            await expect.poll(() => readRegionEnd(page)).toBeLessThan(before ?? 0);
        });

        test('with free space at the right end, hover shows the keys and one works', async ({ page }) => {
            await addRegionEndingShortOfTheRight(page, KEYS_WIDTH * 3);
            const row = await boxOf(page, layerRow(page));

            await page.mouse.move(row.x + row.width - KEYS_WIDTH / 2, row.y + row.height / 2);
            await expect(layerKey(page, 'Disable layer')).toHaveCSS('opacity', '1');
            await layerKey(page, 'Disable layer').click();

            await expect(layerKey(page, 'Enable layer')).toBeVisible();
        });

        test('Tab from the row shows the keys over a region', async ({ page }) => {
            await addRegionEndingShortOfTheRight(page, KEYS_WIDTH / 3);
            await layerRow(page).focus();

            await page.keyboard.press('Tab');

            await expect(layerKey(page, 'Disable layer')).toBeFocused();
            for (const name of ['Disable layer', 'Affected tracks', 'Remove layer']) {
                await expect(layerKey(page, name)).toHaveCSS('opacity', '1');
            }
        });
    });
});

for (const theme of ['dark', 'light'] as const) {
    test(`the following dot gives way to the options key whenever the key shows, in the ${theme} theme`, async ({
        page,
    }) => {
        await setupWorkspace(page, {
            localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
        });
        await launch_new_project(page);
        await add_midi_track(page);
        await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
        await showHeaderRows(page, { section: false, layer: false, chords: true });

        // Found by attribute, which holds while an open menu hides the rest of the page from roles.
        const lane = page.locator('[role="region"][aria-label="Chord track"]');
        const chordRow = lane.locator('..');
        const key = chordRow.locator('button[aria-label^="Chord track options"]');
        const dot = chordRow.locator('span.rounded-full[aria-hidden="true"]');
        const menu = page.getByRole('menu', { name: /^Chord track options/ });
        const picker = page.locator('[data-chord-picker] button').first();
        const viewport = page.viewportSize();
        if (!viewport) {
            throw new Error('The page has no viewport');
        }

        const rest = async (): Promise<void> => {
            await page.mouse.move(viewport.width / 2, viewport.height - 2);
            await page.evaluate(() => {
                if (document.activeElement instanceof HTMLElement) {
                    document.activeElement.blur();
                }
            });
            await expect(dot, 'the dot at rest').toBeVisible();
            await expect(dot, 'the dot at rest').toHaveCSS('opacity', '1');
            await expect(key, 'the key at rest').toHaveCSS('opacity', '0');
        };
        const keyShowsAlone = async (state: string): Promise<void> => {
            await expect(key, `the key ${state}`).toHaveCSS('opacity', '1');
            await expect.soft(dot, `the dot ${state}`).toBeHidden();
        };
        const openMenuByKey = async (): Promise<void> => {
            await page.keyboard.press('Shift');
            await key.focus();
            await page.keyboard.press('Enter');
            await expect(menu).toBeVisible();
        };

        await rest();
        await lane.hover();
        await keyShowsAlone('with the pointer on the row');

        await rest();
        await page.keyboard.press('Shift');
        await key.focus();
        await keyShowsAlone('focused by key');

        await rest();
        await openMenuByKey();
        await keyShowsAlone('with the options menu open');
        await page.keyboard.press('Escape');
        await expect(menu).toHaveCount(0);

        await rest();
        await openMenuByKey();
        await page.getByRole('menuitem', { name: 'Add chord', exact: true }).press('Enter');
        await expect(picker).toBeFocused();
        await keyShowsAlone('with the chord picker open');
    });
}
