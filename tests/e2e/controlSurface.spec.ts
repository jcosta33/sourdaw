import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

import type { Page } from '@playwright/test';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function addMidiTrack(page: Page) {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
    await page.getByRole('option', { name: 'Add MIDI Track' }).click();
}

function levelControls(page: Page) {
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    return {
        gain: inspector.getByTestId('inspector-track-gain').getByRole('spinbutton'),
        pan: inspector.getByTestId('inspector-track-pan').getByRole('spinbutton'),
        listening: inspector.getByRole('status', { name: /MIDI Learn: Listening…$/ }),
        gainListening: inspector.getByRole('status', { name: /volume MIDI Learn: Listening…$/ }),
        panListening: inspector.getByRole('status', { name: /pan MIDI Learn: Listening…$/ }),
        learn: page.getByRole('menuitem', { name: 'MIDI Learn', exact: true }),
        stop: page.getByRole('menuitem', { name: 'Stop MIDI Learn', exact: true }),
        menu: page.getByRole('menu', { name: /MIDI Learn$/ }),
    };
}

test.describe('Control Surface — MIDI Learn', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await addMidiTrack(page);
    });

    test('MIDI Learn starts idle on both track gain and pan', async ({ page }) => {
        const { gain, pan, listening, learn, stop, menu } = levelControls(page);

        for (const control of [gain, pan]) {
            await expect(control).toHaveAccessibleDescription(/MIDI Learn menu/);
            await control.click({ button: 'right' });
            await expect(learn).toBeEnabled();
            await expect(stop).toHaveCount(0);
            await page.keyboard.press('Escape');
            await expect(menu).toHaveCount(0);
            await expect(control).toBeFocused();
        }
        await expect(listening).toHaveCount(0);
    });

    test('Starting MIDI Learn on gain enters the listening state and excludes pan', async ({ page }) => {
        const { gain, pan, listening, gainListening, learn, stop } = levelControls(page);

        await gain.click({ button: 'right' });
        await learn.click();

        await expect(gainListening).toHaveText('Listening…');
        await expect(listening).toHaveCount(1);
        await pan.click({ button: 'right' });
        await expect(learn).toBeEnabled();
        await expect(stop).toHaveCount(0);
    });

    test('Starting MIDI Learn on pan cancels an in-progress learn on gain', async ({ page }) => {
        const { gain, pan, listening, gainListening, panListening, learn } = levelControls(page);

        await gain.click({ button: 'right' });
        await learn.click();
        await expect(gainListening).toHaveCount(1);

        // Only one control listens at a time: the session moves, it does not stack.
        await pan.click({ button: 'right' });
        await learn.click();

        await expect(panListening).toHaveCount(1);
        await expect(listening).toHaveCount(1);
    });

    test('Stopping from the menu cancels MIDI Learn', async ({ page }) => {
        const { gain, listening, learn, stop } = levelControls(page);

        await gain.click({ button: 'right' });
        await learn.click();
        await expect(listening).toHaveCount(1);

        await gain.click({ button: 'right' });
        await stop.click();

        await expect(listening).toHaveCount(0);
        await gain.click({ button: 'right' });
        await expect(learn).toBeEnabled();
    });
});

test.describe('MIDI Learn keyboard activation', () => {
    test('the menu opens from the keyboard and says why when the browser input API is absent', async ({ page }) => {
        await page.addInitScript(() => {
            Reflect.deleteProperty(navigator, 'requestMIDIAccess');
            Reflect.deleteProperty(Navigator.prototype, 'requestMIDIAccess');
        });
        await page.reload();
        await expect(page.evaluate(() => 'requestMIDIAccess' in navigator)).resolves.toBe(false);

        await setupWorkspace(page);
        await launch_new_project(page);
        await addMidiTrack(page);

        const { gain, pan, listening, learn, menu } = levelControls(page);
        for (const [control, key] of [
            [gain, 'Shift+F10'],
            [pan, 'ContextMenu'],
        ] as const) {
            await control.focus();
            await expect(control).toBeFocused();
            await page.keyboard.press(key);

            await expect(learn).toBeDisabled();
            await expect(learn).toHaveAccessibleDescription(/^MIDI input is not supported in this browser/);
            await expect(menu).toContainText('MIDI input is not supported in this browser');
            await page.keyboard.press('Enter');
            await page.keyboard.press('Space');
            await expect(listening).toHaveCount(0);

            await page.keyboard.press('Escape');
            await expect(menu).toHaveCount(0);
            await expect(control).toBeFocused();
        }
    });

    test('Space starts MIDI Learn and Enter cancels it when the browser input API is present', async ({ page }) => {
        await page.addInitScript(() => {
            Object.defineProperty(navigator, 'requestMIDIAccess', {
                configurable: true,
                value: async () => {
                    throw new Error('This capability check must not request MIDI access');
                },
            });
        });
        await page.reload();
        await expect(page.evaluate(() => 'requestMIDIAccess' in navigator)).resolves.toBe(true);

        await setupWorkspace(page);
        await launch_new_project(page);
        await addMidiTrack(page);

        const { gain, listening, gainListening, learn, stop, menu } = levelControls(page);
        await gain.focus();
        await expect(gain).toBeFocused();
        await page.keyboard.press('Shift+F10');
        await expect(learn).toBeFocused();
        await page.keyboard.press('Space');

        await expect(gainListening).toHaveCount(1);
        await expect(listening).toHaveCount(1);
        await expect(gain).toBeFocused();

        await page.keyboard.press('ContextMenu');
        await expect(stop).toBeFocused();
        await page.keyboard.press('Enter');

        await expect(menu).toHaveCount(0);
        await expect(listening).toHaveCount(0);
        await expect(gain).toBeFocused();
    });
});
