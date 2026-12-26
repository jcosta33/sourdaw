import { describe, expect, it } from 'vitest';

import { bootstrapApplication } from '#/app/bootstrap';
import { executeAppAction } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type PerceptualConstraint, type PerceptualConstraintReading } from '../../models/PerceptualConstraint';
import { type ProjectContext, type ProjectContextTrack } from '../../models/ProjectContext';
import { compileAgentActionExecution } from '../compileAgentActionExecution';
import { compilePreviewMeasurementProposal } from '../compilePreviewMeasurementProposal';
import { describePendingActionConfirmation } from '../describePendingActionConfirmation';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { getProjectContext } from '../getProjectContext';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { findExcludedDimensionEdit } from '../perceptualConstraints/findExcludedDimensionEdit';

bootstrapApplication();

function makeTrack(overrides: Partial<ProjectContextTrack> & { id: string; name: string }): ProjectContextTrack {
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
        clipCount: 1,
        deviceCount: 0,
        clips: [
            {
                id: `clip-${overrides.id}`,
                name: `${overrides.name} 1`,
                type: 'audio',
                startBeat: 0,
                endBeat: 16,
                noteCount: 0,
                muted: false,
                locked: false,
            },
        ],
        devices: [],
        sends: [],
        ...overrides,
    };
}

function makeContext(tracks: ProjectContextTrack[]): ProjectContext {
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
        tracks,
        markers: [],
        sections: [],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'mix',
        playheadPosition: 0,
    };
}

const VOCAL_INTIMACY: PerceptualConstraint = {
    constraintId: 'vocal-intimacy-v1',
    clause: 'keep the vocal intimate',
    scope: { kind: 'tracks', trackIds: ['track-vocal'] },
    protection: { kind: 'exclude-dimension', dimension: 'ambience' },
};

const LOW_END_UNTOUCHED: PerceptualConstraint = {
    constraintId: 'low-end-untouched-v1',
    clause: "don't touch the low end",
    scope: { kind: 'mix' },
    protection: { kind: 'exclude-dimension', dimension: 'low-frequency-band' },
};

describe('findExcludedDimensionEdit routing, devices, and unplaced edits', () => {
    it('blocks reverb return sends, output-bus ambience, and multi-hop low-end edits while terminating on cycles', () => {
        const reverbBus = makeTrack({
            id: 'bus-reverb',
            name: 'Reverb Bus',
            kind: 'bus',
            devices: [{ id: 'dev-rev', name: 'Reverb', type: 'builtin-reverb', bypassed: false }],
        });
        const subBus = makeTrack({
            id: 'bus-sub',
            name: 'Sub Bus',
            kind: 'bus',
            outputId: 'bus-master-eq',
        });
        const masterEqBus = makeTrack({
            id: 'bus-master-eq',
            name: 'Master EQ Bus',
            kind: 'bus',
            outputId: 'bus-sub',
            devices: [{ id: 'dev-eq', name: 'EQ', type: 'builtin-eq', bypassed: false }],
        });
        const vocal = makeTrack({
            id: 'track-vocal',
            name: 'Vocal',
            outputId: 'bus-sub',
            sends: [{ busId: 'bus-reverb', level: 0.2, preFader: false }],
        });
        const context = makeContext([vocal, reverbBus, subBus, masterEqBus]);

        const sendRaise: AppAction = {
            type: 'addSend',
            payload: { trackId: 'track-vocal', busId: 'bus-reverb', level: 0.5 },
        };
        expect(
            findExcludedDimensionEdit({ constraints: [VOCAL_INTIMACY], actions: [sendRaise], context })?.reason
        ).toContain('keep the vocal intimate');

        const outputBusReverb: AppAction = {
            type: 'addDevice',
            payload: { trackId: 'bus-sub', deviceType: 'builtin-reverb' },
        };
        expect(
            findExcludedDimensionEdit({ constraints: [VOCAL_INTIMACY], actions: [outputBusReverb], context })?.reason
        ).toContain('keep the vocal intimate');

        const trackLowEndUntouched: PerceptualConstraint = {
            ...LOW_END_UNTOUCHED,
            scope: { kind: 'tracks', trackIds: ['track-vocal'] },
        };
        const twoHopsLowCut: AppAction = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'dev-eq', paramId: 'eq-low-gain', value: -4 },
        };
        expect(
            findExcludedDimensionEdit({ constraints: [trackLowEndUntouched], actions: [twoHopsLowCut], context })
                ?.reason
        ).toContain("don't touch the low end");
    });

    it('blocks spatial device additions under vocal intimacy and admits measured holds on unplaced edits', () => {
        const vocal = makeTrack({ id: 'track-vocal', name: 'Vocal' });
        const context = makeContext([vocal]);

        for (const deviceType of [
            'builtin-reverb',
            'builtin-delay',
            'builtin-chorus',
            'builtin-stereo-widener',
        ] as const) {
            const addSpatial: AppAction = {
                type: 'addDevice',
                payload: { trackId: 'track-vocal', deviceType },
            };
            expect(
                findExcludedDimensionEdit({ constraints: [VOCAL_INTIMACY], actions: [addSpatial], context })?.reason
            ).toContain('keep the vocal intimate');
        }

        const measuredHold: PerceptualConstraint = {
            constraintId: 'loudness-not-raised-v1',
            clause: "don't make the Vocal louder",
            scope: { kind: 'tracks', trackIds: ['track-vocal'] },
            protection: { kind: 'measured' },
        };
        const unplacedSidechain: AppAction = {
            type: 'addSidechainRoute',
            payload: { sourceTrackId: 'track-vocal', targetTrackId: 'track-vocal', targetDeviceId: 'dev-comp' },
        };
        expect(
            findExcludedDimensionEdit({ constraints: [VOCAL_INTIMACY], actions: [unplacedSidechain], context })?.reason
        ).toContain('keep the vocal intimate');
        expect(
            findExcludedDimensionEdit({ constraints: [measuredHold], actions: [unplacedSidechain], context })
        ).toBeNull();
    });
});

