import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import {
    add_midi_track,
    launch_from_template,
    launch_new_project,
    open_timeline_clips,
    setupWorkspace,
} from './e2eUtils';
import { open_inspector_row } from './helpers/inspectorRows';
import {
    choosePianoRollChordType,
    choosePianoRollScaleRoot,
    expectPianoRollOption,
    pianoRollTool,
    togglePianoRollOption,
} from './helpers/pianoRollToolbar';

async function openNewMidiClip(page: Page): Promise<void> {
    await add_midi_track(page);
    const canvas = page.getByLabel('Timeline editor surface');
    const pianoRoll = page.getByLabel('Piano roll editor');
    await expect(canvas).toBeVisible();
    await expect(pianoRoll).toHaveCount(0);
    await canvas.click({ button: 'right', position: { x: 300, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();

    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option', { name: /^New midi clip, .+, MIDI clip, start beat /i })).toBeVisible();
    // The first Escape returns to the options, the second closes them.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('listbox', { name: 'Timeline clips' })).not.toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);

    await canvas.dblclick({ position: { x: 300, y: 30 } });
    await expect(pianoRoll).toBeVisible();
}

test('Pop Song contains a MIDI track and no seeded clips', async ({ page }) => {
    test.setTimeout(120000);
    await setupWorkspace(page);
    await launch_from_template({ page, template_name: 'Pop Song' });
    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    const bass = trackList.locator('[data-track-id]').filter({ has: page.getByText('Bass', { exact: true }) });
    await expect(bass).toHaveCount(1);
    const variations = bass.getByRole('button', { name: 'Variation lanes for Bass' });
    // The row draws its variation key only while the lanes are shown.
    await expect(variations).toHaveCount(0);
    await bass.getByText('Bass', { exact: true }).click({ position: { x: 4, y: 6 } });
    await expect(bass).toHaveAttribute('aria-selected', 'true');
    await expect(variations).toHaveCount(0);
    await open_inspector_row(page, 'MIDI Output');
    await expect(page.getByLabel('MIDI output destination')).toBeVisible();
    await open_timeline_clips(page);
    await expect(page.getByText('No clips', { exact: true })).toBeVisible();
});

test.describe('MIDI clip toolbar', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openNewMidiClip(page);
    });

    test('double-clicking a created MIDI clip opens piano roll and changes scale root', async ({ page }) => {
        await choosePianoRollScaleRoot(page, 'C');
        await choosePianoRollScaleRoot(page, 'D');
    });

    test('paint mode round-trips', async ({ page }) => {
        const paint = page.getByTestId('toolbar-paint');
        await expect(paint).toHaveAttribute('aria-checked', 'false');
        await paint.click();
        await expect(paint).toHaveAttribute('aria-checked', 'true');
        await pianoRollTool(page, 'Select').click();
        await expect(paint).toHaveAttribute('aria-checked', 'false');
    });

    test('ghost notes round-trip', async ({ page }) => {
        const ghost = /^Ghost notes/;
        await expectPianoRollOption(page, ghost, true);
        await togglePianoRollOption(page, ghost);
        await expectPianoRollOption(page, ghost, false);
        await togglePianoRollOption(page, ghost);
        await expectPianoRollOption(page, ghost, true);
    });

    test('chord stamp reveals and hides chord type', async ({ page }) => {
        const chord = page.getByTestId('toolbar-chord');
        await expect(chord).toHaveAttribute('aria-checked', 'false');
        await expect(chord).toHaveAccessibleName('Chord');
        await chord.click();
        await expect(chord).toHaveAttribute('aria-checked', 'true');
        await expect(chord).toHaveAccessibleName('Chord, major');
        await choosePianoRollChordType(page, 'minor');
        await pianoRollTool(page, 'Select').click();
        await expect(chord).toHaveAttribute('aria-checked', 'false');
        await expect(chord).toHaveAccessibleName('Chord');
    });
});
