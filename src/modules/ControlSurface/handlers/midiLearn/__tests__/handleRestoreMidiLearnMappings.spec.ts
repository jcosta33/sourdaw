import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

vi.mock('../../../stores/midiLearnStore', () => ({
    midiLearnStore: {
        get value() {
            return mockValue;
        },
        set: vi.fn((state: MidiLearnState | null) => {
            mockValue = state;
        }),
    },
}));

import { midiLearnStore } from '../../../stores/midiLearnStore';
import {
    midiLearnDependenciesHolder,
    setMidiLearnDependencies,
    type MidiLearnDependencies,
} from '../../../useCases/midiLearn/midiLearnDependencies';
import {
    handleCompleteMidiLearn,
    handleRemoveMidiMapping,
    handleRestoreMidiLearnMappings,
} from '../handleRestoreMidiLearnMappings';

import type { MidiLearnState, MidiMapping } from '../../../stores/midiLearnStore';

const mockedSet = vi.mocked(midiLearnStore.set);

let mockValue: MidiLearnState | null = null;

function setState(state: MidiLearnState | null): void {
    mockValue = state;
}

const resolveDeviceParameterRange = vi.fn<MidiLearnDependencies['resolveDeviceParameterRange']>(() => null);
const resolveFermenterParameterRange = vi.fn<MidiLearnDependencies['resolveFermenterParameterRange']>(() => null);

function installMockDeps(): void {
    setMidiLearnDependencies({
        setTrackGainArrangement: vi.fn(),
        setTrackPanArrangement: vi.fn(),
        setDeviceParameter: vi.fn(),
        setFermenterMappedParam: vi.fn(),
        findFermenterDevice: () => undefined,
        recordAutomationValue: vi.fn(),
        getTransportIsPlaying: () => false,
        getTransportPlayheadPosition: () => 0,
        getAllTracks: () => [],
        resolveDeviceParameterRange,
        resolveFermenterParameterRange,
    });
}

const mappingA: MidiMapping = {
    id: 'm1',
    channel: 0,
    cc: 7,
    targetType: 'trackGain',
    trackId: 'track1',
    minValue: 0,
    maxValue: FADER_MAX_GAIN,
    scaleMode: 'log',
};

const mappingB: MidiMapping = {
    id: 'm2',
    channel: 0,
    cc: 8,
    targetType: 'trackPan',
    trackId: 'track1',
    minValue: -50,
    maxValue: 50,
};

beforeEach(() => {
    vi.clearAllMocks();
    midiLearnDependenciesHolder.current = null;
    resolveDeviceParameterRange.mockReset().mockReturnValue(null);
    resolveFermenterParameterRange.mockReset().mockReturnValue(null);
    mockValue = { mappingsSchemaVersion: 1, mappings: [], isLearning: false, learningTarget: null };
});

describe('handleCompleteMidiLearn — before MIDI learn dependencies are registered (ADR 0065)', () => {
    it('throws when completing or describing a deviceParam or fermenterGlobalParam learn before dependencies are wired', () => {
        setState({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'deviceParam', trackId: 'track1', deviceId: 'dev-eq', paramId: 'cutoff' },
        });
        const deviceAction = {
            type: 'completeMidiLearn' as const,
            payload: { channel: 0, cc: 74, mappingId: 'unwired-dev' },
        };
        expect(() => handleCompleteMidiLearn.describe(deviceAction)).toThrow(/MIDI learn dependencies not initialized/);
        expect(() => handleCompleteMidiLearn.execute(deviceAction)).toThrow(/MIDI learn dependencies not initialized/);

        setState({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'fermenterGlobalParam', paramId: 'filterCutoff' },
        });
        const fermenterAction = {
            type: 'completeMidiLearn' as const,
            payload: { channel: 0, cc: 75, mappingId: 'unwired-ferm' },
        };
        expect(() => handleCompleteMidiLearn.describe(fermenterAction)).toThrow(
            /MIDI learn dependencies not initialized/
        );
        expect(() => handleCompleteMidiLearn.execute(fermenterAction)).toThrow(
            /MIDI learn dependencies not initialized/
        );
    });

    it('completes trackGain and trackPan learns without requiring MIDI learn dependencies', () => {
        setState({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'trackGain', trackId: 'track1' },
        });
        expect(
            handleCompleteMidiLearn.execute({
                type: 'completeMidiLearn',
                payload: { channel: 0, cc: 7, mappingId: 'unwired-gain' },
            })
        ).toEqual({ status: 'written' });

        setState({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'trackPan', trackId: 'track1' },
        });
        expect(
            handleCompleteMidiLearn.execute({
                type: 'completeMidiLearn',
                payload: { channel: 0, cc: 10, mappingId: 'unwired-pan' },
            })
        ).toEqual({ status: 'written' });
    });
});

