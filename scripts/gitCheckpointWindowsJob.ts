import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const checkpointActiveProcessLimit = 6;
export type CheckpointJobActivity = {
    start: 'not-started' | 'started' | 'unknown';
    activityProven: boolean;
    directExited: boolean;
    active: number | null;
};
const extendedLimitSize = 144;
const accountingSize = 48;
const startupInfoExSize = 112;
const processInformationSize = 24;
const jobListAttribute = 0x2000dn;

async function jobApi() {
    if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) {
        throw new Error('Windows 64-bit job ownership is unavailable');
    }
    const { dlopen, getRawPointer } = await import('node:ffi');
    const { functions: api, lib } = dlopen('kernel32.dll', {
        CreateJobObjectW: { arguments: ['pointer', 'pointer'], return: 'pointer' },
        OpenJobObjectW: { arguments: ['uint32', 'uint32', 'pointer'], return: 'pointer' },
        SetInformationJobObject: { arguments: ['pointer', 'uint32', 'pointer', 'uint32'], return: 'int32' },
        QueryInformationJobObject: {
            arguments: ['pointer', 'uint32', 'pointer', 'uint32', 'pointer'],
            return: 'int32',
        },
        IsProcessInJob: { arguments: ['pointer', 'pointer', 'pointer'], return: 'int32' },
        GetCurrentProcess: { arguments: [], return: 'pointer' },
        InitializeProcThreadAttributeList: {
            arguments: ['pointer', 'uint32', 'uint32', 'pointer'],
            return: 'int32',
        },
        UpdateProcThreadAttribute: {
            arguments: ['pointer', 'uint32', 'uint64', 'pointer', 'uint64', 'pointer', 'pointer'],
            return: 'int32',
        },
        DeleteProcThreadAttributeList: { arguments: ['pointer'], return: 'void' },
        CreateProcessW: {
            arguments: ['pointer', 'pointer', 'pointer', 'pointer', 'int32', 'uint32', 'pointer', 'pointer', 'pointer', 'pointer'],
            return: 'int32',
        },
        WaitForSingleObject: { arguments: ['pointer', 'uint32'], return: 'uint32' },
        GetExitCodeProcess: { arguments: ['pointer', 'pointer'], return: 'int32' },
        TerminateJobObject: { arguments: ['pointer', 'uint32'], return: 'int32' },
        CloseHandle: { arguments: ['pointer'], return: 'int32' },
        SetLastError: { arguments: ['uint32'], return: 'void' },
        GetLastError: { arguments: [], return: 'uint32' },
    });
    return { api, lib, getRawPointer };
}

function wide(value: string) {
    if (value.includes('\0')) {
        throw new Error('Windows process string contains a null');
    }
    return Buffer.from(value + '\0', 'utf16le');
}

function quoteArgument(value: string) {
    if (value.includes('\0')) {
        throw new Error('Windows process argument contains a null');
    }
    let quoted = '"';
    let slashes = 0;
    for (const character of value) {
        if (character === '\\') {
            slashes++;
            continue;
        }
        if (character === '"') {
            quoted += '\\'.repeat(slashes * 2 + 1) + '"';
        } else {
            quoted += '\\'.repeat(slashes) + character;
        }
        slashes = 0;
    }
    return quoted + '\\'.repeat(slashes * 2) + '"';
}

function environmentBlock(env: NodeJS.ProcessEnv) {
    const entries = new Map<string, string>();
    for (const key of Object.keys(env).sort()) {
        const value = env[key];
        if (value === undefined || key.startsWith('=')) {
            continue;
        }
        if (!key || key.includes('=') || key.includes('\0') || value.includes('\0')) {
            throw new Error('invalid Windows process environment');
        }
        const folded = key.toUpperCase();
        if (!entries.has(folded)) {
            entries.set(folded, key + '=' + value);
        }
    }
    const values = [...entries.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, value]) => value);
    return Buffer.from(values.join('\0') + '\0\0', 'utf16le');
}

