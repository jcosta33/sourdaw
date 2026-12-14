import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closureDrift, readLiveClosures, type ClosureIo, type GateRunIo } from '../agent-campaign/evidenceClosure';
import {
    EVIDENCE_CAPABILITY_INVENTORY_PATH,
    EVIDENCE_MANIFEST_PATH,
    EVIDENCE_RECORDS_DIRECTORY,
    buildEvidenceManifest,
    evaluateRelease,
    main,
    parseEvidenceRecord,
    type EvidenceManifest,
    type EvidenceRecord,
    type EvidenceSuite,
    type ReleaseState,
} from '../agent-campaign/run-evidence-gate';

const SPEC = 'src/__tests__/subject.spec.ts';
const SUBJECT = 'src/subject.ts';
const TYPE_ONLY_SUBJECT = 'src/shape.ts';
const UNRELATED = 'src/unrelated.ts';
const SETUP_HELPER = 'src/setupHelper.ts';
const DEPENDENCY_SOURCE = 'crates/dep-crate/src/lib.rs';
const ENGINE_SOURCE = 'crates/daw-engine/src/lib.rs';
const CRATES = ['root-crate', 'dep-crate', 'dev-only', 'daw-engine'];
const HEAD = 'd'.repeat(40);

const SUITE: EvidenceSuite = {
    id: 'AC-SYNTHETIC',
    task: 'TASK-SYNTHETIC',
    kind: 'unit+rust',
    command: `pnpm test:run ${SPEC} && cargo test -p root-crate filter`,
    fixtures: [
        { path: SPEC, digest: 'a'.repeat(64) },
        { path: 'crates/root-crate/src', digest: 'b'.repeat(64) },
    ],
};

/** AC-060 declares `electron/channels.ts` in `EVIDENCE_SUITE_CLOSURE_READS`; only the id matters here. */
const DECLARED_READ_SUITE: EvidenceSuite = {
    id: 'AC-060',
    task: 'TASK-SYNTHETIC',
    kind: 'unit',
    command: `pnpm test:run ${SPEC}`,
    fixtures: [{ path: SPEC, digest: 'a'.repeat(64) }],
};

const DECLARED_READ = 'electron/channels.ts';

/** A real contract gate whose command the runner accepts; the spec stands in for running it. */
const CONTRACT_GATE = {
    task: 'TASK-SA-00-protocol-governance',
    gate: 'AC-017',
    spec: 'src/app/__tests__/agentProtocolVersioning.spec.ts',
};

/** The contract gate that runs `cargo test -p daw-engine`; the manifest no longer pins that crate's tree. */
const ENGINE_GATE = {
    task: 'TASK-SA-06-devices-assets-audio',
    gate: 'AC-041',
    specs: [
        'src/modules/AudioEngine/useCases/__tests__/agentGraphBoundary.spec.ts',
        'src/modules/AudioEngine/useCases/__tests__/singleAudioContextInvariant.spec.ts',
    ],
};

/** The capability inventory digest every synthetic record and release state agree on. */
const INVENTORY_DIGEST = 'f'.repeat(64);

const GIT_IDENTITY = ['-c', 'user.email=evidence@example.invalid', '-c', 'user.name=Evidence'];

const roots: string[] = [];

function write(root: string, path: string, value: string): void {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, value);
}

function manifestOf(suite: EvidenceSuite): EvidenceManifest {
    return {
        schemaVersion: 2,
        campaign: 'synthetic',
        thresholds: { path: 'docs/thresholds.md', digest: 'e'.repeat(64) },
        capabilityInventory: { source: 'src/app/capabilities.ts', path: 'evidence/capabilities.txt' },
        environment: [],
        tasks: [{ id: suite.task, gates: [suite.id] }],
        suites: [suite],
        collisions: [],
    };
}

