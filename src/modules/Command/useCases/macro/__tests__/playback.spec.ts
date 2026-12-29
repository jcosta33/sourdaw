import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { registerKernelPorts } from '#/app/registerKernelPorts';
import * as storageWrites from '#/infra/store/storage/createAutomergeStorage';
import { automationStore } from '#/modules/Automation/stores';
import { addAutomationLane } from '#/modules/Automation/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';

import {
    AppActionAdmissionRefusedError,
    AppActionBlockedError,
    AppActionConflictError,
} from '../../../errors/AppActionExecutionError';
import { type Macro } from '../../../models/Macro';
import { clearHandlerRegistry, registerHandlerMap } from '../../../stores/handlerRegistry';
import { macroStore } from '../../../stores/macroStore';
import { formatMacroStepRefusal } from '../formatMacroStepRefusal';
import { playMacro } from '../playback';
import * as rollbackMacroModule from '../rollbackMacroAppliedSteps';

registerKernelPorts();

function hasStringType(value: unknown): value is Macro['actions'][number] {
    return typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string';
}

function inheritedNameAction(): Macro['actions'][number] {
    const parsed: unknown = JSON.parse('{"type":"constructor"}');
    if (!hasStringType(parsed)) {
        throw new Error('Fixture is not an action');
    }
    return parsed;
}

const STORAGE_KEY = 'sourdaw:macros';

const { executeAppActionMock } = vi.hoisted(() => ({
    executeAppActionMock: vi
        .fn<typeof import('../../executeAppAction').executeAppAction>()
        .mockResolvedValue(undefined),
}));

vi.mock('../../executeAppAction', () => ({
    executeAppAction: executeAppActionMock,
}));

