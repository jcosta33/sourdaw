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

/** No patch dims a key of this strip today, so the case that needs one asks the gate for it here. */
const dimmedKey = vi.hoisted(() => ({ reason: null as string | null }));

vi.mock('../../helpers/glutenPanelGates', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../helpers/glutenPanelGates')>();
    const gateFor: typeof original.gateFor = (patch, paramKey, controlLabel) => {
        if (paramKey === 'scHpfEnabled' && dimmedKey.reason !== null) {
            return { isInert: true, kind: 'unbuilt', explanation: dimmedKey.reason, remedy: null };
        }
        return original.gateFor(patch, paramKey, controlLabel);
    };
    return { ...original, gateFor };
});

/** Away from every default, so that a reset has something to change, with every filter on and the bell raised. */
const START = {
    scHpfFreq: 120,
    scLpfFreq: 8000,
    scLpfEnabled: 1,
    scEqEnabled: 1,
    scEqFreq: 500,
    scEqGain: 3,
    scEqQ: 2,
};

/** The engine's number for dual mono. */
const DUAL_MONO = 3;

function renderSidechain(parameterValues: Record<string, number> = {}): void {
    addGlutenDevice({ ...START, ...parameterValues });
    render(<GlutenPanel deviceId="a" />, { wrapper: TooltipProvider });
    fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: 'Sidechain' }));
}

function group(name: string): HTMLElement {
    return screen.getByRole('group', { name });
}

function knob(name: string): HTMLElement {
    return screen.getByRole('slider', { name });
}

function key(name: string): HTMLElement {
    return screen.getByRole('button', { name });
}

function reading(element: HTMLElement): number {
    return Number(element.getAttribute('aria-valuenow'));
}

/** Drags a knob up by `pixels` and leaves the pointer down. */
function dragUp(element: HTMLElement, pixels: number): void {
    fireEvent.pointerDown(element, { button: 0, pointerId: 1, clientY: 300 });
    fireEvent.pointerMove(element, { pointerId: 1, clientY: 300 - pixels });
}

const KNOBS = [
    { name: 'SC HPF', param: 'scHpfFreq', min: 20, max: 500, step: 1, reset: 80 },
    { name: 'SC LPF', param: 'scLpfFreq', min: 1000, max: 20_000, step: 100, reset: 20_000 },
    { name: 'SC EQ', param: 'scEqFreq', min: 20, max: 20_000, step: 10, reset: 1000 },
    { name: 'EQ Gain', param: 'scEqGain', min: -18, max: 18, step: 0.5, reset: 0 },
    { name: 'EQ Q', param: 'scEqQ', min: 0.1, max: 10, step: 0.1, reset: 1 },
] as const;

beforeEach(async () => {
    dimmedKey.reason = null;
    updateDeviceParam.mockClear();
    await openGlutenProject();
});

afterEach(() => {
    cleanup();
    closeGlutenProject();
});

