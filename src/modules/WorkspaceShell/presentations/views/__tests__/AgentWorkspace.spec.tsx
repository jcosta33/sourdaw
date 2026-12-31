import { type ComponentProps } from 'react';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
    agentChangeComparisonStore,
    agentRunStore,
    aiActionHistoryStore,
    pendingActionConfirmationStore,
} from '#/modules/AiRuntime/stores';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { type AgentApprovalSection } from '../../components/agentWorkspace/AgentApprovalSection';
import { AgentWorkspace } from '../AgentWorkspace';

type AgentRun = NonNullable<typeof agentRunStore.value>['runs'][number];
type AiActionGroup = NonNullable<typeof aiActionHistoryStore.value>['groups'][number];
type PendingConfirmation = NonNullable<typeof pendingActionConfirmationStore.value>['confirmations'][number];
type ApprovalView = ComponentProps<typeof AgentApprovalSection>['approvals'][number];
type ApprovalIntentGroup = ApprovalView['intentGroups'][number];

const agentRunControlsMock = vi.hoisted(() => ({
    get: vi.fn(),
    list: vi.fn(),
    listDecisions: vi.fn(() => []),
    resumeDecision: vi.fn(),
}));
const getProviderRouteViewMock = vi.hoisted(() => vi.fn());
const getAgentApprovalViewMock = vi.hoisted(() => vi.fn());
const confirmPendingChatActionsMock = vi.hoisted(() => vi.fn());
const cancelPendingChatActionsMock = vi.hoisted(() => vi.fn().mockResolvedValue({ status: 'cancelled' }));
const reproposePendingChatActionsMock = vi.hoisted(() => vi.fn());
const stopMeasuredPreviewAuditionMock = vi.hoisted(() => vi.fn());
const agentRunCancellationMock = vi.hoisted(() => ({ cancel: vi.fn() }));
const revertAiActionGroupMock = vi.hoisted(() => vi.fn());
const agentChangeComparisonMock = vi.hoisted(() => ({
    availability: vi.fn(),
    start: vi.fn(),
    toggle: vi.fn(),
    end: vi.fn(),
}));
const getAgentChangeComparisonViewMock = vi.hoisted(() => vi.fn());

vi.mock('#/modules/AiRuntime/useCases', () => ({
    notifyAiChange: vi.fn(),
    agentRunControls: agentRunControlsMock,
    agentRunCancellation: agentRunCancellationMock,
    getProviderRouteView: getProviderRouteViewMock,
    getAgentApprovalView: getAgentApprovalViewMock,
    confirmPendingChatActions: confirmPendingChatActionsMock,
    cancelPendingChatActions: cancelPendingChatActionsMock,
    reproposePendingChatActions: reproposePendingChatActionsMock,
    stopMeasuredPreviewAudition: stopMeasuredPreviewAuditionMock,
    revertAiActionGroup: revertAiActionGroupMock,
    agentChangeComparison: agentChangeComparisonMock,
    getAgentChangeComparisonView: getAgentChangeComparisonViewMock,
    loadAgentReference: vi.fn(),
    clearAgentReference: vi.fn(),
}));

// Real `createStore` instances so `useStore` subscribes for real: the focus
// restoration and disappearing-run cases depend on an actual store notification
// driving the re-render, not on a re-render the test performs itself.
vi.mock('#/modules/AiRuntime/stores', async () => {
    const { createStore } =
        await vi.importActual<typeof import('#/infra/store/createStore')>('#/infra/store/createStore');
    return {
        agentRunStore: createStore({ initialData: { schemaVersion: 1, runs: [] } }),
        aiActionHistoryStore: createStore({ initialData: { groups: [], panelOpen: false } }),
        pendingActionConfirmationStore: createStore({ initialData: { confirmations: [] } }),
        agentChangeComparisonStore: createStore({ initialData: { active: null, lastEnded: null } }),
        agentReferenceStore: createStore({ initialData: { reference: null, loadEpoch: 0 } }),
    };
});

vi.mock('#/modules/AiRuntime/presentations/views', () => ({
    AgentRunDecisionPanel: () => <div data-testid="agent-decision-panel" />,
    MeasuredPreviewAudition: (input: {
        confirmationId: string;
        selectedIntentGroupIds: readonly string[];
        surface: string;
    }) => (
        <section
            aria-label="Measured audio comparison"
            data-confirmation-id={input.confirmationId}
            data-surface={input.surface}
        >
            {input.selectedIntentGroupIds.join(',')}
        </section>
    ),
}));

type ProjectionOverrides = {
    runId?: string;
    phase?: string;
    request?: string;
    cancellation?: { requested: boolean; acknowledgement: string };
    allowedActions?: { cancel: boolean; resume: boolean; retryWorkIds: string[] };
    manualResumeReason?: string | null;
    committedReceipts?: Array<{ workId: string; receiptIdentity: string; revertGroupId: string | null }>;
};

const projection = (overrides: ProjectionOverrides = {}) => ({
    runId: 'run-1',
    schemaVersion: 1 as const,
    mode: 'apply',
    phase: 'running',
    request: 'Add a bassline',
    cancellation: { requested: false, acknowledgement: 'none' },
    allowedActions: { cancel: true, resume: false, retryWorkIds: [] as string[] },
    manualResumeReason: null,
    resumeRejectionReason: null,
    decision: null,
    committedReceipts: [] as Array<{ workId: string; receiptIdentity: string; revertGroupId: string | null }>,
    errors: [],
    ...overrides,
});

