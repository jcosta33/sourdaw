import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { tokenFreeGitEnv } from '../tokenBearingChildPlacement.ts';

export type GhSession = {
    configDir: string;
    env: NodeJS.ProcessEnv;
    dispose: () => void;
};

const INHERITED_AUTHORITY_PREFIXES = ['GIT_', 'GH_', 'GITHUB_', 'SOURDAW_GITHUB_APP_', 'NODE_'] as const;

/**
 * Repository config is shared by every lane of the primary checkout, so any lane can plant a program
 * there that a Git child would run with this process's environment. Environment-supplied config ranks
 * with `git -c`, above repository config for the same key, so each fixed-name entry below disarms one
 * such program for every child: the hook directory (`fetch` runs `reference-transaction`), fsmonitor
 * (`status` and `diff` run it), askpass, commit and push signing, and the alternate-refs command fetch
 * negotiation runs for a planted `objects/info/alternates` store. Config-defined hooks
 * (`hook.<name>.command`) ignore `core.hooksPath` and carry a lane-chosen name, so
 * `spawnCapture` and `spawnRun` instead refuse a token-bearing git child while any `hook.*` key is
 * defined.
 *
 * Transports are an allowlist: only `https` (GitHub) and `file` (local remotes) are allowed. A
 * repository-level `protocol.<name>.allow` outranks the general `protocol.allow`, so every transport
 * that runs a program gets its own override: `ext::` runs its command, `ssh` its client, and `git`
 * runs `core.gitProxy`. That proxy key is multi-valued and the repository's value matches first, so
 * no environment value disarms it; refusing the `git` transport is the defence.
 *
 * Keys whose names the lane chooses — a `.gitattributes` filter, a merge or diff driver, a custom
 * `name::` remote helper — and URL-scoped `http.<url>.*` settings cannot be named here. They are kept
 * from the token instead: a git child never receives a GitHub token variable (`tokenFreeGitEnv`), and the only
 * git children that hold a credential, the network transports, run against a script-written git
 * directory (`withIsolatedGitTransport`) and read no lane-writable config.
 * Keeping the token from same-account processes is outside this boundary.
 */
const REPOSITORY_PROGRAM_OVERRIDES = [
    ['core.hooksPath', '/dev/null'],
    ['core.fsmonitor', 'false'],
    ['protocol.ext.allow', 'never'],
    ['core.askPass', ''],
    ['push.gpgSign', 'false'],
    ['commit.gpgSign', 'false'],
    ['core.alternateRefsCommand', ''],
    ['protocol.allow', 'never'],
    ['protocol.https.allow', 'always'],
    ['protocol.file.allow', 'always'],
    ['protocol.git.allow', 'never'],
    ['protocol.ssh.allow', 'never'],
] as const;

/**
 * Authorization reads use only the repository named by `cwd`. Inherited Git routing can redirect
 * even a local `git diff` through `GIT_DIR` or `GIT_WORK_TREE`, so none of it crosses this boundary;
 * the match ignores case because the environment of a Windows child does. The replacement values
 * disable ambient config, credentials, prompts, SSH, lane-writable `refs/replace` objects, and
 * repository-configured programs for the read.
 *
 * `SOURDAW_TRUSTED_*` deliberately crosses: `trustedChildExecutable` reads the launcher's frozen
 * git and gh paths from the very environment handed to the child.
 */
export function githubAuthorizationGitEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = Object.assign({}, parent);
    for (const key of Object.keys(env)) {
        const normalizedKey = key.toUpperCase();
        if (
            INHERITED_AUTHORITY_PREFIXES.some((prefix) => normalizedKey.startsWith(prefix)) ||
            normalizedKey === 'SSH_AUTH_SOCK'
        ) {
            delete env[key];
        }
    }
    env.GIT_CONFIG_GLOBAL = '/dev/null';
    env.GIT_CONFIG_SYSTEM = '/dev/null';
    env.GIT_NO_REPLACE_OBJECTS = '1';
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_SSH_COMMAND = '/usr/bin/false';
    env.GIT_SSH = '/usr/bin/false';
    env.GCM_INTERACTIVE = 'never';
    env.GIT_CONFIG_COUNT = String(REPOSITORY_PROGRAM_OVERRIDES.length);
    for (const [index, [key, value]] of REPOSITORY_PROGRAM_OVERRIDES.entries()) {
        env[`GIT_CONFIG_KEY_${String(index)}`] = key;
        env[`GIT_CONFIG_VALUE_${String(index)}`] = value;
    }
    return env;
}

export function childEnvironment(isGit: boolean, env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
    return isGit ? tokenFreeGitEnv(env ?? process.env) : env;
}

export function createGhSession(token: string, parent: NodeJS.ProcessEnv = process.env): GhSession {
    const configDir = mkdtempSync(join(tmpdir(), 'sourdaw-gh-'));
    return {
        configDir,
        env: githubChildEnv(token, configDir, parent),
        dispose: () => {
            rmSync(configDir, { recursive: true, force: true });
        },
    };
}

export function githubChildEnv(
    token: string,
    configDir: string,
    parent: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
    return { ...githubAuthorizationGitEnv(parent), GH_TOKEN: token, GH_CONFIG_DIR: configDir };
}
