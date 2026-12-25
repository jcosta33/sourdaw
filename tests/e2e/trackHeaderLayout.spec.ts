import { env } from 'node:process';

import { type CDPSession, type FrameLocator, type Locator, type Page } from '@playwright/test';
import { stringify as superjsonStringify } from 'superjson';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { DEFAULT_NEW_TRACK_HEIGHT } from '../../src/utils/trackHeightLimits';

import { expect, test } from './e2eTest';
import { LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS, PREFERENCES_STORAGE_KEY, show_variation_lanes } from './e2eUtils';

const HYDRATION_ENTRY = isBuiltE2eShardRun(env)
    ? '/e2e/persisted-hydration.js'
    : '/tests/e2e/persistedHydrationEntry.ts';
const AUDIO_NAME = 'Verse 2 parallel percussion room microphone alternate performance';
const MIDI_NAME = 'Chorus doubled electric piano arrangement with octave harmonies';
const ABOVE_NAME = 'Row above';

type ControlKind = 'variations' | 'monitor' | 'arm' | 'more' | 'mute' | 'solo';

/** Drawn for the row that is pointed at or focused; the variation key only while its lanes are shown. */
const SECONDARY = ['monitor', 'arm', 'more'] as const;

function trackRow(app: FrameLocator, name: string): Locator {
    return app
        .getByRole('grid', { name: 'Track list', exact: true })
        .locator('[data-track-id]')
        .filter({ has: app.getByText(name, { exact: true }) });
}

async function renameTrack(app: FrameLocator, oldName: string, newName: string): Promise<void> {
    await trackRow(app, oldName).click({ button: 'right', position: { x: 8, y: 8 } });
    await app.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    const editor = app.getByRole('textbox', { name: 'Rename Track', exact: true });
    await editor.fill(newName);
    await editor.press('Enter');
    await expect(trackRow(app, newName)).toBeVisible();
}

/** Opens the header's menu of rarer controls, which closes again after each choice. */
async function openTrackOptions(app: FrameLocator): Promise<void> {
    await app.getByRole('button', { name: /^Track options/ }).click();
}

async function addTrack(page: Page, app: FrameLocator, kind: 'Audio' | 'MIDI', name: string): Promise<void> {
    await page.keyboard.press('ControlOrMeta+k');
    const command = app.getByTestId('command-palette-input');
    await command.fill(`Add ${kind} Track`);
    await app.getByRole('option', { name: new RegExp(`^Add ${kind} Track`) }).click();
    await renameTrack(app, `${kind} 1`, name);
}

async function boot(page: Page, scale: number): Promise<FrameLocator> {
    await page.setViewportSize({ width: 1600, height: 560 });
    await page.addInitScript((dismissed) => {
        localStorage.setItem('wd:onboarding-completed', '1');
        localStorage.setItem('sourdaw-alpha-notice-dismissed', dismissed);
        localStorage.setItem('wd:first-load-hint-shown', '1');
        Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
            value: async () => [{ kind: 'audioinput', deviceId: 'room-mic', label: 'Room Microphone', groupId: '' }],
        });
    }, superjsonStringify(true));
    await page.goto('/');
    const app = page.frameLocator('iframe[title="Sourdaw"]');
    await expect(app.getByLabel('Sourdaw — start a project')).toBeVisible({
        timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS,
    });
    await app.locator('#launch-new-project').click();
    await expect(app.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 30_000 });

    if (scale === 125) {
        await app.getByRole('button', { name: 'Open Preferences' }).click();
        const dialog = app.getByRole('dialog');
        await dialog.getByRole('button', { name: 'Appearance' }).click();
        const slider = dialog.getByRole('slider', { name: 'UI Scale' });
        for (let step = 0; step < 5; step += 1) {
            await slider.press('ArrowRight');
        }
        await expect(slider).toHaveAttribute('aria-valuenow', '125');
        await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    }

    const shell = app.getByTestId('app-shell');
    await expect.poll(() => shell.evaluate(() => innerWidth)).toBe(160000 / scale);
    const dock = app.getByRole('button', { name: 'Close bottom dock' });
    if (await dock.isVisible()) {
        await dock.click();
    }
    return app;
}

async function addNestedMidi(app: FrameLocator): Promise<void> {
    await app.getByTestId('app-shell').evaluate(
        async (_, { entry, name }) => {
            const { command }: typeof import('./persistedHydrationEntry') = await import(entry);
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: 'track-header-test-folder', name: 'Overdubs', kind: 'folder' },
            });
            await command.executeAppAction({
                type: 'addTrack',
                payload: { name, kind: 'midi', parentId: 'track-header-test-folder', withoutDefaultDevice: true },
            });
        },
        { entry: HYDRATION_ENTRY, name: MIDI_NAME }
    );
    await expect(app.getByRole('button', { name: 'Collapse folder Overdubs' })).toBeVisible();
    await expect(trackRow(app, MIDI_NAME)).toBeVisible();
}

function trackControl(row: Locator, kind: ControlKind): Locator {
    const labels: Record<ControlKind, RegExp> = {
        variations: /^Variation lanes for /,
        monitor: /^Input monitoring for /,
        arm: /^(?:Dis)?[Aa]rm /,
        more: /^More actions for /,
        mute: /^(?:Un)?[Mm]ute /,
        solo: /^(?:Un)?[Ss]olo /,
    };
    return row.getByRole('button', { name: labels[kind] });
}

/**
 * Every key a row presses over 24px: M and S, what the slots and the folder's menu hold, badge buttons and a
 * folder's chevron.
 */
const ROW_KEYS =
    '[data-track-key], [data-rest] > button, .track-row-name button, .track-row-chevron, [data-freeze-error]';

/**
 * A control's drawn box, and which points of the 24px square centred on it take the pointer: the first and
 * last pixel wholly inside it and its centre, both ways, as far up and down as the row allows below 25px. A pixel
 * the square's edge cuts through goes to whatever starts there, the next key or the resize edge. `insideRow` holds
 * that square against the row's sides, its top and its resize edge. A tooltip over the row is looked through.
 */
async function hitArea(control: Locator) {
    return control.evaluate((element) => {
        const { left, right, top, bottom, width } = element.getBoundingClientRect();
        const header = element.closest('[data-track-menu-anchor]');
        const row = header?.getBoundingClientRect();
        const edge = header?.querySelector('[role="separator"]')?.getBoundingClientRect();
        const x = (left + right) / 2;
        const y = (top + bottom) / 2;
        const half = 12;
        // As high as the space above the resize edge; a folder row has none, only its border.
        const floor = edge?.top ?? (row?.bottom ?? bottom) - 1;
        const halfHigh = Math.min(24, floor - (row?.top ?? top)) / 2;
        const takesPointer = ([pointX, pointY]: number[]) =>
            element.contains(
                document
                    .elementsFromPoint(pointX, pointY)
                    .find((hit) => !hit.closest('[data-radix-popper-content-wrapper]')) ?? null
            );
        // Chrome rounds a hit point up to a whole pixel, in the app's own pixels whatever scales its frame.
        const reached = (centre: number, reach: number) => [
            Math.ceil(centre - reach),
            centre,
            Math.floor(centre + reach) - 1,
        ];
        const square = reached(x, half).flatMap((pointX) => reached(y, halfHigh).map((pointY) => [pointX, pointY]));
        const centreHit = takesPointer([x, y]);
        const pressAreaHit = square.every(takesPointer);
        const anyHit = square.some(takesPointer);
        const insideRow =
            row !== undefined &&
            x - half >= row.left - 0.5 &&
            x + half <= row.right + 0.5 &&
            y - halfHigh >= row.top - 0.5 &&
            y + halfHigh <= floor + 0.5;
        const name = element.closest('.track-row-name')?.getBoundingClientRect();
        const clippedByName = name !== undefined && (left < name.left - 0.5 || right > name.right + 0.5);
        const holder = element.closest('[data-rest]') ?? element;
        const opacity = [element, holder].map((drawn) => getComputedStyle(drawn).opacity);
        const holderWidth = holder.getBoundingClientRect().width;
        return {
            left,
            right,
            top,
            bottom,
            width,
            pressWidth: getComputedStyle(element, '::after').width,
            holderWidth,
            clippedByName,
            centreHit,
            pressAreaHit,
            anyHit,
            insideRow,
            opacity,
        };
    });
}

/**
 * The key check at every width: each drawn key takes the pointer over its whole square, the square lies in the
 * row, and neighbouring centres are at least 24px apart.
 */
