import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import { defaultTrackState, takeLaneStore } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { createCrdtProject, captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { projectPianoRollTakeNotes, setMidiStoreState, setPianoRollSelection } from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { captureMusicalContentBinding, querySemanticProject } from '#/modules/Project/useCases';

import { runApplicationOwnedToolLoop } from '../applicationOwnedToolLoop';
import { buildAgentContext } from '../buildAgentContext';
import { getProjectContext } from '../getProjectContext';

registerDeviceEnginePorts();

describe('canonical roles at the provider continuation boundary', () => {
    let database: ReturnType<typeof installTransactionalIndexedDb>;
    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        database = installTransactionalIndexedDb();
        await createCrdtProject('Canonical query');
        const track = createTrack({ id: 't', name: 'Track 1', kind: 'midi' });
        track.devices = [
            { id: 'd', type: 'builtin-drum-kit', name: 'Kit', bypassed: true, parameterValues: { kit: 0 } },
        ];
        track.clips = [
            {
                id: 'c',
                trackId: 't',
                name: 'Clip',
                type: 'midi',
                startBeat: 0,
                endBeat: 4,
                muted: true,
                locked: false,
                color: '',
                gain: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            },
        ];
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track], selectedTrackId: 't' });
        setMidiStoreState({
            ...structuredClone(defaultMidiStoreState),
            notesByClipId: { c: [{ id: 'n', pitch: 36, startBeat: 0, duration: 1, velocity: 0, probability: 0 }] },
        });
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            projectId: '405e744b-dead-843a-9395-86fdcd66368c',
        });
    });
    afterEach(async () => {
        takeLaneStore.set({ lanes: [] });
        await database.dispose();
        vi.unstubAllGlobals();
    });

    it('binds a model musical query to the captured owner selection and returns its real receipt and passive proof', async () => {
        const clip = { id: 'c', startBeat: 0, endBeat: 4 };
        const projection = projectPianoRollTakeNotes(clip, 't', null, midiStore.value?.notesByClipId.c ?? []);
        setPianoRollSelection('c', ['n'], ['c'], [{ clipId: 'c', projection }]);
        const musicalContentBinding = captureMusicalContentBinding();
        const requestTurn = vi.fn(async ({ turn, receiptContext }: { turn: number; receiptContext: string | null }) => {
            if (turn === 1) {
                return {
                    status: 'complete' as const,
                    toolCalls: [
                        {
                            id: 'notes',
                            name: 'project.query',
                            arguments: {
                                type: 'musical-content',
                                filters: { stableId: 'c', startBeat: 0, endBeat: 4 },
                                page: { limit: 10 },
                            },
                        },
                    ],
                };
            }
            expect(receiptContext).toContain('"pitch":36');
            expect(receiptContext).toContain('"stored-score"');
            return {
                status: 'complete' as const,
                toolCalls: [{ id: 'done', name: 'setTempo', arguments: { bpm: 120 } }],
            };
        });
        const result = await runApplicationOwnedToolLoop({
            loopId: 'musical-query',
            musicalContentBinding,
            terminalToolNames: new Set(['setTempo']),
            requestTurn,
        });
        expect(result.status).toBe('complete');
        expect(result.receipts[0]).toMatchObject({ status: 'success', toolName: 'project.query' });
        if (result.status === 'complete') {
            expect(result.musicalReadProof).toBeDefined();
        }
    });

    it('sends a retryable stale musical cursor refusal to the next provider turn', async () => {
        const musicalContentBinding = captureMusicalContentBinding();
        const filters = { stableId: 'c', startBeat: 0, endBeat: 4 };
        const { nextCursor } = querySemanticProject({
            ...musicalContentBinding,
            type: 'musical-content',
            filters,
            page: { limit: 1 },
        });
        if (nextCursor === null) {
            throw new Error('Expected a real cursor issued for the original musical window');
        }
        const requestTurn = vi
            .fn<Parameters<typeof runApplicationOwnedToolLoop>[0]['requestTurn']>()
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'stale-page',
                        name: 'project.query',
                        arguments: {
                            type: 'musical-content',
                            filters: { ...filters, endBeat: 2 },
                            page: { limit: 1, cursor: nextCursor },
                        },
                    },
                ],
            })
            .mockResolvedValueOnce({ status: 'complete', toolCalls: [] });

        const result = await runApplicationOwnedToolLoop({
            loopId: 'stale-musical-cursor',
            musicalContentBinding,
            terminalToolNames: new Set(['setTempo']),
            requestTurn,
        });

        expect(result.status).toBe('complete');
        expect(requestTurn).toHaveBeenCalledTimes(2);
        const nextTurn = requestTurn.mock.calls[1]?.[0];
        expect(nextTurn?.turn).toBe(2);
        const receiptJson = nextTurn?.receiptContext?.split('\n').at(-1);
        if (receiptJson === undefined) {
            throw new Error('Expected serialized refusal evidence in the provider continuation');
        }
        const receiptContext: unknown = JSON.parse(receiptJson);
        expect(receiptContext).toMatchObject({
            receipts: [
                {
                    callId: 'stale-page',
                    toolName: 'project.query',
                    turn: 1,
                    status: 'failure',
                    revision: null,
                    data: null,
                    error: {
                        code: 'musical-content-refused',
                        safeMessage: 'Musical page cursor is stale or invalid; start a fresh request.',
                        retryable: true,
                    },
                },
            ],
        });
    });

    it('refuses provider-authored musical binding without an application capture', async () => {
        const binding = captureMusicalContentBinding();
        const result = await runApplicationOwnedToolLoop({
            loopId: 'forged-binding',
            terminalToolNames: new Set(['setTempo']),
            requestTurn: async ({ turn }) => {
                if (turn === 1) {
                    return {
                        status: 'complete',
                        toolCalls: [
                            {
                                id: 'forged',
                                name: 'project.query',
                                arguments: {
                                    type: 'musical-content',
                                    filters: { stableId: 'c', startBeat: 0, endBeat: 4 },
                                    ...binding,
                                },
                            },
                        ],
                    };
                }
                return { status: 'complete', toolCalls: [] };
            },
        });
        expect(result.receipts[0]).toMatchObject({ status: 'failure', error: { code: 'invalid-tool-arguments' } });
    });

    it('allows a safe decline without demanding musical data', async () => {
        setPianoRollSelection('c', [], ['c']);
        const result = await runApplicationOwnedToolLoop({
            loopId: 'decline',
            musicalContentBinding: captureMusicalContentBinding(),
            terminalToolNames: new Set(['command.batch.decline']),
            requestTurn: async () => ({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'decline',
                        name: 'command.batch.decline',
                        arguments: { kind: 'clarify', reason: 'Which phrase?', questions: ['Which phrase?'] },
                    },
                ],
            }),
        });
        expect(result.status).toBe('complete');
        if (result.status !== 'complete') {
            throw new Error('Expected a completed decline');
        }
        expect(result.decline?.kind).toBe('clarify');
        expect(result.receipts.some((receipt) => receipt.toolName === 'project.query')).toBe(false);
    });

    it.each(['object', 'project-summary'] as const)(
        'carries the actual owner %s receipt into the next provider turn without project mutations',
        async (type) => {
            const before = captureProjectRevision();
            const query: Parameters<typeof querySemanticProject>[0] = { type };
            if (type === 'object') {
                query.filters = { kind: 'track' };
            }
            const ownerReceipt = querySemanticProject(query);
            const context = getProjectContext();
            const providerMessage = buildAgentContext({
                fixedPolicy: 'policy',
                prompt: 'Inspect the track role',
                context,
                projectRevision: before,
            }).message;
            expect(providerMessage).toContain('"canonicalRole":{"role":"kick","source":"clip-content"');
            type Turn = Parameters<Parameters<typeof runApplicationOwnedToolLoop>[0]['requestTurn']>[0];
            const requestTurn = vi.fn(async (turn: Turn) => {
                if (turn.turn === 1) {
                    return {
                        status: 'complete' as const,
                        toolCalls: [
                            {
                                id: 'role-query',
                                name: 'project.query',
                                arguments: query,
                            },
                        ],
                        providerTurn: {
                            provider: 'openai' as const,
                            assistantItems: [{ type: 'function_call', call_id: 'role-query' }],
                        },
                    };
                }
                expect(turn.history[0]?.receipts[0]?.data).toEqual(ownerReceipt);
                expect(turn.receiptContext).toContain('"canonicalRole":{"role":"kick","source":"clip-content"');
                return { status: 'complete' as const, toolCalls: [] };
            });
            const result = await runApplicationOwnedToolLoop({
                loopId: 'canonical-roles',
                terminalToolNames: new Set(['setTempo']),
                requestTurn,
            });
            expect(result.status).toBe('complete');
            expect(requestTurn).toHaveBeenCalledTimes(2);
            expect(result.receipts[0]?.data).toEqual(ownerReceipt);
            expect(result.receipts[0]?.status).toBe('success');
            expect(JSON.stringify(result.receipts)).not.toMatch(/"notes"|"pitch"|"velocity"|audioBuffers|deviceState/);
            expect(captureProjectRevision()).toBe(before);
        }
    );
});
