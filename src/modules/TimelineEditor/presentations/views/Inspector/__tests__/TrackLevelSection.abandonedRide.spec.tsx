import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';
import { trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import { setTrackGain, setTrackPan } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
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
    { name: 'volume', parameterId: 'gain', engine: setTrackGain, dragged: 1, recorded: 1, saved: 0.75 },
    { name: 'pan', parameterId: 'pan', engine: setTrackPan, dragged: 20, recorded: 0.4, saved: 10 },
];

function addLane(trackId: string, parameterId: string, enabled: boolean): void {
    const lane = {
        id: `lane-${trackId}`,
        trackId,
        parameterId,
        parameterName: parameterId,
        points: [],
        objects: [],
        visible: true,
        enabled,
        collapsed: false,
        minValue: -1,
        maxValue: 2,
    };
    automationStore.set({ lanes: [lane] });
}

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
        automationStore.set({ lanes: [] });
    });

    it.each(CONTROLS)(
        'leaves a latched $name ride holding for its lane, with no point of the saved value after it',
        ({ name, parameterId, engine, dragged, recorded }) => {
            addLane(`latch-${name}`, parameterId, true);

            interruptDrag(`latch-${name}`, 'latch', name);

            expect(recordedValues()).toEqual([recorded]);
            expect(vi.mocked(engine).mock.lastCall).toEqual([`latch-${name}`, dragged]);
        }
    );

    it.each(CONTROLS)(
        'puts the engine back on the saved $name when a latch has no lane to play it',
        ({ name, engine, recorded, saved }) => {
            interruptDrag(`unlaned-${name}`, 'latch', name);

            expect(recordedValues()).toEqual([recorded]);
            expect(vi.mocked(engine).mock.lastCall).toEqual([`unlaned-${name}`, saved]);
        }
    );

    it.each(CONTROLS)(
        'puts the engine back on the saved $name when the latched lane is disabled',
        ({ name, parameterId, engine, recorded, saved }) => {
            addLane(`disabled-${name}`, parameterId, false);

            interruptDrag(`disabled-${name}`, 'latch', name);

            expect(recordedValues()).toEqual([recorded]);
            expect(vi.mocked(engine).mock.lastCall).toEqual([`disabled-${name}`, saved]);
        }
    );

    it.each(CONTROLS)(
        'ends a touch $name ride and puts the engine back without recording it',
        ({ name, parameterId, engine, recorded, saved }) => {
            addLane(`touch-${name}`, parameterId, true);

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
