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
    const evidence: { treeStopped: boolean; releaseCalled: boolean } = { treeStopped: false, releaseCalled: false };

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
                                const reservation = files[0];
                                if (files.length !== 1 || reservation === undefined) {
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
                                    evidence.releaseCalled = true;
                                    evidence.treeStopped = stopped;
                                    return storage.release(stopped);
                                },
                            };
                        },
                    }),
            }
        );

        expect(evidence.releaseCalled, `CLI exit ${code}; error count ${errors.length}`).toBe(true);
        expect(evidence.treeStopped).toBe(true);
        if (storagePath === undefined) {
            throw new Error('storage was not created');
        }
        expect(existsSync(storagePath)).toBe(scenario === 'storage');
        const expected: Record<Scenario, { code: number; errors: string[] }> = {
            reservation: {
                code: 1,
                errors: ['validation process identity could not be published (capacity reservation, ENOENT)'],
            },
            storage: {
                code: 1,
                errors: [
                    'validation process identity could not be published (guard storage, EACCES); guard storage retained: ownership or process-tree exit unproved',
                ],
            },
            unknown: {
                code: 1,
                errors: ['validation process identity could not be published (guard storage, unknown)'],
            },
            healthy: { code: 0, errors: [] },
        };
        expect(code).toBe(expected[scenario].code);
        expect(errors).toEqual(expected[scenario].errors);
        expect(errors.join('\n')).not.toContain(secretPath);
        expect(errors.join('\n')).not.toContain(secretToken);
        expect(errors.join('\n')).not.toContain('PRIVATE_TOKEN');
    } finally {
        if (evidence.releaseCalled && evidence.treeStopped) {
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
