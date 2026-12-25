import { execFileSync, spawnSync } from 'node:child_process';
import {
    closeSync,
    constants,
    existsSync,
    mkdtempSync,
    openSync,
    readFileSync,
    readSync,
    realpathSync,
    rmSync,
    unlinkSync,
    writeFileSync,
    writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { afterEach, describe, expect, it } from 'vitest';

import { AUTHOR_BOT_NODE_ID, GITHUB_HTTPS_REMOTE, REQUIRED_REPOSITORY } from '../githubAppIdentity.ts';
import {
    TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
} from '../prContract.ts';
import {
    assertLandedStackParent,
    assertStackAcyclic,
    parseLaneStack,
    parseStackParents,
    readLaneStack,
    readRegisteredLaneStack,
    resolveStackParent,
    stackPublicationBase,
    writeLaneStack,
    type LaneStack,
    type StackParent,
} from '../stackedLanes.ts';
import { syncParentLane, syncParentShellPort, type SyncParentPort } from '../syncParentLane.ts';

const fork = 'a'.repeat(40);
const child = 'b'.repeat(40);
const main = 'c'.repeat(40);
const landed = 'd'.repeat(40);
const descriptor: LaneStack = {
    version: 1,
    childBranch: 'agent/child',
    parentBranch: 'agent/parent',
    forkHead: fork,
    parentHead: fork,
};

function configWithForkMarkers(branch: string, ...markers: string[]): (args: string[]) => string {
    return () =>
        [
            `core.repositoryformatversion\n0`,
            ...markers.map((marker) => `branch.${branch}.sourdaw-stack-fork\n${marker}`),
        ]
            .join('\0')
            .concat('\0');
}
const parent: StackParent = {
    number: 12,
    branch: 'agent/parent',
    headSha: fork,
    state: 'OPEN',
    authorId: AUTHOR_BOT_NODE_ID,
    repository: REQUIRED_REPOSITORY,
};
const roots: string[] = [];
afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('fixture pressure correlation', () => {
    it.each([
        {
            label: 'complete slow window',
            mode: 'complete',
            duration: 1500,
            expectedReads: 4,
            expected: [
                'pressure window_ms=1500.000 opening_offset_ms=-4.000 closing_offset_ms=4.000 system_cpu_psi_us=10 system_io_psi_us=20 own_cgroup_throttled_count=2 own_cgroup_throttled_us=30',
            ],
        },
        {
            label: 'missing closing samples',
            mode: 'missing',
            duration: 1500,
            expectedReads: 3,
            expected: [
                'pressure window_ms=1500.000 opening_offset_ms=-4.000 closing_offset_ms=3.000 system_cpu_psi_us=unavailable system_io_psi_us=unavailable own_cgroup_throttled_count=unavailable own_cgroup_throttled_us=unavailable',
            ],
        },
        {
            label: 'changed cgroup membership',
            mode: 'changed',
            duration: 1500,
            expectedReads: 4,
            expected: [
                'pressure window_ms=1500.000 opening_offset_ms=-4.000 closing_offset_ms=4.000 system_cpu_psi_us=10 system_io_psi_us=20 own_cgroup_throttled_count=unavailable own_cgroup_throttled_us=unavailable',
            ],
        },
        {
            label: 'counter reset',
            mode: 'reset',
            duration: 1500,
            expectedReads: 4,
            expected: [
                'pressure window_ms=1500.000 opening_offset_ms=-4.000 closing_offset_ms=4.000 system_cpu_psi_us=unavailable system_io_psi_us=unavailable own_cgroup_throttled_count=unavailable own_cgroup_throttled_us=unavailable',
            ],
        },
        { label: 'healthy window', mode: 'complete', duration: 500, expectedReads: 0, expected: [] },
    ])('$label', ({ mode, duration, expectedReads, expected }) => {
        let clock = 0;
        let closing = false;
        let closingReads = 0;
        const lines: string[] = [];
        const read: PressureReader = (path) => {
            clock++;
            if (closing) {
                closingReads++;
            }
            if (closing && mode === 'missing') {
                return undefined;
            }
            if (path === '/proc/self/cgroup') {
                if (closing && mode === 'changed') {
                    return '0::/other\n';
                }
                return '0::/test\n';
            }
            if (path.endsWith('cpu.stat')) {
                if (closing && mode === 'reset') {
                    return 'nr_throttled 1\nthrottled_usec 1\n';
                }
                return `nr_throttled ${closing ? 5 : 3}\nthrottled_usec ${closing ? 50 : 20}\n`;
            }
            if (closing && mode === 'reset') {
                return 'some avg10=0.00 avg60=0.00 avg300=0.00 total=1\n';
            }
            let value = closing ? 40 : 20;
            if (path.endsWith('/cpu')) {
                value = closing ? 20 : 10;
            }
            return `some avg10=0.00 avg60=0.00 avg300=0.00 total=${value}\n`;
        };
        const collector = pressureCollector(
            read,
            () => clock,
            (line) => lines.push(line)
        );
        collector.open();
        collector.start();
        clock += duration;
        closing = true;
        collector.close();
        expect(lines).toEqual(expected);
        expect(closingReads).toBe(expectedReads);
    });
});

describe('stack lineage admission', () => {
    it('validates strict versioned metadata and rejects executable or cyclic fields', () => {
        expect(parseLaneStack(descriptor)).toEqual(descriptor);
        for (const invalid of [
            { ...descriptor, version: 2 },
            { ...descriptor, command: 'git push' },
            { ...descriptor, parentBranch: descriptor.childBranch },
            { ...descriptor, forkHead: 'HEAD' },
        ]) {
            expect(() => parseLaneStack(invalid)).toThrow(/invalid/);
        }
        expect(() =>
            assertStackAcyclic(descriptor, () => ({
                ...descriptor,
                childBranch: 'agent/parent',
                parentBranch: 'agent/child',
            }))
        ).toThrow(/cycle/);
    });

    it.each([
        ['fix/5573/child', 'feat/parent'],
        ['docs/child', 'agent/12/parent'],
        ['agent/child', 'refactor/12/parent'],
        ['perf/12/child', 'perf/11/parent'],
    ])(
        'admits the stack %s on %s whether either branch is typed or a legacy agent/ branch',
        (childBranch, parentBranch) => {
            const typed = { ...descriptor, childBranch, parentBranch };

            expect(parseLaneStack(typed)).toEqual(typed);
        }
    );

    it.each([
        'style/child',
        'hotfix/12/child',
        'Fix/child',
        'fix/Child',
        'fix//child',
        'fix/12/34',
        'fix/a/b/c',
        'fix/child/',
        'fix/-child',
        'fix/../child',
        'fix/child\n',
        'fix/child --upload-pack=x',
        'main',
        'refs/heads/fix/child',
        '-fix/child',
    ])('refuses %j as either end of a stack descriptor', (branch) => {
        expect(() => parseLaneStack({ ...descriptor, childBranch: branch })).toThrow(/invalid/);
        expect(() => parseLaneStack({ ...descriptor, parentBranch: branch })).toThrow(/invalid/);
    });

    it('keeps the descriptor of a typed lane apart from the same slug under another type', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-stack-'));
        roots.push(root);
        const fixChild = { ...descriptor, childBranch: 'fix/child', parentBranch: 'feat/parent' };
        const docsChild = { ...descriptor, childBranch: 'docs/child', parentBranch: 'feat/parent', forkHead: child };

        writeLaneStack(root, fixChild);
        writeLaneStack(root, docsChild);

        expect(readLaneStack(root, 'fix/child')?.forkHead).toBe(fork);
        expect(readLaneStack(root, 'docs/child')?.forkHead).toBe(child);
    });

    it('preserves pinned identity, detects descriptor loss, and refuses reused branch lineage', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-stack-'));
        roots.push(root);
        expect(
            readRegisteredLaneStack(root, descriptor.childBranch, configWithForkMarkers(descriptor.childBranch))
        ).toBeUndefined();
        expect(() =>
            readRegisteredLaneStack(root, descriptor.childBranch, configWithForkMarkers(descriptor.childBranch, fork))
        ).toThrow(/missing/);
        writeLaneStack(root, descriptor);
        writeLaneStack(root, { ...descriptor, parentPullRequest: 12 });
        expect(readLaneStack(root, descriptor.childBranch)?.parentPullRequest).toBe(12);
        expect(() => writeLaneStack(root, { ...descriptor, parentPullRequest: 13 })).toThrow(/replace/);
        expect(() => writeLaneStack(root, { ...descriptor, forkHead: child })).toThrow(/replace/);
        expect(() =>
            readRegisteredLaneStack(root, descriptor.childBranch, configWithForkMarkers(descriptor.childBranch, child))
        ).toThrow(/marker/);
    });

    it('requires exact author parent and refuses branch reuse or ambiguity', () => {
        const port = { parents: () => [parent], isAncestor: () => true };
        expect(resolveStackParent(descriptor, port)).toEqual(parent);
        for (const parents of [
            [{ ...parent, authorId: 'foreign' }],
            [{ ...parent, repository: 'foreign/repo' }],
            [parent, { ...parent, number: 13 }],
            [{ ...parent, state: 'CLOSED' as const }],
        ]) {
            expect(() => resolveStackParent(descriptor, { ...port, parents: () => parents })).toThrow();
        }
        expect(() =>
            resolveStackParent(
                { ...descriptor, parentPullRequest: 12 },
                { ...port, parents: () => [{ ...parent, number: 13 }] }
            )
        ).toThrow(/exactly one/);
    });

    it('uses parent for open publication and main only after squash reconciliation', () => {
        const port = { parents: () => [parent], isAncestor: () => true };
        expect(stackPublicationBase(descriptor, child, main, port).branch).toBe('agent/parent');
        expect(() =>
            stackPublicationBase(descriptor, child, main, { ...port, parents: () => [{ ...parent, headSha: child }] })
        ).toThrow(/moved/);
        const merged = { ...port, parents: () => [{ ...parent, state: 'MERGED' as const, mergeCommit: landed }] };
        const pinned = { ...descriptor, parentPullRequest: 12 };
        expect(stackPublicationBase(pinned, child, main, merged)).toEqual({
            branch: 'main',
            head: main,
            parent: { ...parent, state: 'MERGED', mergeCommit: landed },
        });
        expect(() =>
            stackPublicationBase(pinned, child, main, {
                ...merged,
                isAncestor: (a: string, d: string) => !(a === landed && d === child),
            })
        ).toThrow(/reconciliation/);
        expect(() => assertLandedStackParent(descriptor, child, main, merged)).toThrow(/reconciliation/);
    });

    it('refuses to publish a merged-parent child whose descriptor never pinned the parent pull request', () => {
        const merged = {
            parents: () => [{ ...parent, state: 'MERGED' as const, mergeCommit: landed }],
            isAncestor: () => true,
        };
        expect(descriptor.parentPullRequest).toBeUndefined();
        expect(() => stackPublicationBase(descriptor, child, main, merged)).toThrow(
            `pnpm lane:sync-parent --lane <child>`
        );
        expect(assertLandedStackParent({ ...descriptor, parentPullRequest: 12 }, child, main, merged).number).toBe(12);
    });

    it('rejects unpaged or incomplete parent responses', () => {
        expect(() => parseStackParents('{}')).toThrow(/incomplete/);
        expect(() => parseStackParents('[{}]')).toThrow(/incomplete/);
    });
});

