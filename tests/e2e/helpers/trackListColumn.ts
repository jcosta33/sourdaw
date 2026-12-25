/** What the specs of the track column share: its widths, its setup and the check of its resize handle. */

import { env } from 'node:process';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../../scripts/e2eServerIdentity';
import { expect } from '../e2eTest';

export const HYDRATION_ENTRY = isBuiltE2eShardRun(env)
    ? '/e2e/persisted-hydration.js'
    : '/tests/e2e/persistedHydrationEntry.ts';

export type Box = { x: number; y: number; width: number; height: number };

export async function boxOf(locator: Locator): Promise<Box> {
    const box = await locator.boundingBox();
    if (!box) {
        throw new Error('expected the element to have a box');
    }
    return box;
}

export const overlap = (first: Box, second: Box): boolean =>
    first.x < second.x + second.width &&
    second.x < first.x + first.width &&
    first.y < second.y + second.height &&
    second.y < first.y + first.height;

export const resizeHandle = (page: Page): Locator => page.getByRole('separator', { name: 'Resize track list' });

export const NARROWEST_COLUMN = 136;
const WIDEST_COLUMN = 400;

/** Home is the narrowest column and End the widest; an arrow press moves by 10. */
export async function setColumnWidth(page: Page, width: number): Promise<void> {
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

export async function failMasterFreeze(page: Page): Promise<string> {
    return page.evaluate(async (entry) => {
        const { arrangement }: typeof import('../persistedHydrationEntry') = await import(entry);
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

/** The track list stands only once there is a track; this many overflow it, so it has a scrollbar. */
export async function addTracks(page: Page, count: number): Promise<void> {
    await page.evaluate(
        async ({ entry, total }) => {
            const { command }: typeof import('../persistedHydrationEntry') = await import(entry);
            for (let index = 0; index < total; index += 1) {
                await command.executeAppAction({ type: 'addTrack', payload: { kind: 'midi' } });
            }
        },
        { entry: HYDRATION_ENTRY, total: count }
    );
    await expect(resizeHandle(page)).toBeVisible();
}

/** The widths the resize handle is checked against the list's controls at. */
export const HANDLE_CHECK_WIDTHS = [NARROWEST_COLUMN, 160, 250, WIDEST_COLUMN];

/** The width the list's scrollbar takes from its rows: 0 where scrollbars are hidden. */
export async function scrollbarGutter(page: Page): Promise<number> {
    const scroller = page.getByRole('grid', { name: 'Track list' }).locator('..');
    return scroller.evaluate((element: HTMLElement) => element.offsetWidth - element.clientWidth);
}

// The row-height separators are left out: each spans its row's whole foot and drags the same from any
// point of it, so it has no end to click.
const CONTROLS = 'button, input, select, textarea, [role="button"], [role="slider"], [role="menuitem"]';

/** The names of the visible controls in `scope`, and of those among them that the handle overlaps. */
async function readControls(scope: Locator, handle: Box): Promise<{ checked: string[]; covered: string[] }> {
    const checked: string[] = [];
    const covered: string[] = [];
    for (const control of await scope.locator(CONTROLS).filter({ visible: true }).all()) {
        const name = await control.evaluate(
            (element) => element.getAttribute('aria-label') ?? element.textContent ?? element.tagName
        );
        checked.push(name);
        if (overlap(await boxOf(control), handle)) {
            covered.push(name);
        }
    }
    return { checked, covered };
}

/** No key of the band or of a row, hover-only keys included, lies under the column's resize handle. */
export async function expectHandleClearOfControls(page: Page): Promise<void> {
    const handle = await boxOf(resizeHandle(page));
    const title = page.getByText('Tracks', { exact: true });
    const band = title.locator('xpath=ancestor::div[contains(@class, "group/band")]');
    await band.hover();
    const inBand = await readControls(band, handle);
    expect(inBand.checked).toEqual(
        expect.arrayContaining([
            'Master track freeze failed',
            expect.stringMatching(/^Track options/),
            'Inline automation',
            'Add track',
        ])
    );

    const rows = await page.getByRole('grid', { name: 'Track list' }).getByRole('row').all();
    expect(rows.length).toBeGreaterThanOrEqual(20);
    const checkedInRows: string[] = [];
    const coveredInRows: string[] = [];
    const rowsWithoutMoreSlot: (string | null)[] = [];
    for (const row of rows) {
        await row.hover();
        const moreSlot = row.locator('.track-row-slot[data-more]');
        if ((await moreSlot.count()) === 0) {
            rowsWithoutMoreSlot.push(await row.getAttribute('aria-label'));
        } else {
            // The hover-only keys are measured only once drawn: an undrawn one has no width to cover.
            await expect
                .poll(() =>
                    moreSlot.evaluate((slot) => ({
                        opacity: getComputedStyle(slot).opacity,
                        hasWidth: slot.getBoundingClientRect().width > 0,
                    }))
                )
                .toEqual({ opacity: '1', hasWidth: true });
        }
        const { checked, covered } = await readControls(row, handle);
        checkedInRows.push(...checked);
        coveredInRows.push(...covered);
    }
    // The master has no row in this grid, so every row here holds a More key.
    expect(rowsWithoutMoreSlot).toEqual([]);
    expect(checkedInRows).toEqual(
        expect.arrayContaining([expect.stringMatching(/^Mute /), expect.stringMatching(/^More actions for /)])
    );
    // One assertion, so a covered key in the band never hides a covered key in a row.
    expect({ band: inBand.covered, rows: coveredInRows }, 'controls under the resize handle').toEqual({
        band: [],
        rows: [],
    });
}
