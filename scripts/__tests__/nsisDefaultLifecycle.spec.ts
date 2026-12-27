import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';

import {
    admitDefaultLifecycle,
    OBSERVE,
    parseObservation,
    runOwnedLifecycle,
    validateRegistration,
} from '../nsisDefaultLifecycle.ts';

const env = {
    GITHUB_ACTIONS: 'true',
    RUNNER_OS: 'Windows',
    RUNNER_ARCH: 'X64',
    RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_JOB: 'packages',
    SOURDAW_NSIS_DEFAULT_LIFECYCLE: 'hosted-package-smoke',
    GITHUB_WORKFLOW_REF: 'jcosta33/sourdaw/.github/workflows/desktop-package-smoke.yml@refs/heads/main',
    SOURDAW_PACKAGE_HEAD: 'a'.repeat(40),
};
const root = 'C:\\Users\\runneradmin\\AppData\\Local\\Programs\\Sourdaw';
function observation(installed: boolean) {
    return {
        programs: 'C:\\Users\\runneradmin\\AppData\\Local\\Programs',
        unsafe: false,
        entries: ['CurrentUser', 'LocalMachine'].flatMap((hive) =>
            ['Registry64', 'Registry32'].flatMap((view) =>
                ['install', 'uninstall'].map((kind) => ({
                    hive,
                    view,
                    kind,
                    exists: installed && hive === 'CurrentUser',
                    location: root,
                    display: 'Sourdaw 1.2.3',
                    quiet: `"${root}\\Uninstall Sourdaw.exe" /currentuser /S`,
                }))
            )
        ),
    };
}

describe('default NSIS lifecycle admission', () => {
    it('uses the fixed registry GUID in the read-only probe', () => {
        expect(OBSERVE).toContain("$guid = 'cb2ec773-9238-5261-b518-4ba3b6543c76'");
        expect(OBSERVE).toContain("'Software\\' + $guid");
    });
    it('accepts only the designated hosted Windows package job', () => {
        expect(() => admitDefaultLifecycle('win32', 'x64', env)).not.toThrow();
        expect(() => admitDefaultLifecycle('darwin', 'x64', env)).toThrow();
        expect(() => admitDefaultLifecycle('win32', 'arm64', env)).toThrow();
        for (const key of Object.keys(env)) {
            expect(() => admitDefaultLifecycle('win32', 'x64', { ...env, [key]: 'wrong' })).toThrow();
        }
    });
    it('rejects malformed or foreign PowerShell observations', () => {
        const good = observation(false);
        expect(parseObservation(good).entries).toHaveLength(8);
        expect(() => parseObservation({ ...good, unsafe: undefined })).toThrow();
        expect(() => parseObservation({ ...good, programs: null })).toThrow();
        for (const field of ['hive', 'view', 'kind', 'exists']) {
            const entries = good.entries.map((entry, index) =>
                index === 0 ? { ...entry, [field]: 'foreign' } : entry
            );
            expect(() => parseObservation({ ...good, entries })).toThrow();
        }
        expect(() => parseObservation({ ...good, entries: null })).toThrow();
    });
    it('rejects preexisting or ambiguous registrations and foreign uninstall commands', () => {
        expect(() => validateRegistration(observation(false), root, false)).not.toThrow();
        expect(() => validateRegistration(observation(true), root, false)).toThrow();
        expect(() => validateRegistration(observation(true), root, true)).not.toThrow();
        const foreign = observation(true);
        foreign.entries[1]!.quiet = 'C:\\foreign.exe /S';
        expect(() => validateRegistration(foreign, root, true)).toThrow();
        const machine = observation(true);
        machine.entries[4]!.exists = true;
        expect(() => validateRegistration(machine, root, true)).toThrow();
        const split = observation(true);
        split.entries[0]!.exists = false;
        split.entries[3]!.exists = false;
        expect(() => validateRegistration(split, root, true)).toThrow();
        const missing = observation(true);
        missing.entries = missing.entries.filter((entry) => entry.kind !== 'install' || entry.hive !== 'CurrentUser');
        expect(() => validateRegistration(missing, root, true)).toThrow();
    });
});

