import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { type AppAction } from '#/utils/handlerContract';

registerDeviceEnginePorts();

import { type PerceptualConstraintReading } from '../../models/PerceptualConstraint';
import { type ProjectContext } from '../../models/ProjectContext';
import { projectAnthropicStrictToolSchema } from '../../repositories/cloudLlm/cloudInference/projectAnthropicStrictToolSchema';
import { projectOpenAiStrictToolSchema } from '../../repositories/cloudLlm/cloudInference/projectOpenAiStrictToolSchema';
import { selectAnthropicStrictTools } from '../../repositories/cloudLlm/cloudInference/selectAnthropicStrictTools';
import { compactWebLlmToolSchema } from '../../transformers/compactWebLlmToolSchema';
import { unionPerceptualConstraintReadings } from '../../transformers/unionPerceptualConstraintReadings';
import { readToolPerceptualConstraintReading } from '../../validators/readToolPerceptualConstraintReading';
import {
    BRIEF_COMPILE_TOOL_NAME,
    COMMAND_BATCH_PROPOSAL_TOOL_NAME,
    getAgentToolCatalogSchemas,
} from '../agentToolCatalog';
import { describePendingActionConfirmation } from '../describePendingActionConfirmation';
import { findExcludedDimensionEdit } from '../perceptualConstraints/findExcludedDimensionEdit';
import { readPerceptualConstraintGoals } from '../perceptualConstraints/readPerceptualConstraintGoals';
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
                clipCount: 0,
                deviceCount: 2,
                clips: [],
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
    });
});

describe('tool catalog schemas and proposal validation with structured constraints', () => {
    it('projects command.batch.propose and brief.compile cleanly for OpenAI, Anthropic, and WebLLM', () => {
        const catalog = getAgentToolCatalogSchemas();
        const propose = catalog.find((schema) => schema.function.name === COMMAND_BATCH_PROPOSAL_TOOL_NAME);
        const brief = catalog.find((schema) => schema.function.name === BRIEF_COMPILE_TOOL_NAME);

        expect(propose).toBeDefined();
        expect(brief).toBeDefined();

        expect(projectOpenAiStrictToolSchema(propose!).function.parameters.required).toContain('constraints');
        expect(projectOpenAiStrictToolSchema(brief!).function.parameters.required).toContain('constraints');
        expect(projectAnthropicStrictToolSchema(propose!).function.name).toBe(COMMAND_BATCH_PROPOSAL_TOOL_NAME);
        expect(projectAnthropicStrictToolSchema(brief!).function.name).toBe(BRIEF_COMPILE_TOOL_NAME);
        expect(selectAnthropicStrictTools([propose!, brief!])).toHaveLength(2);

        expect(compactWebLlmToolSchema(propose!)).toBeDefined();
        expect(compactWebLlmToolSchema(brief!)).toBeDefined();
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
            new Map(),
            new Map()
        );

        expect(refusal).toBe('Provider command proposal does not match the strict catalog contract.');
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
});