/** `cargo metadata --no-deps` output for the temp workspace: root depends on dep, dep dev-depends on dev-only. */
function cargoMetadataFor(root: string, packages: readonly string[]): string {
    const dependency = (name: string, kind: string | null) => ({ name, path: join(root, 'crates', name), kind });
    const shapes: Record<string, unknown> = {
        'root-crate': {
            name: 'root-crate',
            manifest_path: join(root, 'crates/root-crate/Cargo.toml'),
            dependencies: [dependency('dep-crate', null), { name: 'serde', kind: null }],
            targets: [
                { kind: ['lib'], src_path: join(root, 'crates/root-crate/src/lib.rs') },
                { kind: ['test'], src_path: join(root, 'crates/root-crate/tests/it.rs') },
                { kind: ['example'], src_path: join(root, 'crates/root-crate/examples/demo.rs') },
                { kind: ['bench'], src_path: join(root, 'crates/root-crate/benches/speed.rs') },
                { kind: ['example'], src_path: join(root, 'crates/root-crate/demos/demo.rs') },
                { kind: ['bin'], src_path: join(root, 'crates/root-crate/main.rs') },
            ],
        },
        'dep-crate': {
            name: 'dep-crate',
            manifest_path: join(root, 'crates/dep-crate/Cargo.toml'),
            dependencies: [dependency('dev-only', 'dev')],
            targets: [
                { kind: ['lib'], src_path: join(root, DEPENDENCY_SOURCE) },
                { kind: ['custom-build'], src_path: join(root, 'crates/dep-crate/build.rs') },
            ],
        },
        'daw-engine': {
            name: 'daw-engine',
            manifest_path: join(root, 'crates/daw-engine/Cargo.toml'),
            dependencies: [],
            targets: [{ kind: ['lib'], src_path: join(root, ENGINE_SOURCE) }],
        },
        'dev-only': {
            name: 'dev-only',
            manifest_path: join(root, 'crates/dev-only/Cargo.toml'),
            dependencies: [],
            targets: [{ kind: ['lib'], src_path: join(root, 'crates/dev-only/src/lib.rs') }],
        },
    };
    return JSON.stringify({ packages: packages.map((name) => shapes[name]) });
}

/** The Vitest runner a `pnpm test:run` command runs under, shaped like the repository's. */
function writeRunner(root: string): void {
    write(root, 'package.json', '{"scripts":{"test:run":"node scripts/runVitestZeroTestGuard.ts"}}\n');
    write(root, 'scripts/runVitestZeroTestGuard.ts', "import { report } from './runnerReport.ts';\n\nreport();\n");
    write(root, 'scripts/runnerReport.ts', 'export function report(): void {}\n');
    write(root, 'scripts/vitestProgressReporter.ts', 'export default {};\n');
    write(root, 'scripts/vitestProgressSetup.ts', 'export {};\n');
    write(
        root,
        'vite.config.ts',
        [
            'export default {',
            '    test: {',
            '        setupFiles: process.env.PROGRESS',
            "            ? ['./scripts/vitestProgressSetup.ts', './src/setupTests.ts']",
            "            : ['./src/setupTests.ts'],",
            '    },',
            '};',
            '',
        ].join('\n')
    );
    write(root, 'src/setupTests.ts', "import { prepare } from './setupHelper';\n\nprepare();\n");
    write(root, SETUP_HELPER, 'export function prepare(): void {}\n');
}

function workspace(): { root: string; io: ClosureIo } {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-evidence-closure-'));
    roots.push(root);
    write(root, 'tsconfig.json', '{}\n');
    writeRunner(root);
    write(root, SUBJECT, "export const ALLOWED_PERMISSIONS = ['clipboard'];\n");
    write(root, TYPE_ONLY_SUBJECT, 'export type Shape = { kind: string };\n');
    write(root, UNRELATED, 'export const UNRELATED = 1;\n');
    write(root, DECLARED_READ, "export const CHANNELS = ['open'];\n");
    write(root, EVIDENCE_CAPABILITY_INVENTORY_PATH, 'operation command track.add 1 available\n');
    write(
        root,
        SPEC,
        [
            "import type { Shape } from '../shape';",
            "import { ALLOWED_PERMISSIONS } from '../subject';",
            '',
            "export const seen: Shape = { kind: ALLOWED_PERMISSIONS.join(',') };",
            '',
        ].join('\n')
    );
    write(root, 'Cargo.toml', '[workspace]\nmembers = ["crates/*"]\n');
    write(root, 'Cargo.lock', 'version = 4\n');
    write(root, 'rust-toolchain.toml', '[toolchain]\nchannel = "1.90.0"\n');
    write(root, '.cargo/config.toml', '[build]\n');
    write(root, '.gitignore', 'target/\n*.log\n');
    for (const crate of CRATES) {
        write(root, `crates/${crate}/Cargo.toml`, `[package]\nname = "${crate}"\n`);
        write(root, `crates/${crate}/src/lib.rs`, 'pub fn value() -> u8 { 1 }\n');
    }
    write(root, 'crates/root-crate/main.rs', 'fn main() {}\n');
    write(root, 'crates/root-crate/tests/it.rs', '#[test]\nfn filter() {}\n');
    write(root, 'crates/dep-crate/build.rs', 'fn main() {}\n');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', [...GIT_IDENTITY, 'commit', '-q', '-m', 'init'], { cwd: root });
    return { root, io: { cargoMetadata: () => cargoMetadataFor(root, CRATES) } };
}