describe('the Sidechain strip', () => {
    it('groups each key with its knobs', () => {
        renderSidechain();

        for (const [name, keyName, knobNames] of [
            ['High-pass', 'HPF', ['SC HPF']],
            ['Low-pass', 'LPF', ['SC LPF']],
            ['Sidechain EQ', 'SC EQ', ['SC EQ', 'EQ Gain', 'EQ Q']],
            ['Source', 'Ext SC', []],
        ] as const) {
            const scope = within(group(name));
            expect(scope.getByRole('button', { name: keyName })).toBeVisible();
            expect(scope.queryAllByRole('slider').map((entry) => entry.getAttribute('aria-label'))).toEqual(knobNames);
        }
        expect(screen.getByRole('tabpanel', { name: 'Sidechain' })).toContainElement(group('Source'));
    });

    it.each([
        ['HPF', 'scHpfEnabled', 1],
        ['LPF', 'scLpfEnabled', 0],
        ['SC EQ', 'scEqEnabled', 0],
        ['Ext SC', 'extSidechain', 0],
    ] as const)('switches %s, saved in %s, from %i as one undo step', async (name, param, from) => {
        renderSidechain({ [param]: from });
        expect(key(name)).toHaveAttribute('aria-pressed', String(from === 1));

        fireEvent.click(key(name));

        await waitFor(() => expect(savedGlutenValue(param)).toBe(1 - from));
        expect(updateDeviceParam).toHaveBeenLastCalledWith('track', 'a', param, 1 - from);
        expect(key(name)).toHaveAttribute('aria-pressed', String(from === 0));
        expect(undoStepCount()).toBe(1);

        await act(() => undo());

        expect(savedGlutenValue(param)).toBe(from);
    });

    it.each(KNOBS)('lets $name be heard while dragged and saves it once on release', async ({ name, param }) => {
        renderSidechain();
        const control = knob(name);
        updateDeviceParam.mockClear();

        dragUp(control, 30);
        const dragged = reading(control);

        expect(dragged).toBeGreaterThan(START[param]);
        await waitFor(() => expect(updateDeviceParam).toHaveBeenLastCalledWith('track', 'a', param, dragged));
        expect(savedGlutenValue(param)).toBe(START[param]);
        expect(undoStepCount()).toBe(0);

        fireEvent.pointerUp(control, { pointerId: 1 });

        await waitFor(() => expect(savedGlutenValue(param)).toBe(dragged));
        expect(undoStepCount()).toBe(1);

        await act(() => undo());

        expect(savedGlutenValue(param)).toBe(START[param]);
        expect(reading(control)).toBe(START[param]);
    });

    it.each(KNOBS)('runs $name from $min to $max in steps of $step, and resets it to $reset', (row) => {
        renderSidechain();
        const control = knob(row.name);

        expect(control).toHaveAttribute('aria-valuemin', String(row.min));
        expect(control).toHaveAttribute('aria-valuemax', String(row.max));

        fireEvent.keyDown(control, { key: 'ArrowUp' });

        expect(reading(control)).toBeCloseTo(START[row.param] + row.step, 6);

        fireEvent.doubleClick(control);

        expect(reading(control)).toBe(row.reset);
    });

    // A fifth of each knob's travel. A straight travel would put these at 216 Hz, 11.8 kHz and 4.5 kHz.
    it.each([
        ['SC HPF', 220, 236],
        ['SC LPF', 14_000, 15_200],
        ['SC EQ', 1900, 2100],
    ])('turns %s by ratio rather than by amount', (name, low, high) => {
        renderSidechain();

        dragUp(knob(name), 30);

        expect(reading(knob(name))).toBeGreaterThan(low);
        expect(reading(knob(name))).toBeLessThan(high);
    });

    // The printed value rounds to 100 Hz from 1 kHz, which SC EQ steps through by 10 Hz.
    it.each([['SC EQ', 'scEqFreq', 1000, ['1.01 kHz', '1.02 kHz']]])(
        'says every key step of %s',
        (name, param, from, announcements) => {
            renderSidechain({ [param]: from });

            const said = announcements.map(() => {
                fireEvent.keyDown(knob(name), { key: 'ArrowUp' });
                return knob(name).getAttribute('aria-valuetext');
            });

            expect(said).toEqual(announcements);
        }
    );

    it('says why the bell has no frequency or width at 0 dB, and writes nothing to them', async () => {
        renderSidechain({ scEqGain: 0 });
        updateDeviceParam.mockClear();

        for (const name of ['SC EQ', 'EQ Q']) {
            const control = knob(name);
            expect(control).toHaveAttribute('aria-disabled', 'true');
            expect(control).toHaveAccessibleDescription(
                `${name} has nothing to shape while EQ Gain is 0 dB. Set EQ Gain first.`
            );
            expect(control).not.toHaveAttribute('title');
            control.focus();
            expect(control).toHaveFocus();
            fireEvent.click(control);
            dragUp(control, 30);
            fireEvent.pointerUp(control, { pointerId: 1 });
            fireEvent.keyDown(control, { key: 'ArrowUp' });
            fireEvent.keyDown(control, { key: 'End' });
            fireEvent.doubleClick(control);
        }

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Set EQ Gain first.');
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(savedGlutenValue('scEqFreq')).toBe(START.scEqFreq);
        expect(savedGlutenValue('scEqQ')).toBe(START.scEqQ);
        expect(undoStepCount()).toBe(0);
        for (const name of ['SC HPF', 'SC LPF', 'EQ Gain']) {
            expect(knob(name)).not.toHaveAttribute('aria-disabled');
        }
    });

    it.each([
        ['SC HPF', 'scHpfFreq', 'HPF', 'scHpfEnabled', 'The high-pass is off', 'Turn on HPF to use it.'],
        ['SC LPF', 'scLpfFreq', 'LPF', 'scLpfEnabled', 'The low-pass is off', 'Turn on LPF to use it.'],
        ['SC EQ', 'scEqFreq', 'SC EQ', 'scEqEnabled', 'The sidechain EQ is off', 'Turn on SC EQ to use it.'],
        ['EQ Gain', 'scEqGain', 'SC EQ', 'scEqEnabled', 'The sidechain EQ is off', 'Turn on SC EQ to use it.'],
        ['EQ Q', 'scEqQ', 'SC EQ', 'scEqEnabled', 'The sidechain EQ is off', 'Turn on SC EQ to use it.'],
    ] as const)(
        'keeps %s focusable and unwritten while its filter is off, until its key turns the filter on',
        async (name, param, keyName, switchParam, cause, remedy) => {
            renderSidechain({ [switchParam]: 0 });
            updateDeviceParam.mockClear();
            const control = knob(name);

            expect(control).toHaveAttribute('aria-disabled', 'true');
            expect(control).toHaveAccessibleDescription(`${cause}, so ${name} does nothing. ${remedy}`);
            control.focus();
            expect(control).toHaveFocus();
            fireEvent.click(control);
            dragUp(control, 30);
            fireEvent.pointerUp(control, { pointerId: 1 });
            fireEvent.keyDown(control, { key: 'ArrowUp' });
            fireEvent.keyDown(control, { key: 'End' });
            fireEvent.doubleClick(control);

            expect(reading(control)).toBe(START[param]);
            expect(updateDeviceParam).not.toHaveBeenCalled();
            expect(savedGlutenValue(param)).toBe(START[param]);
            expect(undoStepCount()).toBe(0);

            fireEvent.click(key(keyName));

            await waitFor(() => expect(savedGlutenValue(switchParam)).toBe(1));
            expect(knob(name)).not.toHaveAttribute('aria-disabled');
            fireEvent.keyDown(knob(name), { key: 'ArrowUp' });
            await waitFor(() => expect(savedGlutenValue(param)).toBeGreaterThan(START[param]));
        }
    );

    it('keeps a dimmed key focusable, says why and writes nothing', () => {
        dimmedKey.reason = 'HPF has no use here.';
        renderSidechain();
        updateDeviceParam.mockClear();

        expect(key('HPF')).toHaveAttribute('aria-disabled', 'true');
        expect(key('HPF')).toHaveAccessibleDescription('HPF has no use here.');
        key('HPF').focus();
        expect(key('HPF')).toHaveFocus();
        fireEvent.click(key('HPF'));

        // The saved value is written later than these checks run; the key's own state changes at once.
        expect(key('HPF')).toHaveAttribute('aria-pressed', 'true');
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(savedGlutenValue('scHpfEnabled')).toBeUndefined();
        expect(undoStepCount()).toBe(0);
    });

    it.each([
        ['stereo', 0, 0.65, '65%'],
        ['dual mono', DUAL_MONO, 0.65, '0%'],
    ])('reads the Link the engine runs in %s', (_mode, stereoMode, stereoLink, shown) => {
        renderSidechain({ stereoMode, stereoLink });

        const source = within(group('Source'));

        expect(source.getByText('Link')).toBeVisible();
        expect(source.getByText('Link').nextElementSibling).toHaveTextContent(new RegExp(`^${shown}$`, 'u'));
        expect(source.queryByRole('slider')).toBeNull();
    });
});
