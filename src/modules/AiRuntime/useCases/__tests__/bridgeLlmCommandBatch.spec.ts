import { afterEach, describe, expect, it } from 'vitest';

import { getPluginById } from '#/modules/Arrangement/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { type CreativeRequestAuthority } from '../../models/CreativeInterpretation';
import { MAX_LLM_ACTIONS_PER_BATCH } from '../../models/LlmActionLimits';
import { type ProjectContext, type ProjectContextTrack } from '../../models/ProjectContext';
import { type ProposalProtectionFacts } from '../../models/ProposalGroundingBasis';
import { SEMANTIC_COMMAND_LIST_MAX_CREATIONS } from '../../models/SemanticCommandList';
import { type PendingAppActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import { admitProposalRefinement, validateRefinedProposalActions } from '../../validators/admitProposalRefinement';
import { readApprovedProtectionFailure } from '../agentRequestOrchestration/readApprovedProtectionFailure';
import { bridgeLlmCommandBatch } from '../bridgeLlmCommandBatch';
import { compileArbitraryCommandList } from '../compileArbitraryCommandList';
import { groundCompiledCommandBatch } from '../groundCompiledCommandBatch';
import { maskTrackReferences } from '../maskTrackReferences';
import { proposalCommandShape } from '../proposalShape/proposalCommandShape';
import { getApplicationProtectedObjects } from '../workflowScopes/getApplicationProtectedObjects';
import { getSharedVocalFxBusesPromptScope } from '../workflowScopes/getSharedVocalFxBusesPromptScope';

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

function makeProjectContext(overrides: Partial<ProjectContext> = {}): ProjectContext {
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
                context: makeProjectContext(),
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
                context: makeProjectContext(),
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
                context: makeProjectContext(),
                calls: [{ name: 'setTrackGain', arguments: { trackId: '$missing', gain: 0.5 } }],
            });
            expect(unknown.actions).toEqual([]);
            expect(unknown.rejections[0]?.reason).toMatch(/unknown batch-local reference/iu);

            const forward = bridgeLlmCommandBatch({
                context: makeProjectContext(),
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
                context: makeProjectContext(),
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
                context: makeProjectContext(),
                calls: [{ name: 'muteTrack', arguments: { trackId: 'track-ghost', muted: true } }],
            });
            expect(missing.actions).toEqual([]);
            expect(missing.rejections[0]?.reason).toMatch(/not a valid/iu);

            const wrongKind = bridgeLlmCommandBatch({
                context: makeProjectContext(),
                calls: [{ name: 'addSend', arguments: { trackId: 'track-drums', busId: 'track-bass', level: 0.5 } }],
            });
            expect(wrongKind.actions).toEqual([]);
            expect(wrongKind.rejections[0]?.reason).toMatch(/not a valid bus/iu);
        });

        it('rejects out-of-bounds device parameter and automation lane values', () => {
            const badParam = bridgeLlmCommandBatch({
                context: makeProjectContext(),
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
                context: makeProjectContext(),
                calls: [{ name: 'addAutomationPoint', arguments: { laneId: 'lane-drums-gain', beat: 2, value: 2.5 } }],
            });
            expect(badLane.actions).toEqual([]);
            expect(badLane.rejections[0]?.reason).toMatch(/out of range/iu);
        });

        it('rejects clip spans and MIDI notes outside bounds', () => {
            const badClip = bridgeLlmCommandBatch({
                context: makeProjectContext(),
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
                context: makeProjectContext(),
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
                context: makeProjectContext(),
                calls: Array.from({ length: MAX_LLM_ACTIONS_PER_BATCH + 1 }, () => ({
                    name: 'muteTrack',
                    arguments: { trackId: 'track-drums', muted: true },
                })),
            });
            expect(overBatch.actions).toEqual([]);
            expect(overBatch.rejections.length).toBeGreaterThan(0);

            const overCreations = bridgeLlmCommandBatch({
                context: makeProjectContext(),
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
                context: makeProjectContext(),
                creativeAuthority: authority,
                calls: [
                    { name: 'addTrack', arguments: { name: 'Track A', kind: 'audio' } },
                    { name: 'addTrack', arguments: { name: 'Track B', kind: 'audio' } },
                ],
            });
            expect(overAuthority.actions).toEqual([]);
            expect(overAuthority.rejections[0]?.reason).toMatch(/creation budget of 1/iu);

            const badMidiGuard = bridgeLlmCommandBatch({
                context: makeProjectContext(),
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
                context: makeProjectContext(),
                protectionFacts: facts,
                calls: [{ name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } }],
            });
            expect(wholeViolation.actions).toEqual([]);
            expect(wholeViolation.rejections[0]?.reason).toContain('Drums');

            const controlViolation = bridgeLlmCommandBatch({
                context: makeProjectContext(),
                protectionFacts: facts,
                calls: [{ name: 'setTrackPan', arguments: { trackId: 'track-bass', pan: -0.5 } }],
            });
            expect(controlViolation.actions).toEqual([]);
            expect(controlViolation.rejections[0]?.reason).toContain('Bass');

            const allowed = bridgeLlmCommandBatch({
                context: makeProjectContext(),
                protectionFacts: facts,
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-bass', gain: 0.6 } }],
            });
            expect(allowed.rejections).toEqual([]);
            expect(allowed.actions).toHaveLength(1);
        });

        it('admits explicit refines matching the pending card and allows free replacement without removal clauses', () => {
            const context = makeProjectContext();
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

    describe('compiled protections, brief locks, authority scope, and edge guards', () => {
        afterEach(() => {
            agentProjectRepairStateStore.set(null);
            projectStore.set(structuredClone(defaultProjectStoreState));
        });

        it('enforces providerProposal.scope.protectedTargetIds even with compilerEvidence and records protectionFacts', () => {
            const context = makeProjectContext();
            const blockedPlan = {
                semantic: { classification: 'simple' as const, uncertainty: [] },
                objective: 'Mute drums',
                constraints: [],
                scope: {
                    targetIds: ['track-drums'],
                    protectedTargetIds: ['track-drums'],
                    targetRanges: [],
                    protectedRanges: [],
                },
                capabilityIds: [],
                assetIds: [],
                alternatives: [],
                validationStrategy: [],
                stoppingConditions: [],
            };
            const compiled = compileArbitraryCommandList({
                calls: [
                    {
                        name: 'command.batch.propose',
                        arguments: {
                            plan: {
                                ...blockedPlan,
                                scope: { ...blockedPlan.scope, protectedTargetIds: [] },
                            },
                            list: {
                                schemaVersion: 1,
                                items: [
                                    {
                                        id: 'item-1',
                                        name: 'muteTrack',
                                        arguments: { muted: true },
                                        selector: {
                                            targetArgument: 'trackId',
                                            entity: 'track',
                                            where: { name: 'Drums' },
                                            quantity: { unit: 'targets', exactly: 1 },
                                        },
                                    },
                                ],
                            },
                        },
                    },
                ],
                context,
                revision: 'rev-1',
            });
            expect(compiled).toMatchObject({ status: 'accepted' });
            if (compiled.status !== 'accepted') {
                return;
            }
            expect(compiled.compilerEvidence?.commands).toHaveLength(1);
            const blocked = groundCompiledCommandBatch({
                prompt: 'mute drums',
                toolCalls: compiled.compilerEvidence?.commands ?? [],
                context,
                workflowCapabilityId: undefined,
                compilerEvidence: compiled.compilerEvidence,
                selectedCompilations: [],
                transformCommands: [],
                transformTargetIds: [],
                creativeAuthority: undefined,
                projectRevision: 'rev-1',
                providerProposal: blockedPlan,
            });
            expect(blocked.status).toBe('rejected');

            const allowedPlan = {
                ...blockedPlan,
                objective: 'Adjust bass',
                scope: {
                    targetIds: ['track-bass'],
                    protectedTargetIds: ['track-drums'],
                    targetRanges: [],
                    protectedRanges: [],
                },
            };
            const allowedCompiled = compileArbitraryCommandList({
                calls: [
                    {
                        name: 'command.batch.propose',
                        arguments: {
                            plan: allowedPlan,
                            list: {
                                schemaVersion: 1,
                                items: [
                                    {
                                        id: 'item-1',
                                        name: 'setTrackGain',
                                        arguments: { gain: 0.6 },
                                        selector: {
                                            targetArgument: 'trackId',
                                            entity: 'track',
                                            where: { name: 'Bass' },
                                            quantity: { unit: 'targets', exactly: 1 },
                                        },
                                    },
                                ],
                            },
                        },
                    },
                ],
                context,
                revision: 'rev-1',
            });
            expect(allowedCompiled.status).toBe('accepted');
            if (allowedCompiled.status !== 'accepted') {
                return;
            }
            const admitted = groundCompiledCommandBatch({
                prompt: 'adjust bass',
                toolCalls: allowedCompiled.compilerEvidence?.commands ?? [],
                context,
                workflowCapabilityId: undefined,
                compilerEvidence: allowedCompiled.compilerEvidence,
                selectedCompilations: [],
                transformCommands: [],
                transformTargetIds: [],
                creativeAuthority: undefined,
                projectRevision: 'rev-1',
                providerProposal: allowedPlan,
            });
            expect(admitted).toMatchObject({
                status: 'grounded',
                protectionFacts: {
                    protectedUnchanged: [{ id: 'track-drums', name: 'Drums' }],
                },
            });
        });

        it('emits protect-object constraints for ProductionBrief.locks and rejects locked-track batches', () => {
            const brief = {
                schemaVersion: 1 as const,
                id: 'brief-1',
                revision: 1,
                vision: 'Tight mix',
                references: [],
                hardConstraints: [],
                preferences: [],
                sectionGoals: [],
                trackRoles: [],
                locks: [
                    {
                        id: 'lock-drums',
                        scope: { kind: 'track' as const, trackId: 'track-drums' },
                        statement: 'Keep drums untouched',
                        createdAt: 1,
                    },
                    {
                        id: 'lock-bass-clip',
                        scope: { kind: 'object' as const, objectType: 'clip' as const, objectId: 'clip-bass' },
                        statement: 'Keep bass clip untouched',
                        createdAt: 1,
                    },
                ],
                decisions: [],
                unresolvedQuestions: [],
                sourceRunLinks: [],
                supersedesBriefId: null,
                supersededByBriefId: null,
                createdAt: 1,
                updatedAt: 1,
            };
            const context = makeProjectContext({ productionBrief: brief });
            projectStore.set({ ...structuredClone(defaultProjectStoreState), productionBrief: brief });

            const rejected = groundCompiledCommandBatch({
                prompt: 'mute drums',
                toolCalls: [{ name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } }],
                context,
                workflowCapabilityId: undefined,
                compilerEvidence: undefined,
                selectedCompilations: [],
                transformCommands: [],
                transformTargetIds: [],
                creativeAuthority: undefined,
                providerProposal: null,
                projectRevision: 'rev-1',
            });
            expect(rejected.status).toBe('rejected');
        });

        it('protects existing tracks during importStemSet via getApplicationProtectedObjects', () => {
            const context = makeProjectContext();
            const protectedObjects = getApplicationProtectedObjects({
                actions: [
                    {
                        type: 'importStemSet',
                        payload: {
                            selectionId: 'sel-1',
                            groupName: 'Stems',
                            projectTempo: 120,
                            folderId: 'folder-stems',
                            stems: [],
                        },
                    },
                ],
                context,
            });
            expect(protectedObjects).toEqual([
                { id: 'track-drums', name: 'Drums' },
                { id: 'track-bass', name: 'Bass' },
                { id: 'bus-drums', name: 'Drum Bus' },
            ]);
        });

        it('checks captured protectionFacts on confirmation snapshots via readApprovedProtectionFailure', () => {
            const baseConfirmation = (
                actions: PendingAppActionConfirmation['approvalSnapshot']['actions'],
                protectionFacts: ProposalProtectionFacts
            ): PendingAppActionConfirmation =>
                ({
                    confirmationId: 'confirm-1',
                    approvalSnapshot: {
                        actions,
                        protectionFacts,
                    },
                }) as unknown as PendingAppActionConfirmation;

            const facts: ProposalProtectionFacts = {
                protectedUnchanged: [{ id: 'track-drums', name: 'Drums' }],
                protectedControls: [],
            };

            const violation = readApprovedProtectionFailure(
                baseConfirmation(
                    [{ type: 'muteTrack', payload: { trackId: 'track-drums', muted: true, expectedMuted: false } }],
                    facts
                )
            );
            expect(violation).toContain('Drums');

            const clean = readApprovedProtectionFailure(
                baseConfirmation(
                    [{ type: 'setTrackGain', payload: { trackId: 'track-bass', gain: 0.6, expectedGain: 0.8 } }],
                    facts
                )
            );
            expect(clean).toBeNull();

            agentProjectRepairStateStore.set({
                status: 'repair-required',
                detectedRevision: 'rev-1',
                audioGraphValid: false,
                projectInvariantsValid: false,
                inspectionAvailable: true,
                rawProjectRetained: true,
                repairCandidates: [],
            });
            const repairBlocked = readApprovedProtectionFailure(
                baseConfirmation(
                    [{ type: 'setTrackGain', payload: { trackId: 'track-bass', gain: 0.6, expectedGain: 0.8 } }],
                    facts
                )
            );
            expect(repairBlocked).toMatch(/needs repair/iu);
        });

        it('enforces creativeAuthority read-only, non-track edit targets, and prohibitions', () => {
            const context = makeProjectContext();
            const baseAuthority = (overrides: Partial<CreativeRequestAuthority>): CreativeRequestAuthority => ({
                schemaVersion: 1,
                authorityId: 'auth-scope',
                catalogId: 'cat-1',
                requestDigest: 'digest-1',
                revision: 'rev-1',
                selection: { trackId: null, clipId: null, clipIds: [], activeView: 'arrange' },
                mode: 'edit',
                targets: [
                    {
                        provenance: 'explicit-reference',
                        objectType: 'track',
                        objectIds: ['track-bass'],
                        parentTrackId: null,
                    },
                ],
                editDimensions: ['processing', 'midi-content', 'arrangement'],
                prohibitions: [],
                creationSlots: [],
                uncertainty: 'none',
                ...overrides,
            });

            const readOnly = bridgeLlmCommandBatch({
                context,
                creativeAuthority: baseAuthority({ mode: 'read-only', targets: [] }),
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-bass', gain: 0.6 } }],
            });
            expect(readOnly.actions).toEqual([]);
            expect(readOnly.rejections[0]?.reason).toMatch(/read-only/iu);

            const unauthorizedDevice = bridgeLlmCommandBatch({
                context,
                creativeAuthority: baseAuthority({}),
                calls: [
                    {
                        name: 'setDeviceParameter',
                        arguments: { deviceId: 'device-comp', paramId: 'comp-threshold', value: -18 },
                    },
                ],
            });
            expect(unauthorizedDevice.actions).toEqual([]);
            expect(unauthorizedDevice.rejections[0]?.reason).toMatch(/does not cover target/iu);

            const unauthorizedLane = bridgeLlmCommandBatch({
                context,
                creativeAuthority: baseAuthority({}),
                calls: [{ name: 'addAutomationPoint', arguments: { laneId: 'lane-drums-gain', beat: 2, value: 0.5 } }],
            });
            expect(unauthorizedLane.actions).toEqual([]);
            expect(unauthorizedLane.rejections[0]?.reason).toMatch(/does not cover target/iu);

            const unauthorizedClip = bridgeLlmCommandBatch({
                context,
                creativeAuthority: baseAuthority({
                    targets: [
                        {
                            provenance: 'explicit-reference',
                            objectType: 'track',
                            objectIds: ['track-drums'],
                            parentTrackId: null,
                        },
                    ],
                }),
                calls: [
                    {
                        name: 'addNotes',
                        arguments: {
                            clipId: 'clip-bass',
                            notes: [{ pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
                        },
                    },
                ],
            });
            expect(unauthorizedClip.actions).toEqual([]);
            expect(unauthorizedClip.rejections[0]?.reason).toMatch(/does not cover target/iu);

            const prohibitedObject = bridgeLlmCommandBatch({
                context,
                creativeAuthority: baseAuthority({
                    prohibitions: [{ kind: 'protect-object', objectId: 'track-bass' }],
                }),
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-bass', gain: 0.5 } }],
            });
            expect(prohibitedObject.actions).toEqual([]);
            expect(prohibitedObject.rejections[0]?.reason).toMatch(/protected/iu);

            const excludedDimension = bridgeLlmCommandBatch({
                context,
                creativeAuthority: baseAuthority({
                    targets: [
                        {
                            provenance: 'explicit-reference',
                            objectType: 'track',
                            objectIds: ['track-drums'],
                            parentTrackId: null,
                        },
                    ],
                    prohibitions: [{ kind: 'exclude-dimension', dimension: 'processing' }],
                }),
                calls: [
                    {
                        name: 'setDeviceParameter',
                        arguments: { deviceId: 'device-comp', paramId: 'comp-threshold', value: -18 },
                    },
                ],
            });
            expect(excludedDimension.actions).toEqual([]);
            expect(excludedDimension.rejections[0]?.reason).toMatch(/excludes the processing edit dimension/iu);

            const audioClipContext = makeProjectContext({
                tracks: [
                    createTrack({
                        id: 'track-drums',
                        name: 'Drums',
                        clips: [
                            {
                                id: 'clip-drums',
                                name: 'Drum Loop',
                                type: 'audio',
                                startBeat: 0,
                                endBeat: 8,
                                noteCount: 0,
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
                ],
            });
            const conditionalMidiRejected = bridgeLlmCommandBatch({
                context: audioClipContext,
                creativeAuthority: baseAuthority({
                    targets: [
                        {
                            provenance: 'explicit-reference',
                            objectType: 'track',
                            objectIds: ['track-bass'],
                            parentTrackId: null,
                        },
                    ],
                    prohibitions: [{ kind: 'exclude-dimension', dimension: 'midi-content' }],
                }),
                calls: [{ name: 'duplicateClip', arguments: { clipId: 'clip-bass' } }],
            });
            expect(conditionalMidiRejected.actions).toEqual([]);
            expect(conditionalMidiRejected.rejections[0]?.reason).toMatch(/excludes the midi-content edit dimension/iu);

            const conditionalAudioAllowed = bridgeLlmCommandBatch({
                context: audioClipContext,
                creativeAuthority: baseAuthority({
                    targets: [
                        {
                            provenance: 'explicit-reference',
                            objectType: 'track',
                            objectIds: ['track-drums'],
                            parentTrackId: null,
                        },
                    ],
                    prohibitions: [{ kind: 'exclude-dimension', dimension: 'midi-content' }],
                }),
                calls: [{ name: 'duplicateClip', arguments: { clipId: 'clip-drums' } }],
            });
            expect(conditionalAudioAllowed.rejections).toEqual([]);
            expect(conditionalAudioAllowed.actions).toHaveLength(1);

            const conditionalMidiTrackRejected = bridgeLlmCommandBatch({
                context,
                creativeAuthority: baseAuthority({
                    mode: 'create',
                    targets: [],
                    creationSlots: [{ objectType: 'track', parentObjectId: null, budget: 1 }],
                    prohibitions: [{ kind: 'exclude-dimension', dimension: 'processing' }],
                }),
                calls: [{ name: 'addTrack', arguments: { name: 'Synth', kind: 'midi' } }],
            });
            expect(conditionalMidiTrackRejected.actions).toEqual([]);
            expect(conditionalMidiTrackRejected.rejections[0]?.reason).toMatch(
                /excludes the processing edit dimension/iu
            );

            const conditionalAudioTrackAllowed = bridgeLlmCommandBatch({
                context,
                creativeAuthority: baseAuthority({
                    mode: 'create',
                    targets: [],
                    creationSlots: [{ objectType: 'track', parentObjectId: null, budget: 1 }],
                    prohibitions: [{ kind: 'exclude-dimension', dimension: 'processing' }],
                }),
                calls: [{ name: 'addTrack', arguments: { name: 'Percussion', kind: 'audio' } }],
            });
            expect(conditionalAudioTrackAllowed.rejections).toEqual([]);
            expect(conditionalAudioTrackAllowed.actions).toHaveLength(1);
        });

        it('enforces protectionFacts and read-only authority on expanded specialized workflows', () => {
            const delayDescriptor = getPluginById('builtin-delay');
            const reverbDescriptor = getPluginById('builtin-reverb');
            expect(delayDescriptor).toBeDefined();
            expect(reverbDescriptor).toBeDefined();
            const toParams = (descriptor: NonNullable<typeof delayDescriptor>, mixId: string) =>
                descriptor.parameters.map((param) => ({
                    id: param.id,
                    name: param.name,
                    type: param.type,
                    value: param.id === mixId ? 0.25 : param.defaultValue,
                    minValue: param.minValue,
                    maxValue: param.maxValue,
                    unit: param.unit,
                }));
            const sharedFxContext = makeProjectContext({
                availableDeviceTypes: [
                    { id: 'builtin-delay', name: 'Delay', parameters: [] },
                    { id: 'builtin-reverb', name: 'Reverb', parameters: [] },
                ],
                tracks: [
                    createTrack({
                        id: 'track-vox-delay',
                        name: 'Lead Vocal',
                        gain: 0.8,
                        pan: 0,
                        devices: [
                            {
                                id: 'dev-delay-1',
                                name: 'Delay',
                                type: 'builtin-delay',
                                bypassed: false,
                                parameters: toParams(delayDescriptor!, 'delay-mix'),
                            },
                        ],
                    }),
                    createTrack({
                        id: 'track-vox-delay-2',
                        name: 'Lead Vocal Double',
                        gain: 0.8,
                        pan: 0,
                        devices: [
                            {
                                id: 'dev-delay-2',
                                name: 'Delay',
                                type: 'builtin-delay',
                                bypassed: false,
                                parameters: toParams(delayDescriptor!, 'delay-mix'),
                            },
                        ],
                    }),
                    createTrack({
                        id: 'track-vox-reverb',
                        name: 'Backing Vocal 1',
                        gain: 0.8,
                        pan: 0,
                        devices: [
                            {
                                id: 'dev-reverb-1',
                                name: 'Reverb',
                                type: 'builtin-reverb',
                                bypassed: false,
                                parameters: toParams(reverbDescriptor!, 'rev-mix'),
                            },
                        ],
                    }),
                    createTrack({
                        id: 'track-vox-reverb-2',
                        name: 'Backing Vocal 2',
                        gain: 0.8,
                        pan: 0,
                        devices: [
                            {
                                id: 'dev-reverb-2',
                                name: 'Reverb',
                                type: 'builtin-reverb',
                                bypassed: false,
                                parameters: toParams(reverbDescriptor!, 'rev-mix'),
                            },
                        ],
                    }),
                ],
            });
            const scope = getSharedVocalFxBusesPromptScope(sharedFxContext, 'rev-1');
            expect(scope.status).toBe('request');
            if (scope.status !== 'request') {
                return;
            }
            const planCalls = scope.capability.orderedToolPlan.map((step) => ({
                name: step.name,
                arguments: step.arguments,
            }));

            const blockedByProtection = bridgeLlmCommandBatch({
                context: sharedFxContext,
                workflowCapabilityId: 'shared-vocal-fx-buses',
                protectionFacts: {
                    protectedUnchanged: [{ id: 'track-vox-delay', name: 'Lead Vocal' }],
                    protectedControls: [],
                },
                calls: planCalls,
            });
            expect(blockedByProtection.actions).toEqual([]);
            expect(blockedByProtection.rejections[0]?.reason).toContain('Lead Vocal');

            const contextWithSends = makeProjectContext({
                ...sharedFxContext,
                tracks: [
                    ...sharedFxContext.tracks,
                    createTrack({
                        id: 'track-drums',
                        name: 'Drums',
                        sends: [{ busId: 'bus-fx-parallel', level: 0.5, preFader: false }],
                    }),
                    createTrack({
                        id: 'bus-fx-parallel',
                        name: 'Parallel Bus',
                        kind: 'bus',
                    }),
                ],
            });
            const scopeWithSends = getSharedVocalFxBusesPromptScope(contextWithSends, 'rev-1');
            expect(scopeWithSends.status).toBe('request');
            if (scopeWithSends.status !== 'request') {
                throw new Error('Expected request scope');
            }
            const sendProtection = scopeWithSends.protectedObjects.find(
                (item) => item.id === 'track-drums:send:bus-fx-parallel'
            );
            expect(sendProtection?.name).toBe('Drums send Parallel Bus level 0.5 post-fader');
            expect(sendProtection?.name).not.toContain('bus-fx-parallel');

            const blockedByReadOnly = bridgeLlmCommandBatch({
                context: sharedFxContext,
                workflowCapabilityId: 'shared-vocal-fx-buses',
                creativeAuthority: {
                    schemaVersion: 1,
                    authorityId: 'auth-ro',
                    catalogId: 'cat-1',
                    requestDigest: 'digest-1',
                    revision: 'rev-1',
                    selection: { trackId: null, clipId: null, clipIds: [], activeView: 'arrange' },
                    mode: 'read-only',
                    targets: [],
                    editDimensions: [],
                    prohibitions: [],
                    creationSlots: [],
                    uncertainty: 'none',
                },
                calls: planCalls,
            });
            expect(blockedByReadOnly.actions).toEqual([]);
            expect(blockedByReadOnly.rejections[0]?.reason).toMatch(/read-only/iu);
        });

        it('rejects NaN automation values and out-of-bounds or NaN parameters on $binding-created devices', () => {
            const context = makeProjectContext();
            const nanLane = bridgeLlmCommandBatch({
                context,
                calls: [
                    {
                        name: 'addAutomationPoint',
                        arguments: { laneId: 'lane-drums-gain', beat: 2, value: Number.NaN },
                    },
                ],
            });
            expect(nanLane.actions).toEqual([]);
            expect(nanLane.rejections[0]?.reason).toMatch(/out of range/iu);

            const oobBoundDevice = bridgeLlmCommandBatch({
                context,
                calls: [
                    {
                        name: 'addDevice',
                        arguments: { trackId: 'track-drums', deviceType: 'builtin-compressor', binding: 'new-comp' },
                    },
                    {
                        name: 'setDeviceParameter',
                        arguments: { deviceId: '$new-comp', paramId: 'comp-threshold', value: 42 },
                    },
                ],
            });
            expect(oobBoundDevice.actions).toEqual([]);
            expect(oobBoundDevice.rejections[0]?.reason).toMatch(/out of bounds/iu);

            const nanBoundDevice = bridgeLlmCommandBatch({
                context,
                calls: [
                    {
                        name: 'addDevice',
                        arguments: { trackId: 'track-drums', deviceType: 'builtin-compressor', binding: 'new-comp' },
                    },
                    {
                        name: 'setDeviceParameter',
                        arguments: { deviceId: '$new-comp', paramId: 'comp-threshold', value: Number.NaN },
                    },
                ],
            });
            expect(nanBoundDevice.actions).toEqual([]);
            expect(nanBoundDevice.rejections[0]?.reason).toMatch(/out of bounds|finite/iu);
        });

        it('rejects stale transformProof.revision or mismatched creativeAuthorityId', () => {
            const context = makeProjectContext();
            const staleRevision = bridgeLlmCommandBatch({
                context,
                projectRevision: 'rev-2',
                transformProof: {
                    revision: 'rev-1',
                    creativeAuthorityId: null,
                    compilations: [],
                },
                calls: [{ name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } }],
            });
            expect(staleRevision.actions).toEqual([]);
            expect(staleRevision.rejections[0]?.reason).toMatch(/Transform compilation does not match/iu);

            const wrongAuthority = bridgeLlmCommandBatch({
                context,
                projectRevision: 'rev-1',
                transformProof: {
                    revision: 'rev-1',
                    creativeAuthorityId: 'auth-other',
                    compilations: [],
                },
                calls: [{ name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } }],
            });
            expect(wrongAuthority.actions).toEqual([]);
            expect(wrongAuthority.rejections[0]?.reason).toMatch(/Transform compilation does not match/iu);
        });

        it('preserves prose across contractions while still masking quoted spans and track names in maskTrackReferences', () => {
            const context = makeProjectContext();
            const prompt = "make it warmer, don't make it brighter, it's too dark";
            expect(maskTrackReferences(prompt, context, ' ')).toBe(prompt);

            const mixed = "don't touch Drums or 'bright lead', it's locked";
            const masked = maskTrackReferences(mixed, context, ' ');
            expect(masked).toContain("don't touch");
            expect(masked).toContain("it's locked");
            expect(masked).not.toContain('Drums');
            expect(masked).not.toContain('bright lead');
        });
    });
});
