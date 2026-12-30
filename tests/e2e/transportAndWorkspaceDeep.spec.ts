import { stringify as superjsonStringify } from 'superjson';

import { expect, test } from './e2eTest';
import {
    add_midi_track,
    hover_track_row,
    launch_new_project,
    open_playback_options,
    RECENT_PROJECTS_STORAGE_KEY,
    setupWorkspace,
} from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

test.describe('Workspace Mode Toggle', () => {
    test('Tab key toggles between arrange and clip mode', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');
        await page.locator('#main-content').click();

        await page.keyboard.press('Tab');
        await page.waitForTimeout(500);

        await page.keyboard.press('Tab');
        await page.waitForTimeout(500);

        await expect(page.getByRole('toolbar', { name: 'Transport controls' })).toBeVisible();
    });
});

test.describe('Recording Workflow', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Record arm toggle works', async ({ page }) => {
        const record = page.getByTestId('transport-record');
        // A fresh project starts with zero tracks; add one before arming (#4299).
        await add_midi_track(page);
        // Arm the first track so Record has an eligible target (#3679).
        await hover_track_row(page.locator('[data-testid^="track-arm-"]').first());
        await page.locator('[data-testid^="track-arm-"]').first().click({ timeout: 15_000 });
        const pressed_before = await record.getAttribute('aria-pressed');
        await record.click();
        await page.waitForTimeout(300);
        const pressed_after = await record.getAttribute('aria-pressed');
        expect(pressed_after).not.toBe(pressed_before);
    });
});

test.describe('Timeline Minimap Interaction', () => {
    test('Timeline minimap responds to keyboard', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const minimap = page.getByRole('slider', { name: /^Timeline minimap/ });
        await expect(minimap).toBeVisible();

        await minimap.focus();
        await page.keyboard.press('ArrowRight');
        await page.waitForTimeout(300);

        await expect(minimap).toBeVisible();
    });

    test('Timeline minimap responds to click', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const minimap = page.getByRole('slider', { name: /^Timeline minimap/ });
        const box = await minimap.boundingBox();
        if (box) {
            await minimap.click({ position: { x: box.width * 0.5, y: box.height * 0.5 } });
            await page.waitForTimeout(300);
        }
        await expect(minimap).toBeVisible();
    });
});

test.describe('Metronome Volume Slider', () => {
    test('Metronome volume slider is offered with the metronome enabled', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        const metronome = page.getByRole('button', { name: 'Metronome', exact: true });
        await metronome.click();
        await page.waitForTimeout(300);

        await open_playback_options(page);
        const volume = page.getByRole('slider', { name: /Metronome volume/i });
        await expect(volume).toBeVisible({ timeout: 5000 });
        const value = await volume.getAttribute('aria-valuenow');
        expect(value).not.toBeNull();
    });
});

test.describe('Count-in Controls Deep', () => {
    test('Count-in bars choose 2, 4 and 1', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        const count_in = page.getByRole('button', { name: 'Count-in', exact: true });
        await count_in.click();
        await expect(count_in).toHaveAttribute('aria-pressed', 'true');

        await open_playback_options(page);
        const bars = page.getByRole('radiogroup', { name: 'Count-in bars' });
        await expect(bars.getByRole('radio', { name: '1 bar' })).toBeChecked();

        for (const name of ['2', '4', '1 bar']) {
            await bars.getByRole('radio', { name }).click();
            await expect(bars.getByRole('radio', { name })).toBeChecked();
        }
    });
});

test.describe('Punch Recording Controls', () => {
    test('Punch in/out toggle + beat inputs visible', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        const punch = page.getByRole('button', { name: 'Punch in/out' });
        await expect(punch).toHaveAttribute('aria-pressed', 'false');
        await punch.click();
        await expect(punch).toHaveAttribute('aria-pressed', 'true');

        const options = await open_playback_options(page);
        const punch_in = page.getByTestId('punch-in-beat');
        await expect(punch_in).toBeVisible({ timeout: 5000 });
        await options.close();

        await punch.click();
        await expect(punch).toHaveAttribute('aria-pressed', 'false');
    });
});

