import { spawnSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { assertIndependentUnitObjects } from './unitExecutionCopy.ts';

export const systemPath = '/usr/local/bin:/usr/bin:/bin';

/** The range `chooseUid` allocates a job's isolated account from: [min, max). */
export const unitUidMin = 20_000;
export const unitUidMax = 60_000;

export type CommandResult = { status: number | null; stdout: string; stderr: string };
export type CommandOptions = {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    inheritOutput?: boolean;
    maxBuffer?: number;
};
export type Command = (file: string, args: string[], options?: CommandOptions) => CommandResult;
export type Metadata = { directory: boolean; file: boolean; uid: number; gid: number; mode: number; device: number };

export type UnitIsolationContext = {
    workspace: string;
    sourceWorkspace: string;
    sourceHead: string;
    toolRoot: string;
    uid: number;
    gid: number;
    runnerUid: number;
    account: string;
    home: string;
    store: string;
    temp: string;
    node: string;
    pnpm: string;
};

export type UnitIsolationPorts = {
    env: NodeJS.ProcessEnv;
    cwd: string;
    platform: string;
    uid: number;
    pid: number;
    node: string;
    run: Command;
    canonical: (path: string) => string;
    metadata: (path: string) => Metadata;
    mkdir: (path: string, mode: number) => void;
    write: (path: string, data: string, mode: number) => void;
    read: (path: string) => string;
    executable: (path: string) => void;
    chooseUid: () => number;
    nonce: () => string;
    independentObjects: (path: string) => void;
    pause: (ms: number) => void;
};

export function safeEnvironment(context: UnitIsolationContext): Record<string, string> {
    return {
        HOME: context.home,
        PATH: `${dirname(context.node)}:${dirname(context.pnpm)}:${systemPath}`,
        PNPM_CONFIG_STORE_DIR: context.store,
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_WORKSPACE: context.workspace,
        VITEST_MAX_WORKERS: '2',
        TMPDIR: context.temp,
        TMP: context.temp,
        TEMP: context.temp,
    };
}

function outputText(value: string | null | undefined): string {
    return value ?? '';
}

export function nativeCommand(file: string, args: string[], options: CommandOptions = {}): CommandResult {
    const result = spawnSync(file, args, {
        cwd: options.cwd,
        env: options.env,
        encoding: 'utf8',
        stdio: options.inheritOutput ? 'inherit' : 'pipe',
        timeout: options.inheritOutput ? undefined : 300_000,
        maxBuffer: options.maxBuffer,
    });
    // Node returns null for stdout/stderr at runtime when stdio is 'inherit' or spawn fails,
    // even though @types/node types SpawnSyncReturns<string> as non-nullable.
    return { status: result.status, stdout: outputText(result.stdout), stderr: outputText(result.stderr) };
}

export function nativePorts(): UnitIsolationPorts {
    return {
        env: process.env,
        cwd: process.cwd(),
        platform: process.platform,
        uid: process.getuid?.() ?? -1,
        pid: process.pid,
        node: process.execPath,
        run: nativeCommand,
        canonical: realpathSync,
        metadata: (path) => {
            const stat = lstatSync(path);
            return {
                directory: stat.isDirectory(),
                file: stat.isFile(),
                uid: stat.uid,
                gid: stat.gid,
                mode: stat.mode & 0o777,
                device: stat.dev,
            };
        },
        mkdir: (path, mode) => {
            mkdirSync(path, { mode });
        },
        write: (path, data, mode) => {
            writeFileSync(path, data, { mode, flag: 'wx' });
        },
        read: (path) => readFileSync(path, 'utf8'),
        executable: (path) => {
            accessSync(path, constants.R_OK | constants.X_OK);
        },
        chooseUid: () => randomInt(unitUidMin, unitUidMax),
        nonce: randomUUID,
        independentObjects: assertIndependentUnitObjects,
        pause: (ms) => {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
        },
    };
}

export function requireSuccess(result: CommandResult, operation: string): string {
    if (result.status !== 0 || result.stderr !== '') {
        throw new Error(`unit isolation ${operation} failed (status ${result.status ?? 'unavailable'})`);
    }
    return result.stdout.trim();
}

export function workspace(ports: UnitIsolationPorts, privileged: boolean): string {
    const path = ports.env.GITHUB_WORKSPACE;
    if (
        ports.platform !== 'linux' ||
        ports.env.GITHUB_ACTIONS !== 'true' ||
        ports.env.CI !== 'true' ||
        ports.env.RUNNER_OS !== 'Linux' ||
        ports.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
        (privileged ? ports.uid !== 0 : ports.uid <= 0) ||
        path === undefined ||
        !isAbsolute(path) ||
        /[\r\n\0]/.test(path)
    ) {
        throw new Error('unit isolation requires a hosted Linux workspace and the expected setup identity');
    }
    if (
        ports.canonical(path) !== resolve(path) ||
        ports.canonical(ports.cwd) !== path ||
        !ports.metadata(path).directory ||
        !ports.metadata(join(path, '.git')).directory
    ) {
        throw new Error('unit isolation workspace must be the physical complete checkout');
    }
    return path;
}

export function parseContext(text: string): UnitIsolationContext {
    const data: unknown = JSON.parse(text);
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        throw new Error('unit isolation context is invalid');
    }
    const record = data as Record<string, unknown>;
    // Construct through checked readers so indexed values never acquire authority by a cast.
    const textAt = (key: string): string => {
        const value = record[key];
        if (typeof value !== 'string' || value.length === 0) {
            throw new TypeError('invalid text field');
        }
        return value;
    };
    const numberAt = (key: string): number => {
        const value = record[key];
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
            throw new TypeError('invalid numeric field');
        }
        return value;
    };
    const context = {
        workspace: textAt('workspace'),
        sourceWorkspace: textAt('sourceWorkspace'),
        sourceHead: textAt('sourceHead'),
        toolRoot: textAt('toolRoot'),
        account: textAt('account'),
        home: textAt('home'),
        store: textAt('store'),
        temp: textAt('temp'),
        node: textAt('node'),
        pnpm: textAt('pnpm'),
        uid: numberAt('uid'),
        gid: numberAt('gid'),
        runnerUid: numberAt('runnerUid'),
    };
    const root = dirname(context.home);
    if (
        context.uid < unitUidMin ||
        context.uid >= unitUidMax ||
        context.gid !== context.uid ||
        context.uid === context.runnerUid ||
        context.account !== `sdaw-unit-${context.uid}` ||
        !/^ci-unit-[a-f0-9-]{36}$/.test(root.slice(root.lastIndexOf('/') + 1)) ||
        dirname(root) !== '/var/tmp' ||
        context.workspace !== join(root, 'checkout') ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(context.sourceHead) ||
        !isAbsolute(context.sourceWorkspace) ||
        !/^\/var\/tmp\/sourdaw-unit-tools-[a-f0-9-]{36}$/.test(context.toolRoot) ||
        !context.pnpm.startsWith(`${context.toolRoot}/`) ||
        context.home !== join(root, 'home') ||
        context.store !== join(root, 'store') ||
        context.temp !== join(root, 'tmp') ||
        ![context.workspace, context.node, context.pnpm].every(isAbsolute)
    ) {
        throw new Error('unit isolation context paths or identity are invalid');
    }
    return context;
}

