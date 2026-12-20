import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { withRepositoryTrackerMutationLease } from '../reconcileTrackerIssue.ts';
import {
    executeIssueHandback,
    type HandbackIntent,
    type HandbackPort,
    type HandbackState,
} from '../trackerIssueHandback.ts';

function firstBoard(state: HandbackState) {
    const board = state.boards[0];
    if (!board) {
        throw new Error('fixture has no board');
    }
    return board;
}

const request = { issue: 1, pullRequest: 2, claim: 'token', disposition: 'ready' } as const;
function fixture() {
    const state: HandbackState = {
        open: true,
        statusLabels: ['status:active'],
        events: [
            { id: 'a', kind: 'labeled', actor: 'bot', label: 'status:active' },
            { id: 'c', kind: 'claim', token: 'token', createdAt: '2026-01-01' },
        ],
        boards: [{ itemId: 'i', projectId: 'p', archived: false, status: 'In progress' }],
    };
    let intent: HandbackIntent | null = null;
    let successor = false;
    let swaps = 0;
    let moves = 0;
    let failAfterMove = false;
    const logs: string[] = [];
    const port: HandbackPort = {
        writerActor: 'bot',
        withLease: (cb) => cb(),
        readState: () => structuredClone(state),
        verifyDelivery: () => ({ receiptId: 'r', head: 'h', branch: 'b' }),
        assertNoSuccessor: () => {
            if (successor) {
                throw new Error('successor');
            }
        },
        readIntent: () => intent,
        writeIntent: (value) => {
            intent = structuredClone(value);
        },
        swapStatusLabels: (label) => {
            swaps++;
            state.statusLabels = [label];
            state.events.push(
                { id: 'l', kind: 'labeled', actor: 'bot', label },
                { id: 'u', kind: 'unlabeled', actor: 'bot', label: 'status:active' }
            );
        },
        moveBoardStatus: (_, destination) => {
            moves++;
            firstBoard(state).status = destination;
            if (failAfterMove) {
                throw new Error('interrupted');
            }
        },
        log: (message) => {
            logs.push(message);
        },
    };
    return {
        port,
        logs,
        get state() {
            return state;
        },
        get swaps() {
            return swaps;
        },
        get moves() {
            return moves;
        },
        set successor(v: boolean) {
            successor = v;
        },
        set failAfterMove(v: boolean) {
            failAfterMove = v;
        },
    };
}