async function expectKeyTargets(row: Locator): Promise<void> {
    const centres: number[] = [];
    for (const key of await row.locator(ROW_KEYS).all()) {
        const target = await hitArea(key);
        // A badge the name's box cuts short is not a whole key.
        if (target.width === 0 || target.holderWidth === 0 || target.clippedByName || target.opacity.includes('0')) {
            continue;
        }
        const name = (await key.getAttribute('aria-label')) ?? 'a key';
        expect([target.pressWidth, target.pressAreaHit, target.insideRow], `${name} takes 24px inside the row`).toEqual(
            ['24px', true, true]
        );
        centres.push((target.left + target.right) / 2);
    }
    expect(centres.length, 'the row draws at least one whole key').toBeGreaterThan(0);
    centres.sort((first, second) => first - second);
    const gaps = centres.slice(1).map((centre, index) => centre - Number(centres[index]));
    expect(Math.min(24, ...gaps), 'neighbouring centres are 24px apart').toBeGreaterThanOrEqual(23.9);
}

/** How many points of the name's place, every 2px, would give a click to `control`. */
async function pointsTakenFromName(control: Locator): Promise<number> {
    return control.evaluate((element) => {
        const area = element
            .closest('[data-track-menu-anchor]')
            ?.querySelector('.track-row-name')
            ?.getBoundingClientRect();
        let taken = 0;
        for (let x = (area?.left ?? 0) + 1; x < (area?.right ?? 0); x += 2) {
            for (let y = (area?.top ?? 0) + 1; y < (area?.bottom ?? 0); y += 2) {
                if (element.contains(document.elementFromPoint(x, y))) {
                    taken += 1;
                }
            }
        }
        return taken;
    });
}

/** The pixel over each key's columns, just above its row, belongs to the row above, not to the key. */
async function expectNothingPressedAbove(row: Locator, above: Locator): Promise<void> {
    const aboveId = await above.getAttribute('data-track-id');
    let checked = 0;
    for (const key of await row.locator(ROW_KEYS).all()) {
        const owners = await key.evaluate((element) => {
            const { left, right, width } = element.getBoundingClientRect();
            const header = element.closest('[data-track-menu-anchor]')?.getBoundingClientRect();
            if (width === 0 || !header) {
                return [];
            }
            const centre = (left + right) / 2;
            const y = Math.ceil(header.top) - 1;
            return [Math.ceil(centre - 12), centre, Math.ceil(centre + 12) - 1].map((x) => {
                const hit = document
                    .elementsFromPoint(x, y)
                    .find((found) => !found.closest('[data-radix-popper-content-wrapper]'));
                return hit?.closest('[data-track-id]')?.getAttribute('data-track-id') ?? null;
            });
        });
        if (owners.length > 0) {
            checked += 1;
            const name = (await key.getAttribute('aria-label')) ?? 'a key';
            expect(owners, `${name} leaves the row above its own pixels`).toEqual([aboveId, aboveId, aboveId]);
        }
    }
    expect(checked, 'keys were checked against the row above').toBeGreaterThan(0);
}

/** The rename field, like every key, ends above the resize edge. */
async function expectRenameFieldInside(app: FrameLocator, row: Locator, trackName: string): Promise<void> {
    // The field replaces the name `row` was found by, so hold the row by its id while it is open.
    const id = await row.getAttribute('data-track-id');
    const held = app.locator(`[data-track-id="${id}"]`);
    await row.getByText(trackName, { exact: true }).dblclick({ position: { x: 4, y: 4 } });
    const editor = app.getByRole('textbox', { name: `Rename track ${trackName}`, exact: true });
    await expect(editor).toBeFocused();
    const field = await bounds(editor);
    expect(field.top).toBeGreaterThanOrEqual((await bounds(held)).top - 0.5);
    expect(field.bottom).toBeLessThanOrEqual((await bounds(held.getByRole('separator'))).top + 0.5);
    await editor.press('Escape');
    await expect(editor).toHaveCount(0);
}

/** The name's line box lies inside its row. */
async function expectNameLineInside(row: Locator, trackName: string): Promise<void> {
    const name = await bounds(row.getByText(trackName, { exact: true }));
    const header = await bounds(row.locator('[data-track-menu-anchor]'));
    expect(name.top).toBeGreaterThanOrEqual(header.top - 0.5);
    expect(name.bottom).toBeLessThanOrEqual(header.bottom + 0.5);
}

/**
 * A Compact row, hovered with every key: monitor and arm lit so a narrow row draws them beside M and S, and
 * More reached with the keyboard, which draws all but the lanes key of a narrow row.
 */
async function expectLowRowWhole(
    page: Page,
    app: FrameLocator,
    row: Locator,
    above: Locator,
    trackName: string
): Promise<void> {
    const whole = async () => {
        await expectControlsInside(row);
        await expectOneLine(row);
        await expectNothingPressedAbove(row, above);
        await expectNameLineInside(row, trackName);
    };
    const expectEach = async (kinds: readonly ControlKind[], width: string) => {
        for (const kind of kinds) {
            await expectDrawnKey(trackControl(row, kind), true, `${kind} is drawn in the ${width} row`);
        }
    };
    const resize = app.getByRole('separator', { name: 'Resize track list' });
    for (const width of ['wide', 'narrow'] as const) {
        await resize.press(width === 'wide' ? 'End' : 'Home');
        await leaveTrackList(app);
        await pointAway(app);
        await row.hover({ position: { x: 4, y: 8 } });
        if (width === 'wide') {
            await expectEach(['variations', 'monitor', 'arm', 'more', 'mute', 'solo'], width);
            const badge = row.getByRole('button', { name: 'Freeze error: Disk full' });
            await expectDrawnKey(badge, true, 'the freeze badge is drawn in the wide row');
        } else {
            await expectEach(['monitor', 'arm', 'mute', 'solo'], width);
        }
        await whole();
        await trackControl(row, 'arm').focus();
        await page.keyboard.press('Tab');
        await expectKeyboardFocus(trackControl(row, 'more'));
        await expectEach(['monitor', 'arm', 'more', 'mute', 'solo'], width);
        await whole();
        await leaveTrackList(app);
        await pointAway(app);
        await expectRenameFieldInside(app, row, trackName);
    }
}

/** A folder row's keys, its freeze badge among them, each take their square inside it, wide and narrow. */
async function expectFolderKeys(app: FrameLocator, folder: Locator, folderName: string): Promise<void> {
    const keys = [
        folder.getByRole('button', { name: `Collapse folder ${folderName}` }),
        folder.getByRole('button', { name: 'Freeze error: Disk full' }),
        trackControl(folder, 'more'),
    ];
    const resize = app.getByRole('separator', { name: 'Resize track list' });
    for (const width of ['wide', 'narrow'] as const) {
        await resize.press(width === 'wide' ? 'End' : 'Home');
        await leaveTrackList(app);
        await folder.hover({ position: { x: 60, y: 8 } });
        for (const key of keys) {
            await expectDrawnKey(key, true, `a folder key is whole in the ${width} row`);
        }
        await expectControlsInside(folder);
        await pointAway(app);
    }
}

/** A key that counts as drawn is opaque, and so is its holder; one that does not takes no pointer. */
async function expectDrawnKey(control: Locator, drawn: boolean, message: string) {
    const target = await hitArea(control);
    const seen = drawn ? [target.pressAreaHit, ...target.opacity] : [target.anyHit];
    expect(seen, message).toEqual(drawn ? [true, '1', '1'] : [false]);
    return target;
}

async function bounds(locator: Locator) {
    return locator.evaluate((element) => element.getBoundingClientRect().toJSON() as DOMRect);
}

async function pointAway(app: FrameLocator): Promise<void> {
    await app.getByRole('group', { name: 'Playback controls' }).hover();
}

/** Mute and solo stay whole, inside the row, clear of each other, at every width. */
async function expectMuteAndSolo(row: Locator): Promise<void> {
    await row.scrollIntoViewIfNeeded();
    const mute = await hitArea(trackControl(row, 'mute'));
    const solo = await hitArea(trackControl(row, 'solo'));
    const rowBounds = await bounds(row);

    expect([mute.width, mute.pressAreaHit]).toEqual([20, true]);
    expect([solo.width, solo.pressAreaHit]).toEqual([20, true]);
    expect(mute.right).toBeLessThanOrEqual(solo.left);
    expect(mute.left).toBeGreaterThanOrEqual(rowBounds.left);
    expect(solo.right).toBeLessThanOrEqual(rowBounds.right);
}

/**
 * No control the row draws crosses the row's edge. A hidden M or S takes no width. A button in a closed
 * slot keeps its own box, which the slot clips, so it is not measured but must not take the pointer.
 */
async function expectControlsInside(row: Locator): Promise<void> {
    const wrong = await row.locator('[data-track-menu-anchor]').evaluate((header) => {
        const edge = header.getBoundingClientRect();
        const crossing: (string | null)[] = [];
        const pressableInClosedSlot: (string | null)[] = [];
        for (const control of header.querySelectorAll('button, [role="separator"]')) {
            const { left, right, top, bottom, width } = control.getBoundingClientRect();
            if (control.closest('[data-rest]')?.getBoundingClientRect().width === 0) {
                if (control.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))) {
                    pressableInClosedSlot.push(control.getAttribute('aria-label'));
                }
            } else if (
                width > 0 &&
                (left < edge.left || right > edge.right || top < edge.top || bottom > edge.bottom)
            ) {
                crossing.push(control.getAttribute('aria-label'));
            }
        }
        return { crossing, pressableInClosedSlot };
    });

    expect(wrong).toEqual({ crossing: [], pressableInClosedSlot: [] });
    await expectKeyTargets(row);
}

