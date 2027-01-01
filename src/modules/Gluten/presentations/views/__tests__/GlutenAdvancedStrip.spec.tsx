import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { undo } from '#/modules/Command/useCases';

import {
    addGlutenDevice,
    closeGlutenProject,
    openGlutenProject,
    savedGlutenValue,
    undoStepCount,
} from '../../../__tests__/glutenPanelProject';
import { GlutenPanel } from '../GlutenPanel';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

const updateDeviceParam = vi.hoisted(() =>
    vi.fn<(trackId: string, deviceId: string, key: string, value: number) => void>()
);

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam,
}));

/** The engine's numbers for the compressor types. */
const VCA = 0;
const OPTO = 1;
const FET = 2;
const DIODE = 3;

/** The Color each VCA type position sets along with it. */
const VCA_TYPE_COLORS = [0, 0.003, 0.008];

function renderAdvanced(parameterValues: Record<string, number> = {}): void {
    addGlutenDevice(parameterValues);
    render(<GlutenPanel deviceId="a" />, { wrapper: TooltipProvider });
    fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: 'Advanced' }));
}

function key(name: string): HTMLElement {
    return screen.getByRole('button', { name });
}

function knob(name: string): HTMLElement {
    return screen.getByRole('slider', { name });
}

function character(): HTMLElement {
    return screen.getByRole('region', { name: 'Character' });
}

function reading(element: HTMLElement): number {
    return Number(element.getAttribute('aria-valuenow'));
}

function dragUp(element: HTMLElement, pixels: number): void {
    fireEvent.pointerDown(element, { button: 0, pointerId: 1, clientY: 300 });
    fireEvent.pointerMove(element, { pointerId: 1, clientY: 300 - pixels });
}

/**
 * Writes reach the project a moment after the gesture, so a refusal is read only once a later, live write has
 * landed: that one must be all there is. The engine may hear its saved value again once the write settles.
 */
async function expectOnlyALaterWrite(): Promise<void> {
    const look = knob('Look');
    fireEvent.keyDown(look, { key: 'ArrowUp' });
    fireEvent.keyUp(look, { key: 'ArrowUp' });

    await waitFor(() => expect(savedGlutenValue('lookahead')).toBe(0.5));
    const writes = updateDeviceParam.mock.calls;
    expect(updateDeviceParam).toHaveBeenCalledWith('track', 'a', 'lookahead', 0.5);
    expect(writes).toEqual(writes.map(() => ['track', 'a', 'lookahead', 0.5]));
    expect(writes.length).toBeLessThanOrEqual(2);
    expect(undoStepCount()).toBe(1);
}

/** Everything that would write, on a knob. */
function tryEveryGesture(element: HTMLElement): void {
    fireEvent.click(element);
    dragUp(element, 60);
    fireEvent.pointerUp(element, { pointerId: 1 });
    fireEvent.keyDown(element, { key: 'ArrowUp' });
    fireEvent.keyDown(element, { key: 'End' });
    fireEvent.doubleClick(element);
}

const KNOBS = [
    { name: 'Look', param: 'lookahead', type: VCA, min: 0, max: 20, step: 0.5, reset: 0, from: 5, drag: 30 },
    { name: 'Color', param: 'vcaCharacter', type: VCA, min: 0, max: 0.02, step: 0.001, reset: 0.003, from: 0.008 },
    { name: 'VCA type', param: 'vcaType', type: VCA, min: 0, max: 2, step: 1, reset: 1, from: 0, drag: 60 },
    { name: 'Input', param: 'inputGain', type: FET, min: -12, max: 24, step: 0.5, reset: 0, from: 3 },
    { name: 'Output', param: 'outputGain', type: FET, min: -24, max: 24, step: 0.5, reset: 0, from: 2 },
    { name: 'Xfmr', param: 'xfmrDrive', type: FET, min: 0, max: 3, step: 0.01, reset: 1.2, from: 1 },
    { name: 'Odd', param: 'jfetK3', type: FET, min: 0, max: 0.5, step: 0.01, reset: 0.15, from: 0.2 },
    { name: 'Even', param: 'xfmrK2', type: FET, min: 0, max: 0.3, step: 0.01, reset: 0, from: 0.1 },
].map((row) => ({ drag: 30, linked: row.param === 'vcaType' ? ['vcaCharacter'] : [], ...row }));