describe('handleCompleteMidiLearn — execute', () => {
    beforeEach(() => {
        installMockDeps();
    });
    it('creates a new mapping for the armed target and defaults the log taper for trackGain (F-2)', () => {
        setState({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'trackGain', trackId: 'track1' },
        });

        void handleCompleteMidiLearn.execute({
            type: 'completeMidiLearn',
            payload: { channel: 1, cc: 74, mappingId: 'new-id' },
        });

        expect(mockedSet).toHaveBeenCalledTimes(1);
        const written = mockedSet.mock.calls[0]?.[0] as MidiLearnState;
        expect(written.mappings).toEqual([
            {
                id: 'new-id',
                channel: 1,
                cc: 74,
                targetType: 'trackGain',
                trackId: 'track1',
                minValue: 0,
                maxValue: FADER_MAX_GAIN,
                scaleMode: 'log',
            },
        ]);
        expect(written.isLearning).toBe(false);
        expect(written.learningTarget).toBeNull();
    });

    it('maps trackGain to the fader ceiling, not unity — a learned hardware fader must reach the same headroom the on-screen fader does (F-2)', () => {
        setState({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'trackGain', trackId: 'track1' },
        });

        void handleCompleteMidiLearn.execute({
            type: 'completeMidiLearn',
            payload: { channel: 1, cc: 74, mappingId: 'new-id' },
        });

        const written = mockedSet.mock.calls[0]?.[0] as MidiLearnState;
        expect(written.mappings[0]?.maxValue).toBe(FADER_MAX_GAIN);
        expect(written.mappings[0]?.maxValue).toBeGreaterThan(1);
    });

    it('uses a linear range for trackPan', () => {
        setState({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'trackPan', trackId: 'track1' },
        });

        void handleCompleteMidiLearn.execute({
            type: 'completeMidiLearn',
            payload: { channel: 0, cc: 10, mappingId: 'x' },
        });

        const written = mockedSet.mock.calls[0]?.[0] as MidiLearnState;
        expect(written.mappings[0]).toMatchObject({
            targetType: 'trackPan',
            minValue: -50,
            maxValue: 50,
            scaleMode: 'linear',
        });
    });

    it('replaces an existing mapping bound to the same channel/cc pair rather than duplicating it', () => {
        setState({
            mappingsSchemaVersion: 1,
            mappings: [{ ...mappingB, channel: 0, cc: 7 }],
            isLearning: true,
            learningTarget: { targetType: 'trackGain', trackId: 'track1' },
        });

        void handleCompleteMidiLearn.execute({
            type: 'completeMidiLearn',
            payload: { channel: 0, cc: 7, mappingId: 'new-id' },
        });

        const written = mockedSet.mock.calls[0]?.[0] as MidiLearnState;
        expect(written.mappings).toHaveLength(1);
        expect(written.mappings[0]?.targetType).toBe('trackGain');
        expect(written.mappings[0]?.trackId).toBe('track1');
    });

    it('resolves physical bounds and scaleMode for deviceParam targets from MIDI learn dependencies (C11)', () => {
        resolveDeviceParameterRange.mockReturnValue({ min: 20, max: 20_000, scaleMode: 'log' });
        setState({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: {
                targetType: 'deviceParam',
                trackId: 'track1',
                deviceId: 'dev-eq',
                paramId: 'filterCutoff',
            },
        });

        void handleCompleteMidiLearn.execute({
            type: 'completeMidiLearn',
            payload: { channel: 0, cc: 74, mappingId: 'dev-cut' },
        });

        expect(resolveDeviceParameterRange).toHaveBeenCalledWith({
            deviceId: 'dev-eq',
            paramId: 'filterCutoff',
            trackId: 'track1',
        });
        const written = mockedSet.mock.calls[0]?.[0] as MidiLearnState;
        expect(written.mappings[0]).toEqual({
            id: 'dev-cut',
            channel: 0,
            cc: 74,
            targetType: 'deviceParam',
            trackId: 'track1',
            deviceId: 'dev-eq',
            paramId: 'filterCutoff',
            minValue: 20,
            maxValue: 20_000,
            scaleMode: 'log',
        });
    });

    it('resolves physical bounds and scaleMode for fermenterGlobalParam targets from MIDI learn dependencies (C11)', () => {
        resolveFermenterParameterRange.mockReturnValue({ min: -60, max: 0, scaleMode: 'linear' });
        setState({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'fermenterGlobalParam', paramId: 'compThreshold' },
        });

        void handleCompleteMidiLearn.execute({
            type: 'completeMidiLearn',
            payload: { channel: 2, cc: 21, mappingId: 'ferm-thresh' },
        });

        expect(resolveFermenterParameterRange).toHaveBeenCalledWith('compThreshold');
        const written = mockedSet.mock.calls[0]?.[0] as MidiLearnState;
        expect(written.mappings[0]).toEqual({
            id: 'ferm-thresh',
            channel: 2,
            cc: 21,
            targetType: 'fermenterGlobalParam',
            trackId: undefined,
            deviceId: undefined,
            paramId: 'compThreshold',
            minValue: -60,
            maxValue: 0,
            scaleMode: 'linear',
        });
    });

    it('resolves physical bounds and defaults scaleMode to linear when omitted by the resolver (H4a)', () => {
        resolveFermenterParameterRange.mockReturnValue({ min: -60, max: 0 });
        setState({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'fermenterGlobalParam', paramId: 'compThreshold' },
        });

        void handleCompleteMidiLearn.execute({
            type: 'completeMidiLearn',
            payload: { channel: 2, cc: 21, mappingId: 'ferm-thresh-default-scale' },
        });

        const written = mockedSet.mock.calls[0]?.[0] as MidiLearnState;
        expect(written.mappings[0]).toMatchObject({
            id: 'ferm-thresh-default-scale',
            minValue: -60,
            maxValue: 0,
            scaleMode: 'linear',
        });
    });

    it('falls back to [0, 1] linear when deviceParam/fermenterGlobalParam range is null, non-finite, equal, or inverted', () => {
        const invalidRanges = [
            null,
            { min: 10, max: 10, scaleMode: 'log' as const },
            { min: 20, max: 10, scaleMode: 'log' as const },
            { min: Number.NaN, max: 20_000, scaleMode: 'log' as const },
            { min: Number.NEGATIVE_INFINITY, max: 1, scaleMode: 'log' as const },
            { min: 0, max: Number.POSITIVE_INFINITY, scaleMode: 'log' as const },
        ];
        const targets = [
            {
                label: 'deviceParam',
                stub: resolveDeviceParameterRange,
                learningTarget: { targetType: 'deviceParam' as const, deviceId: 'dev1', paramId: 'param' },
            },
            {
                label: 'fermenterGlobalParam',
                stub: resolveFermenterParameterRange,
                learningTarget: { targetType: 'fermenterGlobalParam' as const, paramId: 'filterCutoff' },
            },
        ];

        let callIndex = 0;
        for (const target of targets) {
            for (const [index, candidate] of invalidRanges.entries()) {
                target.stub.mockReturnValueOnce(candidate);
                setState({
                    mappingsSchemaVersion: 1,
                    mappings: [],
                    isLearning: true,
                    learningTarget: target.learningTarget,
                });
                void handleCompleteMidiLearn.execute({
                    type: 'completeMidiLearn',
                    payload: {
                        channel: 0,
                        cc: callIndex + 1,
                        mappingId: `invalid-${target.label}-${String(index)}`,
                    },
                });
                const written = mockedSet.mock.calls[callIndex]?.[0] as MidiLearnState | undefined;
                expect(written?.mappings[0], `${target.label} case ${String(index)}`).toMatchObject({
                    minValue: 0,
                    maxValue: 1,
                    scaleMode: 'linear',
                });
                callIndex += 1;
            }
        }
    });

    it('falls back to [0, 1] linear without calling resolvers when deviceId or paramId is missing (M3)', () => {
        const incompleteTargets = [
            { targetType: 'deviceParam' as const, trackId: 'track1', paramId: 'filterCutoff' },
            { targetType: 'deviceParam' as const, trackId: 'track1', deviceId: 'dev-eq' },
            { targetType: 'fermenterGlobalParam' as const },
        ];

        for (const [index, learningTarget] of incompleteTargets.entries()) {
            setState({
                mappingsSchemaVersion: 1,
                mappings: [],
                isLearning: true,
                learningTarget,
            });
            void handleCompleteMidiLearn.execute({
                type: 'completeMidiLearn',
                payload: { channel: 0, cc: index + 10, mappingId: `incomplete-${String(index)}` },
            });
            const written = mockedSet.mock.calls[index]?.[0] as MidiLearnState | undefined;
            expect(written?.mappings[0], `incomplete case ${String(index)}`).toMatchObject({
                minValue: 0,
                maxValue: 1,
                scaleMode: 'linear',
            });
        }

        expect(resolveDeviceParameterRange).not.toHaveBeenCalled();
        expect(resolveFermenterParameterRange).not.toHaveBeenCalled();
    });

    it('returns no-write and does not touch the store when not currently learning', () => {
        setState({ mappingsSchemaVersion: 1, mappings: [], isLearning: false, learningTarget: null });

        const result = handleCompleteMidiLearn.execute({
            type: 'completeMidiLearn',
            payload: { channel: 0, cc: 7, mappingId: 'x' },
        });

        expect(result).toEqual({ status: 'no-write' });
        expect(mockedSet).not.toHaveBeenCalled();
    });
});