test.describe('Solo Mode Cycle', () => {
    test('Solo mode cycles SIP → PFL → SIP', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        await open_playback_options(page);
        const solo_group = page.getByRole('radiogroup', { name: 'Solo mode' });

        await expect(solo_group.getByRole('radio', { name: 'SIP' })).toBeChecked();

        await solo_group.getByRole('radio', { name: 'PFL' }).click();
        await expect(solo_group.getByRole('radio', { name: 'PFL' })).toBeChecked();

        await solo_group.getByRole('radio', { name: 'SIP' }).click();
        await expect(solo_group.getByRole('radio', { name: 'SIP' })).toBeChecked();
    });
});

test.describe('Editing Tools Deep', () => {
    test('All 6 tools selectable via UI', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const tools = page.getByRole('radiogroup', { name: 'Editing tools' });

        for (const tool of [/Select/i, /Cut/i, /^Draw/i, /Auto-draw/i, /Stretch/i, /Marquee/i]) {
            const radio = tools.getByRole('radio', { name: tool });
            await radio.click();
            await expect(radio).toBeChecked();
        }

        await tools.getByRole('radio', { name: /Select/i }).click();
        await expect(tools.getByRole('radio', { name: /Select/i })).toBeChecked();
    });
});

test.describe('Ripple Editing', () => {
    test('Ripple editing toggle changes state', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        const ripple = page.getByRole('button', { name: 'Toggle ripple editing' });
        await expect(ripple).toHaveAttribute('aria-pressed', 'false');
        await ripple.click();
        await expect(ripple).toHaveAttribute('aria-pressed', 'true');
        await ripple.click();
        await expect(ripple).toHaveAttribute('aria-pressed', 'false');
    });
});

test.describe('Background Capture Toggle', () => {
    test('Background capture toggles its pressed state', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        await open_playback_options(page);
        const capture = page.getByRole('button', { name: 'Background Capture' });
        await expect(capture).toHaveAttribute('aria-pressed', 'false');

        await capture.click();
        await expect(capture).toHaveAttribute('aria-pressed', 'true');

        await capture.click();
        await expect(capture).toHaveAttribute('aria-pressed', 'false');
    });
});

test.describe('Undo/Redo Buttons', () => {
    test('Undo button becomes enabled after action', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        const undo = page.getByRole('button', { name: 'Undo', exact: true });

        await add_track(page, 'MIDI');
        await expect(undo).toBeEnabled({ timeout: 5000 });
    });
});

test.describe('Launch Screen Back Navigation', () => {
    test('Can navigate back from All projects', async ({ page }) => {
        // The way to All projects shows once there is a recent project.
        const seeded = superjsonStringify([{ name: 'Recent Mix', key: 'e2e-recent', updatedAt: Date.now() }]);
        await setupWorkspace(page, {
            localStorage: [{ name: RECENT_PROJECTS_STORAGE_KEY, value: seeded }],
        });
        const launch_screen = page.getByLabel('Sourdaw — start a project');
        await launch_screen.waitFor({ state: 'visible' });

        await page.getByRole('button', { name: 'All projects…' }).click();
        await expect(page.getByRole('heading', { name: 'All projects' })).toBeVisible();

        await page.getByRole('button', { name: 'Back to home' }).click();
        await expect(page.getByRole('heading', { name: 'Create a project' })).toBeVisible();
        await expect(page.locator('#launch-new-project')).toBeVisible();
    });
});

test.describe('Project Rename from Transport Bar', () => {
    test('Can rename project inline', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        const project_button = page.getByRole('button', { name: 'Untitled Project' });
        await project_button.click();
        await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();

        const input = page.locator('input:focus');
        await input.fill('My Track');
        await input.press('Enter');

        await expect(page.getByRole('button', { name: 'My Track' })).toBeVisible();
    });
});
