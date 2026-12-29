import { realpathSync } from 'node:fs';
import {
    isAbsolute,
    posix,
    relative,
    resolve,
    sep,
} from 'node:path';

export function safeRelativePath(value: unknown, label: string, errors: string[]): string | undefined {
    if (typeof value !== 'string' || value.length === 0 || value.includes('\\') || value.includes('\0')) {
        errors.push(`${label} must be a non-empty POSIX relative path`);
        return undefined;
    }
    const normalized = posix.normalize(value);
    if (
        isAbsolute(value) ||
        normalized !== value ||
        value === '.' ||
        value.startsWith('../') ||
        value.includes('/../') ||
        value.endsWith('/..')
    ) {
        errors.push(`${label} must be a normalized relative path`);
        return undefined;
    }
    return value;
}

export function candidatePath(root: string, value: unknown, label: string, errors: string[]): string | undefined {
    const path = safeRelativePath(value, label, errors);
    return path === undefined ? undefined : resolve(root, ...path.split('/'));
}

export function isContained(root: string, path: string): boolean {
    const fromRoot = relative(root, path);
    return fromRoot === '' || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== '..' && !isAbsolute(fromRoot));
}

export function containedRealPath(root: string, path: string, label: string, errors: string[]): string | undefined {
    try {
        const realRoot = realpathSync(root);
        const realPath = realpathSync(path);
        if (!isContained(realRoot, realPath)) {
            errors.push(`${label}: path escapes its containing directory`);
            return undefined;
        }
        return realPath;
    } catch {
        errors.push(`${label}: path cannot be resolved`);
        return undefined;
    }
}