describe('handleCompleteMidiLearn — describe / isNoop', () => {
    beforeEach(() => {
        installMockDeps();
    });
    it('snapshots the pre-mutation mappings as the inverse restore replacement', () => {
        setState({
            mappingsSchemaVersion: 1,
            mappings: [mappingA],
            isLearning: true,
            learningTarget: { targetType: 'trackPan', trackId: 'track2' },
        });

        const result = handleCompleteMidiLearn.describe({
            type: 'completeMidiLearn',
            payload: { channel: 2, cc: 20, mappingId: 'new-id' },
        });

        expect(result.inverseAction?.type).toBe('restoreMidiLearnMappings');
        const payload = (
            result.inverseAction as unknown as {
                payload: { expected: { mappings: MidiMapping[] }; replacement: { mappings: MidiMapping[] } };
            }
        ).payload;
        expect(payload.replacement.mappings).toEqual([mappingA]);
        expect(payload.expected.mappings).toEqual([
            mappingA,
            {
                id: 'new-id',
                channel: 2,
                cc: 20,
                targetType: 'trackPan',
                trackId: 'track2',
                minValue: -50,
                maxValue: 50,
                scaleMode: 'linear',
            },
        ]);
    });

    it('snapshots resolved physical deviceParam bounds for both undo and redoAction even if the device disappears', () => {
        resolveDeviceParameterRange.mockReturnValue({ min: 20, max: 20_000, scaleMode: 'log' });
        setState({
            mappingsSchemaVersion: 1,
            mappings: [mappingA],
            isLearning: true,
            learningTarget: {
                targetType: 'deviceParam',
                trackId: 'track1',
                deviceId: 'dev-eq',
                paramId: 'filterCutoff',
            },
        });
        const action = {
            type: 'completeMidiLearn' as const,
            payload: { channel: 1, cc: 74, mappingId: 'cutoff-id' },
        };

        const description = handleCompleteMidiLearn.describe(action);
        const executeResult = handleCompleteMidiLearn.execute(action);
        expect(executeResult).toEqual({ status: 'written' });
        expect(mockValue?.isLearning).toBe(false);

        // Device disappears before undo — resolver now returns null, yet restore
        // still matches the exact snapshot captured in describe() and restores [mappingA].
        resolveDeviceParameterRange.mockReturnValue(null);
        const inverseAction = description.inverseAction;
        if (inverseAction?.type !== 'restoreMidiLearnMappings') {
            throw new Error('Expected restoreMidiLearnMappings inverse action');
        }

        const undoResult = handleRestoreMidiLearnMappings.execute(inverseAction);
        expect(undoResult).toEqual({ status: 'written' });
        expect(mockValue?.mappings).toEqual([mappingA]);

        // Redo uses `description.redoAction` (what Command's redo() replays) so
        // redo restores the learned mapping while `isLearning` is false without re-resolving.
        const redoAction = description.redoAction;
        if (redoAction?.type !== 'restoreMidiLearnMappings') {
            throw new Error('Expected restoreMidiLearnMappings redoAction on completeMidiLearn description');
        }
        const redoResult = handleRestoreMidiLearnMappings.execute(redoAction);
        expect(redoResult).toEqual({ status: 'written' });
        expect(mockValue?.mappings[1]).toMatchObject({
            id: 'cutoff-id',
            minValue: 20,
            maxValue: 20_000,
            scaleMode: 'log',
        });
    });

    it('isNoop is true when not currently learning', () => {
        setState({ mappingsSchemaVersion: 1, mappings: [], isLearning: false, learningTarget: null });
        expect(
            handleCompleteMidiLearn.isNoop?.({
                type: 'completeMidiLearn',
                payload: { channel: 0, cc: 1, mappingId: 'x' },
            })
        ).toBe(true);
    });

    it('isNoop is false when armed', () => {
        setState({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'trackGain' },
        });
        expect(
            handleCompleteMidiLearn.isNoop?.({
                type: 'completeMidiLearn',
                payload: { channel: 0, cc: 1, mappingId: 'x' },
            })
        ).toBe(false);
    });
});

