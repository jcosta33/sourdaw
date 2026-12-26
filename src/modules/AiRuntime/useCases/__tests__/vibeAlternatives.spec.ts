import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { captureProjectRevision, settlePendingProjectWritesAndCaptureRevision } from '#/modules/CrdtDocument/useCases';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';
import { updateWorkspaceState } from '#/modules/WorkspaceShell/useCases';

import {
    BASS_ID,
    BRIEF_REVISION,
    DRUMS_ID,
    VOCAL_ID,
    briefIntake,
    cardContent,
    editBrief,
    liveBriefRevision,
    proposeBrief,
    proposedCards,
    renderTrack,
    requireOnlyProposedCard,
    resetVibeRunFixture,
    scriptPlanningTurns,
    sendChatMessage,
    tearDownVibeRunFixture,
    trackDeviceTypes,
    type Confirmation,
    type ScriptedPlanningTurn,
} from '../../__tests__/vibeRunWorkflowFixture';
import { type BriefReading } from '../../models/BriefReading';
import { type ProjectContextProductionBrief } from '../../models/ProjectContext';
import { chatStore } from '../../stores/chatStore';
import {
    getPendingActionConfirmation,
    pendingActionConfirmationStore,
} from '../../stores/pendingActionConfirmationStore';
import { readScheduledVibeRunPlan } from '../../validators/readScheduledVibeRunPlan';
import { pendingActionResourceSettlement } from '../agentRequestOrchestration/pendingActionResourceSettlement';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentWorkBudget } from '../agentWorkBudget';
import { toggleChat } from '../aiPanelActions/toggleChat';
import { agentRunCancellation } from '../cancelAgentRun';
import { cancelPendingChatActions } from '../cancelPendingChatActions';
import { chooseVibeBriefReading } from '../chooseVibeBriefReading';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { executeBriefCompile } from '../executeBriefCompile';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { getBriefMixIntentCatalog } from '../getBriefMixIntentCatalog';
import { getProjectContext } from '../getProjectContext';
import { BRIEF_ALTERNATIVE_NAME_MAX_LENGTH } from '../readBriefMixAlternatives';
import { readBriefMixIntent } from '../readBriefMixIntent';
import { reproposePendingChatActions } from '../reproposePendingChatActions';
import { planVibeRunSchedule } from '../vibeRun/planVibeRunSchedule';
import { prepareVibeRunSchedule } from '../vibeRun/prepareVibeRunSchedule';
import { readOpposingBriefAlternatives } from '../vibeRun/readOpposingBriefAlternatives';

registerDeviceEnginePorts();
registerSupportingServicePorts();

/**
 * A request whose characters admit more than one reading puts the readings on its brief card and
 * plans nothing; choosing one plans exactly that reading in the same run, with no provider turn.
 */
const runtimeMocks = vi.hoisted(() => ({ backend: { value: 'cloud' } }));

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({
    getBackendChain: () => [runtimeMocks.backend.value],
}));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({
    resolveBackend: () => runtimeMocks.backend.value,
}));

vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({
    isWebLlmLoaded: () => true,
}));

vi.mock('../../repositories/cloudLlm/getCloudProviderInfo', () => ({
    getCloudProviderInfo: () => ({ provider: 'openai', model: 'hosted-model', baseUrl: 'https://api.openai.com/v1' }),
}));

vi.mock('../llmOrchestration/inference', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../llmOrchestration/inference')>()),
    generateToolPlanningOutcome: vi.fn(async () => {
        throw new Error('Unscripted provider planning request.');
    }),
}));

const planning = vi.hoisted(() => ({ afterPlanned: null as (() => Promise<void>) | null }));

// The planner itself runs for real; a case may land its own project edit once the plan has resolved.
vi.mock('../vibeRun/planBriefVibeRun', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../vibeRun/planBriefVibeRun')>();
    return {
        ...actual,
        planBriefVibeRun: async (...args: Parameters<typeof actual.planBriefVibeRun>) => {
            const planned = await actual.planBriefVibeRun(...args);
            await planning.afterPlanned?.();
            return planned;
        },
    };
});

/**
 * Every authored recipe costs well over a few commands, and a target takes at most one batch of them,
 * so five characters never plan together on the authored catalogue. A case that needs many characters
 * on one target turns this on to plan each recipe as its first device with its first parameter.
 */
const cheapRecipes = vi.hoisted(() => ({ enabled: false }));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        getMixRecipeCatalog: () => {
            const catalog = actual.getMixRecipeCatalog();
            if (!cheapRecipes.enabled) {
                return catalog;
            }
            return {
                ...catalog,
                recipes: catalog.recipes.map((recipe) => ({
                    ...recipe,
                    steps: recipe.steps
                        .slice(0, 1)
                        .map((step) => ({ ...step, parameters: step.parameters.slice(0, 1) })),
                })),
            };
        },
    };
});

const audio = vi.hoisted(() => ({
    renderTrackSubgraphOffline: vi.fn(),
    renderOffline: vi.fn(),
    renderOfflineInput: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ...audio,
}));

beforeEach(() => {
    resetVibeRunFixture(audio, runtimeMocks.backend);
});

afterEach(() => {
    planning.afterPlanned = null;
    cheapRecipes.enabled = false;
    tearDownVibeRunFixture();
});

const AMBIGUOUS_PROMPT = 'make this mix warmer';
const THREE_READINGS = [
    { name: 'Darker top end', requestedDescriptors: ['dark'] },
    { name: 'More low-mid body', requestedDescriptors: ['warm'] },
    { name: 'Gentle saturation', requestedDescriptors: ['vintage', 'warm'] },
];
const PROTECTIVE_CLAUSE = 'keep it warm';

function mixIntentWith(alternatives: unknown, requestedDescriptors: readonly string[] = []) {
    return { catalogId: getBriefMixIntentCatalog().catalogId, requestedDescriptors, alternatives };
}

function compileTurn(mixIntent: unknown, constraints?: unknown): ScriptedPlanningTurn {
    const args: Record<string, unknown> = { vision: 'A warmer mix', mixIntent };
    if (constraints !== undefined) {
        args.constraints = constraints;
    }
    return () => [
        {
            id: 'brief-compile',
            name: 'brief.compile',
            arguments: args,
        },
    ];
}

/** Sends the request through the scripted brief route and returns the one card it proposes. */
async function ask(
    mixIntent: unknown,
    prompt = AMBIGUOUS_PROMPT,
    constraints?: unknown
): Promise<{ card: Confirmation; providerTurns: () => number }> {
    const requests = scriptPlanningTurns([briefIntake, compileTurn(mixIntent, constraints), proposeBrief]);
    await sendChatMessage(prompt);
    return { card: requireOnlyProposedCard(), providerTurns: () => requests.length };
}

function readingsOf(card: Confirmation) {
    return card.approvalSnapshot.briefReadings?.readings ?? [];
}

function readingIdOf(card: Confirmation, name: string): string {
    const reading = readingsOf(card).find((candidate) => candidate.name === name);
    if (reading === undefined) {
        throw new TypeError(`Expected the card to offer a reading named ${name}`);
    }
    return reading.id;
}

function scheduledDescriptors(runId: string): string[][] {
    const schedule = agentRunLifecycle.get(runId)?.plan?.batchSchedule;
    if (schedule?.kind !== 'vibe-run') {
        return [];
    }
    const plan: { batches: { objective: { descriptors: string[] } }[] } = JSON.parse(schedule.serializedPlan);
    return plan.batches.map((batch) => batch.objective.descriptors);
}

/** A live run the way the loop holds one while it calls `brief.compile`. */
function createLiveRun(limits: Record<string, number> = {}): string {
    const runId = `run-${crypto.randomUUID()}`;
    agentRunLifecycle.create({
        runId,
        request: AMBIGUOUS_PROMPT,
        mode: 'macro',
        createdRevision: captureProjectRevision(),
        budgets: { limits, consumed: {} },
    });
    return runId;
}

/** What the pre-measurement stage plans for these characters on the live project: the plan a reading must retain. */
function preparedFor(runId: string, brief: ProjectContextProductionBrief, descriptors: readonly string[]) {
    const mixIntent = readBriefMixIntent({
        catalogId: getBriefMixIntentCatalog().catalogId,
        requestedDescriptors: descriptors,
    });
    if (mixIntent === null) {
        throw new TypeError('Expected the characters to be a selection from the live catalogue');
    }
    const context = getProjectContext();
    const prepared = prepareVibeRunSchedule({
        prompt: AMBIGUOUS_PROMPT,
        context,
        reading: { constraints: [], unsupported: [] },
        brief,
        mixIntent,
        runId,
        priorReceipts: agentRunLifecycle.get(runId)?.plan?.applicationToolReceipts ?? [],
    });
    if (prepared.status !== 'prepared') {
        throw new TypeError(`Expected ${descriptors.join(', ')} to prepare a plan, got ${prepared.status}`);
    }
    return prepared;
}

type PlanBatchShape = { targetIds: readonly string[]; commandCount: number; targets: readonly unknown[] };

/** The batches' targets, recipes, expected deltas and command counts: what a plan stands for. */
function planShape(batches: readonly PlanBatchShape[]) {
    return batches.map(({ targetIds, commandCount, targets }) => ({ targetIds, commandCount, targets }));
}

