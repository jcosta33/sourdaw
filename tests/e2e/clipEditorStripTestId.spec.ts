import { type Locator, type Page } from '@playwright/test';

import { import_and_select_audio_clip } from './audioClipFixture';
import { test, expect } from './e2eTest';
import { add_midi_track, launch_new_project, setupWorkspace } from './e2eUtils';
import { pianoRollTool } from './helpers/pianoRollToolbar';

const NARROW_WINDOW = { width: 1024, height: 768 };
const CLIP_COUNT = 8;
const LONG_TRACK_NAME = 'Rhodes electric piano, left hand comping under the second verse, take two';
const LONG_CLIP_NAME = 'Verse two left hand voicings with the pushed anticipations kept in';
const ROW_HEIGHT_PX = 38;
const SLOT_HEIGHT_PX = 26;
const MANY_CLIP_COUNT = 30;
const SLOT_MIN_WIDTH_PX = 96;
const SLOT_MAX_WIDTH_PX = 180;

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

function toolRow(page: Page): Locator {
    return page.getByRole('toolbar', { name: 'Clip editor tools' });
}

function clipSlot(page: Page): Locator {
    // The slot is first in the row; Snap and the folded tool key open menus of their own.
    return toolRow(page).locator('button[aria-haspopup="menu"]').first();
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
    await page.getByRole('menuitem', { name: 'Rename Clip…' }).click();
    const clipInput = page.getByRole('menu').getByRole('textbox');
    await clipInput.fill(LONG_CLIP_NAME);
    await clipInput.press('Enter');
}