// Trace2 writes into an unlinked nonblocking FIFO. The kernel bounds the producer even if Git
// never returns; if the FIFO fills, Git drops tracing and the incomplete record is unavailable.
// Collection runs after the case; a blocked Git or stopped runner loses the pending trace summary.
type TraceSample = { before: number; after: number; wallBefore: number; wallAfter: number };
type TraceEvent = {
    event?: unknown;
    sid?: unknown;
    time?: unknown;
    t_abs?: unknown;
    t_rel?: unknown;
    child_id?: unknown;
};

function traceTime(value: unknown): number | undefined {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(value)) {
        return undefined;
    }
    const millis = Date.parse(value);
    return Number.isFinite(millis) ? millis + Number(value.slice(-4, -1)) / 1000 : undefined;
}

function traceSummary(raw: string, sample: TraceSample): string {
    try {
        if (!raw.endsWith('\n') || raw.length > 65536) {
            return 'unavailable';
        }
        const lines = raw.trimEnd().split('\n');
        if (lines.length > 256) {
            return 'unavailable';
        }
        const events: TraceEvent[] = lines.map((line) => JSON.parse(line));
        const top = events.find((event) => event.event === 'start');
        if (typeof top?.sid !== 'string' || top.sid.includes('/')) {
            return 'unavailable';
        }
        if (
            events.some((event) => typeof event.sid === 'string' && !event.sid.includes('/') && event.sid !== top.sid)
        ) {
            return 'unavailable';
        }
        const own = events.filter((event) => event.sid === top.sid);
        const versions = own.filter((event) => event.event === 'version');
        const starts = own.filter((event) => event.event === 'start');
        const exits = own.filter((event) => event.event === 'exit');
        const ends = own.filter((event) => event.event === 'atexit');
        if (versions.length !== 1 || starts.length !== 1 || exits.length !== 1 || ends.length !== 1) {
            return 'unavailable';
        }
        const order = own.filter((event) => ['version', 'start', 'exit', 'atexit'].includes(String(event.event)));
        if (order.map((event) => event.event).join(',') !== 'version,start,exit,atexit') {
            return 'unavailable';
        }
        const version = traceTime(versions[0]?.time);
        const start = traceTime(starts[0]?.time);
        const end = traceTime(ends[0]?.time);
        const startSeconds = starts[0]?.t_abs;
        const exitSeconds = exits[0]?.t_abs;
        const endSeconds = ends[0]?.t_abs;
        if (
            version === undefined ||
            end === undefined ||
            typeof startSeconds !== 'number' ||
            typeof exitSeconds !== 'number' ||
            typeof endSeconds !== 'number'
        ) {
            return 'unavailable';
        }
        const duration = sample.after - sample.before;
        const origin = end - endSeconds * 1000;
        const pre = origin - sample.before;
        const after = sample.after - end;
        const git = endSeconds * 1000;
        const exit = exitSeconds * 1000;
        if (![duration, pre, after, git, exit, startSeconds].every((n) => Number.isFinite(n) && n >= 0 && n < 60000)) {
            return 'unavailable';
        }
        if (
            startSeconds * 1000 > exit ||
            exit > git ||
            version < origin - 2 ||
            version > origin + startSeconds * 1000 + 2 ||
            (start !== undefined && Math.abs(start - (origin + startSeconds * 1000)) > 2) ||
            Math.abs(sample.wallAfter - sample.wallBefore - duration) > 3 ||
            Math.abs(sample.wallBefore - sample.before) > 3 ||
            Math.abs(sample.wallAfter - sample.after) > 3
        ) {
            return 'unavailable';
        }
        const childSummary = summarizeChildren(own, git);
        return `call ${duration.toFixed(3)}ms pre ${pre.toFixed(3)}ms git ${git.toFixed(3)}ms exit ${exit.toFixed(3)}ms post ${after.toFixed(3)}ms ${childSummary} wall-tolerance 3ms`;
    } catch {
        return 'unavailable';
    }
}

function summarizeChildren(events: TraceEvent[], git: number): string {
    const children = new Set<number>();
    const seen = new Set<number>();
    const times: number[] = [];
    for (const event of events) {
        if (event.event === 'child_ready') {
            return 'children unavailable';
        }
        if (event.event !== 'child_start' && event.event !== 'child_exit') {
            continue;
        }
        if (
            typeof event.child_id !== 'number' ||
            !Number.isInteger(event.child_id) ||
            event.child_id < 0 ||
            event.child_id > 255
        ) {
            return 'children unavailable';
        }
        if (event.event === 'child_start') {
            if (seen.has(event.child_id)) {
                return 'children unavailable';
            }
            seen.add(event.child_id);
            children.add(event.child_id);
        } else {
            if (
                !children.has(event.child_id) ||
                typeof event.t_rel !== 'number' ||
                !Number.isFinite(event.t_rel) ||
                event.t_rel < 0 ||
                event.t_rel * 1000 > git + 2
            ) {
                return 'children unavailable';
            }
            children.delete(event.child_id);
            times.push(event.t_rel * 1000);
        }
    }
    if (children.size > 0 || times.length > 32) {
        return 'children unavailable';
    }
    return `children ${times.length} child-max ${Math.max(0, ...times).toFixed(3)}ms child-coverage unverified`;
}