const run = (overrides: Partial<AgentRun> = {}): AgentRun => ({
    schemaVersion: 1,
    runId: 'run-1',
    request: 'Add a bassline',
    mode: 'apply',
    phase: 'executing',
    revisions: { created: null, planned: null, approved: null, committed: null },
    scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
    grants: {
        allowedOperationPrefixes: [],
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
    budgets: { limits: {}, consumed: {} },
    budgetAttempts: [],
    plan: null,
    decision: null,
    resume: null,
    batches: [],
    receipts: [],
    renders: [],
    analyses: [],
    modelRoute: { requestedRoute: 'auto', selectedRouteId: null },
    providerUsage: [],
    errors: [],
    saga: { schemaVersion: 1, steps: [] },
    cancellation: {
        generation: 0,
        requestedAt: null,
        reason: null,
        consumerAcknowledgedAt: null,
        transportAcknowledgedAt: null,
        backendAcknowledgedAt: null,
    },
    committedWork: [],
    retriableWork: [],
    temporaryAssets: [],
    pendingEffectContinuations: [],
    preparedStemImports: [],
    manualResume: { required: false, reason: null, workIds: [], requiredAt: null },
    workLeases: [],
    contextEvidence: null,
    createdAt: 1,
    activeSince: 1,
    updatedAt: 1,
    ...overrides,
});

const confirmation = (overrides: Partial<PendingConfirmation> = {}): PendingConfirmation => ({
    kind: 'app_actions',
    id: 'confirmation-1',
    runId: 'run-1',
    prompt: 'Add a bassline',
    assistantMessageId: 'message-1',
    actionLabels: ['Create track Bass'],
    affectedIds: ['track-9'],
    protectedUnchanged: [{ id: 'track-1', name: 'Protected drums' }],
    risk: { level: 'bounded-reversible', reason: 'Adds one track' },
    executedActions: [],
    status: 'proposed',
    error: null,
    followUpProjectRevision: null,
    followUpStatus: null,
    supersedes: null,
    supersededBy: null,
    createdAt: 10,
    resolvedAt: null,
    projectRevision: 'revision-7',
    actions: [],
    approvalSnapshot: {
        actions: [],
        actionLabels: ['Create track Bass'],
        protectedUnchanged: [{ id: 'track-1', name: 'Protected drums' }],
    },
    executionMode: undefined,
    ...overrides,
});

const historyGroup = (overrides: Partial<AiActionGroup> = {}): AiActionGroup => ({
    id: 'group-1',
    prompt: 'Add a bassline',
    actions: [{ kind: 'appAction', actionType: 'createTrack', label: 'Create track Bass' }],
    groupId: 'g1',
    timestamp: 100,
    reverted: false,
    executionKind: 'project',
    ...overrides,
});

const routeView = () => ({
    runId: 'run-1',
    requested: { route: 'cloud', locality: 'remote' },
    actual: { routeId: 'cloud', executor: 'cloud', locality: 'remote', provider: 'anthropic', model: 'sonnet' },
    platform: { available: false, evidence: null, unavailableReason: 'no-webgpu' },
    options: [
        { routeId: 'webllm', admitted: false, reasons: ['platform-unavailable', 'model-not-installed'] },
        { routeId: 'cloud', admitted: true, reasons: [] },
    ],
    capability: null,
    fidelity: null,
    fallback: { attempted: false, reasons: [] },
    fallbackPolicy: 'hosted-only',
    dataDisclosure: null,
    usage: { provenance: 'provider-reported', inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, attempts: 1 },
    cost: [],
});

const intentGroup = (overrides: Partial<ApprovalIntentGroup> = {}): ApprovalIntentGroup => ({
    id: 'group-a',
    summary: 'Create the bass track',
    affectedTrackIds: [],
    estimatedAudioImpact: { level: 'structural', summary: 'Changes the arrangement' },
    warnings: [],
    dependsOnGroupIds: [],
    ...overrides,
});

const approvalView = (overrides: Partial<ApprovalView> = {}): ApprovalView => ({
    canConfirm: overrides.status === undefined || overrides.status === 'proposed',
    metricGoals: { status: 'not-required', reason: null, criteria: [] },
    confirmationId: 'confirmation-1',
    status: 'proposed',
    error: null,
    prompt: 'Add a bassline',
    batchPosition: null,
    previousProposalDiff: null,
    actionLabels: ['Create track Bass'],
    scope: { targetIds: ['track-9'], protectedTargetIds: ['track-1'], protectedRanges: [{ startBeat: 0, endBeat: 4 }] },
    risk: {
        level: 'bounded-reversible',
        decision: 'confirm',
        reasons: ['Adds one track'],
        requiredTrustMode: 'guarded',
    },
    recipes: [],
    measuredPreview: null,
    intentGroups: [],
    destructiveChanges: [],
    partialAcceptance: { available: true, reason: null },
    freshness: { status: 'current' },
    rePreview: { available: false, reason: 'The proposal still matches the current project.' },
    consequences: null,
    budgets: null,
    cost: [],
    dataDisclosure: null,
    actor: null,
    expiry: { revision: 'revision-7' },
    createdAt: 10,
    resolvedAt: null,
    ...overrides,
});

type ComparisonSide = 'A' | 'B';
type ComparisonMeasurement = 'web-master' | 'unavailable-native-carrier' | 'unavailable-not-playing';
type ComparisonEndReason = 'user-ended' | 'project-changed' | 'group-reverted' | 'transition-failed' | 'left-on-a';

type ComparisonSession = {
    groupId: string;
    side: ComparisonSide;
    loudness: { a: number | null; b: number | null };
    matchDb: number | null;
    matchLimited: boolean;
    measurement: ComparisonMeasurement;
    transitioning: boolean;
};

type ComparisonEnding = { groupId: string; side: ComparisonSide; reason: ComparisonEndReason };

const comparisonSession = (overrides: Partial<ComparisonSession> = {}): ComparisonSession => ({
    groupId: 'g1',
    side: 'B',
    loudness: { a: null, b: null },
    matchDb: null,
    matchLimited: false,
    measurement: 'web-master',
    transitioning: false,
    ...overrides,
});

function setRuns(runs: AgentRun[]): void {
    agentRunStore.set({ schemaVersion: 1, runs });
}

/**
 * `getAgentChangeComparisonView` and `agentChangeComparisonStore` are mocked
 * independently: the view mock controls what the workspace renders, and the
 * store carries only what the unmount cleanup reads directly. Both need
 * setting to reproduce one real comparison state.
 */
function setComparisonView(active: ComparisonSession | null, lastEnded: ComparisonEnding | null = null): void {
    getAgentChangeComparisonViewMock.mockReturnValue({ active, lastEnded });
    agentChangeComparisonStore.set({ active, lastEnded });
}

beforeEach(() => {
    vi.clearAllMocks();
    agentRunControlsMock.listDecisions.mockReturnValue([]);
    agentRunControlsMock.list.mockReturnValue([]);
    agentRunControlsMock.get.mockReturnValue(null);
    getProviderRouteViewMock.mockReturnValue(null);
    agentChangeComparisonMock.availability.mockReturnValue({ available: true });
    agentChangeComparisonMock.start.mockResolvedValue({ status: 'started' });
    agentChangeComparisonMock.toggle.mockResolvedValue({ status: 'A' });
    agentChangeComparisonMock.end.mockResolvedValue(undefined);
    // Mirrors the real projection: one view per stored confirmation, none for an unknown id.
    getAgentApprovalViewMock.mockImplementation(({ confirmationId }: { confirmationId: string }) => {
        const stored = pendingActionConfirmationStore.value?.confirmations.find(
            (candidate) => candidate.id === confirmationId
        );
        if (stored === undefined) {
            return null;
        }
        return approvalView({
            confirmationId: stored.id,
            status: stored.status,
            prompt: stored.prompt,
            actionLabels: stored.actionLabels,
        });
    });
    setRuns([]);
    aiActionHistoryStore.set({ groups: [], panelOpen: false });
    pendingActionConfirmationStore.set({ confirmations: [] });
    setComparisonView(null);
});

describe('AgentWorkspace', () => {
    it('preserves repeated proposal and history actions across updates without duplicate keys', () => {
        const consoleError = vi.spyOn(console, 'error');
        try {
            const repeated = 'Add track (audio)';
            const labels = [repeated, repeated, repeated, 'Set track name'];
            const actions: AiActionGroup['actions'] = [
                ...Array.from({ length: 3 }, () => ({
                    kind: 'appAction' as const,
                    actionType: 'addTrack',
                    label: repeated,
                })),
                { kind: 'appAction', actionType: 'renameTrack', label: 'Set track name' },
            ];
            agentRunControlsMock.list.mockReturnValue([projection()]);
            agentRunControlsMock.get.mockReturnValue(projection());
            setRuns([run()]);
            pendingActionConfirmationStore.set({ confirmations: [confirmation({ actionLabels: labels })] });
            aiActionHistoryStore.set({ groups: [historyGroup({ actions })], panelOpen: false });

            render(<AgentWorkspace />);
            const rowText = (name: string) =>
                within(screen.getByRole('list', { name }))
                    .getAllByRole('listitem')
                    .map((row) => row.textContent);
            expect(rowText('Proposed actions')).toEqual(labels);
            expect(rowText('Actions for Add a bassline')).toEqual(labels);

            act(() => {
                pendingActionConfirmationStore.set({
                    confirmations: [confirmation({ actionLabels: [repeated, 'Set track name'] })],
                });
                aiActionHistoryStore.set({
                    groups: [historyGroup({ actions: [actions[0]!, actions[3]!] })],
                    panelOpen: false,
                });
            });
            expect(rowText('Proposed actions')).toEqual([repeated, 'Set track name']);
            expect(rowText('Actions for Add a bassline')).toEqual([repeated, 'Set track name']);
            expect(
                consoleError.mock.calls.filter((args) => args.some((arg) => String(arg).includes('same key')))
            ).toEqual([]);
        } finally {
            consoleError.mockRestore();
        }
    });

    it('connects one proposed audition and retires its sound before changing the selected groups', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                canConfirm: false,
                intentGroups: [
                    intentGroup({ id: 'group-a', summary: 'First edit' }),
                    intentGroup({ id: 'group-b', summary: 'Second edit' }),
                ],
            })
        );
        render(<AgentWorkspace />);
        const comparison = screen.getByRole('region', { name: 'Measured audio comparison' });
        expect(screen.getAllByRole('region', { name: 'Measured audio comparison' })).toHaveLength(1);
        expect(comparison).toHaveAttribute('data-confirmation-id', 'confirmation-1');
        // The Workspace names itself, so closing the chat never stops what it started.
        expect(comparison).toHaveAttribute('data-surface', 'agent-workspace');
        expect(comparison).toHaveTextContent('group-a,group-b');
        stopMeasuredPreviewAuditionMock.mockImplementationOnce((input: { confirmationId: string }) => {
            expect(input).toEqual({ confirmationId: 'confirmation-1' });
            expect(comparison).toHaveTextContent('group-a,group-b');
        });
        fireEvent.click(screen.getByRole('checkbox', { name: 'Include group 2: Second edit' }));
        expect(stopMeasuredPreviewAuditionMock).toHaveBeenCalledTimes(1);
        expect(comparison).toHaveTextContent('group-a');
        expect(screen.getByRole('button', { name: 'Confirm agent actions' })).toBeDisabled();
    });
    it('renders an empty state when no agent runs exist', () => {
        render(<AgentWorkspace />);

        expect(screen.getByText('No agent runs yet')).toBeInTheDocument();
        expect(screen.queryAllByRole('option')).toHaveLength(0);
    });

    it('lists runs newest first and selects the newest by default', () => {
        agentRunControlsMock.list.mockReturnValue([
            projection({ runId: 'run-2', request: 'Newest request' }),
            projection({ runId: 'run-1', request: 'Older request' }),
        ]);
        setRuns([
            run({ runId: 'run-2', request: 'Newest request' }),
            run({ runId: 'run-1', request: 'Older request' }),
        ]);

        render(<AgentWorkspace />);

        const options = screen.getAllByRole('option');
        expect(options).toHaveLength(2);
        expect(options[0]).toHaveAttribute('aria-selected', 'true');
        expect(options[1]).toHaveAttribute('aria-selected', 'false');
        const summary = within(screen.getByRole('region', { name: 'Run summary' }));
        expect(summary.getByText('Newest request')).toBeInTheDocument();
    });

    it('consumes each exact-run request once, focuses it, and permits later manual selection', () => {
        agentRunControlsMock.list.mockReturnValue([
            projection({ runId: 'run-2', request: 'Newest request' }),
            projection({ runId: 'run-1', request: 'Older request' }),
        ]);
        setRuns([
            run({ runId: 'run-2', request: 'Newest request' }),
            run({ runId: 'run-1', request: 'Older request' }),
        ]);
        const rendered = render(<AgentWorkspace />);
        const requestedRun = { runId: 'run-1' };
        rendered.rerender(<AgentWorkspace requestedRun={requestedRun} />);
        expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('heading', { name: 'Run summary' })).toHaveFocus();
        expect(screen.getByRole('heading', { name: 'Run summary' })).toHaveClass('text-text-name');
        fireEvent.click(screen.getAllByRole('option')[0]!);
        rendered.rerender(<AgentWorkspace requestedRun={requestedRun} />);
        expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');
        rendered.rerender(<AgentWorkspace requestedRun={{ runId: 'run-1' }} />);
        expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('heading', { name: 'Run summary' })).toHaveFocus();
    });

    it('keeps the scrolling workspace column from collapsing its sections', () => {
        agentRunControlsMock.list.mockReturnValue([projection({ runId: 'run-1', request: 'Some request' })]);
        setRuns([run({ runId: 'run-1', request: 'Some request' })]);

        render(<AgentWorkspace />);

        const scrollingColumn = screen.getByRole('region', { name: 'Run summary' }).parentElement;
        expect(scrollingColumn).toHaveClass('overflow-y-auto', '[&>*]:shrink-0');
    });

    it('moves selection with ArrowDown while focus stays on the listbox', () => {
        agentRunControlsMock.list.mockReturnValue([
            projection({ runId: 'run-3', request: 'Newest request' }),
            projection({ runId: 'run-2', request: 'Middle request' }),
            projection({ runId: 'run-1', request: 'Older request' }),
        ]);
        setRuns([
            run({ runId: 'run-3', request: 'Newest request' }),
            run({ runId: 'run-2', request: 'Middle request' }),
            run({ runId: 'run-1', request: 'Older request' }),
        ]);

        render(<AgentWorkspace />);
        const listbox = screen.getByRole('listbox');
        listbox.focus();
        fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
        fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });

        const options = screen.getAllByRole('option');
        expect(options[2]).toHaveAttribute('aria-selected', 'true');
        expect(listbox).toHaveAttribute('aria-activedescendant', options[2]!.id);
        expect(document.activeElement).toBe(listbox);
    });

    it('activates a run with Enter and moves focus to the summary heading', () => {
        agentRunControlsMock.list.mockReturnValue([
            projection({ runId: 'run-2', request: 'Newest request' }),
            projection({ runId: 'run-1', request: 'Older request' }),
        ]);
        setRuns([
            run({ runId: 'run-2', request: 'Newest request' }),
            run({ runId: 'run-1', request: 'Older request' }),
        ]);

        render(<AgentWorkspace />);
        const listbox = screen.getByRole('listbox');
        listbox.focus();
        fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
        fireEvent.keyDown(document.activeElement!, { key: 'Enter' });

        expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Run summary' }));
        const summary = within(screen.getByRole('region', { name: 'Run summary' }));
        expect(summary.getByText('Older request')).toBeInTheDocument();
    });

    it('activates a run with a click and moves focus to the summary heading', () => {
        agentRunControlsMock.list.mockReturnValue([
            projection({ runId: 'run-2', request: 'Newest request' }),
            projection({ runId: 'run-1', request: 'Older request' }),
        ]);
        setRuns([
            run({ runId: 'run-2', request: 'Newest request' }),
            run({ runId: 'run-1', request: 'Older request' }),
        ]);

        render(<AgentWorkspace />);
        fireEvent.click(screen.getAllByRole('option')[1]!);

        expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Run summary' }));
        const summary = within(screen.getByRole('region', { name: 'Run summary' }));
        expect(summary.getByText('Older request')).toBeInTheDocument();
    });

    it("shows only the selected run's pending approvals", () => {
        agentRunControlsMock.list.mockReturnValue([
            projection({ runId: 'run-2', request: 'Newest request' }),
            projection({ runId: 'run-1', request: 'Older request' }),
        ]);
        setRuns([
            run({ runId: 'run-2', request: 'Newest request' }),
            run({ runId: 'run-1', request: 'Older request' }),
        ]);
        pendingActionConfirmationStore.set({
            confirmations: [
                confirmation({ id: 'confirmation-2', runId: 'run-2', actionLabels: ['Create track Drums'] }),
                confirmation({ id: 'confirmation-1', runId: 'run-1', actionLabels: ['Create track Bass'] }),
            ],
        });

        render(<AgentWorkspace />);

        expect(screen.getByText('Create track Drums')).toBeInTheDocument();
        expect(screen.queryByText('Create track Bass')).not.toBeInTheDocument();

        fireEvent.click(screen.getAllByRole('option')[1]!);

        expect(screen.getByText('Create track Bass')).toBeInTheDocument();
        expect(screen.queryByText('Create track Drums')).not.toBeInTheDocument();
    });

    it("reverts the receipt's own history group when several exist", () => {
        const receipts = [{ workId: 'work-1', receiptIdentity: 'receipt-1', revertGroupId: 'g2' }];
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection({ committedReceipts: receipts }));
        setRuns([run()]);
        const newestGroup = historyGroup({ id: 'group-1', groupId: 'g1', timestamp: 200 });
        const receiptGroup = historyGroup({ id: 'group-2', groupId: 'g2', timestamp: 100 });
        aiActionHistoryStore.set({ groups: [newestGroup, receiptGroup], panelOpen: false });

        render(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('button', { name: 'Revert receipt work-1' }));

        expect(revertAiActionGroupMock).toHaveBeenCalledExactlyOnceWith(receiptGroup);
        expect(revertAiActionGroupMock).not.toHaveBeenCalledWith(newestGroup);
    });

    it('keeps the polite phase region mounted before a run exists and announces terminal outcomes as a sibling alert', () => {
        const { rerender } = render(<AgentWorkspace />);

        expect(screen.getByRole('status')).toBeInTheDocument();

        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection({ phase: 'completed' }));
        act(() => {
            setRuns([run()]);
        });
        rerender(<AgentWorkspace />);

        const status = screen.getByRole('status');
        const alert = screen.getByRole('alert');
        expect(alert).toBeInTheDocument();
        expect(status).not.toContainElement(alert);
    });

    it('renders scope, protections and granted flags for the selected run', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([
            run({
                scope: {
                    targetIds: ['track-target'],
                    targetRanges: [{ startBeat: 0, endBeat: 8 }],
                    protectedTargetIds: ['track-protected'],
                    protectedRanges: [{ startBeat: 16, endBeat: 24 }],
                },
                grants: {
                    allowedOperationPrefixes: [],
                    create: true,
                    delete: false,
                    routing: false,
                    tempo: false,
                    master: false,
                    file: false,
                    audioUpload: false,
                    remoteGeneration: false,
                    autoCommit: false,
                },
            }),
        ]);

        render(<AgentWorkspace />);

        expect(screen.getByText('track-target')).toBeInTheDocument();
        expect(screen.getByText('track-protected')).toBeInTheDocument();
        expect(screen.getByText('0–8 beats')).toBeInTheDocument();
        expect(screen.getByText('create')).toBeInTheDocument();
        expect(screen.queryByText('delete')).not.toBeInTheDocument();
    });

    it('renders the interpreted plan without any reasoning field', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        const planned = {
            ...run({
                plan: {
                    summary: 'Bassline',
                    commandIds: [],
                    serializedBatchIdentity: null,
                    revision: null,
                    classification: 'simple',
                    showPlanPanel: true,
                    objective: 'Write a walking bassline',
                    interpretedConstraints: ['Stay in the key'],
                    scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                    steps: [{ order: 1, actionType: 'addNotes', description: 'Add eight notes' }],
                    expectedImpact: {
                        project: ['One clip gains notes'],
                        audible: { status: 'not-claimed', reason: 'No render' },
                    },
                    capabilities: [],
                    risks: ['Could clash with the melody'],
                    approvalPoints: [{ kind: 'command-confirmation', reason: 'Creates a clip' }],
                    validationStrategy: [],
                    stoppingConditions: [],
                    alternatives: [{ id: 'alt-1', label: 'Use a root-note bassline', changesAuthority: false }],
                    needsUserDecision: false,
                },
            }),
            reasoning: 'secret',
        };
        setRuns([planned]);

        const { container } = render(<AgentWorkspace />);

        expect(screen.getByText('Write a walking bassline')).toBeInTheDocument();
        expect(screen.getByText('addNotes: Add eight notes')).toBeInTheDocument();
        expect(container.textContent).not.toContain('secret');
    });

    describe('plan stopping conditions and audible claim', () => {
        afterEach(() => {
            // Unmount first: the panel subscribes to the track store, so resetting it while mounted updates outside act.
            cleanup();
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        });

        function plannedRun(overrides: {
            stoppingConditions: string[];
            audible: NonNullable<ReturnType<typeof run>['plan']>['expectedImpact']['audible'];
        }) {
            return run({
                plan: {
                    summary: 'Gain',
                    commandIds: [],
                    serializedBatchIdentity: null,
                    revision: null,
                    classification: 'simple',
                    showPlanPanel: true,
                    objective: 'Raise the vocal',
                    interpretedConstraints: [],
                    scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                    steps: [],
                    expectedImpact: { project: [], audible: overrides.audible },
                    capabilities: [],
                    risks: [],
                    approvalPoints: [],
                    validationStrategy: [],
                    stoppingConditions: overrides.stoppingConditions,
                    alternatives: [],
                    needsUserDecision: false,
                },
            });
        }

        it('lists the plan stopping conditions under their own label', () => {
            agentRunControlsMock.list.mockReturnValue([projection()]);
            setRuns([
                plannedRun({
                    stoppingConditions: ['Stop if the project revision changes', 'Stop if a render fails'],
                    audible: { status: 'not-claimed', reason: 'No render' },
                }),
            ]);

            render(<AgentWorkspace />);

            const list = screen.getByRole('list', { name: 'Stopping conditions' });
            expect(
                within(list)
                    .getAllByRole('listitem')
                    .map((item) => item.textContent)
            ).toEqual(['Stop if the project revision changes', 'Stop if a render fails']);
        });

        it('renders a repeated stopping condition once per occurrence without a duplicate-key warning', () => {
            agentRunControlsMock.list.mockReturnValue([projection()]);
            setRuns([
                plannedRun({
                    stoppingConditions: ['Stop if a render fails', 'Stop if a render fails'],
                    audible: { status: 'not-claimed', reason: 'No render' },
                }),
            ]);
            const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

            render(<AgentWorkspace />);

            const list = screen.getByRole('list', { name: 'Stopping conditions' });
            const sameKeyWarnings = consoleError.mock.calls.filter((call) =>
                call.some((part) => typeof part === 'string' && part.includes('same key'))
            );
            consoleError.mockRestore();
            expect(within(list).getAllByText('Stop if a render fails')).toHaveLength(2);
            expect(sameKeyWarnings).toEqual([]);
        });

        it('renders no stopping-conditions list or placeholder when the plan has none', () => {
            agentRunControlsMock.list.mockReturnValue([projection()]);
            setRuns([plannedRun({ stoppingConditions: [], audible: { status: 'not-claimed', reason: 'No render' } })]);

            const { container } = render(<AgentWorkspace />);

            expect(screen.queryByRole('list', { name: 'Stopping conditions' })).not.toBeInTheDocument();
            expect(container.textContent).not.toMatch(/Stopping conditions/u);
            expect(screen.getByText('Audible impact not-claimed: No render')).toBeInTheDocument();
        });

        it('names the range of each line when one metric of a target was measured over several', () => {
            agentRunControlsMock.list.mockReturnValue([projection()]);
            const loudness = (startBeat: number, endBeat: number, delta: number) => ({
                targetId: 'master-uuid',
                targetKind: 'master' as const,
                range: { startBeat, endBeat, sectionId: null },
                metricId: 'integratedLoudness',
                baseline: { value: -14, unit: 'LUFS' },
                preview: { value: -14 + delta, unit: 'LUFS' },
                delta: { value: delta, unit: 'LU' },
            });
            setRuns([
                plannedRun({
                    stoppingConditions: [],
                    audible: {
                        status: 'measured',
                        revision: 'revision-1',
                        batchContentHash: 'hash-1',
                        metrics: [loudness(0, 4, 1.5), loudness(4, 8, 0.8)],
                    },
                }),
            ]);

            render(<AgentWorkspace />);

            const list = screen.getByRole('list', { name: 'Measured audible impact' });
            expect(
                within(list)
                    .getAllByRole('listitem')
                    .map((item) => item.textContent)
            ).toEqual([
                'Master integratedLoudness (beats 0–4): -14.00 LUFS → -12.50 LUFS (+1.50 LU)',
                'Master integratedLoudness (beats 4–8): -14.00 LUFS → -13.20 LUFS (+0.80 LU)',
            ]);
        });

        it('tells apart ranges with equal beats over different sections', () => {
            agentRunControlsMock.list.mockReturnValue([projection()]);
            const loudness = (sectionId: string | null, delta: number) => ({
                targetId: 'master-uuid',
                targetKind: 'master' as const,
                range: { startBeat: 0, endBeat: 4, sectionId },
                metricId: 'integratedLoudness',
                baseline: { value: -14, unit: 'LUFS' },
                preview: { value: -14 + delta, unit: 'LUFS' },
                delta: { value: delta, unit: 'LU' },
            });
            const runWithChorusDelta = (chorusDelta: number) =>
                plannedRun({
                    stoppingConditions: [],
                    audible: {
                        status: 'measured',
                        revision: 'revision-1',
                        batchContentHash: 'hash-1',
                        metrics: [loudness('verse', 1.5), loudness('chorus', chorusDelta)],
                    },
                });
            const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            setRuns([runWithChorusDelta(0.8)]);

            const { rerender } = render(<AgentWorkspace />);

            const list = screen.getByRole('list', { name: 'Measured audible impact' });
            expect(
                within(list)
                    .getAllByRole('listitem')
                    .map((item) => item.textContent)
            ).toEqual([
                'Master integratedLoudness (beats 0–4, section verse): -14.00 LUFS → -12.50 LUFS (+1.50 LU)',
                'Master integratedLoudness (beats 0–4, section chorus): -14.00 LUFS → -13.20 LUFS (+0.80 LU)',
            ]);

            act(() => {
                setRuns([runWithChorusDelta(0.3)]);
            });
            rerender(<AgentWorkspace />);

            expect(
                within(screen.getByRole('list', { name: 'Measured audible impact' }))
                    .getAllByRole('listitem')
                    .map((item) => item.textContent)
            ).toEqual([
                'Master integratedLoudness (beats 0–4, section verse): -14.00 LUFS → -12.50 LUFS (+1.50 LU)',
                'Master integratedLoudness (beats 0–4, section chorus): -14.00 LUFS → -13.70 LUFS (+0.30 LU)',
            ]);
            const duplicateKeyWarnings = consoleError.mock.calls.filter((call) =>
                call.some((part) => typeof part === 'string' && part.includes('same key'))
            );
            consoleError.mockRestore();
            expect(duplicateKeyWarnings).toEqual([]);
        });

        it('names each measured target as the approval card does and prints each moved figure in its format', () => {
            trackStore.set({
                tracks: [createTrack({ id: 'track-uuid-1', name: 'Lead Vocal', kind: 'audio' })],
                selectedTrackId: null,
                ghostClips: [],
            });
            agentRunControlsMock.list.mockReturnValue([projection()]);
            setRuns([
                plannedRun({
                    stoppingConditions: [],
                    audible: {
                        status: 'measured',
                        revision: 'revision-1',
                        batchContentHash: 'hash-1',
                        metrics: [
                            {
                                targetId: 'track-uuid-1',
                                targetKind: 'track',
                                range: { startBeat: 0, endBeat: 4, sectionId: null },
                                metricId: 'rms',
                                baseline: { value: -20.123456789, unit: 'dBFS' },
                                preview: { value: -17.0000001, unit: 'dBFS' },
                                delta: { value: 3.123456689, unit: 'dB' },
                            },
                            {
                                targetId: 'master-uuid',
                                targetKind: 'master',
                                range: { startBeat: 0, endBeat: 4, sectionId: null },
                                metricId: 'truePeak',
                                baseline: { value: -3, unit: 'dBTP' },
                                preview: { value: -4.5, unit: 'dBTP' },
                                delta: { value: -1.5, unit: 'dB' },
                            },
                            {
                                targetId: 'bus-uuid',
                                targetKind: 'bus',
                                range: { startBeat: 0, endBeat: 4, sectionId: null },
                                metricId: 'crestFactor',
                                baseline: { value: 9, unit: 'dB' },
                                preview: { value: 9.5, unit: 'dB' },
                                delta: { value: 0.5, unit: 'dB' },
                            },
                        ],
                    },
                }),
            ]);

            const { container } = render(<AgentWorkspace />);

            expect(screen.getByText('Audible impact measured')).toBeInTheDocument();
            const list = screen.getByRole('list', { name: 'Measured audible impact' });
            expect(
                within(list)
                    .getAllByRole('listitem')
                    .map((item) => item.textContent)
            ).toEqual([
                'Lead Vocal rms: -20.12 dBFS → -17.00 dBFS (+3.12 dB)',
                'Master truePeak: -3.00 dBTP → -4.50 dBTP (-1.50 dB)',
                'bus-uuid crestFactor: 9.00 dB → 9.50 dB (+0.50 dB)',
            ]);
            expect(container.textContent).not.toContain('track-uuid-1');
            expect(container.textContent).not.toContain('master-uuid');
            expect(screen.queryByText(/Audible impact not-claimed/u)).not.toBeInTheDocument();
        });

        describe('a predicted claim', () => {
            type Predicted = Extract<
                NonNullable<ReturnType<typeof run>['plan']>['expectedImpact']['audible'],
                { status: 'predicted' }
            >;
            const centroid = (
                outcome: Predicted['predictions'][number]['outcome']
            ): Predicted['predictions'][number] => ({
                goalId: 'centroid',
                stepId: 'overall',
                metricId: 'spectralCentroid',
                band: null,
                targetIds: ['track-uuid-1'],
                referenceTargetIds: [],
                range: { startBeat: 0, endBeat: 4, sectionId: null },
                relation: 'increase',
                targetValue: null,
                tolerance: 0,
                source: { kind: 'unsupported' },
                outcome,
            });
            const claim = (overrides: Partial<Predicted>): Predicted => ({
                status: 'predicted',
                kind: 'perceptual',
                revision: 'revision-1',
                batchContentHash: 'hash-1',
                predictions: [centroid(null)],
                verification: null,
                observed: { status: 'listed', metrics: [] },
                ...overrides,
            });
            const outcome = (observed: number, status: 'verified' | 'blocked') => ({
                baseline: [1000],
                observed: [observed],
                reference: [],
                unit: 'hertz',
                status,
            });

            beforeEach(() => {
                trackStore.set({
                    tracks: [createTrack({ id: 'track-uuid-1', name: 'Lead Vocal', kind: 'audio' })],
                    selectedTrackId: null,
                    ghostClips: [],
                });
                agentRunControlsMock.list.mockReturnValue([projection()]);
            });

            const predictions = () =>
                within(screen.getByRole('list', { name: 'Predicted audible impact' }))
                    .getAllByRole('listitem')
                    .map((item) => item.textContent);

            it('states the prediction and that it awaits a preview, without calling it measured', () => {
                setRuns([plannedRun({ stoppingConditions: [], audible: claim({}) })]);
                render(<AgentWorkspace />);
                expect(screen.getByText('Audible impact predicted')).toBeInTheDocument();
                expect(predictions()).toEqual(['Lead Vocal spectralCentroid: predicted to increase; awaiting preview']);
                expect(screen.queryByRole('list', { name: 'Measured audible impact' })).not.toBeInTheDocument();
                expect(screen.queryByText(/Audible impact measured/u)).not.toBeInTheDocument();
            });

            it('shows the prediction beside the figures it held to, and the measured change apart', () => {
                setRuns([
                    plannedRun({
                        stoppingConditions: [],
                        audible: claim({
                            predictions: [centroid(outcome(1400, 'verified'))],
                            verification: { status: 'verified', failure: null, reason: 'Satisfied.' },
                            observed: {
                                status: 'listed',
                                metrics: [
                                    {
                                        targetId: 'track-uuid-1',
                                        targetKind: 'track',
                                        range: { startBeat: 0, endBeat: 4, sectionId: null },
                                        metricId: 'spectralCentroid',
                                        baseline: { value: 1000, unit: 'hertz' },
                                        preview: { value: 1400, unit: 'hertz' },
                                        delta: { value: 400, unit: 'hertz' },
                                    },
                                ],
                            },
                        }),
                    }),
                ]);
                render(<AgentWorkspace />);
                expect(predictions()).toEqual([
                    'Lead Vocal spectralCentroid: predicted to increase; held: 1000.00 hertz → 1400.00 hertz',
                ]);
                expect(
                    within(screen.getByRole('list', { name: 'Measured audible impact' }))
                        .getAllByRole('listitem')
                        .map((item) => item.textContent)
                ).toEqual(['Lead Vocal spectralCentroid: 1000.00 hertz → 1400.00 hertz (+400.00 hertz)']);
            });

            it('says a contradicted prediction did not hold, with the figures that contradicted it', () => {
                setRuns([
                    plannedRun({
                        stoppingConditions: [],
                        audible: claim({
                            predictions: [centroid(outcome(800, 'blocked'))],
                            verification: { status: 'blocked', failure: 'out-of-tolerance', reason: 'Not satisfied.' },
                        }),
                    }),
                ]);
                render(<AgentWorkspace />);
                expect(predictions()).toEqual([
                    'Lead Vocal spectralCentroid: predicted to increase; did not hold: 1000.00 hertz → 800.00 hertz',
                ]);
            });

            it('says why a prediction could not be verified when nothing was read for it', () => {
                setRuns([
                    plannedRun({
                        stoppingConditions: [],
                        audible: claim({
                            predictions: [
                                centroid({ baseline: [], observed: [], reference: [], unit: null, status: 'blocked' }),
                            ],
                            verification: {
                                status: 'blocked',
                                failure: 'contradictory',
                                reason: 'The frozen objective criteria contradict each other.',
                            },
                        }),
                    }),
                ]);
                render(<AgentWorkspace />);
                expect(predictions()).toEqual([
                    'Lead Vocal spectralCentroid: predicted to increase; not verified: The frozen objective criteria contradict each other.',
                ]);
            });

            it('names the reference of a comparative prediction', () => {
                setRuns([
                    plannedRun({
                        stoppingConditions: [],
                        audible: claim({
                            kind: 'comparative',
                            predictions: [
                                {
                                    ...centroid(null),
                                    relation: 'greater-than-current',
                                    referenceTargetIds: ['master-uuid'],
                                },
                            ],
                        }),
                    }),
                ]);
                render(<AgentWorkspace />);
                expect(predictions()).toEqual([
                    'Lead Vocal spectralCentroid: predicted to exceed master-uuid; awaiting preview',
                ]);
            });

            it('says the measured list is omitted when more moved than a plan can list', () => {
                setRuns([
                    plannedRun({
                        stoppingConditions: [],
                        audible: claim({ observed: { status: 'omitted', reason: 'Too many figures moved.' } }),
                    }),
                ]);
                render(<AgentWorkspace />);
                expect(screen.getByText('Measured: Too many figures moved.')).toBeInTheDocument();
            });
        });
    });

    it('announces phase in a polite live region and a terminal outcome in an alert', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection({ phase: 'running' }));
        setRuns([run()]);

        const { rerender } = render(<AgentWorkspace />);

        const status = screen.getByRole('status');
        expect(status).toHaveTextContent('Phase: running');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();

        agentRunControlsMock.get.mockReturnValue(
            projection({ phase: 'failed', allowedActions: { cancel: false, resume: false, retryWorkIds: [] } })
        );
        rerender(<AgentWorkspace />);

        expect(screen.getByRole('alert')).toHaveTextContent('Run failed');
    });

    it('renders the provider route view fields', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        getProviderRouteViewMock.mockReturnValue(routeView());

        const { rerender } = render(<AgentWorkspace />);

        expect(screen.getByText('cloud (remote)')).toBeInTheDocument();
        expect(screen.getByText('cloud / anthropic / sonnet (remote)')).toBeInTheDocument();
        expect(screen.getByText('unavailable: no-webgpu')).toBeInTheDocument();
        expect(screen.getByText('provider-reported over 1 attempts')).toBeInTheDocument();

        getProviderRouteViewMock.mockReturnValue(null);
        rerender(<AgentWorkspace />);

        expect(screen.getByText('Route not resolved')).toBeInTheDocument();
    });

    it('renders incomplete provider cost as a reserved estimate in both route and approval views', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        const incompleteCost = {
            category: 'remoteTokens',
            reserved: 100,
            actual: 9,
            provenance: 'versioned-estimate',
            final: false,
        };
        getProviderRouteViewMock.mockReturnValue({ ...routeView(), cost: [incompleteCost] });
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(approvalView({ cost: [incompleteCost] }));

        render(<AgentWorkspace />);

        expect(screen.getByText('remoteTokens 100 reserved versioned-estimate; known minimum 9')).toBeInTheDocument();
        expect(
            screen.getByText('Cost: remoteTokens 100 reserved versioned-estimate; known minimum 9')
        ).toBeInTheDocument();
    });

    it('lists every route option with its admission verdict and the run fallback policy', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        getProviderRouteViewMock.mockReturnValue(routeView());

        const { rerender } = render(<AgentWorkspace />);

        const options = within(screen.getByRole('list', { name: 'Route options' })).getAllByRole('listitem');
        expect(options).toHaveLength(2);
        expect(options[0]).toHaveAttribute('data-admitted', 'false');
        expect(options[0]).toHaveTextContent('webllm: platform-unavailable, model-not-installed');
        expect(options[1]).toHaveAttribute('data-admitted', 'true');
        expect(options[1]).toHaveTextContent('cloud');
        expect(screen.getByText('hosted provider only, no local fallback')).toBeInTheDocument();
        expect(screen.queryByText('hosted first, local fallback')).not.toBeInTheDocument();

        getProviderRouteViewMock.mockReturnValue({ ...routeView(), fallbackPolicy: 'local-only' });
        rerender(<AgentWorkspace />);

        expect(screen.getByText('local only, never widens to a hosted provider')).toBeInTheDocument();
    });

    it('keeps an unverified metric proposal visible and subscribes to its approval transition', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        const criterion = 'Lead Vocal: spectral centroid must decrease over Chorus. Objective proxy only.';
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                canConfirm: false,
                intentGroups: [intentGroup()],
                metricGoals: {
                    status: 'blocked',
                    reason: 'Actual compatible preview measurements are missing.',
                    criteria: [{ goalId: 'warm-centroid', stepId: 'warm-vocal', criterionText: criterion }],
                },
                rePreview: { available: true, reason: null },
            })
        );
        render(<AgentWorkspace />);
        expect(screen.getByRole('button', { name: 'Confirm agent actions' })).toBeDisabled();
        expect(screen.getByText('Actual compatible preview measurements are missing.')).toBeInTheDocument();
        expect(screen.getByText(criterion)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Re-preview agent actions' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Confirm agent actions' }));
        expect(confirmPendingChatActionsMock).not.toHaveBeenCalled();
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                intentGroups: [intentGroup()],
                metricGoals: {
                    status: 'verified',
                    reason: null,
                    criteria: [{ goalId: 'warm-centroid', stepId: 'warm-vocal', criterionText: criterion }],
                },
            })
        );
        act(() => {
            pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        });
        expect(screen.getByText('Objective verification: verified')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Confirm agent actions' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Confirm agent actions' }));
        expect(confirmPendingChatActionsMock).toHaveBeenCalledExactlyOnceWith({ confirmationId: 'confirmation-1' });
    });

    it('renders the semantic approval view for a pending proposal', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                intentGroups: [
                    intentGroup({ id: 'group-a', summary: 'Create the bass track' }),
                    intentGroup({
                        id: 'group-b',
                        summary: 'Add eight notes',
                        affectedTrackIds: ['track-9'],
                        estimatedAudioImpact: { level: 'audible', summary: 'Changes what is heard' },
                        warnings: ['overwrite: replaces two notes'],
                        dependsOnGroupIds: ['group-a'],
                    }),
                ],
                destructiveChanges: [
                    {
                        groupId: 'group-b',
                        classification: 'overwrite',
                        consequence: 'Replaces two notes',
                        recovery: 'inverse',
                    },
                ],
                budgets: { maxCommands: 4, maxCreatedTracks: 1 },
                freshness: { status: 'stale', reason: 'The project moved on.' },
            })
        );

        render(<AgentWorkspace />);

        const groups = within(screen.getByRole('list', { name: 'Intent groups' })).getAllByRole('listitem');
        expect(groups).toHaveLength(2);
        expect(groups[1]).toHaveTextContent('Add eight notes');
        expect(groups[1]).toHaveTextContent('Tracks: track-9');
        expect(groups[1]).toHaveTextContent('audible: Changes what is heard');
        expect(groups[1]).toHaveTextContent('Warnings: overwrite: replaces two notes');
        expect(
            within(screen.getByRole('list', { name: 'Destructive changes' })).getByText(
                'overwrite: Replaces two notes (recovery: inverse)'
            )
        ).toBeInTheDocument();
        expect(screen.getByText('Scope: track-9')).toBeInTheDocument();
        expect(screen.getByText('Protected: track-1')).toBeInTheDocument();
        expect(screen.getByText('Protected ranges: 1')).toBeInTheDocument();
        expect(screen.getByText('Risk: bounded-reversible — confirm')).toBeInTheDocument();
        expect(screen.getByText('Trust mode: guarded')).toBeInTheDocument();
        expect(screen.getByText('Budgets: maxCommands: 4, maxCreatedTracks: 1')).toBeInTheDocument();
        expect(screen.getByText('Valid while project revision revision-7')).toBeInTheDocument();
        expect(screen.getByText('stale')).toHaveAttribute('data-freshness', 'stale');
        expect(screen.getByText('The project moved on.')).toBeInTheDocument();
    });

    // Red when the section stops rendering each adopted recipe's title beside the name of its target track.
    it('renders each adopted recipe by title beside the name of its target track', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                recipes: [
                    {
                        recipeId: 'vocal-warm',
                        title: 'Chest-register lift with a softened upper shelf',
                        targetId: 'track-lead',
                        targetName: 'Lead Vocal',
                        valueSourceLabel: null,
                    },
                    {
                        recipeId: 'drums-punchy',
                        title: 'Transient lift',
                        targetId: 'track-gone',
                        targetName: null,
                        valueSourceLabel: null,
                    },
                ],
            })
        );

        render(<AgentWorkspace />);

        const recipes = within(screen.getByRole('list', { name: 'Adopted recipes' })).getAllByRole('listitem');
        expect(recipes).toHaveLength(2);
        expect(recipes[0]).toHaveTextContent(
            /^Recipe: Chest-register lift with a softened upper shelf on Lead Vocal$/u
        );
        expect(recipes[1]).toHaveTextContent(/^Recipe: Transient lift on a track no longer in the project$/u);
    });

    // Red when a vibe batch's recipe line stops saying whether its values came from measurements or defaults.
    it('says on each vibe batch recipe line whether its values were chosen from measurements or kept at defaults', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                recipes: [
                    {
                        recipeId: 'vocal-warm',
                        title: 'Chest-register lift',
                        targetId: 'track-lead',
                        targetName: 'Lead Vocal',
                        valueSourceLabel: 'values chosen from measurements',
                    },
                    {
                        recipeId: 'bass-warm',
                        title: 'Low shelf lift',
                        targetId: 'track-bass',
                        targetName: 'Bass',
                        valueSourceLabel: 'catalogue defaults',
                    },
                ],
            })
        );

        render(<AgentWorkspace />);

        const recipes = within(screen.getByRole('list', { name: 'Adopted recipes' })).getAllByRole('listitem');
        expect(recipes.map((recipe) => recipe.textContent)).toEqual([
            'Recipe: Chest-register lift on Lead Vocal — values chosen from measurements',
            'Recipe: Low shelf lift on Bass — catalogue defaults',
        ]);
    });

    it('says which batch of a larger request a proposal is, and says nothing for a single batch', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(approvalView({ batchPosition: { index: 2, total: 4 } }));

        const { unmount } = render(<AgentWorkspace />);

        expect(screen.getByText('Batch 2 of 4')).toBeInTheDocument();
        unmount();
        getAgentApprovalViewMock.mockReturnValue(approvalView());
        render(<AgentWorkspace />);
        expect(screen.queryByText(/^Batch \d+ of \d+$/u)).toBeNull();
    });

    // Red when a refined proposal stops showing what it changes against the proposal it replaced, or
    // shows it below the command list instead of above it.
    it('shows the changes from the previous proposal above the proposed commands', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                actionLabels: ['Set Drums gain by -1.5 dB', 'Mute Room'],
                previousProposalDiff: {
                    changes: [
                        {
                            kind: 'changed',
                            label: 'Set Drums gain by -1.5 dB',
                            fields: [{ field: 'deltaDb', previous: '-3 dB', next: '-1.5 dB' }],
                        },
                        { kind: 'added', label: 'Mute Room' },
                        { kind: 'removed', label: 'Pan Guitar -20' },
                    ],
                    unchangedCount: 2,
                },
            })
        );

        render(<AgentWorkspace />);

        const changes = screen.getByRole('region', { name: 'Changes from the previous proposal' });
        expect(
            within(changes)
                .getAllByRole('listitem')
                .map((item) => item.textContent)
        ).toEqual([
            'Changed: Set Drums gain by -1.5 dB (deltaDb -3 dB → -1.5 dB)',
            'Added: Mute Room',
            'Removed: Pan Guitar -20',
        ]);
        expect(within(changes).getByText('2 unchanged commands')).toBeInTheDocument();
        expect(within(changes).getByText('Changes from the previous proposal')).toHaveClass('text-text-name');
        const commands = screen.getByRole('list', { name: 'Proposed actions' });
        expect(changes.compareDocumentPosition(commands) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    // Red when a proposal a refinement replaced still offers a Confirm the backend would refuse.
    it('offers no Confirm or Cancel for a proposal a refinement replaced, and says why', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({ status: 'invalidated', error: 'Replaced by a refined proposal.' })
        );

        render(<AgentWorkspace />);

        const approvals = within(screen.getByRole('region', { name: 'Approvals' }));
        expect(approvals.getByText('Replaced by a refined proposal.')).toBeInTheDocument();
        expect(approvals.getByText('Status: invalidated')).toBeInTheDocument();
        expect(approvals.queryByRole('button', { name: 'Confirm agent actions' })).not.toBeInTheDocument();
        expect(approvals.queryByRole('button', { name: 'Cancel agent actions' })).not.toBeInTheDocument();
    });

    it('renders no recipe list for a proposal that adopted none', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(approvalView());

        render(<AgentWorkspace />);

        expect(screen.queryByRole('list', { name: 'Adopted recipes' })).not.toBeInTheDocument();
    });

    // Red when the approval section stops rendering a measured preview's figures beside the change.
    it('renders each measured metric as baseline to preview with its signed delta and unit', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                measuredPreview: {
                    targets: [
                        {
                            targetId: 'track-drums',
                            targetKind: 'track',
                            targetName: 'Drums',
                            metrics: [
                                {
                                    metricId: 'integratedLoudness',
                                    baseline: { value: -14.2, unit: 'LUFS' },
                                    preview: { value: -12.1, unit: 'LUFS' },
                                    delta: { value: 2.1, unit: 'LU' },
                                    incomparableReason: null,
                                },
                                {
                                    metricId: 'rms',
                                    baseline: { value: -18, unit: 'dBFS' },
                                    preview: { value: -19.5, unit: 'dBFS' },
                                    delta: { value: -1.5, unit: 'dB' },
                                    incomparableReason: null,
                                },
                                {
                                    metricId: 'truePeak',
                                    baseline: { value: -1, unit: 'dBTP' },
                                    preview: { value: -1, unit: 'dBTP' },
                                    delta: { value: 0, unit: 'dB' },
                                    incomparableReason: null,
                                },
                                {
                                    metricId: 'crestFactor',
                                    baseline: { value: 9.5, unit: 'dB' },
                                    preview: null,
                                    delta: null,
                                    incomparableReason: 'preview not measured',
                                },
                            ],
                        },
                    ],
                },
            })
        );

        render(<AgentWorkspace />);

        const metrics = within(screen.getByRole('list', { name: 'Measured preview of Drums' })).getAllByRole(
            'listitem'
        );
        expect(metrics.map((metric) => metric.textContent)).toEqual([
            'integratedLoudness: -14.20 LUFS → -12.10 LUFS (+2.10 LU)',
            'rms: -18.00 dBFS → -19.50 dBFS (-1.50 dB)',
            'truePeak: -1.00 dBTP → -1.00 dBTP (0.00 dB)',
            'crestFactor: not comparable (preview not measured)',
        ]);
    });

    it('carries dependents out of a deselected group and re-previews the remaining subset', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                intentGroups: [
                    intentGroup({ id: 'group-a', summary: 'Create the bass track' }),
                    intentGroup({ id: 'group-b', summary: 'Add eight notes', dependsOnGroupIds: ['group-a'] }),
                    intentGroup({ id: 'group-c', summary: 'Quantize the notes', dependsOnGroupIds: ['group-b'] }),
                    intentGroup({ id: 'group-d', summary: 'Rename the drum track' }),
                ],
            })
        );

        render(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('checkbox', { name: 'Include group 1: Create the bass track' }));

        expect(screen.getByRole('checkbox', { name: 'Include group 2: Add eight notes' })).not.toBeChecked();
        expect(screen.getByRole('checkbox', { name: 'Include group 3: Quantize the notes' })).not.toBeChecked();
        expect(screen.getByRole('checkbox', { name: 'Include group 4: Rename the drum track' })).toBeChecked();

        fireEvent.click(screen.getByRole('button', { name: 'Re-preview selected agent actions' }));

        expect(reproposePendingChatActionsMock).toHaveBeenCalledExactlyOnceWith({
            confirmationId: 'confirmation-1',
            selectedIntentGroupIds: ['group-d'],
        });
    });

    it('carries dependencies back in when a dependent group is reselected', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                intentGroups: [
                    intentGroup({ id: 'group-a', summary: 'Create the bass track' }),
                    intentGroup({ id: 'group-b', summary: 'Add eight notes', dependsOnGroupIds: ['group-a'] }),
                ],
            })
        );

        render(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('checkbox', { name: 'Include group 1: Create the bass track' }));
        fireEvent.click(screen.getByRole('checkbox', { name: 'Include group 2: Add eight notes' }));

        expect(screen.getByRole('checkbox', { name: 'Include group 1: Create the bass track' })).toBeChecked();
        expect(screen.getByRole('button', { name: 'Re-preview agent actions' })).toBeInTheDocument();
    });

    it('disables the group checkboxes and states the reason when partial acceptance is refused', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                intentGroups: [intentGroup({ id: 'group-a', summary: 'Create the bass track' })],
                partialAcceptance: { available: false, reason: 'The batch is one indivisible group.' },
            })
        );

        render(<AgentWorkspace />);

        expect(screen.getByRole('checkbox', { name: 'Include group 1: Create the bass track' })).toBeDisabled();
        expect(screen.getByText('The batch is one indivisible group.')).toBeInTheDocument();
    });

    it('disables re-preview once every group is unchecked, even while re-preview is available', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                intentGroups: [
                    intentGroup({ id: 'group-a', summary: 'Create the bass track' }),
                    intentGroup({ id: 'group-b', summary: 'Add eight notes' }),
                ],
                partialAcceptance: { available: true, reason: null },
                rePreview: { available: true, reason: null },
            })
        );

        render(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('checkbox', { name: 'Include group 1: Create the bass track' }));
        fireEvent.click(screen.getByRole('checkbox', { name: 'Include group 2: Add eight notes' }));

        const rePreviewButton = screen.getByRole('button', { name: 'Re-preview agent actions' });
        expect(rePreviewButton).toBeDisabled();

        fireEvent.click(rePreviewButton);
        expect(reproposePendingChatActionsMock).not.toHaveBeenCalled();
    });

    it('re-previews the whole proposal only when the projection says it is stale', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({ intentGroups: [intentGroup({ id: 'group-a', summary: 'Create the bass track' })] })
        );

        const { rerender } = render(<AgentWorkspace />);

        expect(screen.getByRole('button', { name: 'Re-preview agent actions' })).toBeDisabled();
        expect(screen.getByText('The proposal still matches the current project.')).toBeInTheDocument();

        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                intentGroups: [intentGroup({ id: 'group-a', summary: 'Create the bass track' })],
                freshness: { status: 'stale', reason: 'The project moved on.' },
                rePreview: { available: true, reason: null },
            })
        );
        rerender(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('button', { name: 'Re-preview agent actions' }));

        expect(reproposePendingChatActionsMock).toHaveBeenCalledExactlyOnceWith({
            confirmationId: 'confirmation-1',
            selectedIntentGroupIds: undefined,
        });
    });

    it('confirms and cancels a proposed approval through the AiRuntime use cases', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });

        render(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('button', { name: 'Confirm agent actions' }));
        fireEvent.click(screen.getByRole('button', { name: 'Cancel agent actions' }));

        expect(confirmPendingChatActionsMock).toHaveBeenCalledExactlyOnceWith({ confirmationId: 'confirmation-1' });
        expect(cancelPendingChatActionsMock).toHaveBeenCalledExactlyOnceWith({ confirmationId: 'confirmation-1' });

        act(() => {
            pendingActionConfirmationStore.set({ confirmations: [confirmation({ status: 'executed' })] });
        });

        expect(screen.queryByRole('button', { name: 'Confirm agent actions' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Cancel agent actions' })).not.toBeInTheDocument();
    });

    it('skips a confirmation whose approval view is unavailable instead of rendering a blank card', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({
            confirmations: [
                confirmation({ id: 'confirmation-1', createdAt: 20 }),
                confirmation({
                    id: 'confirmation-2',
                    createdAt: 10,
                    prompt: 'Add a chorus',
                    actionLabels: ['Create track Chorus'],
                }),
            ],
        });
        getAgentApprovalViewMock.mockImplementation(({ confirmationId }: { confirmationId: string }) =>
            confirmationId === 'confirmation-2' ? null : approvalView({ confirmationId })
        );

        render(<AgentWorkspace />);

        const approvals = within(screen.getByRole('region', { name: 'Approvals' }));
        expect(approvals.getAllByRole('list', { name: 'Proposed actions' })).toHaveLength(1);
        expect(approvals.getByText('Add a bassline')).toBeInTheDocument();
        expect(approvals.queryByText('Add a chorus')).not.toBeInTheDocument();
        expect(approvals.queryByText('Create track Chorus')).not.toBeInTheDocument();
    });

    it("re-previews the clicked card's own subset when two proposals share a run", () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        pendingActionConfirmationStore.set({
            confirmations: [
                confirmation({ id: 'confirmation-1', createdAt: 20 }),
                confirmation({
                    id: 'confirmation-2',
                    createdAt: 10,
                    prompt: 'Add a chorus',
                    actionLabels: ['Create track Chorus'],
                }),
            ],
        });
        const viewA = approvalView({
            confirmationId: 'confirmation-1',
            intentGroups: [
                intentGroup({ id: 'group-a1', summary: 'Create the bass track' }),
                intentGroup({ id: 'group-a2', summary: 'Add eight notes', dependsOnGroupIds: ['group-a1'] }),
            ],
        });
        const viewB = approvalView({
            confirmationId: 'confirmation-2',
            prompt: 'Add a chorus',
            intentGroups: [
                intentGroup({ id: 'group-b1', summary: 'Create the chorus section' }),
                intentGroup({ id: 'group-b2', summary: 'Layer harmony vocals', dependsOnGroupIds: ['group-b1'] }),
            ],
        });
        getAgentApprovalViewMock.mockImplementation(({ confirmationId }: { confirmationId: string }) =>
            confirmationId === 'confirmation-2' ? viewB : viewA
        );

        render(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('checkbox', { name: 'Include group 2: Layer harmony vocals' }));

        const rePreviewButtons = screen.getAllByRole('button', { name: 'Re-preview selected agent actions' });
        expect(rePreviewButtons).toHaveLength(1);
        fireEvent.click(rePreviewButtons[0]!);

        expect(reproposePendingChatActionsMock).toHaveBeenCalledExactlyOnceWith({
            confirmationId: 'confirmation-2',
            selectedIntentGroupIds: ['group-b1'],
        });
        expect(screen.getByRole('checkbox', { name: 'Include group 1: Create the bass track' })).toBeChecked();
        expect(screen.getByRole('checkbox', { name: 'Include group 2: Add eight notes' })).toBeChecked();
    });

    it('cancels the run only when the projection allows it', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(
            projection({ allowedActions: { cancel: false, resume: false, retryWorkIds: [] } })
        );
        setRuns([run()]);

        const { rerender } = render(<AgentWorkspace />);

        const disabledCancel = screen.getByRole('button', { name: 'Cancel agent run' });
        expect(disabledCancel).toBeDisabled();
        fireEvent.click(disabledCancel);
        expect(agentRunCancellationMock.cancel).not.toHaveBeenCalled();

        agentRunControlsMock.get.mockReturnValue(projection());
        rerender(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('button', { name: 'Cancel agent run' }));
        expect(agentRunCancellationMock.cancel).toHaveBeenCalledExactlyOnceWith({
            runId: 'run-1',
            reason: 'user-requested',
        });
    });

    it('reverts a committed receipt through its history group', () => {
        const receipts = [{ workId: 'work-1', receiptIdentity: 'receipt-1', revertGroupId: 'g1' }];
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection({ committedReceipts: receipts }));
        setRuns([run()]);
        const group = historyGroup();
        aiActionHistoryStore.set({ groups: [group], panelOpen: false });

        render(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('button', { name: 'Revert receipt work-1' }));
        expect(revertAiActionGroupMock).toHaveBeenCalledExactlyOnceWith(group);

        act(() => {
            aiActionHistoryStore.set({ groups: [], panelOpen: false });
        });

        const unavailable = screen.getByRole('button', { name: 'Revert receipt work-1' });
        expect(unavailable).toBeDisabled();
        expect(unavailable).toHaveTextContent('Revert unavailable');
        expect(within(unavailable).getByText('Revert unavailable')).toHaveClass('text-text-secondary!');
        expect(unavailable).not.toHaveClass('text-text-secondary!');
    });

    it('reverts a history group and disables reverted or runtime groups', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(projection());
        setRuns([run()]);
        const fresh = historyGroup({ id: 'group-fresh', prompt: 'Fresh change', groupId: 'g-fresh', timestamp: 300 });
        aiActionHistoryStore.set({
            groups: [
                fresh,
                historyGroup({
                    id: 'group-reverted',
                    prompt: 'Reverted change',
                    groupId: 'g-r',
                    timestamp: 200,
                    reverted: true,
                }),
                historyGroup({
                    id: 'group-runtime',
                    prompt: 'Runtime change',
                    groupId: 'g-rt',
                    timestamp: 100,
                    executionKind: 'runtime',
                }),
            ],
            panelOpen: false,
        });

        render(<AgentWorkspace />);

        const freshButton = screen.getByRole('button', { name: 'Revert agent changes Fresh change' });
        expect(freshButton).toBeEnabled();
        fireEvent.click(freshButton);
        expect(revertAiActionGroupMock).toHaveBeenCalledExactlyOnceWith(fresh);

        expect(screen.getByRole('button', { name: 'Revert agent changes Reverted change' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Revert agent changes Runtime change' })).toBeDisabled();
    });

    it('returns focus to the run list when the selected run disappears', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);

        render(<AgentWorkspace />);
        fireEvent.click(screen.getByRole('option'));
        expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Run summary' }));

        agentRunControlsMock.list.mockReturnValue([]);
        act(() => {
            setRuns([]);
        });

        const listbox = screen.getByRole('listbox');
        expect(listbox).toBeInTheDocument();
        expect(listbox).toHaveTextContent('No agent runs yet');
        expect(document.activeElement).toBe(listbox);
    });

    it('every interactive control has an accessible name', () => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        agentRunControlsMock.get.mockReturnValue(
            projection({ committedReceipts: [{ workId: 'work-1', receiptIdentity: 'receipt-1', revertGroupId: 'g1' }] })
        );
        setRuns([run()]);
        pendingActionConfirmationStore.set({ confirmations: [confirmation()] });
        getAgentApprovalViewMock.mockReturnValue(
            approvalView({
                intentGroups: [
                    intentGroup({ id: 'group-a', summary: 'Create the bass track' }),
                    intentGroup({ id: 'group-b', summary: 'Add eight notes', dependsOnGroupIds: ['group-a'] }),
                ],
            })
        );
        aiActionHistoryStore.set({ groups: [historyGroup()], panelOpen: false });

        const { container } = render(<AgentWorkspace />);

        const buttons = screen.getAllByRole('button');
        expect(buttons.length).toBeGreaterThan(0);
        for (const button of buttons) {
            expect(button).toHaveAccessibleName();
        }

        const checkboxes = screen.getAllByRole('checkbox');
        expect(checkboxes.length).toBeGreaterThan(0);
        for (const checkbox of checkboxes) {
            expect(checkbox).toHaveAccessibleName();
        }

        const transitioning = container.querySelectorAll('[class*="transition-"]');
        expect(transitioning.length).toBeGreaterThan(0);
        for (const element of transitioning) {
            expect(element.className).toContain('motion-reduce:transition-none');
        }
    });

    it("enables Compare for an available group and calls start with the group's groupId, not its id; disables with the reason for later-edits", () => {
        // Mutation: swapping `group.groupId` for `group.id` in AgentWorkspace's onCompare wiring turns this red.
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        const newest = historyGroup({ id: 'group-1', groupId: 'g-newest', prompt: 'Add a bassline', timestamp: 200 });
        const older = historyGroup({ id: 'group-2', groupId: 'g-older', prompt: 'Add a chorus', timestamp: 100 });
        aiActionHistoryStore.set({ groups: [newest, older], panelOpen: false });
        agentChangeComparisonMock.availability.mockImplementation(({ groupId }: { groupId: string }) =>
            groupId === 'g-older' ? { available: false, reason: 'later-edits' } : { available: true }
        );

        render(<AgentWorkspace />);

        const compareNewest = screen.getByRole('button', { name: 'Compare agent changes Add a bassline' });
        expect(compareNewest).toBeEnabled();
        fireEvent.click(compareNewest);
        expect(agentChangeComparisonMock.start).toHaveBeenCalledExactlyOnceWith({ groupId: 'g-newest' });

        const compareOlder = screen.getByRole('button', { name: 'Compare agent changes Add a chorus' });
        expect(compareOlder).toBeDisabled();
        expect(screen.getByText('Newer edits exist')).toBeInTheDocument();
    });

    it('focuses the side toggle once a started comparison reports active', () => {
        // Mutation: deleting the `requestComparisonFocus()` call in `handleCompare` leaves focus on the Compare button.
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        aiActionHistoryStore.set({ groups: [historyGroup({ groupId: 'g1' })], panelOpen: false });

        const { rerender } = render(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('button', { name: 'Compare agent changes Add a bassline' }));

        act(() => {
            setComparisonView(comparisonSession({ groupId: 'g1', side: 'B' }));
        });
        rerender(<AgentWorkspace />);

        expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Switch comparison side' }));
    });

    it('returns focus to the Compare button after End, even when the prompt holds a double quote', async () => {
        // Mutation: restoring the prompt-interpolated querySelector selector throws a SyntaxError, so focus never lands.
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        aiActionHistoryStore.set({
            groups: [historyGroup({ groupId: 'g1', prompt: 'add a "wide" pad' })],
            panelOpen: false,
        });
        setComparisonView(comparisonSession({ groupId: 'g1' }));

        render(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('button', { name: 'End comparison' }));

        await waitFor(() => {
            expect(document.activeElement).toBe(
                screen.getByRole('button', { name: 'Compare agent changes add a "wide" pad' })
            );
        });
    });

    it('returns focus to the ended group’s own Compare button when two groups share a prompt', async () => {
        // Mutation: restoring the prompt-interpolated querySelector selector always resolves to the first matching button.
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        const newest = historyGroup({ id: 'group-1', groupId: 'g-newest', prompt: 'Add a chorus', timestamp: 200 });
        const older = historyGroup({ id: 'group-2', groupId: 'g-older', prompt: 'Add a chorus', timestamp: 100 });
        aiActionHistoryStore.set({ groups: [newest, older], panelOpen: false });
        setComparisonView(comparisonSession({ groupId: 'g-older' }));

        render(<AgentWorkspace />);

        fireEvent.click(screen.getByRole('button', { name: 'End comparison' }));

        await waitFor(() => {
            const compareButtons = screen.getAllByRole('button', { name: 'Compare agent changes Add a chorus' });
            expect(document.activeElement).toBe(compareButtons[1]);
            expect(document.activeElement).not.toBe(compareButtons[0]);
        });
    });

    it('shows the toggle label and pressed state for each side and calls toggle once per click', () => {
        // Mutation: inverting the `active.side === 'A'` branch in the toggle label turns this red.
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        aiActionHistoryStore.set({ groups: [historyGroup({ groupId: 'g1' })], panelOpen: false });
        setComparisonView(comparisonSession({ groupId: 'g1', side: 'B' }));

        const { rerender } = render(<AgentWorkspace />);

        const toggle = screen.getByRole('button', { name: 'Switch comparison side' });
        expect(toggle).toHaveTextContent('B · after');
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        expect(toggle).toHaveAttribute('data-side', 'B');

        fireEvent.click(toggle);
        expect(agentChangeComparisonMock.toggle).toHaveBeenCalledOnce();

        act(() => {
            setComparisonView(comparisonSession({ groupId: 'g1', side: 'A' }));
        });
        rerender(<AgentWorkspace />);

        const toggleOnA = screen.getByRole('button', { name: 'Switch comparison side' });
        expect(toggleOnA).toHaveTextContent('A · before');
        expect(toggleOnA).toHaveAttribute('aria-pressed', 'true');
    });

    it('disables the toggle and announces switching while transitioning', () => {
        // Mutation: dropping the `active.transitioning` branch in `formatStatus` turns this red.
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        aiActionHistoryStore.set({ groups: [historyGroup({ groupId: 'g1' })], panelOpen: false });
        setComparisonView(comparisonSession({ groupId: 'g1', transitioning: true }));

        render(<AgentWorkspace />);

        const comparisonRegion = within(screen.getByRole('region', { name: 'Agent comparison' }));
        expect(screen.getByRole('button', { name: 'Switch comparison side' })).toBeDisabled();
        expect(comparisonRegion.getByRole('status')).toHaveTextContent('Switching sides');
        expect(comparisonRegion.getByText('Switching…')).toHaveClass('text-text-secondary!');
    });

    it.each(['A', 'B'] as const)('keeps side %s readable as a value while the sides switch', (side) => {
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        aiActionHistoryStore.set({ groups: [historyGroup({ groupId: 'g1' })], panelOpen: false });
        setComparisonView(comparisonSession({ groupId: 'g1', side, transitioning: true }));

        render(<AgentWorkspace />);

        const toggle = screen.getByRole('button', { name: 'Switch comparison side' });
        expect(toggle).toBeDisabled();
        expect(toggle).toHaveClass('daw-quiet-chosen');
    });

    it('renders loudness and match readouts, including the fader-headroom note and the not-playing measurement note', () => {
        // Mutation: dropping the `matchLimited` suffix in `formatMatch` turns the first assertion red.
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        aiActionHistoryStore.set({ groups: [historyGroup({ groupId: 'g1' })], panelOpen: false });
        setComparisonView(
            comparisonSession({ groupId: 'g1', loudness: { a: -20.1, b: -14 }, matchDb: 6.1, matchLimited: true })
        );

        const { rerender } = render(<AgentWorkspace />);
        const comparisonRegion = within(screen.getByRole('region', { name: 'Agent comparison' }));

        expect(comparisonRegion.getByText('A: -20.1 LUFS')).toBeInTheDocument();
        expect(comparisonRegion.getByText('B: -14.0 LUFS')).toBeInTheDocument();
        expect(comparisonRegion.getByText('Match: +6.1 dB on A (limited by fader headroom)')).toBeInTheDocument();

        act(() => {
            setComparisonView(comparisonSession({ groupId: 'g1', measurement: 'unavailable-not-playing' }));
        });
        rerender(<AgentWorkspace />);

        expect(
            within(screen.getByRole('region', { name: 'Agent comparison' })).getByText(
                'Start playback to measure loudness'
            )
        ).toBeInTheDocument();
    });

    it('states the status text exactly for side A with a negative match', () => {
        // Mutation: dropping the match clause in `formatStatus` turns this red.
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        aiActionHistoryStore.set({ groups: [historyGroup({ groupId: 'g1' })], panelOpen: false });
        setComparisonView(comparisonSession({ groupId: 'g1', side: 'A', matchDb: -2.0 }));

        render(<AgentWorkspace />);

        expect(within(screen.getByRole('region', { name: 'Agent comparison' })).getByRole('status')).toHaveTextContent(
            'Comparing side A, match -2.0 dB'
        );
    });

    it('ends the comparison once and renders the ending reason once the view goes inactive', async () => {
        // Mutation: mapping `left-on-a` to the wrong text, or dropping `data-ending-reason`, turns this red.
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        aiActionHistoryStore.set({ groups: [historyGroup({ groupId: 'g1' })], panelOpen: false });
        setComparisonView(comparisonSession({ groupId: 'g1' }));

        render(<AgentWorkspace />);

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'End comparison' }));
            await Promise.resolve();
        });

        expect(agentChangeComparisonMock.end).toHaveBeenCalledOnce();

        act(() => {
            setComparisonView(null, { groupId: 'g1', side: 'A', reason: 'left-on-a' });
        });

        expect(screen.getByText('Comparison ended on A (before); redo to restore the change')).toHaveAttribute(
            'data-ending-reason',
            'left-on-a'
        );
    });

    it('does not call availability for the active group while a comparison stands', () => {
        // Mutation: removing the `groupId === activeGroupId` short-circuit in `resolveComparisonAvailability` turns this red.
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        const active = historyGroup({ id: 'group-1', groupId: 'g1', prompt: 'Add a bassline' });
        const other = historyGroup({ id: 'group-2', groupId: 'g2', prompt: 'Add a chorus', timestamp: 50 });
        aiActionHistoryStore.set({ groups: [active, other], panelOpen: false });
        setComparisonView(comparisonSession({ groupId: 'g1' }));

        render(<AgentWorkspace />);

        expect(agentChangeComparisonMock.availability).not.toHaveBeenCalledWith({ groupId: 'g1' });
        expect(agentChangeComparisonMock.availability).toHaveBeenCalledWith({ groupId: 'g2' });
    });

    it('ends an active comparison on unmount but not when none is active', () => {
        // Mutation: dropping the unmount cleanup's guard or its `end()` call turns the active case red.
        agentRunControlsMock.list.mockReturnValue([projection()]);
        setRuns([run()]);
        aiActionHistoryStore.set({ groups: [historyGroup({ groupId: 'g1' })], panelOpen: false });
        setComparisonView(comparisonSession({ groupId: 'g1' }));

        const { unmount } = render(<AgentWorkspace />);
        unmount();

        expect(agentChangeComparisonMock.end).toHaveBeenCalledOnce();

        agentChangeComparisonMock.end.mockClear();
        setComparisonView(null);
        const { unmount: unmountInactive } = render(<AgentWorkspace />);
        unmountInactive();

        expect(agentChangeComparisonMock.end).not.toHaveBeenCalled();
    });
});
