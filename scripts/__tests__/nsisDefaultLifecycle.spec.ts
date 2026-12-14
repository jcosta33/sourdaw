import { describe, expect, it } from 'vitest';

import { admitDefaultLifecycle, OBSERVE, validateRegistration } from '../nsisDefaultLifecycle.ts';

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
