import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { main, runGuardedCommand } from '../resourceGuard.ts';
import { createGuardStorage } from '../resourceGuardStorage.ts';

const GIB = 1024 ** 3;
const secretPath = '/private/example-secret-path';
const secretToken = 'example-private-token';

type Scenario = 'reservation' | 'storage' | 'unknown' | 'healthy';

async function exercise(scenario: Scenario): Promise<void> {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'guard-identity-publication-'));
    const admissionRoot = join(root, 'admission');
    const storageRoot = join(root, 'storage');
    mkdirSync(admissionRoot);
    const errors: string[] = [];
    let storagePath: string | undefined;
    let treeStopped = false;
    let releaseCalled = false;

    try {
        const code = await main(
            [
                '--profile',
                'focused',
                '--',
                process.execPath,
                '-e',
                scenario === 'healthy' ? 'process.exit(0)' : 'setTimeout(() => {}, 1000)',
            ],
            {
                cwd: root,
                detectLane: () => undefined,
                assertModulesPreflight: () => {},
                log: () => {},
                error: (message) => errors.push(message),
                runCommand: (input) =>
                    runGuardedCommand({
                        ...input,
                        admissionRoot,
                        storageRoot,
                        availableMemoryBytes: 32 * GIB,
                        memoryReserveBytes: GIB,
                        diskSampler: () => 50 * GIB,
                        storageHost: { localReleaseAllowed: () => scenario !== 'storage' },
                        storageFactory: (options) => {
                            const storage = createGuardStorage(options);
                            storagePath = storage.payloadPath();
                            if (scenario === 'reservation') {
                                const reservations = join(admissionRoot, 'sourdaw-validation.reservations');
                                const files = readdirSync(reservations);
                                expect(files).toHaveLength(1);
                                const reservation = files[0];
                                if (reservation === undefined) {
                                    throw new Error('expected one disposable reservation');
                                }
                                rmSync(join(reservations, reservation));
                            }
                            return {
                                ...storage,
                                recordProcesses: (child, tracked) => {
                                    if (scenario === 'storage' || scenario === 'unknown') {
                                        const failure: NodeJS.ErrnoException = new Error(
                                            `${secretPath} ${secretToken}`
                                        );
                                        failure.code = scenario === 'storage' ? 'EACCES' : 'PRIVATE_TOKEN';
                                        throw failure;
                                    }
                                    storage.recordProcesses(child, tracked);
                                },
                                release: (stopped) => {
                                    releaseCalled = true;
                                    treeStopped = stopped;
                                    return storage.release(stopped);
                                },
                            };
                        },
                    }),
            }
        );

        expect(releaseCalled, `CLI exit ${code}; error count ${errors.length}`).toBe(true);
        expect(treeStopped).toBe(true);
        if (storagePath === undefined) {
            throw new Error('storage was not created');
        }
        expect(existsSync(storagePath)).toBe(scenario === 'storage');
        if (scenario === 'healthy') {
            expect(code).toBe(0);
            expect(errors).toEqual([]);
            return;
        }

        expect(code).toBe(1);
        const target = scenario === 'reservation' ? 'capacity reservation' : 'guard storage';
        let errno = 'unknown';
        if (scenario === 'reservation') {
            errno = 'ENOENT';
        } else if (scenario === 'storage') {
            errno = 'EACCES';
        }
        const suffix =
            scenario === 'storage' ? '; guard storage retained: ownership or process-tree exit unproved' : '';
        expect(errors).toEqual([`validation process identity could not be published (${target}, ${errno})${suffix}`]);
        expect(errors.join('\n')).not.toContain(secretPath);
        expect(errors.join('\n')).not.toContain(secretToken);
        expect(errors.join('\n')).not.toContain('PRIVATE_TOKEN');
    } finally {
        if (releaseCalled && treeStopped) {
            rmSync(root, { recursive: true, force: true });
        }
    }
}

describe('resource guard identity publication diagnostics', () => {
    it.each(['reservation', 'storage', 'unknown', 'healthy'] as const)(
        'reports the %s outcome through the CLI',
        async (scenario) => {
            await exercise(scenario);
        },
        20_000
    );
});
