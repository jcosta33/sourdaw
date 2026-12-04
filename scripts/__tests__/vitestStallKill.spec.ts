import { describe, expect, it } from 'vitest';

import { terminateVitestTree, type StallKillHost } from '../vitestStallKill.ts';

type Proc = { parentPid: number; start: string };
type Kill = { pid: number; signal: string | number; at: number };

const ROOT = 100;
const OWN_PID = 1;

function absent(): Error {
    return Object.assign(new Error('no such process'), { code: 'ESRCH' });
}

/** A process table the test edits between polls; time advances only when the code under test sleeps. */
function world(initial: Record<number, Proc>) {
    const table = new Map<number, Proc>(Object.entries(initial).map(([pid, proc]) => [Number(pid), proc]));
    const kills: Kill[] = [];
    const lines: string[] = [];
    const state = {
        clock: 0,
        exited: false,
        tableReadable: true,
        afterSleep: (): void => undefined,
        onKill: (_pid: number, _signal: string | number): void => undefined,
    };
    const host: StallKillHost = {
        kill: (pid, signal = 'SIGTERM') => {
            if (!table.has(pid)) {
                throw absent();
            }
            if (signal !== 0) {
                kills.push({ pid, signal, at: state.clock });
                state.onKill(pid, signal);
            }
            return true;
        },
        processStartedAt: (pid) => table.get(pid)?.start,
        readTree: () =>
            state.tableReadable ? Array.from(table, ([pid, proc]) => ({ pid, parentPid: proc.parentPid })) : undefined,
        rootExited: () => state.exited,
        sleep: (ms) => {
            state.clock += ms;
            state.afterSleep();
            return Promise.resolve();
        },
        now: () => state.clock,
        report: (line) => lines.push(line),
        ownPid: OWN_PID,
    };
    return { table, kills, lines, state, host };
}

const tree = (): Record<number, Proc> => ({
    [ROOT]: { parentPid: 50, start: 'root-start' },
    11: { parentPid: ROOT, start: 'a-start' },
    12: { parentPid: 11, start: 'b-start' },
});

const signalsTo = (kills: Kill[], pid: number, signal: string): Kill[] =>
    kills.filter((kill) => kill.pid === pid && kill.signal === signal);