describe('issue handback', () => {
    it('replays a board effect without repeating edits', () => {
        const f = fixture();
        f.failAfterMove = true;
        expect(() => executeIssueHandback(request, f.port)).toThrow('interrupted');
        expect(f.logs).toEqual([]);
        f.failAfterMove = false;
        executeIssueHandback(request, f.port);
        expect([f.swaps, f.moves, firstBoard(f.state).status]).toEqual([1, 1, 'Ready']);
        expect(f.logs).toEqual(['Issue #1 OPEN, status:ready; project p, item i: Ready']);
        executeIssueHandback(request, f.port);
        expect(f.logs).toEqual([
            'Issue #1 OPEN, status:ready; project p, item i: Ready',
            'Issue #1 OPEN, status:ready; project p, item i: Ready',
        ]);
    });
    it('reports verified absence of project cards', () => {
        const f = fixture();
        f.state.boards = [];
        executeIssueHandback(request, f.port);
        expect(f.logs).toEqual(['Issue #1 OPEN, status:ready; no project cards']);
    });
    it('replays when the board write failed before its effect', () => {
        const f = fixture();
        const move = f.port.moveBoardStatus;
        f.port.moveBoardStatus = () => {
            throw new Error('before effect');
        };
        expect(() => executeIssueHandback(request, f.port)).toThrow('same intent');
        f.port.moveBoardStatus = move;
        executeIssueHandback(request, f.port);
        expect([f.swaps, f.moves]).toEqual([1, 1]);
    });
    it('replays when the label write failed before its effect', () => {
        const f = fixture();
        const swap = f.port.swapStatusLabels;
        f.port.swapStatusLabels = () => {
            throw new Error('before effect');
        };
        expect(() => executeIssueHandback(request, f.port)).toThrow('same intent');
        f.port.swapStatusLabels = swap;
        executeIssueHandback(request, f.port);
        expect([f.swaps, f.moves]).toEqual([1, 1]);
    });
    it('replays after labels settle without duplicating the swap', () => {
        const f = fixture();
        const swap = f.port.swapStatusLabels;
        f.port.swapStatusLabels = (label) => {
            swap(label);
            throw new Error('interrupted');
        };
        expect(() => executeIssueHandback(request, f.port)).toThrow('interrupted');
        f.port.swapStatusLabels = swap;
        executeIssueHandback(request, f.port);
        expect([f.swaps, f.moves]).toEqual([1, 1]);
    });
    it('stops before the board write if a successor appears after the swap', () => {
        const f = fixture();
        const swap = f.port.swapStatusLabels;
        f.port.swapStatusLabels = (label) => {
            swap(label);
            f.successor = true;
        };
        expect(() => executeIssueHandback(request, f.port)).toThrow('successor');
        expect([f.swaps, f.moves]).toEqual([1, 0]);
    });
    it('refuses a partially emitted label transition', () => {
        const f = fixture();
        f.port.swapStatusLabels = (label) => {
            f.state.statusLabels = [label];
            f.state.events.push({ id: 'l', kind: 'labeled', actor: 'bot', label });
        };
        expect(() => executeIssueHandback(request, f.port)).toThrow('timeline');
        expect(() => executeIssueHandback(request, f.port)).toThrow('timeline');
        expect(f.moves).toBe(0);
    });
    it('detects an earlier board reverting before final readback', () => {
        const f = fixture();
        f.state.boards.push({ itemId: 'j', projectId: 'q', archived: false, status: 'In progress' });
        f.port.moveBoardStatus = (board, destination) => {
            const target = f.state.boards.find((item) => item.itemId === board.itemId);
            if (!target) {
                throw new Error('missing board');
            }
            target.status = destination;
            if (board.itemId === 'j') {
                firstBoard(f.state).status = 'In progress';
            }
        };
        expect(() => executeIssueHandback(request, f.port)).toThrow('not all boards');
    });
    it('refuses ambiguous active additions', () => {
        const f = fixture();
        f.state.events.splice(1, 0, { id: 'other', kind: 'labeled', actor: 'bot', label: 'status:active' });
        expect(() => executeIssueHandback(request, f.port)).toThrow('sole matching claim');
    });
    it('holds the real repository lease across both write boundaries', () => {
        const root = mkdtempSync(join(tmpdir(), 'handback-lease-'));
        mkdirSync(join(root, '.git'));
        try {
            const f = fixture();
            f.port.withLease = (cb) => withRepositoryTrackerMutationLease(root, cb);
            let competingWrites = 0;
            const compete = () => {
                expect(() =>
                    withRepositoryTrackerMutationLease(root, () => {
                        competingWrites++;
                    })
                ).toThrow(/lease is busy/);
            };
            const swap = f.port.swapStatusLabels;
            const move = f.port.moveBoardStatus;
            f.port.swapStatusLabels = (label) => {
                compete();
                swap(label);
            };
            f.port.moveBoardStatus = (board, destination) => {
                compete();
                move(board, destination);
            };
            executeIssueHandback(request, f.port);
            expect(competingWrites).toBe(0);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
    it('refuses successor reclaim and replaced membership', () => {
        const f = fixture();
        const swap = f.port.swapStatusLabels;
        f.port.swapStatusLabels = (label) => {
            swap(label);
            f.state.statusLabels = ['status:active'];
            f.state.events.push(
                { id: 'again', kind: 'labeled', actor: 'bot', label: 'status:active' },
                { id: 'claim2', kind: 'claim', token: 'next', createdAt: 'later' }
            );
            firstBoard(f.state).status = 'In progress';
        };
        expect(() => executeIssueHandback(request, f.port)).toThrow('timeline');
        const g = fixture();
        const originalSwap = g.port.swapStatusLabels;
        g.port.swapStatusLabels = (label) => {
            originalSwap(label);
            firstBoard(g.state).itemId = 'replacement';
        };
        expect(() => executeIssueHandback(request, g.port)).toThrow('replaced');
    });
    it('refuses a successor before mutation', () => {
        const f = fixture();
        f.successor = true;
        expect(() => executeIssueHandback(request, f.port)).toThrow('successor');
        expect([f.swaps, f.moves]).toEqual([0, 0]);
    });
    it('refuses Done and missing proof', () => {
        const f = fixture();
        firstBoard(f.state).status = 'Done';
        expect(() => executeIssueHandback(request, f.port)).toThrow('In progress');
        const g = fixture();
        g.port.verifyDelivery = () => ({ receiptId: '', head: '', branch: '' });
        expect(() => executeIssueHandback(request, g.port)).toThrow('proof');
    });
    it('refuses a new claim after the swap', () => {
        const f = fixture();
        const swap = f.port.swapStatusLabels;
        f.port.swapStatusLabels = (label) => {
            swap(label);
            f.state.events.push({ id: 'new', kind: 'claim', token: 'other', createdAt: 'later' });
        };
        expect(() => executeIssueHandback(request, f.port)).toThrow('timeline');
        expect(f.moves).toBe(0);
    });
});
