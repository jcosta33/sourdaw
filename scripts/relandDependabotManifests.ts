import { parse as parseToml, type TomlTable, type TomlValue } from 'smol-toml';

import { canonicalJson, type JsonValue } from './canonicalRecord.ts';
import { fail } from './prContract.ts';
import { parseJsonWithUniqueKeys } from './strictJson.ts';

const PACKAGE_JSON_PATHS = new Set(['package.json', 'server/package.json']);
const CARGO_MANIFEST_PATTERN = /^(?:crates\/[^/]+\/)?Cargo\.toml$/;

const ALLOWED_PACKAGE_JSON_KEYS = new Set([
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
    'peerDependenciesMeta',
    'bundledDependencies',
    'bundleDependencies',
    'overrides',
    'resolutions',
]);

const ALLOWED_CARGO_DEPENDENCY_KEYS = new Set(['dependencies', 'dev-dependencies', 'build-dependencies']);
const ALLOWED_CARGO_TOP_LEVEL_KEYS = new Set([...ALLOWED_CARGO_DEPENDENCY_KEYS, 'patch', 'replace']);

export function isPackageJsonPath(path: string): boolean {
    return PACKAGE_JSON_PATHS.has(path);
}

export function isCargoManifestPath(path: string): boolean {
    return CARGO_MANIFEST_PATTERN.test(path);
}

export function isManifestPath(path: string): boolean {
    return isPackageJsonPath(path) || isCargoManifestPath(path);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toJsonValue(value: unknown, label: string): JsonValue {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map((entry) => toJsonValue(entry, label));
    }
    if (isPlainObject(value)) {
        const result: { [key: string]: JsonValue } = {};
        for (const [key, entry] of Object.entries(value)) {
            Object.defineProperty(result, key, {
                value: toJsonValue(entry, label),
                enumerable: true,
                configurable: true,
                writable: true,
            });
        }
        return result;
    }
    return fail(`${label}: unsupported non-JSON value`);
}

function jsonFieldChanged(
    beforeObj: Record<string, unknown>,
    afterObj: Record<string, unknown>,
    key: string,
    path: string
): boolean {
    const inBefore = Object.hasOwn(beforeObj, key);
    const inAfter = Object.hasOwn(afterObj, key);
    if (inBefore !== inAfter) {
        return true;
    }
    if (!inBefore) {
        return false;
    }
    return (
        canonicalJson(toJsonValue(beforeObj[key], `HEAD:${path}`)) !==
        canonicalJson(toJsonValue(afterObj[key], `staged:${path}`))
    );
}

function assertAllowedPnpmSectionEdit(
    beforeValue: unknown,
    afterValue: unknown,
    inBefore: boolean,
    inAfter: boolean,
    path: string
): void {
    if (!inBefore || !inAfter || !isPlainObject(beforeValue) || !isPlainObject(afterValue)) {
        fail(`${path}: pnpm field change requires plain pnpm objects in HEAD and staged manifest`);
    }
    const keys = new Set([...Object.keys(beforeValue), ...Object.keys(afterValue)]);
    for (const key of keys) {
        if (key === 'overrides') {
            continue;
        }
        if (jsonFieldChanged(beforeValue, afterValue, key, path)) {
            fail(`${path}: disallowed change to package.json field pnpm.${key}`);
        }
    }
}

export function assertAllowedPackageJsonEdit(path: string, beforeText: string, afterText: string): void {
    const beforeParsed = parseJsonWithUniqueKeys<unknown>(beforeText, `HEAD:${path}`);
    const afterParsed = parseJsonWithUniqueKeys<unknown>(afterText, `staged:${path}`);
    if (!isPlainObject(beforeParsed) || !isPlainObject(afterParsed)) {
        fail(`${path}: package manifest must be a JSON object`);
    }

    const keys = new Set([...Object.keys(beforeParsed), ...Object.keys(afterParsed)]);
    for (const key of keys) {
        if (!jsonFieldChanged(beforeParsed, afterParsed, key, path)) {
            continue;
        }
        if (ALLOWED_PACKAGE_JSON_KEYS.has(key)) {
            continue;
        }
        if (key === 'pnpm') {
            assertAllowedPnpmSectionEdit(
                beforeParsed.pnpm,
                afterParsed.pnpm,
                Object.hasOwn(beforeParsed, 'pnpm'),
                Object.hasOwn(afterParsed, 'pnpm'),
                path
            );
            continue;
        }
        fail(`${path}: disallowed change to package.json field ${key}`);
    }
}

function parseCargoTable(text: string, label: string): TomlTable {
    try {
        return parseToml(text, { unsafeKeyBehaviour: 'throw' });
    } catch (error) {
        const reason = error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error);
        return fail(`${label}: unparseable Cargo manifest: ${reason}`);
    }
}

