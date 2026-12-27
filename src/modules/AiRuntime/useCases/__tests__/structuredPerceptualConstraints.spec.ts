import { describe, expect, it } from 'vitest';

import { bootstrapApplication } from '#/app/bootstrap';
import { executeAppAction } from '#/modules/Command/useCases';
import { projectStore } from '#/modules/Project/stores';
import { type AppAction } from '#/utils/handlerContract';

bootstrapApplication();

import { type MeasuredPreview } from '../../models/MeasuredPreview';
import { type PerceptualConstraintReading } from '../../models/PerceptualConstraint';
import { type ProjectContext } from '../../models/ProjectContext';
import { projectAnthropicStrictToolSchema } from '../../repositories/cloudLlm/cloudInference/projectAnthropicStrictToolSchema';
import { projectOpenAiStrictToolSchema } from '../../repositories/cloudLlm/cloudInference/projectOpenAiStrictToolSchema';
import { selectAnthropicStrictTools } from '../../repositories/cloudLlm/cloudInference/selectAnthropicStrictTools';
import { compactWebLlmToolSchema } from '../../transformers/compactWebLlmToolSchema';
import { unionPerceptualConstraintReadings } from '../../transformers/unionPerceptualConstraintReadings';
import { matchesJsonSchema } from '../../validators/matchesJsonSchema';
import { readToolPerceptualConstraintReading } from '../../validators/readToolPerceptualConstraintReading';
import {
    BRIEF_COMPILE_TOOL_NAME,
    COMMAND_BATCH_PROPOSAL_TOOL_NAME,
    getAgentToolCatalogSchemas,
} from '../agentToolCatalog';
import { bindMetricGoalsToBatch } from '../bindMetricGoalsToBatch';
import { compileAgentActionExecution } from '../compileAgentActionExecution';
import { describePendingActionConfirmation } from '../describePendingActionConfirmation';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { executeBriefCompile } from '../executeBriefCompile';
import { getBriefMixIntentCatalog } from '../getBriefMixIntentCatalog';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { findExcludedDimensionEdit } from '../perceptualConstraints/findExcludedDimensionEdit';
import { readPerceptualConstraintGoals } from '../perceptualConstraints/readPerceptualConstraintGoals';
import { expandCatalogProposals } from '../promptPlanning/expandPromptCatalogProposals';
import { validateCommandBatchProposal } from '../validateCommandBatchProposal';

function makeContext(): ProjectContext {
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
        tracks: [
            {
                id: 'track-vocal',
                name: 'Vocal',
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
                clipCount: 1,
                deviceCount: 2,
                clips: [
                    {
                        id: 'clip-vocal-1',
                        name: 'Vocal 1',
                        type: 'audio',
                        startBeat: 0,
                        endBeat: 16,
                        noteCount: 0,
                        muted: false,
                        locked: false,
                    },
                ],
                devices: [
                    { id: 'dev-eq', name: 'EQ', type: 'builtin-eq', bypassed: false },
                    { id: 'dev-filter', name: 'Filter', type: 'builtin-filter', bypassed: false },
                ],
                sends: [],
            },
            {
                id: 'track-bass',
                name: 'Bass',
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
            },
        ],
        markers: [],
        sections: [],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'mix',
        playheadPosition: 0,
    };
}