type TraceCapture = { fd: number; sample?: TraceSample };
function gitTrace(recorder: Recorder) {
    const ids = [6, 8, 9, 10, 11] as const;
    const captures = new Map<number, TraceCapture>();
    let attempted = false;
    const close = (fd: number) => {
        try {
            closeSync(fd);
            return true;
        } catch {
            return false;
        }
    };
    function prepare(root: string) {
        attempted = true;
        if (
            process.platform !== 'linux' ||
            Object.keys(process.env).some((key) =>
                /^GIT_(DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|INDEX_FILE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|TEMPLATE_DIR|EXEC_PATH|CONFIG_|TRACE)/i.test(
                    key
                )
            )
        ) {
            return;
        }
        const paths = ids.map((id) => join(root, '.git', `trace-${id}`));
        try {
            execFileSync('mkfifo', ['-m', '600', ...paths], { timeout: 1000, stdio: 'ignore' });
            for (let i = 0; i < ids.length; i++) {
                const id = ids[i];
                const path = paths[i];
                if (id === undefined || path === undefined) {
                    throw new Error('missing FIFO');
                }
                const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
                captures.set(id, { fd });
                unlinkSync(path);
            }
        } catch {
            for (const path of paths) {
                try {
                    unlinkSync(path);
                } catch {
                    continue;
                }
            }
            for (const capture of captures.values()) {
                close(capture.fd);
            }
            captures.clear();
        }
    }
    function run(id: number, operation: (fd?: number) => string): string {
        const capture = captures.get(id);
        if (!capture) {
            return operation();
        }
        const wallBefore = Date.now();
        const before = performance.timeOrigin + performance.now();
        try {
            return operation(capture.fd);
        } finally {
            const after = performance.timeOrigin + performance.now();
            const wallAfter = Date.now();
            capture.sample = { before, after, wallBefore, wallAfter };
        }
    }
    function finish() {
        if (!attempted) {
            return;
        }
        const collectionStart = process.hrtime.bigint();
        for (const id of ids) {
            const capture = captures.get(id);
            let summary = 'unavailable';
            if (capture) {
                try {
                    const buffer = Buffer.alloc(65537);
                    const bytes = readSync(capture.fd, buffer, 0, buffer.length, null);
                    if (capture.sample && bytes <= 65536) {
                        summary = traceSummary(buffer.subarray(0, bytes).toString('utf8'), capture.sample);
                    }
                } catch {
                    summary = 'unavailable';
                }
                if (!close(capture.fd)) {
                    summary = 'unavailable';
                }
            }
            recorder.trace(`${id} ${summary}`);
        }
        const collectionMs = Number(process.hrtime.bigint() - collectionStart) / 1e6;
        recorder.trace(
            `collection ${Number.isFinite(collectionMs) && collectionMs < 60000 ? `${collectionMs.toFixed(3)}ms` : 'unavailable'}`
        );
    }
    return { prepare, run, finish };
}

type Recorder = {
    run: <T>(name: string, operation: () => T) => T;
    phase: (name: string) => void;
    trace: (message: string) => void;
};

function timingRecorder(): Recorder {
    const origin = process.hrtime.bigint();
    let ordinal = 0;
    let descriptor: 1 | 2 | undefined = 2;
    const tryWrite = (fd: 1 | 2, message: string): boolean => {
        try {
            writeSync(fd, message);
            return true;
        } catch {
            return false;
        }
    };
    const emit = (message: string, prefix = 'stack-fixture') => {
        if (descriptor === undefined) {
            return;
        }
        const record = `[${prefix}] ${message}\n`;
        if (tryWrite(descriptor, record)) {
            return;
        }
        if (descriptor === 2) {
            descriptor = 1;
            if (tryWrite(1, '[stack-fixture-recorder] stderr unavailable, using stdout\n') && tryWrite(1, record)) {
                return;
            }
        }
        descriptor = undefined;
    };
    const offset = (time: bigint) => Number(time - origin) / 1e6;
    return {
        run: (name, operation) => {
            const id = ++ordinal;
            const start = process.hrtime.bigint();
            emit(`${id} ${name} start ${offset(start).toFixed(3)}ms`);
            try {
                const result = operation();
                const end = process.hrtime.bigint();
                emit(
                    `${id} ${name} return ${offset(end).toFixed(3)}ms duration ${(Number(end - start) / 1e6).toFixed(
                        3
                    )}ms`
                );
                return result;
            } catch (error) {
                const end = process.hrtime.bigint();
                emit(
                    `${id} ${name} throw ${offset(end).toFixed(3)}ms duration ${(Number(end - start) / 1e6).toFixed(
                        3
                    )}ms`
                );
                throw error;
            }
        },
        phase: (name) => emit(`phase ${name} ${offset(process.hrtime.bigint()).toFixed(3)}ms`),
        trace: (message) => emit(message, 'stack-fixture-trace'),
    };
}

function git(root: string, ...args: string[]): string {
    return gitWithRecorder(undefined, root, args);
}

const gitOperationNames = new Map([
    ['init', 'git-init'],
    ['add', 'git-add'],
    ['commit', 'git-commit'],
    ['checkout', 'git-checkout'],
    ['rev-parse', 'git-rev-parse'],
    ['status', 'git-status'],
    ['merge', 'git-merge'],
    ['diff', 'git-diff'],
    ['rm', 'git-rm'],
]);

function tracedGitCommand(
    args: string[],
    options: { cwd: string; encoding: 'utf8'; env: NodeJS.ProcessEnv },
    fd: number
): string {
    const result = spawnSync('git', args, {
        ...options,
        env: {
            ...options.env,
            GIT_TRACE2_EVENT: '3',
            GIT_TRACE2_DST_DEBUG: '0',
            GIT_TRACE2_EVENT_NESTING: '1',
            GIT_TRACE2_EVENT_BRIEF: '1',
        },
        stdio: ['pipe', 'pipe', 'pipe', fd],
    });
    if (result.stderr) {
        process.stderr.write(result.stderr);
    }
    if (result.error) {
        throw Object.assign(result.error, result);
    }
    if (result.status !== 0) {
        throw Object.assign(
            new Error(`Command failed: ${['git', ...args].join(' ')}${result.stderr ? `\n${result.stderr}` : ''}`),
            result
        );
    }
    return result.stdout;
}

function gitWithRecorder(
    recorder: Recorder | undefined,
    root: string,
    args: string[],
    trace?: ReturnType<typeof gitTrace>,
    id?: number
): string {
    const options = {
        cwd: root,
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_AUTHOR_NAME: 'Stack test',
            GIT_AUTHOR_EMAIL: 'stack@example.test',
            GIT_COMMITTER_NAME: 'Stack test',
            GIT_COMMITTER_EMAIL: 'stack@example.test',
        },
    } as const;
    const run = () => {
        if (!trace || !id) {
            return execFileSync('git', args, options);
        }
        return trace.run(id, (fd) => {
            if (fd === undefined) {
                return execFileSync('git', args, options);
            }
            return tracedGitCommand(args, options, fd);
        });
    };
    const output = recorder ? recorder.run(gitOperationNames.get(args[0] ?? '') ?? 'git-other', run) : run();
    return output.trim();
}

type PressureSample = { cpu?: number; io?: number; throttled?: number; throttledUsec?: number; membership?: string };
type PressureReader = (path: string) => string | undefined;

function boundedPressureRead(path: string): string | undefined {
    let fd: number | undefined;
    let result: string | undefined;
    try {
        if (path.startsWith('/sys/fs/cgroup/') && !realpathSync(path).startsWith('/sys/fs/cgroup/')) {
            return undefined;
        }
        fd = openSync(path, 'r');
        const buffer = Buffer.alloc(4097);
        const size = readSync(fd, buffer, 0, buffer.length, null);
        if (size <= 4096 && size > 0 && buffer[size - 1] === 10) {
            result = buffer.subarray(0, size).toString('utf8');
        }
    } catch {
        result = undefined;
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                result = undefined;
            }
        }
    }
    return result;
}