describe('handleRemoveMidiMapping — execute', () => {
    it('removes only the mapping with the matching id', () => {
        setState({ mappingsSchemaVersion: 1, mappings: [mappingA, mappingB], isLearning: false, learningTarget: null });

        void handleRemoveMidiMapping.execute({ type: 'removeMidiMapping', payload: { mappingId: 'm1' } });

        const written = mockedSet.mock.calls[0]?.[0] as MidiLearnState;
        expect(written.mappings).toEqual([mappingB]);
    });

    it('does not touch isLearning or learningTarget', () => {
        setState({
            mappingsSchemaVersion: 1,
            mappings: [mappingA, mappingB],
            isLearning: true,
            learningTarget: { targetType: 'trackGain', trackId: 'track2' },
        });

        void handleRemoveMidiMapping.execute({ type: 'removeMidiMapping', payload: { mappingId: 'm1' } });

        const written = mockedSet.mock.calls[0]?.[0] as MidiLearnState;
        expect(written.isLearning).toBe(true);
        expect(written.learningTarget).toEqual({ targetType: 'trackGain', trackId: 'track2' });
    });

    it('returns no-write when no mapping has that id', () => {
        setState({ mappingsSchemaVersion: 1, mappings: [mappingA, mappingB], isLearning: false, learningTarget: null });

        const result = handleRemoveMidiMapping.execute({ type: 'removeMidiMapping', payload: { mappingId: 'nope' } });

        expect(result).toEqual({ status: 'no-write' });
        expect(mockedSet).not.toHaveBeenCalled();
    });

    it('returns no-write when the store has no state', () => {
        setState(null);

        const result = handleRemoveMidiMapping.execute({ type: 'removeMidiMapping', payload: { mappingId: 'm1' } });

        expect(result).toEqual({ status: 'no-write' });
    });
});

