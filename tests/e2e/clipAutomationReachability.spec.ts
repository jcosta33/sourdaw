import { type Frame, type Locator, type Page } from '@playwright/test';
import { stringify as superjsonStringify } from 'superjson';

import { expect, test } from './e2eTest';
import { LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS, PREFERENCES_STORAGE_KEY } from './e2eUtils';
import {
    expectPianoRollOption,
    foldedPianoRollTool,
    pianoRollTool,
    togglePianoRollOption,
} from './helpers/pianoRollToolbar';

async function controlGeometry(control: Locator) {
    return control.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(element);
        const text = range.getBoundingClientRect();
        let left = 0;
        let top = 0;
        let right = window.innerWidth;
        let bottom = window.innerHeight;
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            const bounds = parent.getBoundingClientRect();
            if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) {
                left = Math.max(left, bounds.left + parent.clientLeft);
                right = Math.min(right, bounds.left + parent.clientLeft + parent.clientWidth);
            }
            if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
                top = Math.max(top, bounds.top + parent.clientTop);
                bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight);
            }
        }
        const points = [
            [rect.left + 2, rect.top + rect.height / 2],
            [rect.right - 2, rect.top + rect.height / 2],
            [rect.left + rect.width / 2, rect.top + 2],
            [rect.left + rect.width / 2, rect.bottom - 2],
            [rect.left + rect.width / 2, rect.top + rect.height / 2],
        ] as const;
        const hits = points.map(([x, y]) => {
            const target = document.elementFromPoint(x, y);
            return target !== null && element.contains(target);
        });
        return {
            control: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
            text: { left: text.left, top: text.top, right: text.right, bottom: text.bottom },
            clip: { left, top, right, bottom },
            hits,
            width: window.innerWidth,
        };
    });
}

