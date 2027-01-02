import { spawnSync, ChildProcess } from 'node:child_process';
import {
    accessSync,
    constants,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ISOLATED_ACCOUNT_UNIT_SPECS, isIsolatedAccountUnitSpec } from '../isolatedUnitSpecs';
import {
    launchMonitoredUnitPhase,
    launchUnitPhase,
    prepareUnitIsolation,
    runUnitPhase,
    type MonitoredUnitIsolationPorts,
    type UnitIsolationContext,
    type UnitIsolationPorts,
} from '../runIsolatedUnitShard';
import { ownCheckoutDirectories, type DirectoryPorts } from '../unitShardCheckoutOwnership';
import { readIsolatedVitestProgress, sweepIsolatedAccount } from '../unitShardExecution';
import { recordVitestProgressAt } from '../vitestProgressDiagnostics';
import { appendUnitShardExclusions } from '../vitestUnitShardExclusions';

const root = '/checkout';
const nonce = '01234567-0123-4123-8123-012345678901';
const privateRoot = `/var/tmp/ci-unit-${nonce}`;
const toolRoot = `/var/tmp/sourdaw-unit-tools-${nonce}`;
const sourceHead = 'a'.repeat(40);
const sequentialGuardSpecs = ISOLATED_ACCOUNT_UNIT_SPECS;
const context: UnitIsolationContext = {
    workspace: `${privateRoot}/checkout`,
    sourceWorkspace: root,
    sourceHead,
    toolRoot,
    uid: 20000,
    gid: 20000,
    runnerUid: 1001,
    account: 'sdaw-unit-20000',
    home: join(privateRoot, 'home'),
    store: join(privateRoot, 'store'),
    temp: join(privateRoot, 'tmp'),
    node: '/tools/node/bin/node',
    pnpm: `${toolRoot}/pnpm`,
};
const status = [
    'Uid:\t20000\t20000\t20000\t20000',
    'Gid:\t20000\t20000\t20000\t20000',
    'Groups:\t',
    'CapInh:\t0000000000000000',
    'CapPrm:\t0000000000000000',
    'CapEff:\t0000000000000000',
    'CapBnd:\t0000000000000000',
    'CapAmb:\t0000000000000000',
    'NoNewPrivs:\t1',
    '',
].join('\n');