/** A rename or a key press leaves the row focused, which keeps its controls drawn. */
async function leaveTrackList(app: FrameLocator): Promise<void> {
    await app.getByTestId('app-shell').evaluate((shell) => {
        const focused = shell.ownerDocument.activeElement;
        if (focused instanceof HTMLElement) {
            focused.blur();
        }
    });
}

/** At rest the secondary controls take no pointer; pointing at the row draws all of them after the name. */
async function expectSecondaryControlsOnHover(app: FrameLocator, row: Locator, trackName: string): Promise<void> {
    await leaveTrackList(app);
    await pointAway(app);
    await row.scrollIntoViewIfNeeded();
    const name = row.getByText(trackName, { exact: true });
    const restingName = await bounds(name);
    for (const kind of SECONDARY) {
        await expectDrawnKey(trackControl(row, kind), false, `${kind} is not clickable at rest`);
    }

    await row.hover({ position: { x: 4, y: 8 } });
    for (const kind of SECONDARY) {
        const target = await expectDrawnKey(trackControl(row, kind), true, `${kind} is drawn on hover`);
        expect([target.width, target.pressAreaHit], `${kind} is clickable`).toEqual([20, true]);
    }
    await expectKeyTargets(row);
    const hoveredName = await bounds(name);
    expect(hoveredName.x).toBe(restingName.x);
    expect(hoveredName.width).toBeLessThan(restingName.width);
    for (const kind of SECONDARY) {
        expect((await hitArea(trackControl(row, kind))).left, `${kind} covers the name`).toBeGreaterThanOrEqual(
            hoveredName.right
        );
    }
}

async function expectLongName(row: Locator, trackName: string): Promise<void> {
    const name = row.getByText(trackName, { exact: true });
    await expect(name).toBeVisible();
    expect(
        await name.evaluate((element) => ({
            truncated: element.scrollWidth > element.clientWidth,
            overflow: getComputedStyle(element).textOverflow,
            overflowX: getComputedStyle(element).overflowX,
            whiteSpace: getComputedStyle(element).whiteSpace,
        }))
    ).toEqual({
        truncated: true,
        overflow: 'ellipsis',
        overflowX: expect.stringMatching(/^(?:hidden|clip)$/u),
        whiteSpace: 'nowrap',
    });
}

async function expectKeyboardFocus(
    control: Locator,
    affordance: 'ring' | 'keyRing' | 'rowOutline' = 'ring'
): Promise<void> {
    await expect(control).toBeFocused();
    await expect
        .poll(() =>
            control.evaluate((element, indicator) => {
                if (!element.matches(':focus-visible')) {
                    return false;
                }
                const style = getComputedStyle(element);
                if (indicator === 'rowOutline') {
                    const ground = element.querySelector('[data-track-menu-anchor]');
                    return ground !== null && getComputedStyle(ground, '::before').outlineStyle === 'solid';
                }
                if (indicator === 'keyRing') {
                    // A key always casts a shadow, so look for the ring's own layer: 1px of its colour, outside.
                    const probe = document.createElement('span');
                    probe.style.color = 'var(--color-ring)';
                    (element.closest('[data-track-menu-anchor]') ?? document.body).append(probe);
                    const ringColour = getComputedStyle(probe).color;
                    probe.remove();
                    const ring = `${ringColour} 0px 0px 0px 1px`;
                    return style.boxShadow.split(/,(?![^(]*\))/u).some((layer) => layer.trim() === ring);
                }
                return style.boxShadow !== 'none';
            }, affordance)
        )
        .toBe(true);
}

async function chooseInput(app: FrameLocator, row: Locator, current: string, choice: string): Promise<void> {
    await row.click({ button: 'right', position: { x: 8, y: 8 } });
    await app.getByRole('menuitem', { name: 'Audio Input…', exact: true }).click();
    await expect(app.getByRole('menuitemradio', { name: current, exact: true })).toHaveAttribute(
        'aria-checked',
        'true'
    );
    await app.getByRole('menuitemradio', { name: choice, exact: true }).click();
    await expect(app.getByRole('menu')).toHaveCount(0);
}

