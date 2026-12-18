import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultVcaGroupState,
    markerStore,
    trackStore,
    vcaGroupStore,
    type Clip,
    type Track,
} from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    getExecutableAppActionGroundingRules,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { type ProjectContext } from '../../models/ProjectContext';
import { type ProposalGroundingBasis } from '../../models/ProposalGroundingBasis';
import { agentRunStore } from '../../stores/agentRunStore';
import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    pendingActionConfirmationStore,
} from '../../stores/pendingActionConfirmationStore';
import { validateRefinedProposalActions } from '../../validators/admitProposalRefinement';
import { bridgeGroundedLlmToolCalls } from '../agentReference/bridgeGroundedLlmToolCalls';
import { proposalCommandShape } from '../agentReference/proposalCommandShape';
import { readStoredCardRemoval } from '../agentReference/readStoredCardRemoval';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { compileArbitraryCommandList } from '../compileArbitraryCommandList';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { groundCompiledCommandBatch } from '../groundCompiledCommandBatch';
import { sendChatMessage as sendChatMessageWithoutDocumentFlush } from '../sendChatMessage';

import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';
import { literalMetricIntakeTurn } from './metricGoalWorkflowFixture';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();

/**
 * #4380: a terse refinement of a pending card inherits the card's grounded commands and binds only
 * the values its own clauses state. Authority comes from the request texts alone: the request that
 * made the card, the refinement, and the card's own grounding.
 *
 * P0 "turn Vocals down 3 dB" is one bounded command, which the chat commits without a card, so its
 * rows ground against the basis such a card carries; P1 and Pd rows that need a held card run the
 * chat route against the real stores, Command and CRDT document, with only the provider scripted.
 */

const P0 = 'turn Vocals down 3 dB';
const P1 = 'turn Vocals down 3 dB and turn Snare down 2 dB, leaving the Drum Bus unchanged';
const PD = 'set Reverb mix to 40%';

type ProviderCall = { name: string; arguments: Record<string, unknown> };

const vocalsBy = (deltaDb: number): ProviderCall => ({
    name: 'setTrackGain',
    arguments: { trackId: 'track-vocals', deltaDb },
});
const snareBy = (deltaDb: number): ProviderCall => ({
    name: 'setTrackGain',
    arguments: { trackId: 'track-snare', deltaDb },
});
const reverbMix = (value: number): ProviderCall => ({
    name: 'setDeviceParameter',
    arguments: { deviceId: 'device-reverb', paramId: 'mix', value },
});

const P0_PLAN: readonly ProviderCall[] = [vocalsBy(-3)];
const P1_PLAN: readonly ProviderCall[] = [vocalsBy(-3), snareBy(-2)];
const PD_PLAN: readonly ProviderCall[] = [reverbMix(40)];

type ProjectTrack = ProjectContext['tracks'][number];

function projectTrack(id: string, name: string, overrides: Partial<ProjectTrack> = {}): ProjectTrack {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        outputId: 'master',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        ...overrides,
    };
}

const reverbDevice: ProjectTrack['devices'][number] = {
    id: 'device-reverb',
    type: 'Reverb',
    bypassed: false,
    parameters: [{ id: 'mix', name: 'Mix', type: 'float', value: 25, minValue: 0, maxValue: 100, unit: '%' }],
};

function projectContext(tracks: readonly ProjectTrack[]): ProjectContext {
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
        automationLanes: [],
        tracks: [...tracks],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'mix',
        playheadPosition: 0,
    };
}

const BASE_TRACKS: readonly ProjectTrack[] = [
    projectTrack('track-vocals', 'Vocals'),
    projectTrack('track-snare', 'Snare'),
    projectTrack('track-drum-bus', 'Drum Bus'),
    projectTrack('track-bass', 'Bass'),
    projectTrack('track-keys', 'Keys', { deviceCount: 1, devices: [reverbDevice] }),
];
const CONTEXT = projectContext(BASE_TRACKS);

function ground(
    prompt: string,
    calls: readonly ProviderCall[],
    refinementBasis?: ProposalGroundingBasis,
    context: ProjectContext = CONTEXT
) {
    return groundCompiledCommandBatch({
        toolCalls: calls,
        context,
        prompt,
        projectRevision: undefined,
        workflowCapabilityId: undefined,
        compilerEvidence: undefined,
        selectedCompilations: [],
        transformCommands: [],
        transformTargetIds: [],
        creativeAuthority: undefined,
        providerProposal: null,
        refinementBasis,
    });
}

/** The basis an ordinary card made from this request carries, as the planner records it. */
function cardBasis(prompt: string, calls: readonly ProviderCall[], context: ProjectContext = CONTEXT) {
    const grounded = ground(prompt, calls, undefined, context);
    if (grounded.status !== 'grounded' || grounded.groundingBasis === undefined) {
        throw new Error(`Expected "${prompt}" to ground as an ordinary card with a basis.`);
    }
    return grounded.groundingBasis;
}

function refine(
    card: { prompt: string; calls: readonly ProviderCall[] },
    refinement: string,
    calls: readonly ProviderCall[],
    context: ProjectContext = CONTEXT
) {
    return ground(refinement, calls, cardBasis(card.prompt, card.calls, context), context);
}

/**
 * A refinement of a card that carries no basis, as the planner holds it: the batch grounds in the
 * refinement text alone and is then checked against the card's stored batch.
 */
function refineStoredCard(
    card: { prompt: string; calls: readonly ProviderCall[] },
    refinement: string,
    calls: readonly ProviderCall[],
    context: ProjectContext = CONTEXT
) {
    const stored = ground(card.prompt, card.calls, undefined, context);
    if (stored.status !== 'grounded' || stored.groundingBasis !== undefined) {
        throw new Error(`Expected "${card.prompt}" to ground as a card without a basis.`);
    }
    const refined = ground(refinement, calls, undefined, context);
    if (refined.status !== 'grounded') {
        return { status: refined.status, reason: null };
    }
    const admission = validateRefinedProposalActions({
        pendingActions: stored.actions,
        actions: refined.actions,
        prompt: refinement,
        context,
        createdObject: proposalCommandShape.createdObject,
        readRemoval: readStoredCardRemoval,
    });
    return admission.status === 'valid' ? { status: 'valid', reason: null } : admission;
}

function payloadOf(action: { payload?: unknown }): Record<string, unknown> {
    const { payload } = action;
    return typeof payload === 'object' && payload !== null ? Object.fromEntries(Object.entries(payload)) : {};
}

/** Each grounded command by type, target and the value arguments it carries, guards left out. */
function commandsOf(result: ReturnType<typeof ground>) {
    if (result.status !== 'grounded') {
        return result;
    }
    return result.actions.map((action) => {
        const payload = payloadOf(action);
        return {
            type: action.type,
            ...Object.fromEntries(
                ['trackId', 'deviceId', 'paramId', 'deltaDb', 'gainDb', 'gain', 'pan', 'value'].flatMap((key) =>
                    payload[key] === undefined ? [] : [[key, payload[key]]]
                )
            ),
        };
    });
}

const P0_CARD = { prompt: P0, calls: P0_PLAN };
const P1_CARD = { prompt: P1, calls: P1_PLAN };
const PD_CARD = { prompt: PD, calls: PD_PLAN };

describe('binding a terse refinement to the pending card it refines', () => {
    describe('against a one-command level card (P0)', () => {
        it('row 1: "less, make it 1.5 dB" keeps the pending direction and admits -1.5 dB', () => {
            const result = refine(P0_CARD, 'less, make it 1.5 dB', [vocalsBy(-1.5)]);

            expect(commandsOf(result)).toEqual([{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 }]);
            expect(result.status === 'grounded' ? result.refinement?.keptDirectionActionIndexes : null).toEqual([0]);
        });

        it('row 1: refuses the sign or form the refinement did not keep', () => {
            expect(refine(P0_CARD, 'less, make it 1.5 dB', [vocalsBy(1.5)]).status).toBe('rejected');
            expect(
                refine(P0_CARD, 'less, make it 1.5 dB', [
                    { name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -1.5 } },
                ]).status
            ).toBe('rejected');
            expect(
                refine(P0_CARD, 'less, make it 1.5 dB', [
                    { name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.7 } },
                ]).status
            ).toBe('rejected');
        });

        it('row 2: "less, make it 4 dB" is more than the pending 3 dB and is refused', () => {
            const result = refine(P0_CARD, 'less, make it 4 dB', [vocalsBy(-4)]);

            expect(result).toMatchObject({ status: 'rejected', rejectionReason: expect.stringContaining('"less"') });
        });

        it('row 2: "less" still compares when the refinement text grounds the change by itself', () => {
            expect(refine(P0_CARD, 'less, turn Vocals down 4 dB', [vocalsBy(-4)])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('"less"'),
            });
            expect(commandsOf(refine(P0_CARD, 'less, turn Vocals down 1.5 dB', [vocalsBy(-1.5)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
            ]);
            expect(refine(P0_CARD, 'less, turn Vocals down 1.5 dB, more', [vocalsBy(-1.5)])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('both less and more'),
            });
        });

        it('row 3: a signed figure with no connector asks whether it is a level or a change', () => {
            const result = refine(P0_CARD, 'make it -6 dB', [vocalsBy(-6)]);

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : '').toContain('-6 dB');
        });

        it('row 4: "put Vocals at -6 dB" admits an absolute level in place of the change', () => {
            const result = refine(P0_CARD, 'put Vocals at -6 dB', [
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -6 } },
            ]);

            expect(commandsOf(result)).toEqual([{ type: 'setTrackGain', trackId: 'track-vocals', gainDb: -6 }]);
            expect(refine(P0_CARD, 'put Vocals at -6 dB', [vocalsBy(-6)]).status).toBe('rejected');
        });

        it('row 15c: "and the snare too" is refused, since nothing grounds a value for the Snare', () => {
            expect(refine(P0_CARD, 'and the snare too', [vocalsBy(-3), snareBy(-3)]).status).toBe('rejected');
            expect(refine(P0_CARD, 'and the snare too', [vocalsBy(-3)]).status).toBe('rejected');
        });

        it('row 16: a bare "less" asks how much less', () => {
            const result = refine(P0_CARD, 'less', [vocalsBy(-3)]);

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : '').toContain('How much less');
        });

        it('row 17: a track named "Less" neither hides the comparative nor becomes the target', () => {
            const context = projectContext([...BASE_TRACKS, projectTrack('track-less', 'Less')]);
            const lessGain = { name: 'setTrackGain', arguments: { trackId: 'track-less', deltaDb: -1.5 } };

            expect(commandsOf(refine(P0_CARD, 'less, make it 1.5 dB', [vocalsBy(-1.5)], context))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
            ]);
            expect(refine(P0_CARD, 'less, make it 4 dB', [vocalsBy(-4)], context).status).toBe('rejected');
            expect(refine(P0_CARD, 'less, make it 1.5 dB', [lessGain], context).status).toBe('rejected');
        });

        it('row 21: a refinement that restates the whole request still admits', () => {
            expect(commandsOf(refine(P0_CARD, 'turn Vocals down 3 dB', [vocalsBy(-3)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
            ]);
            expect(commandsOf(refine(P0_CARD, 'turn Vocals down 1.5 dB', [vocalsBy(-1.5)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
            ]);
        });
    });

    describe('against a two-command card that protects the Drum Bus (P1)', () => {
        it('row 5: "make it 1.5 dB" names neither change and asks which', () => {
            const result = refine(P1_CARD, 'make it 1.5 dB', [vocalsBy(-1.5), snareBy(-2)]);

            expect(result.status).toBe('clarify');
        });

        it('row 6: "make the vocals 1.5 dB" binds the Vocals and carries the Snare unchanged', () => {
            const result = refine(P1_CARD, 'make the vocals 1.5 dB', [vocalsBy(-1.5), snareBy(-2)]);

            expect(commandsOf(result)).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
                { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
            ]);
            expect(refine(P1_CARD, 'make the vocals 1.5 dB', [vocalsBy(-1.5), snareBy(-1.5)]).status).toBe('rejected');
        });

        it('row 6: an inherited call changes nothing but the value its clause binds', () => {
            const vocalsWithExtra = {
                name: 'setTrackGain',
                arguments: { trackId: 'track-vocals', deltaDb: -1.5, automationRecordingPolicy: 'suppressed' },
            };

            expect(refine(P1_CARD, 'make the vocals 1.5 dB', [vocalsWithExtra, snareBy(-2)])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('automationRecordingPolicy'),
            });
        });

        it('row 7: "not the snare" removes the Snare and protects it', () => {
            const result = refine(P1_CARD, 'not the snare', [vocalsBy(-3)]);

            expect(commandsOf(result)).toEqual([{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 }]);
            expect(result.status === 'grounded' ? result.groundingBasis?.protectedUnchanged : null).toEqual(
                expect.arrayContaining([
                    { id: 'track-snare', name: 'Snare' },
                    { id: 'track-drum-bus', name: 'Drum Bus' },
                ])
            );
        });

        it('row 8: "not the snare" with the Snare kept is refused', () => {
            const result = refine(P1_CARD, 'not the snare', [vocalsBy(-3), snareBy(-2)]);

            expect(result).toMatchObject({ status: 'rejected', rejectionReason: expect.stringContaining('removes') });
        });

        it('row 8: a removal holds even when the refinement text grounds the kept command by itself', () => {
            const result = refine(P1_CARD, 'turn Vocals down 3 dB and turn Snare down 2 dB, but drop the snare gain', [
                vocalsBy(-3),
                snareBy(-2),
            ]);

            expect(result).toMatchObject({ status: 'rejected', rejectionReason: expect.stringContaining('removes') });
        });

        it('row 8: a removal naming only part of a name is refused or asked, and "not" an object off the card protects it', () => {
            const bassKept = refine(P1_CARD, 'not the bass', [vocalsBy(-3), snareBy(-2)]);

            expect(commandsOf(bassKept)).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
            ]);
            expect(bassKept.status === 'grounded' ? bassKept.groundingBasis?.protectedUnchanged : null).toEqual(
                expect.arrayContaining([{ id: 'track-bass', name: 'Bass' }])
            );
            expect(refine(P1_CARD, 'drop the bass', [vocalsBy(-3), snareBy(-2)])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('names no single'),
            });
            expect(refine(P1_CARD, 'not the snare drum', [vocalsBy(-3)]).status).toBe('clarify');
            expect(commandsOf(refine(P1_CARD, 'leave the snare alone', [vocalsBy(-3)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
            ]);
        });

        it('row 9: dropping the Vocals as well is refused as a silent omission', () => {
            expect(refine(P1_CARD, 'not the snare', [])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('omits'),
            });
            expect(refine(P1_CARD, 'make the vocals 1.5 dB', [vocalsBy(-1.5)])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('omits'),
            });
        });

        it('row 10: a Bass pan nobody asked for is refused', () => {
            const result = refine(P1_CARD, 'make the vocals 1.5 dB', [
                vocalsBy(-1.5),
                snareBy(-2),
                { name: 'setTrackPan', arguments: { trackId: 'track-bass', pan: -30 } },
            ]);

            expect(result.status).toBe('rejected');
        });

        it('row 11: retargeting the Vocals change to another track is refused', () => {
            const bass = { name: 'setTrackGain', arguments: { trackId: 'track-bass', deltaDb: -1.5 } };

            expect(refine(P1_CARD, 'make the vocals 1.5 dB', [bass, snareBy(-2)]).status).toBe('rejected');
        });

        it('row 12: the Drum Bus the request left unchanged stays protected through the refinement', () => {
            const drumBus = { name: 'setTrackGain', arguments: { trackId: 'track-drum-bus', deltaDb: -1 } };
            const result = refine(P1_CARD, 'make the vocals 1.5 dB and turn the Drum Bus down 1 dB', [
                vocalsBy(-1.5),
                snareBy(-2),
                drumBus,
            ]);

            expect(result).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('"Drum Bus"'),
            });
        });

        it('row 15: a value change and a removal together admit', () => {
            expect(commandsOf(refine(P1_CARD, 'make the vocals 1.5 dB, not the snare', [vocalsBy(-1.5)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
            ]);
        });

        it('row 15: a value bound to a command the same refinement removes is refused', () => {
            expect(refine(P1_CARD, 'make the snare 1 dB, not the snare', [vocalsBy(-3)])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining(
                    '1 dB in "make the snare 1 dB" can only mean a pending change'
                ),
            });
        });

        it('a figure binds only among the commands the refinement keeps', () => {
            const result = refine(P1_CARD, 'not the vocals, make it 1 dB', [snareBy(-1)]);

            expect(commandsOf(result)).toEqual([{ type: 'setTrackGain', trackId: 'track-snare', deltaDb: -1 }]);
            expect(result.status === 'grounded' ? result.refinement?.keptDirectionActionIndexes : null).toEqual([0]);
            expect(refine(P1_CARD, 'not the vocals, make it 1 dB', [snareBy(-2)]).status).toBe('rejected');
        });

        it('a figure whose only pending change of its unit is removed is refused by that figure', () => {
            const bassPan = { name: 'setTrackPan', arguments: { trackId: 'track-bass', pan: -30 } };
            const card = { prompt: 'turn Vocals down 3 dB and pan Bass 30% left', calls: [vocalsBy(-3), bassPan] };
            const result = refine(card, 'not the vocals, make it 1 dB', [bassPan]);

            expect(result).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining(
                    '1 dB in "make it 1 dB" can only mean a pending change the refinement removes'
                ),
            });
            expect(result.status === 'rejected' ? result.rejectionReason : '').not.toContain('leaves out');
        });

        it('row 15b: an added pan grounds in the refinement text beside the inherited change', () => {
            const bassPan = { name: 'setTrackPan', arguments: { trackId: 'track-bass', pan: -30 } };
            const result = refine(P1_CARD, 'make the vocals 1.5 dB, not the snare, and pan Bass 30% left', [
                vocalsBy(-1.5),
                bassPan,
            ]);

            expect(commandsOf(result)).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
                { type: 'setTrackPan', trackId: 'track-bass', pan: -30 },
            ]);
            expect(result.status === 'grounded' ? result.refinement : null).toBeDefined();
        });

        it('row 19: an inherited command whose target left the project is refused', () => {
            const basis = cardBasis(P1, P1_PLAN);
            const withoutSnare = projectContext(BASE_TRACKS.filter((track) => track.id !== 'track-snare'));

            expect(ground('make the vocals 1.5 dB', [vocalsBy(-1.5), snareBy(-2)], basis, withoutSnare)).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('track-snare is no longer in the project'),
            });
        });

        it('row 19: an inherited target the request text no longer names uniquely is refused', () => {
            const basis = cardBasis(P1, P1_PLAN);
            const twoVocals = projectContext([...BASE_TRACKS, projectTrack('track-vocals-double', 'Vocals')]);

            expect(ground('make the snare 1 dB', [vocalsBy(-3), snareBy(-1)], basis, twoVocals)).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('no longer grounds'),
            });
        });

        it('a batch a specialized workflow decides inherits nothing from the card', () => {
            const workflowBatch = groundCompiledCommandBatch({
                toolCalls: [vocalsBy(-1.5), snareBy(-2)],
                context: CONTEXT,
                prompt: 'make the vocals 1.5 dB',
                projectRevision: undefined,
                workflowCapabilityId: 'drum-routing',
                compilerEvidence: undefined,
                selectedCompilations: [],
                transformCommands: [],
                transformTargetIds: [],
                creativeAuthority: undefined,
                providerProposal: null,
                refinementBasis: cardBasis(P1, P1_PLAN),
            });

            expect(workflowBatch.status).toBe('rejected');
        });

        it('a card holding a command with an empty target tuple carries no basis and inherits nothing', () => {
            const marker = (name: string, beat: number): ProviderCall => ({
                name: 'addMarker',
                arguments: { name, beat },
            });
            const card = {
                prompt: 'add a marker at beat 0 named Verse and add a marker at beat 16 named Chorus',
                calls: [marker('Verse', 0), marker('Chorus', 16)],
            };
            const reversed = [marker('Chorus', 16), marker('Verse', 0)];
            const targetLessTypes = [
                'addTrack',
                'addMarker',
                'createBus',
                'addSection',
                'removeMarker',
                'setMarkerColor',
                'removeSection',
                'renameSection',
                'setTempo',
            ];

            expect(
                targetLessTypes.filter((type) => getExecutableAppActionGroundingRules(type)?.targetRules.length !== 0)
            ).toEqual([]);

            for (const [prompt, calls] of [
                [card.prompt, card.calls],
                [`${P0} and ${card.prompt}`, [vocalsBy(-3), ...card.calls]],
            ] as const) {
                expect(ground(prompt, calls)).toMatchObject({ status: 'grounded', groundingBasis: undefined });
            }
            expect(refineStoredCard(card, 'thanks', reversed).status).toBe('rejected');
            expect(
                refineStoredCard(
                    card,
                    'add a marker at beat 16 named Chorus and add a marker at beat 0 named Verse',
                    reversed
                )
            ).toEqual({ status: 'valid', reason: null });
        });

        it('row 18: the chain keeps its root request even once no command reads it', () => {
            const restated = 'turn Vocals down 1.5 dB and turn Snare down 2 dB';
            const result = refine(P1_CARD, restated, [vocalsBy(-1.5), snareBy(-2)]);
            const basis = result.status === 'grounded' ? result.groundingBasis : undefined;

            expect(basis?.commands.map((command) => basis.sources[command.source]?.text)).toEqual([restated, restated]);
            expect(basis?.sources.map((source) => source.text)).toEqual([P1, restated]);
            expect(basis?.rootText).toBe(P1);
        });

        it('row 21: a refinement restating the whole request admits', () => {
            expect(commandsOf(refine(P1_CARD, P1, [vocalsBy(-3), snareBy(-2)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
            ]);
        });
    });

    describe('reading the direction a refinement states against a pending boost', () => {
        const UP_CARD = { prompt: 'turn Vocals up 3 dB', calls: [vocalsBy(3)] };

        it('"by minus 1.5 dB" and "by −1.5 dB" read the spoken and typeset minus as the sign', () => {
            for (const refinement of ['make it by minus 1.5 dB', 'make it by −1.5 dB']) {
                expect(commandsOf(refine(UP_CARD, refinement, [vocalsBy(-1.5)]))).toEqual([
                    { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
                ]);
                expect(refine(UP_CARD, refinement, [vocalsBy(1.5)]).status).toBe('rejected');
            }
        });

        it('"make it minus 1.5 dB" and "make it −1.5 dB" ask, as a signed figure with no connector does', () => {
            for (const refinement of ['make it minus 1.5 dB', 'make it −1.5 dB', 'make it -1.5 dB']) {
                for (const calls of [[vocalsBy(1.5)], [vocalsBy(-1.5)]]) {
                    const result = refine(UP_CARD, refinement, calls);

                    expect(result.status).toBe('clarify');
                    expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : '').toContain('-1.5 dB');
                }
            }
        });

        it('reads an en dash, a non-breaking hyphen or a spaced hyphen after "by" as the minus sign', () => {
            for (const refinement of ['by –1.5 dB', 'by ‑1.5 dB', 'by - 1.5 dB', 'make it by – 1.5 dB']) {
                expect(commandsOf(refine(UP_CARD, refinement, [vocalsBy(-1.5)]))).toEqual([
                    { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
                ]);
                expect(refine(UP_CARD, refinement, [vocalsBy(1.5)]).status).toBe('rejected');
            }
        });

        it('asks about a dash-signed figure with no connector, as it asks about "-1.5 dB"', () => {
            for (const refinement of ['make it –1.5 dB', 'make it ‑1.5 dB', 'make it - 1.5 dB']) {
                for (const calls of [[vocalsBy(1.5)], [vocalsBy(-1.5)]]) {
                    const result = refine(UP_CARD, refinement, calls);

                    expect(result.status).toBe('clarify');
                    expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : '').toContain('-1.5 dB');
                }
            }
        });

        it('"drop it 1.5 dB" reads "drop" as down, as any level request does, and admits -1.5 dB', () => {
            expect(commandsOf(refine(UP_CARD, 'drop it 1.5 dB', [vocalsBy(-1.5)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
            ]);
            expect(refine(UP_CARD, 'drop it 1.5 dB', [vocalsBy(1.5)]).status).toBe('rejected');
        });

        it('"bump it 1.5 dB" states a word that may be a direction and asks instead of keeping the boost', () => {
            for (const calls of [[vocalsBy(1.5)], [vocalsBy(-1.5)]]) {
                const result = refine(UP_CARD, 'bump it 1.5 dB', calls);

                expect(result.status).toBe('clarify');
                expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : '').toContain('"bump"');
            }
        });

        it('a figure clause stating both a lowering and a raising word asks which way it goes', () => {
            for (const [card, refinement] of [
                [P0_CARD, 'turn it up 2 dB down'],
                [P0_CARD, 'turn it down 2 dB louder'],
                [UP_CARD, 'turn it up 2 dB down'],
            ] as const) {
                for (const calls of [[vocalsBy(-2)], [vocalsBy(2)]]) {
                    const result = refine(card, refinement, calls);

                    expect({
                        refinement,
                        calls,
                        asked: result.status === 'clarify' ? result.planningOutcome.questions[0] : result.status,
                    }).toEqual({ refinement, calls, asked: 'Should 2 dB go up or down?' });
                }
            }
        });

        it('a clause with no direction cue still keeps the pending boost', () => {
            for (const refinement of ['less, make it 1.5 dB', 'make it 1.5 dB']) {
                const result = refine(UP_CARD, refinement, [vocalsBy(1.5)]);

                expect(commandsOf(result)).toEqual([{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: 1.5 }]);
                expect(result.status === 'grounded' ? result.refinement?.keptDirectionActionIndexes : null).toEqual([
                    0,
                ]);
                expect(refine(UP_CARD, refinement, [vocalsBy(-1.5)]).status).toBe('rejected');
            }
        });
    });

    describe('a negated clause removes the change it names, or asks, and never binds a value', () => {
        const UP_CARD = { prompt: 'turn Vocals up 3 dB', calls: [vocalsBy(3)] };
        const AT_CARD = {
            prompt: 'put Vocals at -6 dB',
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -6 } }],
        };
        const vocalsAt = (gainDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-vocals', gainDb },
        });
        const snareAt = (gainDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-snare', gainDb },
        });

        function statusOf(
            card: { prompt: string; calls: readonly ProviderCall[] },
            refinement: string,
            calls: readonly ProviderCall[]
        ) {
            return { refinement, calls, status: refine(card, refinement, calls).status };
        }

        it('against a pending boost, a negated cut, lower, turn-down or louder asks', () => {
            const refinements = [
                "don't cut it 2 dB",
                'do not lower it by 2 dB',
                'never turn it down 2 dB',
                'not louder than 2 dB',
            ];
            for (const refinement of refinements) {
                for (const calls of [[vocalsBy(-2)], [vocalsBy(2)]]) {
                    expect(statusOf(UP_CARD, refinement, calls)).toEqual({ refinement, calls, status: 'clarify' });
                }
            }
        });

        it('against a pending cut, "don\'t raise it 2 dB" asks rather than admitting +2 dB', () => {
            for (const calls of [[vocalsBy(2)], [vocalsBy(-2)]]) {
                const result = refine(P0_CARD, "don't raise it 2 dB", calls);

                expect(result.status).toBe('clarify');
                expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : '').toContain(
                    '"don\'t raise it 2 dB" says what not to do'
                );
            }
        });

        it('against a pending absolute level, "don\'t drop it 3 dB" asks rather than landing at -9 dB', () => {
            for (const calls of [[vocalsAt(-9)], [vocalsAt(-3)]]) {
                expect(statusOf(AT_CARD, "don't drop it 3 dB", calls)).toMatchObject({ status: 'clarify' });
            }
        });

        it('"not", "except", "except for" or "without" before a pending track removes its change and protects it', () => {
            for (const refinement of [
                'not the snare',
                'except the snare',
                'except for the snare',
                'without the snare',
            ]) {
                const result = refine(P1_CARD, refinement, [vocalsBy(-3)]);

                expect({ refinement, commands: commandsOf(result) }).toEqual({
                    refinement,
                    commands: [{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 }],
                });
                expect(result.status === 'grounded' ? result.groundingBasis?.protectedUnchanged : null).toEqual(
                    expect.arrayContaining([{ id: 'track-snare', name: 'Snare' }])
                );
                expect({ refinement, status: refine(P1_CARD, refinement, P1_PLAN).status }).toEqual({
                    refinement,
                    status: 'rejected',
                });
            }
        });

        it('any other negated clause naming an object or stating a figure asks, whatever the batch keeps', () => {
            const refinements = [
                "don't raise Snare",
                "don't turn Snare up 2 dB",
                'never boost Snare',
                'do not change the snare',
                "don't drop the snare",
                "don't turn the snare down 2 dB",
                "don't turn the bass down 2 dB",
                'make the vocals 1.5 dB, not the snare at 2 dB',
                'make the vocals 1.5 dB, except the snare at 2 dB',
            ];
            for (const refinement of refinements) {
                for (const calls of [[vocalsBy(-3)], P1_PLAN, [vocalsBy(-1.5)], [vocalsBy(-1.5), snareAt(2)]]) {
                    expect(statusOf(P1_CARD, refinement, calls)).toEqual({ refinement, calls, status: 'clarify' });
                }
            }
        });

        it('an "except" or "without" right after a protection or rest-of-mix clause asks whether it keeps or removes that change', () => {
            const refinements = [
                'make the vocals 1.5 dB, keep everything else unchanged except the snare',
                'make the vocals 1.5 dB, everything else stays as is except the snare',
                'make the vocals 1.5 dB and leave everything else alone except the snare',
                'make the vocals 1.5 dB, leave the rest unchanged without the snare',
                'make the vocals 1.5 dB, nothing else should change except the snare',
                'make the vocals 1.5 dB, leaving the drum bus unchanged except the snare',
                'make the vocals 1.5 dB, everything else unchanged, except the snare',
            ];
            for (const refinement of refinements) {
                for (const calls of [[vocalsBy(-1.5)], [vocalsBy(-1.5), snareBy(-2)]]) {
                    const result = refine(P1_CARD, refinement, calls);

                    expect({
                        refinement,
                        calls,
                        asked: result.status === 'clarify' ? result.planningOutcome.questions[0] : result.status,
                    }).toEqual({
                        refinement,
                        calls,
                        asked: expect.stringContaining('after a protection does not say whether'),
                    });
                }
            }
            // An "except" after a value clause still removes the change it names and protects it.
            const removed = refine(P1_CARD, 'make the vocals 1.5 dB, except the snare', [vocalsBy(-1.5)]);

            expect(commandsOf(removed)).toEqual([{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 }]);
            expect(removed.status === 'grounded' ? removed.groundingBasis?.protectedUnchanged : null).toEqual(
                expect.arrayContaining([{ id: 'track-snare', name: 'Snare' }])
            );
            expect(
                refine(P1_CARD, 'make the vocals 1.5 dB, except the snare', [vocalsBy(-1.5), snareBy(-2)]).status
            ).toBe('rejected');
        });

        it('a negation with an operation word removes only that operation of the object it names, keeping its pan', () => {
            const snarePan = { name: 'setTrackPan', arguments: { trackId: 'track-snare', pan: -30 } };
            const card = {
                prompt: 'turn Vocals down 3 dB, turn Snare down 2 dB and pan Snare 30% left',
                calls: [vocalsBy(-3), snareBy(-2), snarePan],
            };
            const result = refine(card, 'not the snare gain', [vocalsBy(-3), snarePan]);

            expect(commandsOf(result)).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                { type: 'setTrackPan', trackId: 'track-snare', pan: -30 },
            ]);
            expect(refine(card, 'not the snare gain', [vocalsBy(-3)])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('omits a pending setTrackPan'),
            });
        });

        it('a negation with no figure naming nothing in the project is left alone, and one naming an object off the card protects it', () => {
            for (const restated of [`${P1}, not too loud`, `${P1} without changing anything else`]) {
                expect({ restated, commands: commandsOf(refine(P1_CARD, restated, P1_PLAN)) }).toEqual({
                    restated,
                    commands: [
                        { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                        { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
                    ],
                });
            }
            const bassProtected = refine(
                P1_CARD,
                'turn Vocals down 3 dB and turn Snare down 2 dB, but not the Bass, leaving the Drum Bus unchanged',
                P1_PLAN
            );

            expect(bassProtected.status).toBe('grounded');
            expect(
                bassProtected.status === 'grounded' ? bassProtected.groundingBasis?.protectedUnchanged : null
            ).toEqual(expect.arrayContaining([{ id: 'track-bass', name: 'Bass' }]));
            expect(refine(P1_CARD, `${P1}, not at 2 dB`, P1_PLAN).status).toBe('clarify');
            // Right after the protection the request ends on, "but not the Bass" may carve the Bass out of it.
            expect(refine(P1_CARD, `${P1}, but not the Bass`, P1_PLAN).status).toBe('clarify');
        });

        it('asks a negation naming nothing beside a removal, which may withdraw it', () => {
            const rows = [
                'remove the snare, or not',
                'remove the snare, maybe not',
                'remove the snare, never',
                'remove the snare... or not',
                'not the snare, not sure',
                'not the snare, not really',
                'not the snare, not yet',
                'not the snare, not now',
                'not the snare, not quite',
                'not the snare, not at all',
                'not the snare, not that',
                // The refinement text grounds this batch by itself, so the final check asks it.
                'turn Vocals down 3 dB, remove the snare, or not',
            ];
            expect(
                rows.map((refinement) => {
                    const result = refine(P1_CARD, refinement, [vocalsBy(-3)]);
                    return {
                        refinement,
                        asked: result.status === 'clarify' ? result.planningOutcome.questions[0] : result.status,
                    };
                })
            ).toEqual(
                rows.map((refinement) => ({
                    refinement,
                    asked: expect.stringContaining('beside a removal does not say whether that change is removed'),
                }))
            );
            // The removal alone still removes and protects the snare.
            const removed = refine(P1_CARD, 'not the snare', [vocalsBy(-3)]);

            expect(commandsOf(removed)).toEqual([{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 }]);
        });
    });

    describe('a removal names its object by the full name it states first', () => {
        const drumBusBy = (deltaDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-drum-bus', deltaDb },
        });

        it('"leave Drum Bus alone" names the Drum Bus, never what is left once its generic noun is read off', () => {
            const card = {
                prompt: 'turn Vocals down 3 dB and turn Snare down 2 dB, leave Drum Bus alone',
                calls: P1_PLAN,
            };
            for (const refinement of [
                'turn Vocals down 3 dB and turn Snare down 1 dB, leave Drum Bus alone',
                'turn Vocals down 3 dB and turn Snare down 1 dB, leave the Drum Bus alone',
            ]) {
                const result = refine(card, refinement, [vocalsBy(-3), snareBy(-1)]);

                expect({ refinement, commands: commandsOf(result) }).toEqual({
                    refinement,
                    commands: [
                        { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                        { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -1 },
                    ],
                });
            }
        });

        it('"drop the Drum Bus gain" reads its operation word off only because the full name names nothing', () => {
            const card = {
                prompt: 'turn Vocals down 3 dB and turn Drum Bus down 2 dB',
                calls: [vocalsBy(-3), drumBusBy(-2)],
            };

            expect(commandsOf(refine(card, 'turn Vocals down 3 dB, drop the Drum Bus gain', [vocalsBy(-3)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
            ]);
        });

        it('"Bass Mute" names the Bass Mute track, never the mute of the Bass track', () => {
            const context = projectContext([...BASE_TRACKS, projectTrack('track-bass-mute', 'Bass Mute')]);
            const bassMuteCut: ProviderCall = {
                name: 'setTrackGain',
                arguments: { trackId: 'track-bass-mute', deltaDb: -3 },
            };
            const bassMute: ProviderCall = { name: 'muteTrack', arguments: { trackId: 'track-bass', muted: true } };
            const card = { prompt: 'turn Bass Mute down 3 dB and mute track-bass', calls: [bassMuteCut, bassMute] };
            for (const refinement of ['drop Bass Mute', 'not Bass Mute', 'leave Bass Mute alone']) {
                expect({ refinement, commands: commandsOf(refine(card, refinement, [bassMute], context)) }).toEqual({
                    refinement,
                    commands: [{ type: 'muteTrack', trackId: 'track-bass' }],
                });
                expect({ refinement, status: refine(card, refinement, [bassMuteCut], context).status }).toEqual({
                    refinement,
                    status: 'rejected',
                });
            }
        });
    });

    describe('a comparative checks the bound value against the pending one', () => {
        const AT_CARD = {
            prompt: 'put Vocals at -6 dB',
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -6 } }],
        };
        const vocalsAt = (gainDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-vocals', gainDb },
        });

        it('against a pending mix of 40% (now 25%), "more" asks for above 40% and "less" for below it', () => {
            const rows: Array<[string, number, string]> = [
                ['more, make it 5%', 5, 'rejected'],
                ['less, 5%', 5, 'grounded'],
                ['less, make it 10%', 10, 'grounded'],
                ['more, make it 60%', 60, 'grounded'],
                ['less, make it 60%', 60, 'rejected'],
            ];
            for (const [refinement, value, status] of rows) {
                expect({ refinement, status: refine(PD_CARD, refinement, [reverbMix(value)]).status }).toEqual({
                    refinement,
                    status,
                });
            }
        });

        it('against a pending level of -6 dB (now about -1.9 dB), "less" lands below -6 dB and "more" above it', () => {
            const rows: Array<[string, number, string]> = [
                ['less, put it at -9 dB', -9, 'grounded'],
                ['more, put it at -9 dB', -9, 'rejected'],
                ['more, put it at -3 dB', -3, 'grounded'],
                ['less, put it at -3 dB', -3, 'rejected'],
            ];
            for (const [refinement, gainDb, status] of rows) {
                expect({ refinement, status: refine(AT_CARD, refinement, [vocalsAt(gainDb)]).status }).toEqual({
                    refinement,
                    status,
                });
            }
        });

        it('against a pending move of -3 dB, "less" and "more" compare how far it moves', () => {
            expect(refine(P0_CARD, 'more, make it 4 dB', [vocalsBy(-4)]).status).toBe('grounded');
            expect(refine(P0_CARD, 'more, make it 1.5 dB', [vocalsBy(-1.5)]).status).toBe('rejected');
        });

        it('a landing has no move to compare with a pending move, so "less, at -1 dB" is refused', () => {
            expect(refine(P0_CARD, 'less, at -1 dB', [vocalsAt(-1)])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('"less" cannot be compared with the pending'),
            });
        });

        it('against a pending move, a comparative beside the figure asks whether it replaces or adds to the move', () => {
            const rows: Array<[string, number]> = [
                ['turn Vocals down 2 dB more', -2],
                ['turn Vocals down 2 dB more', -5],
                ['turn Vocals down 5 dB less', -5],
                ['turn Vocals down 5 dB less', 2],
                ['make it 1 dB quieter', -1],
                ['make it 1 dB quieter', -4],
                ['make it 3 dB louder', 3],
                ['make it 3 dB louder', 0],
            ];
            for (const [refinement, deltaDb] of rows) {
                expect({
                    refinement,
                    deltaDb,
                    status: refine(P0_CARD, refinement, [vocalsBy(deltaDb)]).status,
                }).toEqual({ refinement, deltaDb, status: 'clarify' });
            }
        });

        it('against a pending absolute level, a comparative beside a landing asks, while a move lands from it', () => {
            expect(refine(AT_CARD, 'put Vocals at -9 dB more', [vocalsAt(-9)]).status).toBe('clarify');
            expect(commandsOf(refine(AT_CARD, 'make it 3 dB quieter', [vocalsAt(-9)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', gainDb: -9 },
            ]);
        });
    });

    describe('a value that is no level binds only an unsigned figure in its own unit', () => {
        const bassPan = (pan: number): ProviderCall => ({
            name: 'setTrackPan',
            arguments: { trackId: 'track-bass', pan },
        });
        const PAN_CARD = { prompt: 'pan Bass 30% left', calls: [bassPan(-30)] };
        const toneDevice: ProjectTrack['devices'][number] = {
            id: 'device-tone',
            type: 'Tone',
            bypassed: false,
            parameters: [{ id: 'tilt', name: 'Tilt', type: 'float', value: 0, minValue: -6, maxValue: 6, unit: 'dB' }],
        };
        const TONE_CONTEXT = projectContext([
            ...BASE_TRACKS,
            projectTrack('track-piano', 'Piano', { deviceCount: 1, devices: [toneDevice] }),
        ]);
        const tilt = (value: number): ProviderCall => ({
            name: 'setDeviceParameter',
            arguments: { deviceId: 'device-tone', paramId: 'tilt', value },
        });
        const TONE_CARD = { prompt: 'set Tone tilt to 3', calls: [tilt(3)] };
        const tempo = (bpm: number): ProviderCall => ({ name: 'setTempo', arguments: { bpm } });
        const TEMPO_CARD = { prompt: 'set tempo to 120', calls: [tempo(120)] };

        it('a signed pan figure asks for the side, whichever minus or dash signs it', () => {
            for (const refinement of [
                'put it at minus 20',
                'put it at -20',
                'put it at −20',
                'put it at - 20',
                'put it at – 20',
                'put it at ‑20',
            ]) {
                for (const pan of [20, -20]) {
                    expect({ refinement, pan, status: refine(PAN_CARD, refinement, [bassPan(pan)]).status }).toEqual({
                        refinement,
                        pan,
                        status: 'clarify',
                    });
                }
            }
            expect(commandsOf(refine(PAN_CARD, 'make it 20 left', [bassPan(-20)]))).toEqual([
                { type: 'setTrackPan', trackId: 'track-bass', pan: -20 },
            ]);
        });

        it('a signed figure for a bipolar device parameter asks, while an unsigned landing binds', () => {
            for (const value of [5, -5]) {
                expect(refine(TONE_CARD, 'make it to minus 5', [tilt(value)], TONE_CONTEXT).status).toBe('clarify');
            }
            expect(commandsOf(refine(TONE_CARD, 'make it to 5', [tilt(5)], TONE_CONTEXT))).toEqual([
                { type: 'setDeviceParameter', deviceId: 'device-tone', paramId: 'tilt', value: 5 },
            ]);
        });

        it('a tempo card carries no basis, so a tempo figure in another unit than bpm grounds in its own text', () => {
            const rows = [
                ['make it 100 Hz', 100],
                ['make it 50 percent', 50],
            ] as const;
            expect(
                rows.map(([refinement, bpm]) => ({
                    refinement,
                    status: refineStoredCard(TEMPO_CARD, refinement, [tempo(bpm)]).status,
                }))
            ).toEqual(rows.map(([refinement]) => ({ refinement, status: 'rejected' })));
        });
    });

    describe('reading side and direction words outside the object names a refinement states', () => {
        const NAMED_CONTEXT = projectContext([
            ...BASE_TRACKS,
            projectTrack('track-left-guitar', 'Left Guitar'),
            projectTrack('track-up-lead', 'Up Lead'),
            projectTrack('track-down-bass', 'Down Bass'),
        ]);
        const guitarPan = (pan: number): ProviderCall => ({
            name: 'setTrackPan',
            arguments: { trackId: 'track-left-guitar', pan },
        });
        const gainBy = (trackId: string, deltaDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId, deltaDb },
        });
        const GUITAR_CARD = { prompt: 'pan Left Guitar 30 left', calls: [guitarPan(-30)] };

        it('"make Left Guitar 20" states no side, so it asks rather than admitting +20', () => {
            for (const calls of [[guitarPan(20)], [guitarPan(-20)]]) {
                const result = refine(GUITAR_CARD, 'make Left Guitar 20', calls, NAMED_CONTEXT);

                expect(result.status).toBe('clarify');
                expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : '').toContain(
                    'positive or negative'
                );
            }
        });

        it('"make Left Guitar 20 left" reads the side after the name and admits -20', () => {
            expect(
                commandsOf(refine(GUITAR_CARD, 'make Left Guitar 20 left', [guitarPan(-20)], NAMED_CONTEXT))
            ).toEqual([{ type: 'setTrackPan', trackId: 'track-left-guitar', pan: -20 }]);
            expect(refine(GUITAR_CARD, 'make Left Guitar 20 left', [guitarPan(20)], NAMED_CONTEXT).status).toBe(
                'rejected'
            );
        });

        it('a track named "Up Lead" or "Down Bass" supplies no direction to the figure beside it', () => {
            const leadCard = { prompt: 'turn Up Lead down 3 dB', calls: [gainBy('track-up-lead', -3)] };
            const bassCard = { prompt: 'turn Down Bass up 3 dB', calls: [gainBy('track-down-bass', 3)] };

            expect(
                commandsOf(refine(leadCard, 'make Up Lead 1.5 dB', [gainBy('track-up-lead', -1.5)], NAMED_CONTEXT))
            ).toEqual([{ type: 'setTrackGain', trackId: 'track-up-lead', deltaDb: -1.5 }]);
            expect(refine(leadCard, 'make Up Lead 1.5 dB', [gainBy('track-up-lead', 1.5)], NAMED_CONTEXT).status).toBe(
                'rejected'
            );
            expect(
                commandsOf(refine(bassCard, 'make Down Bass 1.5 dB', [gainBy('track-down-bass', 1.5)], NAMED_CONTEXT))
            ).toEqual([{ type: 'setTrackGain', trackId: 'track-down-bass', deltaDb: 1.5 }]);
            expect(
                refine(bassCard, 'make Down Bass 1.5 dB', [gainBy('track-down-bass', -1.5)], NAMED_CONTEXT).status
            ).toBe('rejected');
        });
    });

    describe('moving a pending absolute level', () => {
        const AT_CARD = {
            prompt: 'put Vocals at -6 dB',
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -6 } }],
        };
        const vocalsAt = (gainDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-vocals', gainDb },
        });

        it('"make it 3 dB quieter" moves the pending -6 dB to -9 dB, never 3 dB below the fader now', () => {
            expect(commandsOf(refine(AT_CARD, 'make it 3 dB quieter', [vocalsAt(-9)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', gainDb: -9 },
            ]);
            expect(refine(AT_CARD, 'make it 3 dB quieter', [vocalsBy(-3)]).status).toBe('rejected');
            expect(refine(AT_CARD, 'make it 3 dB quieter', [vocalsAt(-3)]).status).toBe('rejected');
        });

        it('"make it 3 dB louder" moves the pending -6 dB to -3 dB', () => {
            expect(commandsOf(refine(AT_CARD, 'make it 3 dB louder', [vocalsAt(-3)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', gainDb: -3 },
            ]);
            expect(refine(AT_CARD, 'make it 3 dB louder', [vocalsBy(3)]).status).toBe('rejected');
            expect(refine(AT_CARD, 'make it 3 dB louder', [vocalsAt(-9)]).status).toBe('rejected');
        });
    });

    describe('a referenced level phrase in a refinement means every pending command on its object, the value binder deciding', () => {
        const SEND_TRACKS: readonly ProjectTrack[] = [
            projectTrack('track-vocals', 'Vocals', { sends: [{ busId: 'track-reverb', level: 0.5, preFader: false }] }),
            ...BASE_TRACKS.slice(1),
            projectTrack('track-reverb', 'Reverb', { kind: 'bus' }),
            projectTrack('track-drums', 'Drums'),
        ];
        const SEND_CONTEXT = projectContext(SEND_TRACKS);
        const sendAt = (levelDb: number): ProviderCall => ({
            name: 'setSend',
            arguments: { trackId: 'track-vocals', busId: 'track-reverb', levelDb },
        });
        const SEND_CARD = { prompt: 'set send from Vocals to Reverb to -6 dB', calls: [sendAt(-6)] };
        const RAISED_SEND_CARD = { prompt: 'raise Vocals send to Reverb to -6 dB', calls: [sendAt(-6)] };
        const muteDrums: ProviderCall = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };
        const MUTE_AND_SEND_CARD = {
            prompt: 'set send from Vocals to Reverb to -6 dB and mute Drums',
            calls: [sendAt(-6), muteDrums],
        };

        function sendLevelsOf(result: ReturnType<typeof ground>) {
            if (result.status !== 'grounded') {
                return result.status;
            }
            return result.actions.flatMap((action) =>
                action.type === 'setSend' ? [payloadOf(action).levelDb] : [action.type]
            );
        }

        it.each([
            ['Reverb down 2 dB', -8],
            ['Reverb down 2 dB please', -8],
            ['Reverb up 2 dB', -4],
            ['Vocals down 2 dB', -8],
            ['Vocals up 2 dB', -4],
        ])('"%s" moves the pending send level, never the fader of the track it names', (refinement, levelDb) => {
            const result = refine(SEND_CARD, refinement, [sendAt(levelDb)], SEND_CONTEXT);

            expect(sendLevelsOf(result)).toEqual([levelDb]);
        });

        it('refuses a fader level for the object when the pending send takes the level', () => {
            const fader: ProviderCall = { name: 'setTrackGain', arguments: { trackId: 'track-reverb', deltaDb: -2 } };

            expect(refine(SEND_CARD, 'Reverb down 2 dB', [fader], SEND_CONTEXT).status).toBe('rejected');
        });

        it('refuses a send level that is not the pending one moved by the stated change', () => {
            expect(refine(SEND_CARD, 'Reverb down 2 dB', [sendAt(-4)], SEND_CONTEXT).status).toBe('rejected');
            expect(refine(SEND_CARD, 'Reverb down 2 dB', [sendAt(-6)], SEND_CONTEXT).status).toBe('rejected');
        });

        it('reads the phrase on a card that also holds a command on another object', () => {
            const result = refine(MUTE_AND_SEND_CARD, 'Reverb down 2 dB', [sendAt(-8), muteDrums], SEND_CONTEXT);

            expect(sendLevelsOf(result)).toEqual([-8, 'muteTrack']);
        });

        it('reads the phrase on a send card whose request was worded as a fader verb', () => {
            const result = refine(RAISED_SEND_CARD, 'Reverb down 2 dB', [sendAt(-8)], SEND_CONTEXT);

            expect(sendLevelsOf(result)).toEqual([-8]);
        });

        it('still reads the phrase as a fader level when no pending command on its object takes a level', () => {
            const result = refine(P0_CARD, 'Vocals down 2 dB', [vocalsBy(-2)]);

            expect(commandsOf(result)).toEqual([{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -2 }]);
        });

        it('reads a phrase on an object only a mute card holds as a fader level, which the card does not take', () => {
            const muteCard = { prompt: 'mute Drums', calls: [muteDrums] };

            expect(refine(muteCard, 'Drums down 2 dB', [vocalsBy(-2)], SEND_CONTEXT).status).toBe('rejected');
        });
    });

    describe('a refinement never takes the referenced level fallback', () => {
        const DRUMS_CONTEXT = projectContext([...BASE_TRACKS, projectTrack('track-drums', 'Drums')]);
        const drumsBy = (deltaDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-drums', deltaDb },
        });
        const DRUMS_CARD = {
            prompt: 'set Drums to -6 dB',
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb: -6 } }],
        };

        it.each([
            ['Drums down 2 dB', -2],
            ['Drums up 2 dB', 2],
        ])('refuses "%s" as a change of the pending absolute Drums level', (refinement, deltaDb) => {
            const result = refine(DRUMS_CARD, refinement, [drumsBy(deltaDb)], DRUMS_CONTEXT);

            expect(result.status).toBe('rejected');
        });

        it('refuses a new track level a refinement states only as a referenced level phrase', () => {
            const result = refine(
                P0_CARD,
                'Vocals down 1 dB, Drums up 2 dB',
                [vocalsBy(-1), drumsBy(2)],
                DRUMS_CONTEXT
            );

            expect(result.status).toBe('rejected');
        });
    });

    describe('a refinement asks about a held-state clause the explicit reader cannot read', () => {
        const DRUMS_CONTEXT = projectContext([...BASE_TRACKS, projectTrack('track-drums', 'Drums')]);
        const drumsBy = (deltaDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-drums', deltaDb },
        });

        it.each([
            ['turn Drums down 2 dB and keep the Drums locked to the grid', 'keep the Drums locked'],
            [
                'turn Drums down 2 dB and the Drums stay locked to the grid',
                'turn Drums down 2 dB and the Drums stay locked',
            ],
        ])('asks about "%s" with no action', (refinement, clause) => {
            const result = refine(P0_CARD, refinement, [vocalsBy(-3), drumsBy(-2)], DRUMS_CONTEXT);

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.reason : null).toBe(
                `Could not tell which tracks the protection "${clause}" keeps unchanged, so the request needs clarifying`
            );
            expect(result.status === 'clarify' ? result.planningOutcome.questions : []).toEqual([
                'Which tracks should stay unchanged? Name each track to leave alone, for example "keep Vocals unchanged"',
            ]);
        });

        it('asks about two unread held clauses in the plural, quoting both', () => {
            const result = refine(
                P0_CARD,
                'turn Drums down 2 dB; keep Drums locked to the grid; keep Bass locked to the grid',
                [vocalsBy(-3), drumsBy(-2)],
                DRUMS_CONTEXT
            );

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.reason : null).toBe(
                'Could not tell which tracks the protections "keep Drums locked", "keep Bass locked" keep unchanged, so the request needs clarifying'
            );
        });

        it.each([
            ['an opening curly quote', 'Lead \u201CA'],
            ['a closing curly quote', 'Lead A\u201D'],
            ['a pair of curly quotes', 'Lead \u201CA\u201D'],
            ['an empty name', ''],
            ['a blank name', '   '],
        ])('skips the first track in the question when its name is %s', (_label, name) => {
            const oddContext = projectContext([
                projectTrack('track-lead', name),
                ...BASE_TRACKS,
                projectTrack('track-drums', 'Drums'),
            ]);

            const result = refine(
                P0_CARD,
                'turn Drums down 2 dB and keep the Drums locked to the grid',
                [vocalsBy(-3), drumsBy(-2)],
                oddContext
            );

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.questions : []).toEqual([
                'Which tracks should stay unchanged? Name each track to leave alone, for example "keep Vocals unchanged"',
            ]);
        });

        it('names the first uniquely named track when the first two tracks share a name', () => {
            const sharedContext = projectContext([
                projectTrack('track-snare', 'Snare'),
                projectTrack('track-snare-b', 'Snare'),
                projectTrack('track-vocals', 'Vocals'),
            ]);

            const result = refine(
                P0_CARD,
                'turn Vocals down 2 dB and keep the Vocals locked to the grid',
                [vocalsBy(-2)],
                sharedContext
            );

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.questions : []).toEqual([
                'Which tracks should stay unchanged? Name each track to leave alone, for example "keep Vocals unchanged"',
            ]);
        });

        it('names no track in the question when every track name is shared', () => {
            const sharedContext = projectContext([
                ...BASE_TRACKS,
                ...BASE_TRACKS.map((track) => projectTrack(`${track.id}-b`, track.name)),
            ]);

            // The pending card grounds in the ordinary project; only the refinement meets the shared names.
            const result = ground(
                'turn Vocals down 2 dB and keep the Vocals locked to the grid',
                [vocalsBy(-2)],
                cardBasis(P0_CARD.prompt, P0_CARD.calls),
                sharedContext
            );

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.questions : []).toEqual([
                'Which tracks should stay unchanged? Name each track to leave alone, for example "keep <track name> unchanged"',
            ]);
        });

        it('names the first track of a project with no Drums track in the question', () => {
            const leadContext = projectContext([projectTrack('track-lead', 'Lead'), ...BASE_TRACKS]);
            const leadBy = (deltaDb: number): ProviderCall => ({
                name: 'setTrackGain',
                arguments: { trackId: 'track-lead', deltaDb },
            });

            const result = refine(
                P0_CARD,
                'turn Lead down 2 dB and keep the Lead locked to the grid',
                [vocalsBy(-3), leadBy(-2)],
                leadContext
            );

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.questions : []).toEqual([
                'Which tracks should stay unchanged? Name each track to leave alone, for example "keep Lead unchanged"',
            ]);
        });

        it('skips a quoted first track in the question when its name holds a double quote', () => {
            const quotedContext = projectContext([
                projectTrack('track-lead', 'Lead "A"'),
                ...BASE_TRACKS,
                projectTrack('track-drums', 'Drums'),
            ]);

            const result = refine(
                P0_CARD,
                'turn Drums down 2 dB and keep the Drums locked to the grid',
                [vocalsBy(-3), drumsBy(-2)],
                quotedContext
            );

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.questions : []).toEqual([
                'Which tracks should stay unchanged? Name each track to leave alone, for example "keep Vocals unchanged"',
            ]);
        });

        // The refinement grammar reads a rest-of-mix clause with a held word, but the explicit reader leaves the held
        // state unread and this question comes first, so each is asked rather than read (current behaviour).
        it.each([
            ['turn Drums down 2 dB, keep everything else locked', 'keep everything else locked'],
            // A comma is no hard boundary, so a stay clause is quoted from the request's start.
            ['turn Drums down 2 dB, the rest stays frozen', 'turn Drums down 2 dB, the rest stays frozen'],
            ['turn Drums down 2 dB and leave the rest safe', 'leave the rest safe'],
        ])('asks about the rest-of-mix held clause in "%s"', (refinement, clause) => {
            const result = refine(P0_CARD, refinement, [vocalsBy(-3), drumsBy(-2)], DRUMS_CONTEXT);

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.reason : null).toBe(
                `Could not tell which tracks the protection "${clause}" keeps unchanged, so the request needs clarifying`
            );
        });

        it('still grounds a held state the explicit reader reads', () => {
            const result = refine(
                P0_CARD,
                'turn Drums down 2 dB and keep the Bass locked',
                [vocalsBy(-3), drumsBy(-2)],
                DRUMS_CONTEXT
            );

            expect(result.status).toBe('grounded');
            expect(commandsOf(result)).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                { type: 'setTrackGain', trackId: 'track-drums', deltaDb: -2 },
            ]);
        });
    });

    describe('a referenced level phrase on a device parameter, a pan or a mixed card is read as main reads it', () => {
        const toneDevice: ProjectTrack['devices'][number] = {
            id: 'device-tone',
            type: 'Tone',
            bypassed: false,
            parameters: [{ id: 'tilt', name: 'Tilt', type: 'float', value: 0, minValue: -6, maxValue: 6, unit: 'dB' }],
        };
        const compDevice: ProjectTrack['devices'][number] = {
            id: 'device-comp',
            type: 'Comp',
            bypassed: false,
            parameters: [
                {
                    id: 'threshold',
                    name: 'Threshold',
                    type: 'float',
                    value: -10,
                    minValue: -60,
                    maxValue: 0,
                    unit: 'dB',
                },
            ],
        };
        const DEVICE_CONTEXT = projectContext([
            ...BASE_TRACKS,
            projectTrack('track-piano', 'Piano', { deviceCount: 1, devices: [toneDevice] }),
            projectTrack('track-guitar', 'Guitar', { deviceCount: 1, devices: [compDevice] }),
        ]);
        const tilt = (value: number): ProviderCall => ({
            name: 'setDeviceParameter',
            arguments: { deviceId: 'device-tone', paramId: 'tilt', value },
        });
        const threshold = (value: number): ProviderCall => ({
            name: 'setDeviceParameter',
            arguments: { deviceId: 'device-comp', paramId: 'threshold', value },
        });
        const pianoBy = (deltaDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-piano', deltaDb },
        });
        const bassPan = (pan: number): ProviderCall => ({
            name: 'setTrackPan',
            arguments: { trackId: 'track-bass', pan },
        });
        const TONE_CARD = { prompt: 'set Tone tilt to 3', calls: [tilt(3)] };
        const COMP_CARD = { prompt: 'set Comp threshold to -20 dB', calls: [threshold(-20)] };
        const MIXED_CARD = { prompt: 'turn Piano down 3 dB and set Tone tilt to 3', calls: [pianoBy(-3), tilt(3)] };
        const PAN_CARD = { prompt: 'pan Bass 30% left', calls: [bassPan(-30)] };

        it.each(['set Tilt to 5 dB', 'set the Tilt to 5 dB', 'set Tone to 5 dB'])(
            'grounds "%s" as the pending tilt, which the device parameter takes',
            (refinement) => {
                const result = refine(TONE_CARD, refinement, [tilt(5)], DEVICE_CONTEXT);

                expect(commandsOf(result)).toEqual([
                    { type: 'setDeviceParameter', deviceId: 'device-tone', paramId: 'tilt', value: 5 },
                ]);
            }
        );

        it('grounds "set Tilt to 5 dB" as the tilt beside a fader the card also holds', () => {
            const result = refine(MIXED_CARD, 'set Tilt to 5 dB', [pianoBy(-3), tilt(5)], DEVICE_CONTEXT);

            expect(commandsOf(result)).toEqual([
                { type: 'setTrackGain', trackId: 'track-piano', deltaDb: -3 },
                { type: 'setDeviceParameter', deviceId: 'device-tone', paramId: 'tilt', value: 5 },
            ]);
        });

        it.each(['Tilt up 2 dB', 'Tilt down 2 dB', 'Tone up 2 dB'])(
            'asks about "%s", a relative figure for a device parameter',
            (refinement) => {
                expect(refine(TONE_CARD, refinement, [tilt(5)], DEVICE_CONTEXT).status).toBe('clarify');
            }
        );

        it.each([
            'set Threshold to -12 dB',
            'set Comp to -12 dB',
            'Threshold down 6 dB',
            'Threshold up 6 dB',
            'Comp down 6 dB',
        ])('asks about "%s", a signed or relative figure for a device parameter', (refinement) => {
            expect(refine(COMP_CARD, refinement, [threshold(-12)], DEVICE_CONTEXT).status).toBe('clarify');
        });

        it.each(['Bass up 2 dB', 'Bass down 2 dB'])(
            'asks about "%s" on a pan card, whose pending value is in percent',
            (refinement) => {
                expect(refine(PAN_CARD, refinement, [bassPan(-30)], DEVICE_CONTEXT).status).toBe('clarify');
            }
        );

        it('asks which pending change "Piano down 2 dB" means when the card holds a fader and a device on Piano', () => {
            const result = refine(MIXED_CARD, 'Piano down 2 dB', [pianoBy(-2), tilt(3)], DEVICE_CONTEXT);

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : '').toContain(
                'Which pending change should 2 dB apply to?'
            );
        });
    });

    describe('protections a refinement inherits', () => {
        const decayDevice: ProjectTrack['devices'][number] = {
            ...reverbDevice,
            parameters: [
                { id: 'mix', name: 'Mix', type: 'float', value: 25, minValue: 0, maxValue: 100, unit: '%' },
                { id: 'decay', name: 'Decay', type: 'float', value: 30, minValue: 0, maxValue: 100, unit: '%' },
            ],
        };
        const KEYS_CONTEXT = projectContext([
            ...BASE_TRACKS.filter((track) => track.id !== 'track-keys'),
            projectTrack('track-keys', 'Keys', { deviceCount: 1, devices: [decayDevice] }),
        ]);
        const reverbDecay = (value: number): ProviderCall => ({
            name: 'setDeviceParameter',
            arguments: { deviceId: 'device-reverb', paramId: 'decay', value },
        });

        it('refuses a change to the device parameter the request left unchanged', () => {
            const card = { prompt: 'set Keys Reverb mix to 40%, leaving decay unchanged', calls: [reverbMix(40)] };
            expect(cardBasis(card.prompt, card.calls, KEYS_CONTEXT).protectedUnchanged.map(({ id }) => id)).toEqual([
                'device-reverb:decay',
            ]);

            const result = refine(card, 'set Keys Reverb decay to 60%', [reverbMix(40), reverbDecay(60)], KEYS_CONTEXT);

            expect(result).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('Decay = 30 %", which the request chain leaves unchanged'),
            });
        });

        it('refuses an array-target command whose members include a protected track', () => {
            const kit = {
                name: 'createVcaGroup',
                arguments: { name: 'Kit', trackIds: ['track-snare', 'track-drum-bus'] },
            };
            const result = refine(
                P1_CARD,
                'make the vocals 1.5 dB and create VCA group for Snare and Drum Bus named Kit',
                [vocalsBy(-1.5), snareBy(-2), kit]
            );

            expect(result).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('"Drum Bus", which the request chain leaves unchanged'),
            });
        });

        describe('objects a protected track owns', () => {
            const PROTECTING_CARD = {
                prompt: 'turn Vocals down 3 dB, leaving the Drum Bus unchanged',
                calls: [vocalsBy(-3)],
            };
            const drumGainLane: NonNullable<ProjectContext['automationLanes']>[number] = {
                id: 'lane-drum-gain',
                trackId: 'track-drum-bus',
                parameterId: 'gain',
                name: 'Drum Bus Volume',
                enabled: true,
                minValue: 0,
                maxValue: 2,
                points: [],
            };
            const drumsVca = { id: 'vca-drums', name: 'Drums', gain: 1, muted: false, trackIds: ['track-drum-bus'] };
            const OWNED_CONTEXT: ProjectContext = {
                ...projectContext([projectTrack('track-vocals', 'Vocals'), projectTrack('track-drum-bus', 'Drum Bus')]),
                automationLanes: [drumGainLane],
                vcaGroups: [drumsVca],
            };
            const PROTECTED_REASON = '"Drum Bus", which the request chain leaves unchanged';

            it('refuses a change to an automation lane on the protected track', () => {
                const laneOff = {
                    name: 'setAutomationLaneEnabled',
                    arguments: { laneId: 'lane-drum-gain', enabled: false },
                };
                const unprotected = ground(
                    'disable automation lane Drum Bus Volume',
                    [laneOff],
                    undefined,
                    OWNED_CONTEXT
                );
                expect(unprotected.status).toBe('grounded');

                const result = refine(
                    PROTECTING_CARD,
                    'disable automation lane Drum Bus Volume',
                    [vocalsBy(-3), laneOff],
                    OWNED_CONTEXT
                );

                expect(result).toMatchObject({
                    status: 'rejected',
                    rejectionReason: expect.stringContaining(PROTECTED_REASON),
                });
            });

            it('refuses a change to a VCA group whose members include the protected track', () => {
                const vcaGain = { name: 'setVcaGain', arguments: { vcaGroupId: 'vca-drums', gain: 0.8 } };
                vcaGroupStore.set({ groups: [drumsVca] });
                try {
                    const unprotected = ground('set vca gain Drums to 80%', [vcaGain], undefined, OWNED_CONTEXT);
                    expect(unprotected.status).toBe('grounded');

                    const result = refine(
                        PROTECTING_CARD,
                        'set vca gain Drums to 80%',
                        [vocalsBy(-3), vcaGain],
                        OWNED_CONTEXT
                    );

                    expect(result).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining(PROTECTED_REASON),
                    });
                } finally {
                    vcaGroupStore.set(defaultVcaGroupState);
                }
            });

            it('protects the member tracks of a VCA group the refinement leaves unchanged', () => {
                const kit = { id: 'vca-kit', name: 'Kit', gain: 1, muted: false, trackIds: ['track-snare'] };
                const kitContext: ProjectContext = {
                    ...projectContext([projectTrack('track-vocals', 'Vocals'), projectTrack('track-snare', 'Snare')]),
                    vcaGroups: [kit],
                };
                const card = { prompt: P0, calls: [vocalsBy(-3)] };

                const kept = refine(
                    card,
                    'make the vocals 1.5 dB, leaving Kit unchanged',
                    [vocalsBy(-1.5)],
                    kitContext
                );
                expect(kept.status).toBe('grounded');

                const member = refine(
                    card,
                    'make the vocals 1.5 dB and turn Snare down 2 dB, leaving Kit unchanged',
                    [vocalsBy(-1.5), snareBy(-2)],
                    kitContext
                );
                expect(member).toMatchObject({
                    status: 'rejected',
                    rejectionReason: expect.stringContaining('"Snare", which the request chain leaves unchanged'),
                });
            });

            it('protects the member tracks of a VCA group the request excludes', () => {
                const kit = { id: 'vca-kit', name: 'Kit', gain: 1, muted: false, trackIds: ['track-snare'] };
                const kitContext: ProjectContext = {
                    ...projectContext([projectTrack('track-vocals', 'Vocals'), projectTrack('track-snare', 'Snare')]),
                    vcaGroups: [kit],
                };
                const card = { prompt: 'turn Vocals down 3 dB except Kit', calls: [vocalsBy(-3)] };

                const member = refine(card, 'turn Snare down 2 dB', [vocalsBy(-3), snareBy(-2)], kitContext);
                expect(member).toMatchObject({
                    status: 'rejected',
                    rejectionReason: expect.stringContaining('"Snare", which the request chain leaves unchanged'),
                });
            });

            it('keeps the member tracks of a VCA group a request kept intact', () => {
                const kit = { id: 'vca-kit', name: 'Kit', gain: 1, muted: false, trackIds: ['track-snare'] };
                const kitContext: ProjectContext = {
                    ...projectContext([projectTrack('track-vocals', 'Vocals'), projectTrack('track-snare', 'Snare')]),
                    vcaGroups: [kit],
                };
                const card = { prompt: 'turn Vocals down 3 dB and keep Kit intact', calls: [vocalsBy(-3)] };

                expect(refine(card, 'turn Snare down 2 dB', [vocalsBy(-3), snareBy(-2)], kitContext)).toMatchObject({
                    status: 'rejected',
                    rejectionReason: expect.stringContaining('"Snare", which the request chain leaves unchanged'),
                });
            });

            describe('the selected track a request leaves alone', () => {
                const selectedContext: ProjectContext = {
                    ...projectContext([projectTrack('track-vocals', 'Vocals'), projectTrack('track-snare', 'Snare')]),
                    selectedTrackId: 'track-vocals',
                };
                const vocalsPan = { name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan: -20 } };

                it('refuses a refinement that changes the whole selected track', () => {
                    const card = {
                        prompt: 'turn Snare down 3 dB and leave the selected track alone',
                        calls: [snareBy(-3)],
                    };

                    expect(
                        refine(card, 'turn Vocals down 1 dB', [snareBy(-3), vocalsBy(-1)], selectedContext)
                    ).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which the request chain leaves unchanged'),
                    });
                });

                it('refuses a refinement that changes only the control the request kept', () => {
                    const card = {
                        prompt: "turn Snare down 3 dB and leave the selected track's fader alone",
                        calls: [snareBy(-3)],
                    };

                    expect(
                        refine(card, 'turn Vocals down 1 dB', [snareBy(-3), vocalsBy(-1)], selectedContext)
                    ).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which the request chain leaves unchanged'),
                    });
                    expect(refine(card, 'pan Vocals 20% left', [snareBy(-3), vocalsPan], selectedContext).status).toBe(
                        'grounded'
                    );
                });

                it.each(["leave the selected track's fader alone", 'leave the selected track’s fader alone'])(
                    'refuses a refinement that changes the control a possessive form kept in "%s"',
                    (protection) => {
                        const card = { prompt: `turn Snare down 3 dB and ${protection}`, calls: [snareBy(-3)] };

                        expect(
                            refine(card, 'turn Vocals down 1 dB', [snareBy(-3), vocalsBy(-1)], selectedContext)
                        ).toMatchObject({
                            status: 'rejected',
                            rejectionReason: expect.stringContaining(
                                '"Vocals", which the request chain leaves unchanged'
                            ),
                        });
                    }
                );

                it('keeps a possessive control protection through a second refinement', () => {
                    const card = {
                        prompt: "turn Snare down 3 dB and leave the selected track's fader alone",
                        calls: [snareBy(-3)],
                    };
                    const first = ground(
                        'make Snare 2 dB',
                        [snareBy(-2)],
                        cardBasis(card.prompt, card.calls, selectedContext),
                        selectedContext
                    );
                    if (first.status !== 'grounded' || first.groundingBasis === undefined) {
                        throw new Error('Expected the first refinement to ground with a basis.');
                    }

                    expect(
                        ground(
                            'turn Vocals down 1 dB',
                            [snareBy(-2), vocalsBy(-1)],
                            first.groundingBasis,
                            selectedContext
                        )
                    ).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which the request chain leaves unchanged'),
                    });
                });

                const threeTrackContext = (selectedTrackId: string): ProjectContext => ({
                    ...projectContext([
                        projectTrack('track-vocals', 'Vocals'),
                        projectTrack('track-snare', 'Snare'),
                        projectTrack('track-bass', 'Bass'),
                    ]),
                    selectedTrackId,
                });

                it('keeps what the card protected when the selection has since moved', () => {
                    const card = {
                        prompt: "turn Snare down 3 dB and leave the selected track's fader alone",
                        calls: [snareBy(-3)],
                    };
                    const basis = cardBasis(card.prompt, card.calls, threeTrackContext('track-vocals'));

                    expect(basis.protectedControls).toEqual([
                        { trackId: 'track-vocals', operations: ['setTrackGain'] },
                    ]);
                    expect(
                        ground(
                            'turn Vocals down 1 dB',
                            [snareBy(-3), vocalsBy(-1)],
                            basis,
                            threeTrackContext('track-bass')
                        )
                    ).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which the request chain leaves unchanged'),
                    });
                });

                it('keeps the whole selected track a card protected when the selection has since moved', () => {
                    const card = {
                        prompt: 'turn Snare down 3 dB and leave the selected track alone',
                        calls: [snareBy(-3)],
                    };

                    expect(
                        ground(
                            'turn Vocals down 1 dB',
                            [snareBy(-3), vocalsBy(-1)],
                            cardBasis(card.prompt, card.calls, threeTrackContext('track-vocals')),
                            threeTrackContext('track-bass')
                        )
                    ).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which the request chain leaves unchanged'),
                    });
                });

                it.each([
                    'turn Snare down 3 dB and leave Vocals alone',
                    'turn Snare down 3 dB and keep Vocals as is',
                    'turn Snare down 3 dB; Vocals stays as is',
                    'turn Snare down 3 dB and do not change Vocals',
                    'turn Snare down 3 dB and leave the Vocals fader alone',
                    'turn Snare down 3 dB and leave the Vocal track alone',
                ])('keeps the track a card named by its exact name in "%s"', (prompt) => {
                    const card = { prompt, calls: [snareBy(-3)] };

                    expect(
                        refine(card, 'turn Vocals down 1 dB', [snareBy(-3), vocalsBy(-1)], selectedContext)
                    ).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which the request chain leaves unchanged'),
                    });
                });

                it('keeps the recorded protections across a second refinement', () => {
                    const card = { prompt: 'turn Snare down 3 dB and leave Vocals alone', calls: [snareBy(-3)] };
                    const first = refine(card, 'make Snare 2 dB', [snareBy(-2)], selectedContext);
                    if (first.status !== 'grounded' || first.groundingBasis === undefined) {
                        throw new Error('Expected the first refinement to ground with a basis.');
                    }

                    expect(
                        ground(
                            'turn Vocals down 1 dB',
                            [snareBy(-2), vocalsBy(-1)],
                            first.groundingBasis,
                            selectedContext
                        )
                    ).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which the request chain leaves unchanged'),
                    });
                });

                it('reads a basis without the recorded protections against the live project, as it always did', () => {
                    const card = {
                        prompt: "turn Snare down 3 dB and leave the selected track's fader alone",
                        calls: [snareBy(-3)],
                    };
                    const legacy = cardBasis(card.prompt, card.calls, threeTrackContext('track-vocals'));
                    delete legacy.protectedControls;
                    const refinement = (selected: string) =>
                        ground(
                            'turn Vocals down 1 dB',
                            [snareBy(-3), vocalsBy(-1)],
                            legacy,
                            threeTrackContext(selected)
                        );

                    expect(refinement('track-vocals')).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which the request chain leaves unchanged'),
                    });
                    expect(refinement('track-bass').status).toBe('grounded');
                });

                it('never reads a recorded selection protection against the live selection', () => {
                    const card = {
                        prompt: 'turn Snare down 3 dB and leave the selected track alone',
                        calls: [snareBy(-3)],
                    };
                    const basis = cardBasis(card.prompt, card.calls, threeTrackContext('track-vocals'));
                    const bassBy = (deltaDb: number): ProviderCall => ({
                        name: 'setTrackGain',
                        arguments: { trackId: 'track-bass', deltaDb },
                    });

                    expect(
                        ground('turn Bass down 1 dB', [snareBy(-3), bassBy(-1)], basis, threeTrackContext('track-bass'))
                            .status
                    ).toBe('grounded');
                });

                it('keeps the control a card protected on a compiled refinement', () => {
                    const context = threeTrackContext('track-bass');
                    const basis = cardBasis(
                        "turn Snare down 3 dB and leave the selected track's fader alone",
                        [snareBy(-3)],
                        threeTrackContext('track-vocals')
                    );
                    const compiled = compileArbitraryCommandList({
                        context,
                        revision: 'revision-compiled-refinement',
                        calls: [
                            {
                                name: 'command.batch.propose',
                                arguments: {
                                    plan: asCommandBatchProposal({ calls: [vocalsBy(-1)] }).arguments.plan,
                                    list: {
                                        schemaVersion: 1,
                                        items: ['Vocals', 'Bass'].map((name) => ({
                                            id: `level-${name}`,
                                            name: 'setTrackGain',
                                            arguments: { deltaDb: -1 },
                                            selector: {
                                                targetArgument: 'trackId',
                                                entity: 'track',
                                                where: { name },
                                                quantity: { unit: 'targets', exactly: 1 },
                                            },
                                        })),
                                    },
                                },
                            },
                        ],
                    });
                    if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
                        throw new Error('Expected the refinement list to compile.');
                    }

                    expect(
                        groundCompiledCommandBatch({
                            toolCalls: compiled.compilerEvidence.commands,
                            compilerEvidence: compiled.compilerEvidence,
                            context,
                            prompt: 'turn Vocals and Bass down 1 dB',
                            projectRevision: 'revision-compiled-refinement',
                            workflowCapabilityId: undefined,
                            selectedCompilations: [],
                            transformCommands: [],
                            transformTargetIds: [],
                            creativeAuthority: undefined,
                            providerProposal: null,
                            refinementBasis: basis,
                        })
                    ).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which a protection in it leaves alone'),
                    });
                });

                it('keeps whole-owner exceptions across changed selection, repeated refinement and compilation', () => {
                    const original = threeTrackContext('track-vocals');
                    const moved = threeTrackContext('track-bass');
                    const root = cardBasis(
                        'turn Snare down 3 dB and leave the selected track alone except for the fader',
                        [snareBy(-3)],
                        original
                    );
                    const first = ground('make Snare 2 dB', [snareBy(-2)], root, moved);
                    if (first.status !== 'grounded' || first.groundingBasis === undefined) {
                        throw new Error('Expected the first refinement with its basis.');
                    }
                    const second = ground('make Snare 1 dB', [snareBy(-1)], first.groundingBasis, moved);
                    if (second.status !== 'grounded' || second.groundingBasis === undefined) {
                        throw new Error('Expected the second refinement with its basis.');
                    }
                    const basis = second.groundingBasis;
                    expect(basis.protectedControls).toContainEqual({
                        trackId: 'track-vocals',
                        operations: [],
                        exceptOperations: ['setTrackGain'],
                    });
                    expect(basis.protectedUnchanged).toEqual([]);
                    expect(basis.sources).toEqual(root.sources);
                    expect(basis.commands[0]).toMatchObject({
                        source: 0,
                        sourceCallIndex: 0,
                        payload: { trackId: 'track-snare', deltaDb: -1 },
                    });

                    const variants = [
                        {
                            name: 'setTrackGain',
                            arguments: { deltaDb: -1 },
                            text: 'turn Vocals down 1 dB',
                            allowed: true,
                        },
                        { name: 'setTrackPan', arguments: { pan: -20 }, text: 'pan Vocals 20% left', allowed: false },
                        {
                            name: 'renameTrack',
                            arguments: { name: 'Lead' },
                            text: 'rename Vocals to "Lead"',
                            allowed: false,
                        },
                    ];
                    for (const variant of variants) {
                        const compiled = compileArbitraryCommandList({
                            context: moved,
                            revision: 'revision-exception',
                            calls: [
                                {
                                    name: 'command.batch.propose',
                                    arguments: {
                                        plan: asCommandBatchProposal({ calls: [snareBy(-1)] }).arguments.plan,
                                        list: {
                                            schemaVersion: 1,
                                            items: [
                                                {
                                                    id: 'snare',
                                                    name: 'setTrackGain',
                                                    arguments: { deltaDb: -1 },
                                                    selector: {
                                                        targetArgument: 'trackId',
                                                        entity: 'track',
                                                        where: { name: 'Snare' },
                                                        quantity: { unit: 'targets', exactly: 1 },
                                                    },
                                                },
                                                {
                                                    id: 'vocals',
                                                    name: variant.name,
                                                    arguments: variant.arguments,
                                                    selector: {
                                                        targetArgument: 'trackId',
                                                        entity: 'track',
                                                        where: { name: 'Vocals' },
                                                        quantity: { unit: 'targets', exactly: 1 },
                                                    },
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        });
                        if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
                            throw new Error('Expected the exception replacement to compile.');
                        }
                        const result = groundCompiledCommandBatch({
                            toolCalls: compiled.compilerEvidence.commands,
                            compilerEvidence: compiled.compilerEvidence,
                            context: moved,
                            prompt: `turn Snare down 1 dB and ${variant.text}`,
                            projectRevision: 'revision-exception',
                            workflowCapabilityId: undefined,
                            selectedCompilations: [],
                            transformCommands: [],
                            transformTargetIds: [],
                            creativeAuthority: undefined,
                            providerProposal: null,
                            refinementBasis: basis,
                        });
                        expect({ type: variant.name, status: result.status }).toEqual({
                            type: variant.name,
                            status: variant.allowed ? 'grounded' : 'rejected',
                        });
                        if (result.status === 'grounded') {
                            expect(result.actions.map((action) => action.type)).toEqual([
                                'setTrackGain',
                                'setTrackGain',
                            ]);
                            expect(result.providerProposal?.scope.protectedTargetIds ?? []).not.toContain(
                                'track-vocals'
                            );
                        } else if (result.status === 'rejected') {
                            expect(result.rejectionReason).toContain('"Vocals", which a protection in it leaves alone');
                        }
                    }
                });

                it('lets a later positive protection restrict an earlier exception', () => {
                    const context = threeTrackContext('track-vocals');
                    const basis = cardBasis(
                        'turn Snare down 3 dB and leave the selected track alone except for the fader',
                        [snareBy(-3)],
                        context
                    );
                    const first = ground('make Snare 2 dB and keep the Vocals as is', [snareBy(-2)], basis, context);
                    if (first.status !== 'grounded' || first.groundingBasis === undefined) {
                        throw new Error('Expected the restricted refinement with its basis.');
                    }
                    expect(first.groundingBasis.protectedUnchanged).toContainEqual({
                        id: 'track-vocals',
                        name: 'Vocals',
                    });
                    expect(first.groundingBasis.protectedControls).toContainEqual({
                        trackId: 'track-vocals',
                        operations: [],
                        exceptOperations: ['setTrackGain'],
                    });
                    expect(
                        ground(
                            'turn Vocals down 1 dB',
                            [snareBy(-2), vocalsBy(-1)],
                            first.groundingBasis,
                            threeTrackContext('track-bass')
                        )
                    ).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which the request chain leaves unchanged'),
                    });
                });

                it('keeps the whole selected owner when a compiled replacement retains the original call', () => {
                    const context = threeTrackContext('track-bass');
                    const basis = cardBasis(
                        'turn Snare down 3 dB and leave the selected track alone',
                        [snareBy(-3)],
                        threeTrackContext('track-vocals')
                    );
                    expect(basis.protectedUnchanged).toContainEqual({ id: 'track-vocals', name: 'Vocals' });
                    const compiled = compileArbitraryCommandList({
                        context,
                        revision: 'revision-compiled-refinement',
                        calls: [
                            {
                                name: 'command.batch.propose',
                                arguments: {
                                    plan: asCommandBatchProposal({ calls: [snareBy(-3), vocalsBy(-1)] }).arguments.plan,
                                    list: {
                                        schemaVersion: 1,
                                        items: [
                                            {
                                                id: 'snare',
                                                name: 'setTrackGain',
                                                arguments: { deltaDb: -3 },
                                                selector: {
                                                    targetArgument: 'trackId',
                                                    entity: 'track',
                                                    where: { name: 'Snare' },
                                                    quantity: { unit: 'targets', exactly: 1 },
                                                },
                                            },
                                            {
                                                id: 'vocals',
                                                name: 'setTrackGain',
                                                arguments: { deltaDb: -1 },
                                                selector: {
                                                    targetArgument: 'trackId',
                                                    entity: 'track',
                                                    where: { name: 'Vocals' },
                                                    quantity: { unit: 'targets', exactly: 1 },
                                                },
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    });
                    if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
                        throw new Error('Expected the replacement to compile.');
                    }
                    expect(
                        groundCompiledCommandBatch({
                            toolCalls: compiled.compilerEvidence.commands,
                            compilerEvidence: compiled.compilerEvidence,
                            context,
                            prompt: 'turn Snare down 3 dB and Vocals down 1 dB',
                            projectRevision: 'revision-compiled-refinement',
                            workflowCapabilityId: undefined,
                            selectedCompilations: [],
                            transformCommands: [],
                            transformTargetIds: [],
                            creativeAuthority: undefined,
                            providerProposal: null,
                            refinementBasis: basis,
                        })
                    ).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which a protection in it leaves alone'),
                    });
                });

                it('keeps the selected track a request kept intact', () => {
                    const card = {
                        prompt: 'turn Snare down 3 dB and keep the selected track intact',
                        calls: [snareBy(-3)],
                    };

                    expect(
                        refine(card, 'turn Vocals down 1 dB', [snareBy(-3), vocalsBy(-1)], selectedContext)
                    ).toMatchObject({
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('"Vocals", which the request chain leaves unchanged'),
                    });
                });
            });
        });
    });

    describe('cards no ordinary request decided', () => {
        type CardRoute = Partial<Parameters<typeof groundCompiledCommandBatch>[0]>;

        /** P1 grounded as a card some application route decided, and the basis that card carries. */
        function routedCardBasis(route: CardRoute) {
            const card = groundCompiledCommandBatch({
                toolCalls: P1_PLAN,
                context: CONTEXT,
                prompt: P1,
                projectRevision: undefined,
                workflowCapabilityId: undefined,
                compilerEvidence: undefined,
                selectedCompilations: [],
                transformCommands: [],
                transformTargetIds: [],
                creativeAuthority: undefined,
                providerProposal: null,
                ...route,
            });
            if (card.status !== 'grounded') {
                const reason = card.status === 'rejected' ? card.rejectionReason : card.status;
                throw new Error(`Expected the routed P1 card to ground: ${reason}`);
            }
            return card.groundingBasis;
        }

        function compiledP1(revision: string) {
            const compiled = compileArbitraryCommandList({
                context: CONTEXT,
                revision,
                calls: [
                    {
                        name: 'command.batch.propose',
                        arguments: {
                            plan: asCommandBatchProposal({ calls: P1_PLAN }).arguments.plan,
                            list: {
                                schemaVersion: 1,
                                items: [
                                    ['Vocals', -3],
                                    ['Snare', -2],
                                ].map(([name, deltaDb]) => ({
                                    id: `level-${String(name)}`,
                                    name: 'setTrackGain',
                                    arguments: { deltaDb },
                                    selector: {
                                        targetArgument: 'trackId',
                                        entity: 'track',
                                        where: { name },
                                        quantity: { unit: 'targets', exactly: 1 },
                                    },
                                })),
                            },
                        },
                    },
                ],
            });
            if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
                throw new Error(compiled.status === 'rejected' ? compiled.reason : 'Expected compiler evidence.');
            }
            return compiled.compilerEvidence;
        }

        it('the ordinary P1 card carries a basis a terse refinement inherits', () => {
            const basis = routedCardBasis({});

            expect(basis?.rootText).toBe(P1);
            expect(ground('make the vocals 1.5 dB', [vocalsBy(-1.5), snareBy(-2)], basis).status).toBe('grounded');
        });

        it('a workflow card carries no basis, so a terse refinement of it inherits nothing', () => {
            const basis = routedCardBasis({ workflowCapabilityId: 'stem-import-starting-mix' });

            expect(basis).toBeUndefined();
            expect(ground('make the vocals 1.5 dB', [vocalsBy(-1.5), snareBy(-2)], basis).status).toBe('rejected');
        });

        it('a batch whose grounded actions are not the provider calls one for one carries no basis', () => {
            const clip = (id: string, name: string, startBeat: number) => ({
                id,
                name,
                type: 'midi' as const,
                startBeat,
                endBeat: startBeat + 8,
                gain: 1,
                locked: false,
                noteCount: 4,
            });
            const intro = clip('clip-midi-intro', 'MIDI Intro', 0);
            const verse = clip('clip-midi-verse', 'MIDI Verse', 8);
            const glueContext: ProjectContext = {
                ...projectContext([
                    projectTrack('track-vocals', 'Vocals', {
                        kind: 'midi',
                        clipCount: 3,
                        clips: [intro, verse, clip('clip-midi-outro', 'MIDI Outro', 16)],
                    }),
                ]),
                glueEligibleClipPairs: [[intro.id, verse.id]],
            };
            const glue: ProviderCall = { name: 'glueClips', arguments: { clipIds: [intro.id, verse.id] } };
            const tempo: ProviderCall = { name: 'setTempo', arguments: { bpm: 130 } };

            // The request cancels its own glue, so grounding drops that call and the card holds one command
            // for two provider calls: no request clause stands behind each command one for one.
            const result = ground(
                "glue MIDI Intro and MIDI Verse clips, but don't glue them due to phase issues, then set tempo to 130",
                [glue, tempo],
                undefined,
                glueContext
            );

            expect(result).toMatchObject({ status: 'grounded', actions: [{ type: 'setTempo' }] });
            expect(result.status === 'grounded' ? result.groundingBasis : null).toBeUndefined();
        });

        it('a compiled command-list card carries no basis, so a terse refinement of it inherits nothing', () => {
            const revision = 'revision-compiled-p1';
            const compilerEvidence = compiledP1(revision);
            const basis = routedCardBasis({
                toolCalls: compilerEvidence.commands,
                prompt: 'turn Vocals down 3 dB and turn Snare down 2 dB',
                compilerEvidence,
                projectRevision: revision,
            });

            expect(basis).toBeUndefined();
            expect(ground('make the vocals 1.5 dB', [vocalsBy(-1.5), snareBy(-2)], basis).status).toBe('rejected');
        });
    });

    describe('against a device parameter card (Pd)', () => {
        it('admits a new percentage inside the parameter range', () => {
            expect(commandsOf(refine(PD_CARD, '50%', [reverbMix(50)]))).toEqual([
                { type: 'setDeviceParameter', deviceId: 'device-reverb', paramId: 'mix', value: 50 },
            ]);
        });

        it('row 13: "150%" is outside the Mix range and is refused', () => {
            expect(refine(PD_CARD, '150%', [reverbMix(150)]).status).toBe('rejected');
            expect(refine(PD_CARD, '150%', [reverbMix(100)]).status).toBe('rejected');
        });

        it('row 14: "3 dB" is not the unit the Mix parameter takes and is asked', () => {
            const result = refine(PD_CARD, '3 dB', [reverbMix(3)]);

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : '').toContain('in %');
        });

        it('a figure beside a relative word never lands as an absolute value', () => {
            const refinements: Array<[string, number]> = [
                ['make it 10% more', 10],
                ['make it 10 percent more', 10],
                ['make it 20% less', 20],
                ['decrease it 10%', 10],
                ['make it 10% bigger', 10],
                ['make it 10% smaller', 10],
                ['increase it 10%', 10],
                ['set it to 10% more', 10],
            ];
            for (const [refinement, figure] of refinements) {
                const result = refine(PD_CARD, refinement, [reverbMix(figure)]);

                expect({ refinement, status: result.status }).toEqual({ refinement, status: 'clarify' });
            }
        });

        it('a figure with no connector beside a word this reading cannot tell is asked', () => {
            const result = refine(PD_CARD, 'bump it 50%', [reverbMix(50)]);

            expect(result.status).toBe('clarify');
            expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : '').toContain('"bump"');
        });

        it('a unit word beside the figure states no direction', () => {
            for (const refinement of ['make it 50%', 'make it 50 percent', 'make it 50 per cent']) {
                expect({ refinement, commands: commandsOf(refine(PD_CARD, refinement, [reverbMix(50)])) }).toEqual({
                    refinement,
                    commands: [{ type: 'setDeviceParameter', deviceId: 'device-reverb', paramId: 'mix', value: 50 }],
                });
            }
        });

        it('"wet" beside a mix figure states no direction, while "dry" would invert it and is asked', () => {
            expect(commandsOf(refine(PD_CARD, 'make it 60% wet', [reverbMix(60)]))).toEqual([
                { type: 'setDeviceParameter', deviceId: 'device-reverb', paramId: 'mix', value: 60 },
            ]);
            const dry = refine(PD_CARD, 'make it 60% dry', [reverbMix(60)]);

            expect(dry.status).toBe('clarify');
            expect(dry.status === 'clarify' ? dry.planningOutcome.questions[0] : '').toContain('"dry"');
        });

        it('"wet" beside a figure for a parameter that is no mix is asked', () => {
            const decayDevice: ProjectTrack['devices'][number] = {
                ...reverbDevice,
                parameters: [
                    { id: 'decay', name: 'Decay', type: 'float', value: 25, minValue: 0, maxValue: 100, unit: '%' },
                ],
            };
            const context = projectContext([
                ...BASE_TRACKS.filter((track) => track.id !== 'track-keys'),
                projectTrack('track-keys', 'Keys', { deviceCount: 1, devices: [decayDevice] }),
            ]);
            const decay = (value: number): ProviderCall => ({
                name: 'setDeviceParameter',
                arguments: { deviceId: 'device-reverb', paramId: 'decay', value },
            });
            const card = { prompt: 'set Reverb decay to 40%', calls: [decay(40)] };

            expect(commandsOf(refine(card, 'make it 60%', [decay(60)], context))).toEqual([
                { type: 'setDeviceParameter', deviceId: 'device-reverb', paramId: 'decay', value: 60 },
            ]);
            expect(refine(card, 'make it 60% wet', [decay(60)], context).status).toBe('clarify');
        });

        it('binds a frequency in Hz and a tempo in bpm', () => {
            const filterDevice: ProjectTrack['devices'][number] = {
                id: 'device-filter',
                type: 'Filter',
                bypassed: false,
                parameters: [
                    {
                        id: 'cutoff',
                        name: 'Cutoff',
                        type: 'float',
                        value: 1000,
                        minValue: 20,
                        maxValue: 20000,
                        unit: 'Hz',
                    },
                ],
            };
            const context = projectContext([
                ...BASE_TRACKS,
                projectTrack('track-pad', 'Pad', { deviceCount: 1, devices: [filterDevice] }),
            ]);
            const cutoff = (value: number): ProviderCall => ({
                name: 'setDeviceParameter',
                arguments: { deviceId: 'device-filter', paramId: 'cutoff', value },
            });
            const tempo = (bpm: number): ProviderCall => ({ name: 'setTempo', arguments: { bpm } });

            expect(
                commandsOf(
                    refine(
                        { prompt: 'set Filter cutoff to 1000 Hz', calls: [cutoff(1000)] },
                        'make it 200 Hz',
                        [cutoff(200)],
                        context
                    )
                )
            ).toEqual([{ type: 'setDeviceParameter', deviceId: 'device-filter', paramId: 'cutoff', value: 200 }]);
            const tempoCard = { prompt: 'set tempo to 120', calls: [tempo(120)] };

            expect(refineStoredCard(tempoCard, 'make it 100 bpm', [tempo(100)]).status).toBe('rejected');
            expect(refineStoredCard(tempoCard, 'set tempo to 124', [tempo(124)])).toEqual({
                status: 'valid',
                reason: null,
            });
        });
    });

    describe('a pending command with no value', () => {
        const bassMute: ProviderCall = { name: 'muteTrack', arguments: { trackId: 'track-bass', muted: true } };

        it('a figure binds past a pending mute to the only pending level', () => {
            const card = { prompt: 'turn Vocals down 3 dB and mute Bass', calls: [vocalsBy(-3), bassMute] };

            expect(commandsOf(refine(card, 'make it 1.5 dB', [vocalsBy(-1.5), bassMute]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
                { type: 'muteTrack', trackId: 'track-bass' },
            ]);
        });

        it('a percentage binds past a pending mute to the only pending parameter, never asking which', () => {
            const card = { prompt: 'set Reverb mix to 40% and mute Bass', calls: [reverbMix(40), bassMute] };

            expect(commandsOf(refine(card, 'make it 50%', [reverbMix(50), bassMute]))).toEqual([
                { type: 'setDeviceParameter', deviceId: 'device-reverb', paramId: 'mix', value: 50 },
                { type: 'muteTrack', trackId: 'track-bass' },
            ]);
        });
    });

    describe('a card that creates a device carries no basis, and pairs its creation by what it creates', () => {
        const compressor: ProviderCall = {
            name: 'addDevice',
            arguments: { trackId: 'track-vocals', deviceType: 'Compressor', binding: 'vocal-compressor' },
        };
        const CREATING = 'add a Compressor to Vocals and turn Vocals down 3 dB';
        const DEVICE_CONTEXT: ProjectContext = {
            ...CONTEXT,
            availableDeviceTypes: [
                {
                    id: 'builtin-compressor',
                    name: 'Compressor',
                    parameters: [
                        {
                            id: 'comp-ratio',
                            name: 'Ratio',
                            type: 'float',
                            value: 4,
                            minValue: 1,
                            maxValue: 20,
                            unit: ':1',
                        },
                    ],
                },
            ],
        };

        function groundedActions(prompt: string, calls: readonly ProviderCall[]) {
            const grounded = ground(prompt, calls, undefined, DEVICE_CONTEXT);
            if (grounded.status !== 'grounded') {
                throw new Error(`Expected "${prompt}" to ground: ${JSON.stringify(grounded)}`);
            }
            return grounded.actions;
        }

        function admission(prompt: string, calls: readonly ProviderCall[]) {
            return validateRefinedProposalActions({
                pendingActions: groundedActions(CREATING, [compressor, vocalsBy(-3)]),
                actions: groundedActions(prompt, calls),
                prompt,
                context: DEVICE_CONTEXT,
                createdObject: proposalCommandShape.createdObject,
                readRemoval: readStoredCardRemoval,
            });
        }

        it('keeps a created device the refinement creates again under a freshly minted id', () => {
            expect(ground(CREATING, [compressor, vocalsBy(-3)], undefined, DEVICE_CONTEXT)).toMatchObject({
                status: 'grounded',
                groundingBasis: undefined,
            });

            expect(
                admission('add a Compressor to Vocals and turn Vocals down 2 dB', [compressor, vocalsBy(-2)])
            ).toEqual({ status: 'valid' });
        });

        it('removes a created device only when the refinement removes it by name', () => {
            expect(admission('turn Vocals down 2 dB, remove the compressor', [vocalsBy(-2)])).toEqual({
                status: 'valid',
            });
            expect(admission('turn Vocals down 2 dB, not the compressor', [vocalsBy(-2)])).toMatchObject({
                status: 'refused',
            });
            expect(admission('turn Vocals down 2 dB', [vocalsBy(-2)])).toMatchObject({
                status: 'refused',
                reason: expect.stringContaining('omits a pending addDevice'),
            });
        });
    });

    describe('a value clause binds only in the closed vocabulary it is read in', () => {
        const UP_CARD = { prompt: 'turn Vocals up 3 dB', calls: [vocalsBy(3)] };
        const AT_CARD = {
            prompt: 'put Vocals at -6 dB',
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -6 } }],
        };
        const vocalsAt = (gainDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-vocals', gainDb },
        });
        /** Every call a figure could have been read into against a pending level: either sign, moved or landed. */
        const levelCalls = (figure: number): ProviderCall[][] => [
            [vocalsBy(-figure)],
            [vocalsBy(figure)],
            [vocalsBy(-3 - figure)],
            [vocalsAt(-figure)],
            [vocalsAt(figure)],
        ];
        const pitcherDevice: ProjectTrack['devices'][number] = {
            id: 'device-pitcher',
            type: 'Pitcher',
            bypassed: false,
            parameters: [
                {
                    id: 'pitch',
                    name: 'Pitch',
                    type: 'float',
                    value: 0,
                    minValue: -24,
                    maxValue: 24,
                    unit: 'semitones',
                },
            ],
        };
        const PITCH_CONTEXT = projectContext([
            ...BASE_TRACKS,
            projectTrack('track-lead', 'Lead', { deviceCount: 1, devices: [pitcherDevice] }),
        ]);
        const pitch = (value: number): ProviderCall => ({
            name: 'setDeviceParameter',
            arguments: { deviceId: 'device-pitcher', paramId: 'pitch', value },
        });
        const PITCH_CARD = { prompt: 'set Pitcher pitch to 3 semitones', calls: [pitch(3)] };

        it('a pitch landing beside a word outside the vocabulary asks, whatever value the call carries', () => {
            expect(commandsOf(refine(PITCH_CARD, 'set it to 5 semitones', [pitch(5)], PITCH_CONTEXT))).toEqual([
                { type: 'setDeviceParameter', deviceId: 'device-pitcher', paramId: 'pitch', value: 5 },
            ]);
            for (const refinement of [
                'set it to 5 semitones negative',
                'set it to 5 semitones below zero',
                'set it to 2 octaves',
            ]) {
                for (const value of [5, -5, 2, 24]) {
                    expect({
                        refinement,
                        value,
                        status: refine(PITCH_CARD, refinement, [pitch(value)], PITCH_CONTEXT).status,
                    }).toEqual({ refinement, value, status: 'clarify' });
                }
            }
        });

        it('against a pending move, a level clause with a word outside the vocabulary asks on every path', () => {
            const rows: Array<[string, number]> = [
                ['put it at 6 dB negative', 6],
                ['bring it down to 2 dB', 2],
                ['go down to 2 dB', 2],
                ['put it at 3 dB below', 3],
                ['turn it down another 2 dB', 2],
                ['an extra 2 dB', 2],
                ['a further 2 dB', 2],
                ['an additional 2 dB', 2],
                ['2 dB again', 2],
                ['2 dB on top', 2],
                ['not less, make it 1.5 dB', 1.5],
                ['not more, make it 5 dB', 5],
                ['not as much, make it 5 dB', 5],
            ];
            for (const [refinement, figure] of rows) {
                for (const calls of levelCalls(figure)) {
                    expect({ refinement, calls, status: refine(P0_CARD, refinement, calls).status }).toEqual({
                        refinement,
                        calls,
                        status: 'clarify',
                    });
                }
            }
        });

        it('a direction beside a landing asks, while either alone still binds', () => {
            expect(commandsOf(refine(P0_CARD, 'bring it to -2 dB', [vocalsAt(-2)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', gainDb: -2 },
            ]);
            expect(commandsOf(refine(P0_CARD, 'bring it down 2 dB', [vocalsBy(-2)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -2 },
            ]);
            for (const calls of levelCalls(2)) {
                expect(refine(P0_CARD, 'bring it down to 2 dB', calls).status).toBe('clarify');
            }
        });

        it('a symbol touching the figure that is no read sign asks, whichever way the call moves', () => {
            const rows: Array<[{ prompt: string; calls: readonly ProviderCall[] }, string]> = [
                [UP_CARD, 'by ➖1.5 dB'],
                [UP_CARD, 'by ⁻1.5 dB'],
                [UP_CARD, 'by ˗1.5 dB'],
                [P0_CARD, 'by ＋1.5 dB'],
                [P0_CARD, 'by ➕1.5 dB'],
                [P0_CARD, 'by ⁺1.5 dB'],
            ];
            for (const [card, refinement] of rows) {
                for (const calls of [[vocalsBy(-1.5)], [vocalsBy(1.5)]]) {
                    expect({ refinement, calls, status: refine(card, refinement, calls).status }).toEqual({
                        refinement,
                        calls,
                        status: 'clarify',
                    });
                }
            }
            expect(commandsOf(refine(UP_CARD, 'by -1.5 dB', [vocalsBy(-1.5)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
            ]);
        });

        it('"lower" opening the clause is its verb: it moves a pending move down, and a pending level from where it was proposed', () => {
            expect(commandsOf(refine(P0_CARD, 'lower it 2 dB', [vocalsBy(-2)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -2 },
            ]);
            expect(refine(P0_CARD, 'lower it 2 dB', [vocalsBy(2)]).status).toBe('rejected');
            expect(commandsOf(refine(AT_CARD, 'lower it 2 dB', [vocalsAt(-8)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', gainDb: -8 },
            ]);
            expect(refine(AT_CARD, 'lower it 2 dB', [vocalsAt(-2)]).status).toBe('rejected');
            expect(refine(AT_CARD, 'lower it 2 dB', [vocalsBy(-2)]).status).toBe('rejected');
        });

        it('a refinement whose batch inherits nothing still keeps what the chain protects', () => {
            const drumBus = { name: 'setTrackGain', arguments: { trackId: 'track-drum-bus', deltaDb: -2 } };

            expect(
                refine(P1_CARD, 'remove the vocals and the snare, turn Drum Bus down 2 dB more', [drumBus])
            ).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('"Drum Bus", which the request chain leaves unchanged'),
            });
        });
    });

    describe('the clause grammar a refinement is read in', () => {
        const UP_CARD = { prompt: 'turn Vocals up 3 dB', calls: [vocalsBy(3)] };
        const AT_CARD = {
            prompt: 'put Vocals at -6 dB',
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -6 } }],
        };
        const vocalsAt = (gainDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-vocals', gainDb },
        });
        /** Every call a figure could have been read into against a pending level: either sign, moved or landed. */
        const levelCalls = (figure: number): ProviderCall[][] => [
            [vocalsBy(-figure)],
            [vocalsBy(figure)],
            [vocalsBy(-3 - figure)],
            [vocalsAt(-figure)],
            [vocalsAt(figure)],
        ];
        const bassPan = (pan: number): ProviderCall => ({
            name: 'setTrackPan',
            arguments: { trackId: 'track-bass', pan },
        });
        const PAN_CARD = { prompt: 'pan Bass 30% left', calls: [bassPan(-30)] };
        const tempo = (bpm: number): ProviderCall => ({ name: 'setTempo', arguments: { bpm } });
        const TEMPO_CARD = { prompt: 'set tempo to 120', calls: [tempo(120)] };

        function questionOf(result: ReturnType<typeof ground>): string {
            return result.status === 'clarify' ? (result.planningOutcome.questions[0] ?? '') : '';
        }

        function expectAsked(
            card: { prompt: string; calls: readonly ProviderCall[] },
            refinements: readonly string[],
            callSets: readonly (readonly ProviderCall[])[],
            context: ProjectContext = CONTEXT
        ) {
            for (const refinement of refinements) {
                for (const calls of callSets) {
                    expect({ refinement, calls, status: refine(card, refinement, calls, context).status }).toEqual({
                        refinement,
                        calls,
                        status: 'clarify',
                    });
                }
            }
        }

        it('a clause naming an object no pending command acts on, by name or id, is an addition and never binds the Vocals', () => {
            const rows: Array<[string, string]> = [
                ['Drums', 'turn Drums down 2 dB'],
                ['Drums', 'make Drums 2 dB'],
                ['Drums', 'raise Drums by 2 dB'],
                ['Drums', 'put Drums at 2 dB'],
                ['Drums VCA', 'turn Drums VCA down 2 dB'],
                ['Drums', 'turn trk-7 down 2 dB'],
            ];
            for (const [name, refinement] of rows) {
                const context: ProjectContext = {
                    ...projectContext([...BASE_TRACKS, projectTrack('trk-7', 'Lead')]),
                    vcaGroups: [
                        { id: 'vca-drums', name, gain: 1, muted: false, trackIds: ['track-snare', 'track-drum-bus'] },
                    ],
                };
                for (const calls of levelCalls(2)) {
                    expect({ refinement, calls, status: refine(P0_CARD, refinement, calls, context).status }).toEqual({
                        refinement,
                        calls,
                        status: 'rejected',
                    });
                }
                // The Vocals change carried unchanged leaves the clause about the other object unanswered.
                expect({ refinement, result: refine(P0_CARD, refinement, [vocalsBy(-3)], context) }).toMatchObject({
                    refinement,
                    result: {
                        status: 'rejected',
                        rejectionReason: expect.stringContaining('No proposed change answers'),
                    },
                });
            }
        });

        it('a track named by symbols alone is an object a clause names, so naming it never binds the Vocals', () => {
            const context = projectContext([...BASE_TRACKS, projectTrack('track-mic', '🎤')]);

            for (const calls of levelCalls(2)) {
                expect({ calls, status: refine(P0_CARD, 'turn 🎤 down 2 dB', calls, context).status }).toEqual({
                    calls,
                    status: 'rejected',
                });
            }
        });

        it('a value clause stating two figures asks which one is meant', () => {
            for (const refinement of ['make it 1.5 or 2 dB', 'make it 1.5 dB 2 dB']) {
                for (const calls of [...levelCalls(1.5), ...levelCalls(2)]) {
                    expect({ refinement, calls, question: questionOf(refine(P0_CARD, refinement, calls)) }).toEqual({
                        refinement,
                        calls,
                        question: expect.stringContaining('states more than one figure'),
                    });
                }
            }
        });

        it('a lone "please" clause is filler beside a bound value', () => {
            for (const refinement of ['make it 1.5 dB, please', 'please, make it 1.5 dB']) {
                expect({ refinement, commands: commandsOf(refine(P0_CARD, refinement, [vocalsBy(-1.5)])) }).toEqual({
                    refinement,
                    commands: [{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 }],
                });
            }
        });

        it('a lone "go ahead" clause is filler beside a removal the card still answers', () => {
            const refinement = 'go ahead and remove the snare';

            expect({ refinement, commands: commandsOf(refine(P1_CARD, refinement, [vocalsBy(-3)])) }).toEqual({
                refinement,
                commands: [{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 }],
            });
        });

        it('a value for one pending command stated across two clauses asks, in either order and across any separator', () => {
            expectAsked(
                P0_CARD,
                [
                    'turn Vocals up, make it 2 dB',
                    'raise Vocals, make it 2 dB',
                    'turn Vocals up and make it 2 dB',
                    'turn Vocals up but make it 2 dB',
                    'turn Vocals up, and then make it 2 dB',
                    'turn Vocals up, 2 dB',
                    'make it 2 dB, Vocals louder',
                    'Vocals louder. Make it 2 dB',
                ],
                levelCalls(2)
            );
            expectAsked(UP_CARD, ['turn Vocals down, make it 2 dB'], levelCalls(2));
        });

        it('two clauses whose figures are in different units bind two different pending values', () => {
            const card = {
                prompt: 'turn Vocals down 3 dB and set Reverb mix to 40%',
                calls: [vocalsBy(-3), reverbMix(40)],
            };

            expect(commandsOf(refine(card, 'make it 1.5 dB, make it 50%', [vocalsBy(-1.5), reverbMix(50)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
                { type: 'setDeviceParameter', deviceId: 'device-reverb', paramId: 'mix', value: 50 },
            ]);
        });

        it('a clause with no figure keeps the pending value only in the direction it already takes', () => {
            expectAsked(
                P0_CARD,
                ['turn Vocals up', 'turn Vocals up two dB'],
                [[vocalsBy(-3)], [vocalsBy(3)], [vocalsBy(-2)], [vocalsBy(2)]]
            );
            expectAsked(UP_CARD, ['turn Vocals up two dB'], [[vocalsBy(3)], [vocalsBy(2)]]);
            expectAsked(P0_CARD, ['turn Vocals down left'], [[vocalsBy(-3)]]);
            expectAsked(PAN_CARD, ['pan Bass right', 'pan Bass up'], [[bassPan(-30)], [bassPan(30)]]);
            expect(commandsOf(refine(P0_CARD, 'turn Vocals down', [vocalsBy(-3)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
            ]);
            expect(commandsOf(refine(PAN_CARD, 'pan Bass left', [bassPan(-30)]))).toEqual([
                { type: 'setTrackPan', trackId: 'track-bass', pan: -30 },
            ]);
        });

        it('a conjunction opening the refinement, or "please", opens its clause ahead of the verb', () => {
            for (const refinement of ['and make it 1.5 dB', 'then make it 1.5 dB']) {
                expect({ refinement, commands: commandsOf(refine(P0_CARD, refinement, [vocalsBy(-1.5)])) }).toEqual({
                    refinement,
                    commands: [{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 }],
                });
            }
            for (const refinement of ['and lower it 2 dB', 'please lower it 2 dB']) {
                expect({ refinement, commands: commandsOf(refine(UP_CARD, refinement, [vocalsBy(-2)])) }).toEqual({
                    refinement,
                    commands: [{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -2 }],
                });
            }
        });

        it('asks when anything but whitespace stands between the connector and the figure', () => {
            for (const refinement of ['put it at the 6 dB', 'bring it to a 2 dB cut']) {
                for (const calls of levelCalls(refinement.includes('6') ? 6 : 2)) {
                    const result = refine(P0_CARD, refinement, calls);

                    expect({ refinement, calls, question: questionOf(result) }).toEqual({
                        refinement,
                        calls,
                        question: expect.stringContaining('Words stand between'),
                    });
                }
            }
        });

        it('asks when the value clause quotes text', () => {
            expectAsked(P0_CARD, ['make it 2 dB "down"', "make it 2 dB 'quieter'"], levelCalls(2));
        });

        it('asks when a pan clause states both sides', () => {
            expectAsked(PAN_CARD, ['pan it right 20 left', 'pan it 20 left right'], [[bassPan(20)], [bassPan(-20)]]);
        });

        it('asks when a sign contradicts the direction word beside it', () => {
            for (const card of [P0_CARD, AT_CARD]) {
                expectAsked(card, ['lower it +2 dB', 'raise it -2 dB'], levelCalls(2));
            }
        });

        it('asks when a plain value states a direction beside its landing', () => {
            const result = refine(PD_CARD, 'bring it down to 50%', [reverbMix(50)]);

            expect(questionOf(result)).toContain('Say where the value should land');
            expect(commandsOf(refine(PD_CARD, 'bring it to 50%', [reverbMix(50)]))).toEqual([
                { type: 'setDeviceParameter', deviceId: 'device-reverb', paramId: 'mix', value: 50 },
            ]);
            expect(refineStoredCard(TEMPO_CARD, 'bring it down to 100 bpm', [tempo(100)]).status).toBe('rejected');
        });

        it('asks about a symbol a space before the figure or touching it after', () => {
            for (const calls of [[vocalsBy(-1.5)], [vocalsBy(1.5)]]) {
                expect(questionOf(refine(UP_CARD, 'by ➖ 1.5 dB', calls))).toContain('"➖"');
            }
            expect(questionOf(refine(PD_CARD, 'set it to 50➖', [reverbMix(50)]))).toContain('"➖"');
        });
    });

    describe('a figureless clause naming a pending object restates it only in its own action words', () => {
        const toggle = (name: string, trackId: string, argument: string, value: boolean): ProviderCall => ({
            name,
            arguments: { trackId, [argument]: value },
        });
        const bassMute = (muted: boolean) => toggle('muteTrack', 'track-bass', 'muted', muted);
        const keysMute = (muted: boolean) => toggle('muteTrack', 'track-keys', 'muted', muted);
        const bassSolo = (soloed: boolean) => toggle('soloTrack', 'track-bass', 'soloed', soloed);
        const bassArm = (armed: boolean) => toggle('armTrack', 'track-bass', 'armed', armed);
        const MUTE_CARD = { prompt: 'mute Bass', calls: [bassMute(true)] };
        const SOLO_CARD = { prompt: 'solo Bass', calls: [bassSolo(true)] };
        const ARM_CARD = { prompt: 'arm Bass', calls: [bassArm(true)] };
        const TWO_MUTES_CARD = { prompt: 'mute Bass and mute Keys', calls: [bassMute(true), keysMute(true)] };

        it('asks when any word but the pending action words and articles stands beside the names', () => {
            const rows: Array<[{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall[][]]> = [
                [MUTE_CARD, 'Bass mute off', [[bassMute(false)], [bassMute(true)]]],
                [MUTE_CARD, 'mute Bass off', [[bassMute(false)], [bassMute(true)]]],
                [MUTE_CARD, 'mute Bass only', [[bassMute(false)], [bassMute(true)]]],
                [TWO_MUTES_CARD, 'mute Bass only', [[bassMute(true)], [bassMute(true), keysMute(true)]]],
                [TWO_MUTES_CARD, 'mute just Bass', [[bassMute(true)], [bassMute(true), keysMute(true)]]],
                [TWO_MUTES_CARD, 'mute Bass instead of Keys', [[bassMute(true)], [bassMute(true), keysMute(false)]]],
                [TWO_MUTES_CARD, 'mute Bass excluding Keys', [[bassMute(true)], [bassMute(true), keysMute(true)]]],
                [P1_CARD, 'turn Vocals down only', [[...P1_PLAN], [vocalsBy(-3)]]],
            ];
            for (const [card, refinement, callSets] of rows) {
                for (const calls of callSets) {
                    const result = refine(card, refinement, calls);

                    expect({
                        refinement,
                        calls,
                        question: result.status === 'clarify' ? result.planningOutcome.questions[0] : result.status,
                    }).toEqual({
                        refinement,
                        calls,
                        question: expect.stringContaining('does not restate the pending change'),
                    });
                }
            }
        });

        it('a toggle word binds the value it states for the pending toggle on the object it names', () => {
            const togglesOf = (result: ReturnType<typeof refine>) => {
                if (result.status !== 'grounded') {
                    return result.status;
                }
                return result.actions.map((action) => {
                    const { trackId, muted, soloed, armed } = payloadOf(action);
                    return { type: action.type, trackId, muted, soloed, armed };
                });
            };
            const rows: Array<
                [{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall, ProviderCall]
            > = [
                [MUTE_CARD, 'unmute Bass', bassMute(false), bassMute(true)],
                [SOLO_CARD, 'unsolo Bass', bassSolo(false), bassSolo(true)],
                [ARM_CARD, 'disarm Bass', bassArm(false), bassArm(true)],
            ];
            for (const [card, refinement, stated, pending] of rows) {
                expect({ refinement, commands: togglesOf(refine(card, refinement, [stated])) }).toEqual({
                    refinement,
                    commands: [
                        expect.objectContaining({ type: stated.name, trackId: 'track-bass', ...stated.arguments }),
                    ],
                });
                expect({ refinement, status: refine(card, refinement, [pending]).status }).toEqual({
                    refinement,
                    status: 'rejected',
                });
            }
            expect(
                togglesOf(refine(TWO_MUTES_CARD, 'mute Bass and unmute Keys', [bassMute(true), keysMute(false)]))
            ).toEqual([
                expect.objectContaining({ type: 'muteTrack', trackId: 'track-bass', muted: true }),
                expect.objectContaining({ type: 'muteTrack', trackId: 'track-keys', muted: false }),
            ]);
            expect(refine(TWO_MUTES_CARD, 'mute Bass and unmute Keys', [bassMute(true), keysMute(true)]).status).toBe(
                'rejected'
            );
        });

        it('an addition stating a restriction or replacement word asks whether it replaces the pending change', () => {
            const KEYS_MUTE_CARD = { prompt: 'mute Keys', calls: [keysMute(true)] };
            const snareDown = snareBy(-2);
            const rows: Array<[{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall[][]]> = [
                ...[
                    'mute Bass instead',
                    'mute Bass, instead',
                    'instead, mute Bass',
                    'mute Bass instead thanks',
                    'mute Bass only',
                    'mute just Bass',
                    'mute Bass alone',
                    'mute Bass exclusively',
                    'mute Bass solely',
                    'mute Bass rather',
                    'mute Bass in place of that',
                ].map((refinement): [{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall[][]] => [
                    KEYS_MUTE_CARD,
                    refinement,
                    [[bassMute(true), keysMute(true)], [bassMute(true)]],
                ]),
                ...[
                    'turn Snare down 2 dB only',
                    'turn Snare down 2 dB alone',
                    'turn Snare down 2 dB exclusively',
                    'turn Snare down 2 dB solely',
                    'just turn Snare down 2 dB',
                    'turn Snare down 2 dB rather',
                    'turn Snare down 2 dB instead',
                    'turn Snare down 2 dB in place',
                ].map((refinement): [{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall[][]] => [
                    P0_CARD,
                    refinement,
                    [[snareDown, vocalsBy(-3)], [snareDown]],
                ]),
            ];
            for (const [card, refinement, callSets] of rows) {
                for (const calls of callSets) {
                    const result = refine(card, refinement, calls);

                    expect({
                        refinement,
                        calls,
                        asked: result.status === 'clarify' ? result.planningOutcome.questions[0] : result.status,
                    }).toEqual({
                        refinement,
                        calls,
                        asked: expect.stringContaining('adds a change and says it replaces or restricts'),
                    });
                }
            }
            // An addition with no such word still adds beside the pending change, and omitting that
            // change stays refused.
            expect(commandsOf(refine(KEYS_MUTE_CARD, 'mute Bass', [bassMute(true), keysMute(true)]))).toEqual([
                { type: 'muteTrack', trackId: 'track-bass' },
                { type: 'muteTrack', trackId: 'track-keys' },
            ]);
            expect(refine(KEYS_MUTE_CARD, 'mute Bass', [bassMute(true)]).status).toBe('rejected');
        });

        it('a toggle word naming two pending toggles asks which it changes, even when it would turn only one', () => {
            const context = projectContext(
                BASE_TRACKS.map((track) => (track.id === 'track-keys' ? { ...track, muted: true } : track))
            );
            const card = { prompt: 'mute Bass and unmute Keys', calls: [bassMute(true), keysMute(false)] };
            for (const calls of [
                [bassMute(false), keysMute(false)],
                [bassMute(true), keysMute(false)],
            ]) {
                const result = refine(card, 'unmute Bass Keys', calls, context);

                expect({
                    calls,
                    asked: result.status === 'clarify' ? result.planningOutcome.questions[0] : result.status,
                }).toEqual({ calls, asked: 'Which pending change should "unmute Bass Keys" apply to?' });
            }
        });

        it('a toggle clause naming two pending toggles asks which one it changes on the inherited route', () => {
            const card = {
                prompt: 'turn Vocals down 3 dB, mute Bass and mute Keys',
                calls: [vocalsBy(-3), ...TWO_MUTES_CARD.calls],
            };
            const result = refine(card, 'make it 1.5 dB, unmute Bass Keys', [
                vocalsBy(-1.5),
                bassMute(false),
                keysMute(true),
            ]);

            expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : result).toBe(
                'Which pending change should "unmute Bass Keys" apply to?'
            );
        });

        it('a true toggle word binds true against a pending false toggle on the inherited route', () => {
            const togglesAndLevelsOf = (result: ReturnType<typeof refine>) => {
                if (result.status !== 'grounded') {
                    return result.status;
                }
                return result.actions.map((action) => {
                    const { trackId, muted, soloed, armed, deltaDb } = payloadOf(action);
                    return { trackId, muted, soloed, armed, deltaDb };
                });
            };
            const rows: Array<[string, string, (value: boolean) => ProviderCall]> = [
                ['unmute Bass', 'mute Bass', bassMute],
                ['unsolo Bass', 'solo Bass', bassSolo],
                ['disarm Bass', 'arm Bass', bassArm],
            ];
            const context = projectContext(
                BASE_TRACKS.map((track) =>
                    track.id === 'track-bass' ? { ...track, muted: true, soloed: true, armed: true } : track
                )
            );
            for (const [pendingText, restated, toggle] of rows) {
                const card = {
                    prompt: `turn Vocals down 3 dB and ${pendingText}`,
                    calls: [toggle(false), vocalsBy(-3)],
                };
                const refinement = `make it 2 dB and ${restated}`;
                expect({
                    refinement,
                    commands: togglesAndLevelsOf(refine(card, refinement, [toggle(true), vocalsBy(-2)], context)),
                }).toEqual({
                    refinement,
                    commands: [
                        expect.objectContaining({ trackId: 'track-bass', ...toggle(true).arguments }),
                        expect.objectContaining({ trackId: 'track-vocals', deltaDb: -2 }),
                    ],
                });
                expect({
                    refinement,
                    status: refine(card, refinement, [toggle(false), vocalsBy(-2)], context).status,
                }).toEqual({
                    refinement,
                    status: 'rejected',
                });
            }
        });

        it('refuses a batch leaving out the pending command a refinement clause binds a value to', () => {
            expect(refine(P1_CARD, 'make the vocals 1.5 dB', [snareBy(-2)])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining(
                    'leaves out the pending setTrackGain on Vocals change the refinement restates'
                ),
            });
        });

        it('reads one closing please, thanks, thank you or instead off the end of a restatement or toggle clause', () => {
            const togglesOf = (result: ReturnType<typeof refine>) => {
                if (result.status !== 'grounded') {
                    return result.status;
                }
                return result.actions.map((action) => {
                    const { trackId, muted, soloed } = payloadOf(action);
                    return { trackId, muted, soloed };
                });
            };
            const rows: Array<[{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall[]]> = [
                [TWO_MUTES_CARD, 'mute Bass and mute Keys please', [bassMute(true), keysMute(true)]],
                [TWO_MUTES_CARD, 'unmute Bass and mute Keys please', [bassMute(false), keysMute(true)]],
                [TWO_MUTES_CARD, 'mute Bass and mute Keys instead', [bassMute(true), keysMute(true)]],
                [SOLO_CARD, 'solo Bass please', [bassSolo(true)]],
                [MUTE_CARD, 'mute Bass please', [bassMute(true)]],
                [MUTE_CARD, 'unmute Bass please', [bassMute(false)]],
                [MUTE_CARD, 'unmute Bass thanks', [bassMute(false)]],
                [MUTE_CARD, 'unmute Bass thank you', [bassMute(false)]],
            ];
            expect(
                rows.map(([card, refinement, calls]) => ({
                    refinement,
                    commands: togglesOf(refine(card, refinement, calls)),
                }))
            ).toEqual(
                rows.map(([, refinement, calls]) => ({
                    refinement,
                    commands: calls.map((call) => expect.objectContaining(call.arguments)),
                }))
            );
            // Only one closing entry, and only at the very end of the clause, is read off.
            for (const refinement of ['mute Bass please thanks', 'mute instead Bass', 'mute please Bass']) {
                expect({ refinement, status: refine(MUTE_CARD, refinement, [bassMute(true)]).status }).toEqual({
                    refinement,
                    status: 'clarify',
                });
            }
        });

        it('the restatement question suggests a change of the kind the pending command takes', () => {
            const questionOf = (result: ReturnType<typeof refine>) =>
                result.status === 'clarify' ? result.planningOutcome.questions[0] : result.status;
            const bassPan = { name: 'setTrackPan', arguments: { trackId: 'track-bass', pan: -30 } };
            const PAN_CARD = { prompt: 'pan Bass 30% left', calls: [bassPan] };

            expect(questionOf(refine(MUTE_CARD, 'Bass mute off', [bassMute(false)]))).toBe(
                '"Bass mute off" does not restate the pending change in the words that proposed it ("mute"). Say what it should be instead, for example "unmute Bass".'
            );
            expect(questionOf(refine(SOLO_CARD, 'solo Bass only', [bassSolo(true)]))).toContain(
                'for example "unsolo Bass".'
            );
            expect(questionOf(refine(PAN_CARD, 'pan Bass only', [bassPan]))).toContain(
                'for example "pan it 20% left".'
            );
            expect(questionOf(refine(P1_CARD, 'turn Vocals down only', [...P1_PLAN]))).toContain(
                'for example "make it 2 dB".'
            );
            expect(questionOf(refine(PD_CARD, 'set Reverb mix only', PD_PLAN))).toMatch(
                /does not restate the pending change in the words that proposed it( \("[^"]*"\))?\. Say what it should be instead\.$/u
            );
        });

        it('the pending action words alone, with articles, restate it', () => {
            for (const refinement of ['mute Bass', 'mute the Bass']) {
                expect({ refinement, commands: commandsOf(refine(MUTE_CARD, refinement, [bassMute(true)])) }).toEqual({
                    refinement,
                    commands: [{ type: 'muteTrack', trackId: 'track-bass' }],
                });
            }
            expect(commandsOf(refine(P1_CARD, 'turn Vocals down', [...P1_PLAN]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
            ]);
        });
    });

    describe('one removal vocabulary', () => {
        const snarePan: ProviderCall = { name: 'setTrackPan', arguments: { trackId: 'track-snare', pan: -20 } };
        const SNARE_CARD = {
            prompt: 'turn Vocals down 3 dB, turn Snare down 2 dB and pan Snare 20% left',
            calls: [vocalsBy(-3), snareBy(-2), snarePan],
        };

        it('remove, skip, omit and exclude remove the change they name, after an opener', () => {
            for (const refinement of [
                'Remove the snare gain',
                'Skip the snare gain',
                'Omit the snare gain',
                'Exclude the snare gain',
                'Please remove the snare gain',
                'Take out the snare gain',
                'Leave out the snare gain',
                'Would you remove the snare gain',
                'and remove the snare gain',
                'then remove the snare gain',
            ]) {
                expect({
                    refinement,
                    commands: commandsOf(refine(SNARE_CARD, refinement, [vocalsBy(-3), snarePan])),
                }).toEqual({
                    refinement,
                    commands: [
                        { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                        { type: 'setTrackPan', trackId: 'track-snare', pan: -20 },
                    ],
                });
                expect({ refinement, status: refine(SNARE_CARD, refinement, [vocalsBy(-3)]).status }).toEqual({
                    refinement,
                    status: 'rejected',
                });
            }
        });

        it('"Remove the snare" removes every Snare change', () => {
            expect(commandsOf(refine(SNARE_CARD, 'Remove the snare', [vocalsBy(-3)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
            ]);
        });

        it('a bare object name right after a removal continues it on the refinement route', () => {
            const refinement = 'Remove the snare pan and the vocals gain';

            expect(commandsOf(refine(SNARE_CARD, refinement, [snareBy(-2)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
            ]);
            expect(refine(SNARE_CARD, refinement, [snareBy(-2), vocalsBy(-3)])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('the request removes'),
            });
        });

        it('a protection "as is" is consumed on the refinement route, never read as an addition', () => {
            expect(
                commandsOf(
                    refine(P1_CARD, 'make the vocals 1.5 dB, leave Drum Bus as is', [vocalsBy(-1.5), snareBy(-2)])
                )
            ).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
                { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
            ]);
        });

        it('a kept change the refinement removes is refused', () => {
            const result = refine(
                P1_CARD,
                'turn Vocals down 3 dB and turn Snare down 2 dB, but remove the snare gain',
                [vocalsBy(-3), snareBy(-2)]
            );

            expect(result).toMatchObject({ status: 'rejected', rejectionReason: expect.stringContaining('removes') });
        });

        it('reads the object name without both its generic noun and its operation word only when nothing longer names it', () => {
            const context = projectContext([...BASE_TRACKS, projectTrack('track-kick', 'Kick')]);
            const kickBy = (deltaDb: number): ProviderCall => ({
                name: 'setTrackGain',
                arguments: { trackId: 'track-kick', deltaDb },
            });
            const kickPan: ProviderCall = { name: 'setTrackPan', arguments: { trackId: 'track-kick', pan: -30 } };
            const card = {
                prompt: 'turn Vocals down 3 dB, turn Kick down 2 dB and pan Kick 30% left',
                calls: [vocalsBy(-3), kickBy(-2), kickPan],
            };

            expect(commandsOf(refine(card, 'drop the Kick Bus gain', [vocalsBy(-3), kickPan], context))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                { type: 'setTrackPan', trackId: 'track-kick', pan: -30 },
            ]);
            expect(refine(card, 'drop the Kick Bus gain', [vocalsBy(-3)], context).status).toBe('rejected');
        });

        it('reads "Drum Bus" whole beside a track named "Drum", protecting the Drum Bus and never the Drum', () => {
            const context = projectContext([...BASE_TRACKS, projectTrack('track-drum', 'Drum')]);
            for (const refinement of [
                'turn Vocals down 3 dB, leave Drum Bus alone',
                'turn Vocals down 3 dB, not the Drum Bus',
            ]) {
                const result = refine(P0_CARD, refinement, [vocalsBy(-3)], context);
                const basis = result.status === 'grounded' ? result.groundingBasis : undefined;
                const protectedIds = (basis?.protectedUnchanged ?? []).map((object) => object.id);

                expect({ refinement, status: result.status, protectedIds }).toEqual({
                    refinement,
                    status: 'grounded',
                    protectedIds: expect.arrayContaining(['track-drum-bus']),
                });
                expect({ refinement, protectsDrum: protectedIds.includes('track-drum') }).toEqual({
                    refinement,
                    protectsDrum: false,
                });
            }
        });

        it('a value for one pending command in two clauses asks that it be stated once', () => {
            const result = refine(P0_CARD, 'make the vocals 2 dB, make it 1 dB', [vocalsBy(-2)]);

            expect(result.status === 'clarify' ? result.planningOutcome.questions[0] : result.status).toContain(
                'states the value of one pending change in more than one clause'
            );
        });
    });

    describe('a track toggle is dropped only by its own operation word, never by "track"', () => {
        const vocalsGain: ProviderCall = { name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.7 } };
        const bassGain: ProviderCall = { name: 'setTrackGain', arguments: { trackId: 'track-bass', gain: 0.5 } };
        const bassSolo: ProviderCall = { name: 'soloTrack', arguments: { trackId: 'track-bass', soloed: true } };
        const bassMute: ProviderCall = { name: 'muteTrack', arguments: { trackId: 'track-bass', muted: true } };
        const bassArm: ProviderCall = { name: 'armTrack', arguments: { trackId: 'track-bass', armed: true } };
        const SOLO_CARD = {
            prompt: 'set Vocals gain to 70%, set Bass gain to 50%, and solo Bass',
            calls: [vocalsGain, bassGain, bassSolo],
        };
        const ARM_CARD = {
            prompt: 'set Vocals gain to 70%, mute Bass and arm Bass',
            calls: [vocalsGain, bassMute, bassArm],
        };
        const typesOf = (result: ReturnType<typeof ground>) =>
            result.status === 'grounded' ? result.actions.map((action) => action.type) : result.status;

        it('"Drop the Bass track gain" keeps the pending Bass solo', () => {
            expect(typesOf(refine(SOLO_CARD, 'Drop the Bass track gain.', [vocalsGain, bassSolo]))).toEqual([
                'setTrackGain',
                'soloTrack',
            ]);
            expect(refine(SOLO_CARD, 'Drop the Bass track gain.', [vocalsGain])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('omits a pending') as string,
            });
        });

        it('"Drop the Bass track mute" keeps the pending Bass arm', () => {
            expect(typesOf(refine(ARM_CARD, 'Drop the Bass track mute.', [vocalsGain, bassArm]))).toEqual([
                'setTrackGain',
                'armTrack',
            ]);
            expect(refine(ARM_CARD, 'Drop the Bass track mute.', [vocalsGain])).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('omits a pending') as string,
            });
        });

        it('"Drop the Bass arm" drops the arm alone', () => {
            expect(typesOf(refine(ARM_CARD, 'Drop the Bass arm.', [vocalsGain, bassMute]))).toEqual([
                'setTrackGain',
                'muteTrack',
            ]);
            expect(refine(ARM_CARD, 'Drop the Bass arm.', [vocalsGain])).toMatchObject({ status: 'rejected' });
        });

        it('a bare whole-object removal still drops every change on the object', () => {
            for (const [card, refinement] of [
                [SOLO_CARD, 'Drop the Bass track.'],
                [ARM_CARD, 'Drop the Bass track.'],
                [ARM_CARD, 'Remove Bass'],
            ] as const) {
                expect({ refinement, types: typesOf(refine(card, refinement, [vocalsGain])) }).toEqual({
                    refinement,
                    types: ['setTrackGain'],
                });
            }
        });
    });

    describe('pairing a refined batch with the stored card it refines', () => {
        const PAIRING_CONTEXT = projectContext([
            projectTrack('track-guitar', 'Guitar'),
            projectTrack('track-vocal', 'Vocal'),
            projectTrack('track-bass', 'Bass'),
            projectTrack('track-keys', 'Keys'),
        ]);
        type StoredCommand = { type: string; payload: Record<string, unknown> };
        const compressorOn = (trackId: string, deviceId: string): StoredCommand => ({
            type: 'addDevice',
            payload: { trackId, deviceType: 'Compressor', deviceId },
        });
        const eqOn = (trackId: string, deviceId: string): StoredCommand => ({
            type: 'addDevice',
            payload: { trackId, deviceType: 'EQ', deviceId },
        });
        const guitarPan: StoredCommand = { type: 'setTrackPan', payload: { trackId: 'track-guitar', pan: 20 } };
        const vocalGain = (gain: number): StoredCommand => ({
            type: 'setTrackGain',
            payload: { trackId: 'track-vocal', gain },
        });

        function admit(
            pendingActions: readonly StoredCommand[],
            actions: readonly StoredCommand[],
            prompt: string,
            context: ProjectContext = PAIRING_CONTEXT
        ) {
            return validateRefinedProposalActions({
                pendingActions,
                actions,
                prompt,
                context,
                createdObject: proposalCommandShape.createdObject,
                readRemoval: readStoredCardRemoval,
            });
        }

        function admission(
            pendingActions: readonly StoredCommand[],
            actions: readonly StoredCommand[],
            prompt: string,
            context: ProjectContext = PAIRING_CONTEXT
        ): string {
            return admit(pendingActions, actions, prompt, context).status;
        }

        it('pairs a changed command with the pending one on its own target, and each pending command at most once', () => {
            const guitarBy = (deltaDb: number): StoredCommand => ({
                type: 'setTrackGain',
                payload: { trackId: 'track-guitar', deltaDb },
            });
            const bassBy = (deltaDb: number): StoredCommand => ({
                type: 'setTrackGain',
                payload: { trackId: 'track-bass', deltaDb },
            });

            // The Bass change pairs with the pending Bass cut, so the removed Guitar cut pairs with nothing.
            expect(admission([guitarBy(-6), bassBy(-9)], [bassBy(-4)], 'Drop the gain on Guitar.')).toBe('valid');
            // One changed Guitar cut takes the place of one pending Guitar cut, never of both.
            expect(admission([guitarBy(-6), guitarBy(-9)], [guitarBy(-3)], 'Turn Guitar down 3 dB.')).toBe('refused');
        });

        it('a negation removes nothing from a stored card, while a removal verb naming the object removes it', () => {
            const compressor = compressorOn('track-guitar', 'd1');
            const rows: Array<[readonly StoredCommand[], readonly StoredCommand[], string, string]> = [
                [
                    [compressor],
                    [eqOn('track-guitar', 'd2')],
                    'Add an EQ after it, but do not change the compressor.',
                    'refused',
                ],
                [
                    [compressor],
                    [eqOn('track-guitar', 'd2')],
                    'Add an EQ, do not change the compressor ratio.',
                    'refused',
                ],
                [[guitarPan], [], 'Do not change the guitar pan from the pending proposal.', 'refused'],
                [
                    [guitarPan, vocalGain(0.5)],
                    [vocalGain(0.6)],
                    'Set the vocal gain to 60%, but do not change the guitar pan.',
                    'refused',
                ],
                [[compressor], [eqOn('track-guitar', 'd2')], 'Add an EQ, not the compressor.', 'refused'],
                [[guitarPan], [], 'not the guitar pan', 'refused'],
                [[compressor], [eqOn('track-guitar', 'd2')], 'Add an EQ, remove the compressor.', 'valid'],
                [[guitarPan], [], 'drop the guitar pan', 'valid'],
                [[guitarPan, vocalGain(0.5)], [], 'Remove the guitar pan, not the vocal gain', 'refused'],
                [
                    [guitarPan, vocalGain(0.5)],
                    [vocalGain(0.6)],
                    'Set the vocal gain to 60%, keep the guitar pan as is',
                    'refused',
                ],
            ];
            for (const [pending, next, prompt, status] of rows) {
                expect({ prompt, status: admission(pending, next, prompt) }).toEqual({ prompt, status });
            }
        });

        it('a removal verb removes only when it opens its clause, after nothing but please, and or then', () => {
            const compressor = compressorOn('track-guitar', 'device-command-1');
            const rows: Array<[readonly StoredCommand[], string, string]> = [
                [[guitarPan], 'Please don’t remove the guitar pan', 'refused'],
                [[guitarPan], "You shouldn't remove the guitar pan", 'refused'],
                [[guitarPan], 'No need to remove the guitar pan', 'refused'],
                [[guitarPan], 'Do not remove the guitar pan', 'refused'],
                [[compressor], 'Please don’t remove the compressor', 'refused'],
                [[compressor], "You shouldn't remove the compressor", 'refused'],
                [[compressor], 'No need to remove the compressor', 'refused'],
                [[guitarPan], 'Remove the guitar pan', 'valid'],
                [[guitarPan], 'Please remove the guitar pan', 'valid'],
                [[guitarPan], 'And then please remove the guitar pan', 'valid'],
                [[compressor], 'Please remove the compressor', 'valid'],
            ];
            for (const [pending, prompt, status] of rows) {
                expect({ prompt, status: admission(pending, [], prompt) }).toEqual({ prompt, status });
            }
        });

        it('a solo is removed by its own operation word', () => {
            const keysSolo: StoredCommand = { type: 'soloTrack', payload: { trackId: 'track-keys', soloed: true } };

            expect(admission([keysSolo, vocalGain(0.5)], [vocalGain(0.5)], 'remove the keys solo')).toBe('valid');
            expect(admission([keysSolo, vocalGain(0.5)], [vocalGain(0.5)], 'remove the keys track')).toBe('refused');
        });

        it('a creation the request removes is refused when the batch creates it again under a fresh id', () => {
            const pending = [compressorOn('track-bass', 'device-command-1')];
            const recreated = [compressorOn('track-bass', 'device-command-2')];

            expect(admission(pending, recreated, 'remove the compressor')).toBe('refused');
            expect(admission(pending, recreated, 'add a Compressor to Bass')).toBe('valid');
        });

        it('a kept pending command the request removes is refused whether it is re-emitted identically or changed', () => {
            const rows: Array<[readonly StoredCommand[], readonly StoredCommand[], string, string]> = [
                [[guitarPan], [guitarPan], 'drop the guitar pan', 'refused'],
                [[guitarPan], [guitarPan], 'Remove the guitar pan', 'refused'],
                [
                    [guitarPan],
                    [{ type: 'setTrackPan', payload: { trackId: 'track-guitar', pan: 30 } }],
                    'drop the guitar pan',
                    'refused',
                ],
                [[guitarPan, vocalGain(0.5)], [guitarPan, vocalGain(0.6)], 'Set the vocal gain to 60%', 'valid'],
                [[guitarPan], [guitarPan], 'Set the vocal gain to 60%', 'valid'],
            ];
            for (const [pending, next, prompt, status] of rows) {
                expect({ prompt, status: admission(pending, next, prompt) }).toEqual({ prompt, status });
            }
        });

        it('a removal of a created object picks out exactly one pending creation, by name and host or a unique name', () => {
            const guitarCompressor = compressorOn('track-guitar', 'device-command-1');
            const bassCompressor = compressorOn('track-bass', 'device-command-2');
            const guitarEq = eqOn('track-guitar', 'device-command-3');
            const twoCompressors = [guitarCompressor, bassCompressor, vocalGain(0.5)];
            const rows: Array<[readonly StoredCommand[], readonly StoredCommand[], string, string]> = [
                [[guitarCompressor, guitarEq], [], 'Remove the compressor, not the EQ', 'refused'],
                [
                    [guitarCompressor, guitarEq],
                    [compressorOn('track-guitar', 'device-command-4')],
                    'Remove the compressor, not the EQ',
                    'refused',
                ],
                [twoCompressors, [vocalGain(0.5)], 'Make vocal gain 2, not the compressor on Bass', 'refused'],
                [twoCompressors, [guitarCompressor, vocalGain(0.5)], 'Remove the compressor from Bass', 'valid'],
                [twoCompressors, [guitarCompressor, vocalGain(0.5)], 'Remove the compressor', 'refused'],
                [twoCompressors, [bassCompressor, vocalGain(0.5)], 'Remove the compressor', 'refused'],
                [twoCompressors, [guitarCompressor, vocalGain(0.5)], 'Remove the compressor from Keys', 'refused'],
                [[guitarCompressor, vocalGain(0.5)], [vocalGain(0.5)], 'Remove the compressor', 'valid'],
                [[guitarCompressor, vocalGain(0.5)], [vocalGain(0.5)], 'Remove the compressor from Keys', 'refused'],
            ];
            for (const [pending, next, prompt, status] of rows) {
                expect({ prompt, status: admission(pending, next, prompt) }).toEqual({ prompt, status });
            }
        });

        it('a removal two pending creations of one name on one host both answer removes neither', () => {
            const first = compressorOn('track-bass', 'device-command-1');
            const second = compressorOn('track-bass', 'device-command-2');
            const pending = [first, second, vocalGain(0.5)];
            const prompt = 'remove the compressor from Bass';

            expect(
                [first, second].map(
                    (command) =>
                        readStoredCardRemoval({
                            prompt,
                            command,
                            pendingActions: pending,
                            actions: [],
                            context: PAIRING_CONTEXT,
                        }).status
                )
            ).toEqual(['keeps', 'keeps']);
            for (const next of [[vocalGain(0.5)], [second, vocalGain(0.5)], [first, vocalGain(0.5)]]) {
                expect(admission(pending, next, prompt)).toBe('refused');
            }
        });

        it('a removal does not continue into a bare object name after a clause that kept its object', () => {
            const context = projectContext([...PAIRING_CONTEXT.tracks, projectTrack('track-snare', 'Snare')]);
            const snareGain: StoredCommand = { type: 'setTrackGain', payload: { trackId: 'track-snare', gain: 0.6 } };
            const pending = [snareGain, vocalGain(0.5)];
            const prompt = 'drop the snare gain a bit and the vocal gain';

            expect(
                readStoredCardRemoval({
                    prompt,
                    command: vocalGain(0.5),
                    pendingActions: pending,
                    actions: [],
                    context,
                }).status
            ).toBe('keeps');
            expect(admission(pending, [snareGain], prompt, context)).toBe('refused');
            // The same bare name after a removal that ends at its object continues it.
            expect(
                readStoredCardRemoval({
                    prompt: 'drop the snare gain and the vocal gain',
                    command: vocalGain(0.5),
                    pendingActions: pending,
                    actions: [],
                    context,
                }).status
            ).toBe('removes');
        });

        it('a name inside an unclosed quotation mark binds nothing', () => {
            const guitarCompressor = compressorOn('track-guitar', 'device-command-1');
            const pending = [guitarCompressor, vocalGain(0.5)];
            const rows: Array<[string, StoredCommand]> = [
                ['remove "Compressor', guitarCompressor],
                ['remove the gain of "Vocal', vocalGain(0.5)],
            ];
            for (const [prompt, command] of rows) {
                expect({
                    prompt,
                    read: readStoredCardRemoval({
                        prompt,
                        command,
                        pendingActions: pending,
                        actions: [],
                        context: PAIRING_CONTEXT,
                    }).status,
                }).toEqual({ prompt, read: 'keeps' });
            }
            expect(admission(pending, [vocalGain(0.5)], 'remove "Compressor')).toBe('refused');
            // Closed, the same quotation names the creation it holds.
            expect(admission(pending, [vocalGain(0.5)], 'remove "Compressor"')).toBe('valid');
        });

        it('a removal drops a command acting on two objects only when it names both', () => {
            const reverbMix40: StoredCommand = {
                type: 'setDeviceParameter',
                payload: { deviceId: 'device-reverb', paramId: 'mix', value: 40 },
            };

            expect(admission([reverbMix40], [], 'drop the mix parameter')).toBe('refused');
        });

        it('a creation that names nothing pairs only with the same creation under a fresh id', () => {
            const split = (beat: number, rightClipId: string): StoredCommand => ({
                type: 'splitClip',
                payload: { clipId: 'clip-1', beat, rightClipId },
            });
            expect(
                proposalCommandShape.createdObject('splitClip', split(12, 'clip-command-a').payload, PAIRING_CONTEXT)
            ).toEqual({ idFields: ['rightClipId'], names: [] });

            expect(
                admission([split(12, 'clip-command-a')], [split(28, 'clip-command-b')], 'Also split clip-1 at bar 8')
            ).toBe('refused');
            expect(
                admission([split(12, 'clip-command-a')], [split(12, 'clip-command-b')], 'Split clip-1 at bar 4')
            ).toBe('valid');
        });

        it('a named creation pairs by the name it gives what it creates', () => {
            const bus = (name: string, busId: string): StoredCommand => ({
                type: 'createBus',
                payload: { name, busId },
            });

            expect(
                admission([bus('Reverb', 'bus-command-a')], [bus('Delay', 'bus-command-b')], 'Make it a delay.')
            ).toBe('refused');
            expect(admission([bus('Reverb', 'bus-command-a')], [bus('Reverb', 'bus-command-b')], 'Keep it.')).toBe(
                'valid'
            );
        });

        it('two creations of one type on different hosts each pair with their own host', () => {
            const pending = [
                compressorOn('track-guitar', 'device-command-1'),
                compressorOn('track-bass', 'device-command-2'),
            ];

            expect(
                admission(
                    pending,
                    [compressorOn('track-bass', 'device-command-3'), compressorOn('track-guitar', 'device-command-4')],
                    'Add the compressors again'
                )
            ).toBe('valid');
            expect(
                admission(
                    pending,
                    [compressorOn('track-guitar', 'device-command-3'), compressorOn('track-keys', 'device-command-4')],
                    'Put the second compressor on Keys'
                )
            ).toBe('refused');
        });

        it('a removal verb follows only the shared openers, and before a figure it changes a level instead', () => {
            const gain = (trackId: string, deltaDb: number): StoredCommand => ({
                type: 'setTrackGain',
                payload: { trackId, deltaDb },
            });
            const pending = [gain('track-vocals', -3), gain('track-snare', -2)];
            const rows: Array<[readonly StoredCommand[], string, string]> = [
                [[gain('track-vocals', -3)], 'Can you remove the snare gain', 'valid'],
                [[gain('track-vocals', -3)], 'Actually remove the snare gain', 'valid'],
                [[gain('track-vocals', -3)], 'Also drop the snare gain', 'valid'],
                [[gain('track-vocals', -3)], 'I want you to drop the snare gain', 'valid'],
                [[gain('track-vocals', -3)], "I'd like you to omit the snare gain", 'valid'],
                [[gain('track-vocals', -3)], 'Could you please remove the snare gain', 'valid'],
                [[gain('track-vocals', -1), gain('track-snare', -2)], 'Drop the Vocals gain to -1 dB', 'valid'],
                [[gain('track-vocals', -1), gain('track-snare', -2)], 'Drop the Vocals level by 1 dB', 'valid'],
                [[gain('track-vocals', -3)], "Don't remove the snare gain", 'refused'],
                [[gain('track-vocals', -3)], "You shouldn't remove the snare gain", 'refused'],
                [[gain('track-vocals', -3)], 'No need to remove the snare gain', 'refused'],
            ];
            for (const [next, prompt, status] of rows) {
                expect({ prompt, status: admission(pending, next, prompt, CONTEXT) }).toEqual({ prompt, status });
            }
        });

        it('every closed opener opens a removal, and a negating word before the verb still keeps the change', () => {
            const context = projectContext([...BASE_TRACKS, projectTrack('track-drums', 'Drums')]);
            const vocalsGain: StoredCommand = { type: 'setTrackGain', payload: { trackId: 'track-vocals', gain: 0.7 } };
            const drumsMute: StoredCommand = { type: 'muteTrack', payload: { trackId: 'track-drums', muted: true } };
            const pending: StoredCommand[] = [
                { type: 'setTrackPan', payload: { trackId: 'track-bass', pan: -20 } },
                vocalsGain,
                drumsMute,
            ];
            const rows: Array<[string, string]> = [
                ['Just remove the Bass pan', 'valid'],
                ['Now remove the Bass pan', 'valid'],
                ['OK remove the Bass pan', 'valid'],
                ['Okay remove the Bass pan', 'valid'],
                ["Let's drop the Bass pan", 'valid'],
                ['Let us drop the Bass pan', 'valid'],
                ['I want to remove the Bass pan', 'valid'],
                ["I'd like to remove the Bass pan", 'valid'],
                ['We should remove the Bass pan', 'valid'],
                ['You can remove the Bass pan', 'valid'],
                ['Go ahead and remove the Bass pan', 'valid'],
                ["Don't remove the Bass pan", 'refused'],
                ["You can't remove the Bass pan", 'refused'],
            ];
            for (const [prompt, status] of rows) {
                expect({ prompt, status: admission(pending, [vocalsGain, drumsMute], prompt, context) }).toEqual({
                    prompt,
                    status,
                });
            }
        });

        it('a removal continues only into a bare object name, and removes only when nothing follows its object', () => {
            const gain = (trackId: string, deltaDb: number): StoredCommand => ({
                type: 'setTrackGain',
                payload: { trackId, deltaDb },
            });
            const vocalsCompressor = compressorOn('track-vocals', 'device-command-1');
            const recreated = compressorOn('track-vocals', 'device-command-2');
            const threeCommands = [vocalsCompressor, gain('track-vocals', -3), gain('track-snare', -2)];
            for (const tail of [
                ', the Vocals gain stays',
                ', Vocals gain is fine',
                ', vocals gain unchanged',
                '; vocals gain as proposed',
                ' and vocals gain stays',
                ', vocals fader up',
            ]) {
                const prompt = `add a Compressor to Vocals, remove the Snare gain${tail}`;

                expect({ prompt, status: admission(threeCommands, [recreated], prompt, CONTEXT) }).toEqual({
                    prompt,
                    status: 'refused',
                });
            }
            expect(
                admission(
                    threeCommands,
                    [recreated],
                    'add a Compressor to Vocals, remove the Snare gain and the Vocals gain',
                    CONTEXT
                )
            ).toBe('valid');
            const twoCommands = [vocalsCompressor, gain('track-snare', -2)];
            for (const prompt of [
                'drop the snare gain a bit',
                'drop the snare level a little',
                'drop the snare fader a touch',
            ]) {
                expect({ prompt, status: admission(twoCommands, [recreated], prompt, CONTEXT) }).toEqual({
                    prompt,
                    status: 'refused',
                });
            }
            expect(admission(twoCommands, [recreated], 'take out the snare level', CONTEXT)).toBe('valid');
            const eqAndCompressor = [
                eqOn('track-bass', 'device-command-1'),
                compressorOn('track-keys', 'device-command-2'),
            ];
            const prompt = 'remove the eq on bass, the compressor on keys stays';

            expect(admission(eqAndCompressor, [compressorOn('track-keys', 'device-command-3')], prompt)).toBe('valid');
            expect(admission(eqAndCompressor, [], prompt)).toBe('refused');
            // A host phrase is more than a bare object name, so the clause continues no removal.
            expect(admission(eqAndCompressor, [], 'remove the eq on bass, the compressor on keys')).toBe('refused');
        });

        it('a project object named by a binding word is never read as an object', () => {
            const context = projectContext([...BASE_TRACKS, projectTrack('track-gain', 'Gain')]);
            const vocalsCut: StoredCommand = {
                type: 'setTrackGain',
                payload: { trackId: 'track-vocals', deltaDb: -3 },
            };
            const snareCut: StoredCommand = { type: 'setTrackGain', payload: { trackId: 'track-snare', deltaDb: -2 } };

            expect(admission([vocalsCut, snareCut], [vocalsCut], 'remove the snare gain', context)).toBe('valid');
        });

        it('reads each clause the shared splitter cuts, so a removal after and, then, but or a newline still removes', () => {
            const rows: Array<[readonly StoredCommand[], string]> = [
                [[vocalGain(0.5)], 'Remove the guitar pan and remove the vocal gain'],
                [[vocalGain(0.5)], 'Remove the guitar pan then remove the vocal gain'],
                [[vocalGain(0.5)], 'Remove the guitar pan\nremove the vocal gain'],
                [[vocalGain(0.5)], 'Remove the guitar pan but also remove the vocal gain'],
                [[vocalGain(0.5)], 'Remove the guitar pan and the vocal gain'],
                [[guitarPan, vocalGain(0.5)], 'Keep the guitar pan and remove the vocal gain'],
            ];
            for (const [next, prompt] of rows) {
                expect({ prompt, status: admission([guitarPan, vocalGain(0.5)], next, prompt) }).toEqual({
                    prompt,
                    status: 'refused',
                });
            }
            expect(admission([guitarPan, vocalGain(0.5)], [], 'Remove the guitar pan and the vocal gain')).toBe(
                'valid'
            );
        });

        it('reads a removed creation in its own clause beside a change or an addition', () => {
            const bassCompressor = compressorOn('track-bass', 'device-command-1');
            const guitarPan30: StoredCommand = { type: 'setTrackPan', payload: { trackId: 'track-guitar', pan: 30 } };

            expect(
                admission(
                    [guitarPan, bassCompressor],
                    [guitarPan30, compressorOn('track-bass', 'device-command-2')],
                    'Set the guitar pan to 30 and remove the compressor'
                )
            ).toBe('refused');
            expect(
                admission(
                    [guitarPan, bassCompressor],
                    [guitarPan30],
                    'Set the guitar pan to 30 and remove the compressor'
                )
            ).toBe('valid');
            expect(
                admission(
                    [compressorOn('track-vocal', 'device-command-1')],
                    [eqOn('track-vocal', 'device-command-2')],
                    'add an EQ to Vocal and remove the compressor'
                )
            ).toBe('valid');
        });

        it('reads a creation name by the longest project name first, so an existing device name removes nothing', () => {
            const withKeysDevice = (device: ProjectTrack['devices'][number]) =>
                projectContext([
                    ...PAIRING_CONTEXT.tracks.filter((track) => track.id !== 'track-keys'),
                    projectTrack('track-keys', 'Keys', { deviceCount: 1, devices: [device] }),
                ]);
            const delayOnBass: StoredCommand = {
                type: 'addDevice',
                payload: { trackId: 'track-bass', deviceType: 'Delay', deviceId: 'device-command-1' },
            };
            const delayContext = withKeysDevice({
                id: 'device-delay-2',
                type: 'Delay',
                name: 'Delay 2',
                bypassed: false,
                parameters: [],
            });
            const compressorContext = withKeysDevice({
                id: 'device-compressor-old',
                type: 'Compressor',
                name: 'Compressor Old',
                bypassed: false,
                parameters: [],
            });

            expect(admission([delayOnBass], [], 'remove the Delay 2 from Keys', delayContext)).toBe('refused');
            expect(
                admission(
                    [compressorOn('track-bass', 'device-command-1')],
                    [],
                    'remove the Compressor Old from Keys',
                    compressorContext
                )
            ).toBe('refused');
            expect(admission([compressorOn('track-bass', 'device-command-1')], [], 'remove the compressor')).toBe(
                'valid'
            );
        });

        it('a removal naming a creation several pending creations share, without a host, asks which one', () => {
            const pending = [
                compressorOn('track-guitar', 'device-command-1'),
                compressorOn('track-bass', 'device-command-2'),
                vocalGain(0.5),
            ];

            expect(admit(pending, [vocalGain(0.5)], 'Remove the compressor')).toEqual({
                status: 'refused',
                reason: expect.stringMatching(/which one/i),
            });
            expect(
                admit(
                    pending,
                    [compressorOn('track-guitar', 'device-command-1'), vocalGain(0.5)],
                    'Remove the compressor from Bass'
                )
            ).toEqual({
                status: 'valid',
            });
        });

        it('a removal closes on the reference trailers the refinement reader reads, and on nothing else', () => {
            const context = projectContext([
                ...PAIRING_CONTEXT.tracks,
                projectTrack('track-snare', 'Snare'),
                projectTrack('track-guitar-left', 'Guitar Left'),
            ]);
            const bassMute: StoredCommand = { type: 'muteTrack', payload: { trackId: 'track-bass', muted: true } };
            const snarePan: StoredCommand = { type: 'setTrackPan', payload: { trackId: 'track-snare', pan: 20 } };
            const snareGain: StoredCommand = { type: 'setTrackGain', payload: { trackId: 'track-snare', gain: 0.5 } };
            const guitarLeftPan: StoredCommand = {
                type: 'setTrackPan',
                payload: { trackId: 'track-guitar-left', pan: -20 },
            };
            const rows: Array<[readonly StoredCommand[], readonly StoredCommand[], string, string]> = [
                [[guitarLeftPan, snareGain], [snareGain], 'Drop Guitar Left pan entirely.', 'valid'],
                [[guitarLeftPan, snareGain], [snareGain], 'Drop Guitar Left pan altogether.', 'valid'],
                [[guitarLeftPan, snareGain], [snareGain], 'Drop Guitar Left pan completely.', 'valid'],
                [[guitarLeftPan, snareGain], [snareGain], 'Drop Guitar Left pan from the mix.', 'valid'],
                [[guitarLeftPan, snareGain], [snareGain], 'Drop Guitar Left pan for now.', 'valid'],
                [[guitarLeftPan, snareGain], [snareGain], 'Instead drop Guitar Left pan.', 'valid'],
                [[guitarLeftPan, snareGain], [snareGain], 'We can drop Guitar Left pan.', 'valid'],
                [[guitarLeftPan, snareGain], [snareGain], 'Yes, drop Guitar Left pan.', 'valid'],
                [[guitarLeftPan, snareGain], [snareGain], 'Yes drop Guitar Left pan.', 'valid'],
                [[snareGain], [], 'Remove the snare gain thanks.', 'valid'],
                [[snareGain], [], 'Remove the snare gain thank you.', 'valid'],
                [[vocalGain(0.5)], [], 'remove the Vocal gain too', 'valid'],
                [[vocalGain(0.5)], [], 'remove the Vocal gain please', 'valid'],
                [[vocalGain(0.5)], [], 'remove the Vocal gain as well', 'valid'],
                [[vocalGain(0.5)], [], 'remove the Vocal gain from the proposal', 'valid'],
                [[vocalGain(0.5)], [], 'remove the Vocal gain from the pending proposal', 'valid'],
                [[vocalGain(0.5)], [], 'remove the Vocal gain from the card', 'valid'],
                [[vocalGain(0.5)], [], 'remove the Vocal gain from it', 'valid'],
                [[vocalGain(0.5)], [], 'Just remove the Vocal gain from the card please', 'valid'],
                [[bassMute], [], 'remove the Bass mute too', 'valid'],
                [
                    [snarePan],
                    [compressorOn('track-bass', 'device-command-1')],
                    'Add a Compressor on Bass and remove the Snare pan too',
                    'valid',
                ],
                [[vocalGain(0.5)], [], 'remove the Vocal gain a bit', 'refused'],
                [[vocalGain(0.5)], [], 'remove the Vocal gain a bit too', 'refused'],
            ];
            expect(
                rows.map(([pending, next, prompt]) => ({ prompt, status: admission(pending, next, prompt, context) }))
            ).toEqual(rows.map(([, , prompt, status]) => ({ prompt, status })));
        });

        it('a removal continues into a bare object name with at most one operation word', () => {
            expect(admission([guitarPan, vocalGain(0.5)], [], 'Remove the guitar pan and the vocal gain level')).toBe(
                'refused'
            );
        });
    });

    describe('one final check on every route a refinement grounds by', () => {
        const TWO_CUTS_CARD = { prompt: 'turn Vocals down 3 dB and turn Snare down 2 dB', calls: P1_PLAN };
        const trackBy = (trackId: string, deltaDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId, deltaDb },
        });
        const mute = (trackId: string): ProviderCall => ({ name: 'muteTrack', arguments: { trackId, muted: true } });

        it('a batch the refinement text grounds alone beside a comparative still may not drop a pending change', () => {
            const rows: Array<[string, ProviderCall[]]> = [
                ['make Keys 2 dB quieter', [trackBy('track-keys', -2)]],
                ['make Keys 2 dB lower', [trackBy('track-keys', -2)]],
                ['turn Bass down 1 dB less and remove the snare', [trackBy('track-bass', -1)]],
            ];
            for (const [refinement, calls] of rows) {
                expect({ refinement, result: refine(TWO_CUTS_CARD, refinement, calls) }).toMatchObject({
                    refinement,
                    result: { status: 'rejected', rejectionReason: expect.stringContaining('omits a pending') },
                });
            }
            const more = refine(TWO_CUTS_CARD, 'turn Bass down 2 dB more', [trackBy('track-bass', -2)]);

            expect(['rejected', 'clarify']).toContain(more.status);
            expect(
                commandsOf(refine(TWO_CUTS_CARD, 'make Keys 2 dB quieter', [...P1_PLAN, trackBy('track-keys', -2)]))
            ).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
                { type: 'setTrackGain', trackId: 'track-keys', deltaDb: -2 },
            ]);
        });

        it('a clause no new call answers is refused when the batch only carries the pending changes', () => {
            const card = { prompt: 'mute Bass and mute Keys', calls: [mute('track-bass'), mute('track-keys')] };

            expect(
                refine(card, 'mute Bass and mute Keys, and solo Keys', [mute('track-bass'), mute('track-keys')])
            ).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('No proposed change answers "solo Keys"'),
            });
        });

        it('a negation beside a removal asks, while a negation on its own still removes and protects', () => {
            const context = projectContext([
                projectTrack('track-snare-bottom', 'Snare Bottom'),
                projectTrack('track-snare', 'Snare'),
                projectTrack('track-drum-bus', 'Drum Bus'),
                projectTrack('track-drum', 'Drum'),
            ]);
            const plan = [
                trackBy('track-snare-bottom', -1),
                trackBy('track-snare', -2),
                trackBy('track-drum-bus', -3),
                trackBy('track-drum', -4),
            ];
            const card = {
                prompt: 'turn Snare Bottom down 1 dB, turn Snare down 2 dB, turn Drum Bus down 3 dB and turn Drum down 4 dB',
                calls: plan,
            };
            const [snareBottom, snare, drumBus, drum] = plan as [
                ProviderCall,
                ProviderCall,
                ProviderCall,
                ProviderCall,
            ];
            for (const refinement of [
                'remove the snare but not the drum bus',
                'remove snare, not drum bus',
                'remove the snare and not the drum bus',
                'skip the snare, not the drum bus',
                'remove the snare. Not the drum bus',
                'remove the snare except the drum bus',
                'not the drum bus, remove the snare',
            ]) {
                for (const calls of [
                    [snareBottom, drumBus, drum],
                    [snareBottom, drum],
                ]) {
                    expect({ refinement, calls, status: refine(card, refinement, calls, context).status }).toEqual({
                        refinement,
                        calls,
                        status: 'clarify',
                    });
                }
            }
            expect(
                refine(card, 'remove the drum except the drum bus', [snareBottom, snare, drumBus], context).status
            ).toBe('clarify');
            expect(refine(card, 'remove snare except snare bottom', [snareBottom, drumBus, drum], context).status).toBe(
                'clarify'
            );
            const alone = refine(card, 'not the drum bus', [snareBottom, snare, drum], context);

            expect(commandsOf(alone)).toEqual([
                { type: 'setTrackGain', trackId: 'track-snare-bottom', deltaDb: -1 },
                { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
                { type: 'setTrackGain', trackId: 'track-drum', deltaDb: -4 },
            ]);
            expect(alone.status === 'grounded' ? alone.groundingBasis?.protectedUnchanged : null).toEqual(
                expect.arrayContaining([{ id: 'track-drum-bus', name: 'Drum Bus' }])
            );
        });

        it('a pan figure followed by "to the" side asks whether it lands there or moves toward it', () => {
            const bassPan = (pan: number): ProviderCall => ({
                name: 'setTrackPan',
                arguments: { trackId: 'track-bass', pan },
            });
            const card = { prompt: 'pan Bass 30% left', calls: [bassPan(-30)] };
            for (const refinement of ['bring it 10 to the right', 'move it 10 to the right']) {
                for (const calls of [[bassPan(10)], [bassPan(-20)], [bassPan(-40)]]) {
                    expect({ refinement, calls, status: refine(card, refinement, calls).status }).toEqual({
                        refinement,
                        calls,
                        status: 'clarify',
                    });
                }
            }
        });

        it('a moving verb beside a pan figure and a side asks, with or without "to", while a landing verb binds', () => {
            const bassPan = (pan: number): ProviderCall => ({
                name: 'setTrackPan',
                arguments: { trackId: 'track-bass', pan },
            });
            const card = { prompt: 'pan Bass left 30%', calls: [bassPan(-30)] };
            for (const refinement of [
                'bring it 10 right',
                'turn it 10 right',
                'move it 10 right',
                'bring it 10% right',
                'bring it right 10',
                'shift it 10 right',
                'nudge it 10 right',
                'push it 10 right',
            ]) {
                for (const calls of [[bassPan(10)], [bassPan(-20)], [bassPan(-40)]]) {
                    expect({ refinement, calls, status: refine(card, refinement, calls).status }).toEqual({
                        refinement,
                        calls,
                        status: 'clarify',
                    });
                }
            }
            for (const refinement of [
                'make it 10 right',
                'set it 10 right',
                'put it 10 right',
                'change it 10 right',
                'make it 10 to the right',
            ]) {
                expect({ refinement, commands: commandsOf(refine(card, refinement, [bassPan(10)])) }).toEqual({
                    refinement,
                    commands: [{ type: 'setTrackPan', trackId: 'track-bass', pan: 10 }],
                });
            }
        });

        it('a comparative against a pending pan asks which way it moves, on either side and either route', () => {
            const bassPan = (pan: number): ProviderCall => ({
                name: 'setTrackPan',
                arguments: { trackId: 'track-bass', pan },
            });
            for (const side of ['left', 'right'] as const) {
                const sign = side === 'left' ? -1 : 1;
                const card = { prompt: `pan Bass 30% ${side}`, calls: [bassPan(sign * 30)] };
                const rows: Array<[string, number]> = [
                    [`less, pan it 40 ${side}`, 40],
                    [`more, pan it 20 ${side}`, 20],
                    [`less, pan it 20 ${side}`, 20],
                    [`more, pan it 40 ${side}`, 40],
                    [`less, pan Bass 20% ${side}`, 20],
                ];
                for (const [refinement, magnitude] of rows) {
                    expect({
                        refinement,
                        status: refine(card, refinement, [bassPan(sign * magnitude)]).status,
                    }).toEqual({
                        refinement,
                        status: 'clarify',
                    });
                }
            }
        });

        it('a batch acting on one pending target more than once is refused, on every route', () => {
            const rows: Array<[{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall[]]> = [
                [P0_CARD, 'turn Vocals down 1 dB', [vocalsBy(-1), vocalsBy(-1)]],
                [P0_CARD, 'turn Vocals down 3 dB', [vocalsBy(-3), vocalsBy(-3)]],
                [P0_CARD, 'make it 1 dB', [vocalsBy(-1), vocalsBy(-1)]],
                [TWO_CUTS_CARD, 'turn Vocals down 1 dB', [vocalsBy(-1), vocalsBy(-1), snareBy(-2)]],
                [TWO_CUTS_CARD, 'turn Snare down 2 dB', [vocalsBy(-3), snareBy(-2), snareBy(-2)]],
            ];
            for (const [card, refinement, calls] of rows) {
                expect({ refinement, calls, result: refine(card, refinement, calls) }).toMatchObject({
                    refinement,
                    calls,
                    result: { status: 'rejected', rejectionReason: expect.stringContaining('more than once') },
                });
            }
        });

        it('a marker card carries no basis, so a refinement repeating its marker grounds in its own text', () => {
            const verse: ProviderCall = { name: 'addMarker', arguments: { name: 'Verse', beat: 0 } };
            const card = { prompt: 'add a marker at beat 0 named Verse', calls: [verse] };

            expect(refineStoredCard(card, 'keep the marker as it is', [verse, verse]).status).toBe('rejected');
        });

        it('a creation card refines against its stored batch, which refuses a pending creation the batch drops', () => {
            const marker = (name: string, beat: number): ProviderCall => ({
                name: 'addMarker',
                arguments: { name, beat },
            });
            const audioTrack = (name: string): ProviderCall => ({
                name: 'addTrack',
                arguments: { name, kind: 'audio' },
            });
            const twoMarkers = {
                prompt: 'add a marker at beat 0 named Verse and add a marker at beat 16 named Chorus',
                calls: [marker('Verse', 0), marker('Chorus', 16)],
            };
            const twoTracks = {
                prompt: 'add an audio track named Drums and add an audio track named Bass Guitar',
                calls: [audioTrack('Drums'), audioTrack('Bass Guitar')],
            };
            const rows: Array<[{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall[]]> = [
                [twoMarkers, 'add a marker at beat 0 named Verse', [marker('Verse', 0)]],
                [twoMarkers, 'add a marker at beat 32 named Chorus', [marker('Chorus', 32)]],
                [
                    twoMarkers,
                    'add a marker at beat 0 named Verse and add a marker at beat 32 named Outro',
                    [marker('Verse', 0), marker('Outro', 32)],
                ],
                [twoTracks, 'add an audio track named Drums', [audioTrack('Drums')]],
            ];
            expect(
                rows.map(([card, refinement, calls]) => ({
                    refinement,
                    result: refineStoredCard(card, refinement, calls),
                }))
            ).toEqual(
                rows.map(([, refinement]) => ({
                    refinement,
                    result: { status: 'refused', reason: expect.stringContaining('omits a pending') },
                }))
            );
            const verseAndCut = {
                prompt: 'add a marker at beat 0 named Verse and turn Vocals down 3 dB',
                calls: [marker('Verse', 0), vocalsBy(-3)],
            };
            const addsChorus =
                'add a marker at beat 0 named Verse, add a marker at beat 16 named Chorus and turn Vocals down 3 dB';

            expect(
                refineStoredCard(verseAndCut, addsChorus, [marker('Verse', 0), marker('Chorus', 16), vocalsBy(-3)])
            ).toEqual({ status: 'valid', reason: null });
            expect(
                refineStoredCard(verseAndCut, addsChorus, [marker('Verse', 0), marker('Verse', 0), vocalsBy(-3)])
            ).toEqual({ status: 'rejected', reason: null });
        });

        it('a marker, section or tempo card carries no basis and refines against its stored batch', () => {
            const markerCall = (name: string, beat: number, extra: Record<string, unknown> = {}): ProviderCall => ({
                name: Object.keys(extra).length === 0 ? 'removeMarker' : 'setMarkerColor',
                arguments: { beat, name, ...extra },
            });
            const removeSection = (name: string, startBeat: number, endBeat: number): ProviderCall => ({
                name: 'removeSection',
                arguments: { startBeat, endBeat, name },
            });
            const tempo = (bpm: number): ProviderCall => ({ name: 'setTempo', arguments: { bpm } });
            markerStore.set({
                markers: [
                    { id: 'marker-verse', name: 'Verse', beat: 0, color: 'amber' },
                    { id: 'marker-chorus', name: 'Chorus', beat: 16, color: 'amber' },
                ],
                sections: [
                    { id: 'section-intro', name: 'Intro', startBeat: 0, endBeat: 16, color: '#000000' },
                    { id: 'section-outro', name: 'Outro', startBeat: 16, endBeat: 32, color: '#000000' },
                ],
            });
            try {
                const rows: Array<[{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall[]]> = [
                    [
                        {
                            prompt: 'remove marker named Verse at beat 0 and remove marker named Chorus at beat 16',
                            calls: [markerCall('Verse', 0), markerCall('Chorus', 16)],
                        },
                        'remove marker named Chorus at beat 16',
                        [markerCall('Chorus', 16)],
                    ],
                    [
                        {
                            prompt: 'set marker color for Verse at beat 0 to teal',
                            calls: [markerCall('Verse', 0, { color: 'teal' })],
                        },
                        'set marker color for Chorus at beat 16 to teal',
                        [markerCall('Chorus', 16, { color: 'teal' })],
                    ],
                    [
                        {
                            prompt: 'remove the section named Intro from beat 0 to beat 16',
                            calls: [removeSection('Intro', 0, 16)],
                        },
                        'remove the section named Outro from beat 16 to beat 32',
                        [removeSection('Outro', 16, 32)],
                    ],
                ];
                expect(
                    rows.map(([card, refinement, calls]) => ({
                        refinement,
                        result: refineStoredCard(card, refinement, calls),
                    }))
                ).toEqual(
                    rows.map(([card, refinement]) => ({
                        refinement,
                        result: {
                            status: 'refused',
                            reason: expect.stringContaining(`omits a pending ${card.calls[0]!.name}`),
                        },
                    }))
                );
                const tempoCard = { prompt: 'set tempo to 120', calls: [tempo(120)] };

                expect(refineStoredCard(tempoCard, 'make it 124 bpm', [tempo(124)]).status).toBe('rejected');
                expect(refineStoredCard(tempoCard, 'set tempo to 124', [tempo(124)])).toEqual({
                    status: 'valid',
                    reason: null,
                });
            } finally {
                markerStore.set({ markers: [], sections: [] });
            }
        });

        it('a creation card refines against its stored batch, keeping each pending creation the batch makes again', () => {
            const marker = (name: string, beat: number): ProviderCall => ({
                name: 'addMarker',
                arguments: { name, beat },
            });
            const audioTrack = (name: string): ProviderCall => ({
                name: 'addTrack',
                arguments: { name, kind: 'audio' },
            });
            const congasAndCut = {
                prompt: 'add an audio track named Congas and turn Vocals down 3 dB',
                calls: [audioTrack('Congas'), vocalsBy(-3)],
            };
            const verseAndCut = {
                prompt: 'add a marker at beat 0 named Verse and turn Vocals down 3 dB',
                calls: [marker('Verse', 0), vocalsBy(-3)],
            };
            const drumsAndCut = {
                prompt: 'add an audio track named Drums and turn Vocals down 3 dB',
                calls: [audioTrack('Drums'), vocalsBy(-3)],
            };
            const drums = { prompt: 'add an audio track named Drums', calls: [audioTrack('Drums')] };
            const valid = { status: 'valid', reason: null };
            const omits = (type: string) => ({
                status: 'refused',
                reason: expect.stringContaining(`omits a pending ${type}`),
            });
            const rows: Array<[{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall[], unknown]> = [
                [
                    congasAndCut,
                    'add an audio track named Congas and turn Vocals down 2 dB',
                    [audioTrack('Congas'), vocalsBy(-2)],
                    valid,
                ],
                [
                    verseAndCut,
                    'add a marker at beat 8 named Verse and turn Vocals down 3 dB',
                    [marker('Verse', 8), vocalsBy(-3)],
                    omits('addMarker'),
                ],
                [
                    verseAndCut,
                    'add a marker at beat 0 named Intro and turn Vocals down 3 dB',
                    [marker('Intro', 0), vocalsBy(-3)],
                    omits('addMarker'),
                ],
                [
                    drumsAndCut,
                    'add an audio track named Percussion and turn Vocals down 3 dB',
                    [audioTrack('Percussion'), vocalsBy(-3)],
                    omits('addTrack'),
                ],
                [
                    drums,
                    'add an audio track named Percussion, leaving Drums unchanged',
                    [audioTrack('Percussion')],
                    omits('addTrack'),
                ],
                [drums, 'add an audio track named Percussion, remove Drums', [audioTrack('Percussion')], valid],
                [
                    drumsAndCut,
                    'turn Vocals down 2 dB and add an audio track named Bongos',
                    [vocalsBy(-2), audioTrack('Bongos')],
                    omits('addTrack'),
                ],
                [
                    congasAndCut,
                    'add an audio track named Bongos and turn Vocals down 3 dB',
                    [audioTrack('Congas'), vocalsBy(-3)],
                    { status: 'rejected', reason: null },
                ],
                [
                    congasAndCut,
                    'add an audio track named Congas, add an audio track named Bongos and turn Vocals down 3 dB',
                    [audioTrack('Congas'), vocalsBy(-3)],
                    { status: 'rejected', reason: null },
                ],
            ];
            expect(
                rows.map(([card, refinement, calls]) => ({
                    refinement,
                    result: refineStoredCard(card, refinement, calls),
                }))
            ).toEqual(rows.map(([, refinement, , result]) => ({ refinement, result })));
        });

        it('a batch continuing no pending command beside a figure comparative still reads every value clause', () => {
            const vocalsMute: ProviderCall = { name: 'muteTrack', arguments: { trackId: 'track-vocals', muted: true } };
            const muteCard = { prompt: 'mute Vocals', calls: [vocalsMute] };
            const keysCut = [trackBy('track-keys', -2)];

            expect(refine(P0_CARD, 'remove the vocals, make Keys 2 dB quieter, 1 dB', keysCut)).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('can only mean a pending change the refinement removes'),
            });
            expect(refine(muteCard, 'remove the vocals mute, make Keys 2 dB quieter, 3 dB', keysCut)).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('has no value "3 dB" could change'),
            });
            expect(refine(P0_CARD, 'make Keys 2 dB quieter and remove the vocals, less', keysCut).status).toBe(
                'clarify'
            );
            expect(commandsOf(refine(P0_CARD, 'remove the vocals, make Keys 2 dB quieter', keysCut))).toEqual([
                { type: 'setTrackGain', trackId: 'track-keys', deltaDb: -2 },
            ]);
        });

        it('"leave ... alone" beside a removal asks like a negation there, while on its own it removes and protects', () => {
            const card = {
                prompt: 'turn Vocals down 3 dB, turn Snare down 2 dB and turn Bass up 1 dB',
                calls: [vocalsBy(-3), snareBy(-2), trackBy('track-bass', 1)],
            };
            for (const refinement of [
                'remove the snare but leave the bass alone',
                'remove the snare, leave the bass alone',
                'leave the bass alone, remove the snare',
            ]) {
                for (const calls of [[vocalsBy(-3), trackBy('track-bass', 1)], [vocalsBy(-3)]]) {
                    expect({ refinement, calls, status: refine(card, refinement, calls).status }).toEqual({
                        refinement,
                        calls,
                        status: 'clarify',
                    });
                }
            }
            const alone = refine(card, 'leave the bass alone', [vocalsBy(-3), snareBy(-2)]);

            expect(commandsOf(alone)).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
            ]);
            expect(alone.status === 'grounded' ? alone.groundingBasis?.protectedUnchanged : null).toEqual(
                expect.arrayContaining([{ id: 'track-bass', name: 'Bass' }])
            );
        });

        it('a negation naming nothing beside a changed value asks on the route that grounds the text alone too', () => {
            for (const refinement of ['turn Vocals down 4 dB, not as much', 'turn Vocals down 4 dB, never mind']) {
                expect({ refinement, status: refine(P0_CARD, refinement, [vocalsBy(-4)]).status }).toEqual({
                    refinement,
                    status: 'clarify',
                });
            }
        });

        it('a negation before a removal verb stating a figure is read on its own, the verb changing a level', () => {
            const result = refine(TWO_CUTS_CARD, 'not the snare, drop the Vocals by 1 dB', [vocalsBy(-1)]);

            expect(commandsOf(result)).toEqual([{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1 }]);
        });
    });

    describe('a full restatement of a four-command mix card', () => {
        const MIX_CONTEXT = projectContext([
            projectTrack('track-lead-vocal', 'Lead Vocal'),
            projectTrack('track-guitar-left', 'Guitar Left'),
            projectTrack('track-guitar-right', 'Guitar Right'),
            projectTrack('track-room-mic', 'Room Mic'),
            projectTrack('track-drum-bus', 'Drum Bus'),
            projectTrack('track-bass', 'Bass'),
        ]);
        const roomMicMute = (muted: boolean): ProviderCall => ({
            name: 'muteTrack',
            arguments: { trackId: 'track-room-mic', muted },
        });
        const mixPlan = (gain: number, muted: boolean): ProviderCall[] => [
            { name: 'setTrackGain', arguments: { trackId: 'track-lead-vocal', gain } },
            { name: 'setTrackPan', arguments: { trackId: 'track-guitar-left', pan: -20 } },
            { name: 'setTrackPan', arguments: { trackId: 'track-guitar-right', pan: 20 } },
            roomMicMute(muted),
        ];
        const MIX_CARD = {
            prompt: 'Set Lead Vocal gain to 70%, pan Guitar Left 20% left and Guitar Right 20% right, and mute Room Mic, leaving the Drum Bus unchanged.',
            calls: mixPlan(0.7, true),
        };
        const RESTATED =
            'Set Lead Vocal gain to 80%, pan Guitar Left 20% left and Guitar Right 20% right, and mute Room Mic, leaving the Drum Bus unchanged.';

        it('binds the toggle a restated clause states', () => {
            const unmuted = RESTATED.replace('mute Room Mic', 'unmute Room Mic');
            const result = refine(MIX_CARD, unmuted, mixPlan(0.8, false), MIX_CONTEXT);

            expect(
                result.status === 'grounded' ? result.actions.map((action) => payloadOf(action).muted ?? null) : result
            ).toEqual([null, null, null, false]);
            expect(refine(MIX_CARD, unmuted, mixPlan(0.8, true), MIX_CONTEXT).status).not.toBe('grounded');
        });

        it('removes the Guitar Left pan through every opener and trailer a removal reads', () => {
            const [leadVocal, , guitarRight, roomMic] = mixPlan(0.7, true);
            const trackIdsOf = (result: ReturnType<typeof refine>) => {
                if (result.status !== 'grounded') {
                    return result;
                }
                return result.actions.map((action) => payloadOf(action).trackId);
            };
            const rows = [
                'Drop Guitar Left pan entirely.',
                'Drop Guitar Left pan altogether.',
                'Drop Guitar Left pan completely.',
                'Drop Guitar Left pan from the mix.',
                'Drop Guitar Left pan for now.',
                'Drop Guitar Left pan thanks.',
                'Instead drop Guitar Left pan.',
                'We can drop Guitar Left pan.',
                'Yes drop Guitar Left pan.',
            ];
            expect(
                rows.map((refinement) => ({
                    refinement,
                    tracks: trackIdsOf(refine(MIX_CARD, refinement, [leadVocal!, guitarRight!, roomMic!], MIX_CONTEXT)),
                }))
            ).toEqual(
                rows.map((refinement) => ({
                    refinement,
                    tracks: ['track-lead-vocal', 'track-guitar-right', 'track-room-mic'],
                }))
            );
        });

        it('consumes only the closed filler clauses beside a full restatement', () => {
            const rows = [
                `Actually, ${RESTATED}`,
                `Hmm, ${RESTATED}`,
                `Well, ${RESTATED}`,
                `Sure, ${RESTATED}`,
                `Yes, ${RESTATED}`,
                `${RESTATED} Cheers.`,
                `${RESTATED} Thanks a lot.`,
                `${RESTATED} Looks good.`,
                `Yeah, ${RESTATED}`,
                `Hey, ${RESTATED}`,
                `${RESTATED} Sounds good.`,
                `${RESTATED} Great.`,
                `${RESTATED} Perfect.`,
                `${RESTATED} Nice.`,
            ];
            expect(
                rows.map((refinement) => ({
                    refinement,
                    status: refine(MIX_CARD, refinement, mixPlan(0.8, true), MIX_CONTEXT).status,
                }))
            ).toEqual(rows.map((refinement) => ({ refinement, status: 'grounded' })));
            for (const refinement of [`${RESTATED} I need it quieter.`, `${RESTATED} Don't apply yet.`]) {
                expect({
                    refinement,
                    status: refine(MIX_CARD, refinement, mixPlan(0.8, true), MIX_CONTEXT).status,
                }).toEqual({ refinement, status: 'clarify' });
            }
        });

        it('consumes a clause of courtesy alone beside a batch the refinement text grounds by itself', () => {
            const rows = [
                `Hi, ${RESTATED}`,
                `Hello, ${RESTATED}`,
                `Sorry, ${RESTATED}`,
                `Alright, ${RESTATED}`,
                `Cool, ${RESTATED}`,
                `Yes please, ${RESTATED}`,
                `${RESTATED} Thank you very much.`,
                `${RESTATED} Thanks so much.`,
                `${RESTATED} Thx.`,
                `${RESTATED.replace(/\.$/u, '')}, pls.`,
                `${RESTATED} That should be better.`,
                `${RESTATED.replace(/\.$/u, '')}, if possible.`,
            ];
            expect(
                rows.map((refinement) => ({
                    refinement,
                    status: refine(MIX_CARD, refinement, mixPlan(0.8, true), MIX_CONTEXT).status,
                }))
            ).toEqual(rows.map((refinement) => ({ refinement, status: 'grounded' })));
            const asking = [
                [`${RESTATED} Slower.`, 'rejected'],
                [`${RESTATED} Double it.`, 'rejected'],
                [`${RESTATED} Undo that.`, 'rejected'],
                [`${RESTATED} Unmuted.`, 'clarify'],
                [`${RESTATED} Add it.`, 'rejected'],
                // A retraction is no courtesy: the closed courtesy list asks it.
                [`Oops, ${RESTATED}`, 'rejected'],
                [`No wait, ${RESTATED}`, 'rejected'],
            ] as const;
            expect(
                asking.map(([refinement]) => ({
                    refinement,
                    status: refine(MIX_CARD, refinement, mixPlan(0.8, true), MIX_CONTEXT).status,
                }))
            ).toEqual(asking.map(([refinement, status]) => ({ refinement, status })));
            expect(commandsOf(refine(P0_CARD, 'Hi, turn Vocals down 2 dB', [vocalsBy(-2)]))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -2 },
            ]);
            expect(refine(P0_CARD, 'hi, make it 1 dB', [vocalsBy(-1)]).status).not.toBe('grounded');
            expect(refine(MIX_CARD, `${RESTATED} I need it quieter.`, mixPlan(0.8, true), MIX_CONTEXT).status).toBe(
                'clarify'
            );
        });

        it('refuses a clause outside the filler list that names nothing and states no figure', () => {
            const tempo = (bpm: number): ProviderCall => ({ name: 'setTempo', arguments: { bpm } });
            const bassPan = (pan: number): ProviderCall => ({
                name: 'setTrackPan',
                arguments: { trackId: 'track-bass', pan },
            });
            const bassMute = (muted: boolean): ProviderCall => ({
                name: 'muteTrack',
                arguments: { trackId: 'track-bass', muted },
            });
            const tempoCard = { prompt: 'set tempo to 120', calls: [tempo(120)] };
            const panCard = { prompt: 'pan Bass 30% left', calls: [bassPan(-30)] };
            const muteCard = { prompt: 'mute Bass', calls: [bassMute(true)] };
            const rows: Array<[{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall[]]> = [
                [panCard, 'wider, pan it 20 left', [bassPan(-20)]],
                [panCard, 'narrower, pan it 40 left', [bassPan(-40)]],
                [P0_CARD, 'gentler, make it 5 dB', [vocalsBy(-5)]],
                [P0_CARD, 'stronger, make it 1 dB', [vocalsBy(-1)]],
                [P0_CARD, 'double it', [vocalsBy(-6)]],
                [P0_CARD, 'undo that', [vocalsBy(-3)]],
                [muteCard, 'unmuted', [bassMute(false)]],
                [muteCard, 'audible', [bassMute(false)]],
                [muteCard, 'toggle it', [bassMute(false)]],
            ];
            expect(
                rows.map(([card, refinement, calls]) => ({
                    refinement,
                    status: refine(card, refinement, calls).status,
                }))
            ).toEqual(rows.map(([, refinement]) => ({ refinement, status: 'rejected' })));
            // A tempo card carries no basis: such a refinement grounds in its own text alone.
            const tempoRows = [
                ['slower, 140 bpm', 140],
                ['faster, 100 bpm', 100],
            ] as const;
            expect(
                tempoRows.map(([refinement, bpm]) => ({
                    refinement,
                    status: refineStoredCard(tempoCard, refinement, [tempo(bpm)]).status,
                }))
            ).toEqual(tempoRows.map(([refinement]) => ({ refinement, status: 'rejected' })));
        });
    });

    describe('courtesy, retractions and protections beside a full restatement', () => {
        const TWO_CUTS_CARD = { prompt: 'turn Vocals down 3 dB and turn Snare down 2 dB', calls: P1_PLAN };
        const RESTATED = 'turn Vocals down 2 dB and turn Snare down 2 dB';
        const RESTATED_PLAN = [vocalsBy(-2), snareBy(-2)];
        const RESTATED_COMMANDS = [
            { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -2 },
            { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
        ];
        const readOf = (card: { prompt: string; calls: readonly ProviderCall[] }, refinement: string) => {
            const result = refine(card, refinement, RESTATED_PLAN);
            if (result.status === 'rejected') {
                return { status: result.status, said: result.rejectionReason };
            }
            if (result.status === 'clarify') {
                return { status: result.status, said: result.planningOutcome.questions.join(' ') };
            }
            return { status: result.status, said: commandsOf(result) };
        };

        it('asks a clause that withdraws or qualifies the change beside it rather than consuming it as courtesy', () => {
            const rows = [
                [`${RESTATED}, forget that`, 'forget that'],
                [`${RESTATED}, scratch that`, 'scratch that'],
                [`${RESTATED}, no`, 'no'],
                [`${RESTATED}, wait`, 'wait'],
                [`${RESTATED}, just kidding`, 'just kidding'],
                [`${RESTATED}, oops`, 'oops'],
                [`${RESTATED}, twice`, 'twice'],
                [`${RESTATED}, again`, 'again'],
                [`${RESTATED}, slightly`, 'slightly'],
                [`${RESTATED}, half`, 'half'],
                [`No wait, ${RESTATED}`, 'No wait'],
                [`Actually no, ${RESTATED}`, 'Actually no'],
                [`Oops, ${RESTATED}`, 'Oops'],
            ] as const;
            expect(rows.map(([refinement]) => ({ refinement, read: readOf(TWO_CUTS_CARD, refinement) }))).toEqual(
                rows.map(([refinement, clause]) => ({
                    refinement,
                    read: {
                        status: 'rejected',
                        said: expect.stringContaining(`No proposed change answers "${clause}"`),
                    },
                }))
            );
        });

        it('consumes only a whole clause of the closed courtesy list', () => {
            const rows = [
                `Hi, ${RESTATED}`,
                `Hello, ${RESTATED}`,
                `Hi there, ${RESTATED}`,
                `Sorry, ${RESTATED}`,
                `Alright, ${RESTATED}`,
                `Cool, ${RESTATED}`,
                `Yes please, ${RESTATED}`,
                `${RESTATED}, pls`,
                `${RESTATED}. Thank you very much.`,
                `${RESTATED}, thanks so much`,
                `${RESTATED}, thx`,
                `${RESTATED}, if possible`,
                `${RESTATED}, if you can`,
                `${RESTATED}. That should be better.`,
                `${RESTATED}. That's better.`,
                `${RESTATED}, that's all`,
                `${RESTATED}, that's it`,
            ];
            expect(rows.map((refinement) => ({ refinement, read: readOf(TWO_CUTS_CARD, refinement) }))).toEqual(
                rows.map((refinement) => ({ refinement, read: { status: 'grounded', said: RESTATED_COMMANDS } }))
            );
        });

        it('reads no seconds unit in a contraction, so "That\'s" never asks what the value should be', () => {
            // "That's too much" names nothing and states no figure outside every closed list: it is an
            // addition the restated batch does not answer, refused rather than consumed or asked.
            expect(readOf(TWO_CUTS_CARD, `That's too much, ${RESTATED}`)).toEqual({
                status: 'rejected',
                said: expect.stringContaining(`No proposed change answers "That's too much"`),
            });
            expect(readOf(TWO_CUTS_CARD, `${RESTATED}, that's all`)).toEqual({
                status: 'grounded',
                said: RESTATED_COMMANDS,
            });
        });

        it('consumes each closed protection form beside a full restatement of a card protecting the Drum Bus', () => {
            const rows = [
                `${RESTATED}, the Drum Bus untouched`,
                `${RESTATED}, leave the Drum Bus untouched`,
                `${RESTATED}, keep the Drum Bus the same`,
                `${RESTATED}, the Drum Bus stays as is`,
                `${RESTATED}, the Drum Bus remains unchanged`,
                `${RESTATED}, the Drum Bus stays the same`,
                `${RESTATED}, no changes to the Drum Bus`,
                `${RESTATED}, no change to the Drum Bus`,
                `${RESTATED}, everything else the same`,
                `${RESTATED}, keep everything else the same`,
                `${RESTATED}, the rest unchanged`,
                `${RESTATED}, no changes to anything else`,
                `${RESTATED}, all else as is`,
            ];
            expect(rows.map((refinement) => ({ refinement, read: readOf(P1_CARD, refinement) }))).toEqual(
                rows.map((refinement) => ({ refinement, read: { status: 'grounded', said: RESTATED_COMMANDS } }))
            );
        });

        it('a closed protection form naming an object off the card protects it through the chain', () => {
            const result = refine(TWO_CUTS_CARD, `${RESTATED}, keep the Bass the same`, RESTATED_PLAN);

            expect(result.status === 'grounded' ? result.groundingBasis?.protectedUnchanged : result).toEqual([
                { id: 'track-bass', name: 'Bass' },
            ]);
        });

        it('a closed protection form naming a pending object is still asked', () => {
            const rows = [
                `${RESTATED}, keep the Snare the same`,
                `${RESTATED}, the Snare untouched`,
                `${RESTATED}, the Snare stays as is`,
                `${RESTATED}, no changes to the Snare`,
            ];
            expect(rows.map((refinement) => ({ refinement, status: readOf(P1_CARD, refinement).status }))).toEqual(
                rows.map((refinement) => ({ refinement, status: 'clarify' }))
            );
        });
    });

    describe('one closed protection reader, decided by what each protection names', () => {
        const TWO_CUTS_CARD = { prompt: 'turn Vocals down 3 dB and turn Snare down 2 dB', calls: P1_PLAN };
        const RESTATED = 'turn Vocals down 2 dB and turn Snare down 2 dB';
        const RESTATED_PLAN = [vocalsBy(-2), snareBy(-2)];
        const RESTATED_COMMANDS = [
            { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -2 },
            { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
        ];
        const bassBy = (deltaDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-bass', deltaDb },
        });
        const drumBusBy = (deltaDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-drum-bus', deltaDb },
        });
        const BASS = { id: 'track-bass', name: 'Bass' };
        const DRUM_BUS = { id: 'track-drum-bus', name: 'Drum Bus' };

        function protectedBy(result: ReturnType<typeof ground>) {
            return result.status === 'grounded' ? (result.groundingBasis?.protectedUnchanged ?? null) : result.status;
        }

        /** The refinement's own outcome, and what a later refinement changing `later` reads against its card. */
        function chainOf(
            card: { prompt: string; calls: readonly ProviderCall[] },
            refinement: string,
            calls: readonly ProviderCall[],
            later: { prompt: string; calls: readonly ProviderCall[] }
        ) {
            const first = refine(card, refinement, calls);
            if (first.status !== 'grounded' || first.groundingBasis === undefined) {
                return { refinement, status: first.status, later: null };
            }
            const next = ground(later.prompt, later.calls, first.groundingBasis);
            return {
                refinement,
                status: first.status,
                later: next.status === 'rejected' ? next.rejectionReason : next.status,
            };
        }

        it('asks a protection naming a pending object, one the refinement removes, "it" or "everything"', () => {
            const rows: Array<[string, readonly ProviderCall[]]> = [
                ['turn Vocals down 3 dB, drop the snare gain, keep the snare gain as proposed', [vocalsBy(-3)]],
                ['turn Vocals down 3 dB, drop the snare gain, leave the snare gain as proposed', [vocalsBy(-3)]],
                ['turn Vocals down 3 dB, drop the snare gain, keep the snare as is', [vocalsBy(-3)]],
                ['turn Vocals down 3 dB, drop the snare gain, keep it as proposed', [vocalsBy(-3)]],
                ['turn Vocals down 3 dB, drop the snare gain, keep everything as proposed', [vocalsBy(-3)]],
                ['remove the snare. Keep the snare as proposed.', [vocalsBy(-3)]],
                ['not the snare, keep the snare as is', [vocalsBy(-3)]],
                ['make the vocals 1.5 dB, keep the vocals as proposed', [vocalsBy(-1.5), snareBy(-2)]],
                ['make the vocals 1.5 dB, keep the vocals unchanged', [vocalsBy(-1.5), snareBy(-2)]],
                ['turn Vocals down 1.5 dB and turn Snare down 5 dB, keep Snare as is', [vocalsBy(-1.5), snareBy(-5)]],
                [`${RESTATED}, leaving the Snare alone`, RESTATED_PLAN],
                [`${RESTATED}, leaving the Drum Bus and Snare unchanged`, RESTATED_PLAN],
                [`${RESTATED}, keep the Snare and Bass unchanged`, RESTATED_PLAN],
            ];
            expect(
                rows.map(([refinement, calls]) => ({ refinement, status: refine(P1_CARD, refinement, calls).status }))
            ).toEqual(rows.map(([refinement]) => ({ refinement, status: 'clarify' })));
        });

        it('protects an object off the card kept "as is" or "as proposed" through the chain, as "unchanged" does', () => {
            const rows = [
                'make the vocals 1.5 dB, keep the Bass as is',
                'make the vocals 1.5 dB, keep the Bass as proposed',
                'make the vocals 1.5 dB, leave the Bass as it is',
                'make the vocals 1.5 dB, preserve the Bass as is',
                'make the vocals 1.5 dB, keep the Bass unchanged',
            ];
            const later = { prompt: 'turn Bass up 2 dB', calls: [vocalsBy(-1.5), snareBy(-2), bassBy(2)] };
            expect(
                rows.map((refinement) => chainOf(P1_CARD, refinement, [vocalsBy(-1.5), snareBy(-2)], later))
            ).toEqual(
                rows.map((refinement) => ({
                    refinement,
                    status: 'grounded',
                    later: expect.stringContaining('changes "Bass", which the request chain leaves unchanged'),
                }))
            );
            // A Bass change the same refinement grounds is refused beside it too.
            expect(
                refine(P1_CARD, 'make the vocals 1.5 dB, turn Bass up 2 dB, keep the Bass as is', [
                    vocalsBy(-1.5),
                    snareBy(-2),
                    bassBy(2),
                ])
            ).toMatchObject({
                status: 'rejected',
                rejectionReason: expect.stringContaining('changes "Bass", which the request chain leaves unchanged'),
            });
        });

        it('reads a protection naming several objects off the card as one protection of each, rejoining the splitter cuts', () => {
            const card = {
                prompt: 'turn Vocals down 3 dB and turn Snare down 2 dB, leaving the Drum Bus and Bass unchanged',
                calls: P1_PLAN,
            };
            expect(commandsOf(refine(card, card.prompt, P1_PLAN))).toEqual([
                { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
            ]);
            const rows = [
                `${RESTATED}, leaving the Drum Bus and Bass unchanged`,
                `${RESTATED}, leaving the Drum Bus and the Bass unchanged`,
                `${RESTATED}, leaving the Drum Bus, the Bass unchanged`,
                `${RESTATED}, leaving the Drum Bus, and the Bass unchanged`,
                `${RESTATED}, keep the Drum Bus and Bass unchanged`,
                `${RESTATED}, leave the Drum Bus and Bass alone`,
                `${RESTATED}, the Drum Bus and the Bass as is`,
            ];
            expect(
                rows.map((refinement) => ({
                    refinement,
                    commands: commandsOf(refine(TWO_CUTS_CARD, refinement, RESTATED_PLAN)),
                    protects: protectedBy(refine(TWO_CUTS_CARD, refinement, RESTATED_PLAN)),
                }))
            ).toEqual(
                rows.map((refinement) => ({
                    refinement,
                    commands: RESTATED_COMMANDS,
                    protects: expect.arrayContaining([DRUM_BUS, BASS]),
                }))
            );
            const laterBass = { prompt: 'turn Bass up 2 dB', calls: [...RESTATED_PLAN, bassBy(2)] };
            const laterDrumBus = { prompt: 'turn Drum Bus up 2 dB', calls: [...RESTATED_PLAN, drumBusBy(2)] };
            const refused = (name: string) => expect.stringContaining(`changes "${name}"`);
            expect(chainOf(TWO_CUTS_CARD, rows[0]!, RESTATED_PLAN, laterBass).later).toEqual(refused('Bass'));
            expect(chainOf(TWO_CUTS_CARD, rows[2]!, RESTATED_PLAN, laterDrumBus).later).toEqual(refused('Drum Bus'));
            // Only list separators rejoin: across a full stop the parts are read as clauses of their own.
            expect(
                refine(TWO_CUTS_CARD, `${RESTATED}, leaving the Drum Bus. Bass unchanged`, RESTATED_PLAN).status
            ).toBe('rejected');
            // Beside a removal, "leave … alone" naming several objects asks as one naming one does.
            expect(
                refine(TWO_CUTS_CARD, 'remove the snare, leave the Drum Bus and Bass alone', [vocalsBy(-3)]).status
            ).toBe('clarify');
        });

        it('protects an object off the card in each further closed form', () => {
            const rows = [
                `${RESTATED}, leaving the Bass alone`,
                `${RESTATED}, with the Bass unchanged`,
                `${RESTATED}, the Bass the way it is`,
                `${RESTATED}, leaving the Bass the way it is`,
                `${RESTATED}, the Bass should stay the same`,
            ];
            const later = { prompt: 'turn Bass up 2 dB', calls: [...RESTATED_PLAN, bassBy(2)] };
            expect(rows.map((refinement) => chainOf(TWO_CUTS_CARD, refinement, RESTATED_PLAN, later))).toEqual(
                rows.map((refinement) => ({
                    refinement,
                    status: 'grounded',
                    later: expect.stringContaining('changes "Bass", which the request chain leaves unchanged'),
                }))
            );
            // The gerund beside a removal asks, as "leave … alone" there does.
            for (const refinement of [
                'remove the snare, leaving the Bass alone',
                'leaving the Bass alone, remove the snare',
            ]) {
                expect({ refinement, status: refine(TWO_CUTS_CARD, refinement, [vocalsBy(-3)]).status }).toEqual({
                    refinement,
                    status: 'clarify',
                });
            }
        });

        it('consumes each closed phrase for the rest of the mix, protecting nothing', () => {
            const rows = [
                `${RESTATED}, nothing else should change`,
                `${RESTATED}, no other changes`,
                `${RESTATED} and nothing else`,
                `${RESTATED}, leave the rest alone`,
                `${RESTATED}, leaving everything else alone`,
                `${RESTATED}, keep everything else`,
            ];
            expect(
                rows.map((refinement) => ({
                    refinement,
                    commands: commandsOf(refine(TWO_CUTS_CARD, refinement, RESTATED_PLAN)),
                    protects: protectedBy(refine(TWO_CUTS_CARD, refinement, RESTATED_PLAN)),
                }))
            ).toEqual(rows.map((refinement) => ({ refinement, commands: RESTATED_COMMANDS, protects: [] })));
            // A removal beside the rest of the mix still removes, the rest naming nothing it could narrow.
            expect(commandsOf(refine(TWO_CUTS_CARD, 'remove the snare, leave the rest alone', [vocalsBy(-3)]))).toEqual(
                [{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 }]
            );
            // "keep" with no form after it names no rest of the mix, so it is no protection.
            expect(refine(TWO_CUTS_CARD, `${RESTATED}, keep the Bass`, RESTATED_PLAN).status).not.toBe('grounded');
        });

        it('asks a protection whose object is stated with an operation word or named by several objects', () => {
            const reverbOnPads: ProjectTrack['devices'][number] = { ...reverbDevice, id: 'device-reverb-pads' };
            const context = projectContext([
                ...BASE_TRACKS,
                projectTrack('track-pads', 'Pads', { deviceCount: 1, devices: [reverbOnPads] }),
            ]);
            const rows = [`${RESTATED}, keep the Bass pan as is`, `${RESTATED}, keep the Reverb as is`];
            expect(
                rows.map((refinement) => ({
                    refinement,
                    status: refine(TWO_CUTS_CARD, refinement, RESTATED_PLAN, context).status,
                }))
            ).toEqual(rows.map((refinement) => ({ refinement, status: 'clarify' })));
            // The same form naming one whole object off the card protects it.
            expect(
                protectedBy(refine(TWO_CUTS_CARD, `${RESTATED}, keep the Bass as is`, RESTATED_PLAN, context))
            ).toEqual([BASS]);
        });

        it('consumes each further closed courtesy entry, after any leading connector', () => {
            const rows = [
                `${RESTATED}, that is all`,
                `${RESTATED}, that is it`,
                `${RESTATED}, thank you so much`,
                `${RESTATED}, thanks a bunch`,
                `${RESTATED}, many thanks`,
                `${RESTATED}, much appreciated`,
                `${RESTATED}, appreciate it`,
                `${RESTATED}, no rush`,
                `${RESTATED},\nand thanks so much`,
                `${RESTATED}, ok thanks so much`,
            ];
            expect(
                rows.map((refinement) => ({
                    refinement,
                    commands: commandsOf(refine(TWO_CUTS_CARD, refinement, RESTATED_PLAN)),
                }))
            ).toEqual(rows.map((refinement) => ({ refinement, commands: RESTATED_COMMANDS })));
        });

        it('reads one closing please, thanks or thank you off the end of a protection clause', () => {
            const rows = [
                'turn Vocals down 4 dB and turn Snare down 2 dB, leaving the Drum Bus unchanged please',
                'turn Vocals down 4 dB and turn Snare down 2 dB, leaving the Drum Bus unchanged thanks',
                'turn Vocals down 4 dB and turn Snare down 2 dB, leaving the Drum Bus unchanged thank you',
                'turn Vocals down 4 dB and turn Snare down 2 dB, leave the Drum Bus unchanged please',
                'turn Vocals down 4 dB and turn Snare down 2 dB, leaving the Drum Bus untouched please',
            ];
            const calls = [vocalsBy(-4), snareBy(-2)];
            expect(
                rows.map((refinement) => ({ refinement, commands: commandsOf(refine(P1_CARD, refinement, calls)) }))
            ).toEqual(
                rows.map((refinement) => ({
                    refinement,
                    commands: [
                        { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -4 },
                        { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
                    ],
                }))
            );
            // Off the card, the closed form read without its closing word protects the object it names.
            const later = { prompt: 'turn Bass up 2 dB', calls: [...RESTATED_PLAN, bassBy(2)] };
            expect(chainOf(TWO_CUTS_CARD, `${RESTATED}, keep the Bass unchanged please`, RESTATED_PLAN, later)).toEqual(
                {
                    refinement: `${RESTATED}, keep the Bass unchanged please`,
                    status: 'grounded',
                    later: expect.stringContaining('changes "Bass", which the request chain leaves unchanged'),
                }
            );
            // The whole clause is read first, so an object whose name ends in a closing word keeps its name.
            const context = projectContext([...BASE_TRACKS, projectTrack('track-keys-instead', 'Keys Instead')]);
            expect(
                protectedBy(refine(TWO_CUTS_CARD, `${RESTATED}, no changes to Keys Instead`, RESTATED_PLAN, context))
            ).toEqual([{ id: 'track-keys-instead', name: 'Keys Instead' }]);
            // Naming a pending object, it is still asked; only one closing word is read off.
            for (const refinement of [
                `${RESTATED}, keep the Snare unchanged please`,
                `${RESTATED}, keep the Bass unchanged please thanks`,
            ]) {
                expect({ refinement, status: refine(P1_CARD, refinement, RESTATED_PLAN).status }).toEqual({
                    refinement,
                    status: expect.stringMatching(/^(?:clarify|rejected)$/u),
                });
            }
        });

        it('reads a held state as a protection only after a keep verb or a stay verb', () => {
            const later = { prompt: 'turn Bass up 2 dB', calls: [...RESTATED_PLAN, bassBy(2)] };
            const protectedRows = [
                `${RESTATED}, keep the Bass locked`,
                `${RESTATED}, the Bass stays frozen`,
                `${RESTATED}, leave the Bass as it was`,
            ];
            expect(protectedRows.map((refinement) => chainOf(TWO_CUTS_CARD, refinement, RESTATED_PLAN, later))).toEqual(
                protectedRows.map((refinement) => ({
                    refinement,
                    status: 'grounded',
                    later: expect.stringContaining('changes "Bass", which the request chain leaves unchanged'),
                }))
            );
            // With no stay verb the held state closes nothing, so the clause is no protection.
            const bare = `${RESTATED}, the Bass frozen`;
            expect(chainOf(TWO_CUTS_CARD, bare, RESTATED_PLAN, later)).toEqual(
                expect.not.objectContaining({ later: expect.stringContaining('leaves unchanged') })
            );
        });

        it('reads a bare "s" as seconds directly after a figure the value reading does not read', () => {
            // A full-width figure is no figure this reading binds; the "s" after it still states a unit, so
            // the clause asks what the value should be instead of standing as an unanswered addition.
            expect(refine(P0_CARD, 'make it ２ s', [vocalsBy(-3)]).status).toBe('clarify');
            expect(refine(P0_CARD, 'make it so', [vocalsBy(-3)]).status).toBe('rejected');
        });

        it('never reads a bare "s" as seconds after a word that only holds a figure', () => {
            // "v２" holds a full-width figure the value reading does not bind but is no figure itself, so the
            // "s" after it states no unit and the clause stands as an unanswered addition, as "make it so" does.
            expect(refine(P0_CARD, 'make it v２ s', [vocalsBy(-3)]).status).toBe('rejected');
        });

        it('"preserving" opens a protection like "keeping", so it protects the object off the card it names', () => {
            const refinement = 'make the vocals 1.5 dB, preserving the Bass unchanged';
            const calls = [vocalsBy(-1.5), snareBy(-2)];

            expect(protectedBy(refine(P1_CARD, refinement, calls))).toEqual(expect.arrayContaining([BASS]));
            expect(
                chainOf(P1_CARD, refinement, calls, {
                    prompt: 'turn Bass up 2 dB',
                    calls: [...calls, bassBy(2)],
                })
            ).toEqual({
                refinement,
                status: 'grounded',
                later: expect.stringContaining('changes "Bass", which the request chain leaves unchanged'),
            });
        });
    });

    describe('each rule the removal and protection readers decide by holds an input that reaches it', () => {
        const TWO_CUTS_CARD = { prompt: 'turn Vocals down 3 dB and turn Snare down 2 dB', calls: P1_PLAN };
        const RESTATED = 'turn Vocals down 2 dB and turn Snare down 2 dB';
        const RESTATED_PLAN = [vocalsBy(-2), snareBy(-2)];
        const reverbOnPads: ProjectTrack['devices'][number] = { ...reverbDevice, id: 'device-reverb-pads' };
        const PADS_CONTEXT = projectContext([
            ...BASE_TRACKS,
            projectTrack('track-pads', 'Pads', { deviceCount: 1, devices: [reverbOnPads] }),
        ]);
        const NO_SINGLE_CHANGE = 'which names no single change of the pending proposal';

        function readOf(result: ReturnType<typeof ground>) {
            if (result.status === 'rejected') {
                return { status: result.status, said: result.rejectionReason };
            }
            if (result.status === 'clarify') {
                return { status: result.status, said: result.planningOutcome.questions.join(' ') };
            }
            return {
                status: result.status,
                said: commandsOf(result),
                protects: result.status === 'grounded' ? result.groundingBasis?.protectedUnchanged : null,
            };
        }

        it('a bare object name after a negation or a "leave ... alone" continues no removal', () => {
            for (const refinement of ['leave the snare alone, the vocals', 'not the snare, the vocals']) {
                expect({ refinement, read: readOf(refine(P1_CARD, refinement, [vocalsBy(-3)])) }).toEqual({
                    refinement,
                    read: { status: 'clarify', said: expect.stringContaining('"the vocals" does not restate') },
                });
            }
        });

        it('a clause stating a figure is read as a value, never as a removal, unless it is a negation', () => {
            expect(readOf(refine(P1_CARD, 'leave the snare at 2 dB alone', P1_PLAN))).toEqual({
                status: 'clarify',
                said: expect.stringContaining('"leave" beside 2 dB does not say'),
            });
            expect(readOf(refine(P1_CARD, 'not the snare at 2 dB', [vocalsBy(-3)]))).toEqual({
                status: 'clarify',
                said: expect.stringContaining('"not the snare at 2 dB" says what not to do'),
            });
        });

        it('a "leave ... alone" naming several objects asks before a removal that follows its last object', () => {
            expect(
                readOf(refine(TWO_CUTS_CARD, 'leave the Drum Bus and Bass alone, remove the snare', [vocalsBy(-3)]))
            ).toEqual({ status: 'clarify', said: expect.stringContaining('beside a removal does not say') });
        });

        it('a negation protects only a whole object off the card that one name denotes', () => {
            // A pending object with no pending change of the operation it states.
            expect(readOf(refine(P1_CARD, 'not the snare pan', [vocalsBy(-3)]))).toEqual({
                status: 'rejected',
                said: expect.stringContaining(`"the snare pan", ${NO_SINGLE_CHANGE}`),
            });
            // A name two objects off the card share.
            expect(readOf(refine(TWO_CUTS_CARD, `${RESTATED}, not the Reverb`, RESTATED_PLAN, PADS_CONTEXT))).toEqual({
                status: 'rejected',
                said: expect.stringContaining(`"the reverb", ${NO_SINGLE_CHANGE}`),
            });
        });

        it('refuses a qualified missing pan change even when both pending gains remain', () => {
            expect(readOf(refine(P1_CARD, 'not the snare pan', P1_PLAN))).toEqual({
                status: 'rejected',
                said: expect.stringContaining(`"the snare pan", ${NO_SINGLE_CHANGE}`),
            });
        });

        it('a removal naming a name two pending objects share removes neither', () => {
            const context = projectContext([
                ...BASE_TRACKS,
                projectTrack('track-vox-1', 'Vox'),
                projectTrack('track-vox-2', 'Vox'),
            ]);
            const voxBy = (trackId: string): ProviderCall => ({
                name: 'setTrackGain',
                arguments: { trackId, deltaDb: -3 },
            });
            const card = {
                prompt: 'turn track-vox-1 down 3 dB and turn track-vox-2 down 3 dB',
                calls: [voxBy('track-vox-1'), voxBy('track-vox-2')],
            };
            for (const refinement of ['remove the Vox', 'not the Vox']) {
                expect({ refinement, read: readOf(refine(card, refinement, [], context)) }).toEqual({
                    refinement,
                    read: { status: 'rejected', said: expect.stringContaining(`"the vox", ${NO_SINGLE_CHANGE}`) },
                });
            }
        });

        it('a protection list is read whole or not at all', () => {
            // One part naming nothing leaves the whole list unread, never protecting the parts that resolve.
            expect(
                readOf(
                    refine(
                        TWO_CUTS_CARD,
                        `${RESTATED}, keep the Drum Bus, Bass and Nonexistent unchanged`,
                        RESTATED_PLAN
                    )
                )
            ).toEqual({ status: 'clarify', said: expect.stringContaining('"Nonexistent unchanged" keeps something') });
            // An object whose own name holds "and" is protected whole.
            const rockContext = projectContext([...BASE_TRACKS, projectTrack('track-rock-and-roll', 'Rock and Roll')]);
            expect(
                readOf(refine(TWO_CUTS_CARD, `${RESTATED}, keep Rock and Roll unchanged`, RESTATED_PLAN, rockContext))
            ).toEqual({
                status: 'grounded',
                said: [
                    { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -2 },
                    { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
                ],
                protects: [{ id: 'track-rock-and-roll', name: 'Rock and Roll' }],
            });
        });

        it('rejoins clauses into a list only when their slot names more than one object', () => {
            const listed = `${RESTATED}, keep the Bass, Keys unchanged`;
            expect(readOf(refine(TWO_CUTS_CARD, listed, RESTATED_PLAN)).protects).toEqual(
                expect.arrayContaining([
                    { id: 'track-bass', name: 'Bass' },
                    { id: 'track-keys', name: 'Keys' },
                ])
            );
            // The rejoined slot "the Bass and Keys" names one object of that whole name, which the user
            // never wrote, so the clauses are read apart and never protect it.
            const context = projectContext([...BASE_TRACKS, projectTrack('track-bass-and-keys', 'Bass and Keys')]);
            expect(readOf(refine(TWO_CUTS_CARD, listed, RESTATED_PLAN, context))).toEqual({
                status: 'rejected',
                said: expect.stringContaining('No proposed change answers "keep the Bass"'),
            });
        });

        it('a "leave ... alone" naming one object off the card it cannot protect asks, as every protection form does', () => {
            const rows: Array<[string, ProjectContext]> = [
                [`${RESTATED}, leave the Bass pan alone`, CONTEXT],
                [`${RESTATED}, leave the Reverb alone`, PADS_CONTEXT],
            ];
            expect(
                rows.map(([refinement, context]) => ({
                    refinement,
                    status: refine(TWO_CUTS_CARD, refinement, RESTATED_PLAN, context).status,
                }))
            ).toEqual(rows.map(([refinement]) => ({ refinement, status: 'clarify' })));
        });

        it('consumes a clause that is exactly "instead" as filler', () => {
            expect(readOf(refine(P0_CARD, 'make it 1.5 dB, instead', [vocalsBy(-1.5)]))).toEqual({
                status: 'grounded',
                said: [{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 }],
                protects: [],
            });
        });
    });

    describe('an added call grounds by its own clause, and an unread operation or mark asks', () => {
        const toggle = (name: string, trackId: string, argument: string, value: boolean): ProviderCall => ({
            name,
            arguments: { trackId, [argument]: value },
        });
        const trackBy = (trackId: string, deltaDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId, deltaDb },
        });
        const bassBy = (deltaDb: number) => trackBy('track-bass', deltaDb);
        const keysBy = (deltaDb: number) => trackBy('track-keys', deltaDb);
        const mute = (trackId: string, muted: boolean) => toggle('muteTrack', trackId, 'muted', muted);
        const arm = (trackId: string, armed: boolean) => toggle('armTrack', trackId, 'armed', armed);
        const vocalsGain: ProviderCall = { name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.7 } };
        const ROOM_CONTEXT = projectContext([...BASE_TRACKS, projectTrack('track-room-mic', 'Room Mic')]);
        const ROOM_CARD = {
            prompt: 'mute Room Mic and arm Room Mic, leaving the Drum Bus unchanged',
            calls: [mute('track-room-mic', true), arm('track-room-mic', true)],
        };
        const GAIN_MUTE_ARM_CARD = {
            prompt: 'set Vocals gain to 70%, mute Bass and arm Bass',
            calls: [vocalsGain, mute('track-bass', true), arm('track-bass', true)],
        };
        const TWO_MUTES_CARD = {
            prompt: 'mute Bass and mute Keys',
            calls: [mute('track-bass', true), mute('track-keys', true)],
        };
        const SNARE_BASS_CARD = {
            prompt: 'turn Snare down 1 dB and turn Bass down 2 dB',
            calls: [snareBy(-1), bassBy(-2)],
        };
        const UP_CARD = { prompt: 'turn Vocals up 3 dB', calls: [vocalsBy(3)] };

        function outcomeOf(result: ReturnType<typeof ground>) {
            if (result.status === 'rejected') {
                return { status: result.status, said: result.rejectionReason };
            }
            if (result.status === 'clarify') {
                return { status: result.status, said: result.planningOutcome.questions.join(' ') };
            }
            return { status: result.status, said: commandsOf(result) };
        }

        it('grounds a new call of a pending type by the addition clause it answers, beside the changed and kept ones', () => {
            const replaced = 'turn Vocals down 1.5 dB and turn Bass down 1 dB';

            expect(outcomeOf(refine(P1_CARD, replaced, [vocalsBy(-1.5), snareBy(-2), bassBy(-1)]))).toEqual({
                status: 'grounded',
                said: [
                    { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
                    { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
                    { type: 'setTrackGain', trackId: 'track-bass', deltaDb: -1 },
                ],
            });
            expect(
                outcomeOf(
                    refine(TWO_MUTES_CARD, 'unmute Keys and mute Vocals', [
                        mute('track-bass', true),
                        mute('track-keys', false),
                        mute('track-vocals', true),
                    ])
                )
            ).toEqual({
                status: 'grounded',
                said: [
                    { type: 'muteTrack', trackId: 'track-bass' },
                    { type: 'muteTrack', trackId: 'track-keys' },
                    { type: 'muteTrack', trackId: 'track-vocals' },
                ],
            });
            expect(
                outcomeOf(
                    refine(SNARE_BASS_CARD, 'turn Bass down 1 dB and turn Vocals down 1.5 dB', [
                        snareBy(-1),
                        bassBy(-1),
                        vocalsBy(-1.5),
                    ])
                )
            ).toEqual({
                status: 'grounded',
                said: [
                    { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -1 },
                    { type: 'setTrackGain', trackId: 'track-bass', deltaDb: -1 },
                    { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
                ],
            });
        });

        it('still refuses a dropped pending change, and a new call no addition clause answers', () => {
            const replaced = 'turn Vocals down 1.5 dB and turn Bass down 1 dB';

            expect(outcomeOf(refine(P1_CARD, replaced, [vocalsBy(-1.5), bassBy(-1)]))).toEqual({
                status: 'rejected',
                said: expect.stringContaining('omits a pending setTrackGain on Snare'),
            });
            const keysMute = mute('track-keys', true);
            expect(outcomeOf(refine(P1_CARD, replaced, [vocalsBy(-1.5), snareBy(-2), bassBy(-1), keysMute]))).toEqual({
                status: 'rejected',
                said: expect.stringContaining('adds a muteTrack change no clause of the refinement asks for'),
            });
            expect(outcomeOf(refine(P1_CARD, replaced, [vocalsBy(-1.5), snareBy(-2), keysMute]))).toEqual({
                status: 'rejected',
                said: expect.stringContaining('adds a muteTrack change no clause of the refinement asks for'),
            });
            // A new call of the type an addition clause asks for still grounds only on the object it names.
            for (const calls of [
                [vocalsBy(-1.5), snareBy(-2), bassBy(-1), keysBy(-1)],
                [vocalsBy(-1.5), snareBy(-2), keysBy(-1)],
            ]) {
                expect({ calls, read: outcomeOf(refine(P1_CARD, replaced, calls)) }).toEqual({
                    calls,
                    read: {
                        status: 'rejected',
                        said: expect.stringContaining('Provider action rejected: setTrackGain'),
                    },
                });
            }
            // The clause it answers still grounds its value: a Bass cut of another size is refused.
            expect(refine(P1_CARD, replaced, [vocalsBy(-1.5), snareBy(-2), bassBy(-4)]).status).toBe('rejected');
            expect(
                refine(TWO_MUTES_CARD, 'unmute Keys and mute Vocals', [
                    mute('track-bass', true),
                    mute('track-keys', false),
                    mute('track-vocals', false),
                ]).status
            ).toBe('rejected');
        });

        it('asks a negation naming nothing that states a pending operation word or its -ing or -ed form', () => {
            const rows: Array<
                [{ prompt: string; calls: readonly ProviderCall[] }, string, ProviderCall[][], ProjectContext]
            > = [
                [
                    ROOM_CARD,
                    "mute Room Mic, don't arm",
                    [[mute('track-room-mic', true), arm('track-room-mic', true)], [mute('track-room-mic', true)]],
                    ROOM_CONTEXT,
                ],
                ...[
                    "arm Bass, but don't mute",
                    "arm Bass, don't mute it",
                    'arm Bass without muting',
                    'arm Bass without mute',
                    "don't mute",
                    'do not mute',
                    'never mute',
                    'cannot mute',
                    'not muted',
                    "don't arm",
                    'not armed',
                ].map(
                    (
                        refinement
                    ): [
                        { prompt: string; calls: readonly ProviderCall[] },
                        string,
                        ProviderCall[][],
                        ProjectContext,
                    ] => [
                        GAIN_MUTE_ARM_CARD,
                        refinement,
                        [
                            [...GAIN_MUTE_ARM_CARD.calls],
                            [vocalsGain, arm('track-bass', true)],
                            [vocalsGain, mute('track-bass', true)],
                        ],
                        CONTEXT,
                    ]
                ),
            ];
            for (const [card, refinement, callSets, context] of rows) {
                for (const calls of callSets) {
                    expect({ refinement, calls, read: outcomeOf(refine(card, refinement, calls, context)) }).toEqual({
                        refinement,
                        calls,
                        read: { status: 'clarify', said: expect.stringContaining('says what not to do') },
                    });
                }
            }
            // A negation stating no pending operation is still left alone where the contract leaves it.
            for (const refinement of ['not too loud', 'without changing anything else']) {
                expect({
                    refinement,
                    read: outcomeOf(refine(GAIN_MUTE_ARM_CARD, refinement, [...GAIN_MUTE_ARM_CARD.calls])),
                }).toEqual({
                    refinement,
                    read: {
                        status: 'grounded',
                        said: [
                            { type: 'setTrackGain', trackId: 'track-vocals', gain: 0.7 },
                            { type: 'muteTrack', trackId: 'track-bass' },
                            { type: 'armTrack', trackId: 'track-bass' },
                        ],
                    },
                });
            }
        });

        it('asks a "not" naming an object right after a protection or rest-of-mix clause, as an "except" there', () => {
            const refinements = [
                'make the vocals 1.5 dB, keep everything else unchanged, not the snare',
                'make the vocals 1.5 dB, leaving the Drum Bus unchanged, not the snare',
                'make the vocals 1.5 dB, the rest as is, not the snare',
                'make the vocals 1.5 dB, nothing else should change, not the snare',
                'make the vocals 1.5 dB, keep everything else, not the snare',
                'make the vocals 1.5 dB, keep everything else unchanged but not the snare',
            ];
            for (const refinement of refinements) {
                for (const calls of [[vocalsBy(-1.5)], [vocalsBy(-1.5), snareBy(-2)]]) {
                    expect({ refinement, calls, read: outcomeOf(refine(P1_CARD, refinement, calls)) }).toEqual({
                        refinement,
                        calls,
                        read: {
                            status: 'clarify',
                            said: expect.stringContaining('after a protection does not say whether'),
                        },
                    });
                }
            }
            // A "not" after a value clause still removes the change it names.
            expect(outcomeOf(refine(P1_CARD, 'make the vocals 1.5 dB, not the snare', [vocalsBy(-1.5)]))).toEqual({
                status: 'grounded',
                said: [{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 }],
            });
        });

        it('asks a restriction on a clause taking an action no pending command takes on the object it names', () => {
            const keysMute = mute('track-keys', true);
            const keysCut = keysBy(-3);
            const keysPan: ProviderCall = { name: 'setTrackPan', arguments: { trackId: 'track-keys', pan: -20 } };
            const keysArm = arm('track-keys', true);
            const rows: Array<[string, ProviderCall]> = [
                ...[
                    'mute Keys instead',
                    'mute Keys only',
                    'mute just Keys',
                    'mute Keys alone',
                    'mute Keys exclusively',
                    'mute Keys solely',
                    'mute Keys rather',
                    'mute Keys in place of that',
                    'mute Keys, instead',
                    'mute Keys merely',
                    'mute Keys simply',
                    'mute Keys strictly',
                    'mute Keys purely',
                    'mute Keys and nothing else',
                ].map((refinement): [string, ProviderCall] => [refinement, keysMute]),
                ['turn Keys down 3 dB only', keysCut],
                ['turn Keys down 3 dB instead', keysCut],
                ['pan Keys 20% left instead', keysPan],
                ['arm Keys only', keysArm],
            ];
            for (const [refinement, added] of rows) {
                for (const calls of [[reverbMix(40), added], [added]]) {
                    expect({ refinement, calls, read: outcomeOf(refine(PD_CARD, refinement, calls)) }).toEqual({
                        refinement,
                        calls,
                        read: {
                            status: 'clarify',
                            said: expect.stringContaining('adds a change and says it replaces or restricts'),
                        },
                    });
                }
            }
            // A restriction word before the verb leaves the action unread, so the clause is asked as a
            // restatement of the pending change on Keys instead.
            for (const refinement of ['simply mute Keys', 'strictly mute Keys', 'purely mute Keys']) {
                expect({ refinement, status: refine(PD_CARD, refinement, [reverbMix(40), keysMute]).status }).toEqual({
                    refinement,
                    status: 'clarify',
                });
            }
            // The added words restrict an addition naming no pending object too.
            const KEYS_MUTE_CARD = { prompt: 'mute Keys', calls: [keysMute] };
            for (const refinement of [
                'mute Bass merely',
                'simply mute Bass',
                'strictly mute Bass',
                'purely mute Bass',
                'mute Bass and nothing else',
            ]) {
                expect({
                    refinement,
                    status: refine(KEYS_MUTE_CARD, refinement, [mute('track-bass', true), keysMute]).status,
                }).toEqual({ refinement, status: 'clarify' });
            }
            // A plain addition on the owner track of a pending parameter still adds beside it.
            expect(outcomeOf(refine(PD_CARD, 'mute Keys', [reverbMix(40), keysMute]))).toEqual({
                status: 'grounded',
                said: [
                    { type: 'setDeviceParameter', deviceId: 'device-reverb', paramId: 'mix', value: 40 },
                    { type: 'muteTrack', trackId: 'track-keys' },
                ],
            });
        });

        it('asks a value clause holding any symbol its vocabulary does not read, anywhere outside object names', () => {
            const rows: Array<[{ prompt: string; calls: readonly ProviderCall[] }, string]> = [
                ...['↑', '↓', '▲', '▼', '🔊', '🔼', '🔽', '⬆', '+', ':(', '😀'].map(
                    (mark): [{ prompt: string; calls: readonly ProviderCall[] }, string] => [
                        P0_CARD,
                        mark === '+' ? 'make it 2 dB+' : `make it 2 dB ${mark}`,
                    ]
                ),
                ...['↓', '▼', '🔽', '⬇', '🔇', '-'].map(
                    (mark): [{ prompt: string; calls: readonly ProviderCall[] }, string] => [
                        UP_CARD,
                        `make it 2 dB ${mark}`,
                    ]
                ),
            ];
            for (const [card, refinement] of rows) {
                for (const calls of [[vocalsBy(-2)], [vocalsBy(2)]]) {
                    expect({ refinement, calls, read: outcomeOf(refine(card, refinement, calls)) }).toEqual({
                        refinement,
                        calls,
                        read: { status: 'clarify', said: expect.stringContaining('Restate the value without it') },
                    });
                }
            }
            // The decimal mark, the percent sign and a read sign still bind.
            expect(outcomeOf(refine(P0_CARD, 'make it 1.5 dB', [vocalsBy(-1.5)])).status).toBe('grounded');
            expect(outcomeOf(refine(UP_CARD, 'by -1.5 dB', [vocalsBy(-1.5)])).status).toBe('grounded');
            expect(outcomeOf(refine(PD_CARD, 'make it 50%', [reverbMix(50)])).status).toBe('grounded');
        });
    });

    describe('an addition is answered by its own action, beside no rest phrase, and any unread mark asks', () => {
        type Card = { prompt: string; calls: readonly ProviderCall[] };
        const toggle = (name: string, trackId: string, argument: string, value: boolean): ProviderCall => ({
            name,
            arguments: { trackId, [argument]: value },
        });
        const mute = (trackId: string, muted = true) => toggle('muteTrack', trackId, 'muted', muted);
        const solo = (trackId: string) => toggle('soloTrack', trackId, 'soloed', true);
        const arm = (trackId: string) => toggle('armTrack', trackId, 'armed', true);
        const bassBy = (deltaDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId: 'track-bass', deltaDb },
        });
        const bassPan = (pan: number): ProviderCall => ({
            name: 'setTrackPan',
            arguments: { trackId: 'track-bass', pan },
        });
        const bassMute = mute('track-bass');
        const MUTE_ARM_CARD: Card = { prompt: 'mute Bass and arm Keys', calls: [bassMute, arm('track-keys')] };

        function outcomeOf(result: ReturnType<typeof ground>) {
            if (result.status === 'rejected') {
                return { status: result.status, said: result.rejectionReason };
            }
            if (result.status === 'clarify') {
                return { status: result.status, said: result.planningOutcome.questions.join(' ') };
            }
            return { status: result.status, said: commandsOf(result) };
        }

        function expectOutcome(card: Card, refinement: string, calls: readonly ProviderCall[], read: unknown) {
            expect({ refinement, calls, read: outcomeOf(refine(card, refinement, calls)) }).toEqual({
                refinement,
                calls,
                read,
            });
        }

        const restricted = {
            status: 'clarify',
            said: expect.stringContaining('adds a change and says it replaces or restricts'),
        };

        it('asks an addition beside any rest-of-mix phrase, which may mean only the addition stays', () => {
            for (const refinement of [
                'mute Bass, nothing else',
                'mute Bass and nothing else',
                'mute Bass, no other changes',
                'mute Bass, nothing else should change',
                'mute Bass, keep everything else unchanged',
                'mute Bass, the rest as is',
                'keep everything else, mute Bass',
            ]) {
                for (const calls of [[vocalsBy(-3), bassMute], [bassMute]]) {
                    expectOutcome(P0_CARD, refinement, calls, restricted);
                }
            }
        });

        it('asks an addition stating that it stands alone or in place of the pending changes', () => {
            for (const refinement of [
                'mute Bass on its own',
                'mute Bass by itself',
                'mute Bass in its place',
                'mute Bass as a replacement',
                'mute Bass to replace them',
                'mute Bass from scratch',
            ]) {
                for (const calls of [[vocalsBy(-3), snareBy(-2), bassMute], [bassMute]]) {
                    expectOutcome(P1_CARD, refinement, calls, restricted);
                }
            }
        });

        it('keeps a rest phrase beside only restatements, value clauses and removals as it reads today', () => {
            expectOutcome(P1_CARD, 'make the vocals 1.5 dB, nothing else', [vocalsBy(-1.5), snareBy(-2)], {
                status: 'grounded',
                said: [
                    { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5 },
                    { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
                ],
            });
            expectOutcome(P1_CARD, 'not the snare, nothing else should change', [vocalsBy(-3)], {
                status: 'grounded',
                said: [{ type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 }],
            });
            expectOutcome(P1_CARD, 'turn Vocals down, keep everything else unchanged', P1_PLAN, {
                status: 'grounded',
                said: [
                    { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                    { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
                ],
            });
        });

        it('answers a clause stating an action only by a call of that action on an object it names', () => {
            const rows: Array<[string, ProviderCall[], string]> = [
                ['turn Bass down 1 dB and mute Bass', [vocalsBy(-3), bassBy(-1)], 'mute Bass'],
                ['make it 3 dB, mute Bass and solo Bass', [vocalsBy(-3), solo('track-bass')], 'mute Bass'],
                ['make it 3 dB, mute Bass, arm Bass, solo Bass', [vocalsBy(-3), bassMute], 'arm Bass'],
                ['make it 3 dB, pan Bass 20% left, mute Bass', [vocalsBy(-3), bassMute], 'pan Bass 20% left'],
            ];
            for (const [refinement, calls, unanswered] of rows) {
                expectOutcome(P0_CARD, refinement, calls, {
                    status: 'rejected',
                    said: expect.stringContaining(`No proposed change answers "${unanswered}"`),
                });
            }
            const answered: Array<[string, ProviderCall[]]> = [
                ['turn Bass down 1 dB and mute Bass', [vocalsBy(-3), bassBy(-1), bassMute]],
                ['make it 3 dB, mute Bass and solo Bass', [vocalsBy(-3), bassMute, solo('track-bass')]],
                [
                    'make it 3 dB, mute Bass, arm Bass, solo Bass',
                    [vocalsBy(-3), bassMute, arm('track-bass'), solo('track-bass')],
                ],
                ['make it 3 dB, pan Bass 20% left, mute Bass', [vocalsBy(-3), bassPan(-20), bassMute]],
            ];
            for (const [refinement, calls] of answered) {
                expect({ refinement, status: refine(P0_CARD, refinement, calls).status }).toEqual({
                    refinement,
                    status: 'grounded',
                });
            }
        });

        it('grounds one call answering two addition clauses in the text of both', () => {
            // "Bass please" states no action, so the Bass mute answers it by the object it names, and
            // grounds only in the clause beside it that states the mute.
            expectOutcome(P0_CARD, 'Bass please, mute Bass', [vocalsBy(-3), bassMute], {
                status: 'grounded',
                said: [
                    { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                    { type: 'muteTrack', trackId: 'track-bass' },
                ],
            });
        });

        it('reports a refused call of a group answering one clause by its index in the batch', () => {
            for (const calls of [
                [vocalsBy(-3), bassMute, bassMute],
                [vocalsBy(-3), bassMute, mute('track-bass', false)],
            ]) {
                const result = bridgeGroundedLlmToolCalls({
                    calls,
                    context: CONTEXT,
                    prompt: 'mute Bass',
                    refinementBasis: cardBasis(P0, P0_PLAN),
                });

                expect({ calls, indexes: result.rejections.map((groupRejection) => groupRejection.index) }).toEqual({
                    calls,
                    indexes: expect.arrayContaining([2]),
                });
                expect(result.rejections.every((groupRejection) => groupRejection.index > 0)).toBe(true);
            }
        });

        it('asks a clause of any kind holding a mark the grammar does not read', () => {
            const rows: Array<[Card, string, readonly ProviderCall[]]> = [
                ...['↑', '🔇', '❌', '🚫'].map((mark): [Card, string, readonly ProviderCall[]] => [
                    P0_CARD,
                    `turn Vocals down ${mark}`,
                    [vocalsBy(-3)],
                ]),
                [P0_CARD, 'turn Vocals down 1.5 dB! thanks', [vocalsBy(-1.5)]],
                [P0_CARD, 'turn Vocals down 1.5 dB? thanks', [vocalsBy(-1.5)]],
                ...['mute Bass ❌', 'mute Bass 🚫', 'mute Bass ✗', 'mute Bass and arm Keys 🚫'].map(
                    (refinement): [Card, string, readonly ProviderCall[]] => [
                        MUTE_ARM_CARD,
                        refinement,
                        MUTE_ARM_CARD.calls,
                    ]
                ),
                [MUTE_ARM_CARD, 'unmute Bass 🔊', [mute('track-bass', false), arm('track-keys')]],
                [P1_CARD, 'remove the snare 🚫', [vocalsBy(-3)]],
                [P1_CARD, 'not the snare ❌', [vocalsBy(-3)]],
                [P1_CARD, 'make the vocals 1.5 dB, leaving the Drum Bus unchanged ✓', [vocalsBy(-1.5), snareBy(-2)]],
                [P0_CARD, 'mute Bass 🚫', [vocalsBy(-3), bassMute]],
                [P0_CARD, 'turn Vocals down 1.5 dB, thanks 🙏', [vocalsBy(-1.5)]],
            ];
            for (const [card, refinement, calls] of rows) {
                expectOutcome(card, refinement, calls, {
                    status: 'clarify',
                    said: expect.stringMatching(/^What does ".+" .*mean\? Restate/u),
                });
            }
            // A full stop the splitter cuts at, a decimal mark, a percent sign, a read sign and an
            // apostrophe inside a word still read.
            for (const [card, refinement, calls] of [
                [P0_CARD, 'turn Vocals down 1.5 dB.', [vocalsBy(-1.5)]],
                [P0_CARD, 'turn Vocals down 1.5 dB!', [vocalsBy(-1.5)]],
                [P0_CARD, 'turn Vocals down 1.5 dB?!', [vocalsBy(-1.5)]],
                [P0_CARD, 'make it 1.5 dB.', [vocalsBy(-1.5)]],
                [P0_CARD, 'turn Vocals down 1.5 dB. Thanks.', [vocalsBy(-1.5)]],
                [P0_CARD, 'turn it by – 1.5 dB', [vocalsBy(-1.5)]],
                [PD_CARD, 'make it 50 %', [reverbMix(50)]],
                [MUTE_ARM_CARD, "mute Bass and arm Keys, that's all", MUTE_ARM_CARD.calls],
            ] as Array<[Card, string, readonly ProviderCall[]]>) {
                expect({ refinement, status: refine(card, refinement, calls).status }).toEqual({
                    refinement,
                    status: 'grounded',
                });
            }
        });

        it('asks a negation naming nothing that states the pending operation in any of its forms', () => {
            const SOLO_CARD: Card = { prompt: 'solo Bass', calls: [solo('track-bass')] };
            const ARM_CARD: Card = { prompt: 'arm Bass', calls: [arm('track-bass')] };
            const PAN_BASS_CARD: Card = { prompt: 'pan Bass 20% left', calls: [bassPan(-20)] };
            const rows: Array<[Card, string]> = [
                [SOLO_CARD, 'not soloed'],
                [SOLO_CARD, 'without soloing'],
                [ARM_CARD, 'without arming'],
                [PAN_BASS_CARD, 'not panned'],
                [PAN_BASS_CARD, 'without panning'],
                [P0_CARD, 'not the level'],
                [P0_CARD, "don't touch the level"],
            ];
            for (const [card, refinement] of rows) {
                expectOutcome(card, refinement, card.calls, {
                    status: 'clarify',
                    said: expect.stringContaining('says what not to do'),
                });
            }
        });

        it('reads a clause by the pending commands it names, kept or removed, before reading it as an addition', () => {
            // Naming nothing, an action no pending command takes adds nothing the restriction words ask.
            expectOutcome(P0_CARD, 'mute it instead', [vocalsBy(-3)], {
                status: 'rejected',
                said: expect.stringContaining('No proposed change answers "mute it instead"'),
            });
            // Naming a removed pending change, it is read against that removal, never as an addition.
            expectOutcome(
                P1_CARD,
                'remove the Snare, and turn the Snare down 2 dB instead',
                [vocalsBy(-3), snareBy(-2)],
                {
                    status: 'rejected',
                    said: expect.stringContaining('can only mean a pending change the refinement removes'),
                }
            );
        });

        it('carries a pending command sharing its type and target with another only by a call of its exact payload', () => {
            const LANE_CONTEXT: ProjectContext = {
                ...CONTEXT,
                automationLanes: [
                    {
                        id: 'lane-vocal-gain',
                        trackId: 'track-vocals',
                        parameterId: 'gain',
                        name: 'Gain',
                        enabled: true,
                        minValue: 0,
                        maxValue: 1,
                        points: [],
                    },
                ],
            };
            const point = (beat: number, value: number): ProviderCall => ({
                name: 'addAutomationPoint',
                arguments: { laneId: 'lane-vocal-gain', beat, value },
            });
            const first = 'add automation point to Gain on Vocals at beat 8 with value 0.5';
            const POINTS_CARD: Card = {
                prompt: `${first} and add automation point to Gain on Vocals at beat 12 with value 0.25`,
                calls: [point(8, 0.5), point(12, 0.25)],
            };
            for (const [refinement, calls] of [
                [first, [point(8, 0.5)]],
                ['add automation point to Gain on Vocals at beat 8 with value 0.6', [point(8, 0.6)]],
            ] as Array<[string, ProviderCall[]]>) {
                expect({ refinement, read: outcomeOf(refine(POINTS_CARD, refinement, calls, LANE_CONTEXT)) }).toEqual({
                    refinement,
                    read: { status: 'rejected', said: expect.stringContaining('omits a pending addAutomationPoint') },
                });
            }
            expect(refine(POINTS_CARD, POINTS_CARD.prompt, [...POINTS_CARD.calls], LANE_CONTEXT).status).toBe(
                'grounded'
            );
        });

        it('asks a negation naming nothing beside a changed pending value before refusing a dropped one', () => {
            expectOutcome(P1_CARD, 'turn Vocals down 4 dB, not too loud', [vocalsBy(-4)], {
                status: 'clarify',
                said: expect.stringContaining('does not say what the value should be'),
            });
        });
    });

    describe('each rule the value and clause readers decide by holds an input that reaches it', () => {
        const AT_CARD = {
            prompt: 'put Vocals at -6 dB',
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -6 } }],
        };
        const vocalsPan: ProviderCall = { name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan: -20 } };

        function outcomeOf(result: ReturnType<typeof ground>) {
            if (result.status === 'rejected') {
                return { status: result.status, said: result.rejectionReason };
            }
            if (result.status === 'clarify') {
                return { status: result.status, said: result.planningOutcome.questions.join(' ') };
            }
            return { status: result.status, said: commandsOf(result) };
        }

        it('a figure with no unit against a pending dB change asks whether it is in dB', () => {
            for (const calls of [[vocalsBy(-2)], [vocalsBy(2)]]) {
                expect(outcomeOf(refine(P0_CARD, 'make the vocals 2', calls))).toEqual({
                    status: 'clarify',
                    said: 'The pending change is stated in dB. Should 2 be in dB?',
                });
            }
        });

        it('a move stating no direction against a pending level with none to keep asks which way it goes', () => {
            for (const calls of [
                [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -8 } }],
                [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gainDb: -4 } }],
            ]) {
                expect(outcomeOf(refine(AT_CARD, 'turn it by 2 dB', calls))).toEqual({
                    status: 'clarify',
                    said: 'Should the change of 2 dB go up or down?',
                });
            }
            const ZERO_CARD = { prompt: 'turn Vocals down 0 dB', calls: [vocalsBy(0)] };
            for (const calls of [[vocalsBy(-2)], [vocalsBy(2)]]) {
                expect(outcomeOf(refine(ZERO_CARD, 'turn it by 2 dB', calls))).toEqual({
                    status: 'clarify',
                    said: 'Should the change of 2 dB go up or down?',
                });
            }
        });

        it('a figure clause naming a pending object with no pending command of its action is an addition', () => {
            expect(outcomeOf(refine(P0_CARD, 'pan Vocals 20% left', [vocalsBy(-3), vocalsPan]))).toEqual({
                status: 'grounded',
                said: [
                    { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                    { type: 'setTrackPan', trackId: 'track-vocals', pan: -20 },
                ],
            });
            expect(outcomeOf(refine(P0_CARD, 'pan Vocals 20% left', [vocalsBy(-3)]))).toEqual({
                status: 'rejected',
                said: expect.stringContaining('No proposed change answers "pan Vocals 20% left"'),
            });
        });

        it('a restatement in the pending action words beside a value clause binds that value once', () => {
            // "Turn the vocals down" states a direction, so a figure for the Vocals in a second clause asks.
            expect(outcomeOf(refine(P0_CARD, 'turn the vocals down, make the vocals 2 dB', [vocalsBy(-2)]))).toEqual({
                status: 'clarify',
                said: expect.stringContaining('states the value of one pending change in more than one clause'),
            });
            // A restatement stating no value, figure, direction, side, unit or toggle, binds nothing, so the
            // value clause beside it states the value alone.
            expect(outcomeOf(refine(PD_CARD, 'set the Reverb mix, make it 50%', [reverbMix(50)]))).toEqual({
                status: 'grounded',
                said: [{ type: 'setDeviceParameter', deviceId: 'device-reverb', paramId: 'mix', value: 50 }],
            });
        });

        it('a refinement stating both "less" and "more" on its own asks which', () => {
            expect(outcomeOf(refine(P1_CARD, 'make the vocals 2 dB, less, more', [vocalsBy(-2), snareBy(-2)]))).toEqual(
                {
                    status: 'clarify',
                    said: 'Less or more?',
                }
            );
        });

        it('a negation naming nothing beside a plain restatement is left alone on the inherited route', () => {
            expect(outcomeOf(refine(P1_CARD, 'turn Vocals down, not too loud', P1_PLAN))).toEqual({
                status: 'grounded',
                said: [
                    { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3 },
                    { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2 },
                ],
            });
        });
    });

    describe('row 20: without a basis', () => {
        it('grounds byte-identically to a call that names no refinement basis', () => {
            const requests: Array<[string, readonly ProviderCall[]]> = [
                [P0, P0_PLAN],
                [P1, P1_PLAN],
                ['less, make it 1.5 dB', [vocalsBy(-1.5)]],
                ['not the snare', [vocalsBy(-3)]],
                [PD, PD_PLAN],
            ];
            for (const [prompt, calls] of requests) {
                const withoutKey = bridgeGroundedLlmToolCalls({ calls, context: CONTEXT, prompt });
                const withUndefined = bridgeGroundedLlmToolCalls({
                    calls,
                    context: CONTEXT,
                    prompt,
                    refinementBasis: undefined,
                });

                expect(JSON.stringify(withUndefined)).toBe(JSON.stringify(withoutKey));
                expect(withoutKey).not.toHaveProperty('refinement');
                expect(withoutKey).not.toHaveProperty('clarification');
            }
        });

        it('refuses a terse refinement exactly as an unrelated request', () => {
            expect(ground('less, make it 1.5 dB', [vocalsBy(-1.5)]).status).toBe('rejected');
        });
    });
});

const runtimeMocks = vi.hoisted(() => ({
    generateWebLlmCompletion: vi.fn(),
    getAllSidechainRoutes: vi.fn(() => []),
    resolveToasterPadBinding: vi.fn(() => null),
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

const providerScriptState = { phase: 'intake' as 'intake' | 'discover' | 'propose', planningRun: 0 };

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({ getBackendChain: () => ['webllm'] }));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({ resolveBackend: () => 'webllm' }));

vi.mock('../../repositories/webLlm/generateWebLlmCompletion', () => ({
    generateWebLlmCompletion: runtimeMocks.generateWebLlmCompletion,
}));

vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({ isWebLlmLoaded: () => true }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    resolveToasterPadBinding: runtimeMocks.resolveToasterPadBinding,
    setTrackGain: runtimeMocks.setTrackGain,
    setTrackMute: runtimeMocks.setTrackMute,
    setTrackPan: runtimeMocks.setTrackPan,
    setTrackSoloGate: runtimeMocks.setTrackSoloGate,
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: runtimeMocks.getAllSidechainRoutes,
}));

function storeTrack(id: string, name: string): Track {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 72,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: '',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

type ProposalScript = {
    calls: readonly ProviderCall[];
    compiled?: boolean;
    refines?: () => string;
    beforeProposal?: () => void;
    /** What the provider's plan says its batch leaves unchanged; a first card restates its request's protections. */
    protectedTargetIds?: readonly string[];
    /** The capabilities the plan names, when they are not every call's action. */
    capabilityIds?: readonly string[];
};

function asCommandBatchProposal(script: ProposalScript): ProviderCall {
    const { calls } = script;
    const refines = script.refines?.();
    const proposal: ProviderCall = {
        name: 'command.batch.propose',
        arguments: {
            commands: calls.map((call) => ({ name: call.name, arguments: call.arguments })),
            plan: {
                semantic: { classification: 'simple', uncertainty: [] },
                objective: 'Apply the requested level changes.',
                constraints: [],
                scope: {
                    targetIds: [
                        ...new Set(
                            calls.flatMap((call) =>
                                typeof call.arguments.trackId === 'string' ? [call.arguments.trackId] : []
                            )
                        ),
                    ],
                    targetRanges: [],
                    protectedTargetIds: Array.from(script.protectedTargetIds ?? []),
                    protectedRanges: [],
                },
                capabilityIds: Array.from(script.capabilityIds ?? new Set(calls.map((call) => call.name))),
                assetIds: [],
                alternatives: [],
                validationStrategy: ['Validate exact track identities and values.'],
                stoppingConditions: ['Stop if any target precondition fails.'],
            },
        },
    };
    if (refines !== undefined) {
        proposal.arguments.refines = refines;
    }
    if (script.compiled) {
        delete proposal.arguments.commands;
        proposal.arguments.list = {
            schemaVersion: 1,
            items: calls.map((call, index) => {
                const { trackId, ...args } = call.arguments;
                if (typeof trackId !== 'string') {
                    throw new TypeError('Expected a track-scoped compiled fixture.');
                }
                const name = trackStore.value?.tracks.find((track) => track.id === trackId)?.name;
                if (name === undefined) {
                    throw new Error(`Expected the fixture track ${trackId}.`);
                }
                return {
                    id: `compiled-${String(index)}`,
                    name: call.name,
                    arguments: args,
                    selector: {
                        targetArgument: 'trackId',
                        entity: 'track',
                        where: { name },
                        quantity: { unit: 'targets', exactly: 1 },
                    },
                };
            }),
        };
    }
    return proposal;
}

/** Admit, discover and propose on every attempt; later attempts repeat the last script. */
function scriptProvider(scripts: readonly ProposalScript[]): void {
    providerScriptState.phase = 'intake';
    providerScriptState.planningRun = 0;
    runtimeMocks.generateWebLlmCompletion.mockImplementation((systemPrompt: string, userMessage: string) => {
        if (providerScriptState.phase === 'intake') {
            providerScriptState.phase = 'discover';
            return Promise.resolve(JSON.stringify(literalMetricIntakeTurn(userMessage, systemPrompt)));
        }
        const script = scripts[Math.min(providerScriptState.planningRun, scripts.length - 1)];
        if (script === undefined) {
            throw new Error('Expected a scripted planning run.');
        }
        if (providerScriptState.phase === 'discover') {
            providerScriptState.phase = 'propose';
            const names = [...new Set(script.calls.map((call) => call.name))];
            return Promise.resolve(
                JSON.stringify([{ name: 'agent.catalog.discover', arguments: { category: 'command', names } }])
            );
        }
        providerScriptState.phase = 'intake';
        providerScriptState.planningRun += 1;
        script.beforeProposal?.();
        return Promise.resolve(JSON.stringify([asCommandBatchProposal(script)]));
    });
}

async function sendChatMessage(prompt: string) {
    flushAutomergeStorageWrites();
    providerScriptState.phase = 'intake';
    await sendChatMessageWithoutDocumentFlush(prompt);
}

function proposedIds(): string[] {
    return (pendingActionConfirmationStore.value?.confirmations ?? [])
        .filter((confirmation) => confirmation.status === 'proposed')
        .map((confirmation) => confirmation.id);
}

function onlyProposedId(): string {
    const ids = proposedIds();
    if (ids.length !== 1) {
        throw new Error(`Expected exactly one pending card, found ${String(ids.length)}.`);
    }
    return ids[0]!;
}

function lastAssistantText(): string {
    const message = chatStore.value?.messages.findLast((candidate) => candidate.role === 'assistant');
    return `${message?.content ?? ''} ${message?.error ?? ''}`;
}

function pendingLevels(confirmationId: string) {
    return (getPendingActionConfirmation(confirmationId)?.actions ?? []).map((action) => {
        const payload = payloadOf(action);
        return { type: action.type, trackId: payload.trackId, deltaDb: payload.deltaDb, gainDb: payload.gainDb };
    });
}

function getTrack(id: string): Track {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === id);
    if (!track) {
        throw new Error(`Expected track ${id}`);
    }
    return track;
}

describe('refining a held card through the chat', () => {
    function resetHeldCardFixture(): void {
        configureAiWorkflowCommandPreflightFixture();
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('refinement value binding test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        clearAiHistory();
        clearPendingActionConfirmations();
        agentRunLifecycle.clear();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        setNotificationEventBus({ emit: vi.fn(() => Promise.resolve()), on: vi.fn(() => () => undefined) });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [
                storeTrack('track-vocals', 'Vocals'),
                storeTrack('track-snare', 'Snare'),
                storeTrack('track-drum-bus', 'Drum Bus'),
                storeTrack('track-bass', 'Bass'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        automationStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
    }

    beforeEach(resetHeldCardFixture);

    afterEach(() => {
        setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
        clearUndoHistory();
        resetAiWorkflowCommandPreflightFixture();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        clearAiHistory();
        clearPendingActionConfirmations();
        agentRunLifecycle.clear();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('resets retained agent runs before starting a held-card fixture', async () => {
        scriptProvider([{ calls: P1_PLAN, protectedTargetIds: ['track-drum-bus'] }]);
        await sendChatMessage(P1);
        const card = getPendingActionConfirmation(onlyProposedId());
        if (card === null) {
            throw new Error('Expected the real pending card.');
        }
        expect(agentRunLifecycle.get(card.runId)?.phase).toBe('waiting-for-approval');

        resetHeldCardFixture();

        expect(agentRunLifecycle.get(card.runId)).toBeNull();
    });

    it.each(
        [
            { initialCompiled: false, finalCompiled: false },
            { initialCompiled: false, finalCompiled: true },
            { initialCompiled: true, finalCompiled: false },
            { initialCompiled: true, finalCompiled: true },
        ].flatMap((history) => [true, false].map((faderOnly) => ({ ...history, faderOnly })))
    )(
        'keeps immutable fader-only=$faderOnly protection through a compiled replacement from $initialCompiled to $finalCompiled',
        async ({ initialCompiled, finalCompiled, faderOnly }) => {
            let pendingId = '';
            const bassBy = (deltaDb: number): ProviderCall => ({
                name: 'setTrackGain',
                arguments: { trackId: 'track-bass', deltaDb },
            });
            const vocalsPan = { name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan: -20 } };
            const prohibited = faderOnly ? vocalsBy(-1) : vocalsPan;
            const permitted = faderOnly ? vocalsPan : vocalsBy(-1);
            scriptProvider([
                { calls: [snareBy(-3), bassBy(-3)], compiled: initialCompiled },
                { calls: [snareBy(-2), bassBy(-2)], compiled: true, refines: () => pendingId },
            ]);
            trackStore.set({ ...trackStore.value!, selectedTrackId: 'track-vocals' });
            await sendChatMessage(
                faderOnly
                    ? "turn Snare and Bass down 3 dB; leave the selected track's fader alone"
                    : 'turn Snare and Bass down 3 dB; leave the selected track alone except for the fader'
            );
            pendingId = onlyProposedId();
            trackStore.set({ ...trackStore.value!, selectedTrackId: 'track-bass' });

            await sendChatMessage('turn Snare and Bass down 2 dB');

            const compiledReplacementId = onlyProposedId();
            expect(compiledReplacementId).not.toBe(pendingId);
            const replacement = getPendingActionConfirmation(compiledReplacementId);
            expect(replacement?.approvalSnapshot.groundingBasis).toBeUndefined();
            const expectedProtection: NonNullable<ProposalGroundingBasis['protectedControls']>[number] = {
                trackId: 'track-vocals',
                operations: faderOnly ? ['setTrackGain'] : [],
            };
            if (!faderOnly) {
                expectedProtection.exceptOperations = ['setTrackGain'];
            }
            expect(replacement?.approvalSnapshot.protectionFacts?.protectedControls).toContainEqual(expectedProtection);
            expect(replacement?.protectedUnchanged).toEqual([]);
            expect(replacement?.approvalSnapshot.commandBatch?.authority.scope.protectedTargetIds).toEqual([]);
            pendingId = compiledReplacementId;

            // A refused run may request one bounded correction; keep both attempts on the same violation.
            scriptProvider([
                { calls: [snareBy(-2), bassBy(-2), prohibited], compiled: finalCompiled, refines: () => pendingId },
            ]);

            await sendChatMessage(
                `turn Snare and Bass down 2 dB; ${faderOnly ? 'turn Vocals down 1 dB' : 'pan Vocals 20% left'}`
            );

            expect(proposedIds()).toEqual([compiledReplacementId]);
            expect(lastAssistantText()).toContain('Vocals');

            scriptProvider([{ calls: [snareBy(-2), bassBy(-2), permitted], refines: () => pendingId }]);

            await sendChatMessage(
                `turn Snare and Bass down 2 dB; ${faderOnly ? 'pan Vocals 20% left' : 'turn Vocals down 1 dB'}`
            );

            expect(onlyProposedId()).not.toBe(compiledReplacementId);
            expect(getPendingActionConfirmation(onlyProposedId())?.actions).toContainEqual(
                expect.objectContaining({ type: permitted.name, payload: expect.objectContaining(permitted.arguments) })
            );
        }
    );

    it('keeps an initial compiled card whole-owner protection in its facts, display and execution scope', async () => {
        const bassBy = { name: 'setTrackGain', arguments: { trackId: 'track-bass', deltaDb: -3 } };
        scriptProvider([{ calls: [snareBy(-3), bassBy], compiled: true, protectedTargetIds: ['track-vocals'] }]);

        await sendChatMessage('turn Snare and Bass down 3 dB; leave Vocals alone');

        const card = getPendingActionConfirmation(onlyProposedId());
        expect(card?.approvalSnapshot.groundingBasis).toBeUndefined();
        expect(card?.approvalSnapshot.protectionFacts?.protectedUnchanged).toContainEqual({
            id: 'track-vocals',
            name: 'Vocals',
        });
        expect(card?.protectedUnchanged).toContainEqual({ id: 'track-vocals', name: 'Vocals' });
        expect(card?.approvalSnapshot.commandBatch?.authority.scope.protectedTargetIds).toContain('track-vocals');
    });

    it('checks immutable control and exception facts in the stored-card preservation validator', () => {
        const validate = (action: ProviderCall) =>
            validateRefinedProposalActions({
                pendingActions: [{ type: 'setTrackGain', payload: { trackId: 'track-snare', deltaDb: -2 } }],
                actions: [
                    { type: 'setTrackGain', payload: { trackId: 'track-snare', deltaDb: -2 } },
                    { type: action.name, payload: action.arguments },
                ],
                prompt: 'turn Snare down 2 dB',
                context: CONTEXT,
                createdObject: proposalCommandShape.createdObject,
                readRemoval: readStoredCardRemoval,
                protection: {
                    facts: {
                        protectedUnchanged: [{ id: 'track-keys', name: 'Keys' }],
                        protectedControls: [
                            { trackId: 'track-vocals', operations: ['setTrackGain'] },
                            { trackId: 'track-bass', operations: [], exceptOperations: ['setTrackGain'] },
                        ],
                    },
                    readTouchedObjectIds: (type, payload) =>
                        proposalCommandShape.touchedObjectIds(type, payload, CONTEXT),
                    readControlOwnerIds: (type, payload) =>
                        proposalCommandShape.controlOwnerIds(type, payload, CONTEXT),
                    readControlOperations: (type, payload, trackId) =>
                        proposalCommandShape.controlOperations(type, payload, CONTEXT, trackId),
                },
            });

        expect(validate(vocalsBy(-1))).toMatchObject({ status: 'refused', reason: expect.stringContaining('Vocals') });
        expect(validate({ name: 'setTrackPan', arguments: { trackId: 'track-bass', pan: -20 } })).toMatchObject({
            status: 'refused',
            reason: expect.stringContaining('Bass'),
        });
        expect(validate({ name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan: -20 } }).status).toBe(
            'valid'
        );
        expect(validate({ name: 'setTrackGain', arguments: { trackId: 'track-bass', deltaDb: -1 } }).status).toBe(
            'valid'
        );
        expect(validate(reverbMix(20))).toMatchObject({ status: 'refused', reason: expect.stringContaining('Keys') });
    });

    it('row 6: replaces the card with the bound Vocals change, diffs it, and applies it once', async () => {
        let pendingId = '';
        scriptProvider([
            { calls: P1_PLAN, protectedTargetIds: ['track-drum-bus'] },
            { calls: [vocalsBy(-1.5), snareBy(-2)], refines: () => pendingId },
        ]);
        await sendChatMessage(P1);
        pendingId = onlyProposedId();
        expect(getPendingActionConfirmation(pendingId)?.approvalSnapshot.groundingBasis?.rootText).toBe(P1);

        await sendChatMessage('make the vocals 1.5 dB');

        const replacementId = onlyProposedId();
        expect(replacementId).not.toBe(pendingId);
        expect(getPendingActionConfirmation(replacementId)).toMatchObject({ supersedes: pendingId });
        expect(pendingLevels(replacementId)).toEqual([
            { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5, gainDb: undefined },
            { type: 'setTrackGain', trackId: 'track-snare', deltaDb: -2, gainDb: undefined },
        ]);
        expect(getAgentApprovalView({ confirmationId: replacementId })?.previousProposalDiff).toMatchObject({
            changes: [{ kind: 'changed', fields: [{ field: 'deltaDb', previous: '-3 dB', next: '-1.5 dB' }] }],
            unchangedCount: 1,
        });
        expect(getPendingActionConfirmation(replacementId)?.actionLabels[0]).toContain(
            'direction kept from the pending proposal'
        );

        await expect(confirmPendingChatActions({ confirmationId: replacementId })).resolves.toEqual({
            status: 'executed',
        });
        expect(getTrack('track-vocals').gain).toBeCloseTo(10 ** (-1.5 / 20), 6);
        expect(getTrack('track-snare').gain).toBeCloseTo(10 ** (-2 / 20), 6);
    });

    it('row 7: "not the snare" removes the Snare row and protects both the Snare and the Drum Bus', async () => {
        let pendingId = '';
        scriptProvider([
            { calls: P1_PLAN, protectedTargetIds: ['track-drum-bus'] },
            { calls: [vocalsBy(-3)], refines: () => pendingId },
        ]);
        await sendChatMessage(P1);
        pendingId = onlyProposedId();

        await sendChatMessage('not the snare');

        const replacementId = onlyProposedId();
        expect(replacementId).not.toBe(pendingId);
        expect(pendingLevels(replacementId)).toEqual([
            { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -3, gainDb: undefined },
        ]);
        const replacement = getPendingActionConfirmation(replacementId);
        expect(replacement?.protectedUnchanged.map((object) => object.id)).toEqual(
            expect.arrayContaining(['track-snare', 'track-drum-bus'])
        );
        expect(replacement?.approvalSnapshot.commandBatch?.authority.scope.protectedTargetIds).toEqual(
            expect.arrayContaining(['track-snare', 'track-drum-bus'])
        );
        expect(getAgentApprovalView({ confirmationId: replacementId })?.previousProposalDiff).toMatchObject({
            changes: [{ kind: 'removed', actionType: 'setTrackGain' }],
            unchangedCount: 1,
        });
    });

    it('row 7: a removal still protects the Snare when the replacement creates a device and carries no basis', async () => {
        let pendingId = '';
        // A bound creation gives the replacement no basis, so only the refinement's own reading carries the removal.
        const vocalCompressor = {
            name: 'addDevice',
            arguments: { trackId: 'track-vocals', deviceType: 'Compressor', binding: 'vocal-compressor' },
        };
        scriptProvider([
            { calls: P1_PLAN, protectedTargetIds: ['track-drum-bus'] },
            { calls: [vocalsBy(-3), vocalCompressor], refines: () => pendingId },
        ]);
        await sendChatMessage(P1);
        pendingId = onlyProposedId();

        await sendChatMessage('turn Vocals down 3 dB and add a Compressor to Vocals, not the snare');

        const replacementId = onlyProposedId();
        expect(replacementId).not.toBe(pendingId);
        const replacement = getPendingActionConfirmation(replacementId);
        expect(replacement?.actions.map((action) => action.type)).toEqual(['setTrackGain', 'addDevice']);
        expect(replacement?.approvalSnapshot.groundingBasis).toBeUndefined();
        expect(replacement?.protectedUnchanged.map((object) => object.id)).toEqual(
            expect.arrayContaining(['track-snare', 'track-drum-bus'])
        );
    });

    it('a card with no basis carries its own protection into the replacement', async () => {
        let pendingId = '';
        const midiClip = (id: string, name: string, startBeat: number): Clip => ({
            id,
            trackId: 'track-bass',
            name,
            startBeat,
            endBeat: startBeat + 8,
            type: 'midi',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#ffffff',
            locked: false,
            muted: false,
        });
        const midiBass: Track = {
            ...storeTrack('track-bass', 'Bass'),
            kind: 'midi',
            clips: [midiClip('clip-midi-intro', 'MIDI Intro', 0), midiClip('clip-midi-verse', 'MIDI Verse', 8)],
        };
        const current = trackStore.value!;
        trackStore.set({
            ...current,
            tracks: current.tracks.filter((track) => track.id !== midiBass.id).concat(midiBass),
        });
        const glue = { name: 'glueClips', arguments: { clipIds: ['clip-midi-intro', 'clip-midi-verse'] } };
        // The request cancels its own glue, so the card holds fewer commands than the provider's calls and
        // carries no basis; the refinement's text protects nothing, so only the refined card itself carries
        // the Drum Bus into the replacement.
        scriptProvider([
            { calls: [glue, ...P1_PLAN], capabilityIds: ['setTrackGain'], protectedTargetIds: ['track-drum-bus'] },
            // The provider restates the protection the thread shows it, as the application-owned scope requires.
            { calls: [vocalsBy(-2), snareBy(-2)], refines: () => pendingId, protectedTargetIds: ['track-drum-bus'] },
        ]);
        await sendChatMessage(
            `glue MIDI Intro and MIDI Verse clips, but don't glue them due to phase issues, then ${P1}`
        );
        pendingId = onlyProposedId();
        const card = getPendingActionConfirmation(pendingId);
        expect(card?.actions.map((action) => action.type)).toEqual(['setTrackGain', 'setTrackGain']);
        expect(card?.approvalSnapshot.groundingBasis).toBeUndefined();
        expect(card?.protectedUnchanged.map((object) => object.id)).toContain('track-drum-bus');

        await sendChatMessage('turn Vocals down 2 dB and turn Snare down 2 dB');

        const replacementId = onlyProposedId();
        expect(replacementId).not.toBe(pendingId);
        const replacement = getPendingActionConfirmation(replacementId);
        expect(replacement).toMatchObject({ supersedes: pendingId });
        expect(pendingLevels(replacementId).map(({ trackId, deltaDb }) => [trackId, deltaDb])).toEqual([
            ['track-vocals', -2],
            ['track-snare', -2],
        ]);
        expect(replacement?.protectedUnchanged.map((object) => object.id)).toContain('track-drum-bus');
        expect(replacement?.approvalSnapshot.commandBatch?.authority.scope.protectedTargetIds).toContain(
            'track-drum-bus'
        );
    });

    it('row 12: refuses a refinement that changes the Drum Bus the request left unchanged', async () => {
        let pendingId = '';
        const drumBus = { name: 'setTrackGain', arguments: { trackId: 'track-drum-bus', deltaDb: -1 } };
        scriptProvider([
            { calls: P1_PLAN, protectedTargetIds: ['track-drum-bus'] },
            { calls: [vocalsBy(-1.5), snareBy(-2), drumBus], refines: () => pendingId },
        ]);
        await sendChatMessage(P1);
        pendingId = onlyProposedId();

        await sendChatMessage('make the vocals 1.5 dB and turn the Drum Bus down 1 dB');

        expect(proposedIds()).toEqual([pendingId]);
        expect(lastAssistantText()).toContain('Drum Bus');
    });

    it('row 18: a refinement of a refinement keeps the root text and every protection', async () => {
        let pendingId = '';
        const drumBus = { name: 'setTrackGain', arguments: { trackId: 'track-drum-bus', deltaDb: -1 } };
        scriptProvider([
            { calls: P1_PLAN, protectedTargetIds: ['track-drum-bus'] },
            { calls: [vocalsBy(-3)], refines: () => pendingId },
            { calls: [vocalsBy(-1.5)], refines: () => pendingId },
            { calls: [vocalsBy(-1.5), drumBus], refines: () => pendingId },
        ]);
        await sendChatMessage(P1);
        pendingId = onlyProposedId();
        await sendChatMessage('not the snare');
        pendingId = onlyProposedId();

        await sendChatMessage('less, make it 1.5 dB');

        const secondRefinementId = onlyProposedId();
        expect(secondRefinementId).not.toBe(pendingId);
        expect(pendingLevels(secondRefinementId)).toEqual([
            { type: 'setTrackGain', trackId: 'track-vocals', deltaDb: -1.5, gainDb: undefined },
        ]);
        const basis = getPendingActionConfirmation(secondRefinementId)?.approvalSnapshot.groundingBasis;
        expect(basis?.rootText).toBe(P1);
        expect(basis?.protectedUnchanged.map((object) => object.id)).toEqual(
            expect.arrayContaining(['track-snare', 'track-drum-bus'])
        );
        pendingId = secondRefinementId;

        await sendChatMessage('make the vocals 1.5 dB and turn the Drum Bus down 1 dB');

        expect(proposedIds()).toEqual([secondRefinementId]);
        expect(lastAssistantText()).toContain('Drum Bus');
    });

    it('walks the pull request How to test steps in order and applies only the last card, once', async () => {
        expect(agentRunStore.value?.runs).toEqual([]);
        let pendingId = '';
        const drumBus = { name: 'setTrackGain', arguments: { trackId: 'track-drum-bus', deltaDb: -1 } };
        scriptProvider([
            { calls: P1_PLAN, protectedTargetIds: ['track-drum-bus'] },
            { calls: [vocalsBy(-1.5), snareBy(-2)], refines: () => pendingId },
            { calls: [vocalsBy(-1.5)], refines: () => pendingId },
            { calls: [vocalsBy(-1)], refines: () => pendingId },
        ]);
        await sendChatMessage(P1);
        pendingId = onlyProposedId();

        await sendChatMessage('make the vocals 1.5 dB');
        pendingId = onlyProposedId();
        expect(pendingLevels(pendingId).map(({ trackId, deltaDb }) => [trackId, deltaDb])).toEqual([
            ['track-vocals', -1.5],
            ['track-snare', -2],
        ]);
        expect(getPendingActionConfirmation(pendingId)?.actionLabels[0]).toContain(
            'direction kept from the pending proposal'
        );

        await sendChatMessage('not the snare');
        pendingId = onlyProposedId();
        expect(pendingLevels(pendingId).map(({ trackId, deltaDb }) => [trackId, deltaDb])).toEqual([
            ['track-vocals', -1.5],
        ]);
        expect(getPendingActionConfirmation(pendingId)?.protectedUnchanged.map((object) => object.id)).toEqual(
            expect.arrayContaining(['track-snare', 'track-drum-bus'])
        );

        await sendChatMessage('less, make it 1 dB');
        pendingId = onlyProposedId();
        expect(pendingLevels(pendingId).map(({ trackId, deltaDb }) => [trackId, deltaDb])).toEqual([
            ['track-vocals', -1],
        ]);

        scriptProvider([{ calls: [vocalsBy(-4)], refines: () => pendingId }]);
        await sendChatMessage('less, make it 4 dB');
        expect(proposedIds()).toEqual([pendingId]);

        scriptProvider([{ calls: [vocalsBy(-1), drumBus], refines: () => pendingId }]);
        await sendChatMessage('make the vocals 1 dB and turn the Drum Bus down 1 dB');
        expect(proposedIds()).toEqual([pendingId]);
        expect(lastAssistantText()).toContain('Drum Bus');

        await expect(confirmPendingChatActions({ confirmationId: pendingId })).resolves.toEqual({
            status: 'executed',
        });
        expect(getTrack('track-vocals').gain).toBeCloseTo(10 ** (-1 / 20), 6);
        expect(getTrack('track-snare').gain).toBe(1);
        expect(getTrack('track-drum-bus').gain).toBe(1);
        expect(runtimeMocks.generateWebLlmCompletion).toHaveBeenCalledTimes(24);
    });

    it('row 19: refuses an inherited command whose target was deleted from the project', async () => {
        let pendingId = '';
        scriptProvider([
            { calls: P1_PLAN, protectedTargetIds: ['track-drum-bus'] },
            { calls: [vocalsBy(-1.5), snareBy(-2)], refines: () => pendingId },
        ]);
        await sendChatMessage(P1);
        pendingId = onlyProposedId();
        const current = trackStore.value;
        trackStore.set({ ...current!, tracks: current!.tracks.filter((track) => track.id !== 'track-snare') });

        await sendChatMessage('make the vocals 1.5 dB');

        expect(proposedIds().filter((id) => id !== pendingId)).toEqual([]);
        expect(getPendingActionConfirmation(pendingId)?.supersededBy).toBeNull();
        expect(lastAssistantText()).toContain('track-snare is no longer in the project');
    });
});

describe('recorded protection facet owners', () => {
    const context = projectContext([
        ...BASE_TRACKS.filter((track) => track.id !== 'track-drum-bus'),
        projectTrack('track-drum-bus', 'Drum Bus', { kind: 'bus' }),
        projectTrack('master', 'Master', { kind: 'master', outputId: 'hw_out' }),
    ]);
    const incoming = { name: 'setTrackOutput', arguments: { trackId: 'track-vocals', outputId: 'track-drum-bus' } };
    const protection = { trackId: 'track-drum-bus', operations: ['setTrackOutput'] };

    it('records output ownership and preserves it when an ordinary card is refined', () => {
        const prompt = 'route Vocals to Drum Bus but leave the Drum Bus output alone';
        const first = ground(prompt, [incoming], undefined, context);
        expect(first.status).toBe('grounded');
        if (first.status !== 'grounded' || first.groundingBasis === undefined) {
            throw new Error('Expected the admitted routing card and its ordinary basis.');
        }
        expect(first.protectionFacts.protectedControls).toContainEqual(protection);
        expect(first.protectionFacts.protectedUnchanged).toEqual([]);
        expect(ground(prompt, [incoming], first.groundingBasis, context).status).toBe('grounded');
    });

    it('refuses a bare qualified off-owner negation that records no control protection', () => {
        const basis = cardBasis('route Vocals to Drum Bus', [incoming], context);

        expect(ground('not the Drum Bus output', [incoming], basis, context)).toMatchObject({
            status: 'rejected',
            rejectionReason: expect.stringContaining(
                '"the drum bus output", which names no single change of the pending proposal'
            ),
        });
    });

    it('records an explicit leave-output protection for an off-owner routing destination', () => {
        const basis = cardBasis('route Vocals to Drum Bus', [incoming], context);
        const result = ground('leave the Drum Bus output alone', [incoming], basis, context);

        expect(result.status).toBe('grounded');
        if (result.status !== 'grounded') {
            throw new Error('Expected the incoming routing to retain its explicit destination-output protection.');
        }
        expect(result.protectionFacts).toEqual({ protectedUnchanged: [], protectedControls: [protection] });
        expect(result.groundingBasis?.protectedControls).toEqual([protection]);
        expect(result.actions).toEqual([
            expect.objectContaining({ type: incoming.name, payload: expect.objectContaining(incoming.arguments) }),
        ]);
    });

    it('keeps incoming routing while removing a pending command that changes the protected output itself', () => {
        const ownOutput = { name: 'setTrackOutput', arguments: { trackId: 'track-drum-bus', outputId: 'master' } };
        const basis = cardBasis(
            'route Vocals to Drum Bus and route Drum Bus to Master',
            [incoming, ownOutput],
            context
        );
        const result = ground('leave the Drum Bus output alone', [incoming], basis, context);
        expect(result.status).toBe('grounded');
        if (result.status !== 'grounded') {
            throw new Error('Expected only the actual source-output command to be removed.');
        }
        expect(result.actions).toEqual([
            expect.objectContaining({ type: incoming.name, payload: expect.objectContaining(incoming.arguments) }),
        ]);
        expect(result.protectionFacts.protectedControls).toContainEqual(protection);
        expect(result.protectionFacts.protectedUnchanged).toEqual([]);
    });

    it('keeps output ownership on a compiled routing card', () => {
        const prompt = 'route Vocals to Drum Bus but leave the Drum Bus output alone';
        const revision = 'revision-output-owner';
        const compiled = compileArbitraryCommandList({
            context,
            revision,
            calls: [
                {
                    name: 'command.batch.propose',
                    arguments: {
                        plan: asCommandBatchProposal({ calls: [incoming] }).arguments.plan,
                        list: {
                            schemaVersion: 1,
                            items: [
                                {
                                    id: 'route-vocals',
                                    name: incoming.name,
                                    arguments: { outputId: 'track-drum-bus' },
                                    selector: {
                                        targetArgument: 'trackId',
                                        entity: 'track',
                                        where: { name: 'Vocals' },
                                        quantity: { unit: 'targets', exactly: 1 },
                                    },
                                },
                            ],
                        },
                    },
                },
            ],
        });
        if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
            throw new Error('Expected the routing list to compile.');
        }
        const result = groundCompiledCommandBatch({
            toolCalls: compiled.compilerEvidence.commands,
            compilerEvidence: compiled.compilerEvidence,
            context,
            prompt,
            projectRevision: revision,
            workflowCapabilityId: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: null,
        });
        expect(result.status).toBe('grounded');
        if (result.status !== 'grounded') {
            throw new Error('Expected the compiled routing card.');
        }
        expect(result.groundingBasis).toBeUndefined();
        expect(result.protectionFacts.protectedControls).toContainEqual(protection);
        expect(result.protectionFacts.protectedUnchanged).toEqual([]);
    });

    it.each([false, true])(
        'applies recorded output ownership in preservation validation with complement=%s',
        (complement) => {
            let protectedControls: Array<{ trackId: string; operations: string[]; exceptOperations?: string[] }> = [
                protection,
            ];
            if (complement) {
                protectedControls = [{ trackId: 'track-drum-bus', operations: [], exceptOperations: ['setTrackGain'] }];
            }
            const validate = (call: ProviderCall, whole = false) =>
                validateRefinedProposalActions({
                    pendingActions: null,
                    actions: [{ type: call.name, payload: call.arguments }],
                    prompt: 'route Vocals to Drum Bus',
                    context,
                    createdObject: proposalCommandShape.createdObject,
                    readRemoval: readStoredCardRemoval,
                    protection: {
                        facts: {
                            protectedUnchanged: whole ? [{ id: 'track-drum-bus', name: 'Drum Bus' }] : [],
                            protectedControls,
                        },
                        readTouchedObjectIds: (type, payload) =>
                            proposalCommandShape.touchedObjectIds(type, payload, context),
                        readControlOwnerIds: (type, payload) =>
                            proposalCommandShape.controlOwnerIds(type, payload, context),
                        readControlOperations: (type, payload, trackId) =>
                            proposalCommandShape.controlOperations(type, payload, context, trackId),
                    },
                });
            expect(validate(incoming).status).toBe('valid');
            expect(
                validate({ name: 'setTrackOutput', arguments: { trackId: 'track-drum-bus', outputId: 'master' } })
            ).toMatchObject({ status: 'refused' });
            expect(validate(incoming, true)).toMatchObject({ status: 'refused' });
        }
    );
    it('reads source-owned send facets while retaining child owners for complements', () => {
        const validate = (call: ProviderCall, trackId: string, whole = false) =>
            validateRefinedProposalActions({
                pendingActions: null,
                actions: [{ type: call.name, payload: call.arguments }],
                prompt: 'change the requested routing or device',
                context,
                createdObject: proposalCommandShape.createdObject,
                readRemoval: readStoredCardRemoval,
                protection: {
                    facts: {
                        protectedUnchanged: whole ? [{ id: trackId, name: trackId }] : [],
                        protectedControls: [{ trackId, operations: [], exceptOperations: ['setTrackGain'] }],
                    },
                    readTouchedObjectIds: (type, payload) =>
                        proposalCommandShape.touchedObjectIds(type, payload, context),
                    readControlOwnerIds: (type, payload) =>
                        proposalCommandShape.controlOwnerIds(type, payload, context),
                    readControlOperations: (type, payload, trackId) =>
                        proposalCommandShape.controlOperations(type, payload, context, trackId),
                },
            });
        for (const name of ['addSend', 'setSend', 'removeSend']) {
            const intoBus = { name, arguments: { trackId: 'track-vocals', busId: 'track-drum-bus', levelDb: -12 } };
            const fromBus = { name, arguments: { trackId: 'track-drum-bus', busId: 'track-vocals', levelDb: -12 } };
            expect(validate(intoBus, 'track-drum-bus').status).toBe('valid');
            expect(validate(fromBus, 'track-drum-bus').status).toBe('refused');
            expect(validate(intoBus, 'track-drum-bus', true).status).toBe('refused');
        }
        expect(validate(reverbMix(20), 'track-keys').status).toBe('refused');
        expect(
            validate({ name: 'setTrackGain', arguments: { trackId: 'track-keys', deltaDb: -1 } }, 'track-keys').status
        ).toBe('valid');
        expect(
            validate({ name: 'renameTrack', arguments: { trackId: 'track-keys', name: 'Piano' } }, 'track-keys').status
        ).toBe('refused');
    });
});

describe('#5541 and #5479: a refinement asks a retraction, negation or mark it cannot read', () => {
    const bassMute: ProviderCall = { name: 'muteTrack', arguments: { trackId: 'track-bass', muted: true } };
    const keysBy = (deltaDb: number): ProviderCall => ({
        name: 'setTrackGain',
        arguments: { trackId: 'track-keys', deltaDb },
    });
    const keysArm: ProviderCall = { name: 'armTrack', arguments: { trackId: 'track-keys', armed: true } };
    const CUT_AND_MUTE_CARD = { prompt: 'turn Vocals down 3 dB and mute Bass', calls: [vocalsBy(-3), bassMute] };
    const NAMED_CONTEXT = projectContext([
        ...BASE_TRACKS,
        projectTrack('track-cafe', 'Café'),
        projectTrack('track-lead-vox', 'Lead-Vox'),
    ]);
    const muteOf = (trackId: string): ProviderCall => ({ name: 'muteTrack', arguments: { trackId, muted: true } });

    function outcomeOf(result: ReturnType<typeof ground>) {
        if (result.status === 'rejected') {
            return { status: result.status, said: result.rejectionReason };
        }
        if (result.status === 'clarify') {
            return { status: result.status, said: result.planningOutcome.questions.join(' ') };
        }
        return { status: result.status, said: commandsOf(result) };
    }

    const negationBesideAddition = (clause: string) => ({
        status: 'clarify',
        said: expect.stringContaining(`"${clause}" beside an added change does not say whether that change stands`),
    });
    const unreadMark = { status: 'clarify', said: expect.stringContaining('What does') };

    it.each([
        ['mute Bass, never mind', [vocalsBy(-3), bassMute], 'never mind'],
        ['mute Bass, or not', [vocalsBy(-3), bassMute], 'or not'],
        ['mute Bass, maybe not', [vocalsBy(-3), bassMute], 'maybe not'],
        ['mute Bass, not sure', [vocalsBy(-3), bassMute], 'not sure'],
        ['mute Bass, not now', [vocalsBy(-3), bassMute], 'not now'],
        ['mute Bass, not yet', [vocalsBy(-3), bassMute], 'not yet'],
        ['mute Bass, never', [vocalsBy(-3), bassMute], 'never'],
        ["mute Bass, don't touch it", [vocalsBy(-3), bassMute], "don't touch it"],
        ["mute Bass, don't do that", [vocalsBy(-3), bassMute], "don't do that"],
        ['mute Bass, without it', [vocalsBy(-3), bassMute], 'without it'],
        ['never mind, mute Bass', [vocalsBy(-3), bassMute], 'never mind'],
        ['turn Keys down 2 dB, never mind', [vocalsBy(-3), keysBy(-2)], 'never mind'],
        ['arm Keys, never mind', [vocalsBy(-3), keysArm], 'never mind'],
    ] as const)(
        'asks "%s" on a "turn Vocals down 3 dB" card: a negation naming nothing beside an addition',
        (refinement, calls, clause) => {
            expect(outcomeOf(refine(P0_CARD, refinement, calls))).toEqual(negationBesideAddition(clause));
        }
    );

    it.each([
        "don't change the rest of the mix",
        "don't touch the rest of the song",
        "don't change the rest of the project",
        "don't change the rest of the tracks",
        "don't touch the other tracks",
        "don't change everything else in the mix",
        'keep the rest of the mix as is',
        'keep everything else in the mix unchanged',
        'the other tracks stay',
        'the rest of the mix as is',
    ])('asks "mute Bass, %s" as restricting the pending changes, as "nothing else" does', (clause) => {
        expect(outcomeOf(refine(P0_CARD, `mute Bass, ${clause}`, [vocalsBy(-3), bassMute]))).toEqual({
            status: 'clarify',
            said: expect.stringContaining('adds a change and says it replaces or restricts'),
        });
    });

    it.each([
        "don't change anything else",
        'do not change anything else',
        "don't touch anything else",
        "don't change the rest",
    ])('reads "mute Bass, %s" as the rest-of-mix protection "without changing anything else" reads', (clause) => {
        const calls = [vocalsBy(-3), bassMute];

        expect(outcomeOf(refine(P0_CARD, `mute Bass, ${clause}`, calls))).toEqual(
            outcomeOf(refine(P0_CARD, 'mute Bass, without changing anything else', calls))
        );
    });

    it.each([
        ["mute Bass, don't touch Bass", [vocalsBy(-3), bassMute], "don't touch Bass"],
        ["mute Bass, don't change Snare", [vocalsBy(-3), bassMute], "don't change Snare"],
        ["turn Vocals down 3 dB, don't touch Bass", [vocalsBy(-3)], "don't touch Bass"],
    ] as const)('asks the named "%s", which is no protection of that object', (refinement, calls, clause) => {
        expect(outcomeOf(refine(P0_CARD, refinement, calls))).toEqual({
            status: 'clarify',
            said: expect.stringContaining(`"${clause}" says what not to do`),
        });
    });

    it.each([
        [
            'an addition with no negation',
            P0_CARD,
            'mute Bass',
            [vocalsBy(-3), bassMute],
            CONTEXT,
            ['track-vocals', 'track-bass'],
        ],
        ['a plain restatement', P0_CARD, 'turn Vocals down 3 dB', [vocalsBy(-3)], CONTEXT, ['track-vocals']],
        [
            'a negation naming nothing beside a restatement',
            P1_CARD,
            'turn Vocals down, not too loud',
            P1_PLAN,
            CONTEXT,
            ['track-vocals', 'track-snare'],
        ],
        [
            'a composed accent in a name',
            P0_CARD,
            'mute Café',
            [vocalsBy(-3), muteOf('track-cafe')],
            NAMED_CONTEXT,
            ['track-vocals', 'track-cafe'],
        ],
        [
            'a decomposed accent in a name',
            P0_CARD,
            'mute Cafe\u0301',
            [vocalsBy(-3), muteOf('track-cafe')],
            NAMED_CONTEXT,
            ['track-vocals', 'track-cafe'],
        ],
        [
            'a hyphen inside a name',
            P0_CARD,
            'mute Lead-Vox',
            [vocalsBy(-3), muteOf('track-lead-vox')],
            NAMED_CONTEXT,
            ['track-vocals', 'track-lead-vox'],
        ],
    ] as const)('admits %s', (_kind, card, refinement, calls, context, trackIds) => {
        const result = refine(card, refinement, calls, context);

        expect({
            status: result.status,
            tracks: result.status === 'grounded' ? result.actions.map((action) => payloadOf(action).trackId) : [],
        }).toEqual({
            status: 'grounded',
            tracks: trackIds,
        });
    });

    it.each([
        ['mute Bass\u20E0', [vocalsBy(-3), bassMute]],
        ['mute Bass \u20E0', [vocalsBy(-3), bassMute]],
        ['mute Bass\u0336', [vocalsBy(-3), bassMute]],
        ['turn Vocals down 2 dB\u0338', [vocalsBy(-2), bassMute]],
        ['turn Vocals down 2 dB \u0336', [vocalsBy(-2), bassMute]],
    ] as const)('asks the combining mark in %j, which composes no read character', (refinement, calls) => {
        expect(outcomeOf(refine(CUT_AND_MUTE_CARD, refinement, calls))).toEqual(unreadMark);
    });

    it.each([' - ', ' — ', ': ', ' / ', ' -- ', '? ', '! ', ' ('])(
        'asks a retraction after %j on the refinement route rather than applying the cuts',
        (separator) => {
            const refinement = `turn Vocals down 2 dB and turn Snare down 2 dB${separator}forget that`;

            expect(outcomeOf(refine(P1_CARD, refinement, [vocalsBy(-2), snareBy(-2)]))).toEqual(unreadMark);
        }
    );

    describe('a card without a basis, held against its stored batch', () => {
        const STORED_CONTEXT = projectContext([
            ...BASE_TRACKS,
            projectTrack('track-guitar', 'Guitar'),
            projectTrack('track-vocal', 'Vocal'),
        ]);
        const pendingActions = [
            { type: 'setTrackPan', payload: { trackId: 'track-guitar', pan: 20 } },
            { type: 'setTrackGain', payload: { trackId: 'track-vocal', gain: 0.5 } },
        ];
        const admit = (prompt: string) =>
            validateRefinedProposalActions({
                pendingActions,
                actions: [{ type: 'setTrackGain', payload: { trackId: 'track-vocal', gain: 0.6 } }],
                prompt,
                context: STORED_CONTEXT,
                createdObject: proposalCommandShape.createdObject,
                readRemoval: readStoredCardRemoval,
            });

        // The splitter cuts at `but`, so the asked clause is the qualifier after it.
        it.each([
            ['actually keep it', 'actually keep it'],
            ['no wait', 'no wait'],
            ['never mind', 'never mind'],
            ['scratch that', 'scratch that'],
            ['forget that', 'forget that'],
            ['or not', 'or not'],
            ['maybe not', 'maybe not'],
            ['not sure', 'not sure'],
            ["but only if it's loud", "only if it's loud"],
        ] as const)('asks "%s" beside a removal instead of dropping the pan', (clause, asked) => {
            expect(admit(`Set the vocal gain to 60%, remove the guitar pan, ${clause}`)).toEqual({
                status: 'refused',
                reason: expect.stringContaining(
                    `"${asked}" beside a removal does not say whether that change is removed`
                ),
            });
        });

        it.each([
            'Remove the guitar pan too',
            'Remove the guitar pan, too',
            'Remove the guitar pan, for now',
            'Remove the guitar pan, from the card',
            'Remove the guitar pan, entirely',
        ])('reads the reference trailer in "%s" as part of the removal', (prompt) => {
            expect(admit(prompt)).toEqual({ status: 'valid' });
        });

        const importStems = { type: 'importStemSet', payload: { selectionId: 'selection-1' } };
        const admitWithImport = (prompt: string) =>
            validateRefinedProposalActions({
                pendingActions,
                actions: [{ type: 'setTrackGain', payload: { trackId: 'track-vocal', gain: 0.6 } }, importStems],
                prompt,
                context: STORED_CONTEXT,
                createdObject: proposalCommandShape.createdObject,
                readRemoval: readStoredCardRemoval,
            });

        it.each([
            'import the selected stems using the published role-based gain and pan values',
            'import the selected stems, using the published role-based gain and pan values',
        ])('admits the described addition "%s" beside a removal', (clause) => {
            expect(admitWithImport(`Remove the guitar pan and ${clause}`)).toEqual({ status: 'valid' });
        });

        it.each([
            ['import the selected stems, or not', 'or not'],
            ["import the selected stems, don't do that", "don't do that"],
            ['import the selected stems, never mind', 'never mind'],
        ])('asks "%s" beside a removal, which may withdraw it', (clause, asked) => {
            expect(admitWithImport(`Remove the guitar pan and ${clause}`)).toEqual({
                status: 'refused',
                reason: expect.stringContaining(
                    `"${asked}" beside a removal does not say whether that change is removed`
                ),
            });
        });

        it.each([
            ['actually keep it', 'on the Drum Bus'],
            ['no wait', 'for the Bass'],
        ])(
            'asks "%s" after the clause "%s", which names its own object and does not continue the described addition',
            (qualifier, objectClause) => {
                expect(
                    admitWithImport(
                        `Remove the guitar pan and import the selected stems using the published gain values, ${objectClause}, ${qualifier}`
                    )
                ).toEqual({
                    status: 'refused',
                    reason: expect.stringContaining(
                        `"${qualifier}" beside a removal does not say whether that change is removed`
                    ),
                });
            }
        );

        it.each(['actually no', 'no wait', 'oops', 'just kidding', 'forget that', 'skip it', 'scratch that'])(
            'asks the bare retraction "%s" after a described addition beside a removal',
            (retraction) => {
                expect(
                    admitWithImport(
                        `Remove the guitar pan and import the selected stems using the published gain values, ${retraction}`
                    )
                ).toEqual({
                    status: 'refused',
                    reason: expect.stringContaining(
                        `"${retraction}" beside a removal does not say whether that change is removed`
                    ),
                });
            }
        );

        it('asks a qualifier beside a removal when the batch adds nothing the clause names', () => {
            expect(admit('Remove the guitar pan and import the selected stems')).toEqual({
                status: 'refused',
                reason: expect.stringContaining('beside a removal does not say whether that change is removed'),
            });
        });

        it.each([
            "don't touch Bass",
            "don't change Snare",
            'do not touch Bass',
            "don't touch the drum bus",
            "don't change the rest of the mix",
            "don't touch the other tracks",
            'keep the rest of the mix as is',
            "don't change everything else in the mix",
            'the other tracks stay',
        ])('admits "%s" beside a removal, which names nothing the removal drops', (clause) => {
            expect(admit(`Set the vocal gain to 60%, remove the guitar pan, ${clause}`)).toEqual({
                status: 'valid',
            });
        });

        it.each([
            "don't touch the guitar pan",
            "don't touch the guitar",
            "don't touch the vocal",
            "don't touch it",
            "don't worry about the rest",
        ])('asks "%s" beside a removal, which names a change the batch makes or nothing', (clause) => {
            expect(admit(`Set the vocal gain to 60%, remove the guitar pan, ${clause}`)).toEqual({
                status: 'refused',
                reason: expect.stringContaining(
                    `"${clause}" beside a removal does not say whether that change is removed`
                ),
            });
        });

        it.each([
            'Set the vocal gain to 60%, remove the guitar pan',
            'Set the vocal gain to 60%, remove the guitar pan, please',
            'Set the vocal gain to 60%, remove the guitar pan, thanks',
            'Set the vocal gain to 60%, remove the guitar pan, leaving the Drum Bus unchanged',
            'Set the vocal gain to 60%, remove the guitar pan, keep the rest as is',
            'Set the vocal gain to 60%, remove the guitar pan, everything else stays',
            'Set the vocal gain to 60%, remove the guitar pan, nothing else',
            'Set the vocal gain to 60%, remove the guitar pan, keep everything else unchanged',
            'Set the vocal gain to 60%, remove the guitar pan, without changing anything else',
        ])('admits "%s", whose every other clause it reads', (prompt) => {
            expect(admit(prompt)).toEqual({ status: 'valid' });
        });
    });
});

describe('#5541 (3): a refinement grounds the forms the closed grammar reads', () => {
    const bassMute: ProviderCall = { name: 'muteTrack', arguments: { trackId: 'track-bass', muted: true } };
    const rename = (name: string): ProviderCall => ({
        name: 'renameTrack',
        arguments: { trackId: 'track-bass', name },
    });
    const addAudioTrack = (name: string): ProviderCall => ({ name: 'addTrack', arguments: { name, kind: 'audio' } });
    const vocalsGain = (gain: number): ProviderCall => ({
        name: 'setTrackGain',
        arguments: { trackId: 'track-vocals', gain },
    });
    const MUTE_CARD = { prompt: 'mute Bass', calls: [bassMute] };
    const GAIN_CARD = { prompt: 'set Vocals gain to 50%', calls: [vocalsGain(0.5)] };

    function outcomeOf(result: ReturnType<typeof ground>) {
        if (result.status === 'rejected') {
            return { status: result.status, said: result.rejectionReason };
        }
        if (result.status === 'clarify') {
            return { status: result.status, said: result.planningOutcome.questions.join(' ') };
        }
        return { status: result.status, said: commandsOf(result) };
    }

    it.each([
        ['a quoted rename', P1_CARD, 'rename Bass to "Kick"', [vocalsBy(-3), snareBy(-2), rename('Kick')]],
        ['a guillemet-quoted rename', P1_CARD, 'rename Bass to «Kick»', [vocalsBy(-3), snareBy(-2), rename('Kick')]],
        ['a backtick-quoted rename', P1_CARD, 'rename Bass to `Kick`', [vocalsBy(-3), snareBy(-2), rename('Kick')]],
        ['a hyphenated new name', P1_CARD, 'rename Bass to Kick-In', [vocalsBy(-3), snareBy(-2), rename('Kick-In')]],
        ['a slashed new name', P1_CARD, 'rename Bass to Kick/Snare', [vocalsBy(-3), snareBy(-2), rename('Kick/Snare')]],
        [
            'a quoted track name added',
            P1_CARD,
            'add an audio track named "Congas"',
            [vocalsBy(-3), snareBy(-2), addAudioTrack('Congas')],
        ],
        ['the noun track in a restatement', P0_CARD, 'turn the Vocals track down 3 dB', [vocalsBy(-3)]],
        ['the noun track in a mute restatement', MUTE_CARD, 'mute the Bass track', [bassMute]],
        ['could you before a value clause', P0_CARD, 'could you make it 4 dB', [vocalsBy(-4)]],
        ['can you before a value clause', P0_CARD, 'can you make it 4 dB', [vocalsBy(-4)]],
        ['a trailing question mark', P0_CARD, 'make it 4 dB?', [vocalsBy(-4)]],
    ] as const)('grounds %s', (_kind, card, refinement, calls) => {
        const outcome = outcomeOf(refine(card, refinement, calls));

        expect(outcome.status, JSON.stringify(outcome.said)).toBe('grounded');
    });

    // Pin of behaviour that predates #5541 (3): it grounds identically on the merge base.
    it('grounds the card’s own gain wording with a new figure', () => {
        const outcome = outcomeOf(refine(GAIN_CARD, 'set Vocals gain to 80%', [vocalsGain(0.8)]));

        expect(outcome.status, JSON.stringify(outcome.said)).toBe('grounded');
    });

    it.each(['Forget It', 'Skip It', 'Oops'])(
        'reads a removal beside an addition named %s as that addition',
        (name) => {
            const result = refine(P0_CARD, `remove the Vocals gain and add an audio track named ${name}`, [
                addAudioTrack(name),
            ]);

            expect(result.status, JSON.stringify(result)).toBe('grounded');
        }
    );

    it('still refuses a new name holding an ampersand, which the project name rule never admits', () => {
        const outcome = outcomeOf(
            refine(P1_CARD, 'rename Bass to Kick & Snare', [vocalsBy(-3), snareBy(-2), rename('Kick & Snare')])
        );

        expect(outcome).toEqual({
            status: 'rejected',
            said: expect.stringContaining('without framing or control characters'),
        });
    });

    it.each(['Kick-In, rename Bass to Kick-In', 'rename Bass to Kick-In and Kick-In'])(
        'reads a clause that is exactly a stated hyphenated name as that name in %j, with no unread-mark question',
        (refinement) => {
            const outcome = outcomeOf(refine(P1_CARD, refinement, [vocalsBy(-3), snareBy(-2), rename('Kick-In')]));

            expect(JSON.stringify(outcome.said)).not.toMatch(/What does .* mean\?/u);
        }
    );

    it('still reads the spaced dash inside a stated name, which no unquoted name makes part of itself', () => {
        const outcome = outcomeOf(
            refine(P1_CARD, 'rename Bass to Kick - Snare', [vocalsBy(-3), snareBy(-2), rename('Kick - Snare')])
        );

        expect(outcome).toEqual({ status: 'clarify', said: expect.stringMatching(/What does .* mean\?/u) });
    });

    describe('a retraction word inside an object name is the name, not a retraction', () => {
        const NAMED_CONTEXT = projectContext([
            ...BASE_TRACKS,
            projectTrack('track-oops-pad', 'Oops Pad'),
            projectTrack('track-no-wait-fx', 'No Wait FX'),
            projectTrack('track-lead-pad', 'Lead Pad'),
        ]);
        const addTrackNamed = (name: string): ProviderCall => ({
            name: 'addTrack',
            arguments: { name, kind: 'audio' },
        });

        it.each(['Skip It', 'Forget That', 'Oops', 'No Wait'])(
            'grounds adding an audio track named %j beside a cut',
            (name) => {
                const result = ground(
                    `add an audio track named ${name} and turn Vocals down 3 dB`,
                    [addTrackNamed(name), vocalsBy(-3)],
                    undefined,
                    NAMED_CONTEXT
                );

                expect(result.status, JSON.stringify(result)).toBe('grounded');
            }
        );

        const gainBy = (trackId: string, deltaDb: number): ProviderCall => ({
            name: 'setTrackGain',
            arguments: { trackId, deltaDb },
        });

        it.each([
            ['Oops Pad', 'track-oops-pad'],
            ['No Wait FX', 'track-no-wait-fx'],
            ['Lead Pad', 'track-lead-pad'],
        ])('grounds a refinement removing the %s track from the card', (name, trackId) => {
            const card = {
                prompt: `turn Vocals down 3 dB and turn ${name} down 2 dB`,
                calls: [vocalsBy(-3), gainBy(trackId, -2)],
            };
            const result = refine(
                card,
                `turn Vocals down 3 dB, remove the ${name} track`,
                [vocalsBy(-3)],
                NAMED_CONTEXT
            );

            expect(result.status, JSON.stringify(result)).toBe('grounded');
        });

        it.each(['Oops Pad', 'No Wait FX', 'Lead Pad'])(
            'admits a stored-card refinement removing the pending card’s new %s track from a project that has none',
            (name) => {
                const card = {
                    prompt: `add an audio track named ${name} and turn Vocals down 3 dB`,
                    calls: [addTrackNamed(name), vocalsBy(-3)],
                };

                expect(
                    refineStoredCard(card, `turn Vocals down 3 dB, remove the ${name} track`, [vocalsBy(-3)], CONTEXT)
                ).toEqual({ status: 'valid', reason: null });
            }
        );

        it.each([
            ['Oops Pad', 'oops'],
            ['No Wait FX', 'no wait'],
        ])(
            'refuses removing the pending card’s new %s track when followed by trailing bare retraction %j',
            (name, retraction) => {
                const card = {
                    prompt: `add an audio track named ${name} and turn Vocals down 3 dB`,
                    calls: [addTrackNamed(name), vocalsBy(-3)],
                };
                const prompt = `turn Vocals down 3 dB, remove the ${name} track, ${retraction}`;

                expect(refineStoredCard(card, prompt, [vocalsBy(-3)], CONTEXT).status).not.toBe('valid');

                const vocalsCut = { type: 'setTrackGain' as const, payload: { trackId: 'track-vocals', deltaDb: -3 } };
                const addCreated = { type: 'addTrack' as const, payload: { name, kind: 'audio' as const } };
                expect(
                    validateRefinedProposalActions({
                        pendingActions: [addCreated, vocalsCut],
                        actions: [vocalsCut],
                        prompt,
                        context: CONTEXT,
                        createdObject: proposalCommandShape.createdObject,
                        readRemoval: readStoredCardRemoval,
                    })
                ).toEqual({
                    status: 'refused',
                    reason: expect.stringContaining(`"${retraction}" beside a removal`),
                });
            }
        );

        it('refuses a trailing retraction after adding an object whose stated name shares the cue wording on a stored card', () => {
            const STORED_CONTEXT = projectContext([
                ...BASE_TRACKS,
                projectTrack('track-guitar', 'Guitar'),
                projectTrack('track-vocal', 'Vocal'),
            ]);
            const pendingActions = [
                { type: 'setTrackPan', payload: { trackId: 'track-guitar', pan: 20 } },
                { type: 'setTrackGain', payload: { trackId: 'track-vocal', gain: 0.5 } },
            ];
            const admission = validateRefinedProposalActions({
                pendingActions,
                actions: [
                    { type: 'setTrackGain', payload: { trackId: 'track-vocal', gain: 0.6 } },
                    { type: 'addTrack', payload: { name: 'Forget That', kind: 'audio' } },
                ],
                prompt: 'Remove the guitar pan and add an audio track named "Forget That", forget that',
                context: STORED_CONTEXT,
                createdObject: proposalCommandShape.createdObject,
                readRemoval: readStoredCardRemoval,
            });

            expect(admission).toEqual({
                status: 'refused',
                reason: expect.stringContaining('"forget that" beside a removal'),
            });
        });

        it.each(['Oops Pad', 'No Wait FX', 'Lead Pad'])(
            'grounds a request removing the %s track beside a cut',
            (name) => {
                const result = ground(
                    `turn Vocals down 3 dB, remove the ${name} track`,
                    [vocalsBy(-3)],
                    undefined,
                    NAMED_CONTEXT
                );

                expect(result.status, JSON.stringify(result)).toBe('grounded');
            }
        );

        it.each([
            ['Oops Pad', 'track-oops-pad'],
            ['No Wait FX', 'track-no-wait-fx'],
            ['Lead Pad', 'track-lead-pad'],
        ])('admits a refinement removing the %s track against a stored card', (name, trackId) => {
            const card = {
                prompt: `add an audio track named Congas, turn Vocals down 3 dB and turn ${name} down 2 dB`,
                calls: [addTrackNamed('Congas'), vocalsBy(-3), gainBy(trackId, -2)],
            };

            expect(
                refineStoredCard(
                    card,
                    `add an audio track named Congas and turn Vocals down 3 dB, remove the ${name} gain`,
                    [addTrackNamed('Congas'), vocalsBy(-3)],
                    NAMED_CONTEXT
                )
            ).toEqual({ status: 'valid', reason: null });
        });

        it.each([
            ['Oops Pad', 'track-oops-pad', 'turn Vocals down 3 dB, remove the Oops Pad track - forget that'],
            ['Oops Pad', 'track-oops-pad', 'turn Vocals down 3 dB, remove the Oops Pad track, oops'],
            ['No Wait FX', 'track-no-wait-fx', 'turn Vocals down 3 dB, remove the No Wait FX track, no wait'],
        ])('still asks the retraction after removing %s in %j', (name, trackId, refinement) => {
            const card = {
                prompt: `turn Vocals down 3 dB and turn ${name} down 2 dB`,
                calls: [vocalsBy(-3), gainBy(trackId, -2)],
            };
            const result = refine(card, refinement, [vocalsBy(-3)], NAMED_CONTEXT);

            expect(result.status).not.toBe('grounded');
        });

        it('still asks a standalone trailing retraction when a card track is named "No Wait"', () => {
            const noWaitContext = projectContext([...BASE_TRACKS, projectTrack('track-no-wait', 'No Wait')]);
            const card = {
                prompt: 'turn Vocals down 3 dB and turn No Wait down 2 dB',
                calls: [vocalsBy(-3), gainBy('track-no-wait', -2)],
            };
            const result = refine(
                card,
                'turn Vocals down 3 dB, remove the No Wait track, no wait',
                [vocalsBy(-3)],
                noWaitContext
            );

            expect(result.status).not.toBe('grounded');
        });

        it('asks when a stored card removal beside a described addition ends with comma-separated "actually, no"', () => {
            const bassPan = { type: 'setTrackPan' as const, payload: { trackId: 'track-bass', pan: -20 } };
            const vocalsCut = { type: 'setTrackGain' as const, payload: { trackId: 'track-vocals', deltaDb: -3 } };
            const renameVocals = { type: 'renameTrack' as const, payload: { trackId: 'track-vocals', name: 'Lead' } };

            const result = readStoredCardRemoval({
                prompt: 'remove the Bass pan and rename Vocals to "Lead" using the saved mix, actually, no',
                command: bassPan,
                pendingActions: [vocalsCut, bassPan],
                actions: [vocalsCut, renameVocals],
                context: CONTEXT,
            });

            expect(result.status).toBe('ambiguous');
        });

        it('asks when a stored card removal ends with ", and forget that" beside a track named "Forget That"', () => {
            const forgetContext = projectContext([...BASE_TRACKS, projectTrack('track-forget-that', 'Forget That')]);
            const bassPan = { type: 'setTrackPan' as const, payload: { trackId: 'track-bass', pan: -20 } };
            const vocalsCut = { type: 'setTrackGain' as const, payload: { trackId: 'track-vocals', deltaDb: -3 } };

            const result = readStoredCardRemoval({
                prompt: 'remove the Bass pan, and forget that',
                command: bassPan,
                pendingActions: [vocalsCut, bassPan],
                actions: [vocalsCut],
                context: forgetContext,
            });

            expect(result.status).toBe('ambiguous');
        });

        it('does not treat a renameSection replacement name "Forget That" as a retraction beside a stored-card removal', () => {
            const verseContext: ProjectContext = {
                ...projectContext(BASE_TRACKS),
                sections: [{ id: 'sec-verse', name: 'Verse', startBeat: 0, endBeat: 16 }],
            };
            const bassPan = { type: 'setTrackPan' as const, payload: { trackId: 'track-bass', pan: -20 } };
            const vocalsCut = { type: 'setTrackGain' as const, payload: { trackId: 'track-vocals', deltaDb: -3 } };
            const renameVerse = {
                type: 'renameSection' as const,
                payload: { sectionId: 'sec-verse', name: 'Forget That' },
            };

            const result = readStoredCardRemoval({
                prompt: 'remove the Bass pan and rename section Verse from beat 0 to beat 16 to "Forget That"',
                command: bassPan,
                pendingActions: [vocalsCut, bassPan],
                actions: [vocalsCut, renameVerse],
                context: verseContext,
            });

            expect(result).toEqual({ status: 'removes' });
        });

        it.each(['Oops Pad', 'No Wait FX'])(
            'removes a non-creation command when a stored card also removes pending created track %s',
            (name) => {
                const addCreated = { type: 'addTrack' as const, payload: { name, kind: 'audio' as const } };
                const vocalsCut = { type: 'setTrackGain' as const, payload: { trackId: 'track-vocals', deltaDb: -3 } };
                const bassPan = { type: 'setTrackPan' as const, payload: { trackId: 'track-bass', pan: -20 } };

                const result = readStoredCardRemoval({
                    prompt: `turn Vocals down 3 dB, remove the Bass pan and remove the ${name} track`,
                    command: bassPan,
                    pendingActions: [addCreated, vocalsCut, bassPan],
                    actions: [vocalsCut],
                    context: CONTEXT,
                });

                expect(result).toEqual({ status: 'removes' });
            }
        );

        it('removes a non-creation command when a stored card preserves a pending created track named "Oops Pad"', () => {
            const addCreated = { type: 'addTrack' as const, payload: { name: 'Oops Pad', kind: 'audio' as const } };
            const vocalsCut = { type: 'setTrackGain' as const, payload: { trackId: 'track-vocals', deltaDb: -3 } };

            const result = readStoredCardRemoval({
                prompt: 'keep the Oops Pad track and remove the Vocals gain',
                command: vocalsCut,
                pendingActions: [addCreated, vocalsCut],
                actions: [addCreated],
                context: CONTEXT,
            });

            expect(result).toEqual({ status: 'removes' });
        });

        it('admits a stored-card removal beside an action naming a pending created track called "No Wait" and still refuses trailing ", no wait"', () => {
            const STORED_CONTEXT = projectContext([
                ...BASE_TRACKS,
                projectTrack('track-guitar', 'Guitar'),
                projectTrack('track-vocal', 'Vocal'),
            ]);
            const addNoWait = { type: 'addTrack' as const, payload: { name: 'No Wait', kind: 'audio' as const } };
            const guitarPan = { type: 'setTrackPan' as const, payload: { trackId: 'track-guitar', pan: 20 } };
            const vocalGain = { type: 'setTrackGain' as const, payload: { trackId: 'track-vocal', gain: 0.5 } };
            const muteCreatedNoWait = {
                type: 'muteTrack' as const,
                payload: { trackId: 'track-created-no-wait', muted: true },
            };
            const pendingActions = [addNoWait, guitarPan, vocalGain];

            expect(
                validateRefinedProposalActions({
                    pendingActions,
                    actions: [addNoWait, vocalGain, muteCreatedNoWait],
                    prompt: 'Remove the guitar pan and mute No Wait',
                    context: STORED_CONTEXT,
                    createdObject: proposalCommandShape.createdObject,
                    readRemoval: readStoredCardRemoval,
                })
            ).toEqual({ status: 'valid' });

            expect(
                validateRefinedProposalActions({
                    pendingActions,
                    actions: [addNoWait, vocalGain],
                    prompt: 'Remove the guitar pan, no wait',
                    context: STORED_CONTEXT,
                    createdObject: proposalCommandShape.createdObject,
                    readRemoval: readStoredCardRemoval,
                })
            ).toEqual({
                status: 'refused',
                reason: expect.stringContaining('"no wait" beside a removal'),
            });
        });

        it('keeps "remove the Vocals gain, actually, no changes to Bass" valid while refusing trailing ", actually, no"', () => {
            const vocalsCut = { type: 'setTrackGain' as const, payload: { trackId: 'track-vocals', deltaDb: -3 } };
            const bassCut = { type: 'setTrackGain' as const, payload: { trackId: 'track-bass', deltaDb: -2 } };

            expect(
                readStoredCardRemoval({
                    prompt: 'remove the Vocals gain, actually, no changes to Bass',
                    command: vocalsCut,
                    pendingActions: [vocalsCut, bassCut],
                    actions: [bassCut],
                    context: CONTEXT,
                })
            ).toEqual({ status: 'removes' });

            expect(
                readStoredCardRemoval({
                    prompt: 'remove the Vocals gain, actually, no',
                    command: vocalsCut,
                    pendingActions: [vocalsCut, bassCut],
                    actions: [bassCut],
                    context: CONTEXT,
                }).status
            ).toBe('ambiguous');
        });

        it('removes a non-creation command when a sibling pending creation shares an existing device or track name', () => {
            const EQ_CONTEXT = projectContext([
                projectTrack('track-vocals', 'Vocals', {
                    deviceCount: 1,
                    devices: [{ id: 'dev-eq-1', type: 'eq', name: 'EQ', bypassed: false, parameters: [] }],
                }),
                projectTrack('track-bass', 'Bass'),
            ]);
            const addEq = { type: 'addDevice' as const, payload: { trackId: 'track-bass', deviceType: 'eq' } };
            const bypassEq = { type: 'bypassDevice' as const, payload: { deviceId: 'dev-eq-1', bypassed: true } };
            const addVocalsBus = { type: 'createBus' as const, payload: { name: 'Vocals' } };
            const vocalsPan = { type: 'setTrackPan' as const, payload: { trackId: 'track-vocals', pan: 20 } };

            expect(
                validateRefinedProposalActions({
                    pendingActions: [addEq, bypassEq],
                    actions: [addEq],
                    prompt: 'remove the EQ bypass',
                    context: EQ_CONTEXT,
                    createdObject: proposalCommandShape.createdObject,
                    readRemoval: readStoredCardRemoval,
                })
            ).toEqual({ status: 'valid' });

            expect(
                validateRefinedProposalActions({
                    pendingActions: [addVocalsBus, vocalsPan],
                    actions: [addVocalsBus],
                    prompt: 'remove the Vocals pan',
                    context: EQ_CONTEXT,
                    createdObject: proposalCommandShape.createdObject,
                    readRemoval: readStoredCardRemoval,
                })
            ).toEqual({ status: 'valid' });

            expect(
                validateRefinedProposalActions({
                    pendingActions: [vocalsPan, bypassEq],
                    actions: [],
                    prompt: 'remove the Vocals pan and the EQ bypass',
                    context: EQ_CONTEXT,
                    createdObject: proposalCommandShape.createdObject,
                    readRemoval: readStoredCardRemoval,
                })
            ).toEqual({ status: 'valid' });

            expect(
                validateRefinedProposalActions({
                    pendingActions: [vocalsPan, bypassEq],
                    actions: [vocalsPan],
                    prompt: 'remove the bypass of EQ',
                    context: EQ_CONTEXT,
                    createdObject: proposalCommandShape.createdObject,
                    readRemoval: readStoredCardRemoval,
                })
            ).toEqual({ status: 'valid' });

            const vocalsPanCall: ProviderCall = {
                name: 'setTrackPan',
                arguments: { trackId: 'track-vocals', pan: 20 },
            };
            const bypassEqCall: ProviderCall = {
                name: 'bypassDevice',
                arguments: { deviceId: 'dev-eq-1', bypassed: true },
            };
            const eqBasisOutcome = refine(
                { prompt: 'pan Vocals 20 right and bypass EQ', calls: [vocalsPanCall, bypassEqCall] },
                'remove the EQ bypass',
                [vocalsPanCall],
                EQ_CONTEXT
            );
            expect(commandsOf(eqBasisOutcome)).toEqual([{ type: 'setTrackPan', trackId: 'track-vocals', pan: 20 }]);
        });
    });

    it.each([
        ['rename Bass to "Re"', [vocalsBy(-3), snareBy(-2), rename('Re')]],
        ['rename Bass to "To"', [vocalsBy(-3), snareBy(-2), rename('To')]],
        ['rename Bass to «Bass»', [vocalsBy(-3), snareBy(-2), rename('Bass')]],
        ['add an audio track named "Audio"', [vocalsBy(-3), snareBy(-2), addAudioTrack('Audio')]],
    ] as const)(
        'grounds %j when the stated name matches an earlier prefix or word in the clause',
        (refinement, calls) => {
            expect(outcomeOf(refine(P1_CARD, refinement, calls)).status).toBe('grounded');
        }
    );

    it('asks when a stated new name is followed by a trailing retraction sharing its words', () => {
        const result = refine(P1_CARD, 'add an audio track named "Forget That", forget that', [
            vocalsBy(-3),
            snareBy(-2),
            addAudioTrack('Forget That'),
        ]);

        expect(result.status).not.toBe('grounded');
    });

    it.each([
        'turn Vocals down 3 dB, turn Snare down 2 dB, mute Bass oops',
        'turn Vocals down 3 dB, turn Snare down 2 dB, mute Bass\toops',
        'turn Vocals down 3 dB, turn Snare down 2 dB, mute Bass no wait',
    ])('refuses or asks an addition ending with a bare retraction in %j', (refinement) => {
        const result = refine(P1_CARD, refinement, [vocalsBy(-3), snareBy(-2), bassMute]);

        expect(result.status).not.toBe('grounded');
    });

    it.each([
        'set Vocals gain to 80% in the chorus',
        'set Vocals gain to 80% only for now',
        'set Vocals gain to 80% oops',
    ])('refuses non-dB gain refinement with trailing qualifier or retraction %j', (refinement) => {
        const result = refine(GAIN_CARD, refinement, [vocalsGain(0.8)]);

        expect(result.status).not.toBe('grounded');
    });

    it('grounds a trailing exclamation mark on a value clause', () => {
        expect(outcomeOf(refine(P0_CARD, 'make it 4 dB!', [vocalsBy(-4)])).status).toBe('grounded');
    });

    it.each([
        ['rename Bass to "Kick" - forget that', [vocalsBy(-3), snareBy(-2), rename('Kick')]],
        ['rename Bass to "Kick", scratch that', [vocalsBy(-3), snareBy(-2), rename('Kick')]],
        ['rename Bass to Kick-In - forget that', [vocalsBy(-3), snareBy(-2), rename('Kick-In')]],
    ] as const)('still asks the retraction in %j', (refinement, calls) => {
        expect(outcomeOf(refine(P1_CARD, refinement, calls)).status).not.toBe('grounded');
    });

    it.each(['in the chorus', 'only for now', 'over 4 bars'])('asks the qualifier %j after a comma', (qualifier) => {
        for (const text of [`make it 4 dB, ${qualifier}`, `make it 4 dB ${qualifier}`]) {
            expect(outcomeOf(refine(P0_CARD, text, [vocalsBy(-4)])).status).not.toBe('grounded');
        }
    });

    it.each([
        ['rename Bass to "Cafe\u0301"', 'Caf\u00E9'],
        ['rename Bass to Cafe\u0301', 'Caf\u00E9'],
        ['rename Bass to "Caf\u00E9"', 'Cafe\u0301'],
    ] as const)('grounds NFC/NFD accented stated name in %j against call name %j', (refinement, targetName) => {
        expect(outcomeOf(refine(P1_CARD, refinement, [vocalsBy(-3), snareBy(-2), rename(targetName)])).status).toBe(
            'grounded'
        );
    });

    it.each(['make it 2 dB, ???', 'make it 2 dB, !'])(
        'asks instead of consuming standalone punctuation clause in %j',
        (refinement) => {
            expect(outcomeOf(refine(P0_CARD, refinement, [vocalsBy(-2)])).status).not.toBe('grounded');
        }
    );

    it('still grounds a trailing exclamation mark on a linear-gain value clause ("80%!")', () => {
        expect(outcomeOf(refine(GAIN_CARD, '80%!', [vocalsGain(0.8)])).status).toBe('grounded');
    });

    it.each([
        ['mute Bass, never mind', { prompt: 'mute Bass', calls: [bassMute] }, [bassMute], 'never mind'],
        ["mute Bass, don't do that", { prompt: 'mute Bass', calls: [bassMute] }, [bassMute], "don't do that"],
        ['never mind', { prompt: 'mute Bass', calls: [bassMute] }, [bassMute], 'never mind'],
        ['turn Vocals down, never mind', P0_CARD, [vocalsBy(-3)], 'never mind'],
        ['turn Vocals down, not too loud, never mind', P0_CARD, [vocalsBy(-3)], 'never mind'],
    ] as const)(
        'asks %j when a negation-word cancellation cue trails a restatement or stands alone',
        (refinement, card, calls, asked) => {
            expect(outcomeOf(refine(card, refinement, calls))).toEqual({
                status: 'clarify',
                said: expect.stringContaining(`"${asked}" says what not to do`),
            });
        }
    );
});