/** The long names are on the slot: the clip's cut on screen and whole in its tooltip, the track's in what is said. */
async function expectLongNamesCut(page: Page): Promise<void> {
    const slot = clipSlot(page);
    await expect(slot).toHaveAccessibleName(new RegExp(`^${LONG_CLIP_NAME} .*${LONG_TRACK_NAME}`));
    const name = slot.getByTitle(LONG_CLIP_NAME, { exact: true });
    await expect(name).toBeVisible();
    expect(await name.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeGreaterThan(0);

    const slotBox = await boxOf(slot);
    expect(slotBox.height).toBe(SLOT_HEIGHT_PX);
    expect(slotBox.width).toBeGreaterThanOrEqual(SLOT_MIN_WIDTH_PX);
    expect(slotBox.width).toBeLessThanOrEqual(SLOT_MAX_WIDTH_PX);
}

/** The open clip's row has the focus and lies inside the menu, and the next arrow press reaches its neighbour. */
async function expectMenuAtOpenClip(page: Page, openIndex: number): Promise<void> {
    const menu = page.getByRole('menu');
    const rows = menu.getByRole('menuitemradio');
    const openRow = rows.nth(openIndex);
    await expect(openRow).toHaveAttribute('aria-checked', 'true');
    await expect(openRow).toBeFocused();
    expect(await menu.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
    expectInside(await boxOf(openRow), await boxOf(menu));

    await page.keyboard.press('ArrowDown');
    await expect(rows.nth(openIndex + 1)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(clipSlot(page)).toBeFocused();
}

/** Presses Tab until the control has the focus, at most `most` times. */
async function tabTo(page: Page, control: Locator, most: number): Promise<void> {
    for (let presses = 0; presses < most; presses += 1) {
        if (await control.evaluate((element) => element === element.ownerDocument.activeElement)) {
            break;
        }
        await page.keyboard.press('Tab');
    }
    await expect(control).toBeFocused();
}

/** From the slot, by keyboard alone: into Options, to the first lane's switch, whole on screen, off and on. */
async function expectLaneSwitchInKeyboardReach(page: Page, slot: Locator): Promise<void> {
    const options = page.getByTestId('toolbar-options');
    const laneSwitch = page.getByRole('checkbox', { name: /^First lane/ });
    const tray = page.getByTestId('clip-editor-tray');

    await slot.focus();
    await tabTo(page, options, 10);
    await page.keyboard.press('Enter');
    await tabTo(page, laneSwitch, 10);
    expectInside(await boxOf(laneSwitch), { x: 0, y: 0, ...NARROW_WINDOW });
    await page.keyboard.press('Space');
    await expect(laneSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(tray).toHaveCount(0);
    await page.keyboard.press('Space');
    await expect(laneSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(tray).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(options).toBeFocused();
}

test.describe('Clip editor tool row beside long names', () => {
    test('keeps one row, its controls and every clip in reach at 1024 wide', async ({ page }) => {
        test.setTimeout(150_000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openClipEditor(page);
        await duplicateSelectedClip(page, 2);

        const row = toolRow(page);
        expect((await boxOf(row)).height).toBe(ROW_HEIGHT_PX);

        for (let count = 3; count <= CLIP_COUNT; count += 1) {
            await duplicateSelectedClip(page, count);
        }
        await giveLongNames(page);
        await page.setViewportSize(NARROW_WINDOW);
        await expectLongNamesCut(page);

        const rowBox = await boxOf(row);
        const slot = clipSlot(page);
        // The lane's switch is a row of Options, so Options is the row's last control to keep in reach.
        const options = page.getByTestId('toolbar-options');
        expect(rowBox.height).toBe(ROW_HEIGHT_PX);
        expectInside(await boxOf(slot), rowBox);
        expectInside(await boxOf(options), rowBox);
        expectInside(
            await boxOf(page.getByTestId('clip-editor-tray')),
            await boxOf(page.locator('#bottom-dock-tabpanel'))
        );

        await expectLaneSwitchInKeyboardReach(page, slot);

        const restingShadow = await slot.evaluate((element) => getComputedStyle(element).boxShadow);
        await slot.focus();
        await page.keyboard.press('Tab');
        await expect(pianoRollTool(page, 'Select')).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(slot).toBeFocused();
        await expect(slot).not.toHaveCSS('box-shadow', restingShadow);

        // Forced colours drop that shadow and thicken the slot's outline instead.
        await page.emulateMedia({ forcedColors: 'active' });
        await expect(slot).toHaveCSS('outline-style', 'solid');
        await expect(slot).toHaveCSS('outline-width', '2px');

        await page.keyboard.press('Enter');
        const menu = page.getByRole('menu');
        await expect(menu).toContainText(LONG_TRACK_NAME);
        const rows = menu.getByRole('menuitemradio');
        await expect(rows).toHaveCount(CLIP_COUNT);
        const viewport = { x: 0, y: 0, ...NARROW_WINDOW };
        expectInside(await boxOf(menu), viewport);

        // The renamed first clip is the open one, so the menu opens on its row.
        await expect(rows.first()).toHaveAttribute('aria-checked', 'true');
        await expect(rows.first()).toBeFocused();
        for (let index = 1; index < CLIP_COUNT; index += 1) {
            await page.keyboard.press('ArrowDown');
            await expect(rows.nth(index)).toBeFocused();
            await expect(rows.nth(index)).toHaveCSS('outline-style', 'solid');
            expectInside(await boxOf(rows.nth(index)), await boxOf(menu));
        }

        await page.keyboard.press('Enter');
        await expect(menu).toHaveCount(0);
        await expect(slot).toBeFocused();
    });

    test('opens a long clip menu at the open clip, by keyboard and by mouse', async ({ page }) => {
        test.setTimeout(150_000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openClipEditor(page);
        for (let count = 2; count <= MANY_CLIP_COUNT; count += 1) {
            await duplicateSelectedClip(page, count);
        }

        // Choose a clip far down the list, with a neighbour under it.
        const openIndex = MANY_CLIP_COUNT - 3;
        const slot = clipSlot(page);
        await slot.press('Enter');
        const rows = page.getByRole('menuitemradio');
        await expect(rows).toHaveCount(MANY_CLIP_COUNT);
        await rows.nth(openIndex).click();
        await expect(rows).toHaveCount(0);
        await expect(slot).toBeFocused();

        await page.keyboard.press('Enter');
        await expectMenuAtOpenClip(page, openIndex);

        await slot.click();
        await expectMenuAtOpenClip(page, openIndex);
    });

    test('keeps both audio mode keys whole beside long names at 1024 wide', async ({ page }) => {
        test.setTimeout(150_000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openAudioClipEditor(page);
        await duplicateSelectedClip(page, 2);

        const row = toolRow(page);
        await giveLongNames(page);
        await page.setViewportSize(NARROW_WINDOW);
        await expectLongNamesCut(page);

        const rowBox = await boxOf(row);
        expect(rowBox.height).toBe(ROW_HEIGHT_PX);
        const dockBox = await boxOf(page.locator('#bottom-dock-tabpanel'));
        for (const name of ['Waveform', 'Knead (Pitch)']) {
            const modeKey = await boxOf(row.getByRole('button', { name, exact: true }));
            expectInside(modeKey, rowBox);
            expectInside(modeKey, dockBox);
        }
    });
});