describe('terminateVitestTree', () => {
    it('sends SIGTERM first and never SIGKILL to a root that exits on it', async () => {
        const w = world(tree());
        w.state.onKill = (pid) => {
            w.table.delete(pid);
            w.state.exited = w.state.exited || pid === ROOT;
        };

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        expect(w.kills.map((kill) => kill.signal)).not.toContain('SIGKILL');
        expect(signalsTo(w.kills, ROOT, 'SIGTERM')).toHaveLength(1);
    });

    it('sends SIGKILL to a root that ignores SIGTERM no earlier than the grace after SIGTERM', async () => {
        const w = world(tree());

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        const term = signalsTo(w.kills, ROOT, 'SIGTERM')[0]!;
        const kill = signalsTo(w.kills, ROOT, 'SIGKILL')[0]!;
        expect(kill.at - term.at).toBeGreaterThanOrEqual(200);
        expect(signalsTo(w.kills, 12, 'SIGKILL')).toHaveLength(1);
    });

    it('does not signal a descendant that exited during the grace', async () => {
        const w = world(tree());
        w.state.afterSleep = () => w.table.delete(12);

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        expect(signalsTo(w.kills, 12, 'SIGKILL')).toEqual([]);
        expect(signalsTo(w.kills, ROOT, 'SIGKILL')).toHaveLength(1);
    });

    it('never signals an unrelated process that reuses the root pid, nor its children', async () => {
        const w = world(tree());
        w.state.afterSleep = () => {
            w.table.set(ROOT, { parentPid: 7, start: 'stranger-start' });
            w.table.set(500, { parentPid: ROOT, start: 'stranger-child' });
        };

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        expect(signalsTo(w.kills, ROOT, 'SIGKILL')).toEqual([]);
        expect(w.kills.filter((kill) => kill.pid === 500)).toEqual([]);
        expect(signalsTo(w.kills, 11, 'SIGKILL')).toHaveLength(1);
    });

    it('never signals an unrelated process that reuses a descendant pid', async () => {
        const w = world(tree());
        w.state.afterSleep = () => {
            w.table.set(11, { parentPid: 7, start: 'stranger-start' });
        };

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        expect(w.kills.filter((kill) => kill.pid === 11 && kill.at >= 200)).toEqual([]);
        expect(signalsTo(w.kills, 12, 'SIGKILL')).toHaveLength(1);
        expect(signalsTo(w.kills, ROOT, 'SIGKILL')).toHaveLength(1);
    });

    it('re-proves a pid right before signalling it, not only when the tree was enumerated', async () => {
        const w = world(tree());
        w.state.onKill = (pid) => {
            if (pid === 12) {
                w.table.set(11, { parentPid: 7, start: 'stranger-start' });
            }
        };

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        expect(w.kills.filter((kill) => kill.pid === 11)).toEqual([]);
    });

    /** The root exits on SIGTERM; descendant 11 ignores it and is re-parented to pid 1; 12 exits. */
    function rootExitsChildIgnoresTerm(w: ReturnType<typeof world>): void {
        w.state.onKill = (pid, signal) => {
            if (signal === 'SIGKILL') {
                w.table.delete(pid);
            }
            if (signal === 'SIGTERM' && pid === ROOT) {
                w.table.delete(ROOT);
                w.table.set(11, { parentPid: 1, start: 'a-start' });
                w.state.exited = true;
            }
            if (signal === 'SIGTERM' && pid === 12) {
                w.table.delete(12);
            }
        };
    }

    it('kills an admitted descendant that ignores SIGTERM and outlives the root, but not the root', async () => {
        const w = world(tree());
        rootExitsChildIgnoresTerm(w);

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        const term = signalsTo(w.kills, 11, 'SIGTERM')[0]!;
        const kill = signalsTo(w.kills, 11, 'SIGKILL')[0]!;
        expect(kill.at - term.at).toBeGreaterThanOrEqual(200);
        expect(signalsTo(w.kills, ROOT, 'SIGKILL')).toEqual([]);
    });

    it('never signals a process that first appears re-parented after the root exited', async () => {
        const w = world(tree());
        rootExitsChildIgnoresTerm(w);
        w.state.afterSleep = () => {
            w.table.set(77, { parentPid: 1, start: 'late-start' });
        };

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        expect(w.kills.filter((kill) => kill.pid === 77)).toEqual([]);
    });

    it('never signals a stranger that reuses an admitted descendant pid after the root exited', async () => {
        const w = world(tree());
        rootExitsChildIgnoresTerm(w);
        w.state.afterSleep = () => {
            w.table.set(11, { parentPid: 1, start: 'stranger-start' });
        };

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        expect(signalsTo(w.kills, 11, 'SIGKILL')).toEqual([]);
    });

    it('admits a descendant forked during the grace only through a proven parent chain', async () => {
        const w = world(tree());
        w.state.afterSleep = () => {
            w.table.set(13, { parentPid: 12, start: 'forked-start' });
            w.table.set(900, { parentPid: 899, start: 'unrelated-start' });
        };

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        expect(signalsTo(w.kills, 13, 'SIGKILL')).toHaveLength(1);
        expect(w.kills.filter((kill) => kill.pid === 900)).toEqual([]);
    });

    it('signals nothing unproven and says so when the process table is unreadable at the kill step', async () => {
        const w = world(tree());
        w.state.afterSleep = () => {
            if (w.state.clock >= 200) {
                w.state.tableReadable = false;
            }
        };

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        expect(w.kills.filter((kill) => kill.signal === 'SIGKILL')).toEqual([]);
        expect(w.lines).toEqual(['vitest stall kill: process table unavailable, survivors unknown']);
    });

    it('signals nothing when the table is unreadable from the start', async () => {
        const w = world(tree());
        w.state.tableReadable = false;

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        expect(w.kills).toEqual([]);
        expect(w.lines).toEqual(['vitest stall kill: process table unavailable, survivors unknown']);
    });

    it('never signals the wrapper own pid', async () => {
        const w = world({ ...tree(), [OWN_PID]: { parentPid: ROOT, start: 'wrapper-start' } });

        await terminateVitestTree(ROOT, 'SIGTERM', 200, w.host);

        expect(w.kills.filter((kill) => kill.pid === OWN_PID)).toEqual([]);
    });
});
