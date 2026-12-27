/** What the specs of the track column share: its widths, its setup and the check of its resize handle. */

import { env } from 'node:process';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../../scripts/e2eServerIdentity';
import { expect } from '../e2eTest';

import { hitArea } from './trackRowHitArea';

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
        const { arrangement } = (await import(entry)) as typeof import('../persistedHydrationEntry');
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
            const { command } = (await import(entry)) as typeof import('../persistedHydrationEntry');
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

const SCROLLER = ':has(> [role="grid"][aria-label="Track list"])';

/*
 * The list draws no scrollbar of its own, by an important utility, and an important rule in a layer beats
 * the unlayered ones here. So `shown` is a machine that would draw the list an 11px bar beside its rows,
 * and `hidden` one that would draw none; the rows reach the column's edge in both.
 */
// Only the standard properties' `auto` lets the `::-webkit-scrollbar` rules apply.
const SCROLLBAR_STYLES = {
    shown: `
        ${SCROLLER} { scrollbar-width: auto !important; scrollbar-color: auto !important; }
        ${SCROLLER}::-webkit-scrollbar { width: 11px; }
        ${SCROLLER}::-webkit-scrollbar-thumb { background: #888; }
        ${SCROLLER}::-webkit-scrollbar-track { background: #333; }
    `,
    hidden: `${SCROLLER} { scrollbar-width: none !important; }`,
};

/**
 * Asks for a list scrollbar that takes room, or for none. Left to itself the choice is the machine's: macOS
 * draws one over the rows while no mouse is connected, and beside them once one is.
 */
export async function setTrackListScrollbar(page: Page, mode: keyof typeof SCROLLBAR_STYLES): Promise<void> {
    await page.addStyleTag({ content: SCROLLBAR_STYLES[mode] });
}

/** The width the list's scrollbar takes from its rows: 0 where there is none. */
export async function scrollbarGutter(page: Page): Promise<number> {
    const scroller = page.getByRole('grid', { name: 'Track list' }).locator('..');
    return scroller.evaluate((element: HTMLElement) => element.offsetWidth - element.clientWidth);
}

/** A row is as wide as the column's inside, its border left out. */
export async function expectRowsFillColumn(page: Page): Promise<void> {
    const column = page.locator('[data-onboarding="track-list"]');
    const inside = await column.evaluate((element: HTMLElement) => element.clientWidth);
    const row = await boxOf(page.getByRole('grid', { name: 'Track list' }).getByRole('row').first());
    expect(row.width).toBe(inside);
}

// The row-height separators are left out: each spans its row's whole foot and drags the same from any
// point of it, so it has no end to click.
const CONTROLS = 'button, input, select, textarea, [role="button"], [role="slider"], [role="menuitem"]';

/** Whether the element is opaque and has a width, as have the elements that hold it and its slot. */
async function isDrawn(locator: Locator): Promise<boolean> {
    return locator.evaluate((element) => {
        for (let node: Element | null = element; node; node = node.parentElement) {
            if (getComputedStyle(node).opacity === '0') {
                return false;
            }
        }
        const slot = element.closest('[data-rest]');
        return element.getBoundingClientRect().width > 0 && slot?.getBoundingClientRect().width !== 0;
    });
}

/** Where a control takes the press: its box, widened to a wider `::after` area centred on it. */
async function pressAreaOf(control: Locator): Promise<Box> {
    const box = await boxOf(control);
    const areaWidth = await control.evaluate((element) => {
        const after = getComputedStyle(element, '::after');
        return after.content === 'none' || after.position !== 'absolute' ? 0 : Number.parseFloat(after.width) || 0;
    });
    const width = Math.max(box.width, areaWidth);
    return { ...box, x: box.x - (width - box.width) / 2, width };
}

type ControlReading = { checked: string[]; covered: string[]; blocked: string[] };

/**
 * The names of the drawn controls in `scope`, of those among them that the handle overlaps, and of a row's
 * keys that do not take the press at every point of their 24px area.
 */
async function readControls(scope: Locator, handle: Box): Promise<ControlReading> {
    const checked: string[] = [];
    const covered: string[] = [];
    const blocked: string[] = [];
    for (const control of await scope.locator(CONTROLS).filter({ visible: true }).all()) {
        if (!(await isDrawn(control))) {
            continue;
        }
        const name = await control.evaluate((element) => element.getAttribute('aria-label') ?? element.textContent);
        checked.push(name);
        if (overlap(await pressAreaOf(control), handle)) {
            covered.push(name);
        }
        const inRow = await control.evaluate((element) => element.closest('[data-track-menu-anchor]') !== null);
        if (inRow && !(await hitArea(control)).pressAreaHit) {
            blocked.push(name);
        }
    }
    return { checked, covered, blocked };
}