async function checkControlInteractions(page: Page, app: FrameLocator, audio: Locator, midi: Locator): Promise<void> {
    const name = audio.getByText(AUDIO_NAME, { exact: true });
    const tooltip = app.getByRole('tooltip').filter({ hasText: AUDIO_NAME });
    await name.hover({ position: { x: 4, y: 6 } });
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('Double-click to rename');
    await page.keyboard.press('Escape');
    await expect(tooltip).toHaveCount(0);

    const variation = trackControl(audio, 'variations');
    const monitor = trackControl(audio, 'monitor');
    const arm = trackControl(audio, 'arm');
    const more = trackControl(audio, 'more');
    const mute = trackControl(audio, 'mute');
    const solo = trackControl(audio, 'solo');

    await pointAway(app);
    await expect(variation).toHaveCount(0);
    await monitor.focus();
    await page.keyboard.press('Shift+Tab');
    await expectKeyboardFocus(audio, 'rowOutline');
    await expect(tooltip).toBeVisible();
    for (const kind of SECONDARY) {
        const target = await hitArea(trackControl(audio, kind));
        expect([target.width, target.pressAreaHit], `${kind} is drawn for the focused row`).toEqual([20, true]);
    }

    await page.keyboard.press('Tab');
    await expectKeyboardFocus(monitor, 'keyRing');
    for (const [target, affordance] of [
        [arm, 'keyRing'],
        [more, 'ring'],
        [mute, 'keyRing'],
        [solo, 'keyRing'],
    ] as const) {
        await page.keyboard.press('Tab');
        await expectKeyboardFocus(target, affordance);
    }
    await page.keyboard.press('Shift+Tab');
    await expectKeyboardFocus(mute, 'keyRing');

    // The menu shows the lanes; their key then stays drawn and hides them again.
    await show_variation_lanes(app, audio);
    await pointAway(app);
    await expect(variation).toHaveAttribute('aria-pressed', 'true');
    expect((await hitArea(variation)).pressAreaHit).toBe(true);
    await variation.click();
    await expect(variation).toHaveCount(0);

    await audio.hover({ position: { x: 4, y: 8 } });
    await expect(monitor).toHaveAccessibleName(`Input monitoring for ${AUDIO_NAME}: Auto`);
    await monitor.click();
    await expect(monitor).toHaveAccessibleName(`Input monitoring for ${AUDIO_NAME}: On`);
    await arm.click();
    await expect(arm).toHaveAccessibleName(`Disarm ${AUDIO_NAME}`);

    // What is switched on stays drawn and clickable once the pointer leaves; the rest does not.
    await pointAway(app);
    expect((await hitArea(monitor)).pressAreaHit).toBe(true);
    expect((await hitArea(arm)).pressAreaHit).toBe(true);
    expect((await hitArea(more)).centreHit).toBe(false);
    await arm.click();
    await expect(arm).toHaveAccessibleName(`Arm ${AUDIO_NAME}`);

    await monitor.click();
    await expect(monitor).toHaveAccessibleName(`Input monitoring for ${AUDIO_NAME}: Off`);
    await monitor.click();
    await expect(monitor).toHaveAccessibleName(`Input monitoring for ${AUDIO_NAME}: Auto`);
    await pointAway(app);
    expect((await hitArea(monitor)).centreHit).toBe(false);
    expect((await hitArea(arm)).centreHit).toBe(false);

    await mute.focus();
    await page.keyboard.press('Space');
    await expect(mute).toHaveAccessibleName(`Unmute ${AUDIO_NAME}`);
    await expect(trackControl(midi, 'mute')).toHaveAccessibleName(`Mute ${MIDI_NAME}`);
    await page.keyboard.press('Space');
    await expect(mute).toHaveAccessibleName(`Mute ${AUDIO_NAME}`);
    // Before any click: a key the mouse has focused leaves Space to the transport.
    await solo.focus();
    await page.keyboard.press('Space');
    await expect(solo).toHaveAccessibleName(`Unsolo ${AUDIO_NAME}`);
    await expect(trackControl(midi, 'solo')).toHaveAccessibleName(`Solo ${MIDI_NAME}`);
    await page.keyboard.press('Space');
    await expect(solo).toHaveAccessibleName(`Solo ${AUDIO_NAME}`);
    await solo.click();
    await expect(solo).toHaveAccessibleName(`Unsolo ${AUDIO_NAME}`);
    await solo.click();
    await expect(solo).toHaveAccessibleName(`Solo ${AUDIO_NAME}`);

    // The menu opens on the row from the keyboard and hands focus back when it closes.
    await pointAway(app);
    await audio.focus();
    await page.keyboard.press('Shift+F10');
    const menu = app.getByRole('menu');
    await expect(menu).toBeFocused();
    const rowBounds = await bounds(audio);
    expect(Math.abs((await bounds(menu)).left - rowBounds.left)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(audio).toBeFocused();

    // The input choice survives selecting another track.
    await chooseInput(app, audio, 'Default', 'Room Microphone');
    await midi.click({ position: { x: 8, y: 8 } });
    await expect(midi).toHaveAttribute('aria-selected', 'true');
    await expect(audio).toHaveAttribute('aria-selected', 'false');
    await audio.click({ position: { x: 8, y: 8 } });
    await chooseInput(app, audio, 'Room Microphone', 'Default');

    await name.dblclick({ position: { x: 4, y: 6 } });
    const editor = app.getByRole('textbox', { name: `Rename track ${AUDIO_NAME}`, exact: true });
    await expect(editor).toBeFocused();
    await editor.fill('Canceled name');
    await editor.press('Escape');
    await expectLongName(audio, AUDIO_NAME);
    await name.dblclick({ position: { x: 4, y: 6 } });
    await editor.fill(`${AUDIO_NAME} revised`);
    await editor.press('Enter');
    await expectLongName(trackRow(app, `${AUDIO_NAME} revised`), `${AUDIO_NAME} revised`);
    await renameTrack(app, `${AUDIO_NAME} revised`, AUDIO_NAME);
}

/**
 * In the narrowest column the name stays where it is and takes its own click. At rest the row draws the
 * lit keys, with M and S while neither monitor nor arm is lit; pointing at it or selecting it draws M, S
 * and the lit keys; a focused button draws them all. Leaves the row as it found it: unarmed, on Auto.
 */
async function expectOneLineRow(page: Page, app: FrameLocator, audio: Locator, midi: Locator): Promise<void> {
    const oneLine = ['monitor', 'arm', 'more', 'mute', 'solo'] as const;
    const name = audio.getByText(AUDIO_NAME, { exact: true });
    const monitor = trackControl(audio, 'monitor');
    const arm = trackControl(audio, 'arm');
    const pressKey = async (control: Locator) => {
        await control.focus();
        await page.keyboard.press('Enter');
    };
    const rest = async () => {
        await midi.click({ position: { x: 8, y: 8 } });
        await leaveTrackList(app);
        // Clicking MIDI can scroll this row under the header in a short window.
        await audio.scrollIntoViewIfNeeded();
        await pointAway(app);
        await expect(audio).toHaveAttribute('aria-selected', 'false');
    };
    await rest();
    const restingX = (await bounds(name)).x;
    const expectDrawn = async (drawn: readonly ControlKind[]) => {
        const target = await hitArea(name);
        expect([target.left, target.centreHit], 'the name stays and takes its own click').toEqual([restingX, true]);
        expect(target.width).toBeGreaterThanOrEqual(20);
        for (const kind of oneLine) {
            const key = await expectDrawnKey(trackControl(audio, kind), drawn.includes(kind), `${kind} is drawn`);
            if (!drawn.includes(kind) && (kind === 'mute' || kind === 'solo')) {
                expect(key.width, `${kind} takes no width`).toBe(0);
                expect(await pointsTakenFromName(trackControl(audio, kind)), `${kind} takes no click`).toBe(0);
            }
        }
        await expectControlsInside(audio);
    };
    const leftEdges = async (kinds: readonly ControlKind[]) => {
        const edges: number[] = [];
        for (const kind of kinds) {
            edges.push((await hitArea(trackControl(audio, kind))).left);
        }
        return edges;
    };
    /** A key drawn at rest stays where it is while others join it. */
    const expectDrawnOnHoverAndSelection = async (atRest: readonly ControlKind[], drawn: readonly ControlKind[]) => {
        const restingEdges = await leftEdges(atRest);
        await audio.hover({ position: { x: 4, y: 8 } });
        await expectDrawn(drawn);
        expect(await leftEdges(atRest), 'the keys stay on hover').toEqual(restingEdges);
        await audio.click({ position: { x: 4, y: 8 } });
        await pointAway(app);
        await expect(audio).toHaveAttribute('aria-selected', 'true');
        await expectDrawn(drawn);
        expect(await leftEdges(atRest), 'the keys stay once selected').toEqual(restingEdges);
    };

    await expectDrawn(['mute', 'solo']);
    await expectDrawnOnHoverAndSelection(['mute', 'solo'], ['mute', 'solo']);
    const unlitEdges = await leftEdges(['mute', 'solo']);

    // The keyboard reaches the keys the pointer leaves out.
    await arm.focus();
    await page.keyboard.press('Tab');
    await expectKeyboardFocus(trackControl(audio, 'more'));
    for (const kind of oneLine) {
        expect((await hitArea(trackControl(audio, kind))).centreHit, `${kind} is drawn`).toBe(true);
    }
    expect(await leftEdges(['mute', 'solo'])).toEqual(unlitEdges);
    await expectControlsInside(audio);

    await pressKey(arm);
    await pressKey(monitor);
    await expect(arm).toHaveAccessibleName(`Disarm ${AUDIO_NAME}`);
    await expect(monitor).toHaveAccessibleName(`Input monitoring for ${AUDIO_NAME}: On`);
    await rest();
    await expectDrawn(['monitor', 'arm']);
    expect((await hitArea(monitor)).pressAreaHit).toBe(true);
    expect((await hitArea(arm)).pressAreaHit).toBe(true);
    const litEdges = await leftEdges(['monitor', 'arm']);
    await expectDrawnOnHoverAndSelection(['monitor', 'arm'], ['monitor', 'arm', 'mute', 'solo']);
    await expect(monitor).toHaveAccessibleName(`Input monitoring for ${AUDIO_NAME}: On`);

    // With both lit, More is the one key the keyboard adds to them.
    await trackControl(audio, 'solo').focus();
    await page.keyboard.press('Shift+Tab');
    await expectKeyboardFocus(trackControl(audio, 'mute'), 'keyRing');
    expect(await leftEdges(['monitor', 'arm'])).toEqual(litEdges);
    await expectControlsInside(audio);

    await pressKey(arm);
    await pressKey(monitor);
    await pressKey(monitor);
    await expect(arm).toHaveAccessibleName(`Arm ${AUDIO_NAME}`);
    await expect(monitor).toHaveAccessibleName(`Input monitoring for ${AUDIO_NAME}: Auto`);
    await leaveTrackList(app);
    await pointAway(app);
}

/**
 * A shown scrollbar takes 11px of the list. Padding stands in for whatever part of that the browser has not
 * reserved: a second 11px beside a reserved one would leave a row no window draws, too narrow for five keys.
 */
async function expectOneLineRowBesideScrollbar(page: Page, app: FrameLocator, audio: Locator, midi: Locator) {
    await expectOneLineRow(page, app, audio, midi);
    const scroller = app.getByRole('grid', { name: 'Track list', exact: true }).locator('..');
    await scroller.evaluate((element) => {
        element.style.paddingRight = `${Math.max(0, 11 - (element.offsetWidth - element.clientWidth))}px`;
    });
    await expect.poll(async () => (await bounds(scroller)).width - (await bounds(audio)).width).toBeCloseTo(11, 1);
    await expectOneLineRow(page, app, audio, midi);
    await scroller.evaluate((element) => {
        element.style.paddingRight = '';
    });
}

async function addDeepFolder(app: FrameLocator): Promise<void> {
    await app.getByTestId('app-shell').evaluate(
        async (_, { entry }) => {
            const { command }: typeof import('./persistedHydrationEntry') = await import(entry);
            let parentId = 'track-header-test-folder';
            for (const [id, name] of [
                ['track-header-test-takes', 'Takes'],
                ['track-header-test-comps', 'Comps'],
                ['track-header-test-deep', 'Deep takes'],
            ] as const) {
                await command.executeAppAction({ type: 'addTrack', payload: { id, name, kind: 'folder', parentId } });
                parentId = id;
            }
            // Only a folder that hosts pad outputs has a strip to mute.
            await command.executeAppAction({
                type: 'addDevice',
                payload: { trackId: parentId, deviceId: 'track-header-test-toaster', deviceType: 'toaster' },
            });
        },
        { entry: HYDRATION_ENTRY }
    );
    await expect(trackRow(app, 'Deep takes')).toBeVisible();
}

/** Everything a folder row draws lies inside it, and its name keeps 20px. */
async function expectFolderInside(row: Locator): Promise<void> {
    await expectControlsInside(row);
    const rowBounds = await bounds(row);
    for (const part of [
        row.locator('.track-row-title'),
        row.locator('[title="Muted"]'),
        row.getByTestId('track-hidden-badge'),
    ]) {
        const { left, right } = await bounds(part);
        expect(left).toBeGreaterThanOrEqual(rowBounds.left);
        expect(right).toBeLessThanOrEqual(rowBounds.right);
    }
    expect((await bounds(row.locator('.track-row-title'))).width).toBeGreaterThanOrEqual(20);
}

/** Tests hide scrollbars; 11px of padding on the list stands in for a shown one. */
async function padTrackList(app: FrameLocator, paddingRight: '' | '11px'): Promise<void> {
    await app
        .getByRole('grid', { name: 'Track list', exact: true })
        .locator('..')
        .evaluate((element, padding) => {
            element.style.paddingRight = padding;
        }, paddingRight);
}

async function pressWithKeyboard(page: Page, control: Locator): Promise<void> {
    await control.focus();
    await page.keyboard.press('Enter');
}

/** The keys drawn at rest keep their x while the pointer or the selection draws the others. */
async function expectKeysStay(
    app: FrameLocator,
    row: Locator,
    other: Locator,
    atRest: readonly ControlKind[],
    joining: readonly ControlKind[]
): Promise<void> {
    await other.click({ position: { x: 8, y: 8 } });
    await leaveTrackList(app);
    await row.scrollIntoViewIfNeeded();
    await pointAway(app);
    await expect(row).toHaveAttribute('aria-selected', 'false');

    const restingEdges: number[] = [];
    for (const kind of atRest) {
        const key = await expectDrawnKey(trackControl(row, kind), true, `${kind} is drawn at rest`);
        restingEdges.push(key.left);
    }
    for (const kind of joining) {
        await expectDrawnKey(trackControl(row, kind), false, `${kind} is away at rest`);
    }

    const expectJoined = async () => {
        const edges: number[] = [];
        for (const kind of atRest) {
            edges.push((await hitArea(trackControl(row, kind))).left);
        }
        expect(edges, 'the keys drawn at rest stay').toEqual(restingEdges);
        for (const kind of joining) {
            await expectDrawnKey(trackControl(row, kind), true, `${kind} joins`);
        }
        await expectControlsInside(row);
    };
    await row.hover({ position: { x: 4, y: 8 } });
    await expectJoined();
    await row.click({ position: { x: 4, y: 8 } });
    await pointAway(app);
    await expect(row).toHaveAttribute('aria-selected', 'true');
    await expectJoined();
}

/** Opens the session view and narrows the window until the track list is squeezed below its narrowest. */
async function squeezeTrackList(page: Page, app: FrameLocator): Promise<void> {
    await app.getByTestId('toggle-dual-view').click();
    const handle = app.getByRole('separator', { name: 'Resize track list' });
    for (let width = 1400; width >= 400; width -= 8) {
        await page.setViewportSize({ width, height: 560 });
        await app
            .getByTestId('app-shell')
            .evaluate(() => new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted))));
        const shown = Number(await handle.getAttribute('aria-valuenow'));
        if (shown >= 124 && shown <= 133) {
            return;
        }
    }
    throw new Error('no window width squeezed the track list to between 124px and 133px');
}

