import { spawnSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import { fail, TRUSTED_GH_PATH_ENV, TRUSTED_GIT_PATH_ENV } from '../prContract.ts';
import {
    assertTokenBearingGitChildIsHookFree,
    isGitChild,
    withGhChildLocation,
} from '../tokenBearingChildPlacement.ts';

import { childEnvironment, githubAuthorizationGitEnv } from './child-env.ts';
import { assertInstallationToken } from './credentials-jwt.ts';

export type CommandCapture = (command: string, args: string[], cwd?: string) => string;

export function gitCredentialHelperPath(helperDir: string): string {
    return resolve(helperDir, 'git-credential-github');
}

export function posixSingleQuote(text: string): string {
    return `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * Git runs a helper that starts with an absolute path verbatim through the shell, so a directory
 * holding a space splits the command. A leading `!` makes the quoted text the shell command instead
 * (`git help credentials`); quoting without it would send the value to the `git credential-` rule.
 */
export function gitCredentialHelperValue(helperPath: string): string {
    return `!${posixSingleQuote(helperPath)}`;
}

export function gitAuthenticatedArgs(token: string, helperDir: string, args: string[]): string[] {
    const helperPath = installGitCredentialHelper(helperDir, token);
    return ['-c', 'credential.helper=', '-c', `credential.helper=${gitCredentialHelperValue(helperPath)}`, ...args];
}

const DEFAULT_CAPTURE_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_CAPTURE_BUFFER_BYTES = 512 * 1024 * 1024;

type CaptureOptions = {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    maxBufferBytes?: number;
};

export function spawnCaptureBytes(command: string, args: string[], options: CaptureOptions = {}): Buffer {
    const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_CAPTURE_BUFFER_BYTES;
    if (!Number.isSafeInteger(maxBufferBytes) || maxBufferBytes <= 0 || maxBufferBytes > MAX_CAPTURE_BUFFER_BYTES) {
        throw new RangeError(`maxBufferBytes must be a positive safe integer at most ${MAX_CAPTURE_BUFFER_BYTES}`);
    }
    const childCommand = trustedChildExecutable(command, options.env ?? process.env);
    const cwd = options.cwd ?? process.cwd();
    assertTokenBearingGitChildIsHookFree(
        command,
        childCommand,
        args,
        cwd,
        options.env ?? process.env,
        githubAuthorizationGitEnv({})
    );
    const result = withGhChildLocation(childCommand, args, cwd, options.env, (location) =>
        spawnSync(childCommand, args, {
            cwd: location.cwd,
            env: childEnvironment(isGitChild(command, options.env ?? process.env), location.env),
            // Ordinary commands retain 64 MiB; full review diffs explicitly request bounded headroom.
            // Overflow still throws through result.error rather than returning a partial capture.
            maxBuffer: maxBufferBytes,
            shell: false,
            input: options.input,
        })
    );
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(
            result.stderr.toString('utf8').trim() || `${childCommand} failed with exit ${result.status ?? 'signal'}`
        );
    }
    return result.stdout;
}

export function spawnCapture(
    command: string,
    args: string[],
    options: CaptureOptions & { trim?: boolean } = {}
): string {
    const stdout = spawnCaptureBytes(command, args, options).toString('utf8');
    return options.trim === false ? stdout : stdout.trim();
}

export function spawnRun(
    command: string,
    args: string[],
    options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): void {
    const childCommand = trustedChildExecutable(command, options.env ?? process.env);
    const cwd = options.cwd ?? process.cwd();
    assertTokenBearingGitChildIsHookFree(
        command,
        childCommand,
        args,
        cwd,
        options.env ?? process.env,
        githubAuthorizationGitEnv({})
    );
    const result = withGhChildLocation(childCommand, args, cwd, options.env, (location) =>
        spawnSync(childCommand, args, {
            cwd: location.cwd,
            env: childEnvironment(isGitChild(command, options.env ?? process.env), location.env),
            // Captured stderr keeps a failing child's own words in the thrown error (#4344).
            stdio: ['inherit', 'inherit', 'pipe'],
            maxBuffer: 64 * 1024 * 1024,
            shell: false,
        })
    );
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.stderr.length > 0) {
        console.error(result.stderr.toString().trim());
    }
    if (result.status !== 0) {
        const stderr = result.stderr.toString().trim();
        if (stderr !== '') {
            throw new Error(`${childCommand} failed with exit ${result.status ?? 'signal'}: ${stderr}`);
        }
        throw new Error(`${childCommand} failed with exit ${result.status ?? 'signal'}`);
    }
}

export function trustedChildExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string {
    let trustedPath: string | undefined;
    if (command === 'git') {
        trustedPath = env[TRUSTED_GIT_PATH_ENV];
    } else if (command === 'gh') {
        trustedPath = env[TRUSTED_GH_PATH_ENV];
    }
    if (trustedPath === undefined) {
        return command;
    }
    if (!isAbsolute(trustedPath)) {
        fail(`trusted ${command} executable path is not absolute`);
    }
    return trustedPath;
}

function gitCredentialHelperSource(token: string): string {
    return [
        '#!/bin/sh',
        'set -eu',
        'protocol=',
        'host=',
        'while IFS= read -r line || [ -n "$line" ]; do',
        '    case "$line" in',
        '        protocol=*) protocol=${line#protocol=} ;;',
        '        host=*) host=${line#host=} ;;',
        "        '') break ;;",
        '    esac',
        'done',
        'if [ "${1-}" = get ] && [ "$protocol" = https ] && [ "$host" = github.com ]; then',
        `    printf 'username=x-access-token\\npassword=%s\\n' '${token}'`,
        'fi',
        '',
    ].join('\n');
}

function installGitCredentialHelper(helperDir: string, token: string): string {
    assertInstallationToken(token);
    const helperPath = gitCredentialHelperPath(helperDir);
    writeFileSync(helperPath, gitCredentialHelperSource(token), { encoding: 'utf8', mode: 0o700 });
    chmodSync(helperPath, 0o700);
    return helperPath;
}