describe('default NSIS lifecycle evidence', () => {
    it('dispatches the dedicated lifecycle from the hosted workflow', () => {
        const workflow = parseDocument(readFileSync('.github/workflows/desktop-package-smoke.yml', 'utf8')).toJS();
        const step = workflow.jobs.packages.steps.find(
            (entry: { name?: string }) => entry.name === 'Verify default Windows NSIS install and uninstall'
        );
        expect(step.run).toContain("import { runDefaultNsisSmoke } from './scripts/nsisDefaultLifecycle.ts';");
        expect(step.run).toContain('await runDefaultNsisSmoke(process.argv[2], {');
        expect(step.run).toContain("install: (candidate) => run(candidate, ['/S'])");
        expect(step.run).toContain("uninstall: (uninstaller) => run(uninstaller, ['/currentuser', '/S'])");
    });

    it('loads the actual workflow stdin entry and refuses an ineligible host before effects', () => {
        const workflow = parseDocument(readFileSync('.github/workflows/desktop-package-smoke.yml', 'utf8')).toJS();
        const step = workflow.jobs.packages.steps.find(
            (entry: { name?: string }) => entry.name === 'Verify default Windows NSIS install and uninstall'
        );
        const match = /^node --input-type=module - .* <<'NODE'\n([\s\S]*)\nNODE\s*$/u.exec(step.run);
        expect(match).not.toBeNull();
        const result = spawnSync(process.execPath, ['--input-type=module', '-', 'unused'], {
            input: match?.[1],
            encoding: 'utf8',
            env: { ...process.env, GITHUB_ACTIONS: 'false' },
            timeout: 15_000,
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('admitDefaultLifecycle');
        expect(result.stderr).not.toContain('ENOENT');
    });

    it('requires launch between owned install and removal and rejects leftovers', async () => {
        const events: string[] = [];
        let installed = false;
        let leaveFiles = false;
        let leaveRegistration = false;
        let uninstalled = false;
        let now = 0;
        const probes = {
            observe: () => ({ ...observation(installed || (uninstalled && leaveRegistration)), unsafe: false }),
            exists: async () => installed || (uninstalled && leaveFiles),
            regular: async () => {
                events.push('regular');
            },
            now: () => now,
            delay: async () => {
                now += 31_000;
            },
        };
        const effects = {
            install: () => {
                events.push('install');
                installed = true;
                uninstalled = false;
            },
            uninstall: () => {
                events.push('uninstall');
                installed = false;
                uninstalled = true;
            },
        };
        const launch = async () => {
            events.push('launch');
            return true as const;
        };
        await expect(
            runOwnedLifecycle('candidate', root, observation(false), launch, effects, probes)
        ).resolves.toEqual({ launchAndQuit: true, removal: true });
        expect(events).toEqual(['install', 'regular', 'regular', 'launch', 'regular', 'uninstall']);
        events.length = 0;
        await expect(
            runOwnedLifecycle('candidate', root, observation(false), vi.fn<() => Promise<true>>(), effects, probes)
        ).rejects.toThrow('packed launch');
        expect(events).not.toContain('uninstall');
        installed = false;
        uninstalled = false;
        leaveFiles = true;
        await expect(runOwnedLifecycle('candidate', root, observation(false), launch, effects, probes)).rejects.toThrow(
            'did not remove'
        );
        leaveFiles = false;
        leaveRegistration = true;
        uninstalled = false;
        await expect(runOwnedLifecycle('candidate', root, observation(false), launch, effects, probes)).rejects.toThrow(
            'did not remove'
        );
    });

    it('refuses a preexisting registration or occupied root before installation', async () => {
        const effects = { install: vi.fn(), uninstall: vi.fn() };
        const probes = {
            observe: () => observation(false),
            exists: vi.fn().mockResolvedValue(false),
            regular: async () => {},
            now: () => 0,
            delay: async () => {},
        };
        const launch = async () => true as const;
        await expect(runOwnedLifecycle('candidate', root, observation(true), launch, effects, probes)).rejects.toThrow(
            'unexpected existing NSIS registration'
        );
        expect(effects.install).not.toHaveBeenCalled();
        probes.exists.mockResolvedValue(true);
        await expect(runOwnedLifecycle('candidate', root, observation(false), launch, effects, probes)).rejects.toThrow(
            'default install root already exists'
        );
        expect(effects.install).not.toHaveBeenCalled();
    });
});