describe('readToolPerceptualConstraintReading', () => {
    it('reads undefined and null as an empty reading', () => {
        expect(readToolPerceptualConstraintReading(undefined)).toEqual({ constraints: [], unsupported: [] });
        expect(readToolPerceptualConstraintReading(null)).toEqual({ constraints: [], unsupported: [] });
    });

    it('normalizes strict-wire null optional fields on valid constraints', () => {
        const reading = readToolPerceptualConstraintReading({
            constraints: [
                {
                    constraintId: 'loudness-not-raised-v1',
                    clause: "don't make the mix louder",
                    scope: { kind: 'mix', trackIds: null },
                    protection: { kind: 'measured', dimension: null },
                },
                {
                    constraintId: 'vocal-intimacy-v1',
                    clause: 'keep the vocal intimate',
                    scope: { kind: 'tracks', trackIds: ['track-vocal'] },
                    protection: { kind: 'exclude-dimension', dimension: 'ambience' },
                },
            ],
            unsupported: [
                {
                    constraintId: 'unsupported',
                    clause: 'keep the vocal feeling natural',
                    reason: 'No metric measures naturalness.',
                },
            ],
        });

        expect(reading).toEqual({
            constraints: [
                {
                    constraintId: 'loudness-not-raised-v1',
                    clause: "don't make the mix louder",
                    scope: { kind: 'mix' },
                    protection: { kind: 'measured' },
                },
                {
                    constraintId: 'vocal-intimacy-v1',
                    clause: 'keep the vocal intimate',
                    scope: { kind: 'tracks', trackIds: ['track-vocal'] },
                    protection: { kind: 'exclude-dimension', dimension: 'ambience' },
                },
            ],
            unsupported: [
                {
                    constraintId: 'unsupported',
                    clause: 'keep the vocal feeling natural',
                    reason: 'No metric measures naturalness.',
                },
            ],
        });
    });

    it('rejects extra keys, mismatched scope/protection fields, and invalid ids', () => {
        expect(readToolPerceptualConstraintReading({ constraints: [], unsupported: [], extra: 1 })).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [
                    {
                        constraintId: 'loudness-held-v1',
                        clause: 'keep loudness',
                        scope: { kind: 'mix', trackIds: ['track-bass'] },
                        protection: { kind: 'measured' },
                    },
                ],
                unsupported: [],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [
                    {
                        constraintId: 'loudness-held-v1',
                        clause: 'keep loudness',
                        scope: { kind: 'mix' },
                        protection: { kind: 'measured', dimension: 'ambience' },
                    },
                ],
                unsupported: [],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [
                    {
                        constraintId: 'low-end-untouched-v1',
                        clause: 'leave the low end alone',
                        scope: { kind: 'mix' },
                        protection: { kind: 'measured' },
                    },
                ],
                unsupported: [],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [],
                unsupported: [{ constraintId: 'unsupported', clause: '', reason: 'empty clause' }],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [],
                unsupported: [{ constraintId: 'unsupported', clause: '   ', reason: 'whitespace clause' }],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [
                    {
                        constraintId: 'low-end-untouched-v1',
                        clause: 'leave low end alone',
                        scope: { kind: 'mix' },
                        protection: { kind: 'exclude-dimension', dimension: 'ambience' },
                    },
                ],
                unsupported: [],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [
                    {
                        constraintId: 'vocal-intimacy-v1',
                        clause: 'keep vocal intimate',
                        scope: { kind: 'tracks', trackIds: ['track-vocal'] },
                        protection: { kind: 'exclude-dimension', dimension: 'low-frequency-band' },
                    },
                ],
                unsupported: [],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [
                    {
                        constraintId: 'loudness-held-v1',
                        clause: 'keep loudness',
                        scope: { kind: 'tracks', trackIds: null },
                        protection: { kind: 'measured' },
                    },
                ],
                unsupported: [],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [
                    {
                        constraintId: 'low-end-untouched-v1',
                        clause: 'leave low end alone',
                        scope: { kind: 'mix' },
                        protection: { kind: 'exclude-dimension', dimension: null },
                    },
                ],
                unsupported: [],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: Array.from({ length: 33 }, (_, index) => ({
                    constraintId: 'loudness-held-v1',
                    clause: `clause ${String(index)}`,
                    scope: { kind: 'mix' },
                    protection: { kind: 'measured' },
                })),
                unsupported: [],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [],
                unsupported: Array.from({ length: 33 }, (_, index) => ({
                    constraintId: 'unsupported',
                    clause: `clause ${String(index)}`,
                    reason: 'unmeasured',
                })),
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [
                    {
                        constraintId: 'loudness-held-v1',
                        clause: 'x'.repeat(513),
                        scope: { kind: 'mix' },
                        protection: { kind: 'measured' },
                    },
                ],
                unsupported: [],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [
                    {
                        constraintId: 'loudness-held-v1',
                        clause: 'keep loudness',
                        scope: { kind: 'tracks', trackIds: Array.from({ length: 65 }, (_, i) => `t-${String(i)}`) },
                        protection: { kind: 'measured' },
                    },
                ],
                unsupported: [],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [
                    {
                        constraintId: 'loudness-held-v1',
                        clause: 'keep loudness',
                        scope: { kind: 'tracks', trackIds: ['   '] },
                        protection: { kind: 'measured' },
                    },
                ],
                unsupported: [],
            })
        ).toBeNull();
        expect(
            readToolPerceptualConstraintReading({
                constraints: [
                    {
                        constraintId: 'loudness-held-v1',
                        clause: 'keep loudness',
                        scope: { kind: 'tracks', trackIds: ['t'.repeat(257)] },
                        protection: { kind: 'measured' },
                    },
                ],
                unsupported: [],
            })
        ).toBeNull();
        const protoBacked = Object.assign(Object.create({ inherited: true }), { constraints: [], unsupported: [] });
        expect(readToolPerceptualConstraintReading(protoBacked)).toBeNull();
    });
});

