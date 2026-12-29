import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import {
    add_midi_track,
    launch_from_template,
    launch_new_project,
    open_timeline_clips,
    setupWorkspace,
} from './e2eUtils';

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
        const root = page.getByTestId('toolbar-scale-root');
        await root.selectOption('0');
        await expect(root).toHaveValue('0');
        await root.selectOption('2');
        await expect(root).toHaveValue('2');
    });

    test('paint mode round-trips', async ({ page }) => {
        const paint = page.getByTestId('toolbar-paint');
        await expect(paint).toHaveAttribute('aria-pressed', 'false');
        await paint.click();
        await expect(paint).toHaveAttribute('aria-pressed', 'true');
        await paint.click();
        await expect(paint).toHaveAttribute('aria-pressed', 'false');
    });

    test('ghost notes round-trip', async ({ page }) => {
        const ghost = page.getByTestId('toolbar-ghost');
        await expect(ghost).toHaveAttribute('aria-pressed', 'true');
        await ghost.click();
        await expect(ghost).toHaveAttribute('aria-pressed', 'false');
        await ghost.click();
        await expect(ghost).toHaveAttribute('aria-pressed', 'true');
    });

    test('chord stamp reveals and hides chord type', async ({ page }) => {
        const chord = page.getByTestId('toolbar-chord');
        const chordType = page.getByTestId('toolbar-chord-type');
        await expect(chord).toHaveAttribute('aria-pressed', 'false');
        await expect(chordType).toHaveCount(0);
        await chord.click();
        await expect(chord).toHaveAttribute('aria-pressed', 'true');
        await expect(chordType).toBeVisible();
        await expect(chordType).toHaveValue('major');
        await chordType.selectOption('minor');
        await expect(chordType).toHaveValue('minor');
        await chord.click();
        await expect(chord).toHaveAttribute('aria-pressed', 'false');
        await expect(chordType).toHaveCount(0);
    });
});
