import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { choosePianoRollSnap, withPianoRollZoomSlider } from './helpers/pianoRollToolbar';
import { expectNewMidiClip } from './helpers/timelineClips';

async function openPianoRoll(page: import('@playwright/test').Page): Promise<void> {
    const emptyStateMidiButton = page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' });
    await emptyStateMidiButton.waitFor({ state: 'visible' });
    await emptyStateMidiButton.click();
    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await trackList.getByRole('row').filter({ hasText: /MIDI/i }).first().waitFor({ state: 'visible' });
    const canvas = page.getByLabel('Timeline editor surface');
    await canvas.click({ button: 'right', position: { x: 300, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await expectNewMidiClip(page, 'MIDI 1');
    await canvas.dblclick({ position: { x: 300, y: 30 } });
    await expect(page.locator('[aria-label="Piano roll editor"]')).toBeVisible();
}

test.describe('Horizontal zoom & snap — test-id targeted', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await openPianoRoll(page);
    });

    test('clicking a snap button changes the active variant', async ({ page }) => {
        // 1/16 should be active by default (gridSnap 0.25 beats = 1/16 note).
        const snap = page.getByTestId('toolbar-snap');
        await expect(snap).toHaveAccessibleName('Snap 1/16', { timeout: 5000 });

        // Choose 1/32 (gridSnap 0.125 beats).
        await choosePianoRollSnap(page, '1/32');
        await withPianoRollZoomSlider(page, 'Horizontal zoom', (zoom) => expect(zoom).toBeVisible());
        await choosePianoRollSnap(page, '1/16');
    });
});