for (const scale of [100, 125]) {
    test(`a single lit key holds its place in a narrow row at ${scale}%`, async ({ page }) => {
        const app = await boot(page, scale);
        await addTrack(page, app, 'Audio', AUDIO_NAME);
        await addNestedMidi(app);
        await app.getByRole('separator', { name: 'Resize track list' }).press('Home');
        const audio = trackRow(app, AUDIO_NAME);
        const midi = trackRow(app, MIDI_NAME);

        for (const paddingRight of ['', '11px'] as const) {
            await padTrackList(app, paddingRight);
            await pressWithKeyboard(page, trackControl(audio, 'arm'));

            // S is drawn beside a lit M, so M does not move to make room for it.
            await pressWithKeyboard(page, trackControl(audio, 'mute'));
            await expectKeysStay(app, audio, midi, ['mute', 'solo', 'arm'], []);
            await pressWithKeyboard(page, trackControl(audio, 'mute'));

            // M joins on the name's side of a lit S.
            await pressWithKeyboard(page, trackControl(audio, 'solo'));
            await expectKeysStay(app, audio, midi, ['solo', 'arm'], ['mute']);
            await pressWithKeyboard(page, trackControl(audio, 'solo'));

            await pressWithKeyboard(page, trackControl(audio, 'arm'));
            await expect(trackControl(audio, 'arm')).toHaveAccessibleName(`Arm ${AUDIO_NAME}`);
        }

        // A window too small for the narrowest column: the name gives way, the meter and the keys stay whole.
        await pressWithKeyboard(page, trackControl(audio, 'arm'));
        await pressWithKeyboard(page, trackControl(audio, 'monitor'));
        await leaveTrackList(app);
        await squeezeTrackList(page, app);
        await audio.scrollIntoViewIfNeeded();
        await audio.hover({ position: { x: 4, y: 8 } });
        for (const kind of ['monitor', 'arm', 'mute', 'solo'] as const) {
            await expectDrawnKey(trackControl(audio, kind), true, `${kind} is whole`);
        }
        await expectControlsInside(audio);
        expect((await bounds(audio.locator('.track-row-name'))).width).toBeLessThan(20);
        await expect(audio.locator('canvas')).toBeVisible();
    });
}

async function failFreeze(app: FrameLocator, trackName: string, failed: boolean): Promise<void> {
    await app.getByTestId('app-shell').evaluate(
        async (_, { entry, name, hasFailed }) => {
            const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
            const state = arrangement.trackStore.value!;
            const withFreeze = (track: (typeof state.tracks)[number]) => {
                if (track.name !== name) {
                    return track;
                }
                if (hasFailed) {
                    return { ...track, freezeState: { status: 'error' as const, errorMessage: 'Disk full' } };
                }
                return { ...track, freezeState: { status: 'unfrozen' as const } };
            };
            arrangement.trackStore.set({ ...state, tracks: state.tracks.map(withFreeze) });
        },
        { entry: HYDRATION_ENTRY, name: trackName, hasFailed: failed }
    );
}

/** A row's four key places, 24px each, its 2px colour strip and the 4px the line stands off the row's sides. */
const FOUR_KEYS_AND_STRIP = 102;

/**
 * The name keeps `least` px, 20 unless the row cannot hold that, takes its own click and lies inside the row,
 * as every control does.
 */
async function expectNameKept(row: Locator, trackName: string, least = 20): Promise<void> {
    const name = await hitArea(row.getByText(trackName, { exact: true }));
    const rowBounds = await bounds(row);
    expect(name.width).toBeGreaterThanOrEqual(least);
    expect(name.centreHit).toBe(true);
    expect(name.left).toBeGreaterThanOrEqual(rowBounds.left);
    expect(name.right).toBeLessThanOrEqual(rowBounds.right);
    await expectControlsInside(row);
}

for (const scale of [100, 125]) {
    test(`a Compact row keeps its keys and their areas inside it at ${scale}%`, async ({ page }) => {
        const app = await boot(page, scale);
        await addTrack(page, app, 'Audio', ABOVE_NAME);
        await addTrack(page, app, 'Audio', AUDIO_NAME);
        await addNestedMidi(app);
        const cycle = app.getByTestId('track-height-cycle');
        await openTrackOptions(app);
        await cycle.click();
        await openTrackOptions(app);
        await cycle.click();
        await openTrackOptions(app);
        await expect(cycle).toHaveAccessibleName('Track height: Compact');
        await page.keyboard.press('Escape');
        await expect(app.getByRole('menu')).toHaveCount(0);
        const audio = trackRow(app, AUDIO_NAME);
        const above = trackRow(app, ABOVE_NAME);
        const resize = audio.getByRole('separator', { name: `Resize ${AUDIO_NAME} height` });
        await expect(resize).toHaveAttribute('aria-valuenow', '25');
        await pressWithKeyboard(page, trackControl(audio, 'arm'));
        await pressWithKeyboard(page, trackControl(audio, 'monitor'));
        // A wide row then draws their key too, which makes every key a row can hold.
        await show_variation_lanes(app, audio);
        // Showing lanes opens the Takes dock, which in this short window would cover the rows.
        await app.getByRole('button', { name: 'Close bottom dock' }).click();
        await failFreeze(app, AUDIO_NAME, true);
        await failFreeze(app, 'Overdubs', true);

        await expectLowRowWhole(page, app, audio, above, AUDIO_NAME);

        await resize.press('ArrowUp');
        await expect(resize).toHaveAttribute('aria-valuenow', '18.75');
        await expectLowRowWhole(page, app, audio, above, AUDIO_NAME);

        await expectFolderKeys(app, trackRow(app, 'Overdubs'), 'Overdubs');
    });
}

