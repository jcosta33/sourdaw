import { describe, expect, it } from 'vitest';

import { type CreativeRequestAuthority } from '../../models/CreativeInterpretation';
import { MAX_LLM_ACTIONS_PER_BATCH } from '../../models/LlmActionLimits';
import { type ProjectContext, type ProjectContextTrack } from '../../models/ProjectContext';
import { type ProposalProtectionFacts } from '../../models/ProposalGroundingBasis';
import { SEMANTIC_COMMAND_LIST_MAX_CREATIONS } from '../../models/SemanticCommandList';
import { admitProposalRefinement, validateRefinedProposalActions } from '../../validators/admitProposalRefinement';
import { bridgeLlmCommandBatch } from '../bridgeLlmCommandBatch';
import { proposalCommandShape } from '../proposalShape/proposalCommandShape';

function createTrack(overrides: Partial<ProjectContextTrack> & { id: string; name: string }): ProjectContextTrack {
    return {
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        frozen: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        outputId: 'master',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        sends: [],
        ...overrides,
    };
}

function createContext(overrides: Partial<ProjectContext> = {}): ProjectContext {
    return {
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
        availableDeviceTypes: [
            {
                id: 'builtin-compressor',
                name: 'Compressor',
                parameters: [
                    {
                        id: 'comp-threshold',
                        name: 'Threshold',
                        type: 'float',
                        value: -12,
                        minValue: -60,
                        maxValue: 0,
                        unit: 'dB',
                    },
                ],
            },
        ],
        tracks: [
            createTrack({
                id: 'track-drums',
                name: 'Drums',
                devices: [
                    {
                        id: 'device-comp',
                        name: 'Compressor',
                        type: 'builtin-compressor',
                        bypassed: false,
                        parameters: [
                            {
                                id: 'comp-threshold',
                                name: 'Threshold',
                                type: 'float',
                                value: -12,
                                minValue: -60,
                                maxValue: 0,
                                unit: 'dB',
                            },
                        ],
                    },
                ],
            }),
            createTrack({
                id: 'track-bass',
                name: 'Bass',
                kind: 'midi',
                clips: [
                    {
                        id: 'clip-bass',
                        name: 'Bass Line',
                        type: 'midi',
                        startBeat: 0,
                        endBeat: 8,
                        noteCount: 4,
                    },
                ],
            }),
            createTrack({ id: 'bus-drums', name: 'Drum Bus', kind: 'bus' }),
        ],
        automationLanes: [
            {
                id: 'lane-drums-gain',
                trackId: 'track-drums',
                parameterId: 'gain',
                name: 'Drums Gain',
                enabled: true,
                minValue: 0,
                maxValue: 1,
                points: [],
            },
        ],
        selectedTrackId: 'track-drums',
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'arrange',
        playheadPosition: 0,
        ...overrides,
    };
}

