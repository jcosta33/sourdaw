import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { defaultTrackState } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { type ProjectContext } from '../../models/ProjectContext';
import { type RetainedCompilation } from '../../models/RetainedCompilation';
import { admitBriefProposal } from '../admitBriefProposal';
import { runApplicationOwnedToolLoop } from '../applicationOwnedToolLoop';
import { executeBriefCompile } from '../executeBriefCompile';
import { getBriefMixIntentCatalog } from '../getBriefMixIntentCatalog';
import { getProjectContext } from '../getProjectContext';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { parsePromptToActions } from '../parsePromptToActions';
import { validateCommandBatchProposal } from '../validateCommandBatchProposal';

registerDeviceEnginePorts();

vi.mock('../llmOrchestration/inference', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../llmOrchestration/inference')>()),
    generateToolPlanningOutcome: vi.fn(),
}));

const TERMINAL_TOOLS = new Set(['command.batch.propose', 'command.batch.decline', 'answer.respond']);

describe('PR 5 simplified tool loop contract', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        projectStore.set(structuredClone(defaultProjectStoreState));
        setTrackStoreState(defaultTrackState);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('admits direct command.batch.propose without prior agent.catalog.discover, while rejecting unknown and hidden commands', async () => {
        const direct = await runApplicationOwnedToolLoop({
            loopId: 'direct-propose',
            terminalToolNames: TERMINAL_TOOLS,
            requestTurn: vi.fn().mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'p1',
                        name: 'command.batch.propose',
                        arguments: { commands: [{ name: 'setTempo', arguments: { bpm: 128 } }] },
                    },
                ],
            }),
        });
        expect(direct).toMatchObject({
            status: 'complete',
            turns: 1,
            toolCalls: [{ name: 'command.batch.propose' }],
        });

        const unknown = validateCommandBatchProposal(
            {
                id: 'p2',
                name: 'command.batch.propose',
                arguments: { commands: [{ name: 'inventedCommand', arguments: {} }] },
            },
            new Map()
        );
        expect(unknown).toBe('Provider command proposal referenced an unavailable catalog command.');

        const hiddenBrief = validateCommandBatchProposal(
            {
                id: 'p3',
                name: 'command.batch.propose',
                arguments: { commands: [{ name: 'setProductionBrief', arguments: {} }] },
            },
            new Map()
        );
        expect(hiddenBrief).toBe('Provider command proposal referenced an unavailable catalog command.');
    });

    it('admits direct unsupported declines without prior agent.command-index.search, while rejecting blank reasons and empty clarify questions', async () => {
        vi.mocked(generateToolPlanningOutcome).mockResolvedValueOnce({
            status: 'complete',
            proposal: null,
            toolCalls: [
                {
                    id: 'd1',
                    name: 'command.batch.decline',
                    arguments: { kind: 'unsupported', reason: 'No mastering stem export exists.', questions: [] },
                },
            ],
        });
        const unsupported = await parsePromptToActions({
            prompt: 'Export Dolby Atmos ADM BWF',
            context: getProjectContext(),
            projectRevision: captureProjectRevision(),
        });
        expect(unsupported.planningOutcome).toEqual({
            kind: 'unsupported',
            reason: 'No mastering stem export exists.',
            searchedIntents: [],
        });

        vi.mocked(generateToolPlanningOutcome).mockResolvedValueOnce({
            status: 'complete',
            proposal: null,
            toolCalls: [
                {
                    id: 'd2',
                    name: 'command.batch.decline',
                    arguments: { kind: 'clarify', reason: 'Ambiguous target.', questions: [] },
                },
            ],
        });
        const emptyClarify = await parsePromptToActions({
            prompt: 'Adjust it',
            context: getProjectContext(),
            projectRevision: captureProjectRevision(),
        });
        expect(emptyClarify.planningOutcome).toMatchObject({ kind: 'denied' });

        const blankReason = await runApplicationOwnedToolLoop({
            loopId: 'blank-decline-reason',
            terminalToolNames: TERMINAL_TOOLS,
            requestTurn: vi.fn().mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'd3',
                        name: 'command.batch.decline',
                        arguments: { kind: 'unsupported', reason: '   ', questions: [] },
                    },
                ],
            }),
        });
        expect(blankReason).toMatchObject({ status: 'rejected' });
    });

    it('continues the loop after analysis.measure preview so the model can inspect, refine, or propose without forced auto-exit', async () => {
        const previewExecute = vi.fn().mockResolvedValue({
            commands: [
                {
                    key: 'p:0',
                    stepId: 's0',
                    operation: 'setTrackGain',
                    arguments: { trackId: 't1', gainDb: -3 },
                    reason: 'Lower track',
                    expectedEffect: 'Track gain set to -3 dB.',
                    binding: null,
                    dependencyKeys: [],
                },
            ],
            measuredPreview: {
                scope: { kind: 'tracks', ids: ['t1'] },
                range: { startBeat: 0, endBeat: 4, sectionId: null },
                targets: [],
                batchContentHash: 'hash-1',
                revision: 'rev-1',
            },
            receipt: {
                schema: 'sourdaw.application-tool-receipt' as const,
                schemaVersion: 1 as const,
                callId: 'preview-1',
                toolName: 'analysis.measure',
                turn: 1,
                status: 'success' as const,
                revision: 'rev-1',
                data: { kind: 'preview-measurement', deltas: { integratedLoudness: -3 } },
                summary: 'Preview measured.',
                warnings: [],
                error: null,
            },
        });

        const requestTurn = vi
            .fn()
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'preview-1',
                        name: 'analysis.measure',
                        arguments: {
                            subject: 'preview',
                            scope: { kind: 'tracks', ids: ['t1'] },
                            range: { startBeat: 0, endBeat: 4 },
                        },
                    },
                ],
            })
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'propose-1',
                        name: 'command.batch.propose',
                        arguments: { commands: [], compiledCallIds: ['preview-1'] },
                    },
                ],
            });

        const result = await runApplicationOwnedToolLoop({
            loopId: 'preview-continues',
            terminalToolNames: TERMINAL_TOOLS,
            measurement: {
                toolName: 'analysis.measure',
                revision: 'rev-1',
                execute: previewExecute,
            },
            requestTurn,
        });

        expect(previewExecute).toHaveBeenCalledOnce();
        expect(requestTurn).toHaveBeenCalledTimes(2);
        expect(result).toMatchObject({
            status: 'complete',
            turns: 2,
            toolCalls: [
                {
                    name: 'command.batch.propose',
                    arguments: { commands: [], compiledCallIds: ['preview-1'] },
                },
            ],
            retainedCompilations: [expect.objectContaining({ kind: 'preview', callId: 'preview-1' })],
        });
    });

    it('allows brief.compile directly when offered without intake, and refuses when not offered or combined with other commands', () => {
        const vocal = createTrack({ id: 'track-vocal', name: 'Vocal', kind: 'audio' });
        setTrackStoreState({ tracks: [vocal], selectedTrackId: vocal.id, ghostClips: [] });
        const context: ProjectContext = getProjectContext();
        const mixIntent = { catalogId: getBriefMixIntentCatalog().catalogId, requestedDescriptors: ['warm'] };

        const allowed = executeBriefCompile({
            call: {
                id: 'b1',
                name: 'brief.compile',
                arguments: { vision: 'Warm intimate mix', mixIntent },
            },
            callId: 'b1',
            turn: 1,
            revision: 'rev-1',
            prompt: 'Warm intimate mix',
            context,
            sourceRunId: null,
            isBriefOffered: true,
        });
        expect(allowed.receipt.status).toBe('success');
        expect(allowed.commands).toHaveLength(1);

        const refusedNotOffered = executeBriefCompile({
            call: {
                id: 'b2',
                name: 'brief.compile',
                arguments: { vision: 'Warm intimate mix', mixIntent },
            },
            callId: 'b2',
            turn: 1,
            revision: 'rev-1',
            prompt: 'Warm intimate mix',
            context,
            sourceRunId: null,
            isBriefOffered: false,
        });
        expect(refusedNotOffered.receipt.status).toBe('failure');
        expect(refusedNotOffered.receipt.error?.code).toBe('brief-not-requested');

        const briefCompilation: RetainedCompilation = {
            kind: 'brief',
            callId: 'b1',
            revision: 'rev-1',
            commands: allowed.commands!,
            changeLines: allowed.briefChangeLines!,
            brief: allowed.composedBrief!,
            mixIntent: allowed.mixIntent!,
        };
        const combinedRefusal = admitBriefProposal({
            terminalCalls: [
                {
                    id: 'p1',
                    name: 'command.batch.propose',
                    arguments: {
                        commands: [{ name: 'setTempo', arguments: { bpm: 120 } }],
                        compiledCallIds: ['b1'],
                    },
                },
            ],
            selectedCompilations: [briefCompilation],
            refines: false,
        });
        expect(combinedRefusal.status).toBe('refused');

        const refinesRefusal = admitBriefProposal({
            terminalCalls: [
                {
                    id: 'p1',
                    name: 'command.batch.propose',
                    arguments: { commands: [], compiledCallIds: ['b1'], refines: 'conf-1' },
                },
            ],
            selectedCompilations: [briefCompilation],
            refines: true,
        });
        expect(refinesRefusal.status).toBe('refused');
    });

    it('preserves runtime safety controls: maxTurns, maxCallsPerTurn, maxTotalCalls, AbortSignal, and revision staleness', async () => {
        const controller = new AbortController();
        controller.abort();
        const aborted = await runApplicationOwnedToolLoop({
            loopId: 'safety-abort',
            terminalToolNames: TERMINAL_TOOLS,
            signal: controller.signal,
            requestTurn: vi.fn(),
        });
        expect(aborted).toMatchObject({ status: 'rejected', reason: 'Application-owned tool loop was cancelled.' });

        const overTurnCalls = await runApplicationOwnedToolLoop({
            loopId: 'safety-calls-per-turn',
            terminalToolNames: TERMINAL_TOOLS,
            limits: { maxCallsPerTurn: 1 },
            requestTurn: vi.fn().mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    { id: 'c1', name: 'project.query', arguments: { type: 'project-summary' } },
                    { id: 'c2', name: 'project.query', arguments: { type: 'project-summary' } },
                ],
            }),
        });
        expect(overTurnCalls).toMatchObject({
            status: 'rejected',
            reason: 'Provider exceeded the application tool-call budget for one turn.',
        });

        const exhausted = await runApplicationOwnedToolLoop({
            loopId: 'safety-max-turns',
            terminalToolNames: TERMINAL_TOOLS,
            limits: { maxTurns: 1 },
            requestTurn: vi.fn().mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [{ id: 'c1', name: 'project.query', arguments: { type: 'project-summary' } }],
            }),
        });
        expect(exhausted).toMatchObject({
            status: 'rejected',
            reason: 'Provider returned a tool outside the required application tool-loop set.',
        });

        const overTotalCalls = await runApplicationOwnedToolLoop({
            loopId: 'safety-max-total-calls',
            terminalToolNames: TERMINAL_TOOLS,
            limits: { maxTurns: 3, maxCallsPerTurn: 1, maxTotalCalls: 1 },
            requestTurn: vi
                .fn()
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [{ id: 't1', name: 'project.query', arguments: { type: 'project-summary' } }],
                })
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [
                        {
                            id: 't2',
                            name: 'command.batch.propose',
                            arguments: {
                                commands: [{ name: 'setTempo', arguments: { bpm: 120 } }],
                            },
                        },
                    ],
                }),
        });
        expect(overTotalCalls).toMatchObject({
            status: 'rejected',
            reason: 'Provider exceeded the total application tool-call budget.',
        });

        const staleCompilation = await runApplicationOwnedToolLoop({
            loopId: 'safety-stale-revision',
            terminalToolNames: TERMINAL_TOOLS,
            measurement: {
                toolName: 'analysis.measure',
                revision: 'rev-1',
                execute: async (_call, { callId, turn }) => ({
                    receipt: {
                        schema: 'sourdaw.application-tool-receipt',
                        schemaVersion: 1,
                        callId,
                        toolName: 'analysis.measure',
                        turn,
                        status: 'success',
                        revision: 'rev-old',
                        data: { subject: 'preview' },
                        summary: 'measured preview at older revision',
                        warnings: [],
                        error: null,
                    },
                    commands: [
                        {
                            key: 'p:stale',
                            stepId: 's0',
                            operation: 'setTrackGain',
                            arguments: { trackId: 'track-1', gainDb: -6 },
                            reason: 'Lower track',
                            expectedEffect: 'Track gain set to -6 dB.',
                            binding: null,
                            dependencyKeys: [],
                        },
                    ],
                    measuredPreview: {
                        scope: { kind: 'tracks', ids: ['track-1'] },
                        range: { startBeat: 0, endBeat: 4, sectionId: null },
                        targets: [],
                        batchContentHash: 'digest-stale',
                        revision: 'rev-old',
                    },
                }),
            },
            requestTurn: vi
                .fn()
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [{ id: 'm-stale', name: 'analysis.measure', arguments: { subject: 'preview' } }],
                })
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [
                        {
                            id: 'p-stale',
                            name: 'command.batch.propose',
                            arguments: { commands: [], compiledCallIds: ['m-stale'] },
                        },
                    ],
                }),
        });
        expect(staleCompilation).toMatchObject({
            status: 'rejected',
            reason: 'Provider referenced a stale transform compilation or recipe expansion, or measured preview.',
        });
    });
});