function requireOffer(card: Confirmation) {
    const offer = card.approvalSnapshot.briefReadings;
    if (offer === undefined) {
        throw new TypeError('Expected the card to offer readings');
    }
    return offer;
}

describe('a brief request whose characters admit more than one reading', () => {
    it.each([
        ['two readings', THREE_READINGS.slice(0, 2)],
        ['three readings', THREE_READINGS],
    ])('offers %s on the brief card and plans and measures nothing', async (_label, alternatives) => {
        const { card, providerTurns } = await ask(mixIntentWith(alternatives));

        expect(readingsOf(card).map(({ name, descriptors }) => ({ name, descriptors }))).toEqual(
            alternatives.map(({ name, requestedDescriptors }) => ({ name, descriptors: requestedDescriptors }))
        );
        expect(new Set(readingsOf(card).map((reading) => reading.id)).size).toBe(alternatives.length);
        expect(card.actions.map((action) => action.type)).toEqual(['setProductionBrief']);
        const run = agentRunLifecycle.get(card.runId);
        expect(run?.plan?.batchSchedule).toBeUndefined();
        expect(card.approvalSnapshot.batchPosition).toBeUndefined();
        expect(audio.renderTrackSubgraphOffline).not.toHaveBeenCalled();
        expect(audio.renderOffline).not.toHaveBeenCalled();
        expect(providerTurns()).toBe(3);
        expect(liveBriefRevision()).toBe(BRIEF_REVISION);
        const content = cardContent(card);
        for (const { name, requestedDescriptors } of alternatives) {
            expect(content.split('\n')).toContain(`- ${name}: ${requestedDescriptors.join(', ')}`);
        }
        expect(content).toMatch(/more than one way/u);
        expect(content.split('\n')).toContain(
            'Confirm records the brief only. Choosing a reading runs the plan shown for it; a track measured silent after the choice is left out.'
        );
        expect(getAgentApprovalView({ confirmationId: card.id })?.readings.map((reading) => reading.name)).toEqual(
            alternatives.map(({ name }) => name)
        );
    });

    it('retains, on each reading, exactly the plan the pre-measurement stage makes for its characters', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        const offer = requireOffer(card);

        for (const reading of offer.readings) {
            const expected = preparedFor(card.runId, offer.brief, reading.descriptors);
            expect(reading.plan.batches.length).toBeGreaterThan(0);
            expect(reading.plan.planDigest).toBe(expected.planDigest);
            expect(planShape(reading.plan.batches)).toEqual(planShape(expected.batches));
        }
        const view = getAgentApprovalView({ confirmationId: card.id })?.readings ?? [];
        expect(view.map((reading) => reading.name)).toEqual(THREE_READINGS.map(({ name }) => name));
        for (const [position, reading] of offer.readings.entries()) {
            const lines = view[position]?.planLines ?? [];
            expect(lines[0]).toMatch(/^Batch 2 of \d+: /u);
            for (const trackId of reading.plan.batches.flatMap((batch) => batch.targetIds)) {
                const trackName = reading.plan.trackNames[trackId] ?? trackId;
                expect(lines.some((line) => line.startsWith(`${trackName}: `))).toBe(true);
            }
        }
        const [first, second] = offer.readings;
        expect(planShape(first?.plan.batches ?? [])).not.toEqual(planShape(second?.plan.batches ?? []));
        expect(first?.plan.planDigest).not.toBe(second?.plan.planDigest);
    });

    it("states each reading's plan in these exact lines on the real approval view", async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));

        const planLines = getAgentApprovalView({ confirmationId: card.id })?.readings.map(
            (reading) => reading.planLines
        );

        expect(planLines).toEqual([
            [
                'Batch 2 of 4: dark drums',
                'Drums: Cymbal shelf and attack region pulled down. Expected: spectral centroid down, frequency-band energy (presence) down.',
                'Batch 3 of 4: dark vocal',
                'Vocal: Upper shelf cut with an upper-mid dip. Expected: spectral centroid down, frequency-band energy (presence) down.',
                'Batch 4 of 4: dark bass',
                'Bass: Harmonic top removed above the note region. Expected: frequency-band energy (bass) up, frequency-band energy (high-mid) down.',
            ],
            [
                'Batch 2 of 4: warm drums',
                'Drums: Shell weight lifted, cymbal shelf eased. Expected: frequency-band energy (bass) up, spectral centroid down.',
                'Batch 3 of 4: warm vocal',
                'Vocal: Chest-register lift with a softened upper shelf. Expected: frequency-band energy (bass) up, spectral centroid down.',
                'Batch 4 of 4: warm bass',
                'Bass: Fundamental weight with string noise eased. Expected: frequency-band energy (bass) up, spectral centroid down.',
            ],
            [
                'Batch 2 of 4: warm and vintage drums',
                'Drums: Shell weight lifted, cymbal shelf eased, Saturated body with reduced bandwidth. Expected: frequency-band energy (bass) up, spectral centroid down, crest factor down, frequency-band energy (air) down.',
                'Batch 3 of 4: warm and vintage vocal',
                'Vocal: Chest-register lift with a softened upper shelf, Low-drive saturation under a rolled top end. Expected: frequency-band energy (bass) up, spectral centroid down, crest factor down, frequency-band energy (air) down.',
                'Batch 4 of 4: warm and vintage bass',
                'Bass: Fundamental weight with string noise eased, Harmonic drive with the top rolled away. Expected: frequency-band energy (bass) up, spectral centroid down, crest factor down, frequency-band energy (air) down.',
            ],
        ]);
    });

    it('keeps the readings, their plans and their choice after the chat is closed and reopened', async () => {
        updateWorkspaceState({ chatPanelOpen: true });
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        const before = getAgentApprovalView({ confirmationId: card.id })?.readings;

        toggleChat();
        expect(workspaceStore.value?.chatPanelOpen).toBe(false);
        toggleChat();
        expect(workspaceStore.value?.chatPanelOpen).toBe(true);

        const after = getAgentApprovalView({ confirmationId: card.id })?.readings;
        expect(before?.map((reading) => reading.name)).toEqual(THREE_READINGS.map(({ name }) => name));
        expect(after).toEqual(before);
        expect(requireOnlyProposedCard().id).toBe(card.id);
        updateWorkspaceState({ chatPanelOpen: false });
        await expect(
            chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, 'More low-mid body') })
        ).resolves.toEqual({ status: 'chosen' });
    });

    it('is inert: offering the readings renders, measures, reserves and writes nothing, and asks no provider', async () => {
        const revision = captureProjectRevision();
        const history = structuredClone(undoHistoryStore.value);
        const { card, providerTurns } = await ask(mixIntentWith(THREE_READINGS));

        expect(readingsOf(card)).toHaveLength(3);
        expect(audio.renderTrackSubgraphOffline).not.toHaveBeenCalled();
        expect(audio.renderOffline).not.toHaveBeenCalled();
        expect(audio.renderOfflineInput).not.toHaveBeenCalled();
        // The brief turn is the only provider traffic: intake, compile, propose.
        expect(providerTurns()).toBe(3);
        const consumed = agentRunLifecycle.get(card.runId)?.budgets.consumed ?? {};
        expect(consumed.maxRenderJobs ?? 0).toBe(0);
        expect(consumed.localAnalysis ?? 0).toBe(0);
        expect(agentRunLifecycle.get(card.runId)?.plan?.applicationToolReceipts?.map((r) => r.origin)).not.toContain(
            'application-verification'
        );
        expect(captureProjectRevision()).toBe(revision);
        expect(undoHistoryStore.value).toEqual(history);
        expect(liveBriefRevision()).toBe(BRIEF_REVISION);
    });

    it('records only the brief when Confirm is chosen over every reading, and plans no batch', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));

        await expect(confirmPendingChatActions({ confirmationId: card.id })).resolves.toEqual({ status: 'executed' });

        expect(liveBriefRevision()).toBe(BRIEF_REVISION + 1);
        expect(proposedCards()).toEqual([]);
        expect(audio.renderTrackSubgraphOffline).not.toHaveBeenCalled();
    });
});