function pressureSample(read: PressureReader): PressureSample {
    const counter = (value: string | undefined, pattern: RegExp): number | undefined => {
        const matches = value ? [...value.matchAll(pattern)] : [];
        if (matches.length !== 1) {
            return undefined;
        }
        const number = Number(matches[0]?.[1]);
        return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
    };
    const cpu = counter(read('/proc/pressure/cpu'), /^some [^\n]*\btotal=(\d+)(?:\s|$)/gm);
    const io = counter(read('/proc/pressure/io'), /^some [^\n]*\btotal=(\d+)(?:\s|$)/gm);
    const memberships =
        read('/proc/self/cgroup')
            ?.split('\n')
            .filter((line) => line.startsWith('0::')) ?? [];
    const membership = memberships.length === 1 ? memberships[0]?.slice(3) : undefined;
    const segments = membership?.slice(1).split('/') ?? [];
    if (
        !membership?.startsWith('/') ||
        (membership !== '/' &&
            segments.some((part) => !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..'))
    ) {
        return { cpu, io };
    }
    const stat = read(`/sys/fs/cgroup${membership === '/' ? '' : membership}/cpu.stat`);
    return {
        cpu,
        io,
        membership,
        throttled: counter(stat, /^nr_throttled (\d+)$/gm),
        throttledUsec: counter(stat, /^throttled_usec (\d+)$/gm),
    };
}

function pressureCollector(read: PressureReader, now: () => number, emit: (line: string) => void) {
    let opening: PressureSample | undefined;
    let openingAt = 0;
    let start = 0;
    return {
        open: () => {
            openingAt = now();
            opening = pressureSample(read);
        },
        start: () => {
            start = now();
        },
        close: () => {
            const end = now();
            const duration = end - start;
            if (!opening || !Number.isFinite(duration) || duration < 1000) {
                return;
            }
            const closing = pressureSample(read);
            const closingAt = now();
            const delta = (a: number | undefined, b: number | undefined) =>
                a !== undefined && b !== undefined && b >= a ? String(b - a) : 'unavailable';
            const sameGroup = opening.membership !== undefined && opening.membership === closing.membership;
            emit(
                `pressure window_ms=${duration.toFixed(3)} opening_offset_ms=${(openingAt - start).toFixed(3)} closing_offset_ms=${(closingAt - end).toFixed(3)} system_cpu_psi_us=${delta(opening.cpu, closing.cpu)} system_io_psi_us=${delta(opening.io, closing.io)} own_cgroup_throttled_count=${sameGroup ? delta(opening.throttled, closing.throttled) : 'unavailable'} own_cgroup_throttled_us=${sameGroup ? delta(opening.throttledUsec, closing.throttledUsec) : 'unavailable'}`
            );
        },
    };
}

function fixture(
    pinned = true,
    recorder?: Recorder,
    trace?: ReturnType<typeof gitTrace>,
    pressure?: ReturnType<typeof pressureCollector>
) {
    const run = <T>(name: string, operation: () => T) => (recorder ? recorder.run(name, operation) : operation());
    recorder?.phase('fixture-start');
    const root = run('fixture-mkdtemp', () => mkdtempSync(join(tmpdir(), 'sourdaw-stack-git-')));
    roots.push(root);
    const git = (root: string, ...args: string[]) => gitWithRecorder(recorder, root, args);
    git(root, 'init', '-b', 'main');
    run('write-base', () => writeFileSync(join(root, 'base'), 'base\n'));
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'chore: base');
    trace?.prepare(root);
    const tracedGit = (id: number, ...args: string[]) => gitWithRecorder(recorder, root, args, trace, id);
    pressure?.open();
    tracedGit(6, 'checkout', '-b', 'agent/parent');
    pressure?.start();
    run('write-parent', () => writeFileSync(join(root, 'parent'), 'parent\n'));
    tracedGit(8, 'add', '.');
    tracedGit(9, 'commit', '-m', 'feat: parent');
    const forkHead = tracedGit(10, 'rev-parse', 'HEAD');
    tracedGit(11, 'checkout', '-b', 'agent/child');
    pressure?.close();
    run('write-child', () => writeFileSync(join(root, 'child'), 'child\n'));
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'feat: child');
    const childHead = git(root, 'rev-parse', 'HEAD');
    const stack: LaneStack = { ...descriptor, forkHead, parentHead: forkHead };
    if (pinned) {
        stack.parentPullRequest = 12;
    }
    let remote: StackParent = { ...parent, headSha: forkHead };
    let saved = stack;
    const port: SyncParentPort = {
        head: () => git(root, 'rev-parse', 'HEAD'),
        clean: () => git(root, 'status', '--porcelain') === '',
        main: () => git(root, 'rev-parse', 'main'),
        parents: () => [remote],
        isAncestor: (a, d) => {
            const result = run('git-is-ancestor', () =>
                spawnSync('git', ['merge-base', '--is-ancestor', a, d], { cwd: root })
            );
            if (result.status !== 0 && result.status !== 1) {
                throw new Error('ancestor query failed');
            }
            return result.status === 0;
        },
        fetchParent: () => undefined,
        merge: (head) => {
            git(root, 'merge', '--no-ff', '--no-edit', head);
        },
        conflicts: () => git(root, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean),
        save: (next) => {
            saved = next;
        },
    };
    recorder?.phase('fixture-ready');
    return {
        root,
        git: (...args: string[]) => git(root, ...args),
        stack,
        childHead,
        port,
        setParent: (next: StackParent) => {
            remote = next;
        },
        saved: () => saved,
    };
}

describe('stack fixture Trace2 summary', () => {
    it('separates start, Git, exit and child time and rejects incomplete evidence', () => {
        const base = Date.parse('2026-12-10T00:00:00.000Z');
        const sample = { before: base, after: base + 120, wallBefore: base, wallAfter: base + 120 };
        const records = [
            { event: 'version', sid: 'test', time: '2026-12-10T00:00:00.020000Z' },
            { event: 'start', sid: 'test', t_abs: 0.02 },
            { event: 'child_start', sid: 'test', child_id: 4 },
            { event: 'child_exit', sid: 'test', child_id: 4, t_rel: 0.025 },
            { event: 'exit', sid: 'test', t_abs: 0.09 },
            { event: 'atexit', sid: 'test', time: '2026-12-10T00:00:00.110000Z', t_abs: 0.1 },
        ];
        const encode = (values: unknown[]) => `${values.map((value) => JSON.stringify(value)).join('\n')}\n`;
        expect(traceSummary(encode(records), sample)).toBe(
            'call 120.000ms pre 10.000ms git 100.000ms exit 90.000ms post 10.000ms children 1 child-max 25.000ms child-coverage unverified wall-tolerance 3ms'
        );
        expect(traceSummary(encode(records.slice(0, -1)), sample)).toBe('unavailable');
        expect(traceSummary('{bad}\n', sample)).toBe('unavailable');
        expect(traceSummary(encode([records[1], records[0], ...records.slice(2)]), sample)).toBe('unavailable');
        expect(traceSummary(encode([...records, { event: 'version', sid: 'other' }]), sample)).toBe('unavailable');
        expect(traceSummary(encode(records.filter((record) => record.event !== 'child_exit')), sample)).toContain(
            'children unavailable'
        );
        expect(traceSummary(encode(records).repeat(2000), sample)).toBe('unavailable');
        expect(traceSummary(encode(records), { ...sample, wallAfter: base + 200 })).toBe('unavailable');
        expect(
            traceSummary(encode([...records.slice(0, 4), ...records.slice(2, 4), ...records.slice(4)]), sample)
        ).toContain('children unavailable');
    });
});