async function recordedRun(root: string, io: ClosureIo, suite: EvidenceSuite = SUITE): Promise<EvidenceRecord> {
    const closure = (await readLiveClosures(root, [suite], io)).get(suite.id) ?? null;
    return {
        schemaVersion: 2,
        suite: suite.id,
        task: suite.task,
        command: suite.command,
        integratedCommit: HEAD,
        capabilityInventoryDigest: INVENTORY_DIGEST,
        fixtures: suite.fixtures,
        environment: [],
        closure,
        startedAt: '2026-01-01T00:00:00.000Z',
        durationMs: 1,
        exitCode: 0,
        outcome: 'passed',
    };
}

async function releaseBlockers(
    root: string,
    io: ClosureIo,
    record: EvidenceRecord,
    suite: EvidenceSuite = SUITE
): Promise<readonly string[]> {
    const release: ReleaseState = {
        head: HEAD,
        capabilityInventory: INVENTORY_DIGEST,
        environment: [],
        closures: await readLiveClosures(root, [suite], io),
    };
    return evaluateRelease(manifestOf(suite), [record], release).blockers;
}

/** A temp tree carrying the full generated manifest and the one contract gate's spec, committed. */
function gateWorkspace(): { root: string; io: ClosureIo; manifestPath: string } {
    const { root, io } = workspace();
    write(root, 'docs/architecture/agent-release-gates.md', '# thresholds\n');
    write(root, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
    write(root, 'Cargo.lock', 'version = 4\n');
    write(
        root,
        CONTRACT_GATE.spec,
        "import { ALLOWED_PERMISSIONS } from '../../subject';\n\nexport const seen = ALLOWED_PERMISSIONS;\n"
    );
    for (const spec of ENGINE_GATE.specs) {
        write(root, spec, 'export const audioGraph = 1;\n');
    }
    write(root, EVIDENCE_MANIFEST_PATH, `${JSON.stringify(buildEvidenceManifest(root), null, 4)}\n`);
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', [...GIT_IDENTITY, 'commit', '-q', '-m', 'gate'], { cwd: root });
    return { root, io, manifestPath: join(root, EVIDENCE_MANIFEST_PATH) };
}

function gateArguments(manifestPath: string): readonly string[] {
    return ['--task', CONTRACT_GATE.task, '--gate', CONTRACT_GATE.gate, '--manifest', manifestPath];
}

beforeEach(() => {
    vi.stubEnv('GIT_TRACE2_EVENT', '0');
});

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
    vi.unstubAllEnvs();
});

