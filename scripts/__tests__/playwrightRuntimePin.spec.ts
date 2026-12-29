import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

type NightlyStep = { name?: string; run?: unknown };
type NightlyJob = { container?: { image?: unknown }; steps?: NightlyStep[] };
type NightlyWorkflow = { jobs?: Record<string, NightlyJob> };

function nightlyE2eJob(): NightlyJob {
    const workflow = parse(
        readFileSync(join(repositoryRoot, '.github/workflows/nightly.yml'), 'utf8')
    ) as NightlyWorkflow;
    const job = workflow.jobs?.e2e;
    if (job === undefined) {
        throw new Error('nightly.yml must define an e2e job');
    }
    return job;
}

type ResolvedPlaywrightVersions = { runner: string; runtime: string };

function resolvedPlaywrightVersions(): ResolvedPlaywrightVersions {
    const require = createRequire(import.meta.url);
    const readVersion = (packageName: string): string => {
        const packagePath = require.resolve(`${packageName}/package.json`);
        const packageData: unknown = JSON.parse(readFileSync(packagePath, 'utf8'));
        if (
            typeof packageData !== 'object' ||
            packageData === null ||
            !('version' in packageData) ||
            typeof packageData.version !== 'string'
        ) {
            throw new Error(`Resolved ${packageName} package has no version`);
        }
        return packageData.version;
    };
    return {
        runner: readVersion('@playwright/test'),
        runtime: readVersion('playwright'),
    };
}

describe('nightly Playwright runtime pin', () => {
    it('resolves the E2E runner and Playwright runtime to one version', () => {
        const { runner, runtime } = resolvedPlaywrightVersions();
        expect(runner).toBe(runtime);
    });

    it('pins the E2E container image to the resolved Playwright version and a digest', () => {
        const image = nightlyE2eJob().container?.image;
        const match = /^mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-noble@sha256:[0-9a-f]{64}$/.exec(
            String(image)
        );
        expect(match?.[1]).toBe(resolvedPlaywrightVersions().runtime);
    });

    it('passes the resolved Playwright version to the preinstalled runtime verifier', () => {
        const steps = nightlyE2eJob().steps ?? [];
        const runtimeCommands = steps
            .map((step) => step.run)
            .filter((run): run is string => typeof run === 'string' && run.includes('verifyPlaywrightRuntime.ts'));
        expect(runtimeCommands).toEqual([
            `node scripts/verifyPlaywrightRuntime.ts ${resolvedPlaywrightVersions().runtime}`,
        ]);
    });
});