function isExecutableFile(path: string): boolean {
    try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

// pnpm sets npm_execpath to an absolute path when run directly, but to the bare
// name `pnpm` when another pnpm started it (`pnpm guard -- pnpm test:run`).
function resolveInvokingPnpm(execpath: string): string {
    if (execpath.includes('/') || execpath.includes('\\')) {
        return realpathSync(execpath);
    }
    for (const entry of (process.env.PATH ?? '').split(delimiter)) {
        const candidate = join(entry, execpath);
        if (entry !== '' && isExecutableFile(candidate)) {
            return realpathSync(candidate);
        }
    }
    throw new Error(`the invoking pnpm executable '${execpath}' is not on PATH`);
}

function setupPorts() {
    const run = vi.fn<UnitIsolationPorts['run']>((file, args) => {
        if (file === '/usr/bin/git') {
            let stdout = '';
            if (args.includes('HEAD')) {
                stdout = sourceHead;
            }
            if (args.includes('--is-shallow-repository')) {
                stdout = 'false';
            }
            if (args.includes('show-ref')) {
                stdout = `${sourceHead} refs/remotes/origin/main`;
            }
            return { status: 0, stdout, stderr: '' };
        }
        if (file === '/usr/bin/ps' && args.includes('pid=,uid=,etime=,comm=')) {
            return { status: 0, stdout: '777 1001 00:01 node\n888 0 00:09 systemd\n', stderr: '' };
        }
        if (file === '/usr/bin/ps') {
            return { status: 0, stdout: '777 1001\n888 0\n', stderr: '' };
        }
        if (file === '/usr/bin/getent') {
            return { status: 2, stdout: '', stderr: '' };
        }
        if (file === '/usr/bin/which') {
            return { status: 0, stdout: `${context.pnpm}\n`, stderr: '' };
        }
        expect(file).toBe('/usr/bin/sudo');
        expect(args.slice(0, 2)).toEqual(['-n', '--']);
        return { status: 0, stdout: '', stderr: '' };
    });
    const write = vi.fn<UnitIsolationPorts['write']>();
    const ports: UnitIsolationPorts = {
        env: {
            CI: 'true',
            GITHUB_ACTIONS: 'true',
            RUNNER_OS: 'Linux',
            RUNNER_ENVIRONMENT: 'github-hosted',
            GITHUB_WORKSPACE: root,
            SOURDAW_UNIT_TOOL_ROOT: toolRoot,
            NODE_OPTIONS: '--unexpected-loader',
            EXTRA_CREDENTIAL: 'private-fixture',
        },
        platform: 'linux',
        uid: 1001,
        pid: 777,
        cwd: root,
        node: context.node,
        run,
        canonical: (path) => path,
        metadata: (path) => ({
            directory: !path.endsWith('.json'),
            file: path.endsWith('.json'),
            uid: 1001,
            gid: 1001,
            mode: path.endsWith('.json') ? 0o600 : 0o755,
            device: 1,
        }),
        mkdir: vi.fn(),
        write,
        read: () => JSON.stringify(context),
        executable: vi.fn(),
        chooseUid: () => context.uid,
        nonce: () => nonce,
        independentObjects: vi.fn(),
        pause: vi.fn(),
    };
    return { ports, run, write };
}

function runtimePorts() {
    const { ports, run } = setupPorts();
    ports.uid = context.uid;
    ports.env = {
        HOME: context.home,
        PATH: `${dirname(context.node)}:${dirname(context.pnpm)}:/usr/local/bin:/usr/bin:/bin`,
        PNPM_CONFIG_STORE_DIR: context.store,
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_WORKSPACE: context.workspace,
        VITEST_MAX_WORKERS: '2',
        TMPDIR: context.temp,
        TMP: context.temp,
        TEMP: context.temp,
    };
    ports.metadata = () => ({
        directory: true,
        file: false,
        uid: context.uid,
        gid: context.gid,
        mode: 0o700,
        device: 1,
    });
    ports.read = () => status;
    run.mockImplementation(() => ({ status: 0, stdout: '', stderr: '' }));
    return { ports, run };
}

describe('isolated unit account', () => {
    it('admits a private execution copy when the new UID cannot search original checkout ancestry', () => {
        const { ports, run } = setupPorts();
        const original = run.getMockImplementation();
        run.mockImplementation((file, args, options) => {
            if (args.includes('/usr/bin/setpriv') && args.includes(`${root}/scripts/runIsolatedUnitShard.ts`)) {
                return { status: 1, stdout: '', stderr: 'MODULE_NOT_FOUND\n' };
            }
            return original?.(file, args, options) ?? { status: 1, stdout: '', stderr: '' };
        });
        expect(() => prepareUnitIsolation(ports)).not.toThrow();
        const dropped = run.mock.calls.find(([, args]) => args.includes('/usr/bin/setpriv'));
        expect(dropped?.[1]).toContain('-e');
        expect(JSON.parse(dropped?.[1].find((value) => value.startsWith('{')) ?? '{}').workspace).toBe(
            context.workspace
        );
        const preparation = run.mock.calls.find(([, args]) => args.includes('prepare-directories'));
        const saved = preparation?.[1].find((value) => value.startsWith('{'));
        expect(JSON.parse(saved ?? '{}').workspace).toBe(`/var/tmp/ci-unit-${nonce}/checkout`);
    });

    it('allocates the fresh no-mail account with supported shadow options', () => {
        const { ports, run } = setupPorts();
        const original = run.getMockImplementation();
        let mailCreated = false;
        run.mockImplementation((file, args, options) => {
            if (args.includes('/usr/sbin/useradd')) {
                // shadow useradd -K accepts login.defs keys, not /etc/default/useradd keys.
                if (args.includes('CREATE_MAIL_SPOOL=no')) {
                    return {
                        status: 3,
                        stdout: '',
                        stderr: "configuration error - unknown item 'CREATE_MAIL_SPOOL' (notify administrator)\n",
                    };
                }
                mailCreated = !args.includes('--system');
                const maximum = args.find((arg) => arg.startsWith('SYS_UID_MAX='));
                if (args.includes('--system') && Number(maximum?.split('=')[1] ?? 999) < context.uid) {
                    return {
                        status: 0,
                        stdout: '',
                        stderr: 'useradd warning: selected uid is greater than SYS_UID_MAX\n',
                    };
                }
            }
            return original?.(file, args, options) ?? { status: 1, stdout: '', stderr: '' };
        });
        expect(() => prepareUnitIsolation(ports)).not.toThrow();
        const useradd = run.mock.calls.find(([, args]) => args.includes('/usr/sbin/useradd'));
        expect(useradd?.[1]).toEqual(
            expect.arrayContaining([
                '--uid',
                '20000',
                '--gid',
                '--no-create-home',
                '--no-log-init',
                '--password',
                '!',
                '--home-dir',
                context.home,
                '--shell',
                '/usr/sbin/nologin',
            ])
        );
        expect(mailCreated).toBe(false);
        expect(run.mock.calls.some(([, args]) => args.includes('verify'))).toBe(true);
        expect(run.mock.calls.some(([, args]) => args.includes('install'))).toBe(false);
    });

    it('admits an unused UID before account setup, creates private storage, and drops privilege before executable verification', () => {
        const { ports, run, write } = setupPorts();
        const path = prepareUnitIsolation(ports);
        expect(path).toBe(`${root}/.agents/guard-storage-fixtures/unit-account-${nonce}.json`);
        expect(write).toHaveBeenCalledWith(path, JSON.stringify(context), 0o600);
        for (const path of [privateRoot, context.home, context.store, context.temp]) {
            expect(ports.mkdir).toHaveBeenCalledWith(path, 0o700);
        }
        const calls = run.mock.calls;
        expect(calls[0]?.slice(0, 2)).toEqual(['/usr/bin/ps', ['-axo', 'pid=,uid=']]);
        const setup = calls.filter(([file]) => file === '/usr/bin/sudo');
        expect(setup).toHaveLength(4);
        expect(setup[0]?.[1]).toContain('/usr/sbin/groupadd');
        expect(setup[1]?.[1]).toContain('/usr/sbin/useradd');
        expect(setup[2]?.[1]).toContain('prepare-directories');
        const drop = setup[3]?.[1];
        expect(drop).toEqual(
            expect.arrayContaining([
                '/usr/bin/setpriv',
                '--reuid=20000',
                '--regid=20000',
                '--clear-groups',
                '--inh-caps=-all',
                '--bounding-set=-all',
                '--ambient-caps=-all',
                '--no-new-privs',
                '/usr/bin/env',
                '-i',
                'verify',
            ])
        );
        for (const [, args] of setup) {
            expect(args.join(' ')).not.toContain('unexpected-loader');
            expect(args.join(' ')).not.toContain('private-fixture');
        }
        expect(calls.some(([, args]) => args.includes('install'))).toBe(false);
    });

    it.each([
        'platform',
        'host',
        'root',
        'workspace',
        'used UID',
        'empty census',
        'malformed census',
        'existing account',
    ])('fails before privileged setup for %s', (failure) => {
        const { ports, run } = setupPorts();
        if (failure === 'platform') {
            ports.platform = 'darwin';
        }
        if (failure === 'host') {
            ports.env.RUNNER_ENVIRONMENT = 'self-hosted';
        }
        if (failure === 'root') {
            ports.uid = 0;
        }
        if (failure === 'workspace') {
            ports.canonical = () => '/outside';
        }
        if (failure === 'used UID' || failure === 'empty census' || failure === 'malformed census') {
            let stdout = '777 1001\ntruncated\n';
            if (failure === 'used UID') {
                stdout = '777 1001\n999 20000\n';
            }
            if (failure === 'empty census') {
                stdout = '';
            }
            run.mockImplementation(() => ({ status: 0, stdout, stderr: '' }));
        }
        if (failure === 'existing account') {
            run.mockImplementation((file) => ({
                status: 0,
                stdout: file.endsWith('ps') ? '777 1001\n' : 'existing',
                stderr: '',
            }));
        }
        expect(() => prepareUnitIsolation(ports)).toThrow();
        expect(run.mock.calls.some(([file]) => file === '/usr/bin/sudo')).toBe(false);
    });

    it('keeps launch failure and exact shard arguments after validating runner-owned context', () => {
        const { ports, run } = setupPorts();
        const original = run.getMockImplementation();
        run.mockImplementation((file, args, options) => {
            if (file === '/usr/bin/sudo') {
                return { status: 7, stdout: '', stderr: '' };
            }
            return original?.(file, args, options) ?? { status: 1, stdout: '', stderr: '' };
        });
        expect(
            launchUnitPhase(
                `${root}/.agents/guard-storage-fixtures/unit-account-${nonce}.json`,
                'coverage-shard',
                '3/8',
                ports
            )
        ).toBe(7);
        expect(run.mock.calls[1]?.[1]).toEqual(expect.arrayContaining(['-e', 'coverage-shard', '3/8']));
        const metadata = ports.metadata;
        ports.metadata = (path) => {
            if (path.endsWith('.json')) {
                return { directory: false, file: true, uid: 0, gid: 0, mode: 0o600, device: 1 };
            }
            return metadata(path);
        };
        expect(() =>
            launchUnitPhase(
                `${root}/.agents/guard-storage-fixtures/unit-account-${nonce}.json`,
                'install',
                undefined,
                ports
            )
        ).toThrow('ownership');
        expect(run).toHaveBeenCalledTimes(3);
    });

    it('exports coverage as runner-owned data only after the dropped-identity shard succeeds', () => {
        const { ports, run, write } = setupPorts();
        const original = run.getMockImplementation();
        const contextPath = `${root}/.agents/guard-storage-fixtures/unit-account-${nonce}.json`;
        ports.env.RUNNER_TEMP = '/runner-temp';
        ports.env.GITHUB_RUN_ID = '1891';
        ports.env.GITHUB_RUN_ATTEMPT = '2';
        const report = { [join(context.workspace, 'src/choice.ts')]: { s: { 0: 1 } } };
        run.mockImplementation((file, args, options) => {
            if (args.includes('/usr/bin/head')) {
                return { status: 0, stdout: JSON.stringify(report), stderr: '' };
            }
            return original?.(file, args, options) ?? { status: 1, stdout: '', stderr: '' };
        });

        expect(launchUnitPhase(contextPath, 'coverage-shard', '8/8', ports)).toBe(0);
        expect(run.mock.calls[1]?.[1]).toEqual(expect.arrayContaining(['coverage-shard', '8/8']));
        const [headFile, headArgs] = run.mock.calls.find(([, args]) => args.includes('/usr/bin/head')) ?? [];
        expect(headFile).toBe('/usr/bin/sudo');
        expect(headArgs).toEqual(
            expect.arrayContaining([
                '/usr/bin/setpriv',
                '--reuid=20000',
                '--regid=20000',
                '--no-new-privs',
                '/usr/bin/head',
                join(context.temp, 'unit-coverage-shard/coverage-final.json'),
            ])
        );
        expect(headArgs).not.toContain('/runner-temp');
        expect(ports.mkdir).toHaveBeenCalledWith('/runner-temp/unit-coverage-shard', 0o700);
        const [path, packet, mode] = write.mock.calls[0] ?? [];
        expect(path).toBe('/runner-temp/unit-coverage-shard/shard-8.json');
        expect(mode).toBe(0o600);
        expect(JSON.parse(packet ?? '')).toEqual({
            version: 1,
            revision: sourceHead,
            runId: '1891',
            attempt: '2',
            shard: 8,
            sourceRoot: context.workspace,
            elapsedMs: expect.any(Number),
            coverage: report,
        });

        const successfulCallCount = run.mock.calls.length;
        run.mockImplementation((file, args, options) => {
            if (file === '/usr/bin/sudo') {
                return { status: 7, stdout: '', stderr: '' };
            }
            return original?.(file, args, options) ?? { status: 1, stdout: '', stderr: '' };
        });
        expect(launchUnitPhase(contextPath, 'coverage-shard', '8/8', ports)).toBe(7);
        const failureCalls = run.mock.calls.slice(successfulCallCount);
        expect(failureCalls.filter(([file]) => file === '/usr/bin/sudo')).toHaveLength(1);
        expect(failureCalls.some(([, args]) => args.includes('/usr/bin/head'))).toBe(false);
        expect(write).toHaveBeenCalledTimes(1);
    });

    it('rejects a six-shard coverage export even after a successful child', () => {
        const { ports, run, write } = setupPorts();
        const contextPath = `${root}/.agents/guard-storage-fixtures/unit-account-${nonce}.json`;
        ports.env.RUNNER_TEMP = '/runner-temp';
        ports.env.GITHUB_RUN_ID = '1891';
        ports.env.GITHUB_RUN_ATTEMPT = '2';

        expect(() => launchUnitPhase(contextPath, 'coverage-shard', '6/6', ports)).toThrow(
            'unit coverage export identity is invalid'
        );
        expect(run.mock.calls.some(([, args]) => args.includes('/usr/bin/head'))).toBe(false);
        expect(write).not.toHaveBeenCalled();
    });

    it('activates measured coverage placement only in the final Istanbul shard child', () => {
        const { ports, run } = runtimePorts();
        expect(runUnitPhase(context, 'coverage-shard', '8/8', ports)).toBe(0);
        const standardOptions = { cwd: context.workspace, env: ports.env, inheritOutput: true };
        const failureReportFile = `${context.temp}/unit-failure-shard/failures.json`;
        const guardOptions = {
            ...standardOptions,
            env: {
                ...ports.env,
                VITEST_MAX_WORKERS: '1',
                SOURDAW_UNIT_FAILURE_REPORT_FILE: failureReportFile,
                SOURDAW_UNIT_FAILURE_PARTIAL: '1',
            },
        };
        expect(run.mock.calls).toEqual([
            ...sequentialGuardSpecs.map((spec) => [context.pnpm, ['run', 'test:run', spec], guardOptions]),
            [
                context.pnpm,
                [
                    'run',
                    'test:run',
                    '--shard=8/8',
                    ...sequentialGuardSpecs.map((spec) => `--exclude=${spec}`),
                    '--coverage',
                    '--coverage.provider=istanbul',
                    '--coverage.reporter=json',
                    `--coverage.reportsDirectory=${context.temp}/unit-coverage-shard`,
                ],
                {
                    ...standardOptions,
                    env: {
                        ...ports.env,
                        SOURDAW_PR_UNIT_COVERAGE_SHARD: '1',
                        SOURDAW_PR_UNIT_COVERAGE_SOURCE_HEAD: sourceHead,
                        SOURDAW_UNIT_FAILURE_REPORT_FILE: failureReportFile,
                    },
                },
            ],
        ]);
    });

    it('rejects the removed plain shard phase before running pnpm', () => {
        const { ports, run } = runtimePorts();
        expect(() => runUnitPhase(context, 'shard', '1/8', ports)).toThrow('unit isolation phase is invalid');
        expect(run).not.toHaveBeenCalled();
    });

    it('rejects a coverage placement marker supplied before runtime identity admission', () => {
        const { ports, run } = runtimePorts();
        ports.env.SOURDAW_PR_UNIT_COVERAGE_SHARD = '1';
        expect(() => runUnitPhase(context, 'coverage-shard', '8/8', ports)).toThrow(
            'unit runtime isolation environment is invalid'
        );
        expect(run).not.toHaveBeenCalled();
    });

    it('requires the native denied-consumer proof during verification and propagates its failure before any install', () => {
        const { ports, run } = runtimePorts();
        run.mockReturnValue({ status: 6, stdout: '', stderr: '' });
        expect(runUnitPhase(context, 'verify', undefined, ports)).toBe(6);
        expect(run.mock.calls[0]?.slice(0, 2)).toEqual([
            context.node,
            [`${context.workspace}/scripts/verifyUnitStorageIsolation.ts`],
        ]);
        expect(run).toHaveBeenCalledTimes(1);
        const setup = setupPorts();
        const original = setup.run.getMockImplementation();
        setup.run.mockImplementation((file, args, options) => {
            if (args.includes('verify')) {
                return { status: 6, stdout: '', stderr: '' };
            }
            return original?.(file, args, options) ?? { status: 1, stdout: '', stderr: '' };
        });
        expect(() => prepareUnitIsolation(setup.ports)).toThrow('unprivileged executable admission');
        expect(setup.run.mock.calls.some(([, args]) => args.includes('install'))).toBe(false);
    });

    it.each(['1/8', '2/8', '3/8', '4/8', '5/8', '6/8', '7/8', '8/8'])(
        'proves all three whole guard specs sequentially before parallel shard %s under the same account and store',
        (shard) => {
            const { ports, run } = runtimePorts();
            for (let completed = 0; completed < sequentialGuardSpecs.length; completed++) {
                run.mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });
            }
            run.mockReturnValueOnce({ status: 9, stdout: '', stderr: '' });
            const receipt = vi.spyOn(console, 'info').mockImplementation(() => {});
            try {
                const failureReportFile = `${context.temp}/unit-failure-shard/failures.json`;
                expect(runUnitPhase(context, 'coverage-shard', shard, ports)).toBe(9);
                expect(run.mock.calls).toEqual([
                    ...sequentialGuardSpecs.map((spec) => [
                        context.pnpm,
                        ['run', 'test:run', spec],
                        {
                            cwd: context.workspace,
                            env: {
                                ...ports.env,
                                VITEST_MAX_WORKERS: '1',
                                SOURDAW_UNIT_FAILURE_REPORT_FILE: failureReportFile,
                                SOURDAW_UNIT_FAILURE_PARTIAL: '1',
                            },
                            inheritOutput: true,
                        },
                    ]),
                    [
                        context.pnpm,
                        [
                            'run',
                            'test:run',
                            `--shard=${shard}`,
                            ...sequentialGuardSpecs.map((spec) => `--exclude=${spec}`),
                            '--coverage',
                            '--coverage.provider=istanbul',
                            '--coverage.reporter=json',
                            `--coverage.reportsDirectory=${context.temp}/unit-coverage-shard`,
                        ],
                        {
                            cwd: context.workspace,
                            env: {
                                ...ports.env,
                                SOURDAW_PR_UNIT_COVERAGE_SHARD: '1',
                                SOURDAW_PR_UNIT_COVERAGE_SOURCE_HEAD: sourceHead,
                                SOURDAW_UNIT_FAILURE_REPORT_FILE: failureReportFile,
                            },
                            inheritOutput: true,
                        },
                    ],
                ]);
                expect(receipt.mock.calls.map(([message]) => message)).toEqual([
                    'unit isolation admitted: uid=20000 gid=20000 groups=empty caps=empty no-new-privs=1 phase=storage',
                    `unit isolation admitted: uid=20000 gid=20000 groups=empty caps=empty no-new-privs=1 phase=coverage-shard shard=${shard}`,
                ]);
            } finally {
                receipt.mockRestore();
            }
        }
    );

    it.each(
        sequentialGuardSpecs.flatMap((spec, index) => [
            { spec, index, guardStatus: 7 },
            { spec, index, guardStatus: null },
        ])
    )(
        'stops before remaining guard specs and the parallel shard when $spec returns $guardStatus',
        ({ index, guardStatus }) => {
            const { ports, run } = runtimePorts();
            for (let completed = 0; completed < index; completed++) {
                run.mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });
            }
            run.mockReturnValueOnce({ status: guardStatus, stdout: '', stderr: '' });
            const receipt = vi.spyOn(console, 'info').mockImplementation(() => {});
            try {
                expect(runUnitPhase(context, 'coverage-shard', '1/8', ports)).toBe(guardStatus ?? 1);
                expect(run.mock.calls.map(([file, args]) => [file, args])).toEqual(
                    sequentialGuardSpecs.slice(0, index + 1).map((spec) => [context.pnpm, ['run', 'test:run', spec]])
                );
                expect(receipt).not.toHaveBeenCalledWith(expect.stringContaining('phase=coverage-shard'));
            } finally {
                receipt.mockRestore();
            }
        }
    );

    it('fails an unavailable parallel shard after all three whole guard specs succeed', () => {
        const { ports, run } = runtimePorts();
        for (let completed = 0; completed < sequentialGuardSpecs.length; completed++) {
            run.mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });
        }
        run.mockReturnValueOnce({ status: null, stdout: '', stderr: '' });
        expect(runUnitPhase(context, 'coverage-shard', '2/8', ports)).toBe(1);
        expect(run).toHaveBeenCalledTimes(4);
        expect(run.mock.calls[3]?.[1]).toEqual([
            'run',
            'test:run',
            '--shard=2/8',
            ...sequentialGuardSpecs.map((spec) => `--exclude=${spec}`),
            '--coverage',
            '--coverage.provider=istanbul',
            '--coverage.reporter=json',
            `--coverage.reportsDirectory=${context.temp}/unit-coverage-shard`,
        ]);
    });

    it('collects all three guard specs sequentially and every other selected file once across eight shards', () => {
        const targets = [
            ...sequentialGuardSpecs,
            'scripts/__tests__/runIsolatedUnitShard.spec.ts',
            'scripts/__tests__/vitestUnitShardExclusions.spec.ts',
        ];
        const repository = process.cwd();
        const collect = (args: string[]) => {
            // Vitest's filesOnly CLI lists pre-shard candidates; native dispatch applies its sequencer afterwards.
            const result = spawnSync(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    `
                const {createVitest,parseCLI}=await import('vitest/node');
                const {filter,options:{exclude,...options}}=parseCLI(['vitest','run',...JSON.parse(process.argv[1])]);
                const context=await createVitest({...options,cliExclude:exclude,watch:false,run:true});
                try {
                    let files=await context.getRelevantTestSpecifications(filter);
                    if(context.config.shard) {
                        const sequencer=new context.config.sequence.sequencer(context);
                        files=await sequencer.shard(files);
                    }
                    process.stdout.write(JSON.stringify(files.map(file=>file.moduleId)));
                } finally { await context.close(); }
            `,
                    JSON.stringify(appendUnitShardExclusions(args)),
                ],
                {
                    cwd: repository,
                    encoding: 'utf8',
                    timeout: 30_000,
                }
            );
            expect(result.error).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
            const paths: string[] = JSON.parse(result.stdout);
            return paths.map((path) => path.replace(`${repository}/`, ''));
        };
        const control = collect(targets).sort();
        expect(control).toEqual([...targets].sort());
        const sharded: string[] = [];
        let isolated: string[] = [];
        for (const shard of ['1/8', '2/8', '3/8', '4/8', '5/8', '6/8', '7/8', '8/8']) {
            const { ports, run } = runtimePorts();
            expect(runUnitPhase(context, 'coverage-shard', shard, ports)).toBe(0);
            const commands = run.mock.calls.map(([, args]) => args.slice(2));
            expect(run).toHaveBeenCalledTimes(4);
            const shardArgs = commands[3];
            if (shardArgs === undefined) {
                throw new Error('all three guard and normal shard producers are required');
            }
            if (shard === '1/8') {
                isolated = commands.slice(0, 3).flatMap((args) => collect(args));
            }
            const selected = collect([...shardArgs, ...targets]);
            for (const spec of sequentialGuardSpecs) {
                expect(selected).not.toContain(spec);
            }
            sharded.push(...selected);
        }
        expect(isolated).toEqual(sequentialGuardSpecs);
        expect(sharded.sort()).toEqual(control.filter((path) => !isIsolatedAccountUnitSpec(path)));
        expect([...isolated, ...sharded].sort()).toEqual(control);
    }, 120_000);

    it('runs frozen install and the unconditional zero-assertion wrapper only after real identity admission, propagating failure', () => {
        const { ports, run } = runtimePorts();
        run.mockReturnValue({ status: 9, stdout: '', stderr: '' });
        const receipt = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
            expect(runUnitPhase(context, 'install', undefined, ports)).toBe(9);
            expect(run.mock.calls[0]?.slice(0, 2)).toEqual([
                context.pnpm,
                ['install', '--frozen-lockfile', '--store-dir', context.store],
            ]);
            expect(runUnitPhase(context, 'coverage-shard', '6/8', ports)).toBe(9);
            expect(run.mock.calls[1]?.slice(0, 2)).toEqual([
                context.pnpm,
                ['run', 'test:run', 'scripts/__tests__/resourceGuardStorage.spec.ts'],
            ]);
            expect(receipt).not.toHaveBeenCalledWith(expect.stringContaining('phase=coverage-shard'));
            expect(ports.executable).toHaveBeenCalledWith(context.node);
            expect(ports.executable).toHaveBeenCalledWith(context.pnpm);
        } finally {
            receipt.mockRestore();
        }
    });

    it('installs the pinned Chromium as the admitted account under its own strict environment, propagating failure', () => {
        const { ports, run } = runtimePorts();
        run.mockReturnValue({ status: 7, stdout: '', stderr: '' });
        const receipt = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
            expect(runUnitPhase(context, 'browsers', undefined, ports)).toBe(7);
            expect(run).toHaveBeenCalledTimes(1);
            const [file, args, options] = run.mock.calls[0] ?? [];
            expect([file, args]).toEqual([context.pnpm, ['exec', 'playwright', 'install', 'chromium', '--only-shell']]);
            // The browser cache resolves from the account's private HOME; no
            // browser path is admitted into the environment.
            expect(options?.env).toEqual(ports.env);
            expect(options?.env?.HOME).toBe(context.home);
            expect(options?.env).not.toHaveProperty('PLAYWRIGHT_BROWSERS_PATH');
            expect(receipt).toHaveBeenCalledWith(expect.stringContaining('no-new-privs=1 phase=browsers'));
        } finally {
            receipt.mockRestore();
        }
    });

    it('refuses the browser install without real identity admission', () => {
        const { ports, run } = runtimePorts();
        ports.read = () => status.replace('NoNewPrivs:\t1', 'NoNewPrivs:\t0');
        expect(() => runUnitPhase(context, 'browsers', undefined, ports)).toThrow();
        expect(run).not.toHaveBeenCalled();
    });

    it('forwards the explicit install store to real pinned pnpm descendants in every phase', () => {
        const invokingPnpm = process.env.npm_execpath;
        expect(invokingPnpm).toBeDefined();
        if (invokingPnpm === undefined) {
            throw new Error('the invoking pinned pnpm executable is required');
        }
        const fixture = mkdtempSync(join(tmpdir(), 'sourdaw-unit-store-'));
        const pinnedVersion = JSON.parse(
            readFileSync(join(process.cwd(), 'package.json'), 'utf8')
        ).packageManager.replace('pnpm@', '');
        const actualContext = {
            ...context,
            workspace: fixture,
            home: join(fixture, 'home'),
            store: join(fixture, 'store'),
            temp: join(fixture, 'tmp'),
            node: process.execPath,
            pnpm: resolveInvokingPnpm(invokingPnpm),
        };
        const { ports, run } = runtimePorts();
        ports.env = {
            ...ports.env,
            HOME: actualContext.home,
            PATH: `${dirname(actualContext.node)}:${dirname(actualContext.pnpm)}:/usr/local/bin:/usr/bin:/bin`,
            PNPM_CONFIG_STORE_DIR: actualContext.store,
            GITHUB_WORKSPACE: fixture,
            TMPDIR: actualContext.temp,
            TMP: actualContext.temp,
            TEMP: actualContext.temp,
        };
        const observations: Array<{ version: string; store: string }> = [];
        const receipt = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
            for (const path of [actualContext.home, actualContext.store, actualContext.temp]) {
                mkdirSync(path, { mode: 0o700 });
            }
            run.mockImplementation((_file, _args, options) => {
                const result = spawnSync(
                    process.execPath,
                    [
                        '-e',
                        `const {execFileSync}=require('node:child_process');
                         const cli=process.argv[1];
                         const version=execFileSync(cli,['--version'],{encoding:'utf8'}).trim();
                         const store=execFileSync(cli,['config','get','storeDir'],{encoding:'utf8'}).trim();
                         process.stdout.write(JSON.stringify({version,store}));`,
                        actualContext.pnpm,
                    ],
                    { cwd: options?.cwd, env: options?.env, encoding: 'utf8', timeout: 10_000 }
                );
                expect(result.error).toBeUndefined();
                expect(result.status, result.stderr).toBe(0);
                observations.push(JSON.parse(result.stdout));
                return { status: result.status, stdout: result.stdout, stderr: result.stderr };
            });
            expect(runUnitPhase(actualContext, 'install', undefined, ports)).toBe(0);
            expect(run.mock.calls[0]?.[1]).toEqual([
                'install',
                '--frozen-lockfile',
                '--store-dir',
                actualContext.store,
            ]);
            expect(runUnitPhase(actualContext, 'verify', undefined, ports)).toBe(0);
            expect(runUnitPhase(actualContext, 'coverage-shard', '3/8', ports)).toBe(0);
            expect(observations).toEqual(
                Array.from({ length: 6 }, () => ({ version: pinnedVersion, store: actualContext.store }))
            );
        } finally {
            receipt.mockRestore();
            rmSync(fixture, { recursive: true });
        }
    }, 20_000);

    it.each([
        ['coverage-shard', '1/8 --context=/private', 8],
        ['coverage-shard', '--shard=1/8', 8],
        ['coverage-shard', '1/4', 8],
        ['coverage-shard', '9/8', 8],
        ['coverage-shard', '6/6', 8],
    ])('rejects %s %s before launching pnpm', (phase, shard, count) => {
        const { ports, run } = runtimePorts();
        expect(() => runUnitPhase(context, phase, shard, ports)).toThrow(
            `unit ${phase} requires a shard index from 1 through ${count} with count ${count}`
        );
        expect(run).not.toHaveBeenCalled();
    });

    it.each([
        'UID',
        'GID',
        'capability',
        'groups',
        'NoNewPrivs',
        'duplicate',
        'truncated',
        'storage',
        'executable',
        'loader',
        'credential',
        'store configuration',
    ])('refuses %s without running pnpm or relaxing permissions', (failure) => {
        const { ports, run } = runtimePorts();
        let sample = status;
        if (failure === 'UID') {
            sample = status.replace('Uid:\t20000', 'Uid:\t0');
        }
        if (failure === 'GID') {
            sample = status.replace('Gid:\t20000', 'Gid:\t1001');
        }
        if (failure === 'capability') {
            sample = status.replace('CapEff:\t0000000000000000', 'CapEff:\t0000000000000001');
        }
        if (failure === 'groups') {
            sample = status.replace('Groups:\t', 'Groups:\t1001');
        }
        if (failure === 'NoNewPrivs') {
            sample = status.replace('NoNewPrivs:\t1', 'NoNewPrivs:\t0');
        }
        if (failure === 'duplicate') {
            sample += 'Uid:\t20000\t20000\t20000\t20000\n';
        }
        if (failure === 'truncated') {
            sample = status.trimEnd();
        }
        if (failure === 'storage') {
            ports.metadata = () => ({ directory: true, file: false, uid: 1001, gid: 1001, mode: 0o755, device: 1 });
        }
        if (failure === 'executable') {
            ports.executable = () => {
                throw new Error('EACCES');
            };
        }
        if (failure === 'loader') {
            ports.env.NODE_OPTIONS = '--unexpected-loader';
        }
        if (failure === 'credential') {
            ports.env.EXTRA_CREDENTIAL = 'private-fixture';
        }
        if (failure === 'store configuration') {
            ports.env.PNPM_CONFIG_STORE_DIR = '/outside/store';
        }
        ports.read = () => sample;
        expect(() => runUnitPhase(context, 'install', undefined, ports)).toThrow();
        expect(run).not.toHaveBeenCalled();
    });

    it('runs guard specs sequentially with 1 worker and regular specs with 2 workers in affected-specs phase', () => {
        const tempCheckout = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-affected-specs-')));
        try {
            const guardA = 'scripts/__tests__/resourceGuard.spec.ts';
            const guardB = 'scripts/__tests__/resourceGuardStorage.spec.ts';
            const regularA = 'scripts/__tests__/alpha.spec.ts';
            const regularB = 'scripts/__tests__/beta.spec.ts';
            for (const spec of [guardA, guardB, regularA, regularB]) {
                mkdirSync(dirname(join(tempCheckout, spec)), { recursive: true });
                writeFileSync(join(tempCheckout, spec), 'export {};\n');
            }
            const { ports, run } = runtimePorts();
            const workspaceContext: UnitIsolationContext = { ...context, workspace: tempCheckout };
            ports.env.GITHUB_WORKSPACE = tempCheckout;

            const mixedSpecs = [guardA, regularA, guardB, regularB].join(',');
            expect(runUnitPhase(workspaceContext, 'affected-specs', mixedSpecs, ports)).toBe(0);
            expect(run.mock.calls).toEqual([
                [
                    workspaceContext.pnpm,
                    ['run', 'test:run', join(tempCheckout, guardA)],
                    { cwd: tempCheckout, env: { ...ports.env, VITEST_MAX_WORKERS: '1' }, inheritOutput: true },
                ],
                [
                    workspaceContext.pnpm,
                    ['run', 'test:run', join(tempCheckout, guardB)],
                    { cwd: tempCheckout, env: { ...ports.env, VITEST_MAX_WORKERS: '1' }, inheritOutput: true },
                ],
                [
                    workspaceContext.pnpm,
                    ['run', 'test:run', join(tempCheckout, regularA), join(tempCheckout, regularB), '--maxWorkers=2'],
                    { cwd: tempCheckout, env: ports.env, inheritOutput: true },
                ],
            ]);

            run.mockClear();
            run.mockReturnValueOnce({ status: 5, stdout: '', stderr: '' });
            const failingSpecs = [guardA, guardB, regularA].join(',');
            expect(runUnitPhase(workspaceContext, 'affected-specs', failingSpecs, ports)).toBe(5);
            expect(run).toHaveBeenCalledTimes(1);

            run.mockClear();
            expect(runUnitPhase(workspaceContext, 'affected-specs', guardA, ports)).toBe(0);
            expect(run).toHaveBeenCalledTimes(1);
            expect(run.mock.calls[0]?.[1]).toEqual(['run', 'test:run', join(tempCheckout, guardA)]);
        } finally {
            rmSync(tempCheckout, { recursive: true, force: true });
        }
    });

    it.each([
        ['empty', undefined],
        ['blank', ''],
        ['trailing comma', 'scripts/__tests__/alpha.spec.ts,'],
        ['traversal', '../escape.spec.ts'],
        ['non-selectable electron spec', 'electron/__tests__/alpha.spec.ts'],
        ['missing spec', 'scripts/__tests__/missing.spec.ts'],
    ])('rejects %s in affected-specs phase before launching pnpm', (_label, specsArg) => {
        const tempCheckout = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-affected-specs-invalid-')));
        try {
            mkdirSync(join(tempCheckout, 'scripts/__tests__'), { recursive: true });
            mkdirSync(join(tempCheckout, 'electron/__tests__'), { recursive: true });
            writeFileSync(join(tempCheckout, 'scripts/__tests__/alpha.spec.ts'), 'export {};\n');
            writeFileSync(join(tempCheckout, 'electron/__tests__/alpha.spec.ts'), 'export {};\n');
            const { ports, run } = runtimePorts();
            const workspaceContext: UnitIsolationContext = { ...context, workspace: tempCheckout };
            ports.env.GITHUB_WORKSPACE = tempCheckout;

            expect(() => runUnitPhase(workspaceContext, 'affected-specs', specsArg, ports)).toThrow();
            expect(run).not.toHaveBeenCalled();
        } finally {
            rmSync(tempCheckout, { recursive: true, force: true });
        }
    });
});

