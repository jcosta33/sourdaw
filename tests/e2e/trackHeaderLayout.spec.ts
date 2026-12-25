import { env } from 'node:process';

import { type FrameLocator, type Locator, type Page } from '@playwright/test';
import { stringify as superjsonStringify } from 'superjson';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS } from './e2eUtils';

const HYDRATION_ENTRY = isBuiltE2eShardRun(env)
    ? '/e2e/persisted-hydration.js'
    : '/tests/e2e/persistedHydrationEntry.ts';
const AUDIO_NAME = 'Verse 2 parallel percussion room microphone alternate performance';
const MIDI_NAME = 'Chorus doubled electric piano arrangement with octave harmonies';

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
            await command.executeAppAction({
                type: 'addTrack',
                payload: { name: 'Kick', kind: 'audio', parentId: 'track-header-test-folder' },
            });
        },
        { entry: HYDRATION_ENTRY, name: MIDI_NAME }
    );
    await expect(app.getByRole('button', { name: 'Collapse folder Overdubs' })).toBeVisible();
    await expect(trackRow(app, MIDI_NAME)).toBeVisible();
}

function trackControl(row: Locator, kind: 'variations' | 'monitor' | 'arm' | 'mute' | 'solo'): Locator {
    const labels = {
        variations: /^Variation lanes for /,
        monitor: /^Input monitoring for /,
        arm: /^(?:Dis)?[Aa]rm /,
        mute: /^(?:Un)?[Mm]ute /,
        solo: /^(?:Un)?[Ss]olo /,
    };
    return row.getByRole('button', { name: labels[kind] });
}

async function hitArea(control: Locator) {
    await expect(control).toBeVisible();
    return control.evaluate((element) => {
        const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
        const pointInset = 2;
        const x = (left + right) / 2;
        const y = (top + bottom) / 2;
        const hitTest = [
            [x, y],
            [left + pointInset, y],
            [right - pointInset, y],
            [x, top + pointInset],
            [x, bottom - pointInset],
        ].every(([pointX, pointY]) => element.contains(document.elementFromPoint(pointX, pointY)));
        return { left, right, top, bottom, width, height, hitTest };
    });
}

/**
 * A key may be drawn lower than what it takes the pointer over, so this asks the page who is hit just inside
 * the top and the bottom of an area `size` px high round the key's middle: at each side and in the centre.
 */
async function edgesHit(control: Locator, size: number): Promise<boolean[]> {
    return control.evaluate((element, side) => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        const middle = (top + bottom) / 2;
        const reach = side / 2 - 0.5;
        return [middle - reach, middle + reach].map((pointY) =>
            [left + 1, (left + right) / 2, right - 1].every((pointX) =>
                element.contains(document.elementFromPoint(pointX, pointY))
            )
        );
    }, size);
}

async function expectSelectedAudioControlsHit(row: Locator): Promise<void> {
    for (const kind of ['variations', 'monitor', 'arm', 'mute', 'solo'] as const) {
        expect((await hitArea(trackControl(row, kind))).hitTest, `${kind} accepts pointer input`).toBe(true);
    }
}

async function expectName(row: Locator, trackName: string): Promise<Locator> {
    const name = row.getByText(trackName, { exact: true });
    await expect(name).toBeVisible();
    expect(
        await name.evaluate((element) => ({
            fittingPrefix: element.clientWidth >= 16,
            overflow: getComputedStyle(element).textOverflow,
            overflowX: getComputedStyle(element).overflowX,
            whiteSpace: getComputedStyle(element).whiteSpace,
        }))
    ).toEqual({ fittingPrefix: true, overflow: 'ellipsis', overflowX: 'hidden', whiteSpace: 'nowrap' });
    return name;
}