describe('tool catalog schemas and proposal validation with structured constraints', () => {
    it('projects command.batch.propose and brief.compile cleanly for OpenAI, Anthropic, and WebLLM', () => {
        const catalog = getAgentToolCatalogSchemas();
        const propose = catalog.find((schema) => schema.function.name === COMMAND_BATCH_PROPOSAL_TOOL_NAME);
        const brief = catalog.find((schema) => schema.function.name === BRIEF_COMPILE_TOOL_NAME);

        expect(propose).toBeDefined();
        expect(brief).toBeDefined();

        const openAiPropose = projectOpenAiStrictToolSchema(propose!);
        const openAiBrief = projectOpenAiStrictToolSchema(brief!);
        expect(openAiPropose.function.parameters.required).toContain('constraints');
        expect(openAiBrief.function.parameters.required).toContain('constraints');
        expect(openAiBrief.function.parameters.properties.constraints).toBeDefined();

        for (const projected of [openAiPropose, openAiBrief]) {
            const constraintsSchema = projected.function.parameters.properties.constraints as {
                properties?: {
                    constraints?: {
                        items?: { properties?: { protection?: { properties?: { dimension?: unknown } } } };
                    };
                };
            };
            const dimensionSchema = constraintsSchema.properties?.constraints?.items?.properties?.protection?.properties
                ?.dimension as Record<string, unknown>;
            expect(dimensionSchema).toBeDefined();
            expect(matchesJsonSchema(null, dimensionSchema)).toBe(true);
            expect(matchesJsonSchema('ambience', dimensionSchema)).toBe(true);
            expect(matchesJsonSchema('other', dimensionSchema)).toBe(false);
        }

        expect(projectAnthropicStrictToolSchema(propose!).function.name).toBe(COMMAND_BATCH_PROPOSAL_TOOL_NAME);
        expect(projectAnthropicStrictToolSchema(brief!).function.name).toBe(BRIEF_COMPILE_TOOL_NAME);
        expect(selectAnthropicStrictTools([propose!, brief!])).toEqual([false, true]);

        const compactedPropose = compactWebLlmToolSchema(propose!);
        const compactedBrief = compactWebLlmToolSchema(brief!);
        expect(compactedPropose.function.parameters?.properties).toHaveProperty('constraints');
        expect(compactedBrief.function.parameters?.properties).toHaveProperty('constraints');
    });

    it('rejects malformed constraints on command.batch.propose', () => {
        const refusal = validateCommandBatchProposal(
            {
                id: 'call-1',
                name: COMMAND_BATCH_PROPOSAL_TOOL_NAME,
                arguments: {
                    commands: [{ name: 'setTempo', arguments: { bpm: 120 } }],
                    constraints: { constraints: [{ bad: true }], unsupported: [] },
                },
            },
            new Map()
        );

        expect(refusal).toBe('Provider command proposal does not match the strict catalog contract.');
    });

    it('accepts structured constraints with a direct command proposal during catalog expansion', () => {
        const reading: PerceptualConstraintReading = {
            constraints: [
                {
                    constraintId: 'loudness-not-raised-v1',
                    clause: "don't make the mix louder",
                    scope: { kind: 'mix' },
                    protection: { kind: 'measured' },
                },
            ],
            unsupported: [],
        };

        expect(
            expandCatalogProposals([
                {
                    id: 'proposal',
                    name: COMMAND_BATCH_PROPOSAL_TOOL_NAME,
                    arguments: {
                        commands: [{ name: 'setTempo', arguments: { bpm: 124 } }],
                        constraints: reading,
                    },
                },
            ])
        ).toEqual({
            status: 'valid',
            calls: [{ name: 'setTempo', arguments: { bpm: 124 } }],
        });
    });
});

