import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import {
    choosePianoRollScaleRoot,
    expectPianoRollOption,
    expectPianoRollScaleKey,
    pianoRollTool,
    togglePianoRollOption,
    togglePianoRollScaleKey,
    withPianoRollOptions,
    withPianoRollScaleWindow,
    withPianoRollZoomSlider,
} from './helpers/pianoRollToolbar';
import { expectNewMidiClip } from './helpers/timelineClips';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const SECOND_LANE = /^Second lane/;
const GHOST_NOTES = /^Ghost notes/;

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

async function open_midi_editor(page: import('@playwright/test').Page): Promise<void> {
    await add_track(page, 'MIDI');
    const timeline = page.getByLabel('Timeline editor surface');
    await timeline.click({ button: 'right', position: { x: 300, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await expectNewMidiClip(page, 'MIDI 1');
    await timeline.dblclick({ position: { x: 300, y: 30 } });
    await page.getByLabel('Piano roll editor').waitFor({ state: 'visible', timeout: 10000 });
}

test.describe('Piano-roll toolbar — toggle state', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_midi_editor(page);
    });

    test('Fold-to-scale toggle flips aria-pressed', async ({ page }) => {
        await expectPianoRollScaleKey(page, 'Fold', false);
        await togglePianoRollScaleKey(page, 'Fold');
        await expectPianoRollScaleKey(page, 'Fold', true);
    });

    test('Constrain-notes-to-scale toggle flips aria-pressed', async ({ page }) => {
        await expectPianoRollScaleKey(page, 'Constrain', false);
        await togglePianoRollScaleKey(page, 'Constrain');
        await expectPianoRollScaleKey(page, 'Constrain', true);
    });

    test('Step-input tool flips aria-checked', async ({ page }) => {
        const step = pianoRollTool(page, 'Step input');
        const before = await step.getAttribute('aria-checked');
        await step.click();
        await expect(step).not.toHaveAttribute('aria-checked', before ?? '');
    });

    test('Ghost-notes toggle flips aria-checked', async ({ page }) => {
        await expectPianoRollOption(page, GHOST_NOTES, true);
        await togglePianoRollOption(page, GHOST_NOTES);
        await expectPianoRollOption(page, GHOST_NOTES, false);
    });

    test('Paint tool flips aria-checked', async ({ page }) => {
        const paint = pianoRollTool(page, 'Paint');
        const before = await paint.getAttribute('aria-checked');
        await paint.click();
        await expect(paint).not.toHaveAttribute('aria-checked', before ?? '');
    });

    test('Chord tool flips aria-checked', async ({ page }) => {
        const chord = pianoRollTool(page, 'Chord');
        const before = await chord.getAttribute('aria-checked');
        await chord.click();
        await expect(chord).not.toHaveAttribute('aria-checked', before ?? '');
    });

    test('Second-lane toggle reveals the velocity lane', async ({ page }) => {
        const lane = page.getByRole('group', { name: 'velocity lane', exact: true });
        await expectPianoRollOption(page, SECOND_LANE, false);
        await expect(lane).toHaveCount(0);
        await withPianoRollOptions(page, async (options) => {
            const second = options.getByRole('checkbox', { name: SECOND_LANE });
            await second.click();
            await expect(second).toHaveAttribute('aria-checked', 'true');
            await expect(options.getByRole('radiogroup', { name: 'Second lane shows' })).toHaveCount(0);
        });
        await expect(lane).toBeVisible();
        await togglePianoRollOption(page, SECOND_LANE);
        await expectPianoRollOption(page, SECOND_LANE, false);
        await expect(lane).toHaveCount(0);
    });
});

test.describe('Piano-roll — scale selectors', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_midi_editor(page);
    });

    test('The Scale window offers roots and types with one of each chosen', async ({ page }) => {
        await withPianoRollScaleWindow(page, async (scale) => {
            const roots = scale.getByRole('radiogroup', { name: 'Scale root note' });
            const types = scale.getByRole('radiogroup', { name: 'Scale type' });
            await expect(roots.getByRole('radio')).toHaveCount(12);
            await expect(roots.getByRole('radio', { checked: true })).toHaveCount(1);
            await expect(types.getByRole('radio', { checked: true })).toHaveCount(1);
        });
    });

    test('Changing the scale root updates the selected value', async ({ page }) => {
        await withPianoRollScaleWindow(page, async (scale) => {
            const last = scale.getByRole('radio', { name: 'B', exact: true });
            await expect(last).toHaveAttribute('aria-checked', 'false');
        });

        await choosePianoRollScaleRoot(page, 'B');
    });
});

test.describe('Piano-roll — zoom', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_midi_editor(page);
    });

    test('Zoom slider exposes a numeric value', async ({ page }) => {
        await withPianoRollZoomSlider(page, 'Horizontal zoom', async (zoom) => {
            await expect(zoom).toBeVisible();
            // The default zoom of 1 renders as 100 percent.
            await expect(zoom).toHaveAttribute('aria-valuenow', '100');
        });
    });
});