function isTomlTable(value: TomlValue | undefined): value is TomlTable {
    return value !== undefined && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

function tomlToJsonValue(value: TomlValue): JsonValue {
    if (Array.isArray(value)) {
        return value.map((entry) => tomlToJsonValue(entry));
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    if (typeof value === 'bigint') {
        return value.toString();
    }
    if (typeof value === 'object') {
        const entries = Object.entries(value).map(([key, entry]) => [key, tomlToJsonValue(entry)] as const);
        return Object.fromEntries(entries);
    }
    return value;
}

function tomlValuesEqual(beforeValue: TomlValue | undefined, afterValue: TomlValue | undefined): boolean {
    if (beforeValue === undefined && afterValue === undefined) {
        return true;
    }
    if (beforeValue === undefined || afterValue === undefined) {
        return false;
    }
    return canonicalJson(tomlToJsonValue(beforeValue)) === canonicalJson(tomlToJsonValue(afterValue));
}

function normalizedCargoEntries(table: TomlTable, label: string): Map<string, TomlValue> {
    const normalized = new Map<string, TomlValue>();
    for (const [key, value] of Object.entries(table)) {
        const canonicalKey = key.replaceAll('_', '-');
        if (normalized.has(canonicalKey)) {
            fail(`${label}: duplicate normalized Cargo key ${canonicalKey}`);
        }
        normalized.set(canonicalKey, value);
    }
    return normalized;
}

function validateCargoTargetChange(
    path: string,
    beforeValue: TomlValue | undefined,
    afterValue: TomlValue | undefined
): void {
    if (beforeValue !== undefined && !isTomlTable(beforeValue)) {
        fail(`${path}: HEAD target must be a table`);
    }
    if (afterValue !== undefined && !isTomlTable(afterValue)) {
        fail(`${path}: staged target must be a table`);
    }
    const beforeTarget = beforeValue ?? {};
    const afterTarget = afterValue ?? {};
    const cfgs = new Set([...Object.keys(beforeTarget), ...Object.keys(afterTarget)]);
    for (const cfg of cfgs) {
        const beforeCfg = beforeTarget[cfg];
        const afterCfg = afterTarget[cfg];
        if (tomlValuesEqual(beforeCfg, afterCfg)) {
            continue;
        }
        if (beforeCfg !== undefined && !isTomlTable(beforeCfg)) {
            fail(`${path}: HEAD target.${cfg} must be a table`);
        }
        if (afterCfg !== undefined && !isTomlTable(afterCfg)) {
            fail(`${path}: staged target.${cfg} must be a table`);
        }
        const beforeCfgEntries = normalizedCargoEntries(beforeCfg ?? {}, `HEAD:${path}:target.${cfg}`);
        const afterCfgEntries = normalizedCargoEntries(afterCfg ?? {}, `staged:${path}:target.${cfg}`);
        const keys = new Set([...beforeCfgEntries.keys(), ...afterCfgEntries.keys()]);
        for (const key of keys) {
            if (tomlValuesEqual(beforeCfgEntries.get(key), afterCfgEntries.get(key))) {
                continue;
            }
            if (!ALLOWED_CARGO_DEPENDENCY_KEYS.has(key)) {
                fail(`${path}: disallowed change to Cargo field target.${cfg}.${key}`);
            }
        }
    }
}

function validateCargoWorkspaceChange(
    path: string,
    beforeValue: TomlValue | undefined,
    afterValue: TomlValue | undefined
): void {
    if (beforeValue !== undefined && !isTomlTable(beforeValue)) {
        fail(`${path}: HEAD workspace must be a table`);
    }
    if (afterValue !== undefined && !isTomlTable(afterValue)) {
        fail(`${path}: staged workspace must be a table`);
    }
    const beforeWs = normalizedCargoEntries(beforeValue ?? {}, `HEAD:${path}:workspace`);
    const afterWs = normalizedCargoEntries(afterValue ?? {}, `staged:${path}:workspace`);
    const keys = new Set([...beforeWs.keys(), ...afterWs.keys()]);
    for (const key of keys) {
        if (tomlValuesEqual(beforeWs.get(key), afterWs.get(key))) {
            continue;
        }
        if (key !== 'dependencies') {
            fail(`${path}: disallowed change to Cargo field workspace.${key}`);
        }
    }
}

export function assertAllowedCargoManifestEdit(path: string, beforeText: string, afterText: string): void {
    const beforeTable = parseCargoTable(beforeText, `HEAD:${path}`);
    const afterTable = parseCargoTable(afterText, `staged:${path}`);
    const beforeEntries = normalizedCargoEntries(beforeTable, `HEAD:${path}`);
    const afterEntries = normalizedCargoEntries(afterTable, `staged:${path}`);

    const keys = new Set([...beforeEntries.keys(), ...afterEntries.keys()]);
    for (const key of keys) {
        const beforeValue = beforeEntries.get(key);
        const afterValue = afterEntries.get(key);
        if (tomlValuesEqual(beforeValue, afterValue)) {
            continue;
        }
        if (ALLOWED_CARGO_TOP_LEVEL_KEYS.has(key)) {
            continue;
        }
        if (key === 'target') {
            validateCargoTargetChange(path, beforeValue, afterValue);
            continue;
        }
        if (key === 'workspace') {
            validateCargoWorkspaceChange(path, beforeValue, afterValue);
            continue;
        }
        fail(`${path}: disallowed change to Cargo field ${key}`);
    }
}

export function assertAllowedManifestEdit(path: string, beforeText: string, afterText: string): void {
    if (isPackageJsonPath(path)) {
        assertAllowedPackageJsonEdit(path, beforeText, afterText);
        return;
    }
    if (isCargoManifestPath(path)) {
        assertAllowedCargoManifestEdit(path, beforeText, afterText);
        return;
    }
    fail(`${path}: not a recognized dependency manifest`);
}