describe('a single selection whose characters oppose', () => {
    const OPPOSING_PROMPT = 'make the vocals warm and tight';
    const OPPOSING_CHARACTERS = ['warm', 'tight'];
    const OPPOSING_SELECTION = mixIntentWith(undefined, OPPOSING_CHARACTERS);

    function compileOpposing(characters: readonly string[], prompt: string, runId: string, constraints?: unknown) {
        const args: Record<string, unknown> = {
            vision: 'A tight, warm vocal',
            mixIntent: mixIntentWith(undefined, characters),
        };
        if (constraints !== undefined) {
            args.constraints = constraints;
        }
        return executeBriefCompile({
            call: {
                id: 'brief-compile',
                name: 'brief.compile',
                arguments: args,
            },
            callId: 'brief-compile',
            turn: 2,
            revision: captureProjectRevision(),
            prompt,
            context: getProjectContext(),
            sourceRunId: runId,
            isBriefOffered: true,
            isBriefRequested: () => true,
        });
    }

    /** What the pooled run, planned on the characters the request retained, refuses with. */
    function refusalOfPooledRun(
        result: ReturnType<typeof compileOpposing>,
        characters: readonly string[],
        prompt: string,
        runId: string
    ): string {
        const brief = result.composedBrief;
        const mixIntent = readBriefMixIntent({
            catalogId: getBriefMixIntentCatalog().catalogId,
            requestedDescriptors: characters,
        });
        if (brief === null || mixIntent === null) {
            throw new TypeError('Expected a composed brief and a selection from the live catalogue');
        }
        const prepared = prepareVibeRunSchedule({
            prompt,
            context: getProjectContext(),
            reading: result.constraintReading ?? { constraints: [], unsupported: [] },
            brief,
            mixIntent,
            runId,
            priorReceipts: [],
        });
        expect(prepared.status).toBe('unscheduled');
        return prepared.status === 'unscheduled' ? prepared.lines.join('\n') : '';
    }

    it('is offered as one reading per character, naming the band the two pull both ways', async () => {
        const { card } = await ask(OPPOSING_SELECTION, OPPOSING_PROMPT);

        expect(readingsOf(card).map(({ name, descriptors }) => ({ name, descriptors }))).toEqual([
            { name: 'warm', descriptors: ['warm'] },
            { name: 'tight', descriptors: ['tight'] },
        ]);
        expect(card.actions.map((action) => action.type)).toEqual(['setProductionBrief']);
        expect(agentRunLifecycle.get(card.runId)?.plan?.batchSchedule).toBeUndefined();
        expect(audio.renderTrackSubgraphOffline).not.toHaveBeenCalled();
        expect(cardContent(card).split('\n')).toEqual(
            expect.arrayContaining([
                "warm raises and tight lowers the vocal's bass band, so no one reading holds both.",
            ])
        );
    });

    it('names each reading by the characters it keeps apart, however many neutral characters sit beside the pair', async () => {
        cheapRecipes.enabled = true;
        const characters = ['warm', 'tight', 'wide', 'airy', 'glued', 'controlled'];
        const { card } = await ask(
            mixIntentWith(undefined, characters),
            'make the vocals warm and tight, wide, airy, glued and controlled'
        );

        expect(readingsOf(card).map(({ name, descriptors }) => ({ name, descriptors }))).toEqual([
            { name: 'warm', descriptors: ['warm', 'wide', 'airy', 'glued', 'controlled'] },
            { name: 'tight', descriptors: ['tight', 'wide', 'airy', 'glued', 'controlled'] },
        ]);
    });

    it('retains no requested characters beside the readings it derives, so a choice plans only the reading', () => {
        const result = compileOpposing(OPPOSING_CHARACTERS, OPPOSING_PROMPT, createLiveRun());

        expect(result.mixAlternatives?.map(({ name }) => name)).toEqual(['warm', 'tight']);
        expect(result.mixIntent?.requestedDescriptors).toEqual([]);
    });

    it('states a contradiction with a hold the request keeps without naming a pair, since no two characters pull', () => {
        const prompt = 'keep the vocal intimate and make it punchier';
        const runId = createLiveRun();
        const result = compileOpposing(['punchy'], prompt, runId, {
            constraints: [
                {
                    constraintId: 'vocal-intimacy-v1',
                    clause: 'keep the vocal intimate',
                    scope: { kind: 'tracks', trackIds: [VOCAL_ID] },
                    protection: { kind: 'exclude-dimension', dimension: 'ambience' },
                },
            ],
            unsupported: [],
        });

        expect(result.mixAlternatives).toBeUndefined();
        expect(refusalOfPooledRun(result, ['punchy'], prompt, runId)).toContain(
            'would be asked to move a metric one way and another, or to move one the request holds'
        );
    });

    it('offers the original warm and bright readings within the name cap beside neutral characters', () => {
        cheapRecipes.enabled = true;
        const characters = ['warm', 'bright', 'intimate', 'controlled', 'glued'];
        const result = compileOpposing(
            characters,
            'make the bass warm, bright, intimate, controlled and glued',
            createLiveRun()
        );

        const names = result.mixAlternatives?.map(({ name }) => name);
        expect(names).toEqual(['warm', 'bright']);
        expect(names?.every((name) => name.length <= BRIEF_ALTERNATIVE_NAME_MAX_LENGTH)).toBe(true);
    });

    it('offers a reading whose name is exactly as long as a card holds', () => {
        cheapRecipes.enabled = true;
        const characters = ['warm', 'dark', 'vintage', 'controlled', 'tight', 'bright', 'airy', 'thin'];
        const prompt = 'make the vocals warm, dark, vintage, controlled, tight, bright, airy and thin';
        const result = compileOpposing(characters, prompt, createLiveRun());

        const names = result.mixAlternatives?.map(({ name }) => name);
        expect(names).toEqual(['warm and dark and vintage and thin', 'controlled and tight and bright and airy']);
        expect(names?.[1]).toHaveLength(BRIEF_ALTERNATIVE_NAME_MAX_LENGTH);
        expect(result.mixIntent?.requestedDescriptors).toEqual([]);
    });

    it('derives no readings, and keeps the selection, when the characters oppose nothing', () => {
        const characters = ['warm', 'wide'];
        const result = compileOpposing(characters, 'make the vocals warm and wide', createLiveRun());

        expect(result.receipt.status).toBe('success');
        expect(result.mixAlternatives).toBeUndefined();
        expect(result.mixIntent?.requestedDescriptors).toEqual(characters);
    });

    it('derives no readings when a protection the request states names an object that is not in the project', () => {
        const prompt = `${OPPOSING_PROMPT}, and leave the Ghost track alone`;
        const result = compileOpposing(OPPOSING_CHARACTERS, prompt, createLiveRun());
        expect(result.mixAlternatives).toBeUndefined();
        expect(result.mixIntent?.requestedDescriptors).toEqual(OPPOSING_CHARACTERS);
    });

    it('derives no readings when a held-state word the protection reader cannot read stands in the request', () => {
        const prompt = `${OPPOSING_PROMPT}, and keep the Overall Level locked`;
        const result = compileOpposing(OPPOSING_CHARACTERS, prompt, createLiveRun());

        expect(result.mixAlternatives).toBeUndefined();
        expect(result.mixIntent?.requestedDescriptors).toEqual(OPPOSING_CHARACTERS);
    });

    it('schedules no batch, saying the held-state protection is unread, for a request holding one', () => {
        const prompt = `${OPPOSING_PROMPT}, and keep the Overall Level locked`;
        const runId = createLiveRun();
        const result = compileOpposing(['warm'], prompt, runId);

        expect(refusalOfPooledRun(result, ['warm'], prompt, runId)).toBe(
            'No batches were scheduled after the brief: unread held-state original-request protection: "keep the Overall Level locked".'
        );
    });

    it('reads no opposing readings for a request holding an unread held clause, whatever the later planning refuses', () => {
        // Called directly: through `executeBriefCompile` the derived readings are also planned, and that planning
        // refuses an unread held clause itself, so only a direct call shows this reader's own gate.
        const result = compileOpposing(OPPOSING_CHARACTERS, OPPOSING_PROMPT, createLiveRun());
        const brief = result.composedBrief;
        const mixIntent = readBriefMixIntent({
            catalogId: getBriefMixIntentCatalog().catalogId,
            requestedDescriptors: OPPOSING_CHARACTERS,
        });
        if (brief === null || mixIntent === null) {
            throw new TypeError('Expected a composed brief and a selection from the live catalogue');
        }
        const read = (prompt: string) =>
            readOpposingBriefAlternatives({ prompt, context: getProjectContext(), brief, mixIntent });

        expect(read(OPPOSING_PROMPT).map(({ name }) => name)).toEqual(['warm', 'tight']);
        expect(read(`${OPPOSING_PROMPT}, and keep the Overall Level locked`)).toEqual([]);
    });

    it('plans only the chosen character when a reading is chosen', async () => {
        const { card } = await ask(OPPOSING_SELECTION, OPPOSING_PROMPT);

        await expect(
            chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, 'tight') })
        ).resolves.toEqual({ status: 'chosen' });

        expect(scheduledDescriptors(card.runId)).toEqual([['tight'], ['tight'], ['tight']]);
    });

    it('omits derived readings that exceed twelve renders and offers the warm reading that fits', () => {
        const characters = ['warm', 'tight', 'bright'];
        const runId = createLiveRun({ maxRenderJobs: 12 });
        const result = compileOpposing(characters, 'make this mix warm, tight and bright', runId);

        expect(result.receipt.status).toBe('success');
        expect(
            result.mixAlternatives?.map(({ name, requestedDescriptors }) => ({ name, requestedDescriptors }))
        ).toEqual([{ name: 'warm', requestedDescriptors: ['warm'] }]);
        expect(result.mixIntent?.requestedDescriptors).toEqual([]);
    });

    it('omits a derived reading no authored recipe plans and offers the reading that plans', async () => {
        const schedule = await import('../vibeRun/prepareVibeRunSchedule');
        const prepare = schedule.prepareVibeRunSchedule;
        vi.spyOn(schedule, 'prepareVibeRunSchedule').mockImplementation((input) => {
            if (
                input.mixIntent.requestedDescriptors.length === 1 &&
                input.mixIntent.requestedDescriptors[0] === 'warm'
            ) {
                return { status: 'none' };
            }
            return prepare(input);
        });

        const result = compileOpposing(OPPOSING_CHARACTERS, OPPOSING_PROMPT, createLiveRun());

        expect(result.receipt.status).toBe('success');
        expect(
            result.mixAlternatives?.map(({ name, requestedDescriptors }) => ({ name, requestedDescriptors }))
        ).toEqual([{ name: 'tight', requestedDescriptors: ['tight'] }]);
        expect(result.mixIntent?.requestedDescriptors).toEqual([]);
    });

    it('refuses the run, naming the pair, when no reading fits the run', () => {
        const runId = createLiveRun({ maxRenderJobs: 1 });
        const result = compileOpposing(OPPOSING_CHARACTERS, OPPOSING_PROMPT, runId);
        expect(result.receipt.status).toBe('success');
        expect(result.mixAlternatives).toBeUndefined();
        expect(result.mixIntent?.requestedDescriptors).toEqual(OPPOSING_CHARACTERS);
        expect(refusalOfPooledRun(result, OPPOSING_CHARACTERS, OPPOSING_PROMPT, runId)).toContain(
            "would be asked to move a metric one way and another: warm raises and tight lowers the vocal's bass band"
        );
    });

    it('refuses the run, naming the pair, when a reading would need a name longer than a card holds', () => {
        cheapRecipes.enabled = true;
        // Two readings keep these apart: the first holds five contested characters, whose names join past the cap.
        const characters = ['warm', 'dark', 'thin', 'lo-fi', 'vintage', 'tight', 'bright', 'airy'];
        const prompt = 'make the vocals warm, dark, thin, lo-fi, vintage, tight, bright and airy';
        const runId = createLiveRun();
        const result = compileOpposing(characters, prompt, runId);

        expect(result.receipt.status).toBe('success');
        expect(result.mixAlternatives).toBeUndefined();
        expect(result.mixIntent?.requestedDescriptors).toEqual(characters);
        expect(refusalOfPooledRun(result, characters, prompt, runId)).toContain(
            "would be asked to move a metric one way and another: warm raises and tight lowers the vocal's bass band"
        );
    });
});