describe('ordinary merge stack synchronization', () => {
    it.each(['delete', 'revert', 'edit'])('preserves a later main %s after the parent squash lands', (change) => {
        const f = fixture();
        git(f.root, 'checkout', 'main');
        git(f.root, 'merge', '--squash', 'agent/parent');
        git(f.root, 'commit', '-m', 'feat: landed parent');
        const landedParent = git(f.root, 'rev-parse', 'HEAD');
        if (change === 'delete') {
            git(f.root, 'rm', 'parent');
            git(f.root, 'commit', '-m', 'fix: remove obsolete feature from main');
        } else if (change === 'revert') {
            git(f.root, 'revert', '--no-edit', landedParent);
        } else {
            writeFileSync(join(f.root, 'parent'), 'updated on main\n');
            git(f.root, 'add', 'parent');
            git(f.root, 'commit', '-m', 'fix: update feature on main');
        }
        const mainHead = git(f.root, 'rev-parse', 'HEAD');
        f.setParent({ ...parent, headSha: f.stack.parentHead, state: 'MERGED', mergeCommit: landedParent });
        git(f.root, 'checkout', 'agent/child');
        const result = syncParentLane(f.stack, f.port);
        expect(git(f.root, 'diff', '--name-only', 'main...HEAD')).toBe('child');
        if (change === 'edit') {
            expect(readFileSync(join(f.root, 'parent'), 'utf8')).toBe('updated on main\n');
        } else {
            expect(existsSync(join(f.root, 'parent'))).toBe(false);
        }
        for (const head of [f.childHead, f.stack.parentHead, landedParent, mainHead]) {
            expect(f.port.isAncestor(head, result)).toBe(true);
        }
        expect(stackPublicationBase(f.saved(), result, mainHead, f.port).branch).toBe('main');
        expect(assertLandedStackParent(f.saved(), result, mainHead, f.port).number).toBe(12);
    });
    it.each(['delete', 'revert'])('preserves the final parent %s when it squash-lands before child sync', (change) => {
        const f = fixture();
        let stack = f.stack;
        if (change === 'revert') {
            git(f.root, 'checkout', 'agent/parent');
            writeFileSync(join(f.root, 'base'), 'temporary parent change\n');
            git(f.root, 'add', '.');
            git(f.root, 'commit', '-m', 'feat: temporary parent change');
            const initialParent = git(f.root, 'rev-parse', 'HEAD');
            git(f.root, 'checkout', 'agent/child');
            git(f.root, 'merge', '--no-ff', '--no-edit', initialParent);
            stack = { ...stack, forkHead: initialParent, parentHead: initialParent };
        }
        const oldChild = git(f.root, 'rev-parse', 'HEAD');
        git(f.root, 'checkout', 'agent/parent');
        if (change === 'delete') {
            git(f.root, 'rm', 'parent');
        } else {
            writeFileSync(join(f.root, 'base'), 'base\n');
        }
        writeFileSync(join(f.root, 'retained'), 'retained parent feature\n');
        git(f.root, 'add', '.');
        git(f.root, 'commit', '-m', 'fix: finalize parent');
        const finalParent = git(f.root, 'rev-parse', 'HEAD');
        git(f.root, 'checkout', 'main');
        git(f.root, 'merge', '--squash', 'agent/parent');
        git(f.root, 'commit', '-m', 'feat: landed parent');
        const landedParent = git(f.root, 'rev-parse', 'HEAD');
        f.setParent({ ...parent, headSha: finalParent, state: 'MERGED', mergeCommit: landedParent });
        git(f.root, 'checkout', 'agent/child');
        const result = syncParentLane(stack, f.port);
        expect(git(f.root, 'diff', '--name-only', 'main...HEAD')).toBe('child');
        expect(f.port.isAncestor(oldChild, result)).toBe(true);
        expect(f.port.isAncestor(finalParent, result)).toBe(true);
        expect(f.port.isAncestor(landedParent, result)).toBe(true);
        if (change === 'delete') {
            expect(existsSync(join(f.root, 'parent'))).toBe(false);
        } else {
            expect(readFileSync(join(f.root, 'base'), 'utf8')).toBe('base\n');
        }
        expect(stackPublicationBase(f.saved(), result, landedParent, f.port).branch).toBe('main');
        expect(assertLandedStackParent(f.saved(), result, landedParent, f.port).number).toBe(12);
    });

    it('rejects publication and approval after manually merging only landed main without final parent history', () => {
        const recorder = timingRecorder();
        const trace = gitTrace(recorder);
        try {
            let pressure: ReturnType<typeof pressureCollector> | undefined;
            if (process.platform === 'linux') {
                pressure = pressureCollector(boundedPressureRead, () => performance.now(), recorder.trace);
            }
            const f = fixture(true, recorder, trace, pressure);
            recorder.phase('final-parent-start');
            f.git('checkout', 'agent/parent');
            f.git('rm', 'parent');
            recorder.run('write-retained', () => writeFileSync(join(f.root, 'retained'), 'retained\n'));
            f.git('add', '.');
            f.git('commit', '-m', 'fix: remove obsolete parent');
            const finalParent = f.git('rev-parse', 'HEAD');
            recorder.phase('landed-main-start');
            f.git('checkout', 'main');
            f.git('merge', '--squash', 'agent/parent');
            f.git('commit', '-m', 'feat: landed parent');
            const landedParent = f.git('rev-parse', 'HEAD');
            f.setParent({ ...parent, headSha: finalParent, state: 'MERGED', mergeCommit: landedParent });
            recorder.phase('child-merge-start');
            f.git('checkout', 'agent/child');
            f.git('merge', '--no-ff', '--no-edit', landedParent);
            const childHead = f.port.head();
            recorder.phase('ancestry-start');
            expect(f.port.isAncestor(landedParent, childHead)).toBe(true);
            expect(f.port.isAncestor(finalParent, childHead)).toBe(false);
            recorder.phase('publication-refusal');
            expect(() => stackPublicationBase(f.stack, childHead, landedParent, f.port)).toThrow(/reconciliation/);
            recorder.phase('approval-refusal');
            expect(() => assertLandedStackParent(f.stack, childHead, landedParent, f.port)).toThrow(/reconciliation/);
            recorder.phase('case-complete');
        } finally {
            trace.finish();
        }
    });

    it.each(['parent', 'landed', 'main'])(
        'stops at a %s merge conflict and resumes both histories after author resolution',
        (stage) => {
            const f = fixture(false);
            expect(f.stack.parentPullRequest).toBeUndefined();
            const conflictPath = stage === 'parent' ? 'parent' : 'base';
            writeFileSync(join(f.root, conflictPath), 'child edit\n');
            git(f.root, 'add', '.');
            git(f.root, 'commit', '-m', 'feat: child edit');
            const oldChild = f.port.head();
            git(f.root, 'checkout', 'agent/parent');
            git(f.root, 'rm', 'parent');
            writeFileSync(join(f.root, 'retained'), 'retained\n');
            git(f.root, 'add', '.');
            git(f.root, 'commit', '-m', 'fix: finalize parent');
            const finalParent = git(f.root, 'rev-parse', 'HEAD');
            git(f.root, 'checkout', 'main');
            if (stage === 'landed') {
                writeFileSync(join(f.root, 'base'), 'main edit before landing\n');
                git(f.root, 'add', '.');
                git(f.root, 'commit', '-m', 'feat: main change before parent landing');
            }
            git(f.root, 'merge', '--squash', 'agent/parent');
            git(f.root, 'commit', '-m', 'feat: landed parent');
            const landedParent = git(f.root, 'rev-parse', 'HEAD');
            if (stage === 'main') {
                writeFileSync(join(f.root, 'base'), 'main edit\n');
                git(f.root, 'add', '.');
                git(f.root, 'commit', '-m', 'feat: main edit');
            }
            const mainHead = git(f.root, 'rev-parse', 'HEAD');
            f.setParent({ ...parent, headSha: finalParent, state: 'MERGED', mergeCommit: landedParent });
            git(f.root, 'checkout', 'agent/child');
            const merged: string[] = [];
            const merge = f.port.merge;
            f.port.merge = (target) => {
                merged.push(target);
                merge(target);
            };
            expect(() => syncParentLane(f.stack, f.port)).toThrow(new RegExp(`conflict[\\s\\S]*${conflictPath}`));
            const expectedMerges = [finalParent, landedParent];
            if (mainHead !== landedParent) {
                expectedMerges.push(mainHead);
            }
            expect(merged).toEqual(stage === 'parent' ? [finalParent] : expectedMerges);
            expect(f.saved().parentPullRequest).toBe(12);
            expect(f.saved().parentHead).toBe(f.stack.parentHead);
            expect(git(f.root, 'rev-parse', 'agent/parent')).toBe(finalParent);
            if (stage === 'parent') {
                git(f.root, 'rm', 'parent');
            } else {
                writeFileSync(join(f.root, 'base'), 'resolved\n');
                git(f.root, 'add', 'base');
            }
            git(f.root, 'commit', '-m', 'fix: resolve stack conflict');
            const resolvedHead = f.port.head();
            f.setParent({ ...parent, number: 13, headSha: finalParent, state: 'MERGED', mergeCommit: landedParent });
            expect(() => syncParentLane(f.saved(), f.port)).toThrow(/exactly one/);
            expect(f.saved().parentPullRequest).toBe(12);
            f.setParent({ ...parent, headSha: finalParent, state: 'MERGED', mergeCommit: landedParent });
            const result = syncParentLane(f.saved(), f.port);
            expect(f.port.isAncestor(oldChild, result)).toBe(true);
            expect(f.port.isAncestor(resolvedHead, result)).toBe(true);
            expect(f.port.isAncestor(finalParent, result)).toBe(true);
            expect(f.port.isAncestor(mainHead, result)).toBe(true);
            expect(f.saved().parentHead).toBe(finalParent);
            expect(merged).toEqual(expectedMerges);
        }
    );

    it('fetches a published parent head absent from the child object database before checking ancestry', () => {
        const f = fixture();
        const remote = mkdtempSync(join(tmpdir(), 'sourdaw-stack-remote-'));
        roots.push(remote);
        git(remote, 'clone', '--no-hardlinks', f.root, '.');
        git(remote, 'checkout', '-b', 'agent/parent', 'origin/agent/parent');
        writeFileSync(join(remote, 'remote-only'), 'remote\n');
        git(remote, 'add', '.');
        git(remote, 'commit', '-m', 'feat: remote parent');
        const remoteHead = git(remote, 'rev-parse', 'HEAD');
        expect(spawnSync('git', ['cat-file', '-e', remoteHead], { cwd: f.root }).status).not.toBe(0);
        git(f.root, 'checkout', 'main');
        const childLane = mkdtempSync(join(tmpdir(), 'sourdaw-stack-child-'));
        roots.push(childLane);
        git(f.root, 'worktree', 'add', childLane, 'agent/child');
        git(f.root, 'worktree', 'lock', '--reason', 'active:sourdaw-author', childLane);
        const port = syncParentShellPort({
            lane: childLane,
            branch: 'agent/child',
            primaryRoot: f.root,
            gitPath: 'git',
            ghPath: 'fixture-gh',
            localEnv: process.env,
            session: { configDir: join(f.root, 'session'), env: { GH_TOKEN: 'ghs_fixture' }, dispose: () => undefined },
            capture: (command, args, options) => {
                if (command === 'fixture-gh') {
                    return JSON.stringify([
                        [
                            {
                                number: 12,
                                state: 'open',
                                merged_at: null,
                                head: {
                                    ref: 'agent/parent',
                                    sha: remoteHead,
                                    repo: { full_name: REQUIRED_REPOSITORY },
                                },
                                user: { node_id: AUTHOR_BOT_NODE_ID },
                            },
                        ],
                    ]);
                }
                return git(options?.cwd ?? f.root, ...args);
            },
            run: (_command, args, options) => {
                const local = args.map((arg) => (arg === GITHUB_HTTPS_REMOTE ? remote : arg));
                git(options?.cwd ?? childLane, ...local);
            },
        });
        const result = syncParentLane(f.stack, port);
        expect(port.isAncestor(remoteHead, result)).toBe(true);
        expect(port.isAncestor(f.childHead, result)).toBe(true);
    });

    it('routes real adapter merges only to the child and fetches exact refs with isolated environments', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-stack-adapter-'));
        roots.push(root);
        const session = {
            configDir: join(root, 'session'),
            env: { GH_TOKEN: 'ghs_test_only_token' },
            dispose: () => undefined,
        };
        const localEnv = { PATH: '/safe/bin' };
        const writes: Array<{
            command: string;
            args: string[];
            cwd: string | undefined;
            env: NodeJS.ProcessEnv | undefined;
        }> = [];
        const reads: string[][] = [];
        const port = syncParentShellPort({
            lane: join(root, 'child'),
            branch: 'agent/child',
            primaryRoot: root,
            gitPath: '/trusted/git',
            ghPath: '/trusted/gh',
            session,
            localEnv,
            capture: (_command, args) => {
                reads.push(args);
                if (args.includes('--git-path')) {
                    return join(root, 'objects');
                }
                if (args.includes('--show-object-format')) {
                    return 'sha1';
                }
                if (args.includes('for-each-ref')) {
                    return '';
                }
                return args.includes('refs/sourdaw/fetch-parent^{commit}') ? fork : main;
            },
            run: (command, args, options) => {
                writes.push({ command, args, cwd: options?.cwd, env: options?.env });
            },
        });
        port.fetchParent('agent/parent', fork);
        expect(port.main()).toBe(main);
        port.merge(fork);
        port.save(descriptor);
        expect(readLaneStack(root, descriptor.childBranch)).toEqual(descriptor);
        expect(writes.every((call) => call.command === '/trusted/git')).toBe(true);
        expect(writes[0]?.args.slice(-4)).toEqual([
            'fetch',
            '--no-tags',
            'https://github.com/jcosta33/sourdaw.git',
            `+${fork}:refs/sourdaw/fetch-parent`,
        ]);
        expect(writes[1]?.args.at(-1)).toBe('+refs/heads/main:refs/remotes/origin/main');
        expect(writes.slice(0, 2).every((call) => call.cwd === root && call.env === session.env)).toBe(true);
        expect(writes[2]).toMatchObject({ cwd: join(root, 'child'), env: localEnv });
        expect(writes[2]?.args.slice(-4)).toEqual(['merge', '--no-edit', '--no-ff', fork]);
        expect(
            writes.flatMap((call) => call.args).some((arg) => ['push', 'rebase', 'reset', '--force'].includes(arg))
        ).toBe(false);
        expect(writes.slice(0, 2).every((call) => call.args[0]?.startsWith('--git-dir='))).toBe(true);
        expect(
            reads.some(
                (args) =>
                    args[0]?.startsWith('--git-dir=') &&
                    args.slice(-3).join(' ') === 'rev-parse --verify refs/sourdaw/fetch-parent^{commit}'
            )
        ).toBe(true);
        expect(
            reads.some(
                (args) =>
                    args[0]?.startsWith('--git-dir=') &&
                    args.slice(-3).join(' ') === 'rev-parse --verify refs/remotes/origin/main^{commit}'
            )
        ).toBe(true);
        expect(reads.flat().some((arg) => arg.includes('FETCH_HEAD'))).toBe(false);
        expect(writes.flatMap((call) => call.args).some((arg) => arg.includes('FETCH_HEAD'))).toBe(false);
    });

    it('isolates main from concurrent primary origin/main ref overwrites', () => {
        const f = fixture();
        const remote = mkdtempSync(join(tmpdir(), 'sourdaw-stack-remote-'));
        roots.push(remote);
        git(remote, 'clone', '--no-hardlinks', f.root, '.');
        git(remote, 'branch', 'main', 'origin/main');
        git(remote, 'checkout', '-b', 'agent/unrelated', 'origin/main');
        writeFileSync(join(remote, 'unrelated-only'), 'unrelated\n');
        git(remote, 'add', '.');
        git(remote, 'commit', '-m', 'feat: unrelated main overwrite');
        const otherMain = git(remote, 'rev-parse', 'HEAD');
        git(f.root, 'checkout', 'main');
        const mainHead = git(f.root, 'rev-parse', 'HEAD');
        git(f.root, 'update-ref', 'refs/remotes/origin/main', mainHead);
        const childLane = mkdtempSync(join(tmpdir(), 'sourdaw-stack-child-'));
        roots.push(childLane);
        git(f.root, 'worktree', 'add', childLane, 'agent/child');
        git(f.root, 'worktree', 'lock', '--reason', 'active:sourdaw-author', childLane);
        const port = syncParentShellPort({
            lane: childLane,
            branch: 'agent/child',
            primaryRoot: f.root,
            gitPath: 'git',
            ghPath: 'fixture-gh',
            localEnv: process.env,
            session: { configDir: join(f.root, 'session'), env: { GH_TOKEN: 'ghs_fixture' }, dispose: () => undefined },
            capture: (_command, args, options) => git(options?.cwd ?? f.root, ...args),
            run: (_command, args, options) => {
                const local = args.map((arg) => (arg === GITHUB_HTTPS_REMOTE ? remote : arg));
                git(options?.cwd ?? childLane, ...local);
                if (args.includes('fetch') && args.includes('+refs/heads/main:refs/remotes/origin/main')) {
                    git(f.root, 'fetch', remote, otherMain);
                    git(f.root, 'update-ref', 'refs/remotes/origin/main', otherMain);
                }
            },
        });
        expect(port.main()).toBe(mainHead);
        expect(git(f.root, 'rev-parse', 'refs/remotes/origin/main')).toBe(otherMain);
    });

    it('isolates fetchParent from concurrent primary FETCH_HEAD overwrites', () => {
        const f = fixture();
        const remote = mkdtempSync(join(tmpdir(), 'sourdaw-stack-remote-'));
        roots.push(remote);
        git(remote, 'clone', '--no-hardlinks', f.root, '.');
        git(remote, 'checkout', '-b', 'agent/parent', 'origin/agent/parent');
        writeFileSync(join(remote, 'remote-only'), 'remote\n');
        git(remote, 'add', '.');
        git(remote, 'commit', '-m', 'feat: remote parent');
        const remoteHead = git(remote, 'rev-parse', 'HEAD');
        git(remote, 'checkout', '-b', 'agent/unrelated', 'origin/main');
        writeFileSync(join(remote, 'unrelated-only'), 'unrelated\n');
        git(remote, 'add', '.');
        git(remote, 'commit', '-m', 'feat: unrelated branch');
        const unrelatedHead = git(remote, 'rev-parse', 'HEAD');
        expect(spawnSync('git', ['cat-file', '-e', remoteHead], { cwd: f.root }).status).not.toBe(0);
        expect(spawnSync('git', ['cat-file', '-e', unrelatedHead], { cwd: f.root }).status).not.toBe(0);
        git(f.root, 'checkout', 'main');
        const childLane = mkdtempSync(join(tmpdir(), 'sourdaw-stack-child-'));
        roots.push(childLane);
        git(f.root, 'worktree', 'add', childLane, 'agent/child');
        git(f.root, 'worktree', 'lock', '--reason', 'active:sourdaw-author', childLane);
        const port = syncParentShellPort({
            lane: childLane,
            branch: 'agent/child',
            primaryRoot: f.root,
            gitPath: 'git',
            ghPath: 'fixture-gh',
            localEnv: process.env,
            session: { configDir: join(f.root, 'session'), env: { GH_TOKEN: 'ghs_fixture' }, dispose: () => undefined },
            capture: (_command, args, options) => git(options?.cwd ?? f.root, ...args),
            run: (_command, args, options) => {
                const local = args.map((arg) => (arg === GITHUB_HTTPS_REMOTE ? remote : arg));
                git(options?.cwd ?? childLane, ...local);
                if (args.includes('fetch') && args.some((arg) => arg.includes(remoteHead))) {
                    git(f.root, 'fetch', remote, unrelatedHead);
                }
            },
        });
        expect(() => port.fetchParent('agent/parent', remoteHead)).not.toThrow();
        expect(git(f.root, 'rev-parse', 'FETCH_HEAD')).toBe(unrelatedHead);
        expect(git(childLane, 'cat-file', '-t', remoteHead)).toBe('commit');
    });

    it('refuses fetchParent when the fetched object resolves to a commit different from expectedHead', () => {
        const f = fixture();
        const remote = mkdtempSync(join(tmpdir(), 'sourdaw-stack-remote-'));
        roots.push(remote);
        git(remote, 'clone', '--no-hardlinks', f.root, '.');
        git(remote, 'checkout', '-b', 'agent/parent', 'origin/agent/parent');
        writeFileSync(join(remote, 'remote-only'), 'remote\n');
        git(remote, 'add', '.');
        git(remote, 'commit', '-m', 'feat: remote parent');
        const remoteHead = git(remote, 'rev-parse', 'HEAD');
        git(remote, 'tag', '-a', 'v-parent', '-m', 'tag', remoteHead);
        const tagSha = git(remote, 'rev-parse', 'refs/tags/v-parent');
        expect(tagSha).not.toBe(remoteHead);
        git(f.root, 'checkout', 'main');
        const childLane = mkdtempSync(join(tmpdir(), 'sourdaw-stack-child-'));
        roots.push(childLane);
        git(f.root, 'worktree', 'add', childLane, 'agent/child');
        git(f.root, 'worktree', 'lock', '--reason', 'active:sourdaw-author', childLane);
        const port = syncParentShellPort({
            lane: childLane,
            branch: 'agent/child',
            primaryRoot: f.root,
            gitPath: 'git',
            ghPath: 'fixture-gh',
            localEnv: process.env,
            session: { configDir: join(f.root, 'session'), env: { GH_TOKEN: 'ghs_fixture' }, dispose: () => undefined },
            capture: (_command, args, options) => git(options?.cwd ?? f.root, ...args),
            run: (_command, args, options) => {
                const local = args.map((arg) => (arg === GITHUB_HTTPS_REMOTE ? remote : arg));
                git(options?.cwd ?? childLane, ...local);
            },
        });
        expect(() => port.fetchParent('agent/parent', tagSha)).toThrow(/stack parent moved during fetch/);
    });

    it('fetches parent and main without auto-following annotated tags into the shared object store', () => {
        const f = fixture();
        const remote = mkdtempSync(join(tmpdir(), 'sourdaw-stack-no-tags-'));
        roots.push(remote);
        git(remote, 'clone', '--no-hardlinks', f.root, '.');
        git(remote, 'checkout', '-b', 'agent/parent', 'origin/agent/parent');
        writeFileSync(join(remote, 'remote-parent'), 'parent\n');
        git(remote, 'add', '.');
        git(remote, 'commit', '-m', 'feat: remote parent');
        const remoteHead = git(remote, 'rev-parse', 'HEAD');
        git(remote, 'tag', '-a', 'v-parent', '-m', 'annotated parent', remoteHead);
        const parentTagSha = git(remote, 'rev-parse', 'refs/tags/v-parent');

        git(remote, 'checkout', '-B', 'main', 'origin/main');
        writeFileSync(join(remote, 'remote-main'), 'main\n');
        git(remote, 'add', '.');
        git(remote, 'commit', '-m', 'feat: remote main');
        const remoteMain = git(remote, 'rev-parse', 'HEAD');
        git(remote, 'tag', '-a', 'v-main', '-m', 'annotated main', remoteMain);
        const mainTagSha = git(remote, 'rev-parse', 'refs/tags/v-main');

        expect(spawnSync('git', ['cat-file', '-e', parentTagSha], { cwd: f.root }).status).not.toBe(0);
        expect(spawnSync('git', ['cat-file', '-e', mainTagSha], { cwd: f.root }).status).not.toBe(0);
        git(f.root, 'checkout', 'main');
        const childLane = mkdtempSync(join(tmpdir(), 'sourdaw-stack-child-'));
        roots.push(childLane);
        git(f.root, 'worktree', 'add', childLane, 'agent/child');
        git(f.root, 'worktree', 'lock', '--reason', 'active:sourdaw-author', childLane);
        const port = syncParentShellPort({
            lane: childLane,
            branch: 'agent/child',
            primaryRoot: f.root,
            gitPath: 'git',
            ghPath: 'fixture-gh',
            localEnv: process.env,
            session: {
                configDir: join(f.root, 'session'),
                env: { GH_TOKEN: ['ghs', 'fixture'].join('_') },
                dispose: () => undefined,
            },
            capture: (_command, args, options) => git(options?.cwd ?? f.root, ...args),
            run: (_command, args, options) => {
                const local = args.map((arg) => (arg === GITHUB_HTTPS_REMOTE ? remote : arg));
                git(options?.cwd ?? childLane, ...local);
            },
        });

        port.fetchParent('agent/parent', remoteHead);
        expect(port.main()).toBe(remoteMain);
        expect(git(f.root, 'for-each-ref', 'refs/tags')).toBe('');
        expect(spawnSync('git', ['cat-file', '-e', parentTagSha], { cwd: f.root }).status).not.toBe(0);
        expect(spawnSync('git', ['cat-file', '-e', mainTagSha], { cwd: f.root }).status).not.toBe(0);
    });

    it('removes inherited squash changes from the final diff and preserves the old child tip', () => {
        const f = fixture();
        git(f.root, 'checkout', 'main');
        git(f.root, 'merge', '--squash', 'agent/parent');
        git(f.root, 'commit', '-m', 'feat: landed parent');
        const mergeCommit = git(f.root, 'rev-parse', 'HEAD');
        f.setParent({ ...parent, headSha: f.stack.forkHead, state: 'MERGED', mergeCommit });
        git(f.root, 'checkout', 'agent/child');
        const result = syncParentLane(f.stack, f.port);
        expect(f.port.isAncestor(f.childHead, result)).toBe(true);
        expect(f.port.isAncestor(mergeCommit, result)).toBe(true);
        expect(git(f.root, 'diff', '--name-only', 'main...HEAD')).toBe('child');
        expect(readFileSync(join(f.root, 'parent'), 'utf8')).toBe('parent\n');
    });

    it('merges a newer published parent without altering the parent branch', () => {
        const f = fixture();
        git(f.root, 'checkout', 'agent/parent');
        writeFileSync(join(f.root, 'parent'), 'updated\n');
        git(f.root, 'add', '.');
        git(f.root, 'commit', '-m', 'fix: parent');
        const next = git(f.root, 'rev-parse', 'HEAD');
        f.setParent({ ...parent, headSha: next });
        git(f.root, 'checkout', 'agent/child');
        syncParentLane(f.stack, f.port);
        expect(f.saved().parentHead).toBe(next);
        expect(git(f.root, 'rev-parse', 'agent/parent')).toBe(next);
        expect(f.port.isAncestor(f.childHead, f.port.head())).toBe(true);
    });

    it('reconciles a three-level stack bottom-up without rewriting the grandchild tip', () => {
        const f = fixture();
        git(f.root, 'checkout', '-b', 'agent/grandchild');
        writeFileSync(join(f.root, 'grandchild'), 'grandchild\n');
        git(f.root, 'add', '.');
        git(f.root, 'commit', '-m', 'feat: grandchild');
        const oldGrandchild = git(f.root, 'rev-parse', 'HEAD');
        git(f.root, 'checkout', 'main');
        git(f.root, 'merge', '--squash', 'agent/parent');
        git(f.root, 'commit', '-m', 'feat: landed parent');
        f.setParent({
            ...parent,
            headSha: f.stack.forkHead,
            state: 'MERGED',
            mergeCommit: git(f.root, 'rev-parse', 'HEAD'),
        });
        git(f.root, 'checkout', 'agent/child');
        const reconciledChild = syncParentLane(f.stack, f.port);
        git(f.root, 'checkout', 'main');
        git(f.root, 'merge', '--squash', 'agent/child');
        git(f.root, 'commit', '-m', 'feat: landed child');
        const childLanded = git(f.root, 'rev-parse', 'HEAD');
        f.setParent({
            ...parent,
            number: 13,
            branch: 'agent/child',
            headSha: reconciledChild,
            state: 'MERGED',
            mergeCommit: childLanded,
        });
        git(f.root, 'checkout', 'agent/grandchild');
        const result = syncParentLane(
            {
                version: 1,
                childBranch: 'agent/grandchild',
                parentBranch: 'agent/child',
                forkHead: f.childHead,
                parentHead: f.childHead,
                parentPullRequest: 13,
            },
            f.port
        );
        expect(f.port.isAncestor(oldGrandchild, result)).toBe(true);
        expect(f.port.isAncestor(childLanded, result)).toBe(true);
        expect(git(f.root, 'diff', '--name-only', 'main...HEAD')).toBe('grandchild');
    });

    it('leaves conflicts in only the child and resumes after explicit author resolution', () => {
        const f = fixture();
        writeFileSync(join(f.root, 'parent'), 'child edit\n');
        git(f.root, 'add', '.');
        git(f.root, 'commit', '-m', 'feat: child edit');
        git(f.root, 'checkout', 'agent/parent');
        writeFileSync(join(f.root, 'parent'), 'parent edit\n');
        git(f.root, 'add', '.');
        git(f.root, 'commit', '-m', 'fix: parent edit');
        const next = git(f.root, 'rev-parse', 'HEAD');
        f.setParent({ ...parent, headSha: next });
        git(f.root, 'checkout', 'agent/child');
        expect(() => syncParentLane(f.stack, f.port)).toThrow(/conflict.*[\s\S]*parent/);
        expect(git(f.root, 'rev-parse', 'agent/parent')).toBe(next);
        writeFileSync(join(f.root, 'parent'), 'resolved\n');
        git(f.root, 'add', '.');
        git(f.root, 'commit', '-m', 'fix: resolve parent');
        expect(syncParentLane(f.saved(), f.port)).toBe(f.port.head());
        expect(f.saved().parentHead).toBe(next);
    });
});