describe('bridgeLlmCommandBatch', () => {
    describe('$binding batch-local creation and resolution', () => {
        it('resolves $binding creation references in order and emits batchLocalActionIdentities', () => {
            const result = bridgeLlmCommandBatch({
                context: createContext(),
                calls: [
                    { name: 'createBus', arguments: { name: 'Parallel Bus', binding: 'par-bus' } },
                    {
                        name: 'addDevice',
                        arguments: { trackId: '$par-bus', deviceType: 'builtin-compressor', binding: 'par-comp' },
                    },
                    { name: 'addSend', arguments: { trackId: 'track-drums', busId: '$par-bus', level: 0.5 } },
                ],
            });

            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(3);
            expect(result.batchLocalActionIdentities).toHaveLength(2);
            expect(result.actionCommandGraph?.dependenciesByActionIndex).toEqual([[], [0], [0]]);
            expect(result.actionCommandGraph?.batchLocalBindings).toMatchObject([
                { bindingId: '$par-bus', producerActionIndex: 0 },
                { bindingId: '$par-comp', producerActionIndex: 1 },
            ]);
        });

        it('rejects duplicate $binding names', () => {
            const result = bridgeLlmCommandBatch({
                context: createContext(),
                calls: [
                    { name: 'createBus', arguments: { name: 'Bus A', binding: 'dup' } },
                    { name: 'createBus', arguments: { name: 'Bus B', binding: 'dup' } },
                ],
            });

            expect(result.actions).toEqual([]);
            expect(result.rejections).toHaveLength(1);
            expect(result.rejections[0]?.reason).toMatch(/duplicate/iu);
        });

        it('rejects unknown and forward $binding references', () => {
            const unknown = bridgeLlmCommandBatch({
                context: createContext(),
                calls: [{ name: 'setTrackGain', arguments: { trackId: '$missing', gain: 0.5 } }],
            });
            expect(unknown.actions).toEqual([]);
            expect(unknown.rejections[0]?.reason).toMatch(/unknown batch-local reference/iu);

            const forward = bridgeLlmCommandBatch({
                context: createContext(),
                calls: [
                    { name: 'setTrackGain', arguments: { trackId: '$later', gain: 0.5 } },
                    { name: 'createBus', arguments: { name: 'Later Bus', binding: 'later' } },
                ],
            });
            expect(forward.actions).toEqual([]);
            expect(forward.rejections[0]?.reason).toMatch(/forward batch-local reference/iu);
        });

        it('rejects bus-name collisions with existing project tracks', () => {
            const result = bridgeLlmCommandBatch({
                context: createContext(),
                calls: [{ name: 'createBus', arguments: { name: 'Drum Bus', binding: 'new-drum-bus' } }],
            });

            expect(result.actions).toEqual([]);
            expect(result.rejections).toHaveLength(1);
            expect(result.rejections[0]?.reason).toMatch(/already exists|collision|name/iu);
        });
    });

    describe('target existence, capabilities, and numeric bounds', () => {
        it('rejects non-existent target IDs and wrong target capabilities', () => {
            const missing = bridgeLlmCommandBatch({
                context: createContext(),
                calls: [{ name: 'muteTrack', arguments: { trackId: 'track-ghost', muted: true } }],
            });
            expect(missing.actions).toEqual([]);
            expect(missing.rejections[0]?.reason).toMatch(/not a valid/iu);

            const wrongKind = bridgeLlmCommandBatch({
                context: createContext(),
                calls: [{ name: 'addSend', arguments: { trackId: 'track-drums', busId: 'track-bass', level: 0.5 } }],
            });
            expect(wrongKind.actions).toEqual([]);
            expect(wrongKind.rejections[0]?.reason).toMatch(/not a valid bus/iu);
        });

        it('rejects out-of-bounds device parameter and automation lane values', () => {
            const badParam = bridgeLlmCommandBatch({
                context: createContext(),
                calls: [
                    {
                        name: 'setDeviceParameter',
                        arguments: { deviceId: 'device-comp', paramId: 'comp-threshold', value: 24 },
                    },
                ],
            });
            expect(badParam.actions).toEqual([]);
            expect(badParam.rejections[0]?.reason).toMatch(/out of bounds/iu);

            const badLane = bridgeLlmCommandBatch({
                context: createContext(),
                calls: [{ name: 'addAutomationPoint', arguments: { laneId: 'lane-drums-gain', beat: 2, value: 2.5 } }],
            });
            expect(badLane.actions).toEqual([]);
            expect(badLane.rejections[0]?.reason).toMatch(/out of range/iu);
        });

        it('rejects clip spans and MIDI notes outside bounds', () => {
            const badClip = bridgeLlmCommandBatch({
                context: createContext(),
                calls: [
                    {
                        name: 'addClip',
                        arguments: { trackId: 'track-bass', startBeat: 0, endBeat: 9_999, name: 'Huge' },
                    },
                ],
            });
            expect(badClip.actions).toEqual([]);
            expect(badClip.rejections).toHaveLength(1);

            const badNotes = bridgeLlmCommandBatch({
                context: createContext(),
                calls: [
                    {
                        name: 'addClip',
                        arguments: { trackId: 'track-bass', startBeat: 0, endBeat: 4, name: 'Four', binding: 'c' },
                    },
                    {
                        name: 'addNotes',
                        arguments: {
                            clipId: '$c',
                            notes: [{ pitch: 60, startBeat: 6, duration: 1, velocity: 100 }],
                        },
                    },
                ],
            });
            expect(badNotes.actions).toEqual([]);
            expect(badNotes.rejections).toHaveLength(1);
        });

        it('enforces batch size, creation budgets, authority track budgets, and selective MIDI clip guard', () => {
            const overBatch = bridgeLlmCommandBatch({
                context: createContext(),
                calls: Array.from({ length: MAX_LLM_ACTIONS_PER_BATCH + 1 }, () => ({
                    name: 'muteTrack',
                    arguments: { trackId: 'track-drums', muted: true },
                })),
            });
            expect(overBatch.actions).toEqual([]);
            expect(overBatch.rejections.length).toBeGreaterThan(0);

            const overCreations = bridgeLlmCommandBatch({
                context: createContext(),
                calls: Array.from({ length: SEMANTIC_COMMAND_LIST_MAX_CREATIONS + 1 }, (_v, i) => ({
                    name: 'addTrack',
                    arguments: { name: `Track ${String(i)}`, kind: 'audio' },
                })),
            });
            expect(overCreations.actions).toEqual([]);
            expect(overCreations.rejections[0]?.reason).toMatch(/more than 12 project objects/iu);

            const authority: CreativeRequestAuthority = {
                schemaVersion: 1,
                authorityId: 'auth-1',
                catalogId: 'cat-1',
                requestDigest: 'digest-1',
                revision: 'rev-1',
                selection: { trackId: null, clipId: null, clipIds: [], activeView: 'arrange' },
                mode: 'create',
                targets: [],
                editDimensions: ['arrangement'],
                prohibitions: [],
                creationSlots: [{ objectType: 'track', parentObjectId: null, budget: 1 }],
                uncertainty: 'none',
            };
            const overAuthority = bridgeLlmCommandBatch({
                context: createContext(),
                creativeAuthority: authority,
                calls: [
                    { name: 'addTrack', arguments: { name: 'Track A', kind: 'audio' } },
                    { name: 'addTrack', arguments: { name: 'Track B', kind: 'audio' } },
                ],
            });
            expect(overAuthority.actions).toEqual([]);
            expect(overAuthority.rejections[0]?.reason).toMatch(/creation budget of 1/iu);

            const badMidiGuard = bridgeLlmCommandBatch({
                context: createContext(),
                midiNoteEditClipId: 'clip-other',
                calls: [{ name: 'editMidiNotes', arguments: { clipId: 'clip-bass', operations: [] } }],
            });
            expect(badMidiGuard.actions).toEqual([]);
            expect(badMidiGuard.rejections[0]?.reason).toMatch(/clip guard/iu);
        });
    });

    describe('structured protectionFacts and refinement admission', () => {
        it('rejects commands mutating structured protectedUnchanged objects or protectedControls', () => {
            const facts: ProposalProtectionFacts = {
                protectedUnchanged: [{ id: 'track-drums', name: 'Drums' }],
                protectedControls: [{ trackId: 'track-bass', operations: ['setTrackPan'] }],
            };

            const wholeViolation = bridgeLlmCommandBatch({
                context: createContext(),
                protectionFacts: facts,
                calls: [{ name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } }],
            });
            expect(wholeViolation.actions).toEqual([]);
            expect(wholeViolation.rejections[0]?.reason).toContain('Drums');

            const controlViolation = bridgeLlmCommandBatch({
                context: createContext(),
                protectionFacts: facts,
                calls: [{ name: 'setTrackPan', arguments: { trackId: 'track-bass', pan: -0.5 } }],
            });
            expect(controlViolation.actions).toEqual([]);
            expect(controlViolation.rejections[0]?.reason).toContain('Bass');

            const allowed = bridgeLlmCommandBatch({
                context: createContext(),
                protectionFacts: facts,
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-bass', gain: 0.6 } }],
            });
            expect(allowed.rejections).toEqual([]);
            expect(allowed.actions).toHaveLength(1);
        });

        it('admits explicit refines matching the pending card and allows free replacement without removal clauses', () => {
            const context = createContext();
            expect(
                admitProposalRefinement('confirm-1', {
                    requests: [],
                    pendingProposal: {
                        runId: 'run-1',
                        confirmationId: 'confirm-1',
                        batchPosition: null,
                        commands: [],
                    },
                    lastCommit: null,
                })
            ).toEqual({ status: 'refines', confirmationId: 'confirm-1' });

            expect(admitProposalRefinement('confirm-1', null).status).toBe('refused');

            const facts: ProposalProtectionFacts = {
                protectedUnchanged: [{ id: 'track-drums', name: 'Drums' }],
                protectedControls: [],
            };
            const protection = {
                facts,
                readTouchedObjectIds: (type: string, payload: Readonly<Record<string, unknown>>) =>
                    proposalCommandShape.touchedObjectIds(type, payload, context),
                readControlOwnerIds: (type: string, payload: Readonly<Record<string, unknown>>) =>
                    proposalCommandShape.controlOwnerIds(type, payload, context),
                readControlOperations: (type: string, payload: Readonly<Record<string, unknown>>, trackId: string) =>
                    proposalCommandShape.controlOperations(type, payload, context, trackId),
            };

            expect(
                validateRefinedProposalActions({
                    actions: [{ type: 'setTrackGain', payload: { trackId: 'track-bass', gain: 0.5 } }],
                    context,
                    protection,
                })
            ).toEqual({ status: 'valid' });

            expect(
                validateRefinedProposalActions({
                    actions: [{ type: 'muteTrack', payload: { trackId: 'track-drums', muted: true } }],
                    context,
                    protection,
                }).status
            ).toBe('refused');
        });
    });
});
