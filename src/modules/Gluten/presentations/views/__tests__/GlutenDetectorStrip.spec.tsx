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

/** No type dims Thrust today, so a case that needs it dimmed asks the gate for it here. */
const dimmed = vi.hoisted(() => ({ thrust: null as string | null }));

vi.mock('../../helpers/glutenPanelGates', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../helpers/glutenPanelGates')>();
    const gateFor: typeof original.gateFor = (patch, paramKey, controlLabel) => {
        if (paramKey === 'thrust' && dimmed.thrust !== null) {
            return { isInert: true, kind: 'unbuilt', explanation: dimmed.thrust, remedy: null };
        }
        return original.gateFor(patch, paramKey, controlLabel);
    };
    return { ...original, gateFor };
});

function renderDetector(parameterValues: Record<string, number> = {}): void {
    addGlutenDevice(parameterValues);
    render(<GlutenPanel deviceId="a" />, { wrapper: TooltipProvider });
    fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: 'Detector' }));
}

function keyIn(group: string, name: string): HTMLElement {
    return within(screen.getByRole('group', { name: group })).getByRole('button', { name });
}

beforeEach(async () => {
    dimmed.thrust = null;
    updateDeviceParam.mockClear();
    await openGlutenProject();
});

afterEach(() => {
    cleanup();
    closeGlutenProject();
});

describe('the Detector keys', () => {
    it.each([
        ['Detection', 'PEAK', 'detection', 0, 1],
        ['Detection', 'RMS', 'detection', 1, 0],
        ['Thrust', 'Thrust off', 'thrust', 1, 0],
        ['Thrust', 'Thrust med', 'thrust', 0, 1],
        ['Thrust', 'Thrust loud', 'thrust', 0, 2],
    ] as const)('in %s, %s writes %s from %i to %i as one undo step', async (group, name, param, from, to) => {
        renderDetector({ [param]: from });
        expect(keyIn(group, name)).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(keyIn(group, name));

        await waitFor(() => expect(savedGlutenValue(param)).toBe(to));
        expect(updateDeviceParam).toHaveBeenLastCalledWith('track', 'a', param, to);
        expect(keyIn(group, name)).toHaveAttribute('aria-pressed', 'true');
        expect(undoStepCount()).toBe(1);

        await act(() => undo());

        expect(savedGlutenValue(param)).toBe(from);
        expect(keyIn(group, name)).toHaveAttribute('aria-pressed', 'false');
    });

    it('stand in the tab panel, above the level history', () => {
        renderDetector();
        const panel = screen.getByRole('tabpanel', { name: 'Detector' });
        const thrust = within(panel).getByRole('group', { name: 'Thrust' });

        expect(thrust.compareDocumentPosition(within(panel).getByRole('img', { name: /^Level before/u }))).toBe(
            Node.DOCUMENT_POSITION_FOLLOWING
        );
        expect(screen.queryByRole('region', { name: 'Detector lens' })).toBeNull();
    });

    // jsdom applies no stylesheet, so the classes are what say which words are shown.
    it('prints Thrust once before its keys, which keep it in their names', () => {
        renderDetector();

        expect(screen.getByText('Thrust', { selector: '[aria-hidden="true"]' })).not.toHaveClass('sr-only');
        for (const level of ['off', 'med', 'loud']) {
            const control = keyIn('Thrust', `Thrust ${level}`);
            expect(within(control).getByText('Thrust')).toHaveClass('sr-only');
            expect(within(control).getByText(level)).toHaveClass('capitalize');
        }
    });

    it('keeps a dimmed Thrust focusable, says why and writes nothing', async () => {
        dimmed.thrust = 'Thrust has no use here.';
        renderDetector();
        updateDeviceParam.mockClear();

        for (const name of ['Thrust off', 'Thrust med', 'Thrust loud']) {
            const control = keyIn('Thrust', name);
            expect(control).toHaveAttribute('aria-disabled', 'true');
            expect(control).toHaveAccessibleDescription('Thrust has no use here.');
            expect(control).not.toHaveAttribute('title');
            control.focus();
            expect(control).toHaveFocus();
            fireEvent.click(control);
        }

        // The saved value is written later than these checks run; the keys' own state changes at once.
        for (const [name, pressed] of [
            ['Thrust off', 'true'],
            ['Thrust med', 'false'],
            ['Thrust loud', 'false'],
        ] as const) {
            expect(keyIn('Thrust', name)).toHaveAttribute('aria-pressed', pressed);
        }
        expect(await screen.findByRole('tooltip')).toHaveTextContent('Thrust has no use here.');
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(savedGlutenValue('thrust')).toBeUndefined();
        expect(undoStepCount()).toBe(0);
        expect(keyIn('Detection', 'PEAK')).not.toHaveAttribute('aria-disabled');
    });
});