function directoryPorts() {
    const own = vi.fn<DirectoryPorts['own']>();
    const close = vi.fn<DirectoryPorts['close']>();
    const open = vi.fn<DirectoryPorts['open']>((path) => {
        if (path === root) {
            return 1;
        }
        if (path === '/proc/self/fd/1/physical') {
            return 2;
        }
        throw new Error('unexpected file or symlink traversal');
    });
    const ports: DirectoryPorts = {
        open,
        own,
        close,
        now: () => 0,
        metadata: () => ({ directory: true, device: 1, links: 2 }),
        physicalPath: (fd) => (fd === 1 ? root : `${root}/physical`),
        children: (fd) => {
            if (fd === 1) {
                return [
                    { name: 'physical', directory: true, symlink: false },
                    { name: 'hardlinked-file', directory: false, symlink: false },
                    { name: 'outside-link', directory: true, symlink: true },
                ];
            }
            return [];
        },
    };
    return { ports, own, close, open };
}

describe('isolated account sweep after a unit phase', () => {
    const contextPath = `${root}/.agents/guard-storage-fixtures/unit-account-${nonce}.json`;
    const censusArguments = ['-axo', 'pid=,uid=,etime=,comm='];
    const ownRow = '777 1001 00:01 node';
    const stragglers = ['4242 20000 03:11 vitest', '4300 20000 1-02:03:04 sleep'];
    const foreignRows = ['100 1001 00:02 runner', '1 0 5-00:00:00 systemd', '555 20001 00:03 other-job'];
    const killArguments = ['-s', 'KILL', '--', '-1'];

    afterEach(() => {
        vi.restoreAllMocks();
    });

    type Census = { stdout: string; status?: number };

    function table(...rows: string[]): Census {
        return { stdout: `${rows.join('\n')}\n` };
    }

    function sweepScenario(phaseStatus: number, censuses: Census[]) {
        const { ports, run, write } = setupPorts();
        ports.env.RUNNER_TEMP = '/runner-temp';
        ports.env.GITHUB_RUN_ID = '1891';
        ports.env.GITHUB_RUN_ATTEMPT = '2';
        const order: string[] = [];
        let censusCount = 0;
        const censusCalls: string[][] = [];
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        run.mockImplementation((file, args) => {
            if (file === '/usr/bin/git') {
                return { status: 0, stdout: sourceHead, stderr: '' };
            }
            if (file === '/usr/bin/ps') {
                order.push('census');
                const census = censuses[Math.min(censusCount, censuses.length - 1)];
                censusCount += 1;
                censusCalls.push(args);
                return { status: census?.status ?? 0, stdout: census?.stdout ?? '', stderr: '' };
            }
            if (args.includes('/usr/bin/head')) {
                order.push('export');
                return { status: 0, stdout: '{}', stderr: '' };
            }
            if (args.includes('/usr/bin/kill')) {
                order.push('kill');
                return { status: 0, stdout: '', stderr: '' };
            }
            order.push('phase');
            return { status: phaseStatus, stdout: '', stderr: '' };
        });
        const killCalls = () => run.mock.calls.filter(([, args]) => args.includes('/usr/bin/kill'));
        const output = () => [...info.mock.calls, ...error.mock.calls].map((call) => String(call[0]));
        return { ports, run, write, order, killCalls, output, censusCalls };
    }

    it('prints nothing and issues no kill when the account owns nothing after a passing phase', () => {
        const { ports, killCalls, output, order, censusCalls } = sweepScenario(0, [table(ownRow, ...foreignRows)]);

        expect(launchUnitPhase(contextPath, 'coverage-shard', '1/8', ports)).toBe(0);

        expect(censusCalls).toEqual([censusArguments]);
        expect(killCalls()).toEqual([]);
        expect(output().filter((line) => line.includes('left running') || line.includes('sweep'))).toEqual([]);
        expect(order).toEqual(['phase', 'census', 'export']);
    });

    it('lists each leftover and kills once as the isolated account, then keeps the passing status', () => {
        const { ports, killCalls, output, order } = sweepScenario(0, [
            table(ownRow, stragglers[0]!, ...foreignRows, stragglers[1]!),
            table(ownRow, ...foreignRows),
        ]);

        expect(launchUnitPhase(contextPath, 'coverage-shard', '1/8', ports)).toBe(0);

        expect(output().filter((line) => line.startsWith('left running:'))).toEqual([
            'left running: 4242 03:11 vitest',
            'left running: 4300 1-02:03:04 sleep',
        ]);
        expect(killCalls()).toHaveLength(1);
        const [file, args] = killCalls()[0] ?? [];
        expect(file).toBe('/usr/bin/sudo');
        expect(args).toEqual(
            expect.arrayContaining(['/usr/bin/setpriv', '--reuid=20000', '--regid=20000', '--no-new-privs'])
        );
        expect(args?.slice(-5)).toEqual(['/usr/bin/kill', ...killArguments]);
        expect(args?.join(' ')).not.toMatch(/\b(4242|4300)\b/);
        expect(order).toEqual(['phase', 'census', 'kill', 'census', 'export']);
    });

    it('fails a passing phase when a process of the account survives the bounded re-census', () => {
        const { ports, killCalls, output, order } = sweepScenario(0, [
            table(ownRow, stragglers[0]!),
            table(ownRow, stragglers[0]!),
        ]);

        expect(launchUnitPhase(contextPath, 'coverage-shard', '1/8', ports)).not.toBe(0);

        expect(killCalls()).toHaveLength(1);
        expect(output().some((line) => line.startsWith('still running after sweep: 4242 03:11 vitest'))).toBe(true);
        expect(order.filter((step) => step === 'census').length).toBeGreaterThan(2);
        expect(ports.pause).toHaveBeenCalled();
    });

    it('keeps the failing status of the phase while still sweeping', () => {
        const { ports, killCalls, output } = sweepScenario(7, [table(ownRow, stragglers[0]!), table(ownRow)]);

        expect(launchUnitPhase(contextPath, 'install', undefined, ports)).toBe(7);

        expect(killCalls()).toHaveLength(1);
        expect(output()).toContain('left running: 4242 03:11 vitest');
    });

    it('keeps the failing status of the phase when the survivors outlast the sweep', () => {
        const { ports } = sweepScenario(7, [table(ownRow, stragglers[0]!)]);

        expect(launchUnitPhase(contextPath, 'install', undefined, ports)).toBe(7);
    });

    it.each([
        ['a failing ps', { stdout: `${ownRow}\n`, status: 1 }],
        ['an empty census', { stdout: '' }],
        ['a malformed row', table(ownRow, 'not a row')],
        ['a census without the runner itself', table('100 1001 00:02 runner')],
    ])('fails the phase with one line and kills nothing on %s', (_name, census) => {
        const { ports, killCalls, output } = sweepScenario(0, [census]);

        expect(launchUnitPhase(contextPath, 'coverage-shard', '1/8', ports)).not.toBe(0);

        expect(killCalls()).toEqual([]);
        expect(output().filter((line) => line.includes('process census'))).toHaveLength(1);
    });

    it('never lists or kills for rows owned by the runner, root, or another account', () => {
        const { ports, killCalls, output } = sweepScenario(0, [table(ownRow, ...foreignRows)]);

        expect(launchUnitPhase(contextPath, 'coverage-shard', '1/8', ports)).toBe(0);

        expect(killCalls()).toEqual([]);
        expect(output().join('\n')).not.toMatch(/runner|systemd|other-job/);
    });

    it('does not let a process name inject a second output line', () => {
        const { ports, output } = sweepScenario(0, [table(ownRow, '4242 20000 03:11 a::error::x\tb'), table(ownRow)]);

        launchUnitPhase(contextPath, 'coverage-shard', '1/8', ports);

        expect(output()).toContain('left running: 4242 03:11 a::error::x?b');
    });

    it('sweeps a coverage shard before the coverage export, and exports only after a clean sweep', () => {
        const { ports, order, write } = sweepScenario(0, [table(ownRow, stragglers[0]!), table(ownRow)]);

        expect(launchUnitPhase(contextPath, 'coverage-shard', '8/8', ports)).toBe(0);

        expect(order).toEqual(['phase', 'census', 'kill', 'census', 'export']);
        expect(write).toHaveBeenCalledTimes(1);
    });

    it('exports no coverage when the sweep fails', () => {
        const { ports, order, write } = sweepScenario(0, [table(ownRow, stragglers[0]!)]);

        expect(launchUnitPhase(contextPath, 'coverage-shard', '8/8', ports)).not.toBe(0);

        expect(order).not.toContain('export');
        expect(write).not.toHaveBeenCalled();
    });

    it.each([
        ['the runner uid, inside the allocated range', { ...context, uid: 30_000, runnerUid: 30_000 }],
        ['root', { ...context, uid: 0 }],
        ['a uid below the allocated range', { ...context, uid: 19_999 }],
        ['a uid above the allocated range', { ...context, uid: 60_000 }],
    ])('refuses to sweep %s', (_name, unsafe) => {
        const { ports, run } = sweepScenario(0, [table(ownRow, `4242 ${unsafe.uid} 03:11 vitest`)]);
        run.mockClear();

        expect(() => sweepIsolatedAccount(ports, unsafe)).toThrow('sweep');

        expect(run).not.toHaveBeenCalled();
    });
});

