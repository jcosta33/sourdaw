import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { BUILD_COMMANDS, collectBuildInputs } from '../listening/runner/buildInputs.ts';
import { HarnessError } from '../listening/runner/harnessError.ts';
import { profiles } from '../resourceGuardBudgets.ts';

const EXPECTED_INPUTS = [
    { name: 'renderer bundle', relative: 'dist/index.html' },
    { name: 'electron main', relative: 'electron/out/main.js' },
    { name: 'electron preload', relative: 'electron/out/preload.cjs' },
    { name: 'native addon', relative: 'crates/sourdaw-native/sourdaw-native.node' },
] as const;

const BROAD_NATIVE_ADDON_COMMAND = 'pnpm guard --profile broad --show-output -- node scripts/buildNativeAddon.ts';

const EXPECTED_BUILD_COMMANDS = [
    'pnpm guard --profile focused --show-output -- pnpm exec install-electron',
    'pnpm guard --profile focused --show-output -- pnpm exec vite build --sourcemap false',
    'pnpm guard --profile focused --show-output -- pnpm exec tsc -p electron/tsconfig.build.json',
    'pnpm guard --profile focused --show-output -- node scripts/buildElectronPreload.ts',
    BROAD_NATIVE_ADDON_COMMAND,
] as const;

function writeLaneOutputs(lane: string, skip?: readonly string[]): void {
    const skipped = new Set(skip);
    for (const input of EXPECTED_INPUTS) {
        if (skipped.has(input.relative)) {
            continue;
        }
        const target = join(lane, input.relative);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, 'fixture');
    }
}

describe('listening build inputs', () => {
    const tempDirs: string[] = [];

    function createTempLane(): string {
        const dir = mkdtempSync(join(tmpdir(), 'sourdaw-listen-build-inputs-'));
        tempDirs.push(dir);
        return dir;
    }

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir !== undefined) {
                rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    it('runs the first four steps under focused and builds the native addon under broad', () => {
        expect(BUILD_COMMANDS).toEqual(EXPECTED_BUILD_COMMANDS);
        expect(profiles.broad.timeoutMs).toBeGreaterThan(profiles.focused.timeoutMs);
    });

    it('throws HarnessError naming missing outputs and every build command including broad native addon', () => {
        const lane = createTempLane();
        writeLaneOutputs(lane, ['crates/sourdaw-native/sourdaw-native.node']);

        let caught: unknown;
        try {
            collectBuildInputs(lane);
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(HarnessError);
        const message = caught instanceof Error ? caught.message : String(caught);
        expect(message).toContain('crates/sourdaw-native/sourdaw-native.node');
        for (const command of BUILD_COMMANDS) {
            expect(message).toContain(command);
        }
        expect(message).toContain(BROAD_NATIVE_ADDON_COMMAND);
    });

    it('returns all four BuildInput entries with resolved paths and ISO mtimes when present', () => {
        const lane = createTempLane();
        writeLaneOutputs(lane);

        const inputs = collectBuildInputs(lane);

        expect(inputs).toHaveLength(EXPECTED_INPUTS.length);
        for (const [index, expected] of EXPECTED_INPUTS.entries()) {
            const entry = inputs[index];
            expect(entry).toBeDefined();
            expect(entry?.name).toBe(expected.name);
            expect(entry?.path).toBe(join(lane, expected.relative));
            expect(entry?.mtime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
            expect(Number.isNaN(Date.parse(entry?.mtime ?? ''))).toBe(false);
        }
    });
});
