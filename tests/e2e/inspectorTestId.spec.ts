import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { open_inspector_row } from './helpers/inspectorRows';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function addMidiTrack(page: Page): Promise<void> {
    await page.locator('#main-content').click();
    await page.keyboard.press(`${MOD}+k`);
    const input = page.getByPlaceholder('Type a command...', { exact: true });
    await expect(input).toBeVisible();
    await input.fill('Add MIDI Track');
    await page.getByRole('option', { name: 'Add MIDI Track' }).click();
    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(trackList).toBeVisible();
    await expect.poll(() => trackList.getByRole('row').count()).toBeGreaterThan(0);
    await trackList
        .getByRole('row')
        .filter({ hasText: /^MIDI/ })
        .first()
        .click({ position: { x: 8, y: 8 } });
}

test.describe('Inspector track notes and gain', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await addMidiTrack(page);
        await expect(page.getByRole('complementary', { name: 'Inspector panel', exact: true })).toBeVisible();
    });

    test('track notes persist after blur', async ({ page }) => {
        await open_inspector_row(page, 'Notes');
        const notes = page.getByRole('textbox', { name: /^Notes for MIDI/ });
        await expect(notes).toHaveValue('');
        await notes.fill('This is a test note');
        await notes.blur();

        const toggle = page.getByRole('button', { name: 'Toggle inspector', exact: true });
        const panel = page.getByRole('complementary', { name: 'Inspector panel', exact: true });
        await toggle.click();
        await expect(panel).toBeHidden();
        await toggle.click();
        await expect(panel).toBeVisible();
        await open_inspector_row(page, 'Notes');
        await expect(page.getByRole('textbox', { name: /^Notes for MIDI/ })).toHaveValue('This is a test note');
    });

    test('MIDI gain starts at its default level and steps up', async ({ page }) => {
        const gain = page.getByRole('spinbutton', { name: /^MIDI(?: \d+)? volume$/ });
        await expect(gain).toHaveAttribute('aria-valuetext', '-1.9 dB');
        await gain.focus();
        await page.keyboard.press('ArrowRight');
        await expect(gain).toHaveAttribute('aria-valuetext', '-1.8 dB');
    });
});