describe('dependency boundary runtime inputs', () => {
    it('tracks shared config and the retained ledger but ignores a recreated retired file', async () => {
        const { root, io } = workspace();
        const suite: EvidenceSuite = {
            id: 'AC-SYNTHETIC',
            task: 'TASK-SYNTHETIC',
            kind: 'unit',
            command: 'pnpm deps:validate',
            fixtures: [],
        };
        const shared = 'scripts/boundaries/dependency-cruiser.shared.cjs';
        const configs = [
            '.dependency-cruiser.cjs',
            shared,
            'scripts/boundaries/dependency-cruiser.module-tiers.cjs',
            'scripts/boundaries/dependency-cruiser.reachability.cjs',
            'scripts/boundaries/dependency-cruiser.tests.cjs',
            'scripts/boundaries/dependency-cruiser.types.cjs',
        ];
        const ledger = '.dependency-cruiser-known-violations-contract-reexports.json';
        const retired = '.dependency-cruiser-known-violations-worker-spawns.json';
        write(
            root,
            'package.json',
            JSON.stringify({ scripts: { 'deps:validate': 'node scripts/check-dependency-boundaries.mjs' } })
        );
        write(root, 'scripts/check-dependency-boundaries.mjs', 'export {};');
        for (const path of configs) {
            write(root, path, 'module.exports = {};');
        }
        write(root, ledger, '[]');
        const closure = async () => (await readLiveClosures(root, [suite], io)).get(suite.id)!;
        const before = await closure();
        for (const config of configs) {
            expect(before.files.map(({ path }) => path)).toContain(config);
        }
        const oldShared = '.dependency-cruiser.shared.cjs';
        const historical = {
            ...before,
            files: before.files.map((file) => (file.path === shared ? { ...file, path: oldShared } : file)),
        };
        expect(closureDrift(historical, before)).toEqual([oldShared, shared].sort());
        rmSync(join(root, shared));
        await expect(closure()).rejects.toMatchObject({ code: 'ENOENT', path: join(root, shared) });
        write(root, shared, 'module.exports = {};');
        expect(before.files.map(({ path }) => path)).toContain(ledger);
        write(root, retired, '[{}]');
        expect(await closure()).toEqual(before);
        write(root, shared, 'module.exports = { changed: true };');
        const changedShared = await closure();
        expect(changedShared.digest).not.toBe(before.digest);
        expect(closureDrift(before, changedShared)).toEqual([shared]);
        write(root, ledger, '[{}]');
        const changedLedger = await closure();
        expect(changedLedger.digest).not.toBe(changedShared.digest);
        expect(changedLedger.files.map(({ path }) => path)).not.toContain(retired);
    });
});