async function checkInlineHeader(row: Locator, trackName: string) {
    await row.scrollIntoViewIfNeeded();
    const name = await expectName(row, trackName);
    const metrics = await name.evaluate((element) => {
        const { top, bottom } = element.getBoundingClientRect();
        return { centerY: (top + bottom) / 2, client: element.clientWidth, scroll: element.scrollWidth };
    });
    expect(metrics.scroll).toBeGreaterThan(metrics.client);
    const controlLefts = [];
    for (const kind of ['variations', 'monitor', 'arm', 'mute', 'solo'] as const) {
        const control = trackControl(row, kind);
        const target = await hitArea(control);
        expect([target.width, target.hitTest]).toEqual([20, true]);
        expect(await edgesHit(control, 20), `${kind} takes the pointer over 20px of height`).toEqual([true, true]);
        expect(Math.abs((target.top + target.bottom) / 2 - metrics.centerY)).toBeLessThanOrEqual(1);
        controlLefts.push(target.left);
    }

    // Half a pixel inside the top of the 20px area, above the drawn key.
    const mute = trackControl(row, 'mute');
    const { height } = await hitArea(mute);
    const nearTopEdge = { position: { x: 10, y: (height - 20) / 2 + 0.5 } };
    await mute.click(nearTopEdge);
    await expect(mute).toHaveAccessibleName(`Unmute ${trackName}`);
    await mute.click(nearTopEdge);
    await expect(mute).toHaveAccessibleName(`Mute ${trackName}`);
    return { nameWidth: metrics.client, controlLefts };
}

async function checkStackedHeader(
    row: Locator,
    trackName: string,
    hasInput: boolean,
    actionGap: 2 | 4 = 4
): Promise<void> {
    await row.scrollIntoViewIfNeeded();
    const mute = await hitArea(trackControl(row, 'mute'));
    expect([mute.width, mute.height], 'usable mute target in application CSS pixels').toEqual([24, 24]);

    const variation = await hitArea(trackControl(row, 'variations'));
    expect([variation.width, variation.height]).toEqual([20, 20]);
    expect(variation.hitTest).toBe(true);
    await expectName(row, trackName);

    const monitor = await hitArea(trackControl(row, 'monitor'));
    const arm = await hitArea(trackControl(row, 'arm'));
    const solo = await hitArea(trackControl(row, 'solo'));
    const actions = [monitor, arm, mute, solo];
    expect(variation.bottom + 2).toBeLessThanOrEqual(monitor.top);
    for (const target of actions) {
        expect([target.width, target.height, target.hitTest]).toEqual([24, 24, true]);
    }
    const rowBounds = await row.evaluate((element) => element.getBoundingClientRect().toJSON());
    expect(monitor.left).toBeGreaterThanOrEqual(rowBounds.left);
    expect(solo.right).toBeLessThanOrEqual(rowBounds.right);
    for (const [previous, target] of [
        [monitor, arm],
        [arm, mute],
        [mute, solo],
    ] as const) {
        expect(target.left - previous.right).toBe(actionGap);
    }

    if (hasInput) {
        const input = row.getByRole('combobox', { name: 'Audio input device' });
        const selector = await hitArea(input);
        const resize = await hitArea(row.getByRole('separator', { name: `Resize ${trackName} height` }));
        expect(selector.hitTest).toBe(true);
        expect(selector.height).toBeGreaterThanOrEqual(16);
        expect(selector.bottom + 2).toBeLessThanOrEqual(variation.top);
        expect(Math.max(...actions.map(({ bottom }) => bottom)) + 1).toBeLessThanOrEqual(resize.top);
    }
}

async function expectKeyboardFocus(control: Locator, affordance: 'ring' | 'outline' = 'ring'): Promise<void> {
    await expect(control).toBeFocused();
    await expect
        .poll(() =>
            control.evaluate((element, indicator) => {
                if (!element.matches(':focus-visible')) {
                    return false;
                }
                const style = getComputedStyle(element);
                if (indicator === 'outline') {
                    const outlineWidth = Number.parseFloat(style.outlineWidth);
                    return style.outlineStyle === 'solid' && outlineWidth >= 1;
                }
                return style.boxShadow !== 'none';
            }, affordance)
        )
        .toBe(true);
}

async function trackListScrollbarGutter(app: FrameLocator): Promise<number> {
    return app.getByRole('grid', { name: 'Track list', exact: true }).evaluate((grid) => {
        const scroller = grid.parentElement;
        if (!scroller) {
            throw new Error('Track list grid has no scroll container');
        }
        return scroller.offsetWidth - scroller.clientWidth;
    });
}

async function resizeTrackList(page: Page, handle: Locator, width: number, scale: number): Promise<void> {
    const current = Number(await handle.getAttribute('aria-valuenow'));
    const bounds = await handle.boundingBox();
    if (!bounds) {
        throw new Error('Track list resize handle has no bounds');
    }
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 20);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width / 2 + (width - current) * (scale / 100), bounds.y + 20);
    await page.mouse.up();
    await expect(handle).toHaveAttribute('aria-valuenow', String(width));
}

