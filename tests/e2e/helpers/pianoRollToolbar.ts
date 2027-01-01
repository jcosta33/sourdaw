/**
 * How a spec reaches the piano roll's tool row. What the row is too narrow for is listed in Options, so the
 * helpers look for a control in the row first and open Options when it is not there.
 */
import { type Frame, type Locator, type Page } from '@playwright/test';

import { expect } from '../e2eTest';

type Surface = Page | Frame;

type PianoRollToolName = 'Select' | 'Paint' | 'Chord' | 'Lasso' | 'Step input';

type ScaleKey = 'Fold' | 'Constrain';

type ZoomName = 'Horizontal zoom' | 'Vertical zoom';

const SCALE_KEY_NAMES: Record<ScaleKey, string> = {
    Fold: 'Toggle fold to scale',
    Constrain: 'Constrain notes to scale',
};

/** A tool's radio. The chosen Chord key also names its chord type, so it is matched by its first word. */
export function pianoRollTool(surface: Surface, name: PianoRollToolName): Locator {
    return surface
        .getByRole('radiogroup', { name: 'Note tools' })
        .getByRole('radio', { name: new RegExp(`^${name}(,|$)`) });
}

/** The one key the tools fold into in the narrowest row, named by the chosen tool. */
export function foldedPianoRollTool(surface: Surface, name: PianoRollToolName): Locator {
    return surface.getByRole('button', { name: `Tool: ${name}`, exact: true });
}

/** Chooses a tool by its key, or from the menu of the one key the tools fold into. */
export async function choosePianoRollTool(surface: Surface, name: PianoRollToolName): Promise<void> {
    await expect(surface.getByTestId('toolbar-options')).toBeVisible();
    const folded = surface.getByTestId('toolbar-tool');
    if (await folded.isVisible()) {
        await folded.click();
        await surface.getByRole('menuitemradio', { name, exact: true }).click();
        const stillFolded = foldedPianoRollTool(surface, name);
        const unfolded = pianoRollTool(surface, name);
        await expect(stillFolded.or(unfolded)).toBeVisible();
        // Leaving Chord can make room for the five keys again, and a click that does so hands no focus on.
        if (await stillFolded.isVisible()) {
            await expect(stillFolded).toBeFocused();
        } else {
            await expect(unfolded).toHaveAttribute('aria-checked', 'true');
        }
        return;
    }
    const key = pianoRollTool(surface, name);
    await key.click();
    await expect(key).toHaveAttribute('aria-checked', 'true');
}

/** Opens Options, runs `act` on the list, and closes it again. */
export async function withPianoRollOptions(surface: Surface, act: (options: Locator) => Promise<void>): Promise<void> {
    const options = surface.getByRole('dialog', { name: 'Options', exact: true });
    await surface.getByTestId('toolbar-options').click();
    await expect(options).toBeVisible();
    await act(options);
    await options.press('Escape');
    await expect(options).toHaveCount(0);
}

/** Opens the note list from its Options row, by keyboard. */
export async function openPianoRollNoteNavigator(surface: Surface): Promise<void> {
    await surface.getByTestId('toolbar-options').press('Enter');
    await surface.getByRole('button', { name: 'Note navigator…', exact: true }).press('Enter');
}

/** Clicks a checkbox row of Options: ghost notes, preview, or one of the lanes. */
export async function togglePianoRollOption(surface: Surface, name: RegExp): Promise<void> {
    await withPianoRollOptions(surface, (options) => options.getByRole('checkbox', { name }).click());
}

/** A checkbox row's `aria-checked` as the page has it, for a spec that records it. */
export async function readPianoRollOption(surface: Surface, name: RegExp): Promise<string | null> {
    let checked: string | null = null;
    await withPianoRollOptions(surface, async (options) => {
        checked = await options.getByRole('checkbox', { name }).getAttribute('aria-checked');
    });
    return checked;
}

export async function expectPianoRollOption(surface: Surface, name: RegExp, on: boolean): Promise<void> {
    await withPianoRollOptions(surface, (options) =>
        expect(options.getByRole('checkbox', { name })).toHaveAttribute('aria-checked', String(on))
    );
}