describe('checkout directory ownership', () => {
    it('changes only opened physical directory descriptors, excluding hardlinked files and symlink targets', () => {
        const { ports, own, close, open } = directoryPorts();
        ownCheckoutDirectories({ ...context, workspace: root }, ports);
        expect(open.mock.calls).toEqual([[root], ['/proc/self/fd/1/physical']]);
        expect(own.mock.calls).toEqual([
            [1, 20000, 20000],
            [2, 20000, 20000],
        ]);
        expect(close.mock.calls).toEqual([[2], [1]]);
    });

    it('owns a child directory whose name merely begins with two dots', () => {
        const { ports, own, close, open } = directoryPorts();
        ports.children = (fd) => (fd === 1 ? [{ name: '..cache', directory: true, symlink: false }] : []);
        ports.physicalPath = (fd) => (fd === 1 ? root : `${root}/..cache`);
        open.mockImplementation((path) => {
            if (path === root) {
                return 1;
            }
            if (path === '/proc/self/fd/1/..cache') {
                return 2;
            }
            throw new Error('unexpected file or symlink traversal');
        });
        ownCheckoutDirectories({ ...context, workspace: root }, ports);
        expect(own.mock.calls).toEqual([
            [1, 20000, 20000],
            [2, 20000, 20000],
        ]);
        expect(close.mock.calls).toEqual([[2], [1]]);
    });

    it.each(['/', '/checkout-sibling', '/outside'])('does not own a child whose physical path is %s', (physical) => {
        const { ports, own } = directoryPorts();
        ports.physicalPath = (fd) => (fd === 1 ? root : physical);
        expect(() => ownCheckoutDirectories({ ...context, workspace: root }, ports)).toThrow('boundary');
        expect(own.mock.calls).toEqual([[1, 20000, 20000]]);
    });

    it.each(['outside', 'device', 'file', 'unlinked', 'deadline'])(
        'does not own a child when its %s proof fails',
        (failure) => {
            const { ports, own, close } = directoryPorts();
            if (failure === 'outside') {
                ports.physicalPath = (fd) => (fd === 1 ? root : '/outside');
            }
            if (failure === 'device' || failure === 'file' || failure === 'unlinked') {
                ports.metadata = (fd) => ({
                    directory: failure !== 'file' || fd === 1,
                    device: failure === 'device' && fd === 2 ? 2 : 1,
                    links: failure === 'unlinked' && fd === 2 ? 0 : 2,
                });
            }
            if (failure === 'deadline') {
                let calls = 0;
                ports.now = () => (++calls > 2 ? 300001 : 0);
            }
            expect(() => ownCheckoutDirectories({ ...context, workspace: root }, ports)).toThrow('boundary');
            expect(own.mock.calls).toEqual([[1, 20000, 20000]]);
            expect(close.mock.calls).toEqual([[2], [1]]);
        }
    );
});