describe('an unambiguous brief request', () => {
    it.each([
        ['no alternatives key', undefined],
        ['null alternatives', null],
        ['an empty alternatives list', []],
    ])('offers no reading and plans directly with %s', async (_label, alternatives) => {
        const mixIntent = { catalogId: getBriefMixIntentCatalog().catalogId, requestedDescriptors: ['warm'] };
        const { card } = await ask(alternatives === undefined ? mixIntent : { ...mixIntent, alternatives });

        expect(card.approvalSnapshot.briefReadings).toBeUndefined();
        expect(getAgentApprovalView({ confirmationId: card.id })?.readings).toEqual([]);
        expect(card.approvalSnapshot.batchPosition).toEqual({ index: 1, total: 4 });
        expect(scheduledDescriptors(card.runId)).toEqual([['warm'], ['warm'], ['warm']]);
        expect(audio.renderTrackSubgraphOffline).toHaveBeenCalled();
    });
});

describe('the rules a reading list must meet', () => {
    function compileWith(
        mixIntent: unknown,
        prompt = AMBIGUOUS_PROMPT,
        sourceRunId: string | null = createLiveRun(),
        constraints?: unknown
    ) {
        const args: Record<string, unknown> = { vision: 'A warmer mix', mixIntent };
        if (constraints !== undefined) {
            args.constraints = constraints;
        }
        return executeBriefCompile({
            call: {
                id: 'brief-compile',
                name: 'brief.compile',
                arguments: args,
            },
            callId: 'brief-compile',
            turn: 2,
            revision: captureProjectRevision(),
            prompt,
            context: getProjectContext(),
            sourceRunId,
            isBriefOffered: true,
            isBriefRequested: () => true,
        });
    }

    it('accepts two valid readings, keeping the mix intent two-key', () => {
        const runId = createLiveRun();
        const result = compileWith(mixIntentWith(THREE_READINGS.slice(0, 2)), AMBIGUOUS_PROMPT, runId);

        expect(result.receipt.status).toBe('success');
        expect(result.mixIntent).toEqual({ catalogId: getBriefMixIntentCatalog().catalogId, requestedDescriptors: [] });
        expect(
            result.mixAlternatives?.map(({ name, requestedDescriptors }) => ({ name, requestedDescriptors }))
        ).toEqual(THREE_READINGS.slice(0, 2));
        const brief = result.composedBrief;
        if (brief === null) {
            throw new TypeError('Expected a composed brief');
        }
        for (const alternative of result.mixAlternatives ?? []) {
            const expected = preparedFor(runId, brief, alternative.requestedDescriptors);
            expect(alternative.plan.planDigest).toBe(expected.planDigest);
            expect(alternative.plan.constraintReading).toEqual({ constraints: [], unsupported: [] });
            expect(planShape(alternative.plan.batches)).toEqual(planShape(expected.batches));
        }
    });

    it('retains on each reading the structured perceptual constraints submitted with brief.compile', () => {
        const prompt = "make this mix warmer but don't make it louder";
        const expected = {
            constraints: [
                {
                    constraintId: 'loudness-not-raised-v1' as const,
                    clause: "don't make it louder",
                    scope: { kind: 'mix' as const },
                    protection: { kind: 'measured' as const },
                },
            ],
            unsupported: [],
        };

        const result = compileWith(mixIntentWith(THREE_READINGS.slice(0, 2)), prompt, createLiveRun(), expected);

        expect(result.receipt.status).toBe('success');
        expect(result.mixAlternatives).toHaveLength(2);
        for (const alternative of result.mixAlternatives ?? []) {
            expect(alternative.plan.constraintReading).toEqual(expected);
        }
    });

    it('offers no reading to a request without a live run, as a correctable failure', () => {
        for (const sourceRunId of [null, 'run-that-does-not-exist']) {
            const result = compileWith(mixIntentWith(THREE_READINGS.slice(0, 2)), AMBIGUOUS_PROMPT, sourceRunId);

            expect(result.commands).toBeNull();
            expect(result.mixAlternatives).toBeUndefined();
            expect(result.receipt).toMatchObject({
                status: 'failure',
                error: { code: 'invalid-tool-arguments', retryable: true },
            });
            expect(result.receipt.error?.safeMessage).toMatch(/no live run/u);
        }
    });

    it('refuses a reading whose plan does not fit the run, naming the reading and the budget', () => {
        const result = compileWith(
            mixIntentWith(THREE_READINGS.slice(0, 2)),
            AMBIGUOUS_PROMPT,
            createLiveRun({ maxRenderJobs: 1 })
        );

        expect(result.commands).toBeNull();
        expect(result.mixAlternatives).toBeUndefined();
        expect(result.receipt).toMatchObject({
            status: 'failure',
            error: { code: 'invalid-tool-arguments', retryable: true },
        });
        expect(result.receipt.error?.safeMessage).toMatch(/"Darker top end".*maxRenderJobs/u);
    });

    it.each([
        [
            'a fourth reading',
            mixIntentWith([...THREE_READINGS, { name: 'More air', requestedDescriptors: ['airy'] }]),
            /at most three/u,
        ],
        [
            'exactly one reading',
            mixIntentWith(THREE_READINGS.slice(0, 1)),
            /single reading belongs in requestedDescriptors/u,
        ],
        [
            'readings beside requested descriptors',
            mixIntentWith(THREE_READINGS.slice(0, 2), ['warm']),
            /requestedDescriptors must be empty/u,
        ],
        [
            'duplicate names, compared trimmed and case-insensitively',
            mixIntentWith([
                { name: 'Darker top end', requestedDescriptors: ['dark'] },
                { name: '  darker TOP end ', requestedDescriptors: ['warm'] },
            ]),
            /same name/u,
        ],
        [
            'a blank name',
            mixIntentWith([
                { name: '   ', requestedDescriptors: ['dark'] },
                { name: 'Body', requestedDescriptors: ['warm'] },
            ]),
            /needs a name/u,
        ],
        [
            'two readings with the same characters',
            mixIntentWith([
                { name: 'First', requestedDescriptors: ['warm', 'dark'] },
                { name: 'Second', requestedDescriptors: ['dark', 'warm'] },
            ]),
            /same characters/u,
        ],
        [
            'an unknown descriptor',
            mixIntentWith([
                { name: 'First', requestedDescriptors: ['sparkly'] },
                { name: 'Second', requestedDescriptors: ['warm'] },
            ]),
            /unknown character "sparkly"/u,
        ],
        [
            'a repeated descriptor inside one reading',
            mixIntentWith([
                { name: 'First', requestedDescriptors: ['warm', 'warm'] },
                { name: 'Second', requestedDescriptors: ['dark'] },
            ]),
            /repeats a character/u,
        ],
        [
            'an empty descriptor list',
            mixIntentWith([
                { name: 'First', requestedDescriptors: [] },
                { name: 'Second', requestedDescriptors: ['warm'] },
            ]),
            /at least one character/u,
        ],
        ['a reading that is not an object', mixIntentWith(['warm', 'dark']), /name and requestedDescriptors/u],
        ['an alternatives value that is not a list', mixIntentWith('warm or dark'), /list of readings/u],
    ])('refuses %s as a correctable failure naming the rule', (_label, mixIntent, rule) => {
        const result = compileWith(mixIntent);

        expect(result.commands).toBeNull();
        expect(result.mixAlternatives).toBeUndefined();
        expect(result.receipt).toMatchObject({
            status: 'failure',
            error: { code: 'invalid-tool-arguments', retryable: true },
        });
        expect(result.receipt.error?.safeMessage).toMatch(rule);
    });

    it('refuses a reading no authored recipe plans on this project, naming it', () => {
        // Every track is protected, so no recipe has a target left to serve: the same candidate
        // step a vibe run begins with yields no batch for any reading.
        const serving = compileWith(
            mixIntentWith([
                { name: 'Body', requestedDescriptors: ['warm'] },
                { name: 'Top', requestedDescriptors: ['dark'] },
            ])
        );
        expect(serving.receipt.status).toBe('success');

        const result = compileWith(
            mixIntentWith([
                { name: 'Nothing here', requestedDescriptors: ['dark'] },
                { name: 'Body', requestedDescriptors: ['warm'] },
            ]),
            'make this mix warmer but leave the Drums, the Vocal and the Bass alone'
        );

        expect(result.commands).toBeNull();
        expect(result.receipt).toMatchObject({
            status: 'failure',
            error: { code: 'invalid-tool-arguments', retryable: true },
        });
        expect(result.receipt.error?.safeMessage).toMatch(/"Nothing here".*no authored recipe that plans/u);
    });

    describe('when only a later reading cannot be planned', () => {
        const PLANS_ON_A_HI_HAT = { name: 'Darker top end', requestedDescriptors: ['dark'] };
        const NO_HI_HAT_RECIPE = { name: 'More low-mid body', requestedDescriptors: ['warm'] };
        const FITS_TWELVE_RENDERS = { name: 'Brighter', requestedDescriptors: ['bright'] };
        const NEEDS_SIXTEEN_RENDERS = { name: 'Airy and punchy', requestedDescriptors: ['airy', 'punchy'] };

        function expectRefusedNamingOnly(result: ReturnType<typeof compileWith>, named: RegExp, notNamed: string) {
            expect(result.commands).toBeNull();
            expect(result.mixAlternatives).toBeUndefined();
            expect(result.receipt).toMatchObject({
                status: 'failure',
                error: { code: 'invalid-tool-arguments', retryable: true },
            });
            const message = result.receipt.error?.safeMessage ?? '';
            expect(message).toMatch(named);
            expect(message).not.toContain(notNamed);
        }

        it('refuses a second reading no authored recipe plans, naming it, though the first plans', async () => {
            // Only a hi-hat is left to plan: the "dark" recipe serves one, the "warm" recipe serves kick, snare and toms.
            await executeAppAction({ type: 'renameTrack', payload: { trackId: DRUMS_ID, name: 'Hi-Hat' } });
            const leaveOthers = 'make this mix warmer but leave the Vocal and the Bass alone';
            const control = compileWith(
                mixIntentWith([PLANS_ON_A_HI_HAT, { name: 'Brighter', requestedDescriptors: ['bright'] }]),
                leaveOthers
            );
            expect(control.receipt.status).toBe('success');

            const result = compileWith(mixIntentWith([PLANS_ON_A_HI_HAT, NO_HI_HAT_RECIPE]), leaveOthers);

            expectRefusedNamingOnly(result, /"More low-mid body".*no authored recipe that plans/u, '"Darker top end"');
        });

        it('refuses a second reading that does not fit the run, naming it and the budget, though the first fits', () => {
            const limits = { maxRenderJobs: 12 };
            const control = compileWith(
                mixIntentWith([FITS_TWELVE_RENDERS, PLANS_ON_A_HI_HAT]),
                AMBIGUOUS_PROMPT,
                createLiveRun(limits)
            );
            expect(control.receipt.status).toBe('success');

            const result = compileWith(
                mixIntentWith([FITS_TWELVE_RENDERS, NEEDS_SIXTEEN_RENDERS]),
                AMBIGUOUS_PROMPT,
                createLiveRun(limits)
            );

            expectRefusedNamingOnly(result, /"Airy and punchy".*maxRenderJobs/u, '"Brighter"');
        });
    });
});