async function isInRow(surface: Surface, control: Locator): Promise<boolean> {
    await expect(surface.getByTestId('toolbar-options')).toBeVisible();
    return control.isVisible();
}

export async function togglePianoRollScaleKey(surface: Surface, key: ScaleKey): Promise<void> {
    const rowKey = surface.getByRole('button', { name: SCALE_KEY_NAMES[key], exact: true });
    if (await isInRow(surface, rowKey)) {
        await rowKey.click();
        return;
    }
    await togglePianoRollOption(surface, new RegExp(`^${key}$`));
}

export async function expectPianoRollScaleKey(surface: Surface, key: ScaleKey, on: boolean): Promise<void> {
    const rowKey = surface.getByRole('button', { name: SCALE_KEY_NAMES[key], exact: true });
    if (on || (await isInRow(surface, rowKey))) {
        // At the widths the specs run, a key that is on stands in the row.
        await expect(rowKey).toHaveAttribute('aria-pressed', String(on));
        return;
    }
    await expectPianoRollOption(surface, new RegExp(`^${key}$`), false);
}

/** Runs `act` with the control in reach: in the row, or in Options opened around it. */
async function withControl(surface: Surface, control: Locator, act: () => Promise<void>): Promise<void> {
    if (await isInRow(surface, control)) {
        await act();
        return;
    }
    await withPianoRollOptions(surface, act);
}

export async function withPianoRollZoomSlider(
    surface: Surface,
    name: ZoomName,
    act: (slider: Locator) => Promise<void>
): Promise<void> {
    const slider = surface.getByRole('slider', { name, exact: true });
    await withControl(surface, slider, () => act(slider));
}

/** Opens the Scale window, runs `act` on it, and closes it again. */
export async function withPianoRollScaleWindow(
    surface: Surface,
    act: (scale: Locator) => Promise<void>
): Promise<void> {
    const scale = surface.getByRole('dialog', { name: 'Scale', exact: true });
    const trigger = surface.getByTestId('toolbar-scale');
    await withControl(surface, trigger, async () => {
        await trigger.click();
        await expect(scale).toBeVisible();
        await act(scale);
        await scale.press('Escape');
        await expect(scale).toHaveCount(0);
    });
}

/** `root` is the note's name as the window writes it, such as `D#`. */
export async function choosePianoRollScaleRoot(surface: Surface, root: string): Promise<void> {
    await withPianoRollScaleWindow(surface, async (scale) => {
        const key = scale.getByTestId('toolbar-scale-root').getByRole('radio', { name: root, exact: true });
        await key.click();
        await expect(key).toHaveAttribute('aria-checked', 'true');
    });
}

/** `type` is the scale's name as the window writes it, such as `Major`. */
export async function choosePianoRollScaleType(surface: Surface, type: string): Promise<void> {
    await withPianoRollScaleWindow(surface, async (scale) => {
        const key = scale.getByTestId('toolbar-scale-type').getByRole('radio', { name: type, exact: true });
        await key.click();
        await expect(key).toHaveAttribute('aria-checked', 'true');
    });
}

export async function choosePianoRollSnap(surface: Surface, value: string): Promise<void> {
    const trigger = surface.getByTestId('toolbar-snap');
    await withControl(surface, trigger, async () => {
        await trigger.click();
        await surface.getByRole('menuitemradio', { name: value, exact: true }).click();
        await expect(trigger).toHaveAccessibleName(`Snap ${value}`);
    });
}

/** Chord must already be the chosen tool: a second click on its key, or on the folded key, lists the types. */
export async function choosePianoRollChordType(surface: Surface, type: string): Promise<void> {
    await expect(surface.getByTestId('toolbar-options')).toBeVisible();
    const folded = surface.getByTestId('toolbar-tool');
    const choice = surface.getByRole('menuitemradio', { name: type, exact: true });
    if (await folded.isVisible()) {
        await folded.click();
        await choice.click();
        await folded.click();
        await expect(choice).toHaveAttribute('aria-checked', 'true');
        await choice.press('Escape');
        await expect(choice).toHaveCount(0);
        return;
    }
    await pianoRollTool(surface, 'Chord').click();
    await choice.click();
    await expect(pianoRollTool(surface, 'Chord')).toHaveAccessibleName(`Chord, ${type}`);
}