export async function createCheckpointJob() {
    const { api, lib, getRawPointer } = await jobApi();
    const name = 'Local\\SourdawCheckpoint-' + randomUUID();
    const handles = new Map<string, bigint>();
    let libraryClosed = false;

    function closeHandle(key: string) {
        const handle = handles.get(key);
        if (handle === undefined) {
            return true;
        }
        try {
            if (!api.CloseHandle(handle)) {
                return false;
            }
            handles.delete(key);
            return true;
        } catch {
            return false;
        }
    }

    function releaseHandles() {
        for (const key of ['thread', 'process', 'inner', 'outer']) {
            closeHandle(key);
        }
        if (handles.size === 0 && !libraryClosed) {
            try {
                lib.close();
                libraryClosed = true;
            } catch {
                // Keep the library available for the exit-time disposal attempt.
            }
        }
        if (libraryClosed) {
            process.removeListener('exit', onExit);
        }
    }

    function onExit() {
        releaseHandles();
    }
    process.on('exit', onExit);

    function createJob(key: string, jobName: string | null, limit: boolean) {
        api.SetLastError(0);
        const handle = api.CreateJobObjectW(null, jobName === null ? null : wide(jobName));
        const error = api.GetLastError();
        if (handle === 0n) {
            throw new Error('could not create checkpoint job');
        }
        handles.set(key, handle);
        if (jobName !== null && error === 183) {
            throw new Error('checkpoint job name already exists');
        }

        const limits = Buffer.alloc(extendedLimitSize);
        limits.writeUInt32LE(0x2000 | (limit ? 0x8 : 0), 16);
        if (limit) {
            limits.writeUInt32LE(checkpointActiveProcessLimit, 40);
        }
        if (!api.SetInformationJobObject(handle, 9, limits, limits.length)) {
            throw new Error('could not limit checkpoint job');
        }
        return handle;
    }

    let outer: bigint;
    let inner: bigint;
    try {
        outer = createJob('outer', name, true);
        inner = createJob('inner', null, false);
    } catch (error) {
        releaseHandles();
        throw error;
    }

    let start: CheckpointJobActivity['start'] = 'not-started';
    let attempted = false;
    let directExited = false;
    let attributesClosed = true;
    let exitCode: number | null = null;
    let sampledPeakActiveProcesses = 0;
    let observedTotalProcesses = 0;

    function accounting() {
        const data = Buffer.alloc(accountingSize);
        if (!api.QueryInformationJobObject(outer, 1, data, data.length, null)) {
            throw new Error('could not query checkpoint job');
        }
        const total = data.readUInt32LE(36);
        const active = data.readUInt32LE(40);
        sampledPeakActiveProcesses = Math.max(sampledPeakActiveProcesses, active);
        observedTotalProcesses = Math.max(observedTotalProcesses, total);
        return { total, active };
    }

    function pollExit() {
        const handle = handles.get('process');
        if (handle === undefined) {
            return directExited;
        }
        const wait = api.WaitForSingleObject(handle, 0);
        if (wait === 258) {
            return false;
        }
        if (wait !== 0) {
            throw new Error('could not wait for checkpoint process');
        }
        directExited = true;
        const code = Buffer.alloc(4);
        if (api.GetExitCodeProcess(handle, code)) {
            exitCode = code.readUInt32LE(0);
        }
        return true;
    }

    function launch(script: string, partialPath: string, env: NodeJS.ProcessEnv) {
        if (attempted) {
            throw new Error('checkpoint job already used');
        }
        attempted = true;
        const executable = process.execPath;
        const cwd = process.cwd();
        if (![executable, cwd, script, partialPath].every(isAbsolute)) {
            throw new Error('checkpoint process paths must be absolute');
        }
        const command = [executable, script, '--observe', partialPath, name].map(quoteArgument).join(' ');
        if (command.length >= 32767) {
            throw new Error('checkpoint command exceeds Windows limit');
        }
        const application = wide(executable);
        const commandLine = wide(command);
        const directory = wide(cwd);
        const environment = environmentBlock(env);
        const size = Buffer.alloc(8);
        api.InitializeProcThreadAttributeList(null, 1, 0, size);
        const attributeSize = size.readBigUInt64LE(0);
        if (attributeSize === 0n || attributeSize > 1024n * 1024n) {
            throw new Error('could not size checkpoint process attributes');
        }
        const attributes = Buffer.alloc(Number(attributeSize));
        if (!api.InitializeProcThreadAttributeList(attributes, 1, 0, size)) {
            throw new Error('could not initialize checkpoint process attributes');
        }
        const jobs = Buffer.alloc(16);
        jobs.writeBigUInt64LE(outer, 0);
        jobs.writeBigUInt64LE(inner, 8);
        try {
            if (!api.UpdateProcThreadAttribute(attributes, 0, jobListAttribute, jobs, 16n, null, null)) {
                throw new Error('could not set checkpoint process jobs');
            }
            const startup = Buffer.alloc(startupInfoExSize);
            startup.writeUInt32LE(startupInfoExSize, 0);
            startup.writeBigUInt64LE(getRawPointer(attributes), 104);
            const information = Buffer.alloc(processInformationSize);
            start = 'unknown';
            const created = api.CreateProcessW(
                application, commandLine, null, null, 0, 0x00080000 | 0x00000400 | 0x08000000,
                environment, directory, startup, information
            );
            if (!created) {
                start = 'not-started';
                throw new Error('could not create checkpoint process in its jobs');
            }
            start = 'started';
            const processHandle = information.readBigUInt64LE(0);
            const threadHandle = information.readBigUInt64LE(8);
            if (processHandle !== 0n) {
                handles.set('process', processHandle);
            }
            if (threadHandle !== 0n) {
                handles.set('thread', threadHandle);
            }
            if (processHandle === 0n || threadHandle === 0n || !closeHandle('thread')) {
                throw new Error('could not retain checkpoint process handles');
            }
        } finally {
            try {
                api.DeleteProcThreadAttributeList(attributes);
            } catch {
                attributesClosed = false;
            } finally {
                jobs.fill(0);
            }
        }
        if (!attributesClosed) {
            throw new Error('could not release checkpoint process attributes');
        }
    }

    return {
        name,
        launch,
        status() {
            const exited = pollExit();
            return { exited, exitCode, ...accounting() };
        },
        async drain() {
            const started = process.hrtime.bigint();
            const deadline = started + 2_000_000_000n;
            const innerDeadline = started + 1_000_000_000n;
            const innerClosed = closeHandle('inner');
            let outerTerminated = false;
            let outerAttempted = false;
            let active: number | null = null;
            let activityProven = start === 'not-started';
            let queryError: string | null = null;

            do {
                try {
                    if (handles.has('process') && !directExited) {
                        pollExit();
                    }
                    active = accounting().active;
                    if (active === 0 && (directExited || start === 'not-started')) {
                        activityProven = true;
                        break;
                    }
                } catch (error) {
                    queryError = String(error);
                }

                if (!outerAttempted && (!innerClosed || process.hrtime.bigint() >= innerDeadline)) {
                    outerAttempted = true;
                    try {
                        outerTerminated = Boolean(api.TerminateJobObject(outer, 1));
                    } catch (error) {
                        queryError = String(error);
                    }
                }
                await delay(20);
            } while (process.hrtime.bigint() < deadline);

            if (activityProven) {
                releaseHandles();
            } else {
                // Closing the outer job attempts containment. The process handle remains owned.
                closeHandle('outer');
            }
            return {
                start,
                activityProven,
                directExited,
                exitCode,
                active,
                innerClosed,
                outerAttempted,
                outerTerminated,
                handlesReleased: handles.size === 0 && libraryClosed && attributesClosed,
                queryError,
                total: observedTotalProcesses,
                sampledPeakActiveProcesses,
                drainElapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
            };
        },
    };
}

export async function assertCheckpointJob(name: string) {
    if (!/^Local\\SourdawCheckpoint-[0-9a-f-]{36}$/.test(name)) {
        throw new Error('invalid checkpoint job name');
    }
    const { api, lib } = await jobApi();
    try {
        const handle = api.OpenJobObjectW(4, 0, wide(name));
        if (handle === 0n) {
            throw new Error('could not open checkpoint job');
        }
        let inJob = false;
        let closed = false;
        try {
            const result = Buffer.alloc(4);
            if (!api.IsProcessInJob(api.GetCurrentProcess(), handle, result)) {
                throw new Error('could not verify checkpoint job membership');
            }
            inJob = result.readUInt32LE(0) !== 0;
        } finally {
            closed = Boolean(api.CloseHandle(handle));
        }
        if (!inJob || !closed) {
            throw new Error('checkpoint observer is outside its job or could not close its handle');
        }
    } finally {
        lib.close();
    }
}