describe('handleRemoveMidiMapping — isNoop', () => {
    it('is true when the mapping does not exist', () => {
        setState({ mappingsSchemaVersion: 1, mappings: [mappingA], isLearning: false, learningTarget: null });
        expect(handleRemoveMidiMapping.isNoop?.({ type: 'removeMidiMapping', payload: { mappingId: 'nope' } })).toBe(
            true
        );
    });

    it('is false when the mapping exists', () => {
        setState({ mappingsSchemaVersion: 1, mappings: [mappingA], isLearning: false, learningTarget: null });
        expect(handleRemoveMidiMapping.isNoop?.({ type: 'removeMidiMapping', payload: { mappingId: 'm1' } })).toBe(
            false
        );
    });

    it('emits a guarded redoAction that refuses via restoreMidiLearnMappings when a collaborator edits the restored mapping', () => {
        setState({ mappingsSchemaVersion: 1, mappings: [mappingA, mappingB], isLearning: false, learningTarget: null });
        const action = { type: 'removeMidiMapping' as const, payload: { mappingId: 'm1' } };

        const description = handleRemoveMidiMapping.describe(action);
        expect(description.inverseAction).toEqual({
            type: 'restoreMidiLearnMappings',
            payload: { expected: { mappings: [mappingB] }, replacement: { mappings: [mappingA, mappingB] } },
        });
        expect(description.redoAction).toEqual({
            type: 'restoreMidiLearnMappings',
            payload: { expected: { mappings: [mappingA, mappingB] }, replacement: { mappings: [mappingB] } },
        });

        expect(handleRemoveMidiMapping.execute(action)).toEqual({ status: 'written' });
        const inverseAction = description.inverseAction;
        const redoAction = description.redoAction;
        if (inverseAction?.type !== 'restoreMidiLearnMappings' || redoAction?.type !== 'restoreMidiLearnMappings') {
            throw new Error('Expected guarded restoreMidiLearnMappings inverse and redo actions');
        }

        expect(handleRestoreMidiLearnMappings.execute(inverseAction)).toEqual({ status: 'written' });
        expect(mockValue?.mappings).toEqual([mappingA, mappingB]);

        // Collaborator modifies mappingA before Redo runs.
        const collaboratorEdited = { ...mappingA, maxValue: 0.75 };
        setState({
            mappingsSchemaVersion: 1,
            mappings: [collaboratorEdited, mappingB],
            isLearning: false,
            learningTarget: null,
        });
        mockedSet.mockClear();

        expect(handleRestoreMidiLearnMappings.execute(redoAction)).toEqual({ status: 'conflict' });
        expect(mockedSet).not.toHaveBeenCalled();
        expect(mockValue?.mappings).toEqual([collaboratorEdited, mappingB]);
    });
});

