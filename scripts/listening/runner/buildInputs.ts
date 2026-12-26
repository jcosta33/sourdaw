import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { HarnessError } from './harnessError';

export type BuildInput = { name: string; path: string; mtime: string };

/** The `desktop:build` steps minus packaging, in order. The runner never builds. */
export const BUILD_COMMANDS = [
    'pnpm guard --profile focused --show-output -- pnpm exec install-electron',
    'pnpm guard --profile focused --show-output -- pnpm exec vite build --sourcemap false',
    'pnpm guard --profile focused --show-output -- pnpm exec tsc -p electron/tsconfig.build.json',
    'pnpm guard --profile focused --show-output -- node scripts/buildElectronPreload.ts',
    'pnpm guard --profile focused --show-output -- node scripts/buildNativeAddon.ts',
] as const;

/** The checkout that holds this script: the lane whose build the runner launches. */
export function laneRoot(): string {
    return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
}

const INPUTS: readonly { name: string; relative: string }[] = [
    { name: 'renderer bundle', relative: 'dist/index.html' },
    { name: 'electron main', relative: 'electron/out/main.js' },
    { name: 'electron preload', relative: 'electron/out/preload.cjs' },
    { name: 'native addon', relative: 'crates/sourdaw-native/sourdaw-native.node' },
];

/** Checks every build output exists and records its mtime, or refuses naming the build commands. */
export function collectBuildInputs(lane: string): BuildInput[] {
    const missing = INPUTS.filter((input) => !existsSync(join(lane, input.relative)));
    if (missing.length > 0) {
        throw new HarnessError(
            `Missing build output: ${missing.map((input) => input.relative).join(', ')}. Build it in ${lane} with:\n${BUILD_COMMANDS.map((command) => `  ${command}`).join('\n')}`
        );
    }
    return INPUTS.map((input) => {
        const path = join(lane, input.relative);
        return { name: input.name, path, mtime: statSync(path).mtime.toISOString() };
    });
}