function expectUnclipped(geometry: Awaited<ReturnType<typeof controlGeometry>>) {
    for (const rect of [geometry.control, geometry.text]) {
        expect(rect.right).toBeGreaterThan(rect.left);
        expect(rect.bottom).toBeGreaterThan(rect.top);
        expect(rect.left).toBeGreaterThanOrEqual(geometry.clip.left);
        expect(rect.right).toBeLessThanOrEqual(geometry.clip.right);
        expect(rect.top).toBeGreaterThanOrEqual(geometry.clip.top);
        expect(rect.bottom).toBeLessThanOrEqual(geometry.clip.bottom);
    }
    expect(geometry.hits).toEqual([true, true, true, true, true]);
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

async function ensurePanel(frame: Frame, toggle: string, name: string) {
    const button = frame.getByTestId(toggle);
    if ((await button.getAttribute('aria-pressed')) !== 'true') {
        await button.click();
    }
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(frame.getByRole('complementary', { name, exact: true })).toBeVisible();
}

for (const width of [720, 800, 900]) {
    test(`clip-header Automation stays reachable with both side panels at ${width}px`, async ({ page }, testInfo) => {
        test.setTimeout(150_000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.addInitScript(
            ({ dismissed, preferencesKey }) => {
                if (window.parent !== window) {
                    return;
                }
                window.localStorage.clear();
                window.localStorage.setItem('wd:onboarding-completed', '1');
                window.localStorage.setItem('sourdaw-alpha-notice-dismissed', dismissed);
                window.localStorage.setItem('wd:first-load-hint-shown', '1');
                window.localStorage.setItem(preferencesKey, JSON.stringify({ json: { theme: 'light' } }));
            },
            { dismissed: superjsonStringify(true), preferencesKey: PREFERENCES_STORAGE_KEY }
        );
        await page.goto('/');
        await expect(page.locator('iframe[title="Sourdaw"]')).toHaveCount(1);
        const frame = page.frames().find((candidate) => candidate.parentFrame() === page.mainFrame());
        if (frame === undefined) {
            throw new Error('Application frame is unavailable');
        }
        await expect(frame.getByLabel('Sourdaw — start a project')).toBeVisible({
            timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS,
        });
        await frame.locator('#launch-new-project').click();
        await expect(frame.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 30_000 });
        await expect(frame.locator('html')).toHaveClass(/light/);

        const addMidi = frame.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' });
        await addMidi.click();
        const timeline = frame.getByLabel('Timeline editor surface');
        await timeline.click({ button: 'right', position: { x: 40, y: 30 } });
        await frame.getByRole('menuitem', { name: /Add Clip Here/i }).click();
        await timeline.dblclick({ position: { x: 40, y: 30 } });
        const dock = frame.getByTestId('toggle-bottom-dock');
        if ((await dock.getAttribute('aria-pressed')) !== 'true') {
            await dock.click();
        }
        await frame.getByRole('tab', { name: 'Editor', exact: true }).click();
        const count = frame.getByTestId('selected-track-clip-count');
        await expect(count).toHaveText('1 clip');
        for (const total of [2, 3, 4]) {
            await page.keyboard.press('Alt+d');
            await expect(count).toHaveText(`${total} clips`);
        }
        await ensurePanel(frame, 'toggle-browser', 'Browser panel');
        await ensurePanel(frame, 'toggle-inspector', 'Inspector panel');
        await page.setViewportSize({ width, height: 900 });
        await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(width);

        // The lane's switch is a row of Options, so Options is the control that has to stay in reach.
        const automation = frame.getByTestId('toolbar-options');
        const firstLane = /^First lane/;
        const tray = frame.getByTestId('clip-editor-tray');
        await expectPianoRollOption(frame, firstLane, true);
        await expect(tray.getByRole('group', { name: 'Velocity lane' }).locator('canvas')).toBeVisible();
        const geometry = await controlGeometry(automation);
        await testInfo.attach('clip-automation-geometry', {
            body: JSON.stringify(geometry, null, 2),
            contentType: 'application/json',
        });
        await testInfo.attach('clip-automation-shell', { body: await page.screenshot(), contentType: 'image/png' });
        expect(geometry.width).toBe(width);
        expectUnclipped(geometry);

        const slot = frame
            .getByRole('toolbar', { name: 'Clip editor tools' })
            .locator('button[aria-haspopup="menu"]')
            .first();
        await slot.click();
        const rows = frame.getByRole('menuitemradio');
        await expect(rows).toHaveCount(4);
        await expect(rows.and(frame.locator('[aria-checked="true"]'))).toHaveCount(1);
        await page.keyboard.press('Escape');
        await expect(rows).toHaveCount(0);
        const selectedStart = frame.getByTestId('selected-clip-start-beat');
        const selectedPosition = await selectedStart.getAttribute('aria-label');
        if (selectedPosition === null) {
            throw new Error('Selected clip has no start position');
        }
        const selectedClipName = slot.locator('[title]');
        const selectedName = await selectedClipName.getAttribute('title');
        if (selectedName === null) {
            throw new Error('Selected clip has no name');
        }
        await togglePianoRollOption(frame, firstLane);
        await expectPianoRollOption(frame, firstLane, false);
        await expect(tray).toHaveCount(0);
        await togglePianoRollOption(frame, firstLane);
        await expectPianoRollOption(frame, firstLane, true);
        await expect(tray.getByRole('combobox', { name: 'Automation lane type' })).toBeVisible();
        await expect(selectedClipName).toHaveAttribute('title', selectedName);
        await expect(selectedStart).toHaveAttribute('aria-label', selectedPosition);
        await expect(tray.getByRole('group', { name: 'Velocity lane' }).locator('canvas')).toBeVisible();
        await togglePianoRollOption(frame, firstLane);
        await expect(tray).toHaveCount(0);

        // The slot leads to the chosen tool, the next Tab stop in the row, and Tab goes on to Options.
        await slot.focus();
        await page.keyboard.press('Tab');
        // Below 900px the dock is too narrow for five tool keys, so one key stands for the chosen tool.
        let chosenTool: Locator;
        if (width < 900) {
            chosenTool = foldedPianoRollTool(frame, 'Select');
        } else {
            chosenTool = pianoRollTool(frame, 'Select');
        }
        await expect(chosenTool).toBeFocused();
        // How many stops lie between depends on what the width keeps in the row: at most seven.
        await tabTo(page, automation, 7);
        await page.keyboard.press('Enter');
        const laneSwitch = frame.getByRole('checkbox', { name: firstLane });
        // Ten presses pass everything Options can list above the lane's switch.
        await tabTo(page, laneSwitch, 10);
        const switchGeometry = await controlGeometry(laneSwitch);
        await testInfo.attach('clip-automation-switch-geometry', {
            body: JSON.stringify(switchGeometry, null, 2),
            contentType: 'application/json',
        });
        expectUnclipped(switchGeometry);
        await page.keyboard.press('Enter');
        await expect(laneSwitch).toHaveAttribute('aria-checked', 'true');
        await expect(tray.getByRole('combobox', { name: 'Automation lane type' })).toBeVisible();
        await expect(selectedClipName).toHaveAttribute('title', selectedName);
        await expect(selectedStart).toHaveAttribute('aria-label', selectedPosition);
        await expect(tray.getByRole('group', { name: 'Velocity lane' }).locator('canvas')).toBeVisible();
        await page.keyboard.press('Space');
        await expect(laneSwitch).toHaveAttribute('aria-checked', 'false');
        await expect(tray).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(automation).toBeFocused();
    });
}
