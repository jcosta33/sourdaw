import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const wrapper = fileURLToPath(new URL('../../scripts/runVitestZeroTestGuard.ts', import.meta.url));
const config = fileURLToPath(new URL('./fixtures/providerHostGuard.config.mjs', import.meta.url));
const childTimeout = 60_000;

it(
    'installs the provider host guard in the shared test setup',
    () => {
        const result = spawnSync(process.execPath, [wrapper, '--config', config], {
            cwd: root,
            encoding: 'utf8',
            timeout: childTimeout,
        });

        expect(result.error).toBeUndefined();
        expect(result.status, result.stdout + result.stderr).toBe(0);
    },
    childTimeout + 10_000
);