beforeEach(async () => {
    updateDeviceParam.mockClear();
    await openGlutenProject();
});

afterEach(() => {
    cleanup();
    closeGlutenProject();
});

describe('the Advanced keys', () => {
    it.each([
        ['1×', 'oversampling', FET, 2, 1],
        ['2×', 'oversampling', FET, 1, 2],
        ['4×', 'oversampling', DIODE, 1, 4],
        ['Feedback', 'feedForward', VCA, 1, 0],
        ['Feed forward', 'feedForward', VCA, 0, 1],
        ['Compress', 'limitMode', OPTO, 1, 0],
        ['Limit', 'limitMode', OPTO, 0, 1],
        ['All buttons', 'allButtons', FET, 0, 1],
        ['Recovery 1', 'recovery', DIODE, 3, 1],
        ['Recovery 2', 'recovery', DIODE, 3, 2],
        ['Recovery 3', 'recovery', DIODE, 1, 3],
        ['Recovery 4', 'recovery', DIODE, 3, 4],
        ['Recovery 5', 'recovery', DIODE, 3, 5],
    ])('%s writes %s as one undo step', async (name, param, topology, from, to) => {
        renderAdvanced({ topology, [param]: from });

        fireEvent.click(key(name));

        await waitFor(() => expect(savedGlutenValue(param)).toBe(to));
        expect(updateDeviceParam).toHaveBeenLastCalledWith('track', 'a', param, to);
        expect(key(name)).toHaveAttribute('aria-pressed', 'true');
        expect(undoStepCount()).toBe(1);

        await act(() => undo());

        expect(savedGlutenValue(param)).toBe(from);
    });

    it('shows a Recovery position as its number and keeps its whole name', () => {
        renderAdvanced({ topology: DIODE });

        const third = key('Recovery 3');

        expect(within(third).getByText('3')).toHaveAttribute('aria-hidden', 'true');
        expect(within(third).getByText('Recovery 3')).toHaveClass('sr-only');
    });
});

describe('the Advanced knobs', () => {
    it('print Color to the thousandth and VCA type as a whole number', () => {
        renderAdvanced({ topology: VCA, vcaCharacter: 0.003, vcaType: 2 });

        expect(within(knob('Color').parentElement ?? document.body).getByText('0.003')).toBeInTheDocument();
        expect(within(knob('VCA type').parentElement ?? document.body).getByText('2')).toBeInTheDocument();
    });

    it('say Color as it is printed', () => {
        renderAdvanced({ topology: VCA, vcaCharacter: 0.01 });

        expect(knob('Color')).toHaveAttribute('aria-valuetext', '0.010');
    });

    it('move VCA type a whole step on a fine key press', async () => {
        renderAdvanced({ topology: VCA, vcaType: 1 });

        const vcaType = knob('VCA type');
        fireEvent.keyDown(vcaType, { key: 'ArrowUp', shiftKey: true });
        fireEvent.keyUp(vcaType, { key: 'ArrowUp', shiftKey: true });

        await waitFor(() => expect(savedGlutenValue('vcaType')).toBe(2));
        expect(undoStepCount()).toBe(1);
    });

    it.each(KNOBS)('lets $name be heard while dragged and saves it once on release', async (row) => {
        renderAdvanced({ topology: row.type, [row.param]: row.from });
        const control = knob(row.name);
        updateDeviceParam.mockClear();

        dragUp(control, row.drag);
        const dragged = reading(control);

        expect(dragged).toBeGreaterThan(row.from);
        await waitFor(() =>
            expect(updateDeviceParam.mock.calls.findLast(([, , param]) => param === row.param)).toEqual([
                'track',
                'a',
                row.param,
                dragged,
            ])
        );
        const written = updateDeviceParam.mock.calls.map(([track, device, param]) => `${track}/${device}/${param}`);
        expect(new Set(written)).toEqual(new Set([row.param, ...row.linked].map((param) => `track/a/${param}`)));
        const linkedWrites = row.linked.map((linked) =>
            updateDeviceParam.mock.calls.findLast(([, , param]) => param === linked)
        );
        expect(linkedWrites).toEqual(row.linked.map((linked) => ['track', 'a', linked, VCA_TYPE_COLORS[dragged]]));
        expect(savedGlutenValue(row.param)).toBe(row.from);
        expect(undoStepCount()).toBe(0);

        fireEvent.pointerUp(control, { pointerId: 1 });

        await waitFor(() => expect(savedGlutenValue(row.param)).toBe(dragged));
        expect(undoStepCount()).toBe(1);

        await act(() => undo());

        expect(savedGlutenValue(row.param)).toBe(row.from);
    });

    it.each(KNOBS)('runs $name from $min to $max in steps of $step, and resets it to $reset', (row) => {
        renderAdvanced({ topology: row.type, [row.param]: row.from });
        const control = knob(row.name);

        expect(control).toHaveAttribute('aria-valuemin', String(row.min));
        expect(control).toHaveAttribute('aria-valuemax', String(row.max));

        fireEvent.keyDown(control, { key: 'ArrowUp' });
        fireEvent.keyUp(control, { key: 'ArrowUp' });

        expect(reading(control)).toBeCloseTo(row.from + row.step, 6);

        fireEvent.doubleClick(control);

        expect(reading(control)).toBe(row.reset);
    });
});

