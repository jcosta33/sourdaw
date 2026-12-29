import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, setActionHistoryMetadataPort } from '#/modules/Command/useCases';

import { handleSetDeviceParameter } from '../../../../handlers/device/handleSetDeviceParameter';
import { createTrack, type Track } from '../../../../models/Track';
import { defaultTrackState, trackStore } from '../../../../stores/trackStore';
import { setDeviceParameter } from '../setDeviceParameter';

import type { TrackState } from '../../../../repositories/track/getTrackState';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const mocks = vi.hoisted(() => {
    const transportStoreValue: unknown = { isPlaying: false };
    return {
        getTrackState: vi.fn<typeof import('../../../../repositories/track/getTrackState').getTrackState>(),
        updateTrack: vi.fn<typeof import('../../../../repositories/track/updateTrack').updateTrack>(),
        transportStoreValue,
        updateDeviceParam: vi.fn<typeof import('#/modules/AudioEngine/useCases').updateDeviceParam>(),
        recordAutomationValue: vi.fn<typeof import('#/modules/Automation/useCases').recordAutomationValue>(),
        captureGestureBeat: vi.fn(),
    };
});

const actionHistoryMetadataPort = {
    record: vi.fn(() => []),
    markReverted: vi.fn(() => ({ status: 'unavailable' as const })),
    clear: vi.fn(),
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

vi.mock('../../../../repositories/track/getTrackState', () => ({
    getTrackState: mocks.getTrackState,
}));

vi.mock('../../../../repositories/track/updateTrack', () => ({
    updateTrack: mocks.updateTrack,
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: {
        get value() {
            return mocks.transportStoreValue;
        },
    },
    // The recording beat comes from the moving playback clock, never from the
    // transport store's discrete `playheadPosition` (#3799).
    captureGestureBeat: mocks.captureGestureBeat,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: mocks.updateDeviceParam,
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    recordAutomationValue: mocks.recordAutomationValue,
}));

describe('setDeviceParameter', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap({ setDeviceParameter: handleSetDeviceParameter });
        clearUndoHistory();
        macroStore.set({ macros: [], recording: true, currentRecording: [] });
        setActionHistoryMetadataPort(actionHistoryMetadataPort);
        mocks.transportStoreValue = { isPlaying: false };
        mocks.captureGestureBeat.mockReturnValue(0);
        trackStore.set(defaultTrackState);
    });

    afterEach(() => {
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        clearUndoHistory();
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
    });

    function makeTrack(id: string, deviceId = 'd1'): Track {
        const track = createTrack({ id, name: id, kind: 'audio' });
        track.devices = [
            { id: deviceId, name: 'Device', type: 'device', bypassed: false, parameterValues: { gain: 0.1 } },
        ];
        return track;
    }

    function makeGrinderTrack(id: string): Track {
        const track = createTrack({ id, name: id, kind: 'audio' });
        track.devices = [
            {
                id: 'grinder-1',
                name: 'Grinder',
                type: 'grinder',
                bypassed: false,
                parameterValues: { channel: 1, engineMode: 0, gain: 5 },
            },
        ];
        return track;
    }

    function makeTrackWithoutDevices(id: string): Track {
        return createTrack({ id, name: id, kind: 'audio' });
    }

    function setTrackState(tracks: Track[]): void {
        const state: TrackState = { tracks, selectedTrackId: null };
        trackStore.set({ ...defaultTrackState, tracks });
        mocks.getTrackState.mockReturnValue(state);
    }

    function setRuntimeKind(track: Track, kind: string): Track {
        Object.defineProperty(track, 'kind', { configurable: true, enumerable: true, value: kind });
        return track;
    }

    it('previews a clamped transient in the engine without writing the track', () => {
        const track = makeTrack('t1');
        track.devices[0] = { ...track.devices[0]!, type: 'builtin-synth', parameterValues: { detune: 5 } };
        setTrackState([track]);

        expect(setDeviceParameter('d1', 'detune', 500, { transient: true })).toBe(true);
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'd1', 'detune', 100);
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.detune).toBe(5);
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it.each([true, false])('forwards an explicit runtime owner for a transient %s write', (transient) => {
        const track = makeTrack('t1');
        track.devices[0] = { ...track.devices[0]!, type: 'builtin-synth', parameterValues: { detune: 5 } };
        setTrackState([track]);
        const runtimeOwner = Symbol('parameter gesture');

        expect(setDeviceParameter('d1', 'detune', 500, { transient, runtimeOwner })).toBe(true);

        expect(mocks.updateDeviceParam.mock.calls).toEqual([['t1', 'd1', 'detune', 100, runtimeOwner]]);
        expect(mocks.updateTrack).toHaveBeenCalledTimes(transient ? 0 : 1);
    });

    it.each([true, false])('keeps an undefined runtime owner off a transient %s engine call', (transient) => {
        setTrackState([makeTrack('t1')]);

        expect(setDeviceParameter('d1', 'gain', 0.5, { transient, runtimeOwner: undefined })).toBe(true);

        expect(mocks.updateDeviceParam.mock.calls).toEqual([['t1', 'd1', 'gain', 0.5]]);
        expect(mocks.updateTrack).toHaveBeenCalledTimes(transient ? 0 : 1);
    });

    it('forwards recording ownership independently of runtime ownership', () => {
        const track = makeTrack('t1');
        track.automationMode = 'touch';
        setTrackState([track]);
        mocks.transportStoreValue = { isPlaying: true };
        mocks.captureGestureBeat.mockReturnValue(4);
        const automationRecordingOwner = Symbol('recording producer');
        const runtimeOwner = Symbol('runtime producer');

        expect(setDeviceParameter('d1', 'gain', 0.5, { transient: true, runtimeOwner, automationRecordingOwner })).toBe(
            true
        );

        expect(mocks.updateDeviceParam.mock.calls).toEqual([['t1', 'd1', 'gain', 0.5, runtimeOwner]]);
        expect(mocks.recordAutomationValue.mock.calls).toEqual([['t1', 'd1:gain', 0.5, 4, automationRecordingOwner]]);
    });

    it.each(['missing', 'duplicate', 'vca'])('refuses an invalid transient target: %s', (kind) => {
        const track = makeTrack('t1');
        if (kind === 'missing') {
            setTrackState([makeTrackWithoutDevices('t1')]);
        } else if (kind === 'duplicate') {
            setTrackState([track, makeTrack('t2')]);
        } else {
            setTrackState([setRuntimeKind(track, 'vca')]);
        }
        expect(setDeviceParameter('d1', 'gain', 0.5, { transient: true })).toBe(false);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
    });

    it.each([{ projectOnly: true }, { deleteParameter: true }])(
        'rejects a mixed transient option before any runtime or project write: %j',
        (options) => {
            setTrackState([makeTrack('t1')]);
            expect(setDeviceParameter('d1', 'gain', 0.5, { ...options, transient: true })).toBe(false);
            expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
            expect(mocks.updateTrack).not.toHaveBeenCalled();
            expect(mocks.recordAutomationValue).not.toHaveBeenCalled();
        }
    );

    it.each(['write', 'touch', 'latch'] as const)(
        'retains every transient automation-recording input in %s mode',
        (automationMode) => {
            setTrackState([{ ...makeTrack('t1'), automationMode }]);
            mocks.transportStoreValue = { isPlaying: true };
            for (const [index, value] of [0.2, 0.8, 0.3].entries()) {
                mocks.captureGestureBeat.mockReturnValue(index + 1);
                setDeviceParameter('d1', 'gain', value, { transient: true });
            }
            expect(mocks.recordAutomationValue.mock.calls).toEqual([
                ['t1', 'd1:gain', 0.2, 1],
                ['t1', 'd1:gain', 0.8, 2],
                ['t1', 'd1:gain', 0.3, 3],
            ]);
            expect(mocks.updateTrack).not.toHaveBeenCalled();
            mocks.recordAutomationValue.mockClear();
            setDeviceParameter('d1', 'gain', 0.4, { transient: true, automationRecordingPolicy: 'suppressed' });
            expect(mocks.recordAutomationValue).not.toHaveBeenCalled();
        }
    );

    it.each([
        ['channel', 'write'],
        ['channel', 'touch'],
        ['channel', 'latch'],
        ['engineMode', 'write'],
        ['engineMode', 'touch'],
        ['engineMode', 'latch'],
    ] as const)('keeps Grinder %s manually writable without recording in %s mode', (paramId, automationMode) => {
        const track = makeGrinderTrack('t1');
        track.automationMode = automationMode;
        setTrackState([track]);
        mocks.transportStoreValue = { isPlaying: true };
        mocks.captureGestureBeat.mockReturnValue(12);

        expect(setDeviceParameter('grinder-1', paramId, 2)).toBe(true);

        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'grinder-1', paramId, 2);
        expect(mocks.updateTrack).toHaveBeenCalledWith('t1', expect.any(Function));
        const updater = mocks.updateTrack.mock.calls[0]![1];
        expect(updater(track).devices[0]?.parameterValues[paramId]).toBe(2);
        expect(mocks.recordAutomationValue).not.toHaveBeenCalled();
    });

    it.each(['write', 'touch', 'latch'] as const)('keeps Proof Lookahead manual in %s mode', (automationMode) => {
        const track = createTrack({ id: 't1', name: 't1', kind: 'audio' });
        track.devices = [
            { id: 'proof-1', name: 'Proof', type: 'proof', bypassed: false, parameterValues: { lim_lookahead: 5 } },
        ];
        track.automationMode = automationMode;
        setTrackState([track]);
        mocks.transportStoreValue = { isPlaying: true };
        expect(setDeviceParameter('proof-1', 'lim_lookahead', 10)).toBe(true);
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'proof-1', 'lim_lookahead', 10);
        expect(mocks.recordAutomationValue).not.toHaveBeenCalled();
    });

    it.each(['write', 'touch', 'latch'] as const)('still records Proof Output Gain in %s mode', (automationMode) => {
        const track = createTrack({ id: 't1', name: 't1', kind: 'audio' });
        track.devices = [
            { id: 'proof-1', name: 'Proof', type: 'proof', bypassed: false, parameterValues: { output_gain: 0 } },
        ];
        track.automationMode = automationMode;
        setTrackState([track]);
        mocks.transportStoreValue = { isPlaying: true };
        mocks.captureGestureBeat.mockReturnValue(12);
        expect(setDeviceParameter('proof-1', 'output_gain', -6)).toBe(true);
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'proof-1', 'output_gain', -6);
        expect(mocks.recordAutomationValue).toHaveBeenCalledWith('t1', 'proof-1:output_gain', -6, 12);
    });

    it.each(['write', 'touch', 'latch'] as const)('keeps Crust True Peak manual in %s mode', (automationMode) => {
        const track = createTrack({ id: 't1', name: 't1', kind: 'audio' });
        track.devices = [
            { id: 'crust-1', name: 'Crust', type: 'crust', bypassed: false, parameterValues: { truePeak: 0 } },
        ];
        track.automationMode = automationMode;
        setTrackState([track]);
        mocks.transportStoreValue = { isPlaying: true };
        expect(setDeviceParameter('crust-1', 'truePeak', 1)).toBe(true);
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'crust-1', 'truePeak', 1);
        expect(mocks.recordAutomationValue).not.toHaveBeenCalled();
    });

    it.each(['write', 'touch', 'latch'] as const)('still records Grinder Gain in %s mode', (automationMode) => {
        const track = makeGrinderTrack('t1');
        track.automationMode = automationMode;
        setTrackState([track]);
        mocks.transportStoreValue = { isPlaying: true };
        mocks.captureGestureBeat.mockReturnValue(12);

        expect(setDeviceParameter('grinder-1', 'gain', 7)).toBe(true);

        expect(mocks.recordAutomationValue).toHaveBeenCalledWith('t1', 'grinder-1:gain', 7, 12);
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'grinder-1', 'gain', 7);
        expect(mocks.updateTrack).toHaveBeenCalledWith('t1', expect.any(Function));
    });

    it('updates parameter in store and engine', () => {
        setTrackState([makeTrack('t1')]);

        const didWrite = setDeviceParameter('d1', 'gain', 0.5);

        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'd1', 'gain', 0.5);
        expect(mocks.updateTrack).toHaveBeenCalledWith('t1', expect.any(Function));

        const updater = mocks.updateTrack.mock.calls[0]![1];
        const result = updater(makeTrack('t1'));
        expect(result.devices[0]!.parameterValues.gain).toBe(0.5);
        expect(didWrite).toBe(true);
    });

    it('refuses writes to internal engine configuration', () => {
        const track = makeTrack('t1');
        track.devices[0] = {
            id: 'd1',
            name: 'Dutch Oven',
            type: 'dutch-oven',
            bypassed: false,
            parameterValues: { fdn_damping_version: 2, damping: 0.3 },
        };
        setTrackState([track]);

        expect(setDeviceParameter('d1', 'fdn_damping_version', 1)).toBe(false);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
    });

    it('refuses writes to the Bacteria creation revision', () => {
        const track = makeTrack('t1');
        track.devices[0] = {
            id: 'd1',
            name: 'Bacteria',
            type: 'bacteria',
            bypassed: false,
            parameterValues: { linearCrossoverRevision: 2, mix: 0.5 },
        };
        setTrackState([track]);
        expect(setDeviceParameter('d1', 'linearCrossoverRevision', 1)).toBe(false);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
    });

    it('leaves sibling devices untouched while updating only the targeted device', () => {
        const track = makeTrack('t1', 'target');
        track.devices = [
            { id: 'sibling', name: 'Sibling', type: 'device', bypassed: false, parameterValues: { gain: 0.2 } },
            { id: 'target', name: 'Target', type: 'device', bypassed: false, parameterValues: { gain: 0.1 } },
        ];
        setTrackState([track]);

        const didWrite = setDeviceParameter('target', 'gain', 0.9);

        expect(didWrite).toBe(true);
        const updater = mocks.updateTrack.mock.calls[0]![1];
        const result = updater(track);
        // Sibling device keeps its value; only the target device changes.
        expect(result.devices[0]).toMatchObject({ id: 'sibling', parameterValues: { gain: 0.2 } });
        expect(result.devices[1]).toMatchObject({ id: 'target', parameterValues: { gain: 0.9 } });
    });

    it('records the parameter at the moving playhead, not the store beat playback started at', () => {
        const track = makeTrack('t1');
        track.automationMode = 'write';
        setTrackState([track]);
        // Playback started at 8; the transport has since rolled to 11.25 while
        // the store kept the start beat — the gesture must land at 11.25 (#3799).
        mocks.transportStoreValue = { isPlaying: true, playheadPosition: 8 };
        mocks.captureGestureBeat.mockReturnValue(11.25);

        const didWrite = setDeviceParameter('d1', 'cutoff', 1000);

        expect(mocks.recordAutomationValue).toHaveBeenCalledWith('t1', 'd1:cutoff', 1000, 11.25);
        expect(didWrite).toBe(true);
    });

    it('writes engine and project but records nothing when the edit suppresses the recording policy', () => {
        const track = makeTrack('t1');
        track.automationMode = 'write';
        setTrackState([track]);
        mocks.transportStoreValue = { isPlaying: true, playheadPosition: 8 };

        const didWrite = setDeviceParameter('d1', 'cutoff', 1000, { automationRecordingPolicy: 'suppressed' });

        expect(didWrite).toBe(true);
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'd1', 'cutoff', 1000);
        const updater = mocks.updateTrack.mock.calls[0]![1];
        expect(updater(track).devices[0]).toMatchObject({ id: 'd1', parameterValues: { cutoff: 1000 } });
        expect(mocks.recordAutomationValue).not.toHaveBeenCalled();
    });

    it('bails if value is not finite', () => {
        const didWrite = setDeviceParameter('d1', 'gain', NaN);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it('rejects dormant VCA parameter updates before engine, project, or automation work', () => {
        const track = createTrack({ id: 'vca-1', name: 'VCA', kind: 'audio' });
        Object.defineProperty(track, 'kind', { configurable: true, enumerable: true, value: 'vca' });
        track.devices = [{ id: 'd1', name: 'Device', type: 'device', bypassed: false, parameterValues: {} }];
        track.automationMode = 'write';
        setTrackState([track]);
        mocks.transportStoreValue = { isPlaying: true, playheadPosition: 8 };

        const didWrite = setDeviceParameter('d1', 'gain', 0.5);

        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.recordAutomationValue).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it.each([
        ['eligible owner first', [makeTrack('track-1'), setRuntimeKind(makeTrack('vca-1'), 'vca')]],
        ['ineligible owner first', [setRuntimeKind(makeTrack('vca-1'), 'vca'), makeTrack('track-1')]],
    ])('rejects duplicate ownership with %s before engine, project, or automation work', (_label, tracks) => {
        setTrackState(tracks);
        mocks.transportStoreValue = { isPlaying: true, playheadPosition: 8 };

        const didWrite = setDeviceParameter('d1', 'gain', 0.5);

        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.recordAutomationValue).not.toHaveBeenCalled();
        expect(didWrite).toBe(false);
    });

    it.each([
        ['an empty owner identity', () => [makeTrack('')]],
        [
            'a duplicate identity with the device owner first',
            () => [makeTrack('duplicate-track'), makeTrackWithoutDevices('duplicate-track')],
        ],
        [
            'a duplicate identity with the device owner second',
            () => [makeTrackWithoutDevices('duplicate-track'), makeTrack('duplicate-track')],
        ],
    ] as const)('rejects registered writes for %s with zero effects', async (_label, makeTracks) => {
        setTrackState(makeTracks());
        mocks.transportStoreValue = { isPlaying: true, playheadPosition: 8 };

        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'gain', value: 0.5 },
        });

        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.recordAutomationValue).not.toHaveBeenCalled();
        expect(macroStore.value?.currentRecording).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
        expect(actionHistoryMetadataPort.record).not.toHaveBeenCalled();
    });

    function makeDescribedTrack(id: string, deviceId = 'd1'): Track {
        const track = createTrack({ id, name: id, kind: 'audio' });
        // A device type that actually carries a descriptor, so the declared
        // range is real rather than fixture-invented. `mix` is declared 0..1.
        track.devices = [
            {
                id: deviceId,
                name: 'Dutch Oven',
                type: 'dutch-oven',
                bypassed: false,
                parameterValues: { mix: 0.5 },
            },
        ];
        return track;
    }

    it('holds a write above the declared maximum to that maximum, in the engine and the store', () => {
        setTrackState([makeDescribedTrack('t1')]);

        expect(setDeviceParameter('d1', 'mix', 12)).toBe(true);

        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'd1', 'mix', 1);

        const updater = mocks.updateTrack.mock.calls[0]![1];
        const updated = updater(makeDescribedTrack('t1'));
        expect(updated.devices[0]!.parameterValues.mix).toBe(1);
    });

    it('holds a write below the declared minimum to that minimum', () => {
        setTrackState([makeDescribedTrack('t1')]);

        expect(setDeviceParameter('d1', 'mix', -3)).toBe(true);

        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'd1', 'mix', 0);
    });

    it('records the value that actually landed, not the one that was asked for', () => {
        mocks.transportStoreValue = { isPlaying: true, playheadPosition: 4 };
        mocks.captureGestureBeat.mockReturnValue(5.5);
        const track = makeDescribedTrack('t1');
        track.automationMode = 'write';
        setTrackState([track]);

        setDeviceParameter('d1', 'mix', 12);

        // Recording the requested value would write a curve the engine can
        // never reproduce, and the lane would drift from the device on replay.
        expect(mocks.recordAutomationValue).toHaveBeenCalledWith('t1', 'd1:mix', 1, 5.5);
    });

    it('leaves a parameter with no declared range untouched', () => {
        setTrackState([makeTrack('t1')]);

        expect(setDeviceParameter('d1', 'gain', 4200)).toBe(true);

        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'd1', 'gain', 4200);
    });
});