for (const scale of [100, 125]) {
    test(`a status badge leaves a narrow row its name and keeps its focus at ${scale}%`, async ({ page }) => {
        const app = await boot(page, scale);
        await addTrack(page, app, 'Audio', AUDIO_NAME);
        await addNestedMidi(app);
        const widthHandle = app.getByRole('separator', { name: 'Resize track list' });
        await widthHandle.press('Home');
        const audio = trackRow(app, AUDIO_NAME);
        const midi = trackRow(app, MIDI_NAME);
        const badge = audio.getByRole('button', { name: 'Freeze error: Disk full' });

        // With nothing lit, the focused badge is drawn beside the name and takes the pointer.
        for (const paddingRight of ['', '11px'] as const) {
            await padTrackList(app, paddingRight);
            await failFreeze(app, AUDIO_NAME, true);
            await midi.click({ position: { x: 8, y: 8 } });
            await audio.scrollIntoViewIfNeeded();
            await pointAway(app);
            await expectDrawnKey(badge, true, 'the badge takes its whole square where it has room');
            await audio.focus();
            await page.keyboard.press('Tab');
            await expectKeyboardFocus(badge);
            const drawn = await hitArea(badge);
            expect([drawn.width, drawn.centreHit]).toEqual([20, true]);
            await expectNameKept(audio, AUDIO_NAME);
            await failFreeze(app, AUDIO_NAME, false);
        }

        // A hidden track's badge gives way to the name once all four keys are drawn.
        await padTrackList(app, '');
        await pressWithKeyboard(page, trackControl(audio, 'arm'));
        await pressWithKeyboard(page, trackControl(audio, 'monitor'));
        await leaveTrackList(app);
        await audio.click({ button: 'right', position: { x: 8, y: 8 } });
        await app.getByRole('menuitem', { name: 'Hide Track', exact: true }).click();
        await openTrackOptions(app);
        await app.getByRole('menuitemcheckbox', { name: /^Show hidden tracks/ }).click();
        await expect(audio.getByTestId('track-hidden-badge')).toBeAttached();
        for (const paddingRight of ['', '11px'] as const) {
            await padTrackList(app, paddingRight);
            await midi.click({ position: { x: 8, y: 8 } });
            await leaveTrackList(app);
            await audio.scrollIntoViewIfNeeded();
            await pointAway(app);
            await expectNameKept(audio, AUDIO_NAME);
            await audio.hover({ position: { x: 4, y: 8 } });
            // Pointed at, the row draws all four keys. The padding adds to the gutter the list already
            // reserves, and that row, narrower than any the app lays out, leaves the name under 20px.
            const room = (await bounds(audio)).width - FOUR_KEYS_AND_STRIP;
            await expectNameKept(audio, AUDIO_NAME, Math.min(20, room));
            await expectLongName(audio, AUDIO_NAME);
        }
    });
}

type Place = { x: number; y: number; width: number; height: number };

/**
 * A finger tap in the middle of a place, waited for until its click has reached the row. The row is
 * left saying what kind of pointer pressed it.
 */
async function tapByFinger(session: CDPSession, row: Locator, place: Place): Promise<void> {
    await row.evaluate((element) => {
        element.removeAttribute('data-tapped');
        element.removeAttribute('data-pressed-by');
        element.addEventListener(
            'pointerdown',
            (event) => {
                if (event instanceof PointerEvent) {
                    element.setAttribute('data-pressed-by', event.pointerType);
                }
            },
            { capture: true, once: true }
        );
        element.addEventListener('click', () => element.setAttribute('data-tapped', 'true'), {
            capture: true,
            once: true,
        });
    });
    await session.send('Input.synthesizeTapGesture', {
        x: place.x + place.width / 2,
        y: place.y + place.height / 2,
        gestureSourceType: 'touch',
    });
    await expect(row).toHaveAttribute('data-tapped', 'true');
}

test('a finger tap presses no row key that the tap itself would draw', async ({ page }) => {
    const app = await boot(page, 100);
    await addTrack(page, app, 'Audio', AUDIO_NAME);
    await addTrack(page, app, 'Audio', ABOVE_NAME);
    const audio = trackRow(app, AUDIO_NAME);
    const other = trackRow(app, ABOVE_NAME);
    const grid = app.getByRole('grid', { name: 'Track list', exact: true });
    const arm = trackControl(audio, 'arm');
    const monitor = trackControl(audio, 'monitor');
    const more = trackControl(audio, 'more');
    const menu = app.getByRole('menu');
    const session = await page.context().newCDPSession(page);

    /** Where the mouse draws a key of the row; the key is away again once the pointer has left. */
    const placeOf = async (key: Locator) => {
        await leaveTrackList(app);
        await audio.hover({ position: { x: 4, y: 8 } });
        const place = await key.boundingBox();
        if (!place) {
            throw new Error('the pointed-at row draws no such key');
        }
        await pointAway(app);
        await expectDrawnKey(key, false, 'the key is away before the tap');
        return place;
    };
    const tap = async (place: Place) => tapByFinger(session, audio, place);
    const expectUntouched = async () => {
        await expect(arm).toHaveAccessibleName(`Arm ${AUDIO_NAME}`);
        await expect(monitor).toHaveAccessibleName(`Input monitoring for ${AUDIO_NAME}: Auto`);
    };

    // A row already selected with the mouse draws More only once the finger's tap has ended.
    await audio.click({ position: { x: 8, y: 8 } });
    await expect(audio).toHaveAttribute('aria-selected', 'true');
    await tap(await placeOf(more));
    await expect(menu).toHaveCount(0);
    await expectUntouched();
    await expectDrawnKey(more, true, 'the selected row draws More after a tap');
    await expect(grid).toHaveAttribute('data-touch-pointer', 'used');
    const drawnMore = await more.boundingBox();
    if (!drawnMore) {
        throw new Error('the tapped row draws no More key');
    }
    await tap(drawnMore);
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);

    for (const key of [arm, monitor]) {
        for (const selected of [false, true]) {
            await (selected ? audio : other).click({ position: { x: 8, y: 8 } });
            const place = await placeOf(key);
            await expect(audio).toHaveAttribute('aria-selected', String(selected));

            await tap(place);

            await expect(audio).toHaveAttribute('aria-selected', 'true');
            await expectDrawnKey(key, false, 'the tap draws no hover key');
            await expect(menu).toHaveCount(0);
            await expectDrawnKey(more, true, 'the selected row draws More after a tap');
            // Chrome's mouse events after a tap bring no mouse pointer event, so the list stays marked.
            await expect(grid).toHaveAttribute('data-touch-pointer', 'used');

            await audio.hover({ position: { x: 4, y: 8 } });
            await expect(grid).not.toHaveAttribute('data-touch-pointer');
            await expectUntouched();
            await expectDrawnKey(arm, true, 'the mouse draws Arm again');
            await arm.click();
            await expect(arm).toHaveAccessibleName(`Disarm ${AUDIO_NAME}`);
            await arm.click();
            await expect(arm).toHaveAccessibleName(`Arm ${AUDIO_NAME}`);
        }
    }
});

test.describe('on a screen that takes a finger beside the mouse', () => {
    // The page keeps its hover, so the finger arrives from the browser and no touch screen is emulated:
    // that would report a screen with no pointer that hovers, on which no row draws a hover key.
    test('a finger tap arms the track with the Arm key of the row the mouse rests on', async ({ page }) => {
        const app = await boot(page, 100);
        await addTrack(page, app, 'Audio', AUDIO_NAME);
        const audio = trackRow(app, AUDIO_NAME);
        const arm = trackControl(audio, 'arm');
        const session = await page.context().newCDPSession(page);
        expect(await audio.evaluate(() => matchMedia('(hover: hover)').matches)).toBe(true);

        await leaveTrackList(app);
        await audio.hover({ position: { x: 4, y: 8 } });
        await expectDrawnKey(arm, true, 'the resting mouse draws Arm');
        const place = await arm.boundingBox();
        if (!place) {
            throw new Error('the pointed-at row draws no Arm key');
        }
        await expect(arm).toHaveAccessibleName(`Arm ${AUDIO_NAME}`);
        expect(await audio.evaluate((row) => row.matches(':hover'))).toBe(true);
        await tapByFinger(session, audio, place);

        await expect(audio).toHaveAttribute('data-pressed-by', 'touch');
        await expect(arm).toHaveAccessibleName(`Disarm ${AUDIO_NAME}`);
    });
});

/**
 * For each side of a row's screenshot, the largest share any one of its three outermost pixel lines has in the
 * ring colour.
 */
async function ringShareBySide(page: Page, row: Locator, screenshot: Buffer) {
    const ring = await row.locator('[data-track-menu-anchor]').evaluate((ground) => {
        const probe = ground.ownerDocument.createElement('span');
        probe.style.color = 'var(--color-ring)';
        ground.append(probe);
        const colour = getComputedStyle(probe).color;
        probe.remove();
        return colour;
    });
    return page.evaluate(
        async ({ png, colour }) => {
            const bytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0));
            const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
            const canvas = document.createElement('canvas');
            canvas.width = image.width;
            canvas.height = image.height;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            if (!context) {
                throw new Error('no 2D context to read the screenshot with');
            }

            context.fillStyle = colour;
            context.fillRect(0, 0, 1, 1);
            const wanted = context.getImageData(0, 0, 1, 1).data;
            context.drawImage(image, 0, 0);
            const { width, height } = canvas;
            const pixels = context.getImageData(0, 0, width, height).data;

            const isRing = (x: number, y: number) =>
                [0, 1, 2].every((channel) => Math.abs(pixels[(y * width + x) * 4 + channel] - wanted[channel]) <= 8);
            const bestShare = (length: number, pointAt: (along: number, depth: number) => [number, number]) =>
                Math.max(
                    ...[0, 1, 2].map((depth) => {
                        let matching = 0;
                        for (let along = 0; along < length; along += 1) {
                            if (isRing(...pointAt(along, depth))) {
                                matching += 1;
                            }
                        }
                        return matching / length;
                    })
                );
            return {
                top: bestShare(width, (along, depth) => [along, depth]),
                bottom: bestShare(width, (along, depth) => [along, height - 1 - depth]),
                left: bestShare(height, (along, depth) => [depth, along]),
                right: bestShare(height, (along, depth) => [width - 1 - depth, along]),
            };
        },
        { png: screenshot.toString('base64'), colour: ring }
    );
}

