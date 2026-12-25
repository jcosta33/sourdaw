import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore, type Track } from '#/modules/Arrangement/stores';

import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    toasterStore,
    type ToasterState,
} from '../../../stores/toasterStore';
import { ToasterPanel } from '../ToasterPanel';

const patternPickerRendered = vi.hoisted(() => vi.fn());

// The real picker, counted: it stands for the sequence column's tools.
vi.mock('../toaster/patternPicker', async (importOriginal) => {
    const original = await importOriginal<typeof import('../toaster/patternPicker')>();
    return {
        PatternPicker: (props: Parameters<typeof original.PatternPicker>[0]) => {
            patternPickerRendered();
            return <original.PatternPicker {...props} />;
        },
    };
});

const DEVICE_ID = 'toaster-playhead-1';

function writeRecord(changes: Partial<ToasterState>): void {
    const instances = toasterStore.value ?? {};
    const record = instances[DEVICE_ID];
    if (!record) {
        throw new Error('The device must be registered');
    }
    toasterStore.set({ ...instances, [DEVICE_ID]: { ...record, ...changes } });
}

function track(id: string, parentId: string | null, devices: Track['devices']): Track {
    return {
        id,
        name: id,
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#00ff88',
        clips: [],
        devices,
        midiFx: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationLanes: [],
    };
}

describe('Toaster panel while a pattern plays', () => {
    beforeEach(() => {
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    afterEach(() => {
        cleanup();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('moves the playhead in the grid, the ruler and the Step readout', () => {
        registerToasterDevice(DEVICE_ID);
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        fireEvent.click(screen.getByRole('tab', { name: 'Pattern' }));
        act(() => writeRecord({ isPlaying: true, currentStep: 0 }));

        act(() => writeRecord({ currentStep: 3 }));

        expect(screen.getByTestId('toaster-step-0-3')).toHaveAttribute('data-current', 'true');
        expect(screen.getByTestId('toaster-step-0-0')).not.toHaveAttribute('data-current');
        expect(screen.getByTestId('toaster-ruler-step-3')).toHaveAttribute('aria-current', 'step');
        expect(screen.getByTestId('toaster-ruler-step-0')).not.toHaveAttribute('aria-current');
        expect(screen.getByTestId('toaster-step-readout')).toHaveTextContent(/^Step4$/);
    });

    it.each([20, -1])('reads a dash for the step, and marks none, when the playhead is at %i', (currentStep) => {
        registerToasterDevice(DEVICE_ID);
        render(<ToasterPanel deviceId={DEVICE_ID} />);

        act(() => writeRecord({ isPlaying: true, currentStep }));

        expect(screen.getByTestId('toaster-step-readout')).toHaveTextContent(/^Step—$/);
        expect(document.querySelectorAll('[data-current="true"]')).toHaveLength(0);
        expect(document.querySelectorAll('[aria-current="step"]')).toHaveLength(0);
    });

    it('renders the readout and the grid again on a playing step, and not the tools beside them', () => {
        registerToasterDevice(DEVICE_ID);
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        act(() => writeRecord({ isPlaying: true, currentStep: 0 }));
        patternPickerRendered.mockClear();

        act(() => writeRecord({ currentStep: 3 }));

        expect(screen.getByTestId('toaster-step-readout')).toHaveTextContent(/^Step4$/);
        expect(screen.getByTestId('toaster-step-0-3')).toHaveAttribute('data-current', 'true');
        expect(patternPickerRendered).not.toHaveBeenCalled();
    });

    it("snaps back to the selected child track's pad while playing", () => {
        trackStore.set({
            tracks: [
                track('parent', null, [
                    { id: DEVICE_ID, name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
                ]),
                track('pad-track-0', 'parent', []),
            ],
            selectedTrackId: 'pad-track-0',
            ghostClips: [],
        });
        registerToasterDevice(DEVICE_ID);
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        act(() => writeRecord({ isPlaying: true, currentStep: 0 }));
        act(() => writeRecord({ currentStep: 1 }));

        fireEvent.click(screen.getByTestId('toaster-pad-2'));

        expect(toasterStore.value?.[DEVICE_ID]?.selectedPadIndex).toBe(0);
        expect(screen.getByTestId('toaster-pad-0')).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByTestId('toaster-pad-2')).toHaveAttribute('aria-pressed', 'false');
    });
});