describe('choosing one reading of the brief card', () => {
    it('applies the protection the request states when the proposal left it out, before and after the choice', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS), 'make this mix warmer but leave the Bass alone');
        expect(card.protectedUnchanged).toEqual([{ id: BASS_ID, name: 'Bass' }]);
        expect(card.approvalSnapshot.briefReadings?.providerProposal?.scope.protectedTargetIds).toEqual([BASS_ID]);

        await expect(
            chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, 'More low-mid body') })
        ).resolves.toEqual({ status: 'chosen' });

        const replacement = requireOnlyProposedCard();
        expect(replacement.protectedUnchanged).toEqual([{ id: BASS_ID, name: 'Bass' }]);
        const schedule = agentRunLifecycle.get(card.runId)?.plan?.batchSchedule;
        if (schedule?.kind !== 'vibe-run') {
            throw new TypeError('Expected the chosen reading to schedule a vibe run');
        }
        const batched =
            readScheduledVibeRunPlan(schedule.serializedPlan)?.batches.flatMap((batch) => batch.targetIds) ?? [];
        expect(batched.length).toBeGreaterThan(0);
        expect(batched).not.toContain(BASS_ID);
    });

    it.each([
        ['the first reading', 'Darker top end', ['dark']],
        ['the second reading', 'More low-mid body', ['warm']],
        ['the last reading, which stands for two characters', 'Gentle saturation', ['vintage', 'warm']],
    ])('plans exactly %s in the same run, with no provider turn', async (_label, name, descriptors) => {
        const { card, providerTurns } = await ask(mixIntentWith(THREE_READINGS));
        const turnsBefore = providerTurns();

        await expect(
            chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, name) })
        ).resolves.toEqual({ status: 'chosen' });

        expect(providerTurns()).toBe(turnsBefore);
        const replacement = requireOnlyProposedCard();
        expect(replacement.id).not.toBe(card.id);
        expect(replacement.runId).toBe(card.runId);
        expect(replacement.supersedes).toBe(card.id);
        expect(getPendingActionConfirmation(card.id)).toMatchObject({
            status: 'invalidated',
            supersededBy: replacement.id,
        });
        expect(replacement.approvalSnapshot.briefReadings).toBeUndefined();
        expect(replacement.actions).toEqual(card.actions);
        expect(replacement.approvalSnapshot.batchPosition?.index).toBe(1);
        const planned = scheduledDescriptors(card.runId);
        expect(planned.length).toBeGreaterThan(0);
        // The planner states a batch's characters in its own order; the set is the reading's.
        expect(planned.map((batch) => batch.toSorted())).toEqual(planned.map(() => descriptors.toSorted()));
        expect(cardContent(replacement)).toContain(`Reading chosen: ${name}`);
        expect(agentRunLifecycle.get(card.runId)?.phase).toBe('waiting-for-approval');
        expect(audio.renderTrackSubgraphOffline).toHaveBeenCalled();
        expect(getAgentApprovalView({ confirmationId: replacement.id })?.readings).toEqual([]);
        // The replaced card offers nothing to choose any more, though it still holds its readings.
        expect(getPendingActionConfirmation(card.id)?.approvalSnapshot.briefReadings?.readings).toHaveLength(3);
        expect(getAgentApprovalView({ confirmationId: card.id })?.readings).toEqual([]);
    });

    it.each([
        ['the first reading', 'Darker top end'],
        ['the last reading', 'Gentle saturation'],
    ])(
        'runs exactly the plan retained on %s: the same targets, recipes, deltas and counts, with no provider turn',
        async (_label, name) => {
            const { card, providerTurns } = await ask(mixIntentWith(THREE_READINGS));
            const retained = readingsOf(card).find((candidate) => candidate.name === name)?.plan;
            const turnsBefore = providerTurns();

            await chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, name) });

            const schedule = agentRunLifecycle.get(card.runId)?.plan?.batchSchedule;
            if (schedule?.kind !== 'vibe-run' || retained === undefined) {
                throw new TypeError('Expected the chosen reading to schedule a vibe run');
            }
            const scheduled = readScheduledVibeRunPlan(schedule.serializedPlan);
            expect(scheduled).not.toBeNull();
            expect(retained.batches.length).toBeGreaterThan(0);
            expect(planShape(scheduled?.batches ?? [])).toEqual(planShape(retained.batches));
            expect(providerTurns()).toBe(turnsBefore);
        }
    );

    it('records the chosen reading under the provider proposal the readings card was planned with', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        // The card carries the proposal its own planning recorded; a distinct one shows which the plan reads.
        pendingActionConfirmationStore.set({
            confirmations: (pendingActionConfirmationStore.value?.confirmations ?? []).map(
                withSeededPlan(card.id, { providerProposal: SEEDED_PROPOSAL })
            ),
        });

        await chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, 'Darker top end') });

        const chosen = agentRunLifecycle.get(card.runId)?.plan;
        expect(chosen?.objective).toBe(SEEDED_PROPOSAL.objective);
        expect(chosen?.validationStrategy).toContain(SEEDED_PROPOSAL.validationStrategy[0]);
    });

    it('plans the chosen reading under the terminal settlement the readings card was planned with', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        // A settlement must match its intake and receipts, so one that does not is refused only if the plan reads it.
        pendingActionConfirmationStore.set({
            confirmations: (pendingActionConfirmationStore.value?.confirmations ?? []).map(
                withSeededPlan(card.id, { terminalMeasurementSettlement: SEEDED_SETTLEMENT })
            ),
        });

        const outcome = await chooseVibeBriefReading({
            confirmationId: card.id,
            readingId: readingIdOf(card, 'Darker top end'),
        });

        expect(outcome).toMatchObject({
            status: 'refused',
            reason: expect.stringMatching(/Terminal measurement settlement does not match/u),
        });
    });

    it('confirms the replacement card as the brief, then proposes the first batch of the chosen reading', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        await chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, 'Gentle saturation') });
        const replacement = requireOnlyProposedCard();

        await expect(confirmPendingChatActions({ confirmationId: replacement.id })).resolves.toEqual({
            status: 'executed',
        });

        expect(liveBriefRevision()).toBe(BRIEF_REVISION + 1);
        const batch = requireOnlyProposedCard();
        expect(batch.approvalSnapshot.batchPosition?.index).toBe(2);
        const recipeCharacters = (batch.approvalSnapshot.adoptedRecipes ?? []).map((recipe) =>
            recipe.recipeId.replace(/^[^-]+-/u, '')
        );
        expect(recipeCharacters.toSorted()).toEqual(['vintage', 'warm']);
    });

    // Red when the chosen card records none of its lines, so a re-preview shows only the description (#7142).
    it('keeps the chosen-reading line and the planned lines when the replacement card is re-previewed', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        await chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, 'Darker top end') });
        const replacement = requireOnlyProposedCard();
        const recorded = replacement.approvalSnapshot.plannedRunLines ?? [];
        expect(recorded[0]).toBe('Reading chosen: Darker top end (dark).');
        expect(recorded.length).toBeGreaterThan(1);

        await expect(reproposePendingChatActions({ confirmationId: replacement.id })).resolves.toMatchObject({
            status: 'reproposed',
        });

        const rePreviewed = requireOnlyProposedCard();
        expect(rePreviewed.id).not.toBe(replacement.id);
        expect(rePreviewed.approvalSnapshot.plannedRunLines).toEqual(recorded);
        expect(rePreviewed.approvalSnapshot.briefReadings).toBeUndefined();
        const lines = cardContent(rePreviewed).split('\n');
        const start = lines.indexOf(recorded[0] ?? '');
        expect(lines.slice(start, start + recorded.length)).toEqual(recorded);
    });

    it('preserves an unmatched quality notice on the readings card, chosen reading card, and final summary', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS), 'make it louder and warmer or darker');
        expect(card.approvalSnapshot.briefReadings?.unmatchedQualities).toEqual(['louder']);
        expect(cardContent(card)).toContain('No recipe for "louder": nothing was planned for it.');

        await chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, 'Darker top end') });
        const replacement = requireOnlyProposedCard();
        expect(cardContent(replacement)).toContain('No recipe for "louder": nothing was planned for it.');

        await expect(confirmPendingChatActions({ confirmationId: replacement.id })).resolves.toEqual({
            status: 'executed',
        });
        const firstBatch = requireOnlyProposedCard();
        await expect(cancelPendingChatActions({ confirmationId: firstBatch.id })).resolves.toEqual({
            status: 'cancelled',
        });

        const summary = (chatStore.value?.messages ?? []).findLast((message) =>
            message.content.startsWith('The vibe run ')
        )?.content;
        expect(summary).toContain('No recipe for "louder": nothing was planned for it.');
    });

    it('applies nothing: the brief, devices, undo history and revision are as they were', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        const revision = captureProjectRevision();
        const history = structuredClone(undoHistoryStore.value);

        await chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, 'More low-mid body') });

        expect(liveBriefRevision()).toBe(BRIEF_REVISION);
        for (const trackId of [DRUMS_ID, VOCAL_ID, BASS_ID]) {
            expect(trackDeviceTypes(trackId)).toEqual([]);
        }
        expect(captureProjectRevision()).toBe(revision);
        expect(undoHistoryStore.value).toEqual(history);
        expect(agentRunLifecycle.get(card.runId)?.receipts).toEqual([]);
    });

    it('still quotes a protective clause nothing measures on the replacement card', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS), `make this mix more open but ${PROTECTIVE_CLAUSE}`, {
            constraints: [],
            unsupported: [
                {
                    constraintId: 'unsupported',
                    clause: PROTECTIVE_CLAUSE,
                    reason: 'No metric measures warmth.',
                },
            ],
        });
        const notMeasured = (confirmation: Confirmation) =>
            cardContent(confirmation)
                .split('\n')
                .filter((line) => line.startsWith('Not measured:'));
        expect(notMeasured(card)).toEqual([
            `Not measured: “${PROTECTIVE_CLAUSE}” — nothing the application measures shows that it holds.`,
        ]);

        const quotedOnTheOfferingCard = notMeasured(card);
        await chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, 'Darker top end') });

        expect(notMeasured(requireOnlyProposedCard())).toEqual(quotedOnTheOfferingCard);
    });
});