describe('handleRemoveMidiMapping — grouped batch prefix projection', () => {
    const mappingC: MidiMapping = {
        id: 'm3',
        channel: 1,
        cc: 74,
        targetType: 'trackGain',
        trackId: 'track1',
        minValue: 0,
        maxValue: FADER_MAX_GAIN,
        scaleMode: 'log',
    };

    it('projects prior batch removals so chained inverse and redo snapshots undo and redo atomically', () => {
        setState({
            mappingsSchemaVersion: 1,
            mappings: [mappingA, mappingB, mappingC],
            isLearning: false,
            learningTarget: null,
        });
        const removeFirst = { type: 'removeMidiMapping' as const, payload: { mappingId: 'm1' } };
        const removeSecond = { type: 'removeMidiMapping' as const, payload: { mappingId: 'm2' } };
        const actions = [removeFirst, removeSecond];

        const firstDescription = handleRemoveMidiMapping.describe(removeFirst, { actions, actionIndex: 0 });
        const secondDescription = handleRemoveMidiMapping.describe(removeSecond, { actions, actionIndex: 1 });

        expect(firstDescription.inverseAction).toEqual({
            type: 'restoreMidiLearnMappings',
            payload: {
                expected: { mappings: [mappingB, mappingC] },
                replacement: { mappings: [mappingA, mappingB, mappingC] },
            },
        });
        expect(firstDescription.redoAction).toEqual({
            type: 'restoreMidiLearnMappings',
            payload: {
                expected: { mappings: [mappingA, mappingB, mappingC] },
                replacement: { mappings: [mappingB, mappingC] },
            },
        });
        expect(secondDescription.inverseAction).toEqual({
            type: 'restoreMidiLearnMappings',
            payload: { expected: { mappings: [mappingC] }, replacement: { mappings: [mappingB, mappingC] } },
        });
        expect(secondDescription.redoAction).toEqual({
            type: 'restoreMidiLearnMappings',
            payload: { expected: { mappings: [mappingB, mappingC] }, replacement: { mappings: [mappingC] } },
        });

        expect(handleRemoveMidiMapping.execute(removeFirst)).toEqual({ status: 'written' });
        expect(handleRemoveMidiMapping.execute(removeSecond)).toEqual({ status: 'written' });
        expect(mockValue?.mappings).toEqual([mappingC]);

        const secondInverse = secondDescription.inverseAction;
        const firstInverse = firstDescription.inverseAction;
        const firstRedo = firstDescription.redoAction;
        const secondRedo = secondDescription.redoAction;
        if (
            secondInverse?.type !== 'restoreMidiLearnMappings' ||
            firstInverse?.type !== 'restoreMidiLearnMappings' ||
            firstRedo?.type !== 'restoreMidiLearnMappings' ||
            secondRedo?.type !== 'restoreMidiLearnMappings'
        ) {
            throw new Error('Expected restoreMidiLearnMappings inverse and redo actions');
        }

        expect(handleRestoreMidiLearnMappings.execute(secondInverse)).toEqual({ status: 'written' });
        expect(handleRestoreMidiLearnMappings.execute(firstInverse)).toEqual({ status: 'written' });
        expect(mockValue?.mappings).toEqual([mappingA, mappingB, mappingC]);

        expect(handleRestoreMidiLearnMappings.execute(firstRedo)).toEqual({ status: 'written' });
        expect(handleRestoreMidiLearnMappings.execute(secondRedo)).toEqual({ status: 'written' });
        expect(mockValue?.mappings).toEqual([mappingC]);
    });

    it('projects prior batch removals in isNoop for duplicate ids and concurrent removals', () => {
        setState({
            mappingsSchemaVersion: 1,
            mappings: [mappingA, mappingB, mappingC],
            isLearning: false,
            learningTarget: null,
        });
        const removeFirst = { type: 'removeMidiMapping' as const, payload: { mappingId: 'm1' } };
        const duplicateActions = [removeFirst, removeFirst];

        expect(handleRemoveMidiMapping.isNoop?.(removeFirst, { actions: duplicateActions, actionIndex: 0 })).toBe(
            false
        );
        expect(handleRemoveMidiMapping.isNoop?.(removeFirst, { actions: duplicateActions, actionIndex: 1 })).toBe(
            true
        );

        // Concurrent removal: m1 was already removed before the batch ran, leaving [mappingB, mappingC].
        setState({
            mappingsSchemaVersion: 1,
            mappings: [mappingB, mappingC],
            isLearning: false,
            learningTarget: null,
        });
        const removeSecond = { type: 'removeMidiMapping' as const, payload: { mappingId: 'm2' } };
        const batchActions = [removeFirst, removeSecond];

        expect(handleRemoveMidiMapping.isNoop?.(removeFirst, { actions: batchActions, actionIndex: 0 })).toBe(true);
        const secondDescription = handleRemoveMidiMapping.describe(removeSecond, {
            actions: batchActions,
            actionIndex: 1,
        });
        expect(secondDescription.inverseAction).toEqual({
            type: 'restoreMidiLearnMappings',
            payload: { expected: { mappings: [mappingC] }, replacement: { mappings: [mappingB, mappingC] } },
        });
    });

    it('admits multi-action batches and validates restore and complete prefixes', () => {
        expect(handleRemoveMidiMapping.batchExecution).not.toBe('singleton');
        expect(handleRestoreMidiLearnMappings.batchExecution).not.toBe('singleton');

        setState({
            mappingsSchemaVersion: 1,
            mappings: [mappingA, mappingB],
            isLearning: false,
            learningTarget: null,
        });

        const restoreAction = {
            type: 'restoreMidiLearnMappings' as const,
            payload: {
                expected: { mappings: [mappingA, mappingB] },
                replacement: { mappings: [mappingB, mappingC] },
            },
        };
        const followUpRestore = {
            type: 'restoreMidiLearnMappings' as const,
            payload: {
                expected: { mappings: [mappingB, mappingC] },
                replacement: { mappings: [mappingC] },
            },
        };
        const removeAction = { type: 'removeMidiMapping' as const, payload: { mappingId: 'm3' } };
        const restoreThenRemove = [restoreAction, removeAction];
        const restoreThenRestore = [restoreAction, followUpRestore];

        expect(
            handleRestoreMidiLearnMappings.validate?.(followUpRestore, {
                actions: restoreThenRestore,
                actionIndex: 1,
            })
        ).toBe(true);
        expect(
            handleRestoreMidiLearnMappings.canReapplyAfterDivergence?.(followUpRestore, {
                actions: restoreThenRestore,
                actionIndex: 1,
            })
        ).toBe(true);
        expect(
            handleRemoveMidiMapping.validate?.(removeAction, { actions: restoreThenRemove, actionIndex: 1 })
        ).toBe(true);
        expect(
            handleRemoveMidiMapping.describe(removeAction, { actions: restoreThenRemove, actionIndex: 1 }).inverseAction
        ).toEqual({
            type: 'restoreMidiLearnMappings',
            payload: { expected: { mappings: [mappingB] }, replacement: { mappings: [mappingB, mappingC] } },
        });

        // When a prior restore conflicts with live state, downstream validation refuses cleanly.
        const driftedRestore = {
            type: 'restoreMidiLearnMappings' as const,
            payload: { expected: { mappings: [mappingC] }, replacement: { mappings: [] } },
        };
        const conflictedBatch = [driftedRestore, removeAction];
        expect(
            handleRestoreMidiLearnMappings.validate?.(driftedRestore, { actions: conflictedBatch, actionIndex: 0 })
        ).toBe(false);
        expect(
            handleRestoreMidiLearnMappings.canReapplyAfterDivergence?.(driftedRestore, {
                actions: conflictedBatch,
                actionIndex: 0,
            })
        ).toBe(false);
        expect(
            handleRemoveMidiMapping.validate?.(removeAction, { actions: conflictedBatch, actionIndex: 1 })
        ).toBe(false);
        expect(
            handleRemoveMidiMapping.isNoop?.(removeAction, { actions: conflictedBatch, actionIndex: 1 })
        ).toBe(false);
        expect(
            handleRemoveMidiMapping.describe(removeAction, { actions: conflictedBatch, actionIndex: 1 })
        ).toEqual({ label: 'Remove MIDI mapping' });

        // completeMidiLearn prefix before removeMidiMapping projects the newly learned mapping.
        setState({
            mappingsSchemaVersion: 1,
            mappings: [mappingA],
            isLearning: true,
            learningTarget: { targetType: 'trackPan', trackId: 'track2' },
        });
        const completeAction = {
            type: 'completeMidiLearn' as const,
            payload: { channel: 2, cc: 20, mappingId: 'learned-id' },
        };
        const removeLearned = { type: 'removeMidiMapping' as const, payload: { mappingId: 'learned-id' } };
        const completeThenRemove = [completeAction, removeLearned];
        expect(
            handleRemoveMidiMapping.isNoop?.(removeLearned, { actions: completeThenRemove, actionIndex: 1 })
        ).toBe(false);
        expect(
            handleRemoveMidiMapping.describe(removeLearned, { actions: completeThenRemove, actionIndex: 1 })
                .inverseAction
        ).toEqual({
            type: 'restoreMidiLearnMappings',
            payload: {
                expected: { mappings: [mappingA] },
                replacement: {
                    mappings: [
                        mappingA,
                        {
                            id: 'learned-id',
                            channel: 2,
                            cc: 20,
                            targetType: 'trackPan',
                            trackId: 'track2',
                            minValue: -50,
                            maxValue: 50,
                            scaleMode: 'linear',
                        },
                    ],
                },
            },
        });
    });
});