describe('withPerceptualConstraintAuthority, stored bound goals, and confirmation cards', () => {
    it('blocks Confirm when an unsupported perceptual clause is present on a sound-changing batch', () => {
        const context = makeContext([makeTrack({ id: 'track-vocal', name: 'Vocal' })]);
        const reading: PerceptualConstraintReading = {
            constraints: [],
            unsupported: [
                {
                    constraintId: 'unsupported',
                    clause: 'keep the vocal feeling organic',
                    reason: 'No metric measures organic feel.',
                },
            ],
        };
        const compiled = compileAgentActionExecution({
            actions: [{ type: 'setTempo', payload: { bpm: 122 } }],
            actionLabels: ['Set tempo to 122 BPM'],
            context,
            group: { groupId: 'grp-1', groupLabel: 'Set tempo' },
            intent: 'Change tempo, keep the vocal feeling organic',
            projectRevision: 'rev-1',
            runId: 'run-1',
            requiresConfirmation: true,
            recordedConstraints: reading,
        });
        const state = metricGoalStateCodec(compiled.metricGoalState);
        const evaluation = evaluateMetricGoalAdmission({
            state,
            commandBatch: compiled.commandBatch,
            currentRevision: 'rev-1',
        });
        expect(evaluation.status).toBe('blocked');
        expect(evaluation.reason).toContain('keep the vocal feeling organic');
    });

    it('omits Not measured lines on sound-changing batch cards (criteria carry them instead)', () => {
        const context = makeContext([makeTrack({ id: 'track-vocal', name: 'Vocal' })]);
        const reading: PerceptualConstraintReading = {
            constraints: [],
            unsupported: [
                {
                    constraintId: 'unsupported',
                    clause: 'keep it silky',
                    reason: 'No metric measures silkiness.',
                },
            ],
        };
        const card = describePendingActionConfirmation({
            actions: [{ type: 'setTempo', payload: { bpm: 122 } }],
            context,
            prompt: 'Set tempo to 122 BPM',
            perceptualConstraints: reading,
        });
        expect(card.content).not.toContain('Not measured:');
    });

    it('round-trips no-increase and no-decrease bound goals in metricGoalStateCodec and rejects unknown relations', () => {
        const context = makeContext([makeTrack({ id: 'track-vocal', name: 'Vocal' })]);
        const reading: PerceptualConstraintReading = {
            constraints: [
                {
                    constraintId: 'loudness-not-raised-v1',
                    clause: "don't make it louder",
                    scope: { kind: 'mix' },
                    protection: { kind: 'measured' },
                },
                {
                    constraintId: 'brightness-not-lowered-v1',
                    clause: "don't make it darker",
                    scope: { kind: 'mix' },
                    protection: { kind: 'measured' },
                },
            ],
            unsupported: [],
        };
        const compiled = compileAgentActionExecution({
            actions: [{ type: 'setTempo', payload: { bpm: 122 } }],
            actionLabels: ['Set tempo to 122 BPM'],
            context,
            group: { groupId: 'grp-1', groupLabel: 'Set tempo' },
            intent: 'Change tempo',
            projectRevision: 'rev-1',
            runId: 'run-1',
            requiresConfirmation: true,
            recordedConstraints: reading,
        });
        const decoded = metricGoalStateCodec(compiled.metricGoalState);
        const relations = decoded?.authorities.flatMap((authority) => authority.goals.map((goal) => goal.relation));
        expect(relations).toEqual(['no-increase', 'no-decrease']);

        const tampered = compiled.metricGoalState?.replace('"no-increase"', '"no-change"');
        expect(metricGoalStateCodec(tampered)).toBeNull();
    });

    it('only enforces excluded dimensions in compilePreviewMeasurementProposal when recordedConstraints are supplied', async () => {
        await executeAppAction({ type: 'newProject', payload: undefined });
        await executeAppAction({ type: 'addTrack', payload: { kind: 'audio', name: 'Vocal' } });
        const context = getProjectContext();
        const track = context.tracks[0]!;
        const retained = [
            {
                callId: 'recipe-1',
                revision: 'rev-1',
                commands: [
                    {
                        key: '0',
                        stepId: 'step-0',
                        operation: 'addDevice',
                        arguments: { trackId: track.id, deviceType: 'builtin-reverb' },
                        reason: 'Add reverb',
                        expectedEffect: `Adds reverb to ${track.name}`,
                        binding: null,
                        dependencyKeys: [],
                    },
                ],
            },
        ];

        const unconstrained = compilePreviewMeasurementProposal({
            callId: 'preview-1',
            source: { retained },
            context,
            prompt: `Add reverb to ${track.name}`,
            revision: 'rev-1',
            runId: 'run-1',
            creativeAuthority: undefined,
        });
        expect(unconstrained).toMatchObject({ status: 'compiled' });

        const constrained = compilePreviewMeasurementProposal({
            callId: 'preview-2',
            source: { retained },
            context,
            prompt: `Add reverb to ${track.name}`,
            revision: 'rev-1',
            runId: 'run-1',
            creativeAuthority: undefined,
            recordedConstraints: {
                constraints: [{ ...VOCAL_INTIMACY, scope: { kind: 'tracks', trackIds: [track.id] } }],
                unsupported: [],
            },
        });
        expect(constrained).toEqual({
            status: 'rejected',
            reason: expect.stringContaining('keep the vocal intimate'),
        });
    });
});