const SEEDED_SETTLEMENT = 'seeded-terminal-measurement-settlement';

const SEEDED_PROPOSAL = {
    semantic: { classification: 'simple' as const, uncertainty: [] },
    objective: 'Seeded provider objective',
    constraints: [],
    scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
    capabilityIds: [],
    assetIds: [],
    alternatives: [],
    validationStrategy: ['Seeded validation step.'],
    stoppingConditions: [],
};

/** The card as if its request had been planned with a provider proposal or a terminal measurement settlement. */
function withSeededPlan(
    cardId: string,
    seed: { providerProposal?: typeof SEEDED_PROPOSAL; terminalMeasurementSettlement?: string }
) {
    return (confirmation: Confirmation): Confirmation => {
        const readings = confirmation.approvalSnapshot.briefReadings;
        if (confirmation.id !== cardId || readings === undefined) {
            return confirmation;
        }
        return {
            ...confirmation,
            approvalSnapshot: {
                ...confirmation.approvalSnapshot,
                briefReadings: { ...readings, ...seed },
            },
        };
    };
}

/** The card with one reading's retained plan replaced, as if it had been prepared against another project. */
function withRetainedPlan(cardId: string, readingName: string, change: (reading: BriefReading) => BriefReading) {
    return (confirmation: Confirmation): Confirmation => {
        const readings = confirmation.approvalSnapshot.briefReadings;
        if (confirmation.id !== cardId || readings === undefined) {
            return confirmation;
        }
        return {
            ...confirmation,
            approvalSnapshot: {
                ...confirmation.approvalSnapshot,
                briefReadings: {
                    ...readings,
                    readings: readings.readings.map((reading) =>
                        reading.name === readingName ? change(reading) : reading
                    ),
                },
            },
        };
    };
}

/** The card as it would read if the mix catalogue had changed after the card was made. */
function withOldCatalog(cardId: string) {
    return (confirmation: Confirmation): Confirmation => {
        const readings = confirmation.approvalSnapshot.briefReadings;
        if (confirmation.id !== cardId || readings === undefined) {
            return confirmation;
        }
        return {
            ...confirmation,
            approvalSnapshot: {
                ...confirmation.approvalSnapshot,
                briefReadings: { ...readings, catalogId: 'old-catalog' },
            },
        };
    };
}

describe('a chosen reading that cannot be planned once its card is retired', () => {
    function planningMessage() {
        return (chatStore.value?.messages ?? []).findLast((message) =>
            message.content.startsWith('No plan was made for the reading')
        );
    }

    async function chooseDarker() {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        const outcome = await chooseVibeBriefReading({
            confirmationId: card.id,
            readingId: readingIdOf(card, 'Darker top end'),
        });
        return { card, outcome };
    }

    it('ends the run as failed, with no card and a message saying so, when the project changes while it measures', async () => {
        let edited = false;
        audio.renderTrackSubgraphOffline.mockImplementation(async (input: Parameters<typeof renderTrack>[0]) => {
            if (!edited) {
                edited = true;
                await editBrief();
            }
            return renderTrack(input);
        });

        const { card, outcome } = await chooseDarker();

        expect(edited).toBe(true);
        expect(outcome).toMatchObject({ status: 'refused', reason: expect.stringMatching(/project or run changed/u) });
        expect(agentRunLifecycle.get(card.runId)?.phase).toBe('failed');
        expect(proposedCards()).toEqual([]);
        expect(planningMessage()?.content).toMatch(/No plan was made for the reading "Darker top end"/u);
        expect(planningMessage()?.stoppableRunId).toBeUndefined();
    });

    it('ends the run as failed, with no card, when the project changes after the plan was measured', async () => {
        planning.afterPlanned = editBrief;

        const { card, outcome } = await chooseDarker();

        const reason =
            'the project changed while the reading was planned, so no plan was made. Ask again for the change you want';
        expect(outcome).toEqual({ status: 'refused', reason });
        expect(audio.renderTrackSubgraphOffline).toHaveBeenCalled();
        expect(agentRunLifecycle.get(card.runId)?.phase).toBe('failed');
        expect(agentRunLifecycle.get(card.runId)?.plan?.batchSchedule).toBeUndefined();
        expect(proposedCards()).toEqual([]);
        expect(planningMessage()).toMatchObject({
            content: `No plan was made for the reading "Darker top end": ${reason}`,
            error: reason,
        });
        expect(planningMessage()?.stoppableRunId).toBeUndefined();
    });

    it('leaves a stopped reading cancelled, with no recorded error, when Stop lands while it measures', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        const errorsBefore = agentRunLifecycle.get(card.runId)?.errors.length;
        audio.renderTrackSubgraphOffline.mockImplementation(async (input: Parameters<typeof renderTrack>[0]) => {
            void agentRunCancellation.cancel({ runId: card.runId, reason: 'Cancelled by user' });
            return renderTrack(input);
        });

        const outcome = await chooseVibeBriefReading({
            confirmationId: card.id,
            readingId: readingIdOf(card, 'Darker top end'),
        });

        expect(outcome.status).toBe('refused');
        const run = agentRunLifecycle.get(card.runId);
        expect(run?.phase).toBe('cancelled');
        expect(run?.errors).toHaveLength(errorsBefore ?? -1);
        expect(proposedCards()).toEqual([]);
        const stopped = (chatStore.value?.messages ?? []).findLast((message) =>
            message.content.includes('planning the reading "Darker top end"')
        );
        expect(stopped?.content).toMatch(/^(Cancelled|Stopped) planning the reading/u);
        expect(stopped?.stoppableRunId).toBeUndefined();
        expect(planningMessage()).toBeUndefined();
    });

    it('returns refused, never throws, and ends the run as failed when planning throws', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        vi.spyOn(agentWorkBudget, 'admitMeasurement').mockImplementation(() => {
            throw new Error('the measurement budget is unavailable');
        });

        const outcome = await chooseVibeBriefReading({
            confirmationId: card.id,
            readingId: readingIdOf(card, 'Darker top end'),
        });

        expect(outcome).toMatchObject({ status: 'refused', reason: expect.stringMatching(/budget is unavailable/u) });
        expect(agentRunLifecycle.get(card.runId)?.phase).toBe('failed');
        expect(proposedCards()).toEqual([]);
        expect(planningMessage()?.content).toMatch(/No plan was made for the reading "Darker top end"/u);
    });
});