for (const theme of ['dark', 'light'] as const) {
    test(`a row that holds the keyboard is outlined on all four sides in the ${theme} theme`, async ({ page }) => {
        await page.addInitScript(
            ({ key, value }) => {
                localStorage.setItem(key, value);
            },
            { key: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }
        );
        const app = await boot(page, 100);
        await expect(app.locator('html')).toHaveCSS('color-scheme', theme);
        for (const name of ['Top row', 'Middle row', 'Bottom row']) {
            await addTrack(page, app, 'Audio', name);
        }
        const middle = trackRow(app, 'Middle row');
        const ground = middle.locator('[data-track-menu-anchor]');
        const neighbours = [trackRow(app, 'Top row'), trackRow(app, 'Bottom row')];

        // The selected row is the tab stop, and its wash is the ground the outline has to show on.
        await middle.click({ position: { x: 8, y: 8 } });
        await leaveTrackList(app);
        await pointAway(app);
        const resting = await ringShareBySide(page, middle, await ground.screenshot({ animations: 'disabled' }));
        const restingNeighbours: Buffer[] = [];
        for (const neighbour of neighbours) {
            restingNeighbours.push(await neighbour.screenshot({ animations: 'disabled' }));
        }

        await trackControl(middle, 'monitor').focus();
        await page.keyboard.press('Shift+Tab');
        await expectKeyboardFocus(middle, 'rowOutline');
        const focused = await ringShareBySide(page, middle, await ground.screenshot({ animations: 'disabled' }));

        for (const side of ['top', 'bottom', 'left', 'right'] as const) {
            expect(resting[side], `${side} edge at rest`).toBeLessThan(0.1);
            expect(focused[side], `${side} edge with the keyboard`).toBeGreaterThanOrEqual(0.9);
        }
        for (const [index, neighbour] of neighbours.entries()) {
            const now = await neighbour.screenshot({ animations: 'disabled' });
            expect(now.equals(restingNeighbours[index]), 'a neighbouring row keeps its pixels').toBe(true);
        }

        // A hidden row is dimmed, yet its outline keeps its strength while what it holds stays dimmed.
        await leaveTrackList(app);
        await middle.click({ button: 'right', position: { x: 8, y: 8 } });
        await app.getByRole('menuitem', { name: 'Hide Track', exact: true }).click();
        await openTrackOptions(app);
        await app.getByRole('menuitemcheckbox', { name: /^Show hidden tracks/ }).click();
        await middle.click({ position: { x: 8, y: 8 } });
        await leaveTrackList(app);
        await pointAway(app);
        const line = ground.locator('.track-row-line');
        const strip = ground.locator('.track-row-strip');
        await expect(ground).toHaveCSS('opacity', '0.5');
        await expect(line).toHaveCSS('filter', 'none');

        await trackControl(middle, 'monitor').focus();
        await page.keyboard.press('Shift+Tab');
        await expectKeyboardFocus(middle, 'rowOutline');
        const hidden = await ringShareBySide(page, middle, await ground.screenshot({ animations: 'disabled' }));

        for (const side of ['top', 'bottom', 'left', 'right'] as const) {
            expect(hidden[side], `${side} edge of the hidden row with the keyboard`).toBeGreaterThanOrEqual(0.9);
        }
        await expect(ground).toHaveCSS('opacity', '1');
        await expect(line).toHaveCSS('filter', 'opacity(0.5)');
        await expect(strip).toHaveCSS('filter', 'none');
    });
}

for (const scale of [100, 125]) {
    test(`a muted, hidden folder three deep stays inside the narrowest column at ${scale}%`, async ({ page }) => {
        const app = await boot(page, scale);
        await addNestedMidi(app);
        await addDeepFolder(app);
        const deep = trackRow(app, 'Deep takes');
        await deep.click({ button: 'right', position: { x: 60, y: 8 } });
        await app.getByRole('menuitemcheckbox', { name: 'Mute', exact: true }).click();
        await deep.click({ button: 'right', position: { x: 60, y: 8 } });
        await app.getByRole('menuitem', { name: 'Hide Track', exact: true }).click();
        await openTrackOptions(app);
        await app.getByRole('menuitemcheckbox', { name: /^Show hidden tracks/ }).click();
        await app.getByRole('separator', { name: 'Resize track list' }).press('Home');

        for (const paddingRight of ['', '11px']) {
            await app
                .getByRole('grid', { name: 'Track list', exact: true })
                .locator('..')
                .evaluate((element, padding) => {
                    element.style.paddingRight = padding;
                }, paddingRight);
            await leaveTrackList(app);
            await pointAway(app);
            await expectFolderInside(deep);
            await expect(deep.locator('.track-row-count'), 'the count is drawn at rest').toBeVisible();
            await deep.hover({ position: { x: 60, y: 8 } });
            expect((await hitArea(trackControl(deep, 'more'))).centreHit).toBe(true);
            await expect(deep.locator('.track-row-count')).toBeHidden();
            await expectFolderInside(deep);
        }
    });
}

/**
 * A click in the middle of the name's place selects the row. The place is measured with the pointer on the row,
 * and in a narrow column also at rest: there nothing the pointer draws may stand where the name was.
 */
async function expectNameAreaSelects(
    page: Page,
    app: FrameLocator,
    row: Locator,
    other: Locator,
    measured: readonly ('at rest' | 'pointed at')[]
): Promise<void> {
    for (const when of measured) {
        await other.click({ position: { x: 8, y: 8 } });
        await leaveTrackList(app);
        await row.scrollIntoViewIfNeeded();
        await pointAway(app);
        await expect(row).toHaveAttribute('aria-selected', 'false');
        if (when === 'pointed at') {
            await row.hover({ position: { x: 4, y: 8 } });
        }
        const area = await row.locator('.track-row-name').boundingBox();
        if (!area) {
            throw new Error('the row draws no name');
        }
        await page.mouse.click(area.x + area.width / 2, area.y + area.height / 2);
        await expect(row).toHaveAttribute('aria-selected', 'true');
    }
}

