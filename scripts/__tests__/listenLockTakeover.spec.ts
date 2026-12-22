import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireLock, LockRefusal, type HeldLock } from '../listening/runner/lockFile.ts';

type HookedCall = 'link' | 'read' | 'rename';

/** Runs right before the real `node:fs` call, so a case can act between two steps of a takeover. */
const hooks = vi.hoisted((): { before: (call: HookedCall, paths: readonly string[]) => void } => ({
    before: () => undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
    const real = await importOriginal<typeof import('node:fs')>();
    function hooked<Call extends (...values: never[]) => unknown>(call: HookedCall, operation: Call): Call {
        return new Proxy(operation, {
            apply(target, self, args) {
                hooks.before(call, args.map(String));
                return Reflect.apply(target, self, args);
            },
        });
    }
    return {
        ...real,
        linkSync: hooked('link', real.linkSync),
        readFileSync: hooked('read', real.readFileSync),
        renameSync: hooked('rename', real.renameSync),
    };
});

const DEAD_PID = 999_999;
const LOCK_NAME = '.live-capture.lock';

function lockText(pid: number, scenario: string): string {
    return `${JSON.stringify({ pid, startedAt: '2026-01-01T00:00:00.000Z', scenario })}\n`;
}

const STALE = lockText(DEAD_PID, 'killed');
const onlyThisProcessLives = (pid: number): boolean => pid === process.pid;

function claimName(staleText: string): string {
    return `${LOCK_NAME}.takeover-${createHash('sha256').update(staleText).digest('hex').slice(0, 16)}`;
}

/** Runs `action` once, right before the first call that `matches`. */
function beforeFirst(
    matches: (call: HookedCall, paths: readonly string[]) => boolean,
    action: (paths: readonly string[]) => void
): void {
    hooks.before = (call, paths) => {
        if (matches(call, paths)) {
            hooks.before = () => undefined;
            action(paths);
        }
    };
}

function refusalFrom(attempt: () => unknown): LockRefusal {
    try {
        attempt();
    } catch (error) {
        if (error instanceof LockRefusal) {
            return error;
        }
        throw error;
    }
    throw new Error('the lock was not refused');
}

describe('taking over a stale live-capture lock (#8669)', () => {
    let folder = '';
    let lock = '';
    let claim = '';

    beforeEach(() => {
        hooks.before = () => undefined;
        folder = mkdtempSync(join(tmpdir(), 'listen-lock-takeover-'));
        lock = join(folder, LOCK_NAME);
        claim = join(folder, claimName(STALE));
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        hooks.before = () => undefined;
        vi.restoreAllMocks();
        rmSync(folder, { recursive: true, force: true });
    });

    const files = (): string[] => readdirSync(folder).sort();
    const scenarioOnLock = (): unknown => JSON.parse(readFileSync(lock, 'utf8')).scenario;

    /** The stale lock is read and probed before the claim exists, so these land before it. */
    it.each<[string, (takeOverAsB: () => void) => (pid: number) => boolean]>([
        [
            'inside its liveness probe',
            (takeOverAsB) => {
                let probed = false;
                return (pid) => {
                    if (!probed) {
                        probed = true;
                        takeOverAsB();
                    }
                    return onlyThisProcessLives(pid);
                };
            },
        ],
        [
            'just before its claim is created',
            (takeOverAsB) => {
                beforeFirst((call, [, target]) => call === 'link' && target === claim, takeOverAsB);
                return onlyThisProcessLives;
            },
        ],
    ])('refuses the contender when another takeover completes %s', (_moment, interleave) => {
        writeFileSync(lock, STALE);
        const winners: HeldLock[] = [];
        const isAliveForC = interleave(() => {
            winners.push(acquireLock(lock, 'B', onlyThisProcessLives));
        });

        const refusal = refusalFrom(() => acquireLock(lock, 'C', isAliveForC));

        expect(refusal.kind).toBe('live');
        expect(refusal.message).toContain('took over');
        expect(winners).toHaveLength(1);
        expect(scenarioOnLock()).toBe('B');
        expect(files()).toEqual([LOCK_NAME]);
    });

    it.each<[string, (act: () => void) => void]>([
        [
            'before it re-reads the lock',
            (act) => {
                beforeFirst((call, [path]) => call === 'read' && path === lock && existsSync(claim), act);
            },
        ],
        [
            'before it renames the claim',
            (act) => {
                beforeFirst((call, [from]) => call === 'rename' && from === claim, act);
            },
        ],
    ])('refuses a second contender while the claim holder is %s', (_moment, interleave) => {
        writeFileSync(lock, STALE);
        const refusals: LockRefusal[] = [];
        const during: string[][] = [];
        interleave(() => {
            refusals.push(refusalFrom(() => acquireLock(lock, 'B', onlyThisProcessLives)));
            during.push(files());
        });

        const held = acquireLock(lock, 'C', onlyThisProcessLives);

        expect(refusals.map((refusal) => refusal.kind)).toEqual(['live']);
        expect(during).toEqual([[LOCK_NAME, claimName(STALE)]]);
        expect(held.tookOverStale?.scenario).toBe('killed');
        expect(scenarioOnLock()).toBe('C');
        expect(files()).toEqual([LOCK_NAME]);
    });

    it('leaves a lock that changed under the claim, and removes the claim', () => {
        writeFileSync(lock, STALE);
        const other = lockText(process.pid, 'other');
        beforeFirst(
            (call, [path]) => call === 'read' && path === lock && existsSync(claim),
            () => {
                writeFileSync(lock, other);
            }
        );

        const refusal = refusalFrom(() => acquireLock(lock, 'C', onlyThisProcessLives));

        expect(refusal.kind).toBe('live');
        expect(refusal.message).toBe(`Another process took over ${lock} first; run again after it ends.`);
        expect(readFileSync(lock, 'utf8')).toBe(other);
        expect(files()).toEqual([LOCK_NAME]);
    });

    it('creates no lock when the stale one disappears under the claim', () => {
        writeFileSync(lock, STALE);
        beforeFirst(
            (call, [path]) => call === 'read' && path === lock && existsSync(claim),
            () => {
                unlinkSync(lock);
            }
        );

        const refusal = refusalFrom(() => acquireLock(lock, 'C', onlyThisProcessLives));

        expect(refusal.kind).toBe('live');
        expect(refusal.message).toBe(`${lock} was released while it was being checked; run again.`);
        expect(files()).toEqual([]);
    });

    it('removes its claim and reports the error when the rename fails', () => {
        writeFileSync(lock, STALE);
        beforeFirst(
            (call) => call === 'rename',
            () => {
                throw new Error('EIO');
            }
        );

        expect(() => acquireLock(lock, 'C', onlyThisProcessLives)).toThrow('EIO');

        expect(readFileSync(lock, 'utf8')).toBe(STALE);
        expect(files()).toEqual([LOCK_NAME]);
    });

    it.each<[string, string, () => string]>([
        [
            'a dead process',
            lockText(DEAD_PID, 'interrupted'),
            () =>
                `A takeover of the stale lock ${lock} was interrupted by pid ${DEAD_PID}, which is gone. Remove ${claim} by hand once that process is gone, then run again.`,
        ],
        [
            'an invalid claim',
            'garbage',
            () =>
                `A takeover of the stale lock ${lock} was interrupted. Check that no listening run is alive, then remove ${claim} by hand and run again.`,
        ],
    ])('refuses as stale after a takeover interrupted by %s', (_name, claimText, message) => {
        writeFileSync(lock, STALE);
        writeFileSync(claim, claimText);

        const refusal = refusalFrom(() => acquireLock(lock, 'C', onlyThisProcessLives));

        expect(refusal.kind).toBe('stale');
        expect(refusal.message).toBe(message());
        expect(readFileSync(lock, 'utf8')).toBe(STALE);
        expect(readFileSync(claim, 'utf8')).toBe(claimText);
        expect(files()).toEqual([LOCK_NAME, claimName(STALE)]);
    });

    it('refuses as live while the claim holder is alive, leaving both files', () => {
        const claimText = lockText(process.pid, 'taking over');
        writeFileSync(lock, STALE);
        writeFileSync(claim, claimText);

        const refusal = refusalFrom(() => acquireLock(lock, 'C', onlyThisProcessLives));

        expect(refusal.kind).toBe('live');
        expect(refusal.message).toBe(
            `Another process (pid ${process.pid}) appears to be taking over the stale lock ${lock}; run again after it ends. If pid ${process.pid} is not a listening run (\`ps -p ${process.pid} -o command\`), remove ${claim} by hand and run again.`
        );
        expect(readFileSync(lock, 'utf8')).toBe(STALE);
        expect(readFileSync(claim, 'utf8')).toBe(claimText);
        expect(files()).toEqual([LOCK_NAME, claimName(STALE)]);
    });

    it('refuses as live when the claim is gone by the time it is read', () => {
        writeFileSync(lock, STALE);
        writeFileSync(claim, lockText(DEAD_PID, 'finishing'));
        beforeFirst(
            (call, [path]) => call === 'read' && path === claim,
            () => {
                unlinkSync(claim);
            }
        );

        const refusal = refusalFrom(() => acquireLock(lock, 'C', onlyThisProcessLives));

        expect(refusal.kind).toBe('live');
        expect(refusal.message).toBe(`Another process is taking over the stale lock ${lock}; run again after it ends.`);
        expect(readFileSync(lock, 'utf8')).toBe(STALE);
        expect(files()).toEqual([LOCK_NAME]);
    });

    it('refuses as live when the lock is released between the failed create and the read', () => {
        writeFileSync(lock, lockText(process.pid, 'finishing'));
        beforeFirst(
            (call, [path]) => call === 'read' && path === lock,
            () => {
                unlinkSync(lock);
            }
        );

        const refusal = refusalFrom(() => acquireLock(lock, 'C', onlyThisProcessLives));

        expect(refusal.kind).toBe('live');
        expect(refusal.message).toBe(`${lock} was released while it was being checked; run again.`);
        expect(files()).toEqual([]);
    });

    it('acquires a free lock and releases it', () => {
        const held = acquireLock(lock, 'fresh', onlyThisProcessLives);

        expect(held.tookOverStale).toBeNull();
        expect(JSON.parse(readFileSync(lock, 'utf8'))).toMatchObject({ pid: process.pid, scenario: 'fresh' });
        expect(files()).toEqual([LOCK_NAME]);

        held.release();

        expect(files()).toEqual([]);
    });

    it('takes over an uncontended stale lock and reports the old holder', () => {
        writeFileSync(lock, STALE);

        const held = acquireLock(lock, 'next', onlyThisProcessLives);

        expect(held.tookOverStale).toEqual(JSON.parse(STALE));
        expect(scenarioOnLock()).toBe('next');
        expect(files()).toEqual([LOCK_NAME]);
        expect(console.error).toHaveBeenCalledWith(
            expect.stringContaining(`Stale live-capture lock from pid ${DEAD_PID}`)
        );
    });

    /** The claim is renamed over the lock, so the final lock holds what either target first showed. */
    it.each<[string, string | null, () => string]>([
        ['lock', null, () => lock],
        ['claim', STALE, () => claim],
    ])('makes the %s visible only with its whole content', (_name, before, visible) => {
        if (before !== null) {
            writeFileSync(lock, before);
        }
        const atLink: { targetExisted: boolean; content: string }[] = [];
        beforeFirst(
            (call, [, target]) => call === 'link' && target === visible(),
            ([source = '']) => {
                atLink.push({ targetExisted: existsSync(visible()), content: readFileSync(source, 'utf8') });
            }
        );

        acquireLock(lock, 'whole', onlyThisProcessLives);

        expect(atLink).toEqual([{ targetExisted: false, content: readFileSync(lock, 'utf8') }]);
        expect(files()).toEqual([LOCK_NAME]);
    });

    it.each<[string, 'live' | 'invalid', string]>([
        ['live', 'live', lockText(process.pid, 'running')],
        ['unparseable', 'invalid', 'garbage'],
        ['wrongly shaped', 'invalid', '{"pid":-1}\n'],
    ])('refuses a %s lock and leaves it byte-identical', (_name, kind, text) => {
        writeFileSync(lock, text);

        expect(refusalFrom(() => acquireLock(lock, 'C', onlyThisProcessLives)).kind).toBe(kind);

        expect(readFileSync(lock, 'utf8')).toBe(text);
        expect(files()).toEqual([LOCK_NAME]);
    });
});
