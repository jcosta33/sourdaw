import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { defaultTimelineEditingState, timelineEditingStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    commandTrackDefaultsPort,
    parseVersionedCommandBatchEnvelope,
    parseVersionedCommandEnvelope,
} from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';
import { compilePlannedActionCommandBatch } from '../compilePlannedActionCommandBatch';

const baseContext: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 16,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    tracks: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

function compile(actions: readonly AppAction[], context: ProjectContext, protectedTargetIds?: readonly string[]) {
    return compilePlannedActionCommandBatch({
        actions,
        actionLabels: actions.map((action) => action.type),
        autoCommit: true,
        autoCommitApproval: () => ({ status: 'valid' }),
        context,
        group: { groupId: 'group-1', groupLabel: 'Prompt action' },
        intent: 'Apply the requested changes',
        projectRevision: 'revision-1',
        protectedTargetIds,
        runId: 'run-1',
    });
}

function track(id: string, soloed: boolean): ProjectContext['tracks'][number] {
    return {
        id,
        name: id,
        kind: 'audio',
        muted: false,
        soloed,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
    };
}

beforeEach(() => {
    fillCommandRegisteredPorts();
});

describe('compilePlannedActionCommandBatch', () => {
    beforeEach(() => {
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getAutomationHandlers());
    });

    afterEach(() => {
        clearHandlerRegistry();
        midiStore.set(null);
        timelineEditingStore.set(defaultTimelineEditingState);
    });

    it('binds clearSolos to the exact currently soloed track set', () => {
        const result = compile([{ type: 'clearSolos' }], {
            ...baseContext,
            tracks: [track('track-solo-a', true), track('track-safe', false), track('track-solo-b', true)],
        });
        expect([...result.commandBatch.authority.scope.targetIds].sort()).toEqual(['track-solo-a', 'track-solo-b']);
        expect(result.commandBatch.authority.budgets.maxAffectedTracks).toBe(2);
        const parsedCommand = parseVersionedCommandEnvelope(result.commandEnvelopes[0] ?? '');
        if (parsedCommand.status === 'invalid') {
            throw new Error(parsedCommand.reason);
        }
        expect(JSON.parse(result.commandBatch.serialized)).toMatchObject({
            dynamicEffects: {
                commandEffects: [
                    {
                        commandId: parsedCommand.envelope.commandId,
                        effects: { affectedTrackIds: ['track-solo-a', 'track-solo-b'] },
                    },
                ],
            },
        });
        expect(() =>
            compile(
                [{ type: 'clearSolos' }],
                {
                    ...baseContext,
                    tracks: [track('track-solo-a', true), track('track-safe', false)],
                },
                ['track-solo-a']
            )
        ).toThrow('Dynamic command effects target protected objects: track-solo-a');
    });

    it('binds the command batch project identity independently of the revision it commits against', () => {
        const result = compile([{ type: 'clearSolos' }], {
            ...baseContext,
            tracks: [track('track-solo', true)],
        });

        // The identity answers "same project"; it must stay stable across ordinary mutations even
        // though the revision it is compiled against (`projectRevision: 'revision-1'` in `compile`)
        // changes on every one. Comparing against a fresh capture, rather than a literal, proves the
        // two are no longer the same value while still pinning the identity's shape.
        const identity = captureProjectIdentity();
        expect(JSON.parse(result.commandBatch.serialized)).toMatchObject({
            projectId: identity,
            baseRevision: 'revision-1',
        });
        expect(result.commandBatch.authority.projectId).toBe(identity);
        expect(result.commandBatch.authority.baseRevision).toBe('revision-1');
    });

    it('compiles preview authority without a commit grant or approval binding', () => {
        const result = compilePlannedActionCommandBatch({
            actions: [{ type: 'clearSolos' }],
            actionLabels: ['Clear solos'],
            autoCommit: false,
            context: { ...baseContext, tracks: [track('track-solo', true)] },
            group: { groupId: 'group-preview', groupLabel: 'Preview prompt action' },
            intent: 'Preview the requested changes',
            mode: 'preview',
            projectRevision: 'revision-1',
            runId: 'run-preview',
        });

        expect(JSON.parse(result.commandBatch.serialized)).toMatchObject({ mode: 'preview' });
        expect(result.commandBatch.authority.grants.autoCommit).toBe(false);
        expect(result.commandBatch.approvalBinding).toBeUndefined();
    });

    it.each([-1, 0.5, 1])(
        'rejects an invalid batch-local producer index %s at the batch owner',
        (producerActionIndex) => {
            expect(() =>
                compilePlannedActionCommandBatch({
                    actions: [{ type: 'clearSolos' }],
                    actionCommandGraph: {
                        dependenciesByActionIndex: [[]],
                        batchLocalBindings: [
                            { bindingId: '$fixture', producerActionIndex, producerArgument: 'trackId' },
                        ],
                    },
                    actionLabels: ['Clear solos'],
                    autoCommit: false,
                    context: baseContext,
                    group: { groupId: 'group-invalid-binding', groupLabel: 'Invalid binding' },
                    intent: 'Reject the invalid binding',
                    mode: 'preview',
                    projectRevision: 'revision-1',
                    runId: 'run-invalid-binding',
                })
            ).toThrow('Action command graph contains an invalid batch-local producer');
        }
    );

    it('binds a valid first-command batch-local producer to its compiled command', () => {
        const busId = 'bus-first-producer';
        commandTrackDefaultsPort.setTrackColorProvider(() => '#123456');
        const result = compilePlannedActionCommandBatch({
            actions: [{ type: 'createBus', payload: { name: 'First Producer Bus', busId } }],
            actionCommandGraph: {
                dependenciesByActionIndex: [[]],
                batchLocalBindings: [
                    { bindingId: '$first-producer', producerActionIndex: 0, producerArgument: 'busId' },
                ],
            },
            actionLabels: ['Create First Producer Bus'],
            autoCommit: false,
            context: baseContext,
            group: { groupId: 'group-first-producer', groupLabel: 'First producer binding' },
            intent: 'Create a bus with a batch-local producer binding.',
            mode: 'preview',
            projectRevision: 'revision-1',
            runId: 'run-first-producer',
        });
        const parsed = parseVersionedCommandEnvelope(result.commandEnvelopes[0] ?? '');
        if (parsed.status === 'invalid') {
            throw new Error(parsed.reason);
        }
        const parsedBatch = parseVersionedCommandBatchEnvelope(
            result.commandBatch.serialized,
            result.commandBatch.authority
        );
        if (parsedBatch.status === 'invalid') {
            throw new Error(parsedBatch.reason);
        }
        const [producer] = parsedBatch.envelope.commands;

        expect(parsedBatch.envelope.batchLocalBindings).toEqual([
            {
                bindingId: '$first-producer',
                producerArgument: 'busId',
                producerCommandId: producer?.commandId,
            },
        ]);
        expect(producer?.commandId).toBe(parsed.envelope.commandId);
    });

    it('binds whole-lane automation transforms to the current lane size and owners', () => {
        const result = compile([{ type: 'thinAutomation', payload: { laneId: 'lane-1', tolerance: 0.05 } }], {
            ...baseContext,
            tracks: [track('track-1', false)],
            automationLanes: [
                {
                    id: 'lane-1',
                    trackId: 'track-1',
                    clipId: 'clip-1',
                    parameterId: 'gain',
                    name: 'Gain',
                    enabled: true,
                    minValue: 0,
                    maxValue: 1,
                    points: [
                        { beat: 0, value: 0.5, curve: 'linear' },
                        { beat: 1, value: 0.6, curve: 'linear' },
                        { beat: 2, value: 0.7, curve: 'linear' },
                    ],
                },
            ],
        });
        expect(result.commandBatch.authority.scope.targetIds).toEqual(
            expect.arrayContaining(['lane-1', 'track-1', 'clip-1'])
        );
        expect(result.commandBatch.authority.budgets).toMatchObject({
            maxAffectedTracks: 1,
            maxAffectedClips: 1,
            maxAutomationPoints: 3,
            maxDeletedObjects: 3,
        });
    });

    it('rejects an automation transform when the current lane cannot prove its bound', () => {
        expect(() =>
            compile([{ type: 'reverseAutomation', payload: { laneId: 'missing-lane' } }], baseContext)
        ).toThrow('Cannot prove automation bounds for lane missing-lane');
    });

    it('materializes derived clip identities so split operations can enter an ordered batch', () => {
        const split: AppAction = { type: 'splitClip', payload: { clipId: 'clip-1', beat: 8 } };

        const result = compile([split], baseContext);

        expect(result.commandBatch.serialized).toContain('splitClip');
        expect(result.commandBatch.authority.grants.create).toBe(true);
    });

    it('rejects duplicate operations until every nested identity is materialized', () => {
        const duplicateContext: ProjectContext = {
            ...baseContext,
            tracks: [
                {
                    ...track('track-1', false),
                    clips: [
                        {
                            id: 'clip-1',
                            name: 'Clip 1',
                            type: 'audio',
                            startBeat: 0,
                            endBeat: 4,
                            noteCount: 0,
                        },
                        {
                            id: 'clip-2',
                            name: 'Clip 2',
                            type: 'audio',
                            startBeat: 4,
                            endBeat: 8,
                            noteCount: 0,
                        },
                    ],
                    clipCount: 2,
                },
            ],
            automationLanes: [
                {
                    id: 'lane-clip-1',
                    trackId: 'track-1',
                    clipId: 'clip-1',
                    parameterId: 'gain',
                    name: 'Clip gain',
                    enabled: true,
                    minValue: 0,
                    maxValue: 1,
                    points: [
                        { beat: 0, value: 0.5, curve: 'linear' },
                        { beat: 1, value: 0.6, curve: 'linear' },
                    ],
                },
            ],
        };
        expect(() =>
            compile(
                [
                    { type: 'duplicateClip', payload: { clipId: 'clip-1' } },
                    { type: 'duplicateClipToNextBar', payload: { clipId: 'clip-2' } },
                ],
                duplicateContext
            )
        ).toThrow('Cannot prove dynamic bounds for duplicateClip');
    });

    it('rejects duplicateTrack until its nested result identities are materialized', () => {
        const duplicateTrackContext: ProjectContext = {
            ...baseContext,
            tracks: [
                {
                    ...track('track-1', false),
                    alternativeClipIds: ['clip-hidden'],
                    clips: [
                        {
                            id: 'clip-active',
                            name: 'Active',
                            type: 'audio',
                            startBeat: 0,
                            endBeat: 4,
                            noteCount: 0,
                        },
                    ],
                    clipCount: 1,
                },
            ],
            automationLanes: [
                {
                    id: 'lane-track',
                    trackId: 'track-1',
                    parameterId: 'gain',
                    name: 'Gain',
                    enabled: true,
                    minValue: 0,
                    maxValue: 1,
                    points: [
                        { beat: 0, value: 0.5, curve: 'linear' },
                        { beat: 4, value: 0.8, curve: 'linear' },
                    ],
                },
            ],
        };
        expect(() =>
            compile([{ type: 'duplicateTrack', payload: { trackId: 'track-1' } }], duplicateTrackContext)
        ).toThrow('Cannot prove dynamic bounds for duplicateTrack');
    });

    it('binds clip removal to its MIDI and automation satellites', () => {
        midiStore.set({
            notesByClipId: {
                'clip-remove': [{ id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
            },
            ccByClipId: { 'clip-remove': [{ id: 'cc-1', controller: 1, value: 64, beat: 0, channel: 0 }] },
            pitchBendByClipId: { 'clip-remove': [{ id: 'pb-1', value: 0, beat: 0, channel: 0 }] },
        });
        const context: ProjectContext = {
            ...baseContext,
            tracks: [
                {
                    ...track('track-1', false),
                    clipCount: 1,
                    clips: [
                        {
                            id: 'clip-remove',
                            name: 'Remove',
                            type: 'midi',
                            startBeat: 0,
                            endBeat: 4,
                            noteCount: 1,
                        },
                    ],
                },
            ],
            automationLanes: [
                {
                    id: 'lane-remove',
                    trackId: 'track-1',
                    clipId: 'clip-remove',
                    parameterId: 'gain',
                    name: 'Gain',
                    enabled: true,
                    minValue: 0,
                    maxValue: 1,
                    points: [
                        { beat: 0, value: 0.5, curve: 'linear' },
                        { beat: 2, value: 0.8, curve: 'linear' },
                    ],
                },
            ],
        };

        const result = compile([{ type: 'removeClip', payload: { clipId: 'clip-remove' } }], context);
        expect(result.commandBatch.authority.scope.targetIds).toEqual(
            expect.arrayContaining(['track-1', 'clip-remove', 'lane-remove', 'note-1', 'cc-1', 'pb-1'])
        );
        expect(result.commandBatch.authority.budgets).toMatchObject({
            maxAffectedTracks: 1,
            maxAffectedClips: 1,
            maxAutomationPoints: 2,
            maxDeletedObjects: 7,
        });
        expect(() =>
            compile([{ type: 'removeClip', payload: { clipId: 'clip-remove' } }], context, ['lane-remove'])
        ).toThrow('Dynamic command effects target protected objects: lane-remove');
    });

    it('binds a ripple clip removal to the shifted clip and its automation points', () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: true });
        const context: ProjectContext = {
            ...baseContext,
            tracks: [
                {
                    ...track('track-1', false),
                    clipCount: 2,
                    clips: [
                        { id: 'clip-early', name: 'Early', type: 'audio', startBeat: 0, endBeat: 4, noteCount: 0 },
                        { id: 'clip-later', name: 'Later', type: 'audio', startBeat: 4, endBeat: 8, noteCount: 0 },
                    ],
                },
            ],
            automationLanes: [
                {
                    id: 'lane-later',
                    trackId: 'track-1',
                    clipId: 'clip-later',
                    parameterId: 'gain',
                    name: 'Gain',
                    enabled: true,
                    minValue: 0,
                    maxValue: 1,
                    points: [
                        { beat: 4, value: 0.5, curve: 'linear' },
                        { beat: 5, value: 0.6, curve: 'linear' },
                        { beat: 6, value: 0.7, curve: 'linear' },
                    ],
                },
            ],
        };

        const result = compile([{ type: 'removeClip', payload: { clipId: 'clip-early' } }], context);

        expect(result.commandBatch.authority.scope.targetIds).toEqual(
            expect.arrayContaining(['track-1', 'clip-early', 'clip-later', 'lane-later'])
        );
        expect(result.commandBatch.authority.budgets).toMatchObject({
            maxAffectedClips: 2,
            maxAutomationPoints: 3,
        });
    });

    it('binds the complete track-removal cascade and rejects protected survivor rewrites', () => {
        const removalContext: ProjectContext = {
            ...baseContext,
            tracks: [
                {
                    ...track('track-remove', false),
                    clipCount: 1,
                    deviceCount: 1,
                    clips: [
                        {
                            id: 'clip-remove',
                            name: 'Removed clip',
                            type: 'audio',
                            startBeat: 0,
                            endBeat: 4,
                            noteCount: 0,
                        },
                    ],
                    devices: [{ id: 'device-remove', type: 'builtin-eq', bypassed: false }],
                },
                {
                    ...track('track-survivor', false),
                    outputId: 'track-remove',
                    sends: [{ busId: 'track-remove', level: 0.5, preFader: false }],
                },
            ],
            automationLanes: [
                {
                    id: 'lane-remove',
                    trackId: 'track-remove',
                    parameterId: 'gain',
                    name: 'Gain',
                    enabled: true,
                    minValue: 0,
                    maxValue: 1,
                    points: [
                        { beat: 0, value: 0.5, curve: 'linear' },
                        { beat: 4, value: 0.8, curve: 'linear' },
                    ],
                },
            ],
            sidechainRoutes: [
                {
                    id: 'route-remove',
                    sourceTrackId: 'track-survivor',
                    targetTrackId: 'track-remove',
                    targetDeviceId: 'device-remove',
                    targetParameterId: 'threshold',
                    gain: 1,
                },
            ],
        };
        const action: AppAction = {
            type: 'removeTrack',
            payload: { trackId: 'track-remove', expectedClipIds: ['clip-remove'] },
        };

        expect(() => compile([action], removalContext, ['track-survivor'])).toThrow(
            'Track removal targets protected objects: track-survivor'
        );

        const result = compile([action], removalContext);
        expect(result.commandBatch.authority.scope.targetIds).toEqual(
            expect.arrayContaining([
                'track-remove',
                'track-survivor',
                'clip-remove',
                'device-remove',
                'lane-remove',
                'route-remove',
            ])
        );
        expect(result.commandBatch.authority.budgets).toMatchObject({
            maxAffectedTracks: 2,
            maxAffectedClips: 1,
            maxAutomationPoints: 2,
            maxDeletedObjects: 8,
        });
    });
});
