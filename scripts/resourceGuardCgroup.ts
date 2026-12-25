import { existsSync, readFileSync } from 'node:fs';
import { platform } from 'node:os';
import { join } from 'node:path';

export function parseCgroupLimitBytes(limit: string): number | undefined {
    if (limit.trim() === 'max') {
        return undefined;
    }
    const limitBytes = Number(limit.trim());
    if (!Number.isFinite(limitBytes) || limitBytes <= 0 || limitBytes >= 2 ** 60) {
        return undefined;
    }
    return limitBytes;
}

export function parseCgroupAvailableBytes(limit: string, usage: string): number | undefined {
    const limitBytes = parseCgroupLimitBytes(limit);
    const usageBytes = Number(usage.trim());
    if (limitBytes === undefined || !Number.isFinite(usageBytes) || usageBytes < 0) {
        return undefined;
    }
    return Math.max(0, limitBytes - usageBytes);
}

export function cgroupMemoryCandidates(): Array<readonly [string, string]> {
    const candidates: Array<readonly [string, string]> = [];
    const addHierarchy = (root: string, relativePath: string, limitName: string, usageName: string) => {
        const segments = relativePath.split('/').filter(Boolean);
        while (true) {
            candidates.push([join(root, ...segments, limitName), join(root, ...segments, usageName)]);
            if (segments.length === 0) {
                break;
            }
            segments.pop();
        }
    };
    if (existsSync('/proc/self/cgroup')) {
        let procCgroup = '';
        try {
            procCgroup = readFileSync('/proc/self/cgroup', 'utf8');
        } catch (error) {
            // Standard root paths remain valid outside Linux cgroup namespaces.
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && code !== 'EACCES') {
                throw error;
            }
        }
        for (const line of procCgroup.trim().split('\n')) {
            const [hierarchy, controllers, cgroupPath] = line.split(':');
            if (cgroupPath === undefined) {
                continue;
            }
            const relativePath = cgroupPath.replace(/^\/+/, '');
            if (hierarchy === '0' && controllers === '') {
                addHierarchy('/sys/fs/cgroup', relativePath, 'memory.max', 'memory.current');
            } else if ((controllers ?? '').split(',').includes('memory')) {
                addHierarchy('/sys/fs/cgroup/memory', relativePath, 'memory.limit_in_bytes', 'memory.usage_in_bytes');
            }
        }
    }
    if (candidates.length === 0) {
        candidates.push(
            ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory.current'],
            ['/sys/fs/cgroup/memory/memory.limit_in_bytes', '/sys/fs/cgroup/memory/memory.usage_in_bytes']
        );
    }
    return candidates;
}

export function cgroupMemoryLimitBytes(): number | undefined {
    if (platform() !== 'linux') {
        return undefined;
    }
    let minimumLimit: number | undefined;
    for (const [limitPath] of cgroupMemoryCandidates()) {
        let rawLimit: string;
        try {
            rawLimit = readFileSync(limitPath, 'utf8');
        } catch {
            continue;
        }
        const limit = parseCgroupLimitBytes(rawLimit);
        if (limit !== undefined) {
            minimumLimit = minimumLimit === undefined ? limit : Math.min(minimumLimit, limit);
        }
    }
    return minimumLimit;
}

export function cgroupAvailableMemoryBytes(): number | undefined {
    let minimumAvailable: number | undefined;
    for (const [limitPath, usagePath] of cgroupMemoryCandidates()) {
        let rawLimit: string;
        let rawUsage: string;
        try {
            rawLimit = readFileSync(limitPath, 'utf8');
            rawUsage = readFileSync(usagePath, 'utf8');
        } catch {
            continue;
        }
        const available = parseCgroupAvailableBytes(rawLimit, rawUsage);
        if (available !== undefined) {
            minimumAvailable = minimumAvailable === undefined ? available : Math.min(minimumAvailable, available);
        }
    }
    return minimumAvailable;
}
