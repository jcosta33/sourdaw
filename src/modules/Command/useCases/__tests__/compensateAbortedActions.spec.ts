import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';

import { type Clip, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';

import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { type AbortCompensation, compensateAbortedActions } from '../compensateAbortedActions';

import type { ActionHandler, AppAction, HandlerExecutionResult } from '#/utils/handlerContract';

type SetEditingToolAction = Extract<AppAction, { type: 'setEditingTool' }>;
type InverseOutcome = void | HandlerExecutionResult;

const passThroughScope = <Result>(callback: () => Result): Result => callback();

function inverseOf(tool: string): SetEditingToolAction {
    return { type: 'setEditingTool', payload: { tool } };
}

function attempted(
    name: string,
    overrides: Partial<Pick<AbortCompensation, 'requiresAbortCompensation' | 'inverseAction'>> = {}
): AbortCompensation {
    return {
        actionType: name,
        requiresAbortCompensation: true,
        inverseAction: inverseOf(`inverse-${name}`),
        commandId: `command-${name}`,
        groupId: undefined,
        ...overrides,
    };
}

// Every inverse is a `setEditingTool` whose tool names the action it undoes, so one
// handler records which inverses ran and in what order.
function registerInverseHandler(replayed: string[], outcomes: Readonly<Record<string, InverseOutcome>> = {}): void {
    registerHandlerMap({
        setEditingTool: {
            undoable: true,
            describe: (described) => ({ label: `Inverse ${described.payload.tool}` }),
            execute: (executed) => {
                replayed.push(executed.payload.tool);
                return outcomes[executed.payload.tool];
            },
        } satisfies ActionHandler<SetEditingToolAction>,
    });
}

describe('compensateAbortedActions', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        clearHandlerRegistry();
    });

    afterEach(() => {
        clearHandlerRegistry();
    });

    it('replays the inverses last attempted first', async () => {
        const replayed: string[] = [];
        registerInverseHandler(replayed);

        const failure = await compensateAbortedActions(
            [attempted('first'), attempted('second'), attempted('third')],
            passThroughScope
        );

        expect(failure).toBeNull();
        expect(replayed).toEqual(['inverse-third', 'inverse-second', 'inverse-first']);
    });

    it('skips an action that does not require abort compensation and replays the rest in order', async () => {
        const replayed: string[] = [];
        registerInverseHandler(replayed);

        const failure = await compensateAbortedActions(
            [attempted('first'), attempted('second', { requiresAbortCompensation: false }), attempted('third')],
            passThroughScope
        );

        expect(failure).toBeNull();
        expect(replayed).toEqual(['inverse-third', 'inverse-first']);
    });

    it('replays nothing when no attempted action requires abort compensation', async () => {
        const replayed: string[] = [];
        registerInverseHandler(replayed);

        const failure = await compensateAbortedActions(
            [attempted('first', { requiresAbortCompensation: false })],
            passThroughScope
        );

        expect(failure).toBeNull();
        expect(replayed).toEqual([]);
    });

    it.each<{ name: string; outcome: HandlerExecutionResult }>([
        { name: 'conflict', outcome: { status: 'conflict' } },
        { name: 'no-write', outcome: { status: 'no-write' } },
    ])('stops at the first inverse that reports $name and leaves the earlier ones unreplayed', async ({ outcome }) => {
        const replayed: string[] = [];
        registerInverseHandler(replayed, { 'inverse-second': outcome });

        const failure = await compensateAbortedActions(
            [attempted('first'), attempted('second'), attempted('third')],
            passThroughScope
        );

        expect(failure).toBe('Runtime compensation did not apply for setEditingTool');
        expect(replayed).toEqual(['inverse-third', 'inverse-second']);
    });

    it('stops at an action that holds no inverse and returns that reason', async () => {
        const replayed: string[] = [];
        registerInverseHandler(replayed);

        const failure = await compensateAbortedActions(
            [attempted('first'), attempted('second', { inverseAction: null }), attempted('third')],
            passThroughScope
        );

        expect(failure).toBe('No inverse action available for second');
        expect(replayed).toEqual(['inverse-third']);
    });

    it('stops at an inverse that throws and returns its message', async () => {
        const replayed: string[] = [];
        registerHandlerMap({
            setEditingTool: {
                undoable: true,
                describe: () => ({ label: 'Inverse' }),
                execute: (executed) => {
                    replayed.push(executed.payload.tool);
                    if (executed.payload.tool === 'inverse-third') {
                        throw new Error('third inverse broke');
                    }
                },
            } satisfies ActionHandler<SetEditingToolAction>,
        });

        const failure = await compensateAbortedActions([attempted('first'), attempted('third')], passThroughScope);

        expect(failure).toBe('third inverse broke');
        expect(replayed).toEqual(['inverse-third']);
    });

    describe('with real Arrangement trim handlers', () => {
        const clip: Clip = {
            id: 'clip-1',
            trackId: 'track-1',
            name: 'Verse',
            startBeat: 0,
            endBeat: 8,
            type: 'audio',
            fadeInBeats: 0.25,
            fadeOutBeats: 0.5,
            gain: 1,
            color: '#112233',
            locked: false,
            muted: false,
            loopEnabled: false,
        };

        beforeEach(() => {
            registerHandlerMap(getArrangementHandlers());
        });

        afterEach(() => {
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        });

        it.each([
            {
                name: 'a loop-field removal',
                seeded: { loopEnabled: true, loopLength: 4, loopOriginBeat: 0, endBeat: 12 },
                inverse: {
                    type: 'trimClipEnd',
                    payload: {
                        clipId: clip.id,
                        newEndBeat: 8,
                        expectedEndBeat: 12,
                        loopChange: {
                            from: { loopLength: 4, loopOriginBeat: 0 },
                            to: { loopLength: null, loopOriginBeat: null },
                        },
                    },
                } as const,
                expected: { endBeat: 8, loopEnabled: true },
                absent: ['loopLength', 'loopOriginBeat'],
            },
            {
                name: 'a loop-field addition',
                seeded: { loopEnabled: true, endBeat: 4 },
                inverse: {
                    type: 'trimClipEnd',
                    payload: {
                        clipId: clip.id,
                        newEndBeat: 8,
                        expectedEndBeat: 4,
                        loopChange: {
                            from: { loopLength: null, loopOriginBeat: null },
                            to: { loopLength: 4, loopOriginBeat: 0 },
                        },
                    },
                } as const,
                expected: { endBeat: 8, loopEnabled: true, loopLength: 4, loopOriginBeat: 0 },
                absent: [] as string[],
            },
        ])('compensates $name as a described inverse replay', async ({ seeded, inverse, expected, absent }) => {
            const track = {
                ...createTrack({ id: 'track-1', name: 'Audio', kind: 'audio' }),
                clips: [{ ...clip, ...seeded }],
            };
            trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });

            const failure = await compensateAbortedActions(
                [
                    {
                        actionType: 'trimClipEnd',
                        requiresAbortCompensation: true,
                        inverseAction: inverse,
                        commandId: 'trim-loop-command',
                        groupId: undefined,
                    },
                ],
                passThroughScope
            );

            expect(failure).toBeNull();
            const compensated = trackStore.value?.tracks[0]?.clips[0];
            expect(compensated).toMatchObject(expected);
            for (const key of absent) {
                expect(Object.hasOwn(compensated ?? {}, key)).toBe(false);
            }
        });
    });
});