describe('playMacro', () => {
    const macro: Macro = {
        id: 'play-1',
        name: 'Two steps',
        actions: [{ type: 'togglePlayback' }, { type: 'toggleLoop' }],
        createdAt: 0,
    };

    beforeEach(() => {
        localStorage.removeItem(STORAGE_KEY);
        macroStore.set({ macros: [macro], recording: false, currentRecording: [] });
        automationStore.set({ lanes: [] });
        // Reset implementations too: a row's dispatch simulation (resolving a
        // generated id onto the dispatched action) must never leak into later
        // rows. Every row starts from the production surface — resolve, record
        // the call, mutate nothing.
        executeAppActionMock.mockReset();
        executeAppActionMock.mockResolvedValue(undefined);
        vi.spyOn(storageWrites, 'flushAutomergeStorageWrites').mockReturnValue(undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        localStorage.removeItem(STORAGE_KEY);
        automationStore.set({ lanes: [] });
    });

    const automationInsertion: Macro['actions'][number] = {
        type: 'insertAutomationLanePoints',
        payload: {
            laneId: 'lane-1',
            owner: { trackId: 'track-1', parameterId: 'volume' },
            insertion: { kind: 'split', beat: 1 },
        },
    };
    const levainIdentity: Macro['actions'][number] = {
        type: 'setLevainIdentity',
        payload: {
            kind: 'articulation',
            trackId: 'owner',
            deviceId: 'levain',
            deviceIds: ['levain'],
            label: 'Select staccato',
            missingDeviceState: { version: 1, data: { instrumentId: 'violin-1' } },
            before: { deviceState: null, parameterValues: {} },
            after: {
                deviceState: {
                    version: 1,
                    data: { instrumentId: 'violin-1', currentArticulation: 'staccato' },
                },
                parameterValues: {},
            },
        },
    };

    it('should execute each action with a shared undo group', async () => {
        await playMacro('play-1');

        expect(executeAppActionMock).toHaveBeenCalledTimes(2);
        const [firstAction, firstOptions] = executeAppActionMock.mock.calls[0] as [
            import('#/utils/handlerContract').AppAction,
            import('#/utils/handlerContract').ExecuteOptions | undefined,
        ];
        const [secondAction, secondOptions] = executeAppActionMock.mock.calls[1] as [
            import('#/utils/handlerContract').AppAction,
            import('#/utils/handlerContract').ExecuteOptions | undefined,
        ];
        expect(firstAction).toEqual({ type: 'togglePlayback' });
        expect(secondAction).toEqual({ type: 'toggleLoop' });
        expect(firstOptions?.groupId).toBe(secondOptions?.groupId);
        expect(firstOptions?.groupLabel).toBe('Macro: Two steps');
    });

    it('refuses a saved macro containing a Levain identity edit before dispatching any step', async () => {
        const saved: Macro = {
            ...macro,
            actions: [...macro.actions, levainIdentity],
        };
        macroStore.set({ macros: [saved], recording: false, currentRecording: [] });

        await expect(playMacro(saved.id)).rejects.toThrow('Levain identity changes are local edits.');
        expect(executeAppActionMock).not.toHaveBeenCalled();
    });

    it('refuses a saved macro containing an automation lane insertion before dispatching any step', async () => {
        const saved: Macro = { ...macro, actions: [...macro.actions, automationInsertion] };
        macroStore.set({ macros: [saved], recording: false, currentRecording: [] });

        await expect(playMacro(saved.id)).rejects.toThrow('Automation lane insertions are local edits.');
        expect(executeAppActionMock).not.toHaveBeenCalled();
    });

    it.each<Macro['actions'][number]>([
        { type: 'editMixerSnapshot', payload: { kind: 'save' } },
        {
            type: 'applyMixerSnapshot',
            payload: {
                kind: 'replay',
                expected: [{ trackId: 'track-1', gain: 1, pan: 0, muted: false, soloed: false }],
                replacement: [{ trackId: 'track-1', gain: 0.5, pan: 0, muted: true, soloed: true }],
            },
        },
    ])('refuses a saved macro containing $type before dispatching any step', async (action) => {
        const saved: Macro = { ...macro, actions: [...macro.actions, action] };
        macroStore.set({ macros: [saved], recording: false, currentRecording: [] });

        await expect(playMacro(saved.id)).rejects.toThrow('Mixer snapshots belong to the current project.');
        expect(executeAppActionMock).not.toHaveBeenCalled();
    });

    it('names the automation refusal first when a Levain edit precedes it', async () => {
        const saved: Macro = { ...macro, actions: [levainIdentity, automationInsertion] };
        macroStore.set({ macros: [saved], recording: false, currentRecording: [] });

        await expect(playMacro(saved.id)).rejects.toThrow('Automation lane insertions are local edits.');
        expect(executeAppActionMock).not.toHaveBeenCalled();
    });

    it('replays an action whose type is an inherited object name as recorded', async () => {
        const inherited = inheritedNameAction();
        macroStore.set({
            macros: [{ ...macro, actions: [inherited] }],
            recording: false,
            currentRecording: [],
        });

        await playMacro(macro.id);

        expect(executeAppActionMock).toHaveBeenCalledTimes(1);
    });

    it('replays a recorded tempo map edit through the tempo map route, dropping its captured row plan', async () => {
        const promotion = {
            version: 1 as const,
            clips: [],
            takes: [],
            regions: [],
            gaps: [],
            gapFieldPresence: [],
        };
        const recorded: Macro['actions'][number] = {
            type: 'editTempoMap',
            payload: {
                edit: { type: 'add', beat: 4, tempo: 90 },
                rowPlan: {
                    operation: 'add',
                    before: [],
                    after: [{ id: 'recorded', beat: 4, tempo: 90, curve: 'instant' }],
                    order: [{ beat: 4, before: [], after: ['recorded'] }],
                    collision: { beat: 4, targetId: null },
                },
                audioSourcePromotion: promotion,
            },
        };
        macroStore.set({
            macros: [{ ...macro, actions: [recorded] }],
            recording: false,
            currentRecording: [],
        });
        registerHandlerMap(getTransportHandlers());

        try {
            await playMacro(macro.id);
        } finally {
            clearHandlerRegistry();
        }

        expect(executeAppActionMock).toHaveBeenCalledTimes(1);
        expect(executeAppActionMock.mock.calls[0]?.[0]).toEqual({
            type: 'editTempoMap',
            payload: { edit: { type: 'add', beat: 4, tempo: 90 } },
        });
    });

    it('propagates settlement failure before dispatching any macro step', async () => {
        const failure = new Error('Controlled preceding history settlement failure');
        vi.mocked(storageWrites.flushAutomergeStorageWrites).mockImplementationOnce(() => {
            throw failure;
        });
        await expect(playMacro('play-1')).rejects.toBe(failure);
        expect(executeAppActionMock).not.toHaveBeenCalled();
        expect(macroStore.value?.macros).toEqual([macro]);
    });

    it('plays a macro holding a singleton action alongside a batch-capable action without throwing', async () => {
        // drawClip and moveClips are domain-singleton handlers: playback runs
        // them through the same sequential per-action dispatch as everything
        // else instead of refusing the macro outright.
        const mixedMacro: Macro = {
            id: 'mixed-1',
            name: 'Draw then trim',
            actions: [
                {
                    type: 'drawClip',
                    payload: { trackId: 't1', startBeat: 0, endBeat: 4, name: 'Clip 0', type: 'audio', ripple: false },
                },
                { type: 'trimClipEnd', payload: { clipId: 'clip-1', newEndBeat: 6 } },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [mixedMacro], recording: false, currentRecording: [] });

        await expect(playMacro('mixed-1')).resolves.toBeUndefined();

        expect(executeAppActionMock).toHaveBeenCalledTimes(2);
        expect(executeAppActionMock.mock.calls.map(([action]) => action.type)).toEqual(['drawClip', 'trimClipEnd']);
        // The singleton keeps its individual dispatch; the batch-capable
        // companion still rides the macro's shared group.
        const firstOptions = executeAppActionMock.mock.calls[0]![1];
        const secondOptions = executeAppActionMock.mock.calls[1]![1];
        expect(firstOptions?.groupId).toBe(secondOptions?.groupId);
        expect(secondOptions?.groupLabel).toBe('Macro: Draw then trim');
    });

    it('clears the recorded duplicateClipAt copy id so replay mints a fresh copy, not a no-op', async () => {
        // The recorded gesture's undo consumed the recorded copy id: replaying
        // with the id pinned would find the copy still present and silently
        // no-write. The clone must lose targetClipId; the stored macro keeps it.
        const duplicateMacro: Macro = {
            id: 'duplicate-1',
            name: 'Duplicate then trim',
            actions: [
                {
                    type: 'duplicateClipAt',
                    payload: { clipId: 'c1', destinationTrackId: 't2', startBeat: 8, targetClipId: 'recorded-copy' },
                },
                { type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 6 } },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [duplicateMacro], recording: false, currentRecording: [] });

        await playMacro('duplicate-1');

        expect(executeAppActionMock.mock.calls[0]![0]).toEqual({
            type: 'duplicateClipAt',
            payload: { clipId: 'c1', destinationTrackId: 't2', startBeat: 8 },
        });
        expect(macroStore.value?.macros[0]?.actions[0]).toEqual({
            type: 'duplicateClipAt',
            payload: { clipId: 'c1', destinationTrackId: 't2', startBeat: 8, targetClipId: 'recorded-copy' },
        });
    });

    it('clears the recorded createPatternInstance clip id so replay mints a fresh instance, not a refusal', async () => {
        const instanceMacro: Macro = {
            id: 'instance-1',
            name: 'Instance the pattern',
            actions: [
                {
                    type: 'createPatternInstance',
                    payload: {
                        sourceClipId: 'c1',
                        targetTrackId: 't2',
                        startBeat: 8,
                        targetClipId: 'recorded-instance',
                    },
                },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [instanceMacro], recording: false, currentRecording: [] });

        await playMacro('instance-1');

        expect(executeAppActionMock.mock.calls[0]![0]).toEqual({
            type: 'createPatternInstance',
            payload: { sourceClipId: 'c1', targetTrackId: 't2', startBeat: 8 },
        });
        expect(macroStore.value?.macros[0]?.actions[0]).toEqual({
            type: 'createPatternInstance',
            payload: { sourceClipId: 'c1', targetTrackId: 't2', startBeat: 8, targetClipId: 'recorded-instance' },
        });
    });

    it('clears the recorded reversed buffer id so replay reverses into a fresh buffer, not the recorded one', async () => {
        const reverseMacro: Macro = {
            id: 'reverse-1',
            name: 'Reverse the clip',
            actions: [{ type: 'reverseClip', payload: { clipId: 'c1', reversedBufferId: 'recorded-reversed' } }],
            createdAt: 0,
        };
        macroStore.set({ macros: [reverseMacro], recording: false, currentRecording: [] });

        await playMacro('reverse-1');

        expect(executeAppActionMock.mock.calls[0]![0]).toEqual({
            type: 'reverseClip',
            payload: { clipId: 'c1' },
        });
        expect(macroStore.value?.macros[0]?.actions[0]).toEqual({
            type: 'reverseClip',
            payload: { clipId: 'c1', reversedBufferId: 'recorded-reversed' },
        });
    });

    it('clears the recorded transient quantize plan so replay plans against the project as it now is', async () => {
        const snapshot = { trackId: 't1', clips: [], clipOrder: [], clipSatellites: [], clipAutomationLanes: [] };
        const plan = {
            source: { audioBufferId: 'b1', sampleRate: 48000, length: 48000 },
            clock: { tempo: 120, changes: [] },
            expected: snapshot,
            replacement: snapshot,
            moves: [],
            skipped: [],
        };
        const quantizeMacro: Macro = {
            id: 'quantize-1',
            name: 'Quantize',
            actions: [{ type: 'quantizeTransients', payload: { clipId: 'c1', gridSize: 0.25, plan } }],
            createdAt: 0,
        };
        macroStore.set({ macros: [quantizeMacro], recording: false, currentRecording: [] });

        await playMacro('quantize-1');

        expect(executeAppActionMock.mock.calls[0]![0]).toEqual({
            type: 'quantizeTransients',
            payload: { clipId: 'c1', gridSize: 0.25 },
        });
        expect(macroStore.value?.macros[0]?.actions[0]).toEqual({
            type: 'quantizeTransients',
            payload: { clipId: 'c1', gridSize: 0.25, plan },
        });
    });

    it('clears the recorded groove template and note revision so replay extracts from the notes as they now are', async () => {
        const proposal = {
            id: 'groove-c1-v1',
            name: 'Lead groove',
            schemaVersion: 1 as const,
            subdivision: '1/16' as const,
            slots: [{ index: 0, timingOffset: 0.08, dynamicsOffset: 0 }],
            provenance: { type: 'midi-clip' as const, sourceId: 'c1', analyzerVersion: 1 },
        };
        const recorded = {
            type: 'extractGroove' as const,
            payload: { clipId: 'c1', sourceName: 'Lead', subdivision: '1/16', proposal, sourceRevision: '[]' },
        };
        macroStore.set({
            macros: [{ id: 'groove-1', name: 'Groove', actions: [recorded], createdAt: 0 }],
            recording: false,
            currentRecording: [],
        });

        await playMacro('groove-1');

        expect(executeAppActionMock.mock.calls[0]![0]).toStrictEqual({
            type: 'extractGroove',
            payload: { clipId: 'c1', templateId: undefined, sourceName: 'Lead', subdivision: '1/16' },
        });
        expect(macroStore.value?.macros[0]?.actions[0]).toEqual(recorded);
    });

    it('replays recorded row counteractions using only their public request fields', async () => {
        const rowMacro: Macro = {
            id: 'row-counteractions',
            name: 'Row counteractions',
            actions: [
                {
                    type: 'slipClipContent',
                    payload: {
                        clipId: 'phrase',
                        clipType: 'midi',
                        offset: 0,
                        rowLiftBeats: -8,
                        midiRowCoordinates: { beatDelta: 8, coordinates: [] },
                    },
                },
                {
                    type: 'trimClipStart',
                    payload: {
                        clipId: 'phrase',
                        newStartBeat: 0,
                        audioOffsetBeats: 3,
                        midiOffsetBeats: 7,
                        loopOriginBeat: null,
                        midiRowCoordinates: { beatDelta: -6, coordinates: [] },
                    },
                },
            ],
            createdAt: 0,
        };
        const saved = structuredClone(rowMacro);
        macroStore.set({ macros: [rowMacro], recording: false, currentRecording: [] });
        for (let playback = 0; playback < 2; playback += 1) {
            await playMacro(rowMacro.id);
        }
        const expected = [
            { type: 'slipClipContent', payload: { clipId: 'phrase', clipType: 'midi', offset: 0 } },
            { type: 'trimClipStart', payload: { clipId: 'phrase', newStartBeat: 0 } },
        ];
        expect(executeAppActionMock.mock.calls.map(([action]) => action)).toEqual([...expected, ...expected]);
        expect(macroStore.value?.macros).toEqual([saved]);
    });

    it('replays a recorded section restoration as a fresh append without its list slot', async () => {
        const sectionMacro: Macro = {
            id: 'section-restoration',
            name: 'Section restoration',
            actions: [
                {
                    type: 'addSection',
                    payload: {
                        startBeat: 8,
                        endBeat: 16,
                        name: 'Verse',
                        sectionId: 's1',
                        index: 1,
                        beforeId: 's2',
                        afterId: 's0',
                    },
                },
            ],
            createdAt: 0,
        };
        const saved = structuredClone(sectionMacro);
        macroStore.set({ macros: [sectionMacro], recording: false, currentRecording: [] });

        await playMacro(sectionMacro.id);

        const dispatched = executeAppActionMock.mock.calls[0]![0];
        expect(dispatched.type).toBe('addSection');
        if (dispatched.type !== 'addSection') {
            return;
        }
        expect(dispatched.payload).toMatchObject({ startBeat: 8, endBeat: 16, name: 'Verse' });
        expect(Object.hasOwn(dispatched.payload, 'index')).toBe(false);
        expect(Object.hasOwn(dispatched.payload, 'beforeId')).toBe(false);
        expect(Object.hasOwn(dispatched.payload, 'afterId')).toBe(false);
        expect(macroStore.value?.macros).toEqual([saved]);
    });

    it('replays a recorded marker restoration as a fresh append without its list slot', async () => {
        const markerMacro: Macro = {
            id: 'marker-restoration',
            name: 'Marker restoration',
            actions: [
                {
                    type: 'addMarker',
                    payload: { beat: 8, name: 'Drop', markerId: 'm1', index: 1, beforeId: 'm2', afterId: 'm0' },
                },
            ],
            createdAt: 0,
        };
        const saved = structuredClone(markerMacro);
        macroStore.set({ macros: [markerMacro], recording: false, currentRecording: [] });

        await playMacro(markerMacro.id);

        const dispatched = executeAppActionMock.mock.calls[0]![0];
        expect(dispatched.type).toBe('addMarker');
        if (dispatched.type !== 'addMarker') {
            return;
        }
        expect(dispatched.payload).toMatchObject({ beat: 8, name: 'Drop' });
        expect(Object.hasOwn(dispatched.payload, 'index')).toBe(false);
        expect(Object.hasOwn(dispatched.payload, 'beforeId')).toBe(false);
        expect(Object.hasOwn(dispatched.payload, 'afterId')).toBe(false);
        expect(macroStore.value?.macros).toEqual([saved]);
    });

    it('should no-op when macro id is missing', async () => {
        await playMacro('missing');
        expect(executeAppActionMock).not.toHaveBeenCalled();
    });

    it('should no-op when macroStore value is null', async () => {
        macroStore.set(null);
        await playMacro('play-1');
        expect(executeAppActionMock).not.toHaveBeenCalled();
    });

    it('regenerates automation IDs and remaps later references on every playback', async () => {
        const automationMacro: Macro = {
            id: 'automation-1',
            name: 'Automation steps',
            actions: [
                {
                    type: 'addAutomationLane',
                    payload: {
                        trackId: 'track-1',
                        parameterId: 'gain',
                        parameterName: 'Gain',
                        laneId: 'recorded-lane',
                    },
                },
                {
                    type: 'addAutomationPoint',
                    payload: {
                        laneId: 'recorded-lane',
                        pointId: 'recorded-point',
                        beat: 4,
                        value: 0.5,
                    },
                },
                { type: 'setAutomationLaneEnabled', payload: { laneId: 'recorded-lane', enabled: false } },
                {
                    type: 'removeAutomationPoint',
                    payload: { laneId: 'recorded-lane', pointIndex: 0, pointId: 'recorded-point' },
                },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [automationMacro], recording: false, currentRecording: [] });
        let generatedLaneId = 0;
        let generatedPointId = 0;
        executeAppActionMock.mockImplementation((action) => {
            // The executed add carries its resolved id; playback reads the id
            // back from the action it dispatched.
            if (action.type === 'addAutomationLane') {
                generatedLaneId += 1;
                action.payload.laneId = `replayed-lane-${String(generatedLaneId)}`;
            }
            if (action.type === 'addAutomationPoint') {
                generatedPointId += 1;
                action.payload.pointId = `replayed-point-${String(generatedPointId)}`;
            }
            return Promise.resolve();
        });

        await playMacro('automation-1');
        await playMacro('automation-1');

        expect(executeAppActionMock.mock.calls.map(([action]) => action)).toEqual([
            {
                type: 'addAutomationLane',
                payload: {
                    trackId: 'track-1',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    laneId: 'replayed-lane-1',
                },
            },
            {
                type: 'addAutomationPoint',
                payload: { laneId: 'replayed-lane-1', pointId: 'replayed-point-1', beat: 4, value: 0.5 },
            },
            { type: 'setAutomationLaneEnabled', payload: { laneId: 'replayed-lane-1', enabled: false } },
            {
                type: 'removeAutomationPoint',
                payload: { laneId: 'replayed-lane-1', pointIndex: 0, pointId: 'replayed-point-1' },
            },
            {
                type: 'addAutomationLane',
                payload: {
                    trackId: 'track-1',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    laneId: 'replayed-lane-2',
                },
            },
            {
                type: 'addAutomationPoint',
                payload: { laneId: 'replayed-lane-2', pointId: 'replayed-point-2', beat: 4, value: 0.5 },
            },
            { type: 'setAutomationLaneEnabled', payload: { laneId: 'replayed-lane-2', enabled: false } },
            {
                type: 'removeAutomationPoint',
                payload: { laneId: 'replayed-lane-2', pointIndex: 0, pointId: 'replayed-point-2' },
            },
        ]);
        expect(macroStore.value?.macros[0]?.actions).toEqual(automationMacro.actions);
    });

    it('remaps point IDs embedded in recorded automation restore snapshots', async () => {
        const restoreMacro: Macro = {
            id: 'automation-restore',
            name: 'Automation restore',
            actions: [
                {
                    type: 'addAutomationLane',
                    payload: {
                        trackId: 'track-1',
                        parameterId: 'gain',
                        parameterName: 'Gain',
                        laneId: 'recorded-lane',
                    },
                },
                {
                    type: 'addAutomationPoint',
                    payload: {
                        laneId: 'recorded-lane',
                        pointId: 'recorded-point',
                        beat: 4,
                        value: 0.5,
                    },
                },
                {
                    type: 'restoreAutomationLanePoints',
                    payload: {
                        laneId: 'recorded-lane',
                        points: [
                            {
                                id: 'recorded-point',
                                beat: 4,
                                value: 0.5,
                                curve: 'linear',
                                tension: 0,
                            },
                        ],
                        expectedPoints: [
                            {
                                id: 'recorded-point',
                                beat: 4,
                                value: 0.75,
                                curve: 'linear',
                                tension: 0,
                            },
                        ],
                    },
                },
                {
                    type: 'removeAutomationPoint',
                    payload: { laneId: 'recorded-lane', pointIndex: 0, pointId: 'recorded-point' },
                },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [restoreMacro], recording: false, currentRecording: [] });
        executeAppActionMock.mockImplementation((action) => {
            if (action.type === 'addAutomationLane') {
                action.payload.laneId = 'replayed-lane';
            }
            if (action.type === 'addAutomationPoint') {
                action.payload.pointId = 'replayed-point';
            }
            return Promise.resolve();
        });

        await playMacro(restoreMacro.id);

        expect(executeAppActionMock.mock.calls[2]?.[0]).toEqual({
            type: 'restoreAutomationLanePoints',
            payload: {
                laneId: 'replayed-lane',
                points: [
                    {
                        id: 'replayed-point',
                        beat: 4,
                        value: 0.5,
                        curve: 'linear',
                        tension: 0,
                    },
                ],
                expectedPoints: [
                    {
                        id: 'replayed-point',
                        beat: 4,
                        value: 0.75,
                        curve: 'linear',
                        tension: 0,
                    },
                ],
            },
        });
        expect(executeAppActionMock.mock.calls[3]?.[0]).toMatchObject({
            payload: { laneId: 'replayed-lane', pointId: 'replayed-point' },
        });
    });

    it('maps a folded no-op lane add onto the track-level lane the store already owns', async () => {
        // Production fold: the replayed add is dropped by the handler's noop
        // gate — the dispatch writes nothing and the pre-minted id names no
        // lane — while the track-level lane the track already owns stays in the
        // automation store. The default passive mock models that dispatch
        // exactly (no write-back); the seeded store is the resolution source
        // the recorded id must map onto.
        addAutomationLane('track-1', 'gain', 'Gain', 'existing-lane');
        const noOpLaneMacro: Macro = {
            id: 'automation-existing-lane',
            name: 'Existing automation lane',
            actions: [
                {
                    type: 'addAutomationLane',
                    payload: {
                        trackId: 'track-1',
                        parameterId: 'gain',
                        parameterName: 'Gain',
                        laneId: 'recorded-lane',
                    },
                },
                {
                    type: 'addAutomationPoint',
                    payload: { laneId: 'recorded-lane', pointId: 'recorded-point', beat: 4, value: 0.5 },
                },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [noOpLaneMacro], recording: false, currentRecording: [] });

        await playMacro(noOpLaneMacro.id);

        const laneAction = executeAppActionMock.mock.calls[0]?.[0];
        const mintedLaneId = laneAction?.type === 'addAutomationLane' ? laneAction.payload.laneId : undefined;
        expect(mintedLaneId).toMatch(/^automation-command-/);
        expect(executeAppActionMock.mock.calls[1]?.[0]).toMatchObject({
            type: 'addAutomationPoint',
            payload: { laneId: 'existing-lane' },
        });
    });

    it('should regenerate adjustment IDs and remap later references without mutating the macro', async () => {
        const adjustmentMacro: Macro = {
            id: 'adjustment-1',
            name: 'Adjustment steps',
            actions: [
                {
                    type: 'createAdjustmentLayer',
                    payload: { name: 'Layer', effectType: 'volume', layerId: 'recorded-layer' },
                },
                { type: 'setLayerMix', payload: { layerId: 'recorded-layer', mix: 0.5 } },
                {
                    type: 'addAdjustmentRegion',
                    payload: {
                        layerId: 'recorded-layer',
                        startBeat: 0,
                        endBeat: 4,
                        regionId: 'recorded-region',
                    },
                },
                {
                    type: 'moveAdjustmentRegion',
                    payload: { regionId: 'recorded-region', startBeat: 4, endBeat: 8 },
                },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [adjustmentMacro], recording: false, currentRecording: [] });
        executeAppActionMock.mockImplementation((action) => {
            if (action.type === 'createAdjustmentLayer') {
                action.payload.layerId = 'replayed-layer';
            }
            if (action.type === 'addAdjustmentRegion') {
                action.payload.regionId = 'replayed-region';
            }
            return Promise.resolve();
        });

        await playMacro('adjustment-1');

        expect(executeAppActionMock.mock.calls.map(([action]) => action)).toEqual([
            {
                type: 'createAdjustmentLayer',
                payload: { name: 'Layer', effectType: 'volume', layerId: 'replayed-layer' },
            },
            { type: 'setLayerMix', payload: { layerId: 'replayed-layer', mix: 0.5 } },
            {
                type: 'addAdjustmentRegion',
                payload: {
                    layerId: 'replayed-layer',
                    startBeat: 0,
                    endBeat: 4,
                    regionId: 'replayed-region',
                },
            },
            {
                type: 'moveAdjustmentRegion',
                payload: { regionId: 'replayed-region', startBeat: 4, endBeat: 8 },
            },
        ]);
        expect(macroStore.value?.macros[0]?.actions).toEqual(adjustmentMacro.actions);
    });

    it('regenerates chord IDs and remaps later chord actions on every playback', async () => {
        const chordMacro: Macro = {
            id: 'chords-1',
            name: 'Chord steps',
            actions: [
                {
                    type: 'addChordEvent',
                    payload: { eventId: 'recorded-chord', beat: 0, root: 0, quality: 'major', duration: 4 },
                },
                { type: 'moveChordEvent', payload: { eventId: 'recorded-chord', beat: 8 } },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [chordMacro], recording: false, currentRecording: [] });
        let generatedId = 0;
        executeAppActionMock.mockImplementation((action) => {
            if (action.type === 'addChordEvent') {
                generatedId += 1;
                action.payload.eventId = `replayed-chord-${String(generatedId)}`;
            }
            return Promise.resolve();
        });

        await playMacro('chords-1');
        await playMacro('chords-1');

        const replayedIds = executeAppActionMock.mock.calls.map(([action]) => {
            if (action.type === 'addChordEvent' || action.type === 'moveChordEvent') {
                return action.payload.eventId;
            }
            throw new Error(`Unexpected chord macro action: ${action.type}`);
        });
        expect(replayedIds).toEqual(['replayed-chord-1', 'replayed-chord-1', 'replayed-chord-2', 'replayed-chord-2']);
    });

    it('regenerates recorded marker/section IDs and remaps references on every playback', async () => {
        // A macro recorded with caller-minted marker/section ids (batch-4 undo
        // inverses put them on the payload). Replaying it twice must mint fresh
        // ids per playback — duplicate ids would make a later removeMarker (or
        // an undo of addMarker, whose inverse is removeMarker) delete BOTH
        // entries sharing the id, and duplicate React keys in the marker list.
        const markerMacro: Macro = {
            id: 'markers-1',
            name: 'Marker steps',
            actions: [
                { type: 'addMarker', payload: { beat: 4, name: 'Intro', markerId: 'recorded-marker' } },
                { type: 'setMarkerColor', payload: { markerId: 'recorded-marker', color: '#f00' } },
                {
                    type: 'addSection',
                    payload: { startBeat: 0, endBeat: 8, name: 'Verse', sectionId: 'recorded-section' },
                },
                { type: 'renameSection', payload: { sectionId: 'recorded-section', name: 'Chorus' } },
                { type: 'removeMarker', payload: { markerId: 'recorded-marker' } },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [markerMacro], recording: false, currentRecording: [] });
        let generatedMarkerId = 0;
        let generatedSectionId = 0;
        executeAppActionMock.mockImplementation((action) => {
            if (action.type === 'addMarker') {
                generatedMarkerId += 1;
                action.payload.markerId = `replayed-marker-${String(generatedMarkerId)}`;
            }
            if (action.type === 'addSection') {
                generatedSectionId += 1;
                action.payload.sectionId = `replayed-section-${String(generatedSectionId)}`;
            }
            return Promise.resolve();
        });

        await playMacro('markers-1');
        await playMacro('markers-1');

        expect(executeAppActionMock.mock.calls.map(([action]) => action)).toEqual([
            { type: 'addMarker', payload: { beat: 4, name: 'Intro', markerId: 'replayed-marker-1' } },
            { type: 'setMarkerColor', payload: { markerId: 'replayed-marker-1', color: '#f00' } },
            {
                type: 'addSection',
                payload: { startBeat: 0, endBeat: 8, name: 'Verse', sectionId: 'replayed-section-1' },
            },
            { type: 'renameSection', payload: { sectionId: 'replayed-section-1', name: 'Chorus' } },
            { type: 'removeMarker', payload: { markerId: 'replayed-marker-1' } },
            { type: 'addMarker', payload: { beat: 4, name: 'Intro', markerId: 'replayed-marker-2' } },
            { type: 'setMarkerColor', payload: { markerId: 'replayed-marker-2', color: '#f00' } },
            {
                type: 'addSection',
                payload: { startBeat: 0, endBeat: 8, name: 'Verse', sectionId: 'replayed-section-2' },
            },
            { type: 'renameSection', payload: { sectionId: 'replayed-section-2', name: 'Chorus' } },
            { type: 'removeMarker', payload: { markerId: 'replayed-marker-2' } },
        ]);
        // The stored macro keeps its recorded ids — replay never mutates it.
        expect(macroStore.value?.macros[0]?.actions).toEqual(markerMacro.actions);
    });

    it('regenerates recorded track-alternative IDs and remaps references on every playback', async () => {
        // Batch 5 put caller-minted alternativeIds on createTrackAlternative
        // payloads for undo. Replaying a recorded macro twice must mint fresh
        // ids per playback, or both plays share one alternative id (duplicate
        // React keys; delete/undo would hit both plays' alternatives).
        const alternativeMacro: Macro = {
            id: 'alternatives-1',
            name: 'Alternative steps',
            actions: [
                {
                    type: 'createTrackAlternative',
                    payload: { trackId: 't1', name: 'Take 2', duplicateActive: false, alternativeId: 'recorded-alt' },
                },
                {
                    type: 'renameTrackAlternative',
                    payload: { trackId: 't1', alternativeId: 'recorded-alt', name: 'Take 2 (final)' },
                },
                {
                    type: 'switchTrackAlternative',
                    payload: { trackId: 't1', alternativeId: 'recorded-alt' },
                },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [alternativeMacro], recording: false, currentRecording: [] });
        let generatedId = 0;
        executeAppActionMock.mockImplementation((action) => {
            if (action.type === 'createTrackAlternative') {
                generatedId += 1;
                action.payload.alternativeId = `replayed-alt-${String(generatedId)}`;
            }
            return Promise.resolve();
        });

        await playMacro('alternatives-1');
        await playMacro('alternatives-1');

        expect(executeAppActionMock.mock.calls.map(([action]) => action)).toEqual([
            {
                type: 'createTrackAlternative',
                payload: { trackId: 't1', name: 'Take 2', duplicateActive: false, alternativeId: 'replayed-alt-1' },
            },
            {
                type: 'renameTrackAlternative',
                payload: { trackId: 't1', alternativeId: 'replayed-alt-1', name: 'Take 2 (final)' },
            },
            { type: 'switchTrackAlternative', payload: { trackId: 't1', alternativeId: 'replayed-alt-1' } },
            {
                type: 'createTrackAlternative',
                payload: { trackId: 't1', name: 'Take 2', duplicateActive: false, alternativeId: 'replayed-alt-2' },
            },
            {
                type: 'renameTrackAlternative',
                payload: { trackId: 't1', alternativeId: 'replayed-alt-2', name: 'Take 2 (final)' },
            },
            { type: 'switchTrackAlternative', payload: { trackId: 't1', alternativeId: 'replayed-alt-2' } },
        ]);
        expect(macroStore.value?.macros[0]?.actions).toEqual(alternativeMacro.actions);
    });

    it('remaps fallbackAlternativeId on recorded deleteTrackAlternative payloads (revertAction-recorded create inverse)', async () => {
        // revertAction replays a create's undo inverse without
        // skipMacroRecording, so a recorded macro can contain a
        // deleteTrackAlternative whose fallbackAlternativeId references another
        // recorded create's id. Replay must remap both references or the delete
        // degrades to the first-in-list fallback and restores the wrong active
        // alternative.
        const inverseMacro: Macro = {
            id: 'alternatives-inverse-1',
            name: 'Alternative inverse steps',
            actions: [
                {
                    type: 'createTrackAlternative',
                    payload: { trackId: 't1', name: 'Take 1', duplicateActive: false, alternativeId: 'recorded-alt-a' },
                },
                {
                    type: 'createTrackAlternative',
                    payload: { trackId: 't1', name: 'Take 2', duplicateActive: false, alternativeId: 'recorded-alt-b' },
                },
                {
                    type: 'deleteTrackAlternative',
                    payload: {
                        trackId: 't1',
                        alternativeId: 'recorded-alt-b',
                        fallbackAlternativeId: 'recorded-alt-a',
                    },
                },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [inverseMacro], recording: false, currentRecording: [] });
        let generatedId = 0;
        executeAppActionMock.mockImplementation((action) => {
            if (action.type === 'createTrackAlternative') {
                generatedId += 1;
                action.payload.alternativeId = `replayed-alt-${String(generatedId)}`;
            }
            return Promise.resolve();
        });

        await playMacro('alternatives-inverse-1');
        await playMacro('alternatives-inverse-1');

        expect(executeAppActionMock.mock.calls.map(([action]) => action)).toEqual([
            {
                type: 'createTrackAlternative',
                payload: { trackId: 't1', name: 'Take 1', duplicateActive: false, alternativeId: 'replayed-alt-1' },
            },
            {
                type: 'createTrackAlternative',
                payload: { trackId: 't1', name: 'Take 2', duplicateActive: false, alternativeId: 'replayed-alt-2' },
            },
            {
                type: 'deleteTrackAlternative',
                payload: {
                    trackId: 't1',
                    alternativeId: 'replayed-alt-2',
                    fallbackAlternativeId: 'replayed-alt-1',
                },
            },
            {
                type: 'createTrackAlternative',
                payload: { trackId: 't1', name: 'Take 1', duplicateActive: false, alternativeId: 'replayed-alt-3' },
            },
            {
                type: 'createTrackAlternative',
                payload: { trackId: 't1', name: 'Take 2', duplicateActive: false, alternativeId: 'replayed-alt-4' },
            },
            {
                type: 'deleteTrackAlternative',
                payload: {
                    trackId: 't1',
                    alternativeId: 'replayed-alt-4',
                    fallbackAlternativeId: 'replayed-alt-3',
                },
            },
        ]);
        expect(macroStore.value?.macros[0]?.actions).toEqual(inverseMacro.actions);
    });

    it('regenerates sidechain route IDs and remaps later inverse references on every playback', async () => {
        const sidechainMacro: Macro = {
            id: 'sidechain-route-1',
            name: 'Sidechain route',
            actions: [
                {
                    type: 'addSidechainRoute',
                    payload: {
                        sourceTrackId: 'kick',
                        targetTrackId: 'bass',
                        routeId: 'recorded-route',
                        targetDeviceId: 'compressor-1',
                        targetParameterId: 'threshold',
                        gain: 0.75,
                    },
                },
                {
                    type: 'removeSidechainRoute',
                    payload: {
                        sourceTrackId: 'kick',
                        targetTrackId: 'bass',
                        routeId: 'recorded-route',
                        targetDeviceId: 'compressor-1',
                        targetParameterId: 'threshold',
                        gain: 0.75,
                    },
                },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [sidechainMacro], recording: false, currentRecording: [] });
        let generatedRouteId = 0;
        executeAppActionMock.mockImplementation((action) => {
            if (action.type === 'addSidechainRoute') {
                generatedRouteId += 1;
                action.payload.routeId = `replayed-route-${String(generatedRouteId)}`;
            }
            return Promise.resolve();
        });

        await playMacro('sidechain-route-1');
        await playMacro('sidechain-route-1');

        expect(executeAppActionMock.mock.calls.map(([action]) => action)).toEqual([
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'kick',
                    targetTrackId: 'bass',
                    routeId: 'replayed-route-1',
                    targetDeviceId: 'compressor-1',
                    targetParameterId: 'threshold',
                    gain: 0.75,
                },
            },
            {
                type: 'removeSidechainRoute',
                payload: {
                    sourceTrackId: 'kick',
                    targetTrackId: 'bass',
                    routeId: 'replayed-route-1',
                    targetDeviceId: 'compressor-1',
                    targetParameterId: 'threshold',
                    gain: 0.75,
                },
            },
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'kick',
                    targetTrackId: 'bass',
                    routeId: 'replayed-route-2',
                    targetDeviceId: 'compressor-1',
                    targetParameterId: 'threshold',
                    gain: 0.75,
                },
            },
            {
                type: 'removeSidechainRoute',
                payload: {
                    sourceTrackId: 'kick',
                    targetTrackId: 'bass',
                    routeId: 'replayed-route-2',
                    targetDeviceId: 'compressor-1',
                    targetParameterId: 'threshold',
                    gain: 0.75,
                },
            },
        ]);
        expect(macroStore.value?.macros[0]?.actions).toEqual(sidechainMacro.actions);
    });

    // Each create action's generated id must come from the action the dispatch
    // actually executed (#4817): executeAppAction materializes its own copy of
    // the action and never writes generated ids onto the caller's object. Every
    // row below replays a create-then-edit macro against a passive dispatch
    // mock and requires the edit to address the exact id the create was
    // dispatched with.
    describe('per-mapping generated id remapping', () => {
        it('remaps the recorded automation lane id to the id the dispatched addAutomationLane carries', async () => {
            const laneMacro: Macro = {
                id: 'map-lane-1',
                name: 'Lane create then edit',
                actions: [
                    {
                        type: 'addAutomationLane',
                        payload: {
                            trackId: 'track-1',
                            parameterId: 'gain',
                            parameterName: 'Gain',
                            laneId: 'recorded-lane',
                        },
                    },
                    { type: 'setAutomationLaneEnabled', payload: { laneId: 'recorded-lane', enabled: false } },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [laneMacro], recording: false, currentRecording: [] });

            await playMacro('map-lane-1');

            const createAction = executeAppActionMock.mock.calls[0]?.[0];
            const generatedLaneId =
                createAction?.type === 'addAutomationLane' ? createAction.payload.laneId : undefined;
            expect(generatedLaneId).toMatch(/^automation-command-/);
            expect(executeAppActionMock.mock.calls[1]?.[0]).toMatchObject({
                type: 'setAutomationLaneEnabled',
                payload: { laneId: generatedLaneId },
            });
        });

        it('remaps the recorded automation point id to the id the dispatched addAutomationPoint carries', async () => {
            const pointMacro: Macro = {
                id: 'map-point-1',
                name: 'Point create then edit',
                actions: [
                    {
                        type: 'addAutomationPoint',
                        payload: { laneId: 'recorded-lane', pointId: 'recorded-point', beat: 4, value: 0.5 },
                    },
                    {
                        type: 'removeAutomationPoint',
                        payload: { laneId: 'recorded-lane', pointIndex: 0, pointId: 'recorded-point' },
                    },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [pointMacro], recording: false, currentRecording: [] });

            await playMacro('map-point-1');

            const createAction = executeAppActionMock.mock.calls[0]?.[0];
            const generatedPointId =
                createAction?.type === 'addAutomationPoint' ? createAction.payload.pointId : undefined;
            expect(generatedPointId).toMatch(/^automation-point-command-/);
            expect(executeAppActionMock.mock.calls[1]?.[0]).toMatchObject({
                type: 'removeAutomationPoint',
                payload: { laneId: 'recorded-lane', pointId: generatedPointId },
            });
        });

        it('remaps the recorded sidechain route id to the id the dispatched addSidechainRoute carries', async () => {
            const routeMacro: Macro = {
                id: 'map-route-1',
                name: 'Route create then edit',
                actions: [
                    {
                        type: 'addSidechainRoute',
                        payload: {
                            sourceTrackId: 'kick',
                            targetTrackId: 'bass',
                            routeId: 'recorded-route',
                            targetDeviceId: 'compressor-1',
                            targetParameterId: 'threshold',
                            gain: 0.75,
                        },
                    },
                    {
                        type: 'removeSidechainRoute',
                        payload: {
                            sourceTrackId: 'kick',
                            targetTrackId: 'bass',
                            routeId: 'recorded-route',
                            targetDeviceId: 'compressor-1',
                            targetParameterId: 'threshold',
                            gain: 0.75,
                        },
                    },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [routeMacro], recording: false, currentRecording: [] });

            await playMacro('map-route-1');

            const createAction = executeAppActionMock.mock.calls[0]?.[0];
            const generatedRouteId =
                createAction?.type === 'addSidechainRoute' ? createAction.payload.routeId : undefined;
            expect(generatedRouteId).toMatch(/^sidechain-command-/);
            expect(executeAppActionMock.mock.calls[1]?.[0]).toMatchObject({
                type: 'removeSidechainRoute',
                payload: { routeId: generatedRouteId },
            });
        });

        it('remaps the recorded chord event id to the id the dispatched addChordEvent carries', async () => {
            const chordMacro: Macro = {
                id: 'map-chord-1',
                name: 'Chord create then edit',
                actions: [
                    {
                        type: 'addChordEvent',
                        payload: { eventId: 'recorded-chord', beat: 0, root: 0, quality: 'major', duration: 4 },
                    },
                    { type: 'moveChordEvent', payload: { eventId: 'recorded-chord', beat: 8 } },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [chordMacro], recording: false, currentRecording: [] });

            await playMacro('map-chord-1');

            const createAction = executeAppActionMock.mock.calls[0]?.[0];
            const generatedEventId = createAction?.type === 'addChordEvent' ? createAction.payload.eventId : undefined;
            expect(generatedEventId).toMatch(/^chord-command-/);
            expect(executeAppActionMock.mock.calls[1]?.[0]).toMatchObject({
                type: 'moveChordEvent',
                payload: { eventId: generatedEventId },
            });
        });

        it('remaps the recorded adjustment layer id to the id the dispatched createAdjustmentLayer carries', async () => {
            const layerMacro: Macro = {
                id: 'map-layer-1',
                name: 'Layer create then edit',
                actions: [
                    {
                        type: 'createAdjustmentLayer',
                        payload: { name: 'Layer', effectType: 'volume', layerId: 'recorded-layer' },
                    },
                    { type: 'setLayerMix', payload: { layerId: 'recorded-layer', mix: 0.5 } },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [layerMacro], recording: false, currentRecording: [] });

            await playMacro('map-layer-1');

            const createAction = executeAppActionMock.mock.calls[0]?.[0];
            const generatedLayerId =
                createAction?.type === 'createAdjustmentLayer' ? createAction.payload.layerId : undefined;
            expect(generatedLayerId).toMatch(/^adjustment-layer-command-/);
            expect(executeAppActionMock.mock.calls[1]?.[0]).toMatchObject({
                type: 'setLayerMix',
                payload: { layerId: generatedLayerId },
            });
        });

        it('remaps the recorded adjustment region id to the id the dispatched addAdjustmentRegion carries', async () => {
            const regionMacro: Macro = {
                id: 'map-region-1',
                name: 'Region create then edit',
                actions: [
                    {
                        type: 'addAdjustmentRegion',
                        payload: {
                            layerId: 'recorded-layer',
                            startBeat: 0,
                            endBeat: 4,
                            regionId: 'recorded-region',
                        },
                    },
                    {
                        type: 'moveAdjustmentRegion',
                        payload: { regionId: 'recorded-region', startBeat: 4, endBeat: 8 },
                    },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [regionMacro], recording: false, currentRecording: [] });

            await playMacro('map-region-1');

            const createAction = executeAppActionMock.mock.calls[0]?.[0];
            const generatedRegionId =
                createAction?.type === 'addAdjustmentRegion' ? createAction.payload.regionId : undefined;
            expect(generatedRegionId).toMatch(/^adjustment-region-command-/);
            expect(executeAppActionMock.mock.calls[1]?.[0]).toMatchObject({
                type: 'moveAdjustmentRegion',
                payload: { regionId: generatedRegionId },
            });
        });

        it('remaps the recorded marker id to the id the dispatched addMarker carries', async () => {
            const markerMacro: Macro = {
                id: 'map-marker-1',
                name: 'Marker create then edit',
                actions: [
                    { type: 'addMarker', payload: { beat: 4, name: 'Intro', markerId: 'recorded-marker' } },
                    { type: 'setMarkerColor', payload: { markerId: 'recorded-marker', color: '#f00' } },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [markerMacro], recording: false, currentRecording: [] });

            await playMacro('map-marker-1');

            const createAction = executeAppActionMock.mock.calls[0]?.[0];
            const generatedMarkerId = createAction?.type === 'addMarker' ? createAction.payload.markerId : undefined;
            expect(generatedMarkerId).toMatch(/^marker-command-/);
            expect(executeAppActionMock.mock.calls[1]?.[0]).toMatchObject({
                type: 'setMarkerColor',
                payload: { markerId: generatedMarkerId },
            });
        });

        it('remaps the recorded section id to the id the dispatched addSection carries', async () => {
            const sectionMacro: Macro = {
                id: 'map-section-1',
                name: 'Section create then edit',
                actions: [
                    {
                        type: 'addSection',
                        payload: { startBeat: 0, endBeat: 8, name: 'Verse', sectionId: 'recorded-section' },
                    },
                    { type: 'renameSection', payload: { sectionId: 'recorded-section', name: 'Chorus' } },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [sectionMacro], recording: false, currentRecording: [] });

            await playMacro('map-section-1');

            const createAction = executeAppActionMock.mock.calls[0]?.[0];
            const generatedSectionId = createAction?.type === 'addSection' ? createAction.payload.sectionId : undefined;
            expect(generatedSectionId).toMatch(/^section-command-/);
            expect(executeAppActionMock.mock.calls[1]?.[0]).toMatchObject({
                type: 'renameSection',
                payload: { sectionId: generatedSectionId },
            });
        });

        it('remaps the recorded alternative id to the id the dispatched createTrackAlternative carries', async () => {
            const alternativeMacro: Macro = {
                id: 'map-alternative-1',
                name: 'Alternative create then edit',
                actions: [
                    {
                        type: 'createTrackAlternative',
                        payload: {
                            trackId: 't1',
                            name: 'Take 2',
                            duplicateActive: false,
                            alternativeId: 'recorded-alt',
                        },
                    },
                    {
                        type: 'renameTrackAlternative',
                        payload: { trackId: 't1', alternativeId: 'recorded-alt', name: 'Take 2 (final)' },
                    },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [alternativeMacro], recording: false, currentRecording: [] });

            await playMacro('map-alternative-1');

            const createAction = executeAppActionMock.mock.calls[0]?.[0];
            const generatedAlternativeId =
                createAction?.type === 'createTrackAlternative' ? createAction.payload.alternativeId : undefined;
            expect(generatedAlternativeId).toMatch(/^alternative-command-/);
            expect(executeAppActionMock.mock.calls[1]?.[0]).toMatchObject({
                type: 'renameTrackAlternative',
                payload: { alternativeId: generatedAlternativeId },
            });
        });

        it('replays the lane-then-point macro so the point lands on the lane the replay created', async () => {
            // The issue's repro: with the mapping lost, the point addressed the
            // recorded lane id and replay produced a lane with no points.
            const reproMacro: Macro = {
                id: 'map-repro-1',
                name: 'Lane then point',
                actions: [
                    {
                        type: 'addAutomationLane',
                        payload: {
                            trackId: 'track-1',
                            parameterId: 'gain',
                            parameterName: 'Gain',
                            laneId: 'recorded-lane',
                        },
                    },
                    {
                        type: 'addAutomationPoint',
                        payload: { laneId: 'recorded-lane', pointId: 'recorded-point', beat: 4, value: 0.5 },
                    },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [reproMacro], recording: false, currentRecording: [] });

            await playMacro('map-repro-1');

            const laneAction = executeAppActionMock.mock.calls[0]?.[0];
            const generatedLaneId = laneAction?.type === 'addAutomationLane' ? laneAction.payload.laneId : undefined;
            expect(generatedLaneId).toMatch(/^automation-command-/);
            const pointAction = executeAppActionMock.mock.calls[1]?.[0];
            const generatedPointId =
                pointAction?.type === 'addAutomationPoint' ? pointAction.payload.pointId : undefined;
            expect(generatedPointId).toMatch(/^automation-point-command-/);
            expect(pointAction).toMatchObject({
                type: 'addAutomationPoint',
                payload: { laneId: generatedLaneId, pointId: generatedPointId },
            });
        });

        it('remaps the recorded addClip id onto later moveClip and renameClip while leaving unrecorded clip ids untouched', async () => {
            const clipMacro: Macro = {
                id: 'map-add-clip-1',
                name: 'Add clip then edit',
                actions: [
                    {
                        type: 'addClip',
                        payload: {
                            trackId: 't1',
                            name: 'Seed',
                            type: 'midi',
                            startBeat: 0,
                            endBeat: 4,
                            id: 'recorded-clip',
                        },
                    },
                    {
                        type: 'moveClip',
                        payload: { clipId: 'recorded-clip', trackId: 't1', startBeat: 8 },
                    },
                    {
                        type: 'renameClip',
                        payload: { clipId: 'recorded-clip', name: 'Edited' },
                    },
                    {
                        type: 'renameClip',
                        payload: { clipId: 'existing-clip', name: 'Untouched' },
                    },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [clipMacro], recording: false, currentRecording: [] });

            await playMacro('map-add-clip-1');

            const createAction = executeAppActionMock.mock.calls[0]?.[0];
            const generatedClipId = createAction?.type === 'addClip' ? createAction.payload.id : undefined;
            expect(generatedClipId).toMatch(/^clip-command-/);
            expect(executeAppActionMock.mock.calls[1]?.[0]).toMatchObject({
                type: 'moveClip',
                payload: { clipId: generatedClipId, trackId: 't1', startBeat: 8 },
            });
            expect(executeAppActionMock.mock.calls[2]?.[0]).toMatchObject({
                type: 'renameClip',
                payload: { clipId: generatedClipId, name: 'Edited' },
            });
            expect(executeAppActionMock.mock.calls[3]?.[0]).toMatchObject({
                type: 'renameClip',
                payload: { clipId: 'existing-clip', name: 'Untouched' },
            });
        });

        it('remaps chained duplicateClip, duplicateClipToNextBar, splitClip, and glueClips ids', async () => {
            registerHandlerMap({
                glueClips: {
                    undoable: false,
                    describe: () => ({ label: 'Stub glue' }),
                    execute: () => undefined,
                    materializeCommandArguments: (action) => {
                        action.payload.targetClipId ??= 'clip-glued-replay';
                    },
                },
            });
            try {
                const chainMacro: Macro = {
                    id: 'map-clip-chain-1',
                    name: 'Chain clip creates',
                    actions: [
                        {
                            type: 'duplicateClip',
                            payload: { clipId: 'existing-source', targetClipId: 'recorded-dup-1' },
                        },
                        {
                            type: 'duplicateClipToNextBar',
                            payload: { clipId: 'recorded-dup-1', targetClipId: 'recorded-dup-2' },
                        },
                        {
                            type: 'splitClip',
                            payload: {
                                clipId: 'recorded-dup-2',
                                beat: 6,
                                resolvedBeat: 6,
                                targetNoteIds: ['recorded-note-1'],
                                rightClipId: 'recorded-split-right',
                            },
                        },
                        {
                            type: 'glueClips',
                            payload: {
                                clipIds: ['recorded-dup-1', 'recorded-split-right', 'existing-other'],
                                targetClipId: 'recorded-glued',
                            },
                        },
                        {
                            type: 'renameClip',
                            payload: { clipId: 'recorded-glued', name: 'Glued' },
                        },
                    ],
                    createdAt: 0,
                };
                macroStore.set({ macros: [chainMacro], recording: false, currentRecording: [] });

                await playMacro('map-clip-chain-1');

                const dup1Action = executeAppActionMock.mock.calls[0]?.[0];
                const dup1Id = dup1Action?.type === 'duplicateClip' ? dup1Action.payload.targetClipId : undefined;
                expect(dup1Id).toMatch(/^clip-command-/);

                const dup2Action = executeAppActionMock.mock.calls[1]?.[0];
                expect(dup2Action).toMatchObject({
                    type: 'duplicateClipToNextBar',
                    payload: { clipId: dup1Id },
                });
                const dup2Id =
                    dup2Action?.type === 'duplicateClipToNextBar' ? dup2Action.payload.targetClipId : undefined;
                expect(dup2Id).toMatch(/^clip-command-/);

                const splitAction = executeAppActionMock.mock.calls[2]?.[0];
                expect(splitAction).toMatchObject({
                    type: 'splitClip',
                    payload: { clipId: dup2Id, beat: 6 },
                });
                const splitPayload = splitAction?.type === 'splitClip' ? splitAction.payload : undefined;
                expect(splitPayload?.resolvedBeat).toBeUndefined();
                expect(splitPayload?.targetNoteIds).toBeUndefined();
                const rightId = splitPayload?.rightClipId;
                expect(rightId).toMatch(/^clip-command-/);

                const glueAction = executeAppActionMock.mock.calls[3]?.[0];
                expect(glueAction).toMatchObject({
                    type: 'glueClips',
                    payload: { clipIds: [dup1Id, rightId, 'existing-other'], targetClipId: 'clip-glued-replay' },
                });
                expect(executeAppActionMock.mock.calls[4]?.[0]).toMatchObject({
                    type: 'renameClip',
                    payload: { clipId: 'clip-glued-replay', name: 'Glued' },
                });
            } finally {
                clearHandlerRegistry();
            }
        });

        it('remaps multi-field clip actions moveClips, crossfadeClips, copyMidiArticulations, and assignGrooveTemplate', async () => {
            const multiMacro: Macro = {
                id: 'map-clip-multi-1',
                name: 'Multi-field clip remaps',
                actions: [
                    {
                        type: 'addClip',
                        payload: {
                            trackId: 't1',
                            name: 'A',
                            type: 'midi',
                            startBeat: 0,
                            endBeat: 4,
                            id: 'recorded-a',
                        },
                    },
                    {
                        type: 'addClip',
                        payload: {
                            trackId: 't1',
                            name: 'B',
                            type: 'midi',
                            startBeat: 4,
                            endBeat: 8,
                            id: 'recorded-b',
                        },
                    },
                    {
                        type: 'moveClips',
                        payload: {
                            moves: [
                                { clipId: 'recorded-a', trackId: 't1', startBeat: 8 },
                                { clipId: 'existing-c', trackId: 't1', startBeat: 12 },
                            ],
                            ripple: false,
                        },
                    },
                    {
                        type: 'crossfadeClips',
                        payload: {
                            clipAId: 'recorded-a',
                            clipBId: 'recorded-b',
                            durationBeats: 0.5,
                        },
                    },
                    {
                        type: 'copyMidiArticulations',
                        payload: {
                            trackId: 't1',
                            sourceClipId: 'recorded-a',
                            targetClipId: 'recorded-b',
                            notePairs: [],
                            expectedSourceNotes: [],
                            expectedTargetNotes: [],
                            expectedTrackFrozen: false,
                            expectedSourceClipLocked: false,
                            expectedTargetClipLocked: false,
                        },
                    },
                    {
                        type: 'assignGrooveTemplate',
                        payload: { consumerType: 'clip', consumerId: 'recorded-a', templateId: 'g1', amount: 1 },
                    },
                    {
                        type: 'assignGrooveTemplate',
                        payload: {
                            consumerType: 'yeast-processor',
                            consumerId: 'recorded-a',
                            templateId: 'g1',
                            amount: 1,
                        },
                    },
                ],
                createdAt: 0,
            };
            macroStore.set({ macros: [multiMacro], recording: false, currentRecording: [] });

            await playMacro('map-clip-multi-1');

            const addA = executeAppActionMock.mock.calls[0]?.[0];
            const addB = executeAppActionMock.mock.calls[1]?.[0];
            const idA = addA?.type === 'addClip' ? addA.payload.id : undefined;
            const idB = addB?.type === 'addClip' ? addB.payload.id : undefined;
            expect(idA).toMatch(/^clip-command-/);
            expect(idB).toMatch(/^clip-command-/);

            expect(executeAppActionMock.mock.calls[2]?.[0]).toMatchObject({
                type: 'moveClips',
                payload: {
                    moves: [
                        { clipId: idA, trackId: 't1', startBeat: 8 },
                        { clipId: 'existing-c', trackId: 't1', startBeat: 12 },
                    ],
                    ripple: false,
                },
            });
            expect(executeAppActionMock.mock.calls[3]?.[0]).toMatchObject({
                type: 'crossfadeClips',
                payload: { clipAId: idA, clipBId: idB, durationBeats: 0.5 },
            });
            expect(executeAppActionMock.mock.calls[4]?.[0]).toMatchObject({
                type: 'copyMidiArticulations',
                payload: { sourceClipId: idA, targetClipId: idB },
            });
            expect(executeAppActionMock.mock.calls[5]?.[0]).toMatchObject({
                type: 'assignGrooveTemplate',
                payload: { consumerType: 'clip', consumerId: idA, templateId: 'g1', amount: 1 },
            });
            expect(executeAppActionMock.mock.calls[6]?.[0]).toMatchObject({
                type: 'assignGrooveTemplate',
                payload: { consumerType: 'yeast-processor', consumerId: 'recorded-a', templateId: 'g1', amount: 1 },
            });
        });
    });

    describe('mid-macro conflict refusal reporting', () => {
        it('wraps a step AppActionConflictError with reason into step index, label, and reason', async () => {
            executeAppActionMock
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new AppActionConflictError('toggleLoop', 'Loop region is locked'));

            await expect(playMacro('play-1')).rejects.toThrow(
                'Action conflicts with current project state: playMacro: Step 2 of 2 (Toggle loop) failed: Loop region is locked'
            );
        });

        it('wraps a step AppActionConflictError without reason into a conflict message naming the step', async () => {
            executeAppActionMock
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new AppActionConflictError('toggleLoop'));

            await expect(playMacro('play-1')).rejects.toThrow(
                'Action conflicts with current project state: playMacro: Step 2 of 2 (Toggle loop) conflicts with current project state'
            );
        });

        it('wraps a step AppActionBlockedError subclass using its step label and reason', async () => {
            executeAppActionMock
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new AppActionBlockedError('toggleLoop', 'Recording is in progress'));

            await expect(playMacro('play-1')).rejects.toThrow(
                'Action conflicts with current project state: playMacro: Step 2 of 2 (Toggle loop) failed: Recording is in progress'
            );
        });

        it('propagates reported when a step conflict is reported and rollback succeeds', async () => {
            executeAppActionMock
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new AppActionConflictError('toggleLoop', 'Already shown.', { reported: true }));

            await expect(playMacro('play-1')).rejects.toMatchObject({
                name: 'AppActionConflictError',
                reported: true,
            });
        });

        it('clears reported when a step conflict is reported and rollback fails', async () => {
            vi.spyOn(rollbackMacroModule, 'rollbackMacroAppliedSteps').mockResolvedValueOnce(
                'Step 1: no inverse command to replay'
            );
            executeAppActionMock
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new AppActionConflictError('toggleLoop', 'Already shown.', { reported: true }));

            await expect(playMacro('play-1')).rejects.toMatchObject({
                name: 'AppActionConflictError',
                reported: false,
            });
        });

        it('leaves reported false when a step conflict is not reported', async () => {
            executeAppActionMock
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new AppActionConflictError('toggleLoop', 'Transient detection was cancelled'));

            await expect(playMacro('play-1')).rejects.toMatchObject({
                name: 'AppActionConflictError',
                reported: false,
            });
        });

        it('formats machine-code reasons, admission refusals, and rollback failures truthfully', () => {
            expect(
                formatMacroStepRefusal({
                    action: { type: 'toggleLoop' },
                    stepIndex: 1,
                    totalSteps: 2,
                    error: new AppActionConflictError('toggleLoop', 'clip-not-found'),
                    rollbackFailure: null,
                })
            ).toBe('Step 2 of 2 (Toggle loop) conflicts with current project state');

            expect(
                formatMacroStepRefusal({
                    action: { type: 'toggleLoop' },
                    stepIndex: 0,
                    totalSteps: 3,
                    error: new AppActionAdmissionRefusedError('toggleLoop'),
                    rollbackFailure: null,
                })
            ).toBe("Step 1 of 3 (Toggle loop) failed: the project can't be changed right now");

            expect(
                formatMacroStepRefusal({
                    action: { type: 'toggleLoop' },
                    stepIndex: 1,
                    totalSteps: 2,
                    error: new AppActionConflictError('toggleLoop', 'Target disappeared.'),
                    rollbackFailure: 'Step 1: no inverse command to replay',
                })
            ).toBe(
                'Step 2 of 2 (Toggle loop) failed: Target disappeared; could not roll back earlier steps (Step 1: no inverse command to replay)'
            );
        });
    });
});
