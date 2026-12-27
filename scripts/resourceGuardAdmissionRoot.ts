import { spawnSync } from 'node:child_process';
import { platform } from 'node:os';
import { win32 } from 'node:path';

export const RESOURCE_ROOT_ENV = 'SOURDAW_RESOURCE_ROOT';

export type DefaultAdmissionRootPorts = {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    readDarwinUserTempDir?: () => { status: number | null; stdout: string | null; error?: Error };
};

const DARWIN_ADMISSION_ROOT_ERROR =
    'cannot determine shared macOS admission root via /usr/bin/getconf DARWIN_USER_TEMP_DIR';
const WINDOWS_ADMISSION_ROOT_ERROR =
    'cannot determine shared Windows admission root: LOCALAPPDATA, SystemRoot, and windir are unset or invalid';
const WINDOWS_ABSOLUTE_ROOT = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;

function hasControlChar(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code <= 0x1f || code === 0x7f) {
            return true;
        }
    }
    return false;
}

function readDarwinUserTempDirFromSystem() {
    return spawnSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', env: {} });
}

function resolveDarwinAdmissionRoot(ports: DefaultAdmissionRootPorts): string {
    const result = (ports.readDarwinUserTempDir ?? readDarwinUserTempDirFromSystem)();
    if (result.status !== 0 || result.error !== undefined || typeof result.stdout !== 'string') {
        throw new Error(DARWIN_ADMISSION_ROOT_ERROR, result.error === undefined ? undefined : { cause: result.error });
    }
    const raw = result.stdout.trim();
    if (raw === '' || !raw.startsWith('/') || hasControlChar(raw)) {
        throw new Error(DARWIN_ADMISSION_ROOT_ERROR);
    }
    return raw.replace(/\/+$/, '') || '/';
}

function validWindowsRoot(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    if (!trimmed || hasControlChar(trimmed) || !WINDOWS_ABSOLUTE_ROOT.test(trimmed)) {
        return undefined;
    }
    return win32.join(trimmed, 'Temp');
}

function resolveWindowsAdmissionRoot(env: NodeJS.ProcessEnv): string {
    for (const candidate of [env.LOCALAPPDATA, env.SystemRoot, env.windir]) {
        const resolved = validWindowsRoot(candidate);
        if (resolved !== undefined) {
            return resolved;
        }
    }
    throw new Error(WINDOWS_ADMISSION_ROOT_ERROR);
}

export function defaultAdmissionRoot(ports: DefaultAdmissionRootPorts = {}): string {
    const hostPlatform = ports.platform ?? platform();
    if (hostPlatform === 'darwin') {
        return resolveDarwinAdmissionRoot(ports);
    }
    if (hostPlatform === 'win32') {
        return resolveWindowsAdmissionRoot(ports.env ?? process.env);
    }
    return '/tmp';
}

export function resolveAdmissionRoot(
    root?: string,
    env: NodeJS.ProcessEnv = process.env,
    ports?: DefaultAdmissionRootPorts
): string {
    if (root === '') {
        throw new Error('admissionRoot must not be empty');
    }
    const resolvedEnv = ports?.env ?? env;
    const explicit = root ?? resolvedEnv[RESOURCE_ROOT_ENV];
    if (!explicit) {
        return defaultAdmissionRoot({ ...ports, env: resolvedEnv });
    }
    if (explicit.trim() === '') {
        throw new Error(`${RESOURCE_ROOT_ENV} or admissionRoot must not be whitespace-only`);
    }
    return explicit;
}
