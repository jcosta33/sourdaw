import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { fillCommandRegisteredPorts } from '../../__tests__/fillRegisteredPorts';
import { type CommandBatchAuthority } from '../../models/VersionedCommandBatchEnvelope';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import {
    registerInMemoryCommandBatchIdempotency,
    resetUnwiredProjectCommandBatchLedger,
} from '../../testing/registerInMemoryCommandBatchIdempotency';
import { commandBatchPreflightPort } from '../commandBatchPreflightPort';
import { commandProjectRevisionPort } from '../commandProjectRevisionPort';
import { compileVersionedCommandBatchEnvelope } from '../compileVersionedCommandBatchEnvelope';
import { createExecutionCommandEnvelope } from '../createExecutionCommandEnvelope';
import { parseProviderVersionedCommandBatchEnvelope } from '../parseProviderVersionedCommandBatchEnvelope';
import { parseVersionedCommandBatchEnvelope } from '../parseVersionedCommandBatchEnvelope';
import { parseVersionedCommandEnvelope } from '../parseVersionedCommandEnvelope';
import { resolveVersionedCommandBatchBindings } from '../resolveVersionedCommandBatchBindings';
import { serializeVersionedCommandBatchEnvelope } from '../serializeVersionedCommandBatchEnvelope';
import { serializeVersionedCommandEnvelope } from '../serializeVersionedCommandEnvelope';

import { executeApprovedVersionedCommandBatchEnvelope as executeVersionedCommandBatchEnvelope } from './commandApprovalTestFixture';

/**
 * The linear amplitude a fixture action states. Level commands accept decibel
 * forms too, so the field is optional on the payload; these fixtures always
 * state an amplitude, and a missing one is a broken fixture rather than a
 * silent zero.
 */
const withheldFixture = vi.hoisted(() => ({ enabled: false }));
vi.mock('../isProviderWithheldAppActionType', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../isProviderWithheldAppActionType')>();
    return {
        isProviderWithheldAppActionType: (type: string) => {
            if (type === 'setYeastProcessorBypass' && withheldFixture.enabled) {
                return true;
            }
            return actual.isProviderWithheldAppActionType(type);
        },
    };
});

function statedLinearGain(payload: { gain?: number }): number {
    if (payload.gain === undefined) {
        throw new Error('Expected the action to state a linear amplitude');
    }
    return payload.gain;
}

const GAIN_COMMAND_ID = '11111111-1111-4111-8111-111111111111';
const PAN_COMMAND_ID = '22222222-2222-4222-8222-222222222222';

function actionCommand(input: { action: AppAction; commandId: string; dependencyIds?: readonly string[] }) {
    return {
        ...createExecutionCommandEnvelope({
            action: input.action,
            dependencyIds: input.dependencyIds,
            expectedEffect: `Execute ${input.action.type}`,
            normalizedProjectRevision: 'revision-1',
        }).envelope,
        commandId: input.commandId,
    };
}

function command(input: {
    commandId: string;
    dependencyIds?: readonly string[];
    operation: 'setTrackGain' | 'setTrackPan';
    targetId: string;
    value: number;
}) {
    const action =
        input.operation === 'setTrackGain'
            ? ({
                  type: 'setTrackGain',
                  payload: { trackId: input.targetId, gain: input.value, expectedGain: 1 },
              } as const)
            : ({
                  type: 'setTrackPan',
                  payload: { trackId: input.targetId, pan: input.value, expectedPan: 0 },
              } as const);
    return actionCommand({ action, commandId: input.commandId, dependencyIds: input.dependencyIds });
}

