import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

const root = process.cwd();
const wrapper = join(root, 'scripts/runVitestZeroTestGuard.ts');
const guardSupportDir = join(root, 'src/__tests__');
const childTimeout = 60_000;

it(
    'installs the provider host guard in the shared test setup',
    () => {
        const temporary = mkdtempSync(join(tmpdir(), 'sourdaw-provider-host-'));
        try {
            const config = join(temporary, 'vitest.config.mjs');
            const configuration = {
                root,
                resolve: { alias: { '#': join(root, 'src') } },
                test: {
                    environment: 'jsdom',
                    globals: true,
                    include: [join(guardSupportDir, 'providerHostGuard.fixture.ts')],
                    setupFiles: [join(guardSupportDir, 'providerHostTransports.ts'), join(root, 'src/setupTests.ts')],
                    sequence: { setupFiles: 'list' },
                    maxWorkers: 1,
                },
            };
            writeFileSync(config, `export default ${JSON.stringify(configuration)};\n`);
            const result = spawnSync(process.execPath, [wrapper, '--config', config], {
                cwd: root,
                encoding: 'utf8',
                timeout: childTimeout,
            });

            expect(result.error).toBeUndefined();
            expect(result.status, result.stdout + result.stderr).toBe(0);
        } finally {
            rmSync(temporary, { recursive: true, force: true });
        }
    },
    childTimeout + 10_000
);