describe('handleRestoreMidiLearnMappings — conflict capability', () => {
    it('declares canReportConflict: true', () => {
        expect(handleRestoreMidiLearnMappings.canReportConflict).toBe(true);
    });
});

describe('handleRestoreMidiLearnMappings — execute', () => {
    it('writes replacement when current mappings match expected', () => {
        setState({ mappingsSchemaVersion: 1, mappings: [mappingA], isLearning: false, learningTarget: null });

        const result = handleRestoreMidiLearnMappings.execute({
            type: 'restoreMidiLearnMappings',
            payload: { expected: { mappings: [mappingA] }, replacement: { mappings: [mappingA, mappingB] } },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mockedSet).toHaveBeenCalledTimes(1);
        const written = mockedSet.mock.calls[0]?.[0] as MidiLearnState;
        expect(written.mappings).toEqual([mappingA, mappingB]);
    });

    it('writes when optional target ids are omitted by JSON serialization and mapping keys are reordered', () => {
        const expected: MidiMapping = {
            scaleMode: 'log',
            maxValue: FADER_MAX_GAIN,
            minValue: 0,
            paramId: undefined,
            deviceId: undefined,
            trackId: 'track1',
            targetType: 'trackGain',
            cc: 7,
            channel: 0,
            id: 'm1',
        };
        setState({ mappingsSchemaVersion: 1, mappings: [mappingA], isLearning: false, learningTarget: null });

        const result = handleRestoreMidiLearnMappings.execute({
            type: 'restoreMidiLearnMappings',
            payload: { expected: { mappings: [expected] }, replacement: { mappings: [mappingB] } },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mockedSet).toHaveBeenCalledTimes(1);
    });

    it('returns conflict and does not write when current mappings drifted from expected', () => {
        setState({ mappingsSchemaVersion: 1, mappings: [mappingA, mappingB], isLearning: false, learningTarget: null });

        const result = handleRestoreMidiLearnMappings.execute({
            type: 'restoreMidiLearnMappings',
            payload: { expected: { mappings: [mappingA] }, replacement: { mappings: [] } },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mockedSet).not.toHaveBeenCalled();
    });
});

describe('handleRestoreMidiLearnMappings — describe', () => {
    it('returns inverse action with swapped expected/replacement', () => {
        const expected = { mappings: [mappingA] };
        const replacement = { mappings: [mappingA, mappingB] };

        const result = handleRestoreMidiLearnMappings.describe({
            type: 'restoreMidiLearnMappings',
            payload: { expected, replacement },
        });

        expect(result.label).toBe('Restore MIDI mappings');
        const inversePayload = (
            result.inverseAction as unknown as {
                payload: { expected: { mappings: MidiMapping[] }; replacement: { mappings: MidiMapping[] } };
            }
        ).payload;
        expect(inversePayload.expected).toEqual(replacement);
        expect(inversePayload.replacement).toEqual(expected);
    });
});