function batch(overrides: Record<string, unknown> = {}) {
    const commands = [
        command({ commandId: GAIN_COMMAND_ID, operation: 'setTrackGain', targetId: 'track-vocal', value: 0.8 }),
        command({
            commandId: PAN_COMMAND_ID,
            dependencyIds: [GAIN_COMMAND_ID],
            operation: 'setTrackPan',
            targetId: 'track-guitar',
            value: -0.2,
        }),
    ];
    return {
        schemaVersion: 1,
        runId: 'run-1',
        batchId: 'batch-1',
        projectId: 'project-1',
        baseRevision: 'revision-1',
        idempotencyKey: 'idempotency-1',
        intent: 'Balance vocal and guitar',
        mode: 'preview',
        scope: {
            targetIds: ['track-vocal', 'track-guitar'],
            targetRanges: [],
            protectedTargetIds: ['track-drums'],
            protectedRanges: [{ startBeat: 32, endBeat: 48 }],
        },
        preconditions: [
            { kind: 'project-revision', value: 'revision-1' },
            { kind: 'targets-exist', targetIds: ['track-vocal', 'track-guitar'] },
        ],
        commands,
        postconditions: [
            { kind: 'project-invariants-valid' },
            { kind: 'audio-graph-valid' },
            { kind: 'targets-unchanged', targetIds: ['track-drums'] },
        ],
        dependencies: [{ commandId: PAN_COMMAND_ID, dependsOn: [GAIN_COMMAND_ID] }],
        batchLocalBindings: [],
        grants: {
            allowedOperationPrefixes: ['setTrack'],
            create: false,
            delete: false,
            routing: false,
            tempo: false,
            master: false,
            file: false,
            audioUpload: false,
            remoteGeneration: false,
            autoCommit: false,
        },
        budgets: {
            maxCommands: 2,
            maxCreatedTracks: 0,
            maxDeletedObjects: 0,
            maxAffectedTracks: 2,
            maxAffectedClips: 0,
            maxAutomationPoints: 0,
            maxImportedAssets: 0,
            maxRenderJobs: 0,
        },
        ...overrides,
    };
}

function authority(input: ReturnType<typeof batch>): CommandBatchAuthority {
    return {
        projectId: input.projectId,
        baseRevision: input.baseRevision,
        scope: input.scope,
        grants: input.grants,
        budgets: input.budgets,
    };
}

function splitBatchReceipt(result: Awaited<ReturnType<typeof executeVersionedCommandBatchEnvelope>>) {
    if (!('receipt' in result)) {
        throw new Error('Expected a verified batch receipt');
    }
    const { receipt, ...execution } = result;
    return { execution, receipt };
}