describe('evidence closure at release', { timeout: 60_000 }, () => {
    it('refuses a record once a production file its spec imports changes, naming that file', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        write(root, SUBJECT, "export const ALLOWED_PERMISSIONS = ['clipboard', 'camera'];\n");

        expect(await releaseBlockers(root, io, record)).toEqual([`${SUITE.id}: closure file drifted: ${SUBJECT}`]);
    });

    it('refuses a record once a file its spec imports only for types changes', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        write(root, TYPE_ONLY_SUBJECT, 'export type Shape = { kind: string; size: number };\n');

        expect(await releaseBlockers(root, io, record)).toEqual([
            `${SUITE.id}: closure file drifted: ${TYPE_ONLY_SUBJECT}`,
        ]);
    });

    it('refuses a record once a file a Vitest setup file imports changes', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        write(root, SETUP_HELPER, 'export function prepare(): void { void 0; }\n');

        expect(await releaseBlockers(root, io, record)).toEqual([`${SUITE.id}: closure file drifted: ${SETUP_HELPER}`]);
    });

    it('refuses a record once a path-dependency crate it compiles changes, naming that file', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        write(root, DEPENDENCY_SOURCE, 'pub fn value() -> u8 { 2 }\n');

        expect(await releaseBlockers(root, io, record)).toEqual([
            `${SUITE.id}: closure file drifted: ${DEPENDENCY_SOURCE}`,
        ]);
    });

    it('refuses a record once the cargo workspace manifest or toolchain changes', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        write(root, 'Cargo.toml', '[workspace]\nmembers = ["crates/*"]\n\n[profile.dev]\nopt-level = 1\n');
        write(root, 'rust-toolchain.toml', '[toolchain]\nchannel = "1.91.0"\n');

        expect(await releaseBlockers(root, io, record)).toEqual([
            `${SUITE.id}: closure file drifted: Cargo.toml`,
            `${SUITE.id}: closure file drifted: rust-toolchain.toml`,
        ]);
    });

    it('refuses a record once an untracked file appears in a tree it compiles, naming that file', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        const added = 'crates/root-crate/tests/added.rs';
        write(root, added, '#[test]\nfn added() {}\n');

        expect(await releaseBlockers(root, io, record)).toEqual([`${SUITE.id}: closure file drifted: ${added}`]);
    });

    it('passes a record when only a gitignored file appears in a tree it compiles', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        write(root, 'crates/root-crate/src/target/out.rs', 'fn built() {}\n');
        write(root, 'crates/root-crate/tests/ignored.log', 'noise\n');

        expect(await releaseBlockers(root, io, record)).toEqual([]);
    });

    it('refuses a record once Cargo.lock changes, naming it', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        write(root, 'Cargo.lock', 'version = 4\n\n[[package]]\nname = "bumped"\n');

        expect(await releaseBlockers(root, io, record)).toEqual([`${SUITE.id}: closure file drifted: Cargo.lock`]);
    });

    it('refuses a record once an example or bench of the tested crate appears, naming that file', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        write(root, 'crates/root-crate/examples/demo.rs', 'fn main() {}\n');
        write(root, 'crates/root-crate/benches/speed.rs', 'fn main() {}\n');

        expect(await releaseBlockers(root, io, record)).toEqual([
            `${SUITE.id}: closure file drifted: crates/root-crate/benches/speed.rs`,
            `${SUITE.id}: closure file drifted: crates/root-crate/examples/demo.rs`,
        ]);
    });

    it('refuses a record once a file a declared example target points at changes, naming it', async () => {
        const { root, io } = workspace();
        const demo = 'crates/root-crate/demos/demo.rs';
        write(
            root,
            'crates/root-crate/Cargo.toml',
            '[package]\nname = "root-crate"\n\n[[example]]\nname = "demo"\npath = "demos/demo.rs"\n'
        );
        write(root, demo, 'fn main() {}\n');
        execFileSync('git', ['add', '.'], { cwd: root });
        execFileSync('git', [...GIT_IDENTITY, 'commit', '-q', '-m', 'declare example'], { cwd: root });
        const record = await recordedRun(root, io);
        expect(record.closure?.files.map(({ path }) => path)).toContain(demo);
        write(root, demo, 'fn main() { let _ = 1; }\n');

        expect(await releaseBlockers(root, io, record)).toEqual([`${SUITE.id}: closure file drifted: ${demo}`]);
    });

    it('refuses a record once a crate-root target source file changes, naming it', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        const main = 'crates/root-crate/main.rs';
        write(root, main, 'fn main() { let _ = 1; }\n');

        expect(await releaseBlockers(root, io, record)).toEqual([`${SUITE.id}: closure file drifted: ${main}`]);
    });

    it('refuses a record once a tracked file in its closure is deleted', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        const deleted = 'crates/root-crate/tests/it.rs';
        rmSync(join(root, deleted));

        expect(await releaseBlockers(root, io, record)).toEqual([`${SUITE.id}: closure file drifted: ${deleted}`]);
    });

    it('refuses a record once a file its suite declares it reads by path changes', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io, DECLARED_READ_SUITE);
        write(root, DECLARED_READ, "export const CHANNELS = ['open', 'debug'];\n");

        expect(await releaseBlockers(root, io, record, DECLARED_READ_SUITE)).toEqual([
            `${DECLARED_READ_SUITE.id}: closure file drifted: ${DECLARED_READ}`,
        ]);
    });

    it('covers the runner, its setup files, the tested crate, its path dependencies and the workspace files', async () => {
        const { root, io } = workspace();
        const paths = (await recordedRun(root, io)).closure?.files.map(({ path }) => path);

        expect(paths).toEqual([
            '.cargo/config.toml',
            'Cargo.lock',
            'Cargo.toml',
            'crates/dep-crate/Cargo.toml',
            'crates/dep-crate/build.rs',
            DEPENDENCY_SOURCE,
            'crates/root-crate/Cargo.toml',
            'crates/root-crate/main.rs',
            'crates/root-crate/src/lib.rs',
            'crates/root-crate/tests/it.rs',
            'rust-toolchain.toml',
            'scripts/runVitestZeroTestGuard.ts',
            'scripts/runnerReport.ts',
            'scripts/vitestProgressReporter.ts',
            'scripts/vitestProgressSetup.ts',
            SPEC,
            SETUP_HELPER,
            'src/setupTests.ts',
            TYPE_ONLY_SUBJECT,
            SUBJECT,
            'vite.config.ts',
        ]);
    });

    it('passes a record when only a file outside its closure changes', async () => {
        const { root, io } = workspace();
        const record = await recordedRun(root, io);
        write(root, UNRELATED, 'export const UNRELATED = 2;\n');
        write(root, 'crates/dev-only/src/lib.rs', 'pub fn value() -> u8 { 3 }\n');

        expect(await releaseBlockers(root, io, record)).toEqual([]);
    });

    it('refuses to derive a closure through an unresolvable import', async () => {
        const { root, io } = workspace();
        write(root, SPEC, "import { gone } from '../missing';\n\nexport const seen = gone;\n");

        await expect(readLiveClosures(root, [SUITE], io)).rejects.toThrow(`${SPEC}: cannot resolve import ../missing`);
    });

    it('refuses to derive a closure through a package that is not installed', async () => {
        const { root, io } = workspace();
        write(root, SPEC, "import { gone } from 'not-an-installed-package';\n\nexport const seen = gone;\n");

        await expect(readLiveClosures(root, [SUITE], io)).rejects.toThrow(
            `${SPEC}: cannot resolve import not-an-installed-package`
        );
    });

    it('refuses to derive a closure when a path dependency is missing from cargo metadata', async () => {
        const { root } = workspace();
        const io = { cargoMetadata: () => cargoMetadataFor(root, ['root-crate']) };

        await expect(readLiveClosures(root, [SUITE], io)).rejects.toThrow(
            'root-crate: path dependency dep-crate at crates/dep-crate is not a workspace package in cargo metadata'
        );
    });

    it('refuses a record that carries no closure', async () => {
        const { root, io } = workspace();
        const record = { ...(await recordedRun(root, io)), closure: null };

        expect(await releaseBlockers(root, io, record)).toEqual([`${SUITE.id}: record carries no closure`]);
    });
});