async function expectSpacePlaysAfterRowMenu(page: Page, app: FrameLocator, row: Locator): Promise<void> {
    const transport = app.getByRole('group', { name: 'Playback controls' });
    await row.click({ button: 'right', position: { x: 8, y: 8 } });
    await expect(app.getByRole('menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(app.getByRole('menu')).toHaveCount(0);
    await page.keyboard.press('Space');
    await expect(transport.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    await page.keyboard.press('Space');
    await expect(transport.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
}

/** With lanes shown, a narrow row leaves their key to the menu for the mouse and draws it for Tab. */
async function expectVariationKeyByKeyboard(page: Page, app: FrameLocator, row: Locator): Promise<void> {
    const variation = trackControl(row, 'variations');
    await show_variation_lanes(app, row);
    await leaveTrackList(app);
    await pointAway(app);
    await expectDrawnKey(variation, false, 'the lanes key is away at rest');
    await row.hover({ position: { x: 4, y: 8 } });
    await expectDrawnKey(variation, false, 'the lanes key is away on hover');
    await pointAway(app);
    await row.focus();
    await page.keyboard.press('Tab');
    await expectKeyboardFocus(variation);
    await expectDrawnKey(variation, true, 'the lanes key is drawn for the keyboard');
    await page.keyboard.press('Enter');
    await expect(variation).toHaveCount(0);
    await leaveTrackList(app);
}

/** Every key and the meter the row draws share one centre line. */
async function expectOneLine(row: Locator): Promise<void> {
    const centres = await row.locator('[data-track-menu-anchor]').evaluate((header) =>
        Array.from(header.querySelectorAll('button, canvas'))
            .filter((control) => {
                const holder = control.closest('[data-rest]') ?? control;
                return (
                    control.getBoundingClientRect().width > 0 &&
                    holder.getBoundingClientRect().width > 0 &&
                    getComputedStyle(holder).opacity !== '0'
                );
            })
            .map((control) => {
                const { top, bottom } = control.getBoundingClientRect();
                return (top + bottom) / 2;
            })
    );
    expect(Math.max(...centres) - Math.min(...centres)).toBeLessThanOrEqual(1);
}

/** Holds the list's handle and takes the column through `widths`, checking each while it is held. */
async function dragColumn(
    page: Page,
    app: FrameLocator,
    scale: number,
    widths: readonly number[],
    check: () => Promise<void>
): Promise<void> {
    const handle = app.getByRole('separator', { name: 'Resize track list' });
    const width = async () => Number(await handle.getAttribute('aria-valuenow'));
    const startWidth = await width();
    const box = await handle.boundingBox();
    if (!box) {
        throw new Error('the track list has no resize handle');
    }
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (const target of widths) {
        await page.mouse.move(x + ((target - startWidth) * scale) / 100, y);
        await expect.poll(async () => Math.abs((await width()) - target)).toBeLessThanOrEqual(1);
        await check();
    }
    await page.mouse.up();
}

/** A key drawn at rest is where it was once the pointer draws the others. */
async function expectRestingKeysStay(app: FrameLocator, row: Locator, kinds: readonly ControlKind[]): Promise<void> {
    const leftEdges = async () => {
        const edges: number[] = [];
        for (const kind of kinds) {
            const key = await expectDrawnKey(trackControl(row, kind), true, `${kind} is drawn`);
            edges.push(key.left);
        }
        return edges;
    };
    await leaveTrackList(app);
    await pointAway(app);
    const resting = await leftEdges();
    await row.hover({ position: { x: 4, y: 8 } });
    expect(await leftEdges(), 'the resting keys stay on hover').toEqual(resting);
    await pointAway(app);
}

/**
 * Pointed at, the name keeps 16px and shares a centre line with the keys, within 1px. Returns where the keys
 * that stand in every channel row start.
 */
async function expectHoveredRow(row: Locator, trackName: string): Promise<number[]> {
    await row.scrollIntoViewIfNeeded();
    await row.hover({ position: { x: 4, y: 8 } });
    const name = await bounds(row.getByText(trackName, { exact: true }));
    expect(name.width).toBeGreaterThanOrEqual(16);

    const edges: number[] = [];
    for (const kind of ['monitor', 'arm', 'more', 'mute', 'solo'] as const) {
        const key = await expectDrawnKey(trackControl(row, kind), true, `${kind} is drawn on hover`);
        const offset = (key.top + key.bottom) / 2 - (name.top + name.bottom) / 2;
        expect(Math.abs(offset), `${kind} is centred on the name`).toBeLessThanOrEqual(1);
        edges.push(key.left);
    }
    return edges;
}

/**
 * With every key lit and the lanes shown, the row stays on one line and whole at a narrow width, either side of
 * the width where its layout changes and at 200px; hovered at a wide one, More fits too. The layout changes at a
 * 206px column, and at that plus whatever the list reserves for its scrollbar.
 */
async function expectWholeRowAcrossWidths(page: Page, app: FrameLocator, scale: number, row: Locator): Promise<void> {
    const lit = ['arm', 'monitor', 'mute', 'solo'] as const;
    await show_variation_lanes(app, row);
    for (const kind of lit) {
        await pressWithKeyboard(page, trackControl(row, kind));
    }
    await leaveTrackList(app);
    await pointAway(app);
    const whole = async () => {
        await expectControlsInside(row);
        await expectOneLine(row);
    };
    await dragColumn(page, app, scale, [136, 204, 209, 200], whole);
    // The last narrow widths and the first wide one, each exactly, without a scrollbar's room and with it.
    const handle = app.getByRole('separator', { name: 'Resize track list' });
    const reserved = await app
        .getByRole('grid', { name: 'Track list', exact: true })
        .locator('..')
        .evaluate((element) => element.offsetWidth - element.clientWidth);
    for (const width of [205, 207, 206, 205 + reserved, 207 + reserved, 206 + reserved]) {
        await dragColumn(page, app, scale, [width], async () => {
            await expect(handle).toHaveAttribute('aria-valuenow', String(width));
            await whole();
        });
    }
    await expectRestingKeysStay(app, row, lit);
    await dragColumn(page, app, scale, [209 + reserved], whole);
    await row.hover({ position: { x: 4, y: 8 } });
    await expectDrawnKey(trackControl(row, 'more'), true, 'More joins every other key');
    await whole();

    await app.getByRole('separator', { name: 'Resize track list' }).press('Home');
    for (const kind of lit) {
        await pressWithKeyboard(page, trackControl(row, kind));
    }
    // Input monitoring steps from On through Off back to Auto.
    await pressWithKeyboard(page, trackControl(row, 'monitor'));
    await pressWithKeyboard(page, trackControl(row, 'variations'));
    await leaveTrackList(app);
    await pointAway(app);
}

for (const scale of [100, 125]) {
    test(`track rows keep every control and long names reachable across column widths at ${scale}%`, async ({
        page,
    }) => {
        test.setTimeout(120_000);
        const app = await boot(page, scale);
        await addTrack(page, app, 'Audio', AUDIO_NAME);
        await addNestedMidi(app);

        const widthHandle = app.getByRole('separator', { name: 'Resize track list' });
        const audio = trackRow(app, AUDIO_NAME);
        const midi = trackRow(app, MIDI_NAME);
        const timeline = app.getByLabel('Timeline editor surface');
        const layoutWidth = async () => timeline.evaluate((element) => element.getBoundingClientRect().width);

        await expect(widthHandle).toHaveAttribute('aria-valuenow', '246');
        await audio.click({ position: { x: 6, y: 8 } });
        await expect(audio).toHaveAttribute('aria-selected', 'true');
        for (const [row, trackName] of [
            [audio, AUDIO_NAME],
            [midi, MIDI_NAME],
        ] as const) {
            await expectLongName(row, trackName);
            await expectMuteAndSolo(row);
            await expectSecondaryControlsOnHover(app, row, trackName);
        }
        // The nested MIDI row's keys stand where the top-level audio row's do.
        const audioEdges = await expectHoveredRow(audio, AUDIO_NAME);
        expect(await expectHoveredRow(midi, MIDI_NAME)).toEqual(audioEdges);
        await checkControlInteractions(page, app, audio, midi);
        // At this width the joining keys take the end of the name's place, so only the pointed-at place is the name's.
        await expectNameAreaSelects(page, app, audio, midi, ['pointed at']);
        await expectSpacePlaysAfterRowMenu(page, app, audio);
        const widthAtDefault = await layoutWidth();

        await widthHandle.press('End');
        await expect(widthHandle).toHaveAttribute('aria-valuenow', '400');
        await expectLongName(audio, AUDIO_NAME);
        await expectMuteAndSolo(audio);
        await expectSecondaryControlsOnHover(app, audio, AUDIO_NAME);
        const wideEdges = await expectHoveredRow(audio, AUDIO_NAME);
        expect(await expectHoveredRow(midi, MIDI_NAME)).toEqual(wideEdges);
        await expect.poll(async () => widthAtDefault - (await layoutWidth())).toBeCloseTo(154, 1);

        // At the narrowest every row holds one line, and its menu holds what the row does not draw.
        await widthHandle.press('Home');
        await expect(widthHandle).toHaveAttribute('aria-valuenow', '136');
        await expect.poll(async () => (await layoutWidth()) - widthAtDefault).toBeCloseTo(110, 1);
        for (const row of [audio, midi]) {
            await expectMuteAndSolo(row);
        }
        await audio.click({ button: 'right', position: { x: 8, y: 8 } });
        for (const item of ['Arm for Recording', 'Input Monitor: Auto', 'Audio Input…']) {
            await expect(app.getByRole('menuitem', { name: item, exact: true })).toBeVisible();
        }
        for (const item of ['Mute', 'Solo', 'Variation Lanes']) {
            await expect(app.getByRole('menuitemcheckbox', { name: item, exact: true })).toBeVisible();
        }
        await page.keyboard.press('Escape');

        const resize = audio.getByRole('separator', { name: `Resize ${AUDIO_NAME} height` });
        await expect(resize).toHaveAttribute('aria-valuenow', String(DEFAULT_NEW_TRACK_HEIGHT));
        await expectOneLineRowBesideScrollbar(page, app, audio, midi);
        await expectNameAreaSelects(page, app, audio, midi, ['at rest', 'pointed at']);
        await expectVariationKeyByKeyboard(page, app, audio);
        await expectWholeRowAcrossWidths(page, app, scale, audio);

        await resize.press('ArrowUp');
        await expect(resize).toHaveAttribute('aria-valuenow', String(DEFAULT_NEW_TRACK_HEIGHT - 10));
        await expectMuteAndSolo(audio);
        expect((await hitArea(trackControl(audio, 'mute'))).bottom).toBeLessThanOrEqual((await bounds(resize)).top);
        expect((await bounds(midi)).top).toBeGreaterThanOrEqual((await bounds(audio)).bottom);
        await expectOneLineRowBesideScrollbar(page, app, audio, midi);
        await expectWholeRowAcrossWidths(page, app, scale, audio);
    });
}