describe('a choice that no longer applies', () => {
    function snapshotOf(card: Confirmation) {
        return {
            card: getPendingActionConfirmation(card.id),
            run: agentRunLifecycle.get(card.runId),
            messages: structuredClone(chatStore.value?.messages),
        };
    }

    /** The card and run are as they were, and the refusal is told once, with its reason, in one new assistant message. */
    function expectRefusalOnlyTold(card: Confirmation, before: ReturnType<typeof snapshotOf>, outcome: unknown) {
        if (
            typeof outcome !== 'object' ||
            outcome === null ||
            !('reason' in outcome) ||
            typeof outcome.reason !== 'string'
        ) {
            throw new TypeError('Expected a refusal carrying its reason');
        }
        const after = snapshotOf(card);
        expect(after.card).toEqual(before.card);
        expect(after.run).toEqual(before.run);
        const earlier = before.messages ?? [];
        expect(after.messages).toEqual([
            ...earlier,
            expect.objectContaining({
                role: 'assistant',
                error: outcome.reason,
                content: expect.stringContaining(outcome.reason),
            }),
        ]);
    }

    it('refuses a second choice on the card the first choice superseded, leaving the replacement alone', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        await chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, 'Darker top end') });
        const replacement = requireOnlyProposedCard();
        const before = snapshotOf(replacement);
        const renders = audio.renderTrackSubgraphOffline.mock.calls.length;

        await expect(
            chooseVibeBriefReading({ confirmationId: card.id, readingId: readingIdOf(card, 'More low-mid body') })
        ).resolves.toEqual({ status: 'not_pending', currentStatus: 'invalidated' });

        expect(snapshotOf(replacement)).toEqual(before);
        expect(audio.renderTrackSubgraphOffline.mock.calls.length).toBe(renders);
    });

    it('refuses a choice once the production brief moved, leaving the card and run unchanged', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        await editBrief();
        const before = snapshotOf(card);

        const outcome = await chooseVibeBriefReading({
            confirmationId: card.id,
            readingId: readingIdOf(card, 'Darker top end'),
        });

        expect(outcome).toMatchObject({
            status: 'refused',
            reason: expect.stringMatching(/production brief changed/u),
        });
        expectRefusalOnlyTold(card, before, outcome);
        expect(audio.renderTrackSubgraphOffline).not.toHaveBeenCalled();
    });

    it('refuses a reading id the card does not offer, leaving the card and run unchanged', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        const before = snapshotOf(card);

        const outcome = await chooseVibeBriefReading({ confirmationId: card.id, readingId: 'reading-9' });

        expect(outcome).toMatchObject({ status: 'refused', reason: expect.stringMatching(/offers no reading/u) });
        expectRefusalOnlyTold(card, before, outcome);
        expect(audio.renderTrackSubgraphOffline).not.toHaveBeenCalled();
    });

    it('refuses a choice after the catalogue changed, leaving the card and run unchanged', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        pendingActionConfirmationStore.set({
            confirmations: (pendingActionConfirmationStore.value?.confirmations ?? []).map(withOldCatalog(card.id)),
        });
        const before = snapshotOf(card);

        const outcome = await chooseVibeBriefReading({
            confirmationId: card.id,
            readingId: readingIdOf(card, 'Darker top end'),
        });

        expect(outcome).toMatchObject({ status: 'refused', reason: expect.stringMatching(/catalogue changed/u) });
        expectRefusalOnlyTold(card, before, outcome);
    });

    it('refuses a choice once the run has ended, and a card that does not exist', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        agentRunLifecycle.transitionPhase({ runId: card.runId, phase: 'cancelled' });
        const before = snapshotOf(card);

        const outcome = await chooseVibeBriefReading({
            confirmationId: card.id,
            readingId: readingIdOf(card, 'Darker top end'),
        });
        expect(outcome).toMatchObject({ status: 'refused', reason: expect.stringMatching(/run .* has ended/u) });
        expectRefusalOnlyTold(card, before, outcome);
        await expect(
            chooseVibeBriefReading({ confirmationId: 'no-such-card', readingId: 'reading-1' })
        ).resolves.toEqual({ status: 'missing' });
    });

    it('refuses, telling why, when the run ends between admitting the choice and claiming its work', async () => {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        const live = agentRunLifecycle.get(card.runId);
        if (live === null) {
            throw new TypeError('Expected a live run');
        }
        // The run ended after the choice was admitted: admission reads the run as it was, the claim reads it as it is.
        agentRunLifecycle.transitionPhase({ runId: card.runId, phase: 'cancelled' });
        const readRun = agentRunLifecycle.get.bind(agentRunLifecycle);
        const staleRead = vi
            .spyOn(agentRunLifecycle, 'get')
            .mockImplementation((runId) => (runId === card.runId ? live : readRun(runId)));
        const messagesBefore = chatStore.value?.messages.length ?? 0;
        const rendersBefore = audio.renderTrackSubgraphOffline.mock.calls.length;

        const outcome = await chooseVibeBriefReading({
            confirmationId: card.id,
            readingId: readingIdOf(card, 'Darker top end'),
        });
        staleRead.mockRestore();

        const reason = 'The reading could not be planned: terminal-run.';
        expect(outcome).toEqual({ status: 'refused', reason });
        const told = (chatStore.value?.messages ?? []).slice(messagesBefore);
        expect(told).toEqual([
            expect.objectContaining({
                role: 'assistant',
                error: reason,
                content: `Could not plan the reading "Darker top end": ${reason}`,
            }),
        ]);
        expect(getPendingActionConfirmation(card.id)?.status).toBe('proposed');
        expect(audio.renderTrackSubgraphOffline.mock.calls.length).toBe(rendersBefore);
    });

    describe('whose retained plan no longer holds', () => {
        const READING = 'Darker top end';

        /** Chooses the reading and checks that the card, run and renders are as they were; returns the outcome. */
        async function chooseLeavingUntouched(card: Confirmation) {
            const before = snapshotOf(card);
            const renders = audio.renderTrackSubgraphOffline.mock.calls.length;

            const outcome = await chooseVibeBriefReading({
                confirmationId: card.id,
                readingId: readingIdOf(card, READING),
            });

            expectRefusalOnlyTold(card, before, outcome);
            expect(getPendingActionConfirmation(card.id)?.status).toBe('proposed');
            expect(agentRunLifecycle.get(card.runId)?.phase).toBe(before.run?.phase);
            expect(audio.renderTrackSubgraphOffline.mock.calls.length).toBe(renders);
            expect(proposedCards().map((candidate) => candidate.id)).toEqual([card.id]);
            return outcome;
        }

        it('refuses a recipe the live catalogue no longer publishes, naming it', async () => {
            const { card } = await ask(mixIntentWith(THREE_READINGS));
            pendingActionConfirmationStore.set({
                confirmations: (pendingActionConfirmationStore.value?.confirmations ?? []).map(
                    withRetainedPlan(card.id, READING, (reading) => ({
                        ...reading,
                        plan: {
                            ...reading.plan,
                            batches: reading.plan.batches.map((batch) => ({
                                ...batch,
                                targets: batch.targets.map((target) => ({
                                    ...target,
                                    recipeIds: ['retired-recipe', ...target.recipeIds.slice(1)],
                                })),
                            })),
                        },
                    }))
                ),
            });

            await expect(chooseLeavingUntouched(card)).resolves.toMatchObject({
                status: 'refused',
                reason: expect.stringMatching(/"retired-recipe".*no longer published/u),
            });
        });

        it('refuses a target the project no longer holds, naming its track', async () => {
            const { card } = await ask(mixIntentWith(THREE_READINGS));
            const plan = readingsOf(card).find((reading) => reading.name === READING)?.plan;
            const removedId = plan?.batches[0]?.targetIds[0];
            const removedName = removedId === undefined ? undefined : plan?.trackNames[removedId];
            if (removedId === undefined || removedName === undefined) {
                throw new TypeError('Expected the reading to plan a named track');
            }
            await executeAppAction({ type: 'removeTrack', payload: { trackId: removedId } });

            await expect(chooseLeavingUntouched(card)).resolves.toMatchObject({
                status: 'refused',
                reason: expect.stringMatching(new RegExp(`"${removedName}".*no longer in the project`, 'u')),
            });
        });

        it('refuses a choice once the project changed without moving the brief or any track the plan names', async () => {
            const { card } = await ask(mixIntentWith(THREE_READINGS));
            const plan = readingsOf(card).find((reading) => reading.name === READING)?.plan;
            const targetId = plan?.batches[0]?.targetIds[0];
            if (targetId === undefined) {
                throw new TypeError('Expected the reading to plan a track');
            }
            await executeAppAction({ type: 'setTrackColor', payload: { trackId: targetId, color: '#ff5500' } });

            await expect(chooseLeavingUntouched(card)).resolves.toMatchObject({
                status: 'refused',
                reason: expect.stringMatching(/project changed since this card was made/u),
            });
        });

        it('refuses a plan the live project prepares differently', async () => {
            const { card } = await ask(mixIntentWith(THREE_READINGS));
            pendingActionConfirmationStore.set({
                confirmations: (pendingActionConfirmationStore.value?.confirmations ?? []).map(
                    withRetainedPlan(card.id, READING, (reading) => ({
                        ...reading,
                        plan: { ...reading.plan, planDigest: 'a-digest-the-live-project-does-not-prepare' },
                    }))
                ),
            });

            await expect(chooseLeavingUntouched(card)).resolves.toMatchObject({
                status: 'refused',
                reason: expect.stringMatching(/no longer plans this reading as offered/u),
            });
        });
    });

    describe('whose project moves while the card is being retired', () => {
        async function chooseWhileRetiring(card: Confirmation, moveProject: () => Promise<void>) {
            const original = pendingActionResourceSettlement.settleBestEffort.bind(pendingActionResourceSettlement);
            let release: () => void = () => undefined;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            vi.spyOn(pendingActionResourceSettlement, 'settleBestEffort').mockImplementation(async (input) => {
                await gate;
                return original(input);
            });
            const rendersBefore = audio.renderTrackSubgraphOffline.mock.calls.length;
            const choosing = chooseVibeBriefReading({
                confirmationId: card.id,
                readingId: readingIdOf(card, 'Darker top end'),
            });
            await moveProject();
            release();
            const outcome = await choosing;
            return { outcome, renders: audio.renderTrackSubgraphOffline.mock.calls.length - rendersBefore };
        }

        /** The chat tells the user why no plan was made, in the one message that said it was planning. */
        function expectReasonTold(outcome: unknown, expectedReason: RegExp) {
            if (typeof outcome !== 'object' || outcome === null || !('reason' in outcome)) {
                throw new TypeError('Expected a refusal carrying its reason');
            }
            const { reason } = outcome;
            if (typeof reason !== 'string') {
                throw new TypeError('Expected the reason to be text');
            }
            expect(reason).toMatch(expectedReason);
            const told = (chatStore.value?.messages ?? []).filter((message) =>
                message.content.startsWith('No plan was made for the reading')
            );
            expect(told).toHaveLength(1);
            expect(told[0]?.content).toBe(`No plan was made for the reading "Darker top end": ${reason}`);
            expect(told[0]?.error).toBe(reason);
        }

        function expectRunEndedWithoutPlan(card: Confirmation, renders: number) {
            expect(renders).toBe(0);
            expect(proposedCards()).toEqual([]);
            const run = agentRunLifecycle.get(card.runId);
            expect(run?.phase).toBe('failed');
            expect(run?.plan?.batchSchedule).toBeUndefined();
        }

        it('refuses a reading whose target track was removed during the retire, and measures nothing', async () => {
            const { card } = await ask(mixIntentWith(THREE_READINGS));
            const plan = readingsOf(card).find((reading) => reading.name === 'Darker top end')?.plan;
            const removedId = plan?.batches[0]?.targetIds[0];
            const removedName = removedId === undefined ? undefined : plan?.trackNames[removedId];
            if (removedId === undefined || removedName === undefined) {
                throw new TypeError('Expected the reading to plan a named track');
            }

            const { outcome, renders } = await chooseWhileRetiring(card, () =>
                executeAppAction({ type: 'removeTrack', payload: { trackId: removedId } }).then(() => undefined)
            );

            expect(outcome).toMatchObject({
                status: 'refused',
                reason: expect.stringMatching(new RegExp(`"${removedName}".*no longer in the project`, 'u')),
            });
            expectRunEndedWithoutPlan(card, renders);
            expectReasonTold(outcome, new RegExp(`"${removedName}".*no longer in the project`, 'u'));
        });

        it('refuses a reading whose plan is unchanged but whose brief moved during the retire, and measures nothing', async () => {
            const { card } = await ask(mixIntentWith(THREE_READINGS));

            const { outcome, renders } = await chooseWhileRetiring(card, editBrief);

            expect(outcome).toMatchObject({
                status: 'refused',
                reason: expect.stringMatching(/production brief changed/u),
            });
            expectRunEndedWithoutPlan(card, renders);
            expectReasonTold(outcome, /production brief changed/u);
        });
    });

    it('refuses a card that offered no readings', async () => {
        const { card } = await ask({
            catalogId: getBriefMixIntentCatalog().catalogId,
            requestedDescriptors: ['warm'],
        });

        await expect(
            chooseVibeBriefReading({ confirmationId: card.id, readingId: 'reading-1' })
        ).resolves.toMatchObject({ status: 'refused', reason: expect.stringMatching(/offers no reading/u) });
    });
});