/**
 * The row's controls under the pointer. A narrow channel row draws More only for the keyboard, so there
 * they are read a second time with More focused.
 */
async function readRowControls(page: Page, row: Locator, handle: Box): Promise<ControlReading> {
    // A point outside the window takes no press, so the whole row is brought into it.
    await row.scrollIntoViewIfNeeded();
    await row.hover();
    const mute = row.locator('[data-track-key="mute"]');
    if ((await mute.count()) > 0) {
        await expect.poll(() => isDrawn(mute)).toBe(true);
    }
    const hovered = await readControls(row, handle);

    const moreSlot = row.locator('.track-row-slot[data-more]');
    if ((await moreSlot.count()) === 0 || (await isDrawn(moreSlot))) {
        return hovered;
    }
    // A focus that follows a key press counts as the keyboard's, which is what draws the row's keys.
    await page.keyboard.press('Shift');
    await moreSlot.getByRole('button').focus();
    await expect.poll(() => isDrawn(moreSlot)).toBe(true);
    const focused = await readControls(row, handle);
    return {
        checked: [...hovered.checked, ...focused.checked],
        covered: [...hovered.covered, ...focused.covered],
        blocked: [...hovered.blocked, ...focused.blocked],
    };
}

const FOLDER_NAME = 'Overdubs';

/** A folder row, with a track in it, beside the channel rows. */
async function addFolderWithTrack(page: Page): Promise<void> {
    await page.evaluate(
        async ({ entry, name }) => {
            const { command } = (await import(entry)) as typeof import('../persistedHydrationEntry');
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: 'handle-check-folder', name, kind: 'folder' },
            });
            await command.executeAppAction({
                type: 'addTrack',
                payload: { kind: 'midi', parentId: 'handle-check-folder' },
            });
        },
        { entry: HYDRATION_ENTRY, name: FOLDER_NAME }
    );
    await expect(page.getByRole('button', { name: `Collapse folder ${FOLDER_NAME}` })).toBeVisible();
}

/**
 * No key of the band or of a row, hover-only and folder keys included, lies under the column's resize handle,
 * and every row key takes the press over its whole area.
 */
export async function expectHandleClearOfControls(page: Page): Promise<void> {
    await addFolderWithTrack(page);
    const handle = await boxOf(resizeHandle(page));
    const title = page.locator('[data-onboarding="track-list"]').getByText('Master', { exact: true });
    const band = title.locator('xpath=ancestor::div[contains(@class, "group/band")]');
    await band.hover();
    const inBand = await readControls(band, handle);
    // The master's key is the band's own ground: it reaches the column's edge, as a row's ground does.
    const coveredKeys = inBand.covered.filter((name) => name !== 'Master');
    expect(inBand.checked).toEqual(
        expect.arrayContaining([
            'Master',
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
    const blockedInRows: string[] = [];
    const rowsWithoutMeasuredMore: (string | null)[] = [];
    for (const row of rows) {
        const { checked, covered, blocked } = await readRowControls(page, row, handle);
        blockedInRows.push(...blocked);
        if (!checked.some((name) => name.startsWith('More actions for '))) {
            rowsWithoutMeasuredMore.push(await row.getAttribute('aria-label'));
        }
        checkedInRows.push(...checked);
        coveredInRows.push(...covered);
    }
    // The master has no row in this grid, so every row here holds a More key.
    expect(rowsWithoutMeasuredMore).toEqual([]);
    expect(checkedInRows).toEqual(
        expect.arrayContaining([
            expect.stringMatching(/^Mute /),
            expect.stringMatching(/^More actions for /),
            `Collapse folder ${FOLDER_NAME}`,
            `More actions for ${FOLDER_NAME}`,
        ])
    );
    // One assertion, so a fault in the band never hides one in a row.
    expect(
        { band: coveredKeys, rows: coveredInRows, withoutPressArea: blockedInRows },
        'keys under the resize handle, or without their whole press area'
    ).toEqual({ band: [], rows: [], withoutPressArea: [] });
}