describe('command batch contract', () => {
    beforeEach(() => {
        withheldFixture.enabled = false;
        resetUnwiredProjectCommandBatchLedger();
        registerInMemoryCommandBatchIdempotency();
        fillCommandRegisteredPorts();
    });

    afterEach(() => {
        clearHandlerRegistry();
    });

    it('keeps local decoding while refusing a well-formed withheld command at the provider entry', () => {
        const entry = actionCommand({
            action: {
                type: 'setYeastProcessorBypass',
                payload: { processorId: 'yeast-1', bypassed: true, expectedBypassed: false },
            },
            commandId: GAIN_COMMAND_ID,
        });
        const compiled = compileVersionedCommandBatchEnvelope({
            runId: 'baseline-run',
            batchId: 'baseline-batch',
            projectId: 'project-1',
            baseRevision: 'revision-1',
            intent: 'Baseline',
            commands: [JSON.stringify(entry)],
        });
        expect(parseVersionedCommandBatchEnvelope(compiled.serialized).status).toBe('valid');
        expect(parseProviderVersionedCommandBatchEnvelope(compiled.serialized)).toEqual({
            status: 'invalid',
            reason: 'Yeast provider command requires an explicit stable device ID.',
        });
        const addressed = actionCommand({
            action: {
                type: 'setYeastProcessorBypass',
                payload: { deviceId: 'device-a', processorId: 'yeast-1', bypassed: true, expectedBypassed: false },
            },
            commandId: GAIN_COMMAND_ID,
        });
        const addressedBatch = compileVersionedCommandBatchEnvelope({
            runId: 'addressed-run',
            batchId: 'addressed-batch',
            projectId: 'project-1',
            baseRevision: 'revision-1',
            intent: 'Addressed',
            commands: [JSON.stringify(addressed)],
        });
        expect(parseProviderVersionedCommandBatchEnvelope(addressedBatch.serialized).status).toBe('valid');
        withheldFixture.enabled = true;
        expect(parseProviderVersionedCommandBatchEnvelope(addressedBatch.serialized)).toEqual({
            status: 'invalid',
            reason: 'Command operation is withheld from provider input: setYeastProcessorBypass',
        });
        withheldFixture.enabled = false;
        expect(parseProviderVersionedCommandBatchEnvelope(JSON.stringify(batch())).status).toBe('valid');
    });

    it('records app-prefixed Yeast add IDs only for prompt compilation', () => {
        const action: AppAction = {
            type: 'addYeastProcessor',
            payload: {
                deviceId: 'device-a',
                processorId: 'yeast-processor-11111111-1111-4111-8111-111111111111',
                type: 'chord',
                name: 'Chord',
            },
        };
        const manual = createExecutionCommandEnvelope({
            action,
            expectedEffect: 'Add',
            normalizedProjectRevision: 'revision-1',
        }).envelope;
        const prompt = createExecutionCommandEnvelope({
            action,
            expectedEffect: 'Add',
            normalizedProjectRevision: 'revision-1',
            options: { source: 'prompt' },
        }).envelope;
        expect(manual.applicationAssignedIds).toEqual([]);
        expect(prompt.applicationAssignedIds).toEqual([{ argument: 'processorId', value: action.payload.processorId }]);
        expect(parseVersionedCommandEnvelope(JSON.stringify(manual)).status).toBe('valid');
        expect(parseVersionedCommandEnvelope(JSON.stringify(prompt)).status).toBe('valid');
    });

    it('accepts one complete schema-versioned ordered batch', () => {
        const parsed = parseVersionedCommandBatchEnvelope(JSON.stringify(batch()));
        if (parsed.status === 'invalid') {
            throw new Error(parsed.reason);
        }

        expect(parsed).toMatchObject({
            status: 'valid',
            envelope: {
                runId: 'run-1',
                batchId: 'batch-1',
                mode: 'preview',
                commands: [{ commandId: GAIN_COMMAND_ID }, { commandId: PAN_COMMAND_ID }],
            },
        });
        expect(parseVersionedCommandBatchEnvelope(serializeVersionedCommandBatchEnvelope(parsed.envelope))).toEqual(
            parsed
        );
    });

    it('compiles application-owned batch authority from materialized commands', () => {
        const compiled = compileVersionedCommandBatchEnvelope({
            runId: 'run-compiled',
            batchId: 'batch-compiled',
            projectId: 'project-1',
            baseRevision: 'revision-1',
            intent: 'Balance vocal and guitar',
            commands: batch().commands.map((entry) => JSON.stringify(entry)),
            protectedTargetIds: ['track-drums'],
        });
        const parsed = parseVersionedCommandBatchEnvelope(compiled.serialized, compiled.authority);
        if (parsed.status === 'invalid') {
            throw new Error(parsed.reason);
        }

        expect(parsed.envelope).toMatchObject({
            schemaVersion: 1,
            runId: 'run-compiled',
            batchId: 'batch-compiled',
            projectId: 'project-1',
            baseRevision: 'revision-1',
            idempotencyKey: 'run-compiled:batch-compiled:revision-1',
            intent: 'Balance vocal and guitar',
            mode: 'commit',
            scope: {
                targetIds: ['track-vocal', 'track-guitar'],
                targetRanges: [],
                protectedTargetIds: ['track-drums'],
                protectedRanges: [],
            },
            preconditions: [
                { kind: 'project-revision', value: 'revision-1' },
                { kind: 'targets-exist', targetIds: ['track-vocal', 'track-guitar'] },
            ],
            postconditions: [
                { kind: 'project-invariants-valid' },
                { kind: 'audio-graph-valid' },
                { kind: 'targets-unchanged', targetIds: ['track-drums'] },
            ],
            dependencies: [{ commandId: PAN_COMMAND_ID, dependsOn: [GAIN_COMMAND_ID] }],
            grants: {
                allowedOperationPrefixes: ['setTrackGain', 'setTrackPan'],
                create: false,
                delete: false,
                routing: false,
                tempo: false,
                master: false,
                file: false,
                audioUpload: false,
                remoteGeneration: false,
                autoCommit: false,
            },
            budgets: {
                maxCommands: 2,
                maxCreatedTracks: 0,
                maxDeletedObjects: 0,
                maxAffectedTracks: 2,
                maxAffectedClips: 0,
                maxAutomationPoints: 0,
                maxImportedAssets: 0,
                maxRenderJobs: 0,
            },
        });
        expect(compiled.authority).toEqual({
            projectId: parsed.envelope.projectId,
            baseRevision: parsed.envelope.baseRevision,
            scope: parsed.envelope.scope,
            grants: parsed.envelope.grants,
            budgets: parsed.envelope.budgets,
        });
    });

    it('keeps a created device parameter in scope without requiring it before the batch', () => {
        const addDeviceCommand = actionCommand({
            action: {
                type: 'addDevice',
                payload: {
                    trackId: 'track-bus',
                    deviceType: 'builtin-filter',
                    deviceId: 'device-filter',
                },
            },
            commandId: GAIN_COMMAND_ID,
        });
        const setParameterCommand = actionCommand({
            action: {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'device-filter',
                    expectedDeviceType: 'builtin-filter',
                    paramId: 'filter-type',
                    value: 1,
                },
            },
            commandId: PAN_COMMAND_ID,
            dependencyIds: [GAIN_COMMAND_ID],
        });

        const compiled = compileVersionedCommandBatchEnvelope({
            runId: 'run-device-parameter',
            batchId: 'batch-device-parameter',
            projectId: 'project-1',
            baseRevision: 'revision-1',
            intent: 'Create and configure a filter',
            commands: [JSON.stringify(addDeviceCommand), JSON.stringify(setParameterCommand)],
        });
        const parsed = parseVersionedCommandBatchEnvelope(compiled.serialized, compiled.authority);
        if (parsed.status === 'invalid') {
            throw new Error(parsed.reason);
        }

        expect(parsed.envelope.scope.targetIds).toEqual(['track-bus', 'device-filter']);
        expect(parsed.envelope.preconditions).toContainEqual({ kind: 'targets-exist', targetIds: ['track-bus'] });
        expect(parsed.envelope.preconditions).toContainEqual({ kind: 'targets-absent', targetIds: ['device-filter'] });
    });

    it('still requires an existing device parameter before the batch', () => {
        const setParameterCommand = actionCommand({
            action: {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'device-filter',
                    expectedDeviceType: 'builtin-filter',
                    paramId: 'filter-type',
                    value: 1,
                },
            },
            commandId: GAIN_COMMAND_ID,
        });

        const compiled = compileVersionedCommandBatchEnvelope({
            runId: 'run-existing-device-parameter',
            batchId: 'batch-existing-device-parameter',
            projectId: 'project-1',
            baseRevision: 'revision-1',
            intent: 'Configure an existing filter',
            commands: [JSON.stringify(setParameterCommand)],
        });
        const parsed = parseVersionedCommandBatchEnvelope(compiled.serialized, compiled.authority);
        if (parsed.status === 'invalid') {
            throw new Error(parsed.reason);
        }

        expect(parsed.envelope.scope.targetIds).toEqual(['device-filter', 'filter-type']);
        expect(parsed.envelope.preconditions).toContainEqual({
            kind: 'targets-exist',
            targetIds: ['device-filter', 'filter-type'],
        });
    });

    it('requires application-owned cascade bounds for track removal', () => {
        const removeTrackCommand = actionCommand({
            action: {
                type: 'removeTrack',
                payload: {
                    trackId: 'track-empty',
                    expectedKind: 'audio',
                    expectedMuted: true,
                    expectedClipIds: ['clip-guard'],
                    expectedAlternativeClipIds: ['alternative-clip-guard'],
                },
            },
            commandId: GAIN_COMMAND_ID,
        });
        const compiled = compileVersionedCommandBatchEnvelope({
            runId: 'run-remove',
            batchId: 'batch-remove',
            projectId: 'project-1',
            baseRevision: 'revision-1',
            intent: 'Remove the empty track',
            commands: [JSON.stringify(removeTrackCommand)],
            dynamicEffects: {
                affectedTrackIds: ['track-empty'],
                affectedClipIds: ['clip-guard', 'alternative-clip-guard'],
                commandEffects: [
                    {
                        commandId: GAIN_COMMAND_ID,
                        effects: {
                            affectedTrackIds: ['track-empty'],
                            affectedClipIds: ['clip-guard', 'alternative-clip-guard'],
                        },
                    },
                ],
            },
        });
        const parsed = parseVersionedCommandBatchEnvelope(compiled.serialized, compiled.authority);
        if (parsed.status === 'invalid') {
            throw new Error(parsed.reason);
        }

        expect(parsed.envelope.scope).toEqual({
            targetIds: ['track-empty', 'clip-guard', 'alternative-clip-guard'],
            targetRanges: [],
            protectedTargetIds: [],
            protectedRanges: [],
        });
        expect(parsed.envelope.budgets).toMatchObject({ maxCommands: 1, maxDeletedObjects: 3 });
        expect(parsed.envelope.dynamicEffects?.commandEffects).toMatchObject([
            {
                commandId: GAIN_COMMAND_ID,
                effects: {
                    affectedTrackIds: ['track-empty'],
                    affectedClipIds: ['clip-guard', 'alternative-clip-guard'],
                },
            },
        ]);
    });

    it('rejects a model-enlarged target outside the application-issued scope', () => {
        const enlarged = batch({
            scope: {
                targetIds: ['track-vocal'],
                targetRanges: [],
                protectedTargetIds: ['track-guitar', 'track-drums'],
                protectedRanges: [],
            },
        });

        expect(parseVersionedCommandBatchEnvelope(JSON.stringify(enlarged))).toEqual({
            status: 'invalid',
            reason: 'Command target track-guitar is outside the declared batch scope',
        });
    });

    it('rejects any model-enlarged grant, budget, or protected scope bound', () => {
        const issued = batch();
        const enlargedBatches = [
            batch({ grants: { ...issued.grants, remoteGeneration: true } }),
            batch({ budgets: { ...issued.budgets, maxCommands: 3 } }),
            batch({
                scope: {
                    ...issued.scope,
                    protectedTargetIds: [...issued.scope.protectedTargetIds, 'track-extra'],
                },
            }),
        ];

        for (const enlarged of enlargedBatches) {
            expect(parseVersionedCommandBatchEnvelope(JSON.stringify(enlarged), authority(issued))).toEqual({
                status: 'invalid',
                reason: 'Command batch exceeds application-issued authority',
            });
        }
    });

    it('enforces operation-prefix grants independently', () => {
        const disallowedPrefix = batch({
            grants: { ...batch().grants, allowedOperationPrefixes: ['setTrackGain'] },
        });

        expect(parseVersionedCommandBatchEnvelope(JSON.stringify(disallowedPrefix))).toEqual({
            status: 'invalid',
            reason: 'Command operation prefix is not granted: setTrackPan',
        });
    });

    it('enforces routing authority independently from create authority', () => {
        const send = actionCommand({
            action: {
                type: 'addSend',
                payload: { trackId: 'track-vocal', busId: 'bus-fx', level: 0.5, preFader: false },
            },
            commandId: '33333333-3333-4333-8333-333333333333',
        });
        const input = batch({
            commands: [send],
            dependencies: [],
            postconditions: [],
            scope: {
                targetIds: ['track-vocal', 'bus-fx'],
                targetRanges: [],
                protectedTargetIds: [],
                protectedRanges: [],
            },
            grants: {
                ...batch().grants,
                allowedOperationPrefixes: ['addSend'],
                create: true,
                routing: false,
            },
            budgets: { ...batch().budgets, maxCommands: 1 },
        });

        expect(parseVersionedCommandBatchEnvelope(JSON.stringify(input))).toEqual({
            status: 'invalid',
            reason: 'Command batch requires the routing grant',
        });
    });

    it('rejects command time outside allowed ranges and inside protected ranges', () => {
        const point = actionCommand({
            action: { type: 'addAutomationPoint', payload: { laneId: 'lane-gain', beat: 12, value: 0.7 } },
            commandId: '44444444-4444-4444-8444-444444444444',
        });
        const input = batch({
            commands: [point],
            dependencies: [],
            postconditions: [],
            scope: {
                targetIds: ['lane-gain'],
                targetRanges: [{ startBeat: 0, endBeat: 8 }],
                protectedTargetIds: [],
                protectedRanges: [],
            },
            grants: {
                ...batch().grants,
                allowedOperationPrefixes: ['addAutomationPoint'],
                create: true,
            },
            budgets: { ...batch().budgets, maxCommands: 1, maxAutomationPoints: 1 },
        });

        expect(parseVersionedCommandBatchEnvelope(JSON.stringify(input))).toEqual({
            status: 'invalid',
            reason: 'Command time 12 beats is outside the declared batch scope',
        });

        const protectedInput = batch({
            ...input,
            scope: {
                targetIds: ['lane-gain'],
                targetRanges: [{ startBeat: 0, endBeat: 16 }],
                protectedTargetIds: [],
                protectedRanges: [{ startBeat: 8, endBeat: 16 }],
            },
        });
        expect(parseVersionedCommandBatchEnvelope(JSON.stringify(protectedInput))).toEqual({
            status: 'invalid',
            reason: 'Command target range overlaps a protected range',
        });
    });

    it('rejects the same malformed serialized addNotes command before and after owner registration', () => {
        const rawAddNotes = actionCommand({
            action: {
                type: 'addNotes',
                payload: {
                    clipId: 'clip-midi',
                    notes: [
                        {
                            id: 'note-noncanonical',
                            pitch: 60,
                            startBeat: 0,
                            duration: 1,
                            velocity: 100,
                            probability: 99,
                        },
                    ],
                },
            },
            commandId: '66666666-6666-4666-8666-666666666666',
        });
        const serialized = serializeVersionedCommandEnvelope(rawAddNotes);
        const expected = {
            status: 'invalid',
            reason: 'Command operation is not deterministic at the serialized boundary',
        } as const;

        clearHandlerRegistry();
        expect(parseVersionedCommandEnvelope(serialized)).toEqual(expected);

        registerHandlerMap(getMidiNoteTransformHandlers());
        expect(parseVersionedCommandEnvelope(serialized)).toEqual(expected);
    });

    it.each([
        [
            'a negative start beat',
            { id: 'note-1', pitch: 60, startBeat: -2, duration: 1, velocity: 100, probability: 100 },
        ],
        [
            'a fractional pitch',
            { id: 'note-1', pitch: 60.5, startBeat: 0, duration: 1, velocity: 100, probability: 100 },
        ],
        [
            'a pitch below MIDI range',
            { id: 'note-1', pitch: -1, startBeat: 0, duration: 1, velocity: 100, probability: 100 },
        ],
        [
            'a fractional velocity',
            { id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100.5, probability: 100 },
        ],
        [
            'a velocity below MIDI range',
            { id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 0, probability: 100 },
        ],
        [
            'a duration below the MIDI minimum',
            { id: 'note-1', pitch: 60, startBeat: 0, duration: 0.01, velocity: 100, probability: 100 },
        ],
        [
            'a noncanonical probability',
            { id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100, probability: 99 },
        ],
    ])('rejects a serialized addNotes command with %s', (_description, note) => {
        registerHandlerMap(getMidiNoteTransformHandlers());
        const rawAddNotes = actionCommand({
            action: { type: 'addNotes', payload: { clipId: 'clip-midi', notes: [note] } },
            commandId: '66666666-6666-4666-8666-666666666666',
        });

        const serialized = serializeVersionedCommandEnvelope(rawAddNotes);

        expect(parseVersionedCommandEnvelope(serialized)).toEqual({
            status: 'invalid',
            reason: 'Command operation is not deterministic at the serialized boundary',
        });
        expect(() =>
            compileVersionedCommandBatchEnvelope({
                batchId: 'batch-add-notes-negative-start',
                baseRevision: 'revision-1',
                commands: [serialized],
                intent: 'Add one MIDI note.',
                projectId: 'project-1',
                protectedRanges: [{ startBeat: 0, endBeat: 1 }],
                runId: 'run-add-notes-negative-start',
            })
        ).toThrow('Command operation is not deterministic at the serialized boundary');
    });

    it('rejects canonical addNotes arguments changed after their digest was issued', () => {
        registerHandlerMap(getMidiNoteTransformHandlers());
        const action: Extract<AppAction, { type: 'addNotes' }> = {
            type: 'addNotes',
            payload: {
                clipId: 'clip-midi',
                notes: [{ id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100, probability: 100 }],
            },
        };
        const envelope = actionCommand({
            action,
            commandId: '77777777-7777-4777-8777-777777777777',
        });
        const tamperedEnvelope = {
            ...envelope,
            arguments: {
                ...envelope.arguments,
                notes: [{ ...action.payload.notes[0]!, pitch: 61 }],
            },
        };

        expect(parseVersionedCommandEnvelope(serializeVersionedCommandEnvelope(tamperedEnvelope))).toEqual({
            status: 'invalid',
            reason: 'Command arguments failed integrity validation',
        });
    });

    it('rejects duplicate application-assigned note IDs at the serialized boundary', () => {
        registerHandlerMap(getMidiNoteTransformHandlers());
        const duplicateIdAction: Extract<AppAction, { type: 'addNotes' }> = {
            type: 'addNotes',
            payload: {
                clipId: 'clip-midi',
                notes: [
                    { id: 'note-duplicate', pitch: 60, startBeat: 0, duration: 1, velocity: 100, probability: 100 },
                    { id: 'note-duplicate', pitch: 64, startBeat: 1, duration: 1, velocity: 96, probability: 100 },
                ],
            },
        };
        const envelope = actionCommand({
            action: duplicateIdAction,
            commandId: '88888888-8888-4888-8888-888888888888',
        });

        expect(parseVersionedCommandEnvelope(serializeVersionedCommandEnvelope(envelope))).toEqual({
            status: 'invalid',
            reason: 'Command operation is not deterministic at the serialized boundary',
        });
    });

    it('rejects a target interval that crosses a protected range between its endpoints', () => {
        const section = actionCommand({
            action: {
                type: 'addSection',
                payload: { sectionId: 'section-1', startBeat: 0, endBeat: 16, name: 'Verse' },
            },
            commandId: '55555555-5555-4555-8555-555555555555',
        });
        const input = batch({
            commands: [section],
            dependencies: [],
            postconditions: [{ kind: 'project-invariants-valid' }, { kind: 'audio-graph-valid' }],
            scope: {
                targetIds: ['section-1'],
                targetRanges: [{ startBeat: 0, endBeat: 16 }],
                protectedTargetIds: [],
                protectedRanges: [{ startBeat: 8, endBeat: 12 }],
            },
            preconditions: [
                { kind: 'project-revision', value: 'revision-1' },
                { kind: 'targets-absent', targetIds: ['section-1'] },
                { kind: 'ranges-unlocked' },
            ],
            grants: {
                ...batch().grants,
                allowedOperationPrefixes: ['addSection'],
                create: true,
            },
            budgets: { ...batch().budgets, maxCommands: 1 },
        });

        expect(parseVersionedCommandBatchEnvelope(JSON.stringify(input))).toEqual({
            status: 'invalid',
            reason: 'Command target range overlaps a protected range',
        });
    });

    it('rejects an independently exceeded command or affected-track budget', () => {
        const commandBudget = batch({ budgets: { ...batch().budgets, maxCommands: 1 } });
        const trackBudget = batch({ budgets: { ...batch().budgets, maxAffectedTracks: 1 } });

        expect(parseVersionedCommandBatchEnvelope(JSON.stringify(commandBudget))).toEqual({
            status: 'invalid',
            reason: 'Command batch exceeds maxCommands',
        });
        expect(parseVersionedCommandBatchEnvelope(JSON.stringify(trackBudget))).toEqual({
            status: 'invalid',
            reason: 'Command batch exceeds maxAffectedTracks',
        });
    });

    it('rejects dependency metadata that disagrees with command order', () => {
        const invalid = batch({
            dependencies: [{ commandId: GAIN_COMMAND_ID, dependsOn: [PAN_COMMAND_ID] }],
        });

        expect(parseVersionedCommandBatchEnvelope(JSON.stringify(invalid))).toEqual({
            status: 'invalid',
            reason: `Batch dependencies are missing or out of order for ${GAIN_COMMAND_ID}`,
        });
    });

    it('resolves only declared earlier batch-local application identities', () => {
        const producerId = '55555555-5555-4555-8555-555555555555';
        const consumerId = '66666666-6666-4666-8666-666666666666';
        const producer = actionCommand({
            action: {
                type: 'createBus',
                payload: {
                    name: '$fx',
                    busId: 'bus-real',
                    color: '#123456',
                    initialAlternativeId: 'alternative-real',
                },
            },
            commandId: producerId,
        });
        const consumer = actionCommand({
            action: {
                type: 'addSend',
                payload: { trackId: 'track-vocal', busId: '$fx', level: 0.5, preFader: false },
            },
            commandId: consumerId,
            dependencyIds: [producerId],
        });
        const input = batch({
            commands: [producer, consumer],
            dependencies: [{ commandId: consumerId, dependsOn: [producerId] }],
            batchLocalBindings: [{ bindingId: '$fx', producerArgument: 'busId', producerCommandId: producerId }],
            scope: {
                targetIds: ['track-vocal'],
                targetRanges: [],
                protectedTargetIds: [],
                protectedRanges: [],
            },
            preconditions: [
                { kind: 'project-revision', value: 'revision-1' },
                { kind: 'targets-exist', targetIds: ['track-vocal'] },
            ],
            postconditions: [{ kind: 'project-invariants-valid' }, { kind: 'audio-graph-valid' }],
            grants: {
                ...batch().grants,
                allowedOperationPrefixes: ['createBus', 'addSend'],
                create: true,
                routing: true,
            },
            budgets: { ...batch().budgets, maxCreatedTracks: 1 },
        });

        const parsed = parseVersionedCommandBatchEnvelope(JSON.stringify(input));
        if (parsed.status === 'invalid') {
            throw new Error(parsed.reason);
        }

        const resolved = resolveVersionedCommandBatchBindings(parsed.envelope)[1];
        expect(resolveVersionedCommandBatchBindings(parsed.envelope)[0]?.arguments).toMatchObject({ name: '$fx' });
        expect(resolved).toMatchObject({
            arguments: { trackId: 'track-vocal', busId: 'bus-real', level: 0.5 },
        });
        expect(resolved?.objectReferences).toContainEqual({ argument: 'busId', id: 'bus-real', scope: 'stable' });

        const missingDependency = {
            ...input,
            commands: [producer, { ...consumer, dependencyIds: [] }],
            dependencies: [],
        };
        expect(parseVersionedCommandBatchEnvelope(JSON.stringify(missingDependency))).toEqual({
            status: 'invalid',
            reason: 'Batch-local reference is missing or out of order: $fx',
        });
    });

    it('dispatches one admitted commit batch as one compensated command group', async () => {
        const executionOrder: string[] = [];
        const controller = new AbortController();
        const trackValues = {
            'track-guitar': { gain: 1, pan: 0 },
            'track-vocal': { gain: 1, pan: 0 },
        };
        registerHandlerMap({
            setTrackGain: {
                canReapplyAfterDivergence: () => true,
                execute: (action) => {
                    const track = trackValues[action.payload.trackId as keyof typeof trackValues];
                    if (!track || track.gain !== action.payload.expectedGain) {
                        return { status: 'conflict' };
                    }
                    executionOrder.push('gain');
                    track.gain = statedLinearGain(action.payload);
                    const reconcilePostCommit = async () => {
                        executionOrder.push('post-commit');
                        controller.abort();
                        await Promise.resolve();
                        executionOrder.push('post-commit-finished');
                    };
                    return {
                        status: 'written',
                        afterCommit: reconcilePostCommit,
                        afterAmbiguousCommit: reconcilePostCommit,
                    };
                },
                describe: (action) => ({
                    label: 'Set gain',
                    inverseAction: {
                        type: 'setTrackGain',
                        payload: {
                            trackId: action.payload.trackId,
                            gain: action.payload.expectedGain,
                            expectedGain: statedLinearGain(action.payload),
                        },
                    },
                }),
                undoable: true,
                validate: (action) => {
                    const track = trackValues[action.payload.trackId as keyof typeof trackValues];
                    return track?.gain === action.payload.expectedGain;
                },
            },
            setTrackPan: {
                canReapplyAfterDivergence: () => true,
                execute: (action) => {
                    const track = trackValues[action.payload.trackId as keyof typeof trackValues];
                    if (!track || track.pan !== action.payload.expectedPan) {
                        return { status: 'conflict' };
                    }
                    executionOrder.push('pan');
                    track.pan = action.payload.pan;
                    return { status: 'written' };
                },
                describe: (action) => ({
                    label: 'Set pan',
                    inverseAction: {
                        type: 'setTrackPan',
                        payload: {
                            trackId: action.payload.trackId,
                            pan: action.payload.expectedPan,
                            expectedPan: action.payload.pan,
                        },
                    },
                }),
                undoable: true,
                validate: (action) => {
                    const track = trackValues[action.payload.trackId as keyof typeof trackValues];
                    return track?.pan === action.payload.expectedPan;
                },
            },
        });
        commandProjectRevisionPort.setProvider(() => 'revision-1');
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-1',
            projectInvariantsValid: true,
            targetFingerprints: {
                'track-drums': 'drums',
                'track-guitar': 'guitar',
                'track-vocal': 'vocal',
            },
        }));
        const input = batch({ mode: 'commit' });

        const result = await executeVersionedCommandBatchEnvelope({
            authority: authority(input),
            confirmed: true,
            serialized: JSON.stringify(input),
            options: { signal: controller.signal },
            onProjectCommitPrepared: () => executionOrder.push('commit-prepared'),
        });
        if (result.status === 'rejected') {
            throw new Error(result.reason);
        }

        expect(result).toMatchObject({
            status: 'committed',
            actions: [{ action: { type: 'setTrackGain' } }, { action: { type: 'setTrackPan' } }],
        });
        expect(executionOrder).toEqual(['gain', 'pan', 'commit-prepared', 'post-commit', 'post-commit-finished']);
        expect(trackValues).toEqual({
            'track-guitar': { gain: 1, pan: -0.2 },
            'track-vocal': { gain: 0.8, pan: 0 },
        });
    });

    it('requires confirmation when the application did not grant auto-commit', async () => {
        const input = batch({ mode: 'commit' });

        const result = await executeVersionedCommandBatchEnvelope({
            authority: authority(input),
            serialized: JSON.stringify(input),
        });

        const { execution, receipt } = splitBatchReceipt(result);
        expect(execution).toEqual({
            status: 'rejected',
            reason: 'Commit batch requires an exact approval binding',
            actions: [],
        });
        expect(receipt.outcome).toBe('rejected');
        expect(receipt.commandOutcomes.map((command) => command.outcome)).toEqual(['not-applied', 'not-applied']);
        expect(receipt.semanticDiff).toBeNull();
    });
});
