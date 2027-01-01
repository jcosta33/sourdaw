import { env } from 'node:process';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { openPianoRollNoteNavigator } from './helpers/pianoRollToolbar';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

test('piano-roll notes can be selected and edited from the keyboard', async ({ page }) => {
    await setupWorkspace(page);
    await launch_new_project(page);

    await page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' }).click();
    const timeline = page.getByLabel('Timeline editor surface');
    const clipPosition = { x: 200, y: 30 };
    await timeline.click({ button: 'right', position: clipPosition });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await timeline.dblclick({ position: clipPosition });

    const pianoRoll = page.getByLabel('Piano roll editor');
    await expect(pianoRoll).toBeVisible();
    const drawOrigin = await pianoRoll.evaluate((canvas) => {
        const viewport = canvas.parentElement?.parentElement;
        if (!viewport) {
            throw new Error('Piano roll scroll viewport is missing');
        }
        return { x: canvas.getBoundingClientRect().left, y: viewport.getBoundingClientRect().top };
    });
    await page.mouse.click(drawOrigin.x + 40, drawOrigin.y + 42);
    await page.mouse.click(drawOrigin.x + 80, drawOrigin.y + 58);
    await expect(page.getByLabel(/^2 notes in /)).toBeVisible();

    // The list opens from a row of Options and hands the focus back to the Options button.
    const trigger = page.getByTestId('toolbar-options');
    const listbox = page.getByRole('listbox', { name: 'Piano roll notes' });
    await expect(listbox).toHaveCount(0);
    await openPianoRollNoteNavigator(page);
    await expect(listbox).toBeFocused();
    const first = listbox.getByRole('option', { name: /starts at clip beat 1,/ });
    const second = listbox.getByRole('option', { name: /starts at clip beat 2,/ });
    const status = page.getByRole('dialog', { name: 'Note navigator' }).getByRole('status');
    await expect(first).toHaveAttribute('aria-posinset', '1');
    await expect(second).toHaveAttribute('aria-posinset', '2');
    await expect(second).toHaveAttribute('aria-setsize', '2');
    await expect(listbox.getByRole('option', { selected: true })).toHaveCount(0);
    await expect(status).toHaveText('No notes selected');

    await page.keyboard.press('Home');
    await page.keyboard.press('Space');
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await expect(status).toHaveText(/^Selected .+, starts at clip beat 1,/);
    await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();

    await page.keyboard.press('End');
    await expect(second).toHaveAttribute('aria-selected', 'false');
    await page.keyboard.press('Space');
    await expect(listbox.getByRole('option', { selected: true })).toHaveCount(2);
    await expect(status).toHaveText('2 notes selected');
    await page.keyboard.press('Space');
    await expect(second).toHaveAttribute('aria-selected', 'false');
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Delete');
    await expect(page.getByLabel(/^2 notes in /)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(listbox).toHaveCount(0);
    await expect(trigger).toBeFocused();

    await openPianoRollNoteNavigator(page);
    await expect(listbox).toBeFocused();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await expect(listbox).toHaveCount(0);
    await expect(pianoRoll).toBeFocused();
    await page.keyboard.press('Delete');
    await expect(page.getByLabel(/^1 note in /)).toBeVisible();
    await expect(trigger).toBeVisible();

    // This opening is by mouse, so the list takes the focus from a click too.
    await trigger.click();
    await page.getByRole('button', { name: 'Note navigator…', exact: true }).click();
    await expect(listbox).toBeFocused();
    await expect(first).toBeVisible();
    await expect(second).toHaveCount(0);
    await page.keyboard.press('Tab');
    await expect(pianoRoll).toBeFocused();
    await expect(listbox).toHaveCount(0);
});

test('Humanize from the menu changes only navigator-selected notes and Undo restores them', async ({ page }) => {
    await setupWorkspace(page);
    await launch_new_project(page);

    await page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' }).click();
    const timeline = page.getByLabel('Timeline editor surface');
    const clipPosition = { x: 200, y: 30 };
    await timeline.click({ button: 'right', position: clipPosition });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await timeline.dblclick({ position: clipPosition });

    const pianoRoll = page.getByLabel('Piano roll editor');
    await expect(pianoRoll).toBeVisible();
    const visibleCanvas = await pianoRoll.evaluate((canvas) => {
        const viewport = canvas.parentElement?.parentElement;
        if (!viewport) {
            throw new Error('Piano roll scroll viewport is missing');
        }
        const canvasBox = canvas.getBoundingClientRect();
        const viewportBox = viewport.getBoundingClientRect();
        const top = Math.max(canvasBox.top, viewportBox.top);
        return {
            left: canvasBox.left,
            top,
            width: Math.min(canvasBox.right, viewportBox.right) - canvasBox.left,
            height: Math.min(canvasBox.bottom, viewportBox.bottom) - top,
        };
    });
    expect(visibleCanvas.width).toBeGreaterThan(160);
    expect(visibleCanvas.height).toBeGreaterThan(106);

    await page.mouse.click(visibleCanvas.left + 40, visibleCanvas.top + 42);
    await page.mouse.click(visibleCanvas.left + 80, visibleCanvas.top + 74);
    await page.mouse.click(visibleCanvas.left + 120, visibleCanvas.top + 106);
    await expect(page.getByLabel(/^3 notes in /)).toBeVisible();

    const readNotes = () =>
        page.evaluate(async (entry) => {
            const { midi }: typeof import('./persistedHydrationEntry') = await import(entry);
            const clips = Object.entries(midi.midiStore.value?.notesByClipId ?? {}).filter(
                ([, notes]) => notes.length > 0
            );
            const clip = clips[0];
            if (clips.length !== 1 || !clip) {
                throw new Error('Expected one populated MIDI clip');
            }
            return { clipId: clip[0], notes: clip[1] };
        }, ENTRY);

    const original = await readNotes();
    expect(original.notes).toHaveLength(3);
    expect(new Set(original.notes.map((note) => note.id)).size).toBe(3);
    expect([...original.notes].map((note) => note.startBeat).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    const [first, second, untouched] = [...original.notes].sort((a, b) => a.startBeat - b.startBeat);
    if (!first || !second || !untouched) {
        throw new Error('Three drawn notes are required');
    }
    expect(first.pitch).not.toBe(second.pitch);
    for (const note of [first, second, untouched]) {
        expect(note.velocity).toBeGreaterThan(12);
        expect(note.velocity).toBeLessThan(115);
    }

    const trigger = page.getByTestId('toolbar-options');
    const listbox = page.getByRole('listbox', { name: 'Piano roll notes' });
    const options = listbox.getByRole('option');
    const firstOption = listbox.getByRole('option', { name: /starts at clip beat 1,/ });
    const secondOption = listbox.getByRole('option', { name: /starts at clip beat 2,/ });
    const untouchedOption = listbox.getByRole('option', { name: /starts at clip beat 3,/ });
    const readDescriptions = () =>
        options.evaluateAll((rows) =>
            rows.map((row) => ({ text: row.textContent, exact: row.getAttribute('title') }))
        );
    const expectSelection = async () => {
        await expect(listbox).toBeFocused();
        await expect(options).toHaveCount(3);
        await expect(firstOption).toHaveAttribute('aria-selected', 'true');
        await expect(secondOption).toHaveAttribute('aria-selected', 'true');
        await expect(untouchedOption).toHaveAttribute('aria-selected', 'false');
        await expect(listbox.getByRole('option', { selected: true })).toHaveCount(2);
    };

    await openPianoRollNoteNavigator(page);
    await expect(listbox).toBeFocused();
    await expect(options).toHaveCount(3);
    await expect(listbox.getByRole('option', { selected: true })).toHaveCount(0);
    const originalDescriptions = await readDescriptions();

    await page.keyboard.press('Home');
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Space');
    await expectSelection();
    await page.keyboard.press('Escape');
    await expect(listbox).toHaveCount(0);
    await expect(trigger).toBeFocused();

    const humanize = page.getByRole('menuitem', { name: 'Humanize (subtle)', exact: true });
    const openContextMenu = async () => {
        await page.mouse.click(visibleCanvas.left + 160, visibleCanvas.top + 42, { button: 'right' });
        await expect(humanize).toBeVisible();
    };

    await openContextMenu();
    expect(await readNotes()).toEqual(original);
    await page.keyboard.press('Escape');
    await expect(humanize).toHaveCount(0);

    await openPianoRollNoteNavigator(page);
    await expectSelection();
    expect(await readDescriptions()).toEqual(originalDescriptions);
    await page.keyboard.press('Escape');
    await expect(listbox).toHaveCount(0);
    await expect(trigger).toBeFocused();

    await openContextMenu();
    await humanize.click();
    const [low, high] = first.pitch < second.pitch ? [first, second] : [second, first];
    await expect
        .poll(async () => (await readNotes()).notes.find((note) => note.id === low.id)?.velocity)
        .toBeLessThan(low.velocity);
    await expect
        .poll(async () => (await readNotes()).notes.find((note) => note.id === high.id)?.velocity)
        .toBeGreaterThan(high.velocity);

    const transformed = await readNotes();
    expect(transformed.clipId).toBe(original.clipId);
    expect(transformed.notes.map((note) => note.id)).toEqual(original.notes.map((note) => note.id));
    expect(transformed.notes.find((note) => note.id === untouched.id)).toEqual(untouched);
    for (const note of [first, second]) {
        const changed = transformed.notes.find((row) => row.id === note.id);
        if (!changed) {
            throw new Error(`Expected transformed note ${note.id}`);
        }
        expect(Number.isFinite(changed.startBeat)).toBe(true);
        expect(Number.isFinite(changed.velocity)).toBe(true);
        expect({ ...changed, startBeat: note.startBeat, velocity: note.velocity }).toEqual(note);
    }

    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(readNotes).toEqual(original);
    await openPianoRollNoteNavigator(page);
    await expectSelection();
    await expect.poll(readDescriptions).toEqual(originalDescriptions);
});
