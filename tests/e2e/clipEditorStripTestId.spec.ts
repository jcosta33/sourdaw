import { type Locator, type Page } from '@playwright/test';

import { import_and_select_audio_clip } from './audioClipFixture';
import { test, expect } from './e2eTest';
import { add_midi_track, launch_new_project, setupWorkspace } from './e2eUtils';

const NARROW_WINDOW = { width: 1024, height: 768 };
const CLIP_COUNT = 8;
const LONG_TRACK_NAME = 'Rhodes electric piano, left hand comping under the second verse, take two';
const LONG_CLIP_NAME = 'Verse two left hand voicings with the pushed anticipations kept in';
const FOCUS_RING_PX = 1;
const NAMES_SHRINK_BELOW_PX = 575;

type Box = { x: number; y: number; width: number; height: number };

async function boxOf(locator: Locator): Promise<Box> {
    const box = await locator.boundingBox();
    if (box === null) {
        throw new Error('element has no box');
    }
    return box;
}

function expectInside(inner: Box, outer: Box, margin = 0): void {
    expect(inner.x - margin).toBeGreaterThanOrEqual(outer.x);
    expect(inner.y - margin).toBeGreaterThanOrEqual(outer.y);
    expect(inner.x + inner.width + margin).toBeLessThanOrEqual(outer.x + outer.width);
    expect(inner.y + inner.height + margin).toBeLessThanOrEqual(outer.y + outer.height);
}

function clipEditorStrip(page: Page): Locator {
    return page.getByTestId('selected-track-clip-count').locator('..');
}

/** The strip draws its names in its own child boxes; the clip keys, which repeat the clip's name, lie deeper. */
function headerClipName(strip: Locator): Locator {
    return strip.locator(':scope > div > span[title]').nth(1);
}