describe('planning a reading against the plan it was offered with', () => {
    async function offerForPlanning() {
        const { card } = await ask(mixIntentWith(THREE_READINGS));
        const offer = requireOffer(card);
        const reading = offer.readings[0];
        if (reading === undefined) {
            throw new TypeError('Expected a reading');
        }
        const mixIntent = readBriefMixIntent({ catalogId: offer.catalogId, requestedDescriptors: reading.descriptors });
        const run = agentRunLifecycle.get(card.runId);
        if (mixIntent === null || run === null) {
            throw new TypeError('Expected a live run and a catalogue selection');
        }
        return { card, offer, reading, mixIntent, run };
    }

    async function planAgainst(
        offered: Awaited<ReturnType<typeof offerForPlanning>>,
        expectedPlanDigest: string | undefined,
        prompt: string = offered.run.request
    ) {
        const { card, offer, mixIntent, run } = offered;
        const admit = vi.fn(agentWorkBudget.admitMeasurement(card.runId));
        const rendersBefore = audio.renderTrackSubgraphOffline.mock.calls.length;
        const planned = await planVibeRunSchedule({
            prompt,
            context: getProjectContext(),
            brief: offer.brief,
            mixIntent,
            budgets: run.budgets,
            runId: card.runId,
            sourceRevision: settlePendingProjectWritesAndCaptureRevision(),
            signal: new AbortController().signal,
            admit,
            priorReceipts: run.plan?.applicationToolReceipts ?? [],
            expectedPlanDigest,
        });
        return { planned, admit, renders: audio.renderTrackSubgraphOffline.mock.calls.length - rendersBefore };
    }

    it('measures nothing and plans nothing when the live preparation differs from the digest', async () => {
        const offered = await offerForPlanning();

        const { planned, admit, renders } = await planAgainst(offered, 'a-digest-the-live-project-does-not-prepare');

        expect(planned).toMatchObject({
            status: 'unscheduled',
            lines: [expect.stringMatching(/no longer plans this reading as offered/u)],
        });
        expect(admit).not.toHaveBeenCalled();
        expect(renders).toBe(0);
    });

    it('plans nothing, as unscheduled, when a digest is expected and the project now prepares no batch', async () => {
        const offered = await offerForPlanning();
        const protectEverything = 'make this mix warmer but leave the Drums, the Vocal and the Bass alone';
        const withoutDigest = await planAgainst(offered, undefined, protectEverything);
        expect(withoutDigest.planned).toEqual({ status: 'none' });

        const { planned, admit, renders } = await planAgainst(
            offered,
            offered.reading.plan.planDigest,
            protectEverything
        );

        expect(planned).toMatchObject({
            status: 'unscheduled',
            lines: ['No batches were scheduled after the brief: the project no longer plans this reading as offered.'],
        });
        expect(admit).not.toHaveBeenCalled();
        expect(renders).toBe(0);
    });

    it('measures and schedules when the live preparation equals the digest', async () => {
        const offered = await offerForPlanning();

        const { planned, admit, renders } = await planAgainst(offered, offered.reading.plan.planDigest);

        expect(planned.status).toBe('scheduled');
        expect(admit).toHaveBeenCalled();
        expect(renders).toBeGreaterThan(0);
    });
});
