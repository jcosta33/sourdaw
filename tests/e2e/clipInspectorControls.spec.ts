import { import_and_select_audio_clip } from './audioClipFixture';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

/** Add a MIDI track, create a clip at x=300, and select it so the clip inspector renders.
 *  Retries the selection click since clips are canvas-rendered and the first click can miss. */
async function create_and_select_clip(page: import('@playwright/test').Page): Promise<void> {
    await add_track(page, 'MIDI');
    const timeline = page.getByLabel('Timeline editor surface');
    await timeline.click({ button: 'right', position: { x: 300, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await page.waitForTimeout(500);

    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    const clip_content = inspector.getByText(/Clip Gain|Trim Start/i);

    // Retry clicking the clip until the clip inspector renders (canvas clicks can miss).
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

// ---------------------------------------------------------------------------
// Clip inspector — trim, fade, gain, and envelope controls verify real state.
// ---------------------------------------------------------------------------

test.describe('Clip inspector controls', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await create_and_select_clip(page);
    });

    test('Clip inspector exposes trim and gain sliders with values', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });

        const trim_start = inspector.getByRole('slider', { name: 'Trim clip start' });
        const trim_end = inspector.getByRole('slider', { name: 'Trim clip end' });
        const gain = inspector.getByRole('slider', { name: 'Clip gain' });

        for (const slider of [trim_start, trim_end, gain]) {
            await expect(slider).toBeVisible();
            const value = await slider.getAttribute('aria-valuenow');
            expect(value).not.toBeNull();
        }
    });

    test('A MIDI clip offers no fades or gain envelope, which MIDI playback never applies', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });

        // MIDI-only anchors: the inspector is mounted for a MIDI clip before absence is asserted.
        await expect(inspector.getByRole('slider', { name: 'Trim clip start' })).toBeVisible();
        await expect(inspector.getByRole('slider', { name: 'Clip gain' })).toBeVisible();
        await expect(inspector.getByText('midi', { exact: true })).toBeVisible();

        await expect(inspector.getByRole('slider', { name: 'Fade in duration' })).toHaveCount(0);
        await expect(inspector.getByRole('slider', { name: 'Fade out duration' })).toHaveCount(0);
        await expect(inspector.getByText(/Enabled ·|Disabled ·/i)).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Add breakpoint' })).toHaveCount(0);
    });

    test('Clip color picker exposes exactly the preset swatches', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        const colorSection = inspector.getByText('Color', { exact: true }).locator('xpath=ancestor::section[1]');
        await expect(colorSection).toBeVisible();
        const swatches = colorSection.getByRole('button');
        await expect(swatches).toHaveCount(8);
        expect(
            await swatches.evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')))
        ).toEqual([
            'Set color steel blue',
            'Set color muted coral',
            'Set color sage green',
            'Set color dusty amber',
            'Set color muted plum',
            'Set color dusty rose',
            'Set color slate teal',
            'Set color warm terracotta',
        ]);
    });
});

test.describe('Clip inspector controls on an audio clip', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await import_and_select_audio_clip(page);
    });

    test('Clip inspector exposes fade sliders with values', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });

        for (const name of ['Fade in duration', 'Fade out duration']) {
            const slider = inspector.getByRole('slider', { name });
            await expect(slider).toBeVisible();
            expect(await slider.getAttribute('aria-valuenow')).not.toBeNull();
        }
    });

    test('Gain envelope section renders with state text and supporting controls', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });

        // The envelope section shows its enabled/disabled state with a point count.
        const state_text = inspector.getByText(/Enabled ·|Disabled ·/i);
        await expect(state_text.first()).toBeVisible({ timeout: 8000 });

        // The supporting controls (always present regardless of enabled state) allow
        // adding breakpoints and resetting the envelope.
        await expect(page.getByRole('button', { name: 'Add breakpoint' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Reset gain envelope' })).toBeVisible();
    });
});