/**
 * `lane:sync-parent` checks its own file against the commit the launcher pinned. The CLI runs in a
 * child so the launcher binding reaches it through the environment exactly as the launcher passes it.
 */
describe('lane:sync-parent pinned-blob check', () => {
    function pinnedCheckFixture(): { root: string; commit: string } {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-sync-parent-pin-')));
        const git = (...args: string[]) =>
            execFileSync('git', args, {
                cwd: root,
                encoding: 'utf8',
                env: {
                    ...process.env,
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_AUTHOR_NAME: 'Fixture',
                    GIT_AUTHOR_EMAIL: 'fixture@example.test',
                    GIT_COMMITTER_NAME: 'Fixture',
                    GIT_COMMITTER_EMAIL: 'fixture@example.test',
                },
            }).trim();
        git('init', '-q', '-b', 'main');
        git('commit', '-q', '--allow-empty', '-m', 'chore: base without the script');
        return { root, commit: git('rev-parse', 'HEAD') };
    }

    function runPinned(root: string, originCommit: string) {
        const gitPath = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
        return spawnSync(
            process.execPath,
            [
                '--input-type=module',
                '--eval',
                `import { runSyncParentCli } from ${JSON.stringify(join(import.meta.dirname, '..', 'syncParentLane.ts'))};
                runSyncParentCli(['--lane', process.argv[1]]).then(
                    (code) => process.exit(code),
                    (error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); }
                );`,
                root,
            ],
            {
                cwd: root,
                encoding: 'utf8',
                env: {
                    PATH: process.env.PATH,
                    [TRUSTED_PRIMARY_ROOT_ENV]: root,
                    [TRUSTED_COMMON_DIR_ENV]: join(root, '.git'),
                    [TRUSTED_GIT_PATH_ENV]: gitPath,
                    [TRUSTED_GH_PATH_ENV]: '/usr/bin/false',
                    [TRUSTED_ORIGIN_COMMIT_ENV]: originCommit,
                },
            }
        );
    }

    it('refuses when the pinned commit holds no blob for the script', () => {
        const f = pinnedCheckFixture();
        try {
            const result = runPinned(f.root, f.commit);

            expect(result.status).toBe(1);
            expect(result.stderr.trim()).toBe(
                'scripts/syncParentLane.ts has no blob on origin/main; refusing to run an unverifiable copy'
            );
        } finally {
            rmSync(f.root, { recursive: true, force: true });
        }
    });

    it('refuses when the pinned commit cannot be read rather than treating it as a missing file', () => {
        const f = pinnedCheckFixture();
        try {
            const result = runPinned(f.root, 'e'.repeat(40));

            expect(result.status).toBe(1);
            expect(result.stderr).toContain('failed with exit 1');
            expect(result.stderr).not.toContain('--lane must name');
        } finally {
            rmSync(f.root, { recursive: true, force: true });
        }
    });
});
