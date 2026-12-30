import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { fail } from '../prContract.ts';

import type { Role } from './identity-permissions.ts';

export type RoleCredentials = {
    appId: string;
    installationId: string;
    privateKey: string;
    sourcePath: string;
};

export type FileReader = (path: string) => string;

export function roleEnvFileName(role: Role): string {
    return role === 'author' ? '.env.sourdaw-author' : '.env.sourdaw-reviewer';
}

export function credentialFilePath(primaryRoot: string, role: Role): string {
    return join(primaryRoot, roleEnvFileName(role));
}

export function parseDotenv(text: string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (trimmed === '' || trimmed.startsWith('#')) {
            continue;
        }
        const line = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
        const separator = line.indexOf('=');
        if (separator <= 0) {
            continue;
        }
        const key = line.slice(0, separator).trim();
        const rawValue = line.slice(separator + 1);
        result[key] = unquoteDotenvValue(rawValue);
    }
    return result;
}

export function clearInheritedGithubEnv(env: NodeJS.ProcessEnv = process.env): void {
    for (const key of Object.keys(env)) {
        if (key.startsWith('SOURDAW_GITHUB_APP_') || key.startsWith('GH_') || key.startsWith('GITHUB_')) {
            delete env[key];
        }
    }
}

export function loadRoleCredentials(
    primaryRoot: string,
    role: Role,
    readFile: FileReader = (path) => readFileSync(path, 'utf8')
): RoleCredentials {
    const sourcePath = credentialFilePath(primaryRoot, role);
    let text: string;
    try {
        text = readFile(sourcePath);
    } catch {
        fail(`missing ${role} credentials file: ${sourcePath}`);
    }
    const parsed = parseDotenv(text);
    const appId = parsed.SOURDAW_GITHUB_APP_ID?.trim();
    const installationId = parsed.SOURDAW_GITHUB_APP_INSTALLATION_ID?.trim();
    if (appId === undefined || appId === '' || installationId === undefined || installationId === '') {
        fail(`${role} credentials file is missing SOURDAW_GITHUB_APP_ID or SOURDAW_GITHUB_APP_INSTALLATION_ID`);
    }
    const keyFile = parsed.SOURDAW_GITHUB_APP_PRIVATE_KEY_FILE?.trim();
    let privateKey = parsed.SOURDAW_GITHUB_APP_PRIVATE_KEY;
    if (keyFile !== undefined && keyFile !== '') {
        const keyPath = resolve(primaryRoot, keyFile);
        try {
            privateKey = readFile(keyPath);
        } catch {
            fail(`${role} private key file is unreadable: ${keyPath}`);
        }
    }
    if (privateKey === undefined || privateKey.trim() === '') {
        fail(`${role} credentials file is missing a private key`);
    }
    return { appId, installationId, privateKey: normalizePem(privateKey), sourcePath };
}

export function createAppJwt(
    appId: string,
    privateKey: string,
    nowSeconds: number = Math.floor(Date.now() / 1000)
): string {
    const issuer = Number(appId);
    if (!Number.isSafeInteger(issuer) || issuer <= 0) {
        fail('SOURDAW_GITHUB_APP_ID must be a positive integer');
    }
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64Url(
        JSON.stringify({
            iat: nowSeconds - 60,
            exp: nowSeconds + 540,
            iss: issuer,
        })
    );
    const data = `${header}.${payload}`;
    const signer = createSign('RSA-SHA256');
    signer.update(data);
    return `${data}.${signer.sign(privateKey, 'base64url')}`;
}

function unquoteDotenvValue(rawValue: string): string {
    if (rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')) {
        return rawValue
            .slice(1, -1)
            .replaceAll('\\n', '\n')
            .replaceAll('\\t', '\t')
            .replaceAll('\\"', '"')
            .replaceAll('\\\\', '\\');
    }
    if (rawValue.length >= 2 && rawValue.startsWith("'") && rawValue.endsWith("'")) {
        return rawValue.slice(1, -1);
    }
    return rawValue;
}

function normalizePem(value: string): string {
    return value.replaceAll('\\n', '\n').trim();
}

export function assertInstallationToken(token: string): void {
    if (!/^ghs_[A-Za-z0-9._-]+$/.test(token)) {
        fail('GitHub App installation token must be ghs_ followed by alphanumeric, dot, hyphen, or underscore');
    }
}

function base64Url(value: string): string {
    return Buffer.from(value).toString('base64url');
}