async function clickNeutralRowSpace(page: Page, row: Locator): Promise<void> {
    await row.scrollIntoViewIfNeeded();
    const rowBox = await row.boundingBox();
    if (!rowBox) {
        throw new Error('Track row has no bounds');
    }
    const target = await row.evaluate((element) => {
        const rowRect = element.getBoundingClientRect();
        const selectEl = element.querySelector('select');
        const resizeEl = element.querySelector('[role="separator"]');
        const interactive = [...element.querySelectorAll('select, button, input, [role="separator"], [role="button"]')];
        const selectRect = selectEl?.getBoundingClientRect() ?? null;
        const resizeRect = resizeEl?.getBoundingClientRect() ?? null;

        let controlsBottom = rowRect.top;
        for (const control of element.querySelectorAll('select, button')) {
            controlsBottom = Math.max(controlsBottom, control.getBoundingClientRect().bottom);
        }

        const isNeutralPoint = (x: number, y: number): boolean => {
            if (x < rowRect.left + 2 || x > rowRect.right - 2 || y < rowRect.top + 2 || y > rowRect.bottom - 2) {
                return false;
            }
            if (resizeRect && y >= resizeRect.top - 2) {
                return false;
            }
            const clearOfControls = interactive.every((control) => {
                const r = control.getBoundingClientRect();
                return x < r.left - 1 || x > r.right + 1 || y < r.top - 1 || y > r.bottom + 1;
            });
            if (!clearOfControls) {
                return false;
            }
            const hit = document.elementFromPoint(x, y);
            return hit !== null && element.contains(hit) && !interactive.some((control) => control.contains(hit));
        };

        const candidates: [number, number][] = [];
        if (resizeRect && resizeRect.top - controlsBottom >= 3) {
            candidates.push([rowRect.left + rowRect.width / 2, (controlsBottom + resizeRect.top) / 2]);
        }
        const startY = selectRect ? Math.ceil(selectRect.bottom) + 3 : Math.ceil(rowRect.top) + 6;
        const endY = resizeRect ? Math.floor(resizeRect.top) - 3 : Math.floor(rowRect.bottom) - 4;
        for (let y = startY; y <= endY; y += 3) {
            for (const x of [rowRect.left + 8, rowRect.left + rowRect.width / 3, rowRect.left + rowRect.width / 2]) {
                candidates.push([x, y]);
            }
        }
        if (selectRect) {
            candidates.push(
                [selectRect.right + 4, (selectRect.top + selectRect.bottom) / 2],
                [selectRect.left - 4, (selectRect.top + selectRect.bottom) / 2]
            );
        }

        const chosen = candidates.find(([x, y]) => isNeutralPoint(x, y));
        if (!chosen) {
            throw new Error(`No neutral row point outside interactive controls in ${JSON.stringify(rowRect)}`);
        }
        return {
            relX: (chosen[0] - rowRect.left) / rowRect.width,
            relY: (chosen[1] - rowRect.top) / rowRect.height,
        };
    });
    await page.mouse.click(rowBox.x + target.relX * rowBox.width, rowBox.y + target.relY * rowBox.height);
}