export function runtimeIdentity(context: UnitIsolationContext, status: string): Map<string, string> {
    if (!status.endsWith('\n') || status.length > 16_384) {
        throw new Error('unit runtime identity sample is incomplete');
    }
    const fields = new Map<string, string>();
    for (const line of status.split('\n')) {
        const match = /^(Uid|Gid|Groups|CapInh|CapPrm|CapEff|CapBnd|CapAmb|NoNewPrivs):\s*(.*)$/.exec(line);
        if (match === null) {
            continue;
        }
        const [, key, value] = match;
        if (key === undefined || value === undefined || fields.has(key)) {
            throw new Error('unit runtime identity fields are ambiguous');
        }
        fields.set(key, value.trim());
    }
    for (const [key, expected] of [
        ['Uid', context.uid],
        ['Gid', context.gid],
    ] as const) {
        const values = (fields.get(key) ?? '').split(/\s+/);
        if (values.length !== 4 || values.some((value) => !/^\d+$/.test(value) || Number(value) !== expected)) {
            throw new Error('unit runtime requires all four unprivileged UID/GID fields');
        }
    }
    for (const key of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) {
        const value = fields.get(key) ?? '';
        if (!/^[a-f0-9]+$/i.test(value) || BigInt(`0x${value}`) !== 0n) {
            throw new Error('unit runtime capabilities must be empty');
        }
    }
    return fields;
}

export function assertUnitRuntime(
    context: UnitIsolationContext,
    status: string,
    ports: UnitIsolationPorts = nativePorts()
): void {
    const fields = runtimeIdentity(context, status);
    const expectedEnv = safeEnvironment(context);
    if (
        ports.platform !== 'linux' ||
        ports.uid !== context.uid ||
        fields.get('NoNewPrivs') !== '1' ||
        fields.get('Groups') !== '' ||
        Object.entries(expectedEnv).some(([key, value]) => ports.env[key] !== value) ||
        Object.keys(ports.env).some((key) => !(key in expectedEnv))
    ) {
        throw new Error('unit runtime isolation environment is invalid');
    }
    for (const path of [dirname(context.home), context.home, context.store, context.temp]) {
        const metadata = ports.metadata(path);
        if (
            !metadata.directory ||
            metadata.uid !== context.uid ||
            metadata.gid !== context.gid ||
            metadata.mode !== 0o700 ||
            ports.canonical(path) !== path
        ) {
            throw new Error('unit runtime private storage ownership is invalid');
        }
    }
    ports.executable(context.node);
    ports.executable(context.pnpm);
}

export function loadValidatedContext(path: string, ports: UnitIsolationPorts): UnitIsolationContext {
    const root = workspace(ports, false);
    const metadata = ports.metadata(path);
    if (
        !metadata.file ||
        metadata.uid !== ports.uid ||
        metadata.mode !== 0o600 ||
        ports.canonical(path) !== path ||
        dirname(path) !== join(root, '.agents/guard-storage-fixtures')
    ) {
        throw new Error('unit isolation context file ownership is invalid');
    }
    const context = parseContext(ports.read(path));
    if (
        context.sourceWorkspace !== root ||
        context.runnerUid !== ports.uid ||
        requireSuccess(ports.run('/usr/bin/git', ['-C', root, 'rev-parse', '--verify', 'HEAD']), 'source HEAD') !==
            context.sourceHead
    ) {
        throw new Error('unit isolation context does not belong to this runner');
    }
    return context;
}
