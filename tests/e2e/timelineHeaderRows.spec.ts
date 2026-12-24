import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { add_midi_track, launch_new_project, setupWorkspace } from './e2eUtils';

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
});
