import { import_and_select_audio_clip } from './audioClipFixture';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

async function create_and_select_clip(page: import('@playwright/test').Page): Promise<void> {
    await add_track(page, 'MIDI');
    const timeline = page.getByLabel('Timeline editor surface');
    await timeline.click({ button: 'right', position: { x: 300, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await page.waitForTimeout(500);

    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    const clip_content = inspector.getByText(/Trim start|Follow action/i);

    for (let attempt = 0; attempt < 5; attempt++) {
        await timeline.click({ position: { x: 300, y: 30 } });
        if (
            await clip_content
                .first()
                .isVisible()
                .catch(() => false)
        ) {
            return;
        }
        await page.waitForTimeout(300);
    }
    await expect(clip_content.first()).toBeVisible({ timeout: 5000 });
}

// Clip inspector trim/fade/gain keyboard response. Existing spec asserts the
// sliders EXIST (aria-valuenow not null) but never tests keyboard changes the
// value. This asserts Trim start + Fade in + Clip gain respond to ArrowUp.
test.describe('Clip inspector trim — keyboard response', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await create_and_select_clip(page);
    });

    test('Trim clip start slider responds to keyboard', async ({ page }) => {
        const trimStart = page.getByRole('slider', { name: 'Trim clip start' });
        await expect(trimStart).toBeVisible({ timeout: 5000 });
        await trimStart.focus();
        const before = Number(await trimStart.getAttribute('aria-valuenow'));
        await page.keyboard.press('ArrowUp');
        await expect(trimStart).not.toHaveAttribute('aria-valuenow', String(before));
        expect(Number(await trimStart.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
    });
});

// Clip gain and fades apply to audio clips in the redesigned inspector, so both run on an imported audio clip.
test.describe('Clip inspector gain and fade — keyboard response on an audio clip', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await import_and_select_audio_clip(page);
    });

    test('Clip gain slider responds to keyboard', async ({ page }) => {
        const gain = page.getByRole('slider', { name: 'Clip gain' });
        await expect(gain).toBeVisible({ timeout: 5000 });
        await gain.focus();
        const before = Number(await gain.getAttribute('aria-valuenow'));
        await page.keyboard.press('ArrowUp');
        await expect(gain).not.toHaveAttribute('aria-valuenow', String(before));
        expect(Number(await gain.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
    });

    test('Fade in slider responds to keyboard', async ({ page }) => {
        const fadeIn = page.getByRole('slider', { name: 'Fade in duration' });
        await expect(fadeIn).toBeVisible({ timeout: 5000 });
        await fadeIn.focus();
        const before = Number(await fadeIn.getAttribute('aria-valuenow'));
        await page.keyboard.press('ArrowUp');
        await expect(fadeIn).not.toHaveAttribute('aria-valuenow', String(before));
        expect(Number(await fadeIn.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
    });
});