describe('crate trees outside the manifest', { timeout: 60_000 }, () => {
    it('fails --release by file name once a daw-engine source file changes after a recorded run', async () => {
        const { root, io, manifestPath } = gateWorkspace();
        const gateIo: GateRunIo = { ...io, runCommand: () => ({ exitCode: 0, durationMs: 1 }) };
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const engineGate = ['--task', ENGINE_GATE.task, '--gate', ENGINE_GATE.gate, '--manifest', manifestPath];
        await expect(main(engineGate, gateIo)).resolves.toBe(0);
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
        expect(
            parseEvidenceRecord(readFileSync(join(root, EVIDENCE_RECORDS_DIRECTORY, 'AC-041.json'), 'utf8'), 'AC-041')
        ).toMatchObject({ integratedCommit: head, outcome: 'passed' });

        write(root, ENGINE_SOURCE, 'pub fn value() -> u8 { 9 }\n');
        errorSpy.mockClear();

        await expect(main(['--release', '--manifest', manifestPath], gateIo)).resolves.toBe(1);
        const engineBlockers = errorSpy.mock.calls.flat().filter((line) => String(line).startsWith('AC-041:'));
        expect(engineBlockers).toEqual([`AC-041: closure file drifted: ${ENGINE_SOURCE}`]);
        errorSpy.mockRestore();
    });
});

describe('evidence closure during a gate run', { timeout: 60_000 }, () => {
    it('records the closure a run observed when nothing moves under it', async () => {
        const { root, io, manifestPath } = gateWorkspace();
        const gateIo: GateRunIo = { ...io, runCommand: () => ({ exitCode: 0, durationMs: 1 }) };

        await expect(main(gateArguments(manifestPath), gateIo)).resolves.toBe(0);

        const recordPath = join(root, EVIDENCE_RECORDS_DIRECTORY, `${CONTRACT_GATE.gate}.json`);
        const record = parseEvidenceRecord(readFileSync(recordPath, 'utf8'), recordPath);
        expect(record.closure?.files.map(({ path }) => path)).toContain(SUBJECT);
    });

    it('refuses a run during which a closure file changed, naming it and writing no record', async () => {
        const { root, io, manifestPath } = gateWorkspace();
        const gateIo: GateRunIo = {
            ...io,
            runCommand: () => {
                write(root, SETUP_HELPER, 'export function prepare(): void { void 1; }\n');
                return { exitCode: 0, durationMs: 1 };
            },
        };
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        const exitCode = await main(gateArguments(manifestPath), gateIo);

        expect(exitCode).toBe(1);
        expect(errorSpy.mock.calls.flat()).toContainEqual(
            `${CONTRACT_GATE.gate}: closure file drifted during the run: ${SETUP_HELPER}`
        );
        expect(existsSync(join(root, EVIDENCE_RECORDS_DIRECTORY, `${CONTRACT_GATE.gate}.json`))).toBe(false);
        errorSpy.mockRestore();
    });
});