async function checkControlInteractions(
    page: Page,
    app: FrameLocator,
    audio: Locator,
    midi: Locator,
    actionGap: 2 | 4
): Promise<void> {
    const name = audio.getByText(AUDIO_NAME, { exact: true });
    const tooltip = app.getByRole('tooltip').filter({ hasText: AUDIO_NAME });
    await name.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('Double-click to rename');
    await page.keyboard.press('Escape');
    await expect(tooltip).toHaveCount(0);

    const variation = trackControl(audio, 'variations');
    const monitor = trackControl(audio, 'monitor');
    const arm = trackControl(audio, 'arm');
    const mute = trackControl(audio, 'mute');
    const solo = trackControl(audio, 'solo');
    const input = audio.getByRole('combobox', { name: 'Audio input device' });
    await input.focus();
    await page.keyboard.press('Shift+Tab');
    await expectKeyboardFocus(audio);
    await expect(tooltip).toBeVisible();

    for (const target of [input, variation]) {
        await page.keyboard.press('Tab');
        await expectKeyboardFocus(target);
    }
    for (const target of [monitor, arm, mute, solo]) {
        await page.keyboard.press('Tab');
        await expectKeyboardFocus(target, 'outline');
    }
    await page.keyboard.press('Shift+Tab');
    await expectKeyboardFocus(mute, 'outline');

    await variation.click();
    await expect(variation).toHaveAttribute('aria-pressed', 'true');
    await variation.click();
    await expect(variation).toHaveAttribute('aria-pressed', 'false');
    await expect(monitor).toHaveAccessibleName(`Input monitoring for ${AUDIO_NAME}: Auto`);
    await monitor.click();
    await expect(monitor).toHaveAccessibleName(`Input monitoring for ${AUDIO_NAME}: On`);
    await arm.click();
    await expect(arm).toHaveAccessibleName(`Disarm ${AUDIO_NAME}`);
    await arm.click();
    await expect(arm).toHaveAccessibleName(`Arm ${AUDIO_NAME}`);
    await mute.focus();
    await page.keyboard.press('Space');
    await expect(mute).toHaveAccessibleName(`Unmute ${AUDIO_NAME}`);
    await expectKeyboardFocus(mute, 'outline');
    await expect(trackControl(midi, 'mute')).toHaveAccessibleName(`Mute ${MIDI_NAME}`);
    await page.keyboard.press('Space');
    await expect(mute).toHaveAccessibleName(`Mute ${AUDIO_NAME}`);
    await solo.click();
    await expect(solo).toHaveAccessibleName(`Unsolo ${AUDIO_NAME}`);
    await solo.click();
    await expect(solo).toHaveAccessibleName(`Solo ${AUDIO_NAME}`);

    await input.click();
    const nativeSelectOpen = () => input.evaluate((element) => element.matches(':open'));
    await expect.poll(nativeSelectOpen).toBe(true);
    await page.keyboard.press('Escape');
    // Chromium's popup is outside the document. Click neutral row space outside the select to dismiss it.
    await clickNeutralRowSpace(page, audio);
    await expect.poll(nativeSelectOpen).toBe(false);

    await variation.focus();
    await page.keyboard.press('Shift+Tab');
    await expectKeyboardFocus(input);
    await page.keyboard.press('r');
    await expect(input).toHaveValue('room-mic');
    await expect(audio).toHaveAttribute('aria-selected', 'true');
    await expectKeyboardFocus(input);

    await midi.click({ position: { x: 8, y: 8 } });
    await expect(midi).toHaveAttribute('aria-selected', 'true');
    await expect(audio).toHaveAttribute('aria-selected', 'false');
    await expect(input).toHaveCount(0);
    await checkStackedHeader(midi, MIDI_NAME, false, actionGap);
    await checkStackedHeader(audio, AUDIO_NAME, false, actionGap);
    await audio.click({ position: { x: 8, y: 8 } });
    await expect(input).toHaveValue('room-mic');
    await variation.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('d');
    await expect(input).toHaveValue('');
    await expectKeyboardFocus(input);

    await name.dblclick();
    const editor = app.getByRole('textbox', { name: `Rename track ${AUDIO_NAME}`, exact: true });
    await expect(editor).toBeFocused();
    await editor.fill('Canceled name');
    await editor.press('Escape');
    await expectName(audio, AUDIO_NAME);
    await name.dblclick();
    await editor.fill(`${AUDIO_NAME} revised`);
    await editor.press('Enter');
    await expectName(trackRow(app, `${AUDIO_NAME} revised`), `${AUDIO_NAME} revised`);
    await renameTrack(app, `${AUDIO_NAME} revised`, AUDIO_NAME);
}

