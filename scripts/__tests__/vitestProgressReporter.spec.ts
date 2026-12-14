import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { VITEST_PROGRESS_ENV } from '../vitestProgressDiagnostics.ts';
import VitestProgressReporter from '../vitestProgressReporter.ts';

import type { TestModule } from 'vitest/node';

let journal: string;

beforeEach(() => {
    journal = mkdtempSync(join(tmpdir(), 'sourdaw-reporter-'));
    vi.stubEnv(VITEST_PROGRESS_ENV, journal);
});

afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(journal, { recursive: true, force: true });
});

function moduleStub(moduleId: string): TestModule {
    return { moduleId, state: () => 'passed' } as unknown as TestModule;
}

function modulesInFlight(): string[] {
    const record: { modules: string[] } = JSON.parse(readFileSync(join(journal, 'modules-in-flight.json'), 'utf8'));
    return record.modules;
}

it('journals only the modules queued and not yet ended', () => {
    const reporter = new VitestProgressReporter();
    reporter.onTestRunStart();

    reporter.onTestModuleQueued(moduleStub('/repo/a.spec.ts'));
    reporter.onTestModuleQueued(moduleStub('/repo/b.spec.ts'));
    expect(modulesInFlight()).toEqual(['/repo/a.spec.ts', '/repo/b.spec.ts']);

    reporter.onTestModuleEnd(moduleStub('/repo/a.spec.ts'));
    expect(modulesInFlight()).toEqual(['/repo/b.spec.ts']);
});

it('journals module-ended with timestamp and run-end with remaining in-flight count', () => {
    const reporter = new VitestProgressReporter();
    reporter.onTestRunStart();
    reporter.onTestModuleQueued(moduleStub('/repo/a.spec.ts'));
    reporter.onTestModuleQueued(moduleStub('/repo/b.spec.ts'));

    reporter.onTestModuleEnd(moduleStub('/repo/a.spec.ts'));
    const ended: { event: string; detail: string; recordedAt: string } = JSON.parse(
        readFileSync(join(journal, 'module-ended.json'), 'utf8')
    );
    expect(ended).toMatchObject({
        event: 'module-ended',
        detail: '/repo/a.spec.ts',
    });
    expect(Date.parse(ended.recordedAt)).not.toBeNaN();

    reporter.onTestRunEnd();
    const runEnd: { event: string; detail: string; recordedAt: string } = JSON.parse(
        readFileSync(join(journal, 'run-end.json'), 'utf8')
    );
    expect(runEnd).toMatchObject({
        event: 'run-end',
        detail: 'remaining=1',
    });
    expect(Date.parse(runEnd.recordedAt)).not.toBeNaN();
});
