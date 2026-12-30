import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';
import { trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import { setTrackGain, setTrackPan } from '#/modules/AudioEngine/useCases';
import { recordAutomationValue, setAutomationRecordingDependencies } from '#/modules/Automation/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { TrackLevelSection } from '../TrackLevelSection';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setTrackGain: vi.fn(),
    setTrackPan: vi.fn(),
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    return { ...actual, recordAutomationValue: vi.fn(actual.recordAutomationValue) };
});

vi.mock('#/modules/ControlSurface/presentations/views', () => ({
    MidiLearnButton: () => <button type="button">Learn</button>,
}));

const CONTROLS = [
    { name: 'volume', engine: setTrackGain, dragged: 1, recorded: 1, saved: 0.75 },
    { name: 'pan', engine: setTrackPan, dragged: 20, recorded: 0.4, saved: 10 },
];

/**
 * Drags one level control and has the pointer taken away. Each test names its own track, because a
 * latch pass outlives the test that opened it.
 */
function interruptDrag(trackId: string, automationMode: 'latch' | 'touch', control: string): void {
    const track = normalizeTrack({ id: trackId, name: 'Ride', kind: 'audio', gain: 0.75, pan: 10, automationMode });
    trackStore.set({ tracks: [track], selectedTrackId: trackId });
    render(<TrackLevelSection track={track} />);
    const readout = screen.getByRole('spinbutton', { name: `Ride ${control}` });

    fireEvent.pointerDown(readout, { button: 0, pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(readout, { pointerId: 1, clientY: 80 });
    fireEvent.pointerCancel(readout, { pointerId: 1 });
}

const recordedValues = () => vi.mocked(recordAutomationValue).mock.calls.map((call) => call[2]);

describe('TrackLevelSection — a drag that is taken away', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillTransportRegisteredPorts();
        const context = new AudioContext();
        setAutomationRecordingDependencies({ getAudioContext: () => context, getCompensationDelay: () => 0 });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
    });

    it.each(CONTROLS)(
        'leaves a latched $name ride holding, with no point of the saved value after it',
        ({ name, engine, dragged, recorded }) => {
            interruptDrag(`latch-${name}`, 'latch', name);

            expect(recordedValues()).toEqual([recorded]);
            expect(vi.mocked(engine).mock.lastCall).toEqual([`latch-${name}`, dragged]);
        }
    );

    it.each(CONTROLS)(
        'ends a touch $name ride and puts the engine back without recording it',
        ({ name, engine, recorded, saved }) => {
            interruptDrag(`touch-${name}`, 'touch', name);

            expect(recordedValues()).toEqual([recorded]);
            expect(vi.mocked(engine).mock.lastCall).toEqual([`touch-${name}`, saved]);
        }
    );

    it.each(CONTROLS)('puts the engine back on the saved $name while stopped', ({ name, engine, saved }) => {
        transportStore.set({ ...defaultTransportState, isPlaying: false });

        interruptDrag(`stopped-${name}`, 'latch', name);

        expect(recordedValues()).toEqual([]);
        expect(vi.mocked(engine).mock.lastCall).toEqual([`stopped-${name}`, saved]);
    });
});
