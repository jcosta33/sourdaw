import { HarnessError } from './harnessError';

/**
 * Vitest sets `VITEST` in every worker. The runner's host-touching defaults (the default
 * audio device switch, the live-capture lock, the walk of the real app-data and project
 * folders, and signals to processes the test did not start) refuse under it. A spec that
 * forgets to inject a double then fails loudly instead of changing the developer's audio
 * devices, taking the host-wide lock, reading their projects or killing a foreign process.
 */
export function underTest(): boolean {
    return process.env.VITEST !== undefined;
}

export function refuseUnderTest(action: string): void {
    if (underTest()) {
        throw new HarnessError(`${action} is refused under Vitest; inject a test double.`);
    }
}

type ParentRow = { pid: number; ppid: number };

/** Pure: whether `pid` is `ancestor` or descends from it through the listed parent ids. */
export function descendsFrom(rows: readonly ParentRow[], pid: number, ancestor: number): boolean {
    const parents = new Map(rows.map((row) => [row.pid, row.ppid]));
    const seen = new Set<number>();
    let current: number | undefined = pid;
    while (current !== undefined && current > 1 && !seen.has(current)) {
        if (current === ancestor) {
            return true;
        }
        seen.add(current);
        current = parents.get(current);
    }
    return false;
}