describe('a control no stage hears', () => {
    it.each([
        ['VCA', VCA, "Oversampling isn't built for VCA yet. Choose FET or Diode to use it."],
        [
            'Opto',
            OPTO,
            'Oversampling has no use on Opto, which has no saturation stage. Choose FET or Diode to use it.',
        ],
    ])('keeps oversampling focusable on %s, says why and writes nothing', async (_type, topology, reason) => {
        renderAdvanced({ topology });
        updateDeviceParam.mockClear();

        for (const name of ['1×', '2×', '4×']) {
            expect(key(name)).toHaveAttribute('aria-disabled', 'true');
            expect(key(name)).toHaveAccessibleDescription(reason);
            expect(key(name)).not.toHaveAttribute('title');
            key(name).focus();
            expect(key(name)).toHaveFocus();
            fireEvent.click(key(name));
        }

        await expectOnlyALaterWrite();
        expect(savedGlutenValue('oversampling')).toBeUndefined();
    });

    it.each([
        ['VCA', OPTO, VCA, ['Feedback', 'Feed forward'], ['Color', 'VCA type']],
        ['Opto', VCA, OPTO, ['Compress', 'Limit'], []],
        ['FET', VCA, FET, ['All buttons'], ['Input', 'Output', 'Xfmr', 'Odd', 'Even']],
        ['Diode', VCA, DIODE, ['Recovery 1', 'Recovery 5'], []],
    ])(
        'dims the %s stage while it is not running, says why and writes nothing',
        async (label, topology, blendTopology, keys, knobs) => {
            renderAdvanced({ topology, blendTopology, blendAmount: 0 });
            updateDeviceParam.mockClear();
            const reason = new RegExp(
                `is for the second stage's ${label}, which is off\\. Choose ${label} under Then into to use this\\.$`,
                'u'
            );

            for (const name of keys) {
                expect(key(name)).toHaveAttribute('aria-disabled', 'true');
                expect(key(name)).toHaveAccessibleDescription(reason);
                fireEvent.click(key(name));
            }
            for (const name of knobs) {
                expect(knob(name)).toHaveAttribute('aria-disabled', 'true');
                expect(knob(name)).toHaveAccessibleDescription(reason);
                tryEveryGesture(knob(name));
            }

            await expectOnlyALaterWrite();
        }
    );
});

// jsdom applies no stylesheet, so the classes are what say which parts fade.
describe('printed words beside refused keys', () => {
    it.each([
        ['Oversampling', { topology: VCA }, 'Oversampling', '1×'],
        ['the release times', { topology: VCA, blendTopology: DIODE, blendAmount: 0 }, /^Fixed/u, 'Recovery 1'],
        ['Recovery', { topology: VCA, blendTopology: DIODE, blendAmount: 0 }, 'Recovery', 'Recovery 1'],
    ])('keep %s readable', (_words, patch, text, keyName) => {
        renderAdvanced(patch);

        expect(key(keyName)).toHaveAttribute('aria-disabled', 'true');
        expect(key(keyName)).toHaveClass('aria-disabled:opacity-45');
        const words = screen.getByText(text, { selector: 'p, span:not(.sr-only)' });
        expect(words).not.toHaveClass('opacity-45');
        expect(words.closest('.opacity-45')).toBeNull();
        // The keys fade by `aria-disabled`, so words inside such a control would fade with it.
        expect(words.closest('[aria-disabled="true"]')).toBeNull();
    });

    it('print Recovery once before its keys', () => {
        renderAdvanced({ topology: DIODE });

        expect(screen.getByText('Recovery', { selector: 'span' })).toHaveAttribute('aria-hidden', 'true');
    });
});

