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

/** The engine's numbers for the stereo modes. */
const STEREO = 0;
const MID = 1;
const SIDE = 2;
const DUAL_MONO = 3;

function renderRouting(parameterValues: Record<string, number> = {}): void {
    addGlutenDevice(parameterValues);
    render(<GlutenPanel deviceId="a" />, { wrapper: TooltipProvider });
    fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: 'Routing' }));
}

function modeKey(name: string): HTMLElement {
    return within(screen.getByRole('group', { name: 'Stereo mode' })).getByRole('button', { name });
}

function link(): HTMLElement {
    return screen.getByRole('slider', { name: 'Link' });
}

function dragUp(element: HTMLElement, pixels: number): void {
    fireEvent.pointerDown(element, { button: 0, pointerId: 1, clientY: 300 });
    fireEvent.pointerMove(element, { pointerId: 1, clientY: 300 - pixels });
}

beforeEach(async () => {
    updateDeviceParam.mockClear();
    await openGlutenProject();
});

afterEach(() => {
    cleanup();
    closeGlutenProject();
});

describe('the Routing strip', () => {
    it.each([
        ['stereo', MID, STEREO],
        ['mid', STEREO, MID],
        ['side', STEREO, SIDE],
        ['Dual mono', STEREO, DUAL_MONO],
    ])('%s writes the stereo mode from %i to %i as one undo step', async (name, from, to) => {
        renderRouting({ stereoMode: from });
        expect(modeKey(name)).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(modeKey(name));

        await waitFor(() => expect(savedGlutenValue('stereoMode')).toBe(to));
        expect(updateDeviceParam).toHaveBeenLastCalledWith('track', 'a', 'stereoMode', to);
        expect(modeKey(name)).toHaveAttribute('aria-pressed', 'true');
        expect(undoStepCount()).toBe(1);

        await act(() => undo());

        expect(savedGlutenValue('stereoMode')).toBe(from);
    });

    it('stands Link in the tab panel above the level history, beside the mode', () => {
        renderRouting();
        const panel = screen.getByRole('tabpanel', { name: 'Routing' });

        expect(panel).toContainElement(link());
        expect(link().compareDocumentPosition(screen.getByRole('img', { name: /^Level before/u }))).toBe(
            Node.DOCUMENT_POSITION_FOLLOWING
        );
        expect(screen.queryByRole('region', { name: 'Stereo routing' })).toBeNull();
    });

    it('runs Link from 0 to 1 in steps of 0.01, and resets it to 1', () => {
        renderRouting({ stereoLink: 0.4 });

        expect(link()).toHaveAttribute('aria-valuemin', '0');
        expect(link()).toHaveAttribute('aria-valuemax', '1');
        expect(link()).toHaveAttribute('aria-valuetext', '40%');

        fireEvent.keyDown(link(), { key: 'ArrowUp' });

        expect(Number(link().getAttribute('aria-valuenow'))).toBeCloseTo(0.41, 6);

        fireEvent.doubleClick(link());

        expect(link()).toHaveAttribute('aria-valuenow', '1');
    });

    it('lets Link be heard while dragged and saves it once on release', async () => {
        renderRouting({ stereoLink: 0.4 });
        updateDeviceParam.mockClear();

        dragUp(link(), 30);
        const dragged = Number(link().getAttribute('aria-valuenow'));

        expect(dragged).toBeGreaterThan(0.4);
        await waitFor(() => expect(updateDeviceParam).toHaveBeenLastCalledWith('track', 'a', 'stereoLink', dragged));
        expect(savedGlutenValue('stereoLink')).toBe(0.4);
        expect(undoStepCount()).toBe(0);

        fireEvent.pointerUp(link(), { pointerId: 1 });

        await waitFor(() => expect(savedGlutenValue('stereoLink')).toBe(dragged));
        expect(undoStepCount()).toBe(1);

        await act(() => undo());

        expect(savedGlutenValue('stereoLink')).toBe(0.4);
    });

    it('says why Link does nothing in dual mono, and writes nothing to it', async () => {
        renderRouting({ stereoMode: DUAL_MONO, stereoLink: 0.4 });
        updateDeviceParam.mockClear();

        expect(link()).toHaveAttribute('aria-disabled', 'true');
        expect(link()).toHaveAccessibleDescription(
            'Dual mono keeps the two sides apart, so Link does nothing. Choose Stereo, Mid or Side to use Link.'
        );
        expect(link()).not.toHaveAttribute('title');
        link().focus();
        expect(link()).toHaveFocus();
        fireEvent.click(link());
        dragUp(link(), 30);
        fireEvent.pointerUp(link(), { pointerId: 1 });
        fireEvent.keyDown(link(), { key: 'ArrowUp' });
        fireEvent.keyDown(link(), { key: 'End' });
        fireEvent.doubleClick(link());

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Choose Stereo, Mid or Side to use Link.');

        // Writes reach the project a moment after the gesture, so wait for a later, live one: it must be all there is.
        // The engine may hear its saved value again once the write settles.
        fireEvent.click(modeKey('mid'));

        await waitFor(() => expect(savedGlutenValue('stereoMode')).toBe(MID));
        const writes = updateDeviceParam.mock.calls;
        expect(updateDeviceParam).toHaveBeenCalledWith('track', 'a', 'stereoMode', MID);
        expect(writes).toEqual(writes.map(() => ['track', 'a', 'stereoMode', MID]));
        expect(writes.length).toBeLessThanOrEqual(2);
        expect(savedGlutenValue('stereoLink')).toBe(0.4);
        expect(undoStepCount()).toBe(1);
    });
});