for (const scale of [100, 125]) {
    test(`minimum-width track headers keep dense controls and long names reachable at ${scale}%`, async ({ page }) => {
        test.setTimeout(120_000);
        const app = await boot(page, scale);
        await addTrack(page, app, 'Audio', AUDIO_NAME);
        await addNestedMidi(app);

        const widthHandle = app.getByRole('separator', { name: 'Resize track list' });
        const audio = trackRow(app, AUDIO_NAME);
        const midi = trackRow(app, MIDI_NAME);
        const timeline = app.getByLabel('Timeline editor surface');
        const layoutWidth = async () => timeline.evaluate((element) => element.getBoundingClientRect().width);
        await expect(widthHandle).toHaveAttribute('aria-valuenow', '220');
        await audio.click({ position: { x: 6, y: 8 } });
        await expect(audio).toHaveAttribute('aria-selected', 'true');
        await expect(midi).toHaveAttribute('aria-selected', 'false');
        await audio.scrollIntoViewIfNeeded();
        const initialInput = await hitArea(audio.getByRole('combobox', { name: 'Audio input device' }));
        const audioVariation = await hitArea(trackControl(audio, 'variations'));
        const audioMute = await hitArea(trackControl(audio, 'mute'));
        expect(initialInput.hitTest).toBe(true);
        await expectSelectedAudioControlsHit(audio);
        expect(Math.abs(audioVariation.top - audioMute.top)).toBeLessThanOrEqual(1);
        const selectedName = await audio
            .getByText(AUDIO_NAME, { exact: true })
            .evaluate((element) => element.getBoundingClientRect().toJSON());
        expect(initialInput.bottom).toBeLessThanOrEqual(selectedName.y);
        expect(audioMute.top).toBeLessThan(selectedName.bottom);
        expect(audioMute.bottom).toBeGreaterThan(selectedName.top);
        const kick = trackRow(app, 'Kick');
        await kick.click({ position: { x: 6, y: 8 } });
        await kick.scrollIntoViewIfNeeded();
        const kickName = await kick
            .getByText('Kick', { exact: true })
            .evaluate((element) => element.getBoundingClientRect().toJSON());
        const kickInput = await hitArea(kick.getByRole('combobox', { name: 'Audio input device' }));
        const kickMute = await hitArea(trackControl(kick, 'mute'));
        await expectSelectedAudioControlsHit(kick);
        expect(kickInput.bottom).toBeLessThanOrEqual(kickName.y);
        expect(kickMute.top).toBeLessThan(kickName.bottom);
        expect(kickMute.bottom).toBeGreaterThan(kickName.top);
        const gutter = await trackListScrollbarGutter(app);
        const kickInputControl = kick.getByRole('combobox', { name: 'Audio input device' });
        for (const [width, expectInline] of [
            [260 + gutter, false],
            [280 + gutter, true],
        ] as const) {
            await resizeTrackList(page, widthHandle, width, scale);
            await expect(kick).toHaveAttribute('aria-selected', 'true');
            await kick.scrollIntoViewIfNeeded();
            const name = await kick
                .getByText('Kick', { exact: true })
                .evaluate((element) => element.getBoundingClientRect().toJSON());
            const input = await hitArea(kickInputControl);
            expect(input.hitTest).toBe(true);
            const nameCenter = (name.top + name.bottom) / 2;
            if (!expectInline) {
                expect(input.bottom).toBeLessThanOrEqual(name.top);
            } else {
                expect(Math.abs((input.top + input.bottom) / 2 - nameCenter)).toBeLessThanOrEqual(1);
            }
            for (const kind of ['variations', 'monitor', 'arm', 'mute', 'solo'] as const) {
                const control = await hitArea(trackControl(kick, kind));
                expect(control.hitTest).toBe(true);
                expect(Math.abs((control.top + control.bottom) / 2 - nameCenter)).toBeLessThanOrEqual(1);
            }
        }
        await resizeTrackList(page, widthHandle, 220, scale);
        await kickInputControl.focus();
        await page.keyboard.press('Shift+Tab');
        await expectKeyboardFocus(kick);
        await page.keyboard.press('Tab');
        await expectKeyboardFocus(kickInputControl);
        await page.keyboard.press('Tab');
        await expectKeyboardFocus(trackControl(kick, 'variations'));
        const kickMuteControl = trackControl(kick, 'mute');
        await kickMuteControl.focus();
        await page.keyboard.press('Space');
        await expect(kickMuteControl).toHaveAccessibleName('Unmute Kick');
        await page.keyboard.press('Space');
        await expect(kickMuteControl).toHaveAccessibleName('Mute Kick');

        const kickResize = kick.getByRole('separator', { name: 'Resize Kick height' });
        await kickResize.press('ArrowUp');
        await expect(kickResize).toHaveAttribute('aria-valuenow', '70');
        await resizeTrackList(page, widthHandle, 178, scale);
        await kick.click({ position: { x: 6, y: 8 } });
        await expect(kick).toHaveAttribute('aria-selected', 'true');
        const wrappedInput = await hitArea(kickInputControl);
        const wrappedName = await kick
            .getByText('Kick', { exact: true })
            .evaluate((element) => element.getBoundingClientRect().toJSON());
        const wrappedMute = await hitArea(kickMuteControl);
        const resizeBounds = await hitArea(kickResize);
        const kickRowBounds = await kick.evaluate((element) => element.getBoundingClientRect().toJSON());
        expect(wrappedInput.top).toBeGreaterThanOrEqual(kickRowBounds.top + 1);
        expect(wrappedInput.hitTest).toBe(true);
        await kickInputControl.focus();
        await expectKeyboardFocus(kickInputControl);
        expect(wrappedInput.bottom).toBeLessThanOrEqual(wrappedName.top);
        expect(wrappedName.bottom).toBeLessThanOrEqual(wrappedMute.top);
        expect(wrappedMute.bottom + 1).toBeLessThanOrEqual(resizeBounds.top);
        await resizeTrackList(page, widthHandle, 220, scale);
        await kickResize.press('ArrowDown');
        await expect(kickResize).toHaveAttribute('aria-valuenow', '80');
        await midi.click({ position: { x: 8, y: 8 } });
        const nestedName = await expectName(midi, MIDI_NAME);
        const nestedVariation = await hitArea(trackControl(midi, 'variations'));
        const nestedMute = await hitArea(trackControl(midi, 'mute'));
        const nameMetrics = await nestedName.evaluate((element) => ({
            clientWidth: element.clientWidth,
            scrollWidth: element.scrollWidth,
            top: element.getBoundingClientRect().top,
            bottom: element.getBoundingClientRect().bottom,
        }));
        expect(nameMetrics.scrollWidth).toBeGreaterThan(nameMetrics.clientWidth);
        expect(nestedVariation.top).toBeLessThan(nameMetrics.bottom);
        expect(nestedMute.top).toBeLessThan(nameMetrics.bottom);
        expect(nestedMute.bottom).toBeGreaterThan(nameMetrics.top);
        for (const kind of ['monitor', 'arm', 'mute', 'solo'] as const) {
            const target = await hitArea(trackControl(midi, kind));
            const peer = await hitArea(trackControl(audio, kind));
            expect(target.hitTest).toBe(true);
            expect(Math.abs(target.top - nestedVariation.top)).toBeLessThanOrEqual(1);
            expect(target.left).toBe(peer.left);
        }
        await audio.click({ position: { x: 6, y: 8 } });
        const widthAt220 = await layoutWidth();

        await resizeTrackList(page, widthHandle, 175 + gutter, scale);
        await checkStackedHeader(audio, AUDIO_NAME, true);

        await resizeTrackList(page, widthHandle, 176 + gutter, scale);
        expect((await checkInlineHeader(audio, AUDIO_NAME)).nameWidth).toBe(16);
        await checkStackedHeader(midi, MIDI_NAME, false);

        await resizeTrackList(page, widthHandle, 197 + gutter, scale);
        await checkStackedHeader(midi, MIDI_NAME, false);

        await resizeTrackList(page, widthHandle, 198 + gutter, scale);
        const nestedFirstFit = await checkInlineHeader(midi, MIDI_NAME);
        expect(nestedFirstFit.nameWidth).toBe(16);
        const topLevelPeer = await checkInlineHeader(audio, AUDIO_NAME);
        expect(nestedFirstFit.controlLefts).toEqual(topLevelPeer.controlLefts);

        const minWidthActionGap = 120 - 1 - gutter < 116 ? 2 : 4;
        await widthHandle.press('Home');
        await expect(widthHandle).toHaveAttribute('aria-valuenow', '120');
        await checkStackedHeader(audio, AUDIO_NAME, true, minWidthActionGap);
        await checkStackedHeader(midi, MIDI_NAME, false, minWidthActionGap);
        await checkControlInteractions(page, app, audio, midi, minWidthActionGap);
        const widthAt120 = await layoutWidth();

        expect(widthAt120 - widthAt220).toBeCloseTo(100, 1);

        await widthHandle.press('End');
        await expect(widthHandle).toHaveAttribute('aria-valuenow', '400');
        const name = await expectName(audio, AUDIO_NAME);
        const variation = await hitArea(trackControl(audio, 'variations'));
        const mute = await hitArea(trackControl(audio, 'mute'));
        const nameTop = await name.evaluate((element) => element.getBoundingClientRect().top);
        expect(Math.abs(variation.top - mute.top)).toBeLessThanOrEqual(1);
        expect(mute.bottom).toBeGreaterThan(nameTop);
        expect(widthAt120 - (await layoutWidth())).toBeCloseTo(280, 1);

        await widthHandle.press('Home');
        const resize = audio.getByRole('separator', { name: `Resize ${AUDIO_NAME} height` });
        await expect(resize).toHaveAttribute('aria-valuenow', '80');
        await resize.press('ArrowUp');
        await expect(resize).toHaveAttribute('aria-valuenow', '70');
        const input = audio.getByRole('combobox', { name: 'Audio input device' });
        await input.focus();
        await page.keyboard.press('r');
        await expect(input).toHaveValue('room-mic');
        await clickNeutralRowSpace(page, audio);
        const solo = trackControl(audio, 'solo');
        const midiSolo = trackControl(midi, 'solo');
        const shortSolo = await hitArea(solo);
        expect([shortSolo.width, shortSolo.height, shortSolo.hitTest]).toEqual([20, 20, true]);
        const box = await solo.boundingBox();
        expect(box).not.toBeNull();
        if (!box) {
            throw new Error('Solo has no bounds');
        }
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await expect(solo).toHaveAccessibleName(`Unsolo ${AUDIO_NAME}`);
        await expect(midiSolo).toHaveAccessibleName(`Solo ${MIDI_NAME}`);
        await trackControl(audio, 'mute').focus();
        await page.keyboard.press('Tab');
        await expectKeyboardFocus(solo, 'outline');
        await page.keyboard.press('Space');
        await expect(solo).toHaveAccessibleName(`Solo ${AUDIO_NAME}`);
        await expect(midiSolo).toHaveAccessibleName(`Solo ${MIDI_NAME}`);
        await page.keyboard.press('Shift+Tab');
        await expectKeyboardFocus(trackControl(audio, 'mute'), 'outline');
        const inputBounds = await hitArea(input);
        expect([inputBounds.height, inputBounds.hitTest]).toEqual([16, true]);
        const variationBounds = await hitArea(trackControl(audio, 'variations'));
        expect(inputBounds.bottom + 2).toBeLessThanOrEqual(variationBounds.top);
        for (const kind of ['monitor', 'arm', 'mute', 'solo'] as const) {
            const target = await hitArea(trackControl(audio, kind));
            expect([target.width, target.height, target.hitTest]).toEqual([20, 20, true]);
            expect(target.bottom + 1).toBeLessThanOrEqual((await hitArea(resize)).top);
        }
        const audioBounds = await audio.evaluate((element) => element.getBoundingClientRect().toJSON());
        const midiBounds = await midi.evaluate((element) => element.getBoundingClientRect().toJSON());
        expect(audioBounds.height).toBe(70);
        expect(midiBounds.top).toBeGreaterThanOrEqual(audioBounds.bottom);
        const midiResize = midi.getByRole('separator', { name: `Resize ${MIDI_NAME} height` });
        await midiResize.press('ArrowUp');
        await expect(midiResize).toHaveAttribute('aria-valuenow', '70');
        for (const row of [audio, midi]) {
            await row.scrollIntoViewIfNeeded();
            for (const kind of ['monitor', 'arm', 'mute', 'solo'] as const) {
                const target = await hitArea(trackControl(row, kind));
                expect([target.width, target.height, target.hitTest]).toEqual([20, 20, true]);
            }
        }
        await midi.click({ position: { x: 2, y: 8 } });
        await expect(midi).toHaveAttribute('aria-selected', 'true');
        await expect(audio).toHaveAttribute('aria-selected', 'false');
        for (const row of [audio, midi]) {
            await row.scrollIntoViewIfNeeded();
            for (const kind of ['monitor', 'arm', 'mute', 'solo'] as const) {
                const target = await hitArea(trackControl(row, kind));
                expect([target.width, target.height, target.hitTest]).toEqual([20, 20, true]);
            }
        }
    });
}