describe('monitored unit phase watchdog and signal diagnostics', () => {
    const contextPath = `${root}/.agents/guard-storage-fixtures/unit-account-${nonce}.json`;

    class FakeMonitorChild extends ChildProcess {
        readonly signals: string[] = [];
        ignoreSigterm = false;

        override kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
            const name = String(signal);
            this.signals.push(name);
            if (name === 'SIGTERM' && !this.ignoreSigterm) {
                this.exitWith(null, 'SIGTERM');
            } else if (name === 'SIGKILL') {
                this.exitWith(null, 'SIGKILL');
            }
            return true;
        }

        exitWith(code: number | null, signal: NodeJS.Signals | null = null): void {
            Object.defineProperty(this, 'exitCode', { value: code, configurable: true });
            Object.defineProperty(this, 'signalCode', { value: signal, configurable: true });
            this.emit('exit', code, signal);
        }
    }

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    function createMonitoredHarness(options?: {
        ignoreSigterm?: boolean;
        stallTimeoutMs?: number;
        stallPollMs?: number;
        killGraceMs?: number;
        progressSequence?: Array<Record<string, unknown> | undefined>;
        psDetailOutput?: string;
        psSweepOutputs?: string[];
    }) {
        const { ports, run, write } = setupPorts();
        ports.env.RUNNER_TEMP = '/runner-temp';
        ports.env.GITHUB_RUN_ID = '1891';
        ports.env.GITHUB_RUN_ATTEMPT = '2';

        const child = new FakeMonitorChild();
        child.ignoreSigterm = options?.ignoreSigterm ?? false;

        let currentNow = 0;
        let pollCallback: (() => void) | undefined;
        let clearedTimer = false;
        const signalListeners = new Map<'SIGINT' | 'SIGTERM', Set<() => void>>();
        const signalUnsubscribes: string[] = [];
        const errors: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
            errors.push(args.map(String).join(' '));
        });

        let progressCall = 0;
        const progressSequence = options?.progressSequence ?? [
            {
                progressDir: `${context.home}/.cache/sourdaw/vitest-progress/vitest-progress-xyz`,
                newestMtimeMs: 1_000,
                inFlightModules: ['src/slow.spec.ts', 'src/second\nspec.ts'],
                lastCompletedFile: 'src/done.spec.ts',
                lastCompletedAt: '2026-12-06T12:00:00.000Z',
                activeCase: 'hangs forever\tcase',
                activeCaseAt: '2026-12-06T12:00:01.000Z',
                runEndDetail: 'remaining=2',
                runEndAt: '2026-12-06T12:05:00.000Z',
            },
        ];
        const psDetailOutput =
            options?.psDetailOutput ??
            '777 1 1001 00:05 Ss runner-node\n4242 4200 20000 10:05 S vitest\t::error::x\n4243 4242 20000 09:59 R node\n';
        const psSweepOutputs = options?.psSweepOutputs ?? [
            '777 1001 00:05 node\n4242 20000 10:05 vitest\n',
            '777 1001 00:05 node\n',
        ];
        let sweepPsCall = 0;
        const spawnCalls: Array<{ file: string; args: string[]; cwd: string; stdio: string }> = [];

        run.mockImplementation((file, args) => {
            if (file === '/usr/bin/git') {
                return { status: 0, stdout: sourceHead, stderr: '' };
            }
            if (file === '/usr/bin/ps') {
                if (args.includes('pid=,ppid=,uid=,etime=,stat=,comm=')) {
                    return { status: 0, stdout: psDetailOutput, stderr: '' };
                }
                const stdout = psSweepOutputs[Math.min(sweepPsCall, psSweepOutputs.length - 1)] ?? '';
                sweepPsCall += 1;
                return { status: 0, stdout, stderr: '' };
            }
            if (file === '/usr/bin/sudo') {
                if (args.includes('/usr/bin/head')) {
                    return {
                        status: 0,
                        stdout: JSON.stringify({ [join(context.workspace, 'src/a.ts')]: { s: { 0: 1 } } }),
                        stderr: '',
                    };
                }
                if (args.includes('/usr/bin/kill')) {
                    return { status: 0, stdout: '', stderr: '' };
                }
                if (args.includes(context.home)) {
                    const entry = progressSequence[Math.min(progressCall, progressSequence.length - 1)];
                    progressCall += 1;
                    return {
                        status: 0,
                        stdout: entry === undefined ? '' : JSON.stringify(entry),
                        stderr: '',
                    };
                }
            }
            return { status: 0, stdout: '', stderr: '' };
        });

        const fakeTimer = {} as ReturnType<typeof setInterval>;
        const monitoredPorts: MonitoredUnitIsolationPorts = {
            ...ports,
            spawn: (file, args, opts) => {
                spawnCalls.push({ file, args, ...opts });
                return child;
            },
            now: () => currentNow,
            setInterval: (fn) => {
                pollCallback = fn;
                return fakeTimer;
            },
            clearInterval: (timer) => {
                if (timer === fakeTimer) {
                    clearedTimer = true;
                }
            },
            onSignal: (signal, listener) => {
                const listeners = signalListeners.get(signal) ?? new Set();
                listeners.add(listener);
                signalListeners.set(signal, listeners);
                return () => {
                    listeners.delete(listener);
                    signalUnsubscribes.push(signal);
                };
            },
            stallTimeoutMs: options?.stallTimeoutMs ?? 600,
            stallPollMs: options?.stallPollMs ?? 200,
            killGraceMs: options?.killGraceMs ?? 50,
        };

        return {
            monitoredPorts,
            child,
            run,
            write,
            spawnCalls,
            errors,
            setNow: (ms: number) => {
                currentNow = ms;
            },
            tickPoll: () => {
                pollCallback?.();
            },
            emitSignal: (signal: 'SIGINT' | 'SIGTERM') => {
                const listeners = signalListeners.get(signal);
                if (listeners !== undefined) {
                    for (const listener of [...listeners]) {
                        listener();
                    }
                }
            },
            wasCleared: () => clearedTimer,
            unsubscribedSignals: () => signalUnsubscribes,
        };
    }

    it('dumps progress and active uid processes on silence stall, escalates SIGTERM->SIGKILL, sweeps account, and returns 1', async () => {
        vi.useFakeTimers();
        const harness = createMonitoredHarness({
            ignoreSigterm: true,
            stallTimeoutMs: 600,
            stallPollMs: 200,
            killGraceMs: 50,
        });

        const running = launchMonitoredUnitPhase(contextPath, 'coverage-shard', '8/8', harness.monitoredPorts);
        expect(harness.spawnCalls).toHaveLength(1);
        expect(harness.spawnCalls[0]?.file).toBe('/usr/bin/sudo');
        expect(harness.spawnCalls[0]?.stdio).toBe('inherit');

        harness.setNow(200);
        harness.tickPoll();
        harness.setNow(500);
        harness.tickPoll();
        expect(harness.child.signals).toEqual([]);

        harness.setNow(800);
        harness.tickPoll();
        await vi.advanceTimersByTimeAsync(60);

        const status = await running;
        expect(status).toBe(1);
        expect(harness.child.signals).toEqual(['SIGTERM', 'SIGKILL']);
        expect(harness.run.mock.calls.some(([, args]) => args.includes('/usr/bin/kill'))).toBe(true);
        expect(harness.write).not.toHaveBeenCalled();
        expect(harness.wasCleared()).toBe(true);
        expect(harness.unsubscribedSignals().sort()).toEqual(['SIGINT', 'SIGTERM']);

        const dump = harness.errors.join('\n');
        expect(dump).toContain('stalled for 1 s without progress');
        expect(dump).not.toContain('pid=777');
        expect(dump).not.toContain('runner-node');
        expect(dump).toContain('pid=4242 ppid=4200 elapsed=10:05 state=S cmd=vitest?::error::x');
        expect(dump).toContain('src/slow.spec.ts, src/second?spec.ts');
        expect(dump).toContain('src/done.spec.ts (2026-12-06T12:00:00.000Z)');
        expect(dump).toContain('hangs forever?case (2026-12-06T12:00:01.000Z)');
        expect(dump).toContain('remaining=2 (2026-12-06T12:05:00.000Z)');

        // Progress lookup ran dropped-identity as context.uid with context.home passed via argv.
        const progressCall = harness.run.mock.calls.find(
            ([file, args]) => file === '/usr/bin/sudo' && args.includes(context.home)
        );
        expect(progressCall?.[1]).toEqual(
            expect.arrayContaining([
                '/usr/bin/setpriv',
                `--reuid=${context.uid}`,
                '/usr/bin/env',
                '-i',
                context.node,
                '-e',
            ])
        );
    });

    it.each(['SIGTERM', 'SIGINT'] as const)(
        'dumps diagnostics and sweeps isolated account immediately when interrupted by %s',
        async (signal) => {
            const harness = createMonitoredHarness();

            const running = launchMonitoredUnitPhase(contextPath, 'coverage-shard', '2/8', harness.monitoredPorts);
            harness.emitSignal(signal);

            const status = await running;
            expect(status).toBe(1);
            expect(harness.child.signals).toEqual(['SIGTERM']);
            expect(harness.run.mock.calls.some(([, args]) => args.includes('/usr/bin/kill'))).toBe(true);
            expect(harness.wasCleared()).toBe(true);
            expect(harness.unsubscribedSignals().sort()).toEqual(['SIGINT', 'SIGTERM']);

            const dump = harness.errors.join('\n');
            expect(dump).toContain(`interrupted by ${signal}`);
            expect(dump).not.toContain('pid=777');
            expect(dump).not.toContain('runner-node');
            expect(dump).toContain('pid=4242 ppid=4200 elapsed=10:05 state=S cmd=vitest?::error::x');
            expect(dump).toContain('src/slow.spec.ts');
            expect(dump).toContain('src/done.spec.ts (2026-12-06T12:00:00.000Z)');
            expect(dump).toContain('hangs forever?case');
        }
    );

    it('resets silence when progress advances and exports coverage on clean exit 0', async () => {
        const dir = `${context.home}/.cache/sourdaw/vitest-progress/vitest-progress-xyz`;
        const harness = createMonitoredHarness({
            stallTimeoutMs: 600,
            stallPollMs: 200,
            psSweepOutputs: ['777 1001 00:05 node\n'],
            progressSequence: [
                { progressDir: dir, newestMtimeMs: 100, inFlightModules: ['src/a.spec.ts'] },
                { progressDir: dir, newestMtimeMs: 100, inFlightModules: ['src/a.spec.ts'] },
                { progressDir: dir, newestMtimeMs: 700, inFlightModules: ['src/b.spec.ts'] },
                // Keep newestMtimeMs unchanged at 700 so the poll reaches the silence check (1100 - 700 = 400 < 600).
                { progressDir: dir, newestMtimeMs: 700, inFlightModules: ['src/b.spec.ts'] },
            ],
        });

        const running = launchMonitoredUnitPhase(contextPath, 'coverage-shard', '8/8', harness.monitoredPorts);
        harness.setNow(200);
        harness.tickPoll();
        harness.setNow(500);
        harness.tickPoll();
        // Total elapsed is 700 > stallTimeoutMs (600), but progress moved from 100 -> 700, resetting silence.
        harness.setNow(700);
        harness.tickPoll();
        // Elapsed is now 1100 >= 600, while silence since the t=700 reset is only 400 < 600.
        harness.setNow(1_100);
        harness.tickPoll();
        expect(harness.child.signals).toEqual([]);

        harness.child.exitWith(0);
        const status = await running;
        expect(status).toBe(0);
        expect(harness.errors).toEqual([]);
        expect(harness.wasCleared()).toBe(true);
        expect(harness.unsubscribedSignals().sort()).toEqual(['SIGINT', 'SIGTERM']);
        expect(harness.write).toHaveBeenCalledWith(
            '/runner-temp/unit-coverage-shard/shard-8.json',
            expect.any(String),
            0o600
        );
    });

    it('executes READ_PROGRESS_SCRIPT against real progress files under dropped-identity node and returns undefined when absent', () => {
        const tempHome = mkdtempSync(join(tmpdir(), 'sourdaw-progress-reader-'));
        try {
            const realHomeContext: UnitIsolationContext = {
                ...context,
                home: tempHome,
            };
            const { ports, run } = setupPorts();
            run.mockImplementation((file, args, options) => {
                expect(file).toBe('/usr/bin/sudo');
                expect(options?.cwd).toBe('/');
                expect(options?.maxBuffer).toBeGreaterThan(0);
                const envIdx = args.indexOf('/usr/bin/env');
                expect(envIdx).toBeGreaterThan(-1);
                expect(args.slice(0, envIdx)).toEqual(
                    expect.arrayContaining([
                        '/usr/bin/setpriv',
                        `--reuid=${realHomeContext.uid}`,
                        `--regid=${realHomeContext.gid}`,
                        '--no-new-privs',
                    ])
                );
                expect(args[envIdx + 1]).toBe('-i');
                expect(args[envIdx + 2]).toBe(realHomeContext.node);
                expect(args[envIdx + 3]).toBe('-e');
                const script = args[envIdx + 4] ?? '';
                const argHome = args[envIdx + 5] ?? '';
                expect(argHome).toBe(tempHome);
                const res = spawnSync(process.execPath, ['-e', script, argHome], {
                    encoding: 'utf8',
                    maxBuffer: options?.maxBuffer,
                });
                return { status: res.status, stdout: res.stdout, stderr: res.stderr };
            });

            // Negative control: no progress directory exists yet.
            expect(readIsolatedVitestProgress(ports, realHomeContext)).toBeUndefined();

            const cacheRoot = join(tempHome, '.cache', 'sourdaw', 'vitest-progress');
            const olderDir = join(cacheRoot, 'vitest-progress-older');
            const progressDir = join(cacheRoot, 'vitest-progress-newer');
            mkdirSync(olderDir, { recursive: true });
            mkdirSync(progressDir, { recursive: true });
            recordVitestProgressAt(olderDir, 'case-ready', 'stale case');
            const past = new Date(Date.now() - 60_000);
            utimesSync(join(olderDir, 'case-ready.json'), past, past);
            utimesSync(olderDir, past, past);

            recordVitestProgressAt(progressDir, 'modules-in-flight', '', undefined, undefined, [
                'src/one.spec.ts',
                'src/two.spec.ts',
            ]);
            recordVitestProgressAt(progressDir, 'module-ended', 'src/finished.spec.ts');
            recordVitestProgressAt(progressDir, 'case-ready', 'current active case');
            recordVitestProgressAt(progressDir, 'run-end', 'remaining=2');

            const endedJson: { recordedAt: string } = JSON.parse(
                readFileSync(join(progressDir, 'module-ended.json'), 'utf8')
            );
            const caseJson: { recordedAt: string } = JSON.parse(
                readFileSync(join(progressDir, 'case-ready.json'), 'utf8')
            );
            const runEndJson: { recordedAt: string } = JSON.parse(
                readFileSync(join(progressDir, 'run-end.json'), 'utf8')
            );
            const newestMtimeMs = Math.max(
                statSync(progressDir).mtimeMs,
                statSync(join(progressDir, 'modules-in-flight.json')).mtimeMs,
                statSync(join(progressDir, 'module-ended.json')).mtimeMs,
                statSync(join(progressDir, 'case-ready.json')).mtimeMs,
                statSync(join(progressDir, 'run-end.json')).mtimeMs
            );

            const progress = readIsolatedVitestProgress(ports, realHomeContext);
            expect(progress).toEqual({
                progressDir,
                newestMtimeMs,
                inFlightModules: ['src/one.spec.ts', 'src/two.spec.ts'],
                lastCompletedFile: 'src/finished.spec.ts',
                lastCompletedAt: endedJson.recordedAt,
                activeCase: 'current active case',
                activeCaseAt: caseJson.recordedAt,
                runEndDetail: 'remaining=2',
                runEndAt: runEndJson.recordedAt,
            });
        } finally {
            rmSync(tempHome, { recursive: true, force: true });
        }
    });
});