/** One MIDI track with one clip, open in the dock's clip editor. */
async function openClipEditor(page: Page): Promise<void> {
    await add_midi_track(page);

    const timeline = page.getByLabel('Timeline editor surface');
    await timeline.click({ button: 'right', position: { x: 40, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await timeline.dblclick({ position: { x: 40, y: 30 } });
    await expect(page.getByTestId('selected-track-clip-count')).toHaveText('1 clip');
}

/** One audio track with one imported clip, open in the dock's clip editor. */
async function openAudioClipEditor(page: Page): Promise<void> {
    await import_and_select_audio_clip(page);

    const dock = page.getByTestId('toggle-bottom-dock');
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    await page.getByRole('tab', { name: 'Editor' }).click();
    await expect(page.getByTestId('selected-track-clip-count')).toHaveText('1 clip');
}

async function duplicateSelectedClip(page: Page, expectedCount: number): Promise<void> {
    await page.keyboard.press('Alt+d');
    await expect(page.getByTestId('selected-track-clip-count')).toHaveText(`${expectedCount} clips`);
}

async function giveLongNames(page: Page): Promise<void> {
    const trackName = page.locator('[data-track-name]').first();
    await trackName.dblclick();
    const trackInput = page.getByRole('textbox', { name: /^Rename track / });
    await trackInput.fill(LONG_TRACK_NAME);
    await trackInput.press('Enter');

    await page.getByLabel('Timeline editor surface').click({ button: 'right', position: { x: 40, y: 30 } });
    await page.getByRole('menuitem', { name: 'Rename Clip' }).click();
    const clipInput = page.getByRole('menu').getByRole('textbox');
    await clipInput.fill(LONG_CLIP_NAME);
    await clipInput.press('Enter');
}

test.describe('Clip editor strip beside long names', () => {
    test('keeps one key row, its controls and the last key in reach at 1024 wide', async ({ page }) => {
        test.setTimeout(150_000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openClipEditor(page);
        await duplicateSelectedClip(page, 2);

        const strip = clipEditorStrip(page);
        const heightWithoutOverflow = (await boxOf(strip)).height;
        expect(heightWithoutOverflow).toBe(34);

        for (let count = 3; count <= CLIP_COUNT; count += 1) {
            await duplicateSelectedClip(page, count);
        }
        await giveLongNames(page);
        await page.setViewportSize(NARROW_WINDOW);

        await expect(strip).toContainText(LONG_TRACK_NAME);
        await expect(headerClipName(strip)).toContainText(LONG_CLIP_NAME);

        const keys = strip.locator('[data-slot="key-slot"]').getByRole('button');
        await expect(keys).toHaveCount(CLIP_COUNT);
        const scroller = strip.locator('.overflow-x-auto');
        const overflow = await scroller.evaluate((element) => element.scrollWidth - element.clientWidth);
        expect(overflow).toBeGreaterThan(0);

        const scrollerWidth = (await boxOf(scroller)).width;
        for (const key of await keys.all()) {
            expect((await boxOf(key)).width).toBeLessThanOrEqual(scrollerWidth - 2 * FOCUS_RING_PX);
        }

        const stripBox = await boxOf(strip);
        const keyHeight = (await boxOf(keys.first())).height;
        expect(stripBox.height).toBe(heightWithoutOverflow);
        expect(stripBox.height).toBeLessThan(2 * keyHeight);
        expectInside(await boxOf(page.getByTestId('toggle-automation-tray-button')), stripBox);
        expectInside(
            await boxOf(page.getByTestId('clip-editor-tray')),
            await boxOf(page.locator('#bottom-dock-tabpanel'))
        );

        await scroller.evaluate((element) => {
            element.scrollLeft = 0;
        });
        await keys.first().focus();
        for (let step = 1; step < CLIP_COUNT; step += 1) {
            await page.keyboard.press('Tab');
        }
        const lastKey = keys.last();
        await expect(lastKey).toBeFocused();
        expectInside(await boxOf(lastKey), await boxOf(scroller), FOCUS_RING_PX);
        await expect(lastKey).not.toHaveCSS('box-shadow', 'none');

        // Forced colours drop that shadow and show the key's outline, which lies further out.
        await page.emulateMedia({ forcedColors: 'active' });
        await expect(lastKey).toHaveCSS('outline-style', 'solid');
        const outlineReach = await lastKey.evaluate((element) => {
            const style = getComputedStyle(element);
            return parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
        });
        expect(outlineReach).toBeGreaterThan(FOCUS_RING_PX);
        expectInside(await boxOf(lastKey), await boxOf(scroller), outlineReach);
        for (let index = CLIP_COUNT - 2; index >= 0; index -= 1) {
            await page.keyboard.press('Shift+Tab');
            await expect(keys.nth(index)).toBeFocused();
            expectInside(await boxOf(keys.nth(index)), await boxOf(scroller), outlineReach);
        }
    });

    test('keeps both audio mode keys whole beside long names at 1024 wide', async ({ page }) => {
        test.setTimeout(150_000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openAudioClipEditor(page);
        await duplicateSelectedClip(page, 2);

        const strip = clipEditorStrip(page);
        const heightWithShortNames = (await boxOf(strip)).height;

        await giveLongNames(page);
        await page.setViewportSize(NARROW_WINDOW);
        await expect(strip).toContainText(LONG_TRACK_NAME);
        await expect(headerClipName(strip)).toContainText(LONG_CLIP_NAME);

        const stripBox = await boxOf(strip);
        expect(
            stripBox.width,
            `the strip must be under ${NAMES_SHRINK_BELOW_PX}px wide, or the names never shrink to their floor`
        ).toBeLessThan(NAMES_SHRINK_BELOW_PX);
        expect(stripBox.height).toBe(heightWithShortNames);
        const dockBox = await boxOf(page.locator('#bottom-dock-tabpanel'));
        for (const name of ['Waveform', 'Knead (Pitch)']) {
            const modeKey = await boxOf(strip.getByRole('button', { name, exact: true }));
            expectInside(modeKey, stripBox);
            expectInside(modeKey, dockBox);
        }

        const scroller = strip.locator('.overflow-x-auto');
        const scrollerWidth = (await boxOf(scroller)).width;
        const keys = scroller.getByRole('button');
        await expect(keys).toHaveCount(2);
        for (const key of await keys.all()) {
            expect((await boxOf(key)).width).toBeLessThanOrEqual(scrollerWidth - 2 * FOCUS_RING_PX);
        }
    });
});