describe('the Character stages', () => {
    /** A headed stage takes its name from the heading, and a lone one carries its own. */
    function stageNames(): (string | null)[] {
        return within(character())
            .getAllByRole('group')
            .map((group) => {
                const heading = document.getElementById(group.getAttribute('aria-labelledby') ?? '');
                return heading?.textContent ?? group.getAttribute('aria-label');
            })
            .filter((name) => name !== null && /^(?:Primary|Stage two|VCA$|Opto$|FET$|Diode$)/u.test(name));
    }

    it('stand the first type first, each under its heading', () => {
        renderAdvanced({ topology: FET, blendTopology: VCA, blendAmount: 0.5 });

        expect(stageNames()).toEqual(['Primary — FET', 'Stage two — VCA']);
        expect(within(character()).getByText('Primary — FET')).toBeVisible();
        expect(within(character()).getByText('Stage two — VCA')).toBeVisible();
    });

    it('name a headed stage by its heading alone', () => {
        renderAdvanced({ topology: FET, blendTopology: VCA, blendAmount: 0.5 });

        const group = within(character()).getByRole('group', { name: 'Primary — FET' });

        expect(group).not.toHaveAttribute('aria-label');
        expect(group).toHaveAttribute('aria-labelledby', within(character()).getByText('Primary — FET').id);
    });

    it('stand alone without a heading when both name one type', () => {
        renderAdvanced({ topology: OPTO, blendTopology: OPTO });

        expect(stageNames()).toEqual(['Opto']);
        expect(screen.queryByText(/Primary|Stage two/u)).toBeNull();
    });

    it('stay mounted as the second stage is switched on and off', async () => {
        renderAdvanced({ topology: VCA, blendTopology: DIODE, blendAmount: 0 });
        const region = character();
        const color = knob('Color');
        const recovery = key('Recovery 3');
        const menu = screen.getByRole('combobox', { name: 'Then into' });
        expect(recovery).toHaveAttribute('aria-disabled', 'true');

        fireEvent.change(menu, { target: { value: 'diode' } });

        await waitFor(() => expect(key('Recovery 3')).not.toHaveAttribute('aria-disabled'));
        expect(character()).toBe(region);
        expect(knob('Color')).toBe(color);
        expect(key('Recovery 3')).toBe(recovery);

        fireEvent.change(menu, { target: { value: '' } });

        await waitFor(() => expect(key('Recovery 3')).toHaveAttribute('aria-disabled', 'true'));
        expect(character()).toBe(region);
        expect(knob('Color')).toBe(color);
        expect(key('Recovery 3')).toBe(recovery);
    });
});

describe('the Diode sentence', () => {
    it('states the release times the engine maps positions 1 to 5 to', () => {
        const repoRoot = resolve(fileURLToPath(import.meta.url), '../../../../../../../');
        const source = readFileSync(join(repoRoot, 'crates/daw-dsp/src/gluten/diode.rs'), 'utf8');
        const arms = /let release_ms = match self\.recovery \{([\s\S]*?)\};/u.exec(source)?.[1] ?? '';
        const engineTimes = Array.from(arms.matchAll(/^\s*\d+\s*=>\s*(\d+)(?:\.\d+)?,/gmu), (arm) => arm[1]);
        expect(engineTimes).toHaveLength(5);

        renderAdvanced({ topology: DIODE });

        const sentence = `Fixed release times: ${engineTimes.slice(0, 4).join(', ')} and ${String(engineTimes[4])} ms.`;
        expect(screen.getByText(sentence)).toBeVisible();
    });
});