describe('structured perceptual constraint enforcement and confirmation rendering', () => {
    it('enforces excluded edit dimensions (EQ low band vs high band, filter, reverb)', () => {
        const context = makeContext();
        const lowEndConstraint: PerceptualConstraintReading['constraints'] = [
            {
                constraintId: 'low-end-untouched-v1',
                clause: "don't touch the low end",
                scope: { kind: 'mix' },
                protection: { kind: 'exclude-dimension', dimension: 'low-frequency-band' },
            },
        ];

        const lowEqWrite: AppAction = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'dev-eq', paramId: 'eq-low-gain', value: 3 },
        };
        const highEqWrite: AppAction = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'dev-eq', paramId: 'eq-high-gain', value: 3 },
        };
        const filterWrite: AppAction = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'dev-filter', paramId: 'filter-resonance', value: 0.5 },
        };

        expect(
            findExcludedDimensionEdit({ constraints: lowEndConstraint, actions: [lowEqWrite], context })?.reason
        ).toContain('low end');
        expect(
            findExcludedDimensionEdit({ constraints: lowEndConstraint, actions: [filterWrite], context })?.reason
        ).toContain('low end');
        expect(
            findExcludedDimensionEdit({ constraints: lowEndConstraint, actions: [highEqWrite], context })
        ).toBeNull();
    });

    it('compiles structured constraints into metric goals and unions refinements without duplicating', () => {
        const context = makeContext();
        const first: PerceptualConstraintReading = {
            constraints: [
                {
                    constraintId: 'loudness-not-raised-v1',
                    clause: "don't make it louder",
                    scope: { kind: 'mix' },
                    protection: { kind: 'measured' },
                },
            ],
            unsupported: [
                {
                    constraintId: 'unsupported',
                    clause: 'keep the vocal feeling natural',
                    reason: 'No metric measures naturalness.',
                },
            ],
        };
        const second: PerceptualConstraintReading = {
            constraints: [
                {
                    constraintId: 'loudness-not-raised-v1',
                    clause: 'no louder',
                    scope: { kind: 'mix' },
                    protection: { kind: 'measured' },
                },
            ],
            unsupported: [
                {
                    constraintId: 'unsupported',
                    clause: 'keep the groove swinging',
                    reason: 'No metric measures swing.',
                },
            ],
        };

        const merged = unionPerceptualConstraintReadings(first, second);
        expect(merged.constraints).toHaveLength(1);
        expect(merged.unsupported).toHaveLength(2);

        const goals = readPerceptualConstraintGoals(merged, context);
        expect(goals.some((goal) => goal.source.kind === 'constraint' && goal.metricId === 'integratedLoudness')).toBe(
            true
        );

        const briefAction: AppAction = {
            type: 'setProductionBrief',
            payload: {
                expectedRevision: 0,
                brief: {
                    id: 'brief-1',
                    revision: 1,
                    updatedAt: 1,
                    vision: 'Warm mix',
                    references: [],
                    preferences: [],
                    hardConstraints: [],
                    sectionGoals: [],
                    locks: [],
                    decisions: [],
                },
            },
        };
        const card = describePendingActionConfirmation({
            actions: [briefAction],
            context,
            prompt: 'Warm mix',
            perceptualConstraints: merged,
        });
        expect(card.content).toContain('Not measured: “keep the vocal feeling natural”');
        expect(card.content).toContain('Not measured: “keep the groove swinging”');
    });

    it('accepts valid structured constraints in executeBriefCompile and rejects malformed ones', async () => {
        await executeAppAction({ type: 'newProject', payload: undefined });
        const baseBrief = projectStore.value?.productionBrief;
        expect(baseBrief).toBeDefined();
        const context: ProjectContext = { ...makeContext(), productionBrief: baseBrief };
        const mixIntent = {
            catalogId: getBriefMixIntentCatalog().catalogId,
            requestedDescriptors: [],
        };
        const validConstraints: PerceptualConstraintReading = {
            constraints: [
                {
                    constraintId: 'loudness-not-raised-v1',
                    clause: "don't make the Vocal louder",
                    scope: { kind: 'tracks', trackIds: ['track-vocal'] },
                    protection: { kind: 'measured' },
                },
            ],
            unsupported: [],
        };

        const valid = executeBriefCompile({
            call: {
                id: 'brief-1',
                name: BRIEF_COMPILE_TOOL_NAME,
                arguments: { vision: 'Warm vocal', mixIntent, constraints: validConstraints },
            },
            callId: 'brief-1',
            turn: 1,
            revision: 'rev-1',
            prompt: "Warm vocal, don't make the Vocal louder",
            context,
            sourceRunId: null,
            isBriefOffered: true,
        });
        expect(valid.receipt.status).toBe('success');
        expect(valid.constraintReading).toEqual(validConstraints);
        expect(valid.composedBrief?.hardConstraints).toEqual([
            expect.objectContaining({
                scope: { kind: 'track', trackId: 'track-vocal' },
                statement: "don't make the Vocal louder",
            }),
        ]);

        const invalid = executeBriefCompile({
            call: {
                id: 'brief-2',
                name: BRIEF_COMPILE_TOOL_NAME,
                arguments: {
                    vision: 'Warm vocal',
                    mixIntent,
                    constraints: { constraints: [{ bad: true }], unsupported: [] },
                },
            },
            callId: 'brief-2',
            turn: 1,
            revision: 'rev-1',
            prompt: 'Warm vocal',
            context,
            sourceRunId: null,
            isBriefOffered: true,
        });
        expect(invalid.receipt.status).toBe('failure');
        expect(invalid.receipt.error?.code).toBe('invalid-tool-arguments');
    });

    it('compiles recordedConstraints onto metricGoalState and admits/refuses preview audio measurements', () => {
        const context = makeContext();
        const reading: PerceptualConstraintReading = {
            constraints: [
                {
                    constraintId: 'loudness-not-raised-v1',
                    clause: "don't make the mix louder",
                    scope: { kind: 'mix' },
                    protection: { kind: 'measured' },
                },
            ],
            unsupported: [],
        };
        const action: AppAction = {
            type: 'setTempo',
            payload: { bpm: 124 },
        };
        const compiled = compileAgentActionExecution({
            actions: [action],
            actionLabels: ['Set tempo to 124 BPM'],
            context,
            group: { groupId: 'grp-1', groupLabel: 'Set tempo' },
            intent: "Change the tempo, don't make the mix louder",
            projectRevision: 'rev-1',
            runId: 'run-1',
            requiresConfirmation: true,
            recordedConstraints: reading,
        });
        const state = metricGoalStateCodec(compiled.metricGoalState);
        expect(state).not.toBeNull();
        expect(state?.authorities.some((authority) => authority.origin === 'perceptual-constraint-reader')).toBe(true);

        const batchHash = state!.binding!.contentHash;
        const goalRange = state!.authorities[0]!.goals[0]!.range!;
        const buildPreview = (previewLufs: number): MeasuredPreview => ({
            provenance: {
                origin: 'planner',
                callId: 'measure-1',
                turn: 1,
                runId: 'run-1',
                targets: [
                    {
                        targetId: 'master',
                        baseline: { route: 'mixdown', artifact: { contentAddress: 'base-1' } },
                        preview: { route: 'mixdown', artifact: { contentAddress: 'prev-1' } },
                    },
                ],
            },
            revision: 'rev-1',
            batchContentHash: batchHash,
            scope: { kind: 'master' },
            range: goalRange,
            targets: [
                {
                    targetId: 'master',
                    targetKind: 'master',
                    baseline: {
                        integratedLoudness: {
                            status: 'measured',
                            metricVersion: 1,
                            value: -14,
                            unit: 'LUFS',
                            confidence: 'exact',
                        },
                    },
                    preview: {
                        integratedLoudness: {
                            status: 'measured',
                            metricVersion: 1,
                            value: previewLufs,
                            unit: 'LUFS',
                            confidence: 'exact',
                        },
                    },
                    deltas: {
                        integratedLoudness: {
                            status: 'compared',
                            delta: previewLufs - -14,
                            unit: 'LUFS',
                        },
                    },
                },
            ],
        });

        const passed = evaluateMetricGoalAdmission({
            state: bindMetricGoalsToBatch({
                state: { ...state!, proofs: [{ preview: buildPreview(-14.2), receiptDigest: 'digest-pass' }] },
                commandBatch: compiled.commandBatch,
            }),
            commandBatch: compiled.commandBatch,
            currentRevision: 'rev-1',
        });
        expect(passed).toMatchObject({ status: 'verified', failure: null });

        const failed = evaluateMetricGoalAdmission({
            state: bindMetricGoalsToBatch({
                state: { ...state!, proofs: [{ preview: buildPreview(-11.0), receiptDigest: 'digest-fail' }] },
                commandBatch: compiled.commandBatch,
            }),
            commandBatch: compiled.commandBatch,
            currentRevision: 'rev-1',
        });
        expect(failed.status).toBe('blocked');
        expect(failed.failure).toBe('out-of-tolerance');
    });
});
