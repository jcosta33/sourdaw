import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export type SafeStartPluginEntry = {
    readonly instanceId: string;
    readonly pluginId: string;
    readonly pluginName: string;
};

export type SafeStartMarker = {
    readonly version: 1;
    readonly startedAtMs: number;
    readonly projectOpen: boolean;
    readonly projectId?: string;
    readonly projectName?: string;
    readonly loadingPlugins: readonly SafeStartPluginEntry[];
};

export type SafeStartLaunchState = {
    readonly crashMarker: SafeStartMarker | null;
    readonly requestedByLaunch: boolean;
};

export type SafeStartProjectOpenInput = {
    readonly projectId?: string;
    readonly projectName?: string;
};

export type SafeStartMarkerStore = {
    readonly getLaunchState: () => SafeStartLaunchState;
    readonly getLastCrashMarker: () => SafeStartMarker | null;
    readonly noteLaunchSafeStartRequested: () => void;
    readonly dismissLaunchState: () => void;
    readonly beginProjectOpen: (input?: SafeStartProjectOpenInput) => void;
    readonly endProjectOpen: () => void;
    readonly beginPluginLoad: (entry: SafeStartPluginEntry) => void;
    readonly endPluginLoad: (instanceId: string) => void;
    readonly promoteActiveMarkerOnRendererCrash: () => void;
};

export type CreateSafeStartMarkerStoreInput = {
    readonly markerPath: string;
    readonly requestedByLaunch?: boolean;
    readonly now?: () => number;
};

type MutableSafeStartMarker = {
    version: 1;
    startedAtMs: number;
    projectOpen: boolean;
    projectId?: string;
    projectName?: string;
    loadingPlugins: readonly SafeStartPluginEntry[];
};

let nextTempId = 0;

const errorCode = (error: unknown): string | undefined => {
    if (typeof error === 'object' && error !== null && 'code' in error) {
        const code: unknown = Reflect.get(error, 'code');
        return typeof code === 'string' ? code : undefined;
    }
    return undefined;
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const normalizeOptionalString = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value : undefined;

const normalizePluginEntry = (value: unknown): SafeStartPluginEntry | undefined => {
    if (!isPlainRecord(value)) {
        return undefined;
    }
    const instanceId = normalizeOptionalString(Reflect.get(value, 'instanceId'));
    const pluginId = normalizeOptionalString(Reflect.get(value, 'pluginId'));
    const pluginName = normalizeOptionalString(Reflect.get(value, 'pluginName'));
    if (instanceId === undefined || pluginId === undefined || pluginName === undefined) {
        return undefined;
    }
    return { instanceId, pluginId, pluginName };
};

const fallbackCrashMarker = (now: () => number): SafeStartMarker => ({
    version: 1,
    startedAtMs: now(),
    projectOpen: true,
    loadingPlugins: [],
});

const buildMarker = (input: {
    startedAtMs: number;
    projectOpen: boolean;
    projectId: string | undefined;
    projectName: string | undefined;
    loadingPlugins: readonly SafeStartPluginEntry[];
}): SafeStartMarker => {
    const marker: MutableSafeStartMarker = {
        version: 1,
        startedAtMs: input.startedAtMs,
        projectOpen: input.projectOpen,
        loadingPlugins: input.loadingPlugins,
    };
    if (input.projectId !== undefined) {
        marker.projectId = input.projectId;
    }
    if (input.projectName !== undefined) {
        marker.projectName = input.projectName;
    }
    return marker;
};

const normalizeMarker = (parsed: unknown, now: () => number): SafeStartMarker => {
    if (!isPlainRecord(parsed) || Reflect.get(parsed, 'version') !== 1) {
        return fallbackCrashMarker(now);
    }
    const rawStartedAt: unknown = Reflect.get(parsed, 'startedAtMs');
    let startedAtMs: number;
    if (typeof rawStartedAt === 'number' && Number.isFinite(rawStartedAt) && rawStartedAt >= 0) {
        startedAtMs = rawStartedAt;
    } else {
        startedAtMs = now();
    }
    const rawProjectOpen: unknown = Reflect.get(parsed, 'projectOpen');
    let projectOpen = true;
    if (typeof rawProjectOpen === 'boolean') {
        projectOpen = rawProjectOpen;
    }
    const projectId = normalizeOptionalString(Reflect.get(parsed, 'projectId'));
    const projectName = normalizeOptionalString(Reflect.get(parsed, 'projectName'));
    const rawPlugins: unknown = Reflect.get(parsed, 'loadingPlugins');
    const loadingPlugins: SafeStartPluginEntry[] = [];
    if (Array.isArray(rawPlugins)) {
        for (const entry of rawPlugins) {
            const normalized = normalizePluginEntry(entry);
            if (normalized !== undefined) {
                loadingPlugins.push(normalized);
            }
        }
    }

    return buildMarker({
        startedAtMs,
        projectOpen,
        projectId,
        projectName,
        loadingPlugins,
    });
};

const readExistingMarker = (markerPath: string, now: () => number): SafeStartMarker | null => {
    let raw: string;
    try {
        raw = readFileSync(markerPath, 'utf8');
    } catch (error) {
        if (errorCode(error) === 'ENOENT') {
            return null;
        }
        return fallbackCrashMarker(now);
    }

    try {
        return normalizeMarker(JSON.parse(raw), now);
    } catch {
        return fallbackCrashMarker(now);
    }
};

const writeBufferAll = (fd: number, data: Buffer): void => {
    let offset = 0;
    while (offset < data.length) {
        offset += writeSync(fd, data, offset, data.length - offset);
    }
};

const fsyncDirectoryBestEffort = (dir: string): void => {
    if (process.platform === 'win32') {
        return;
    }
    let dirFd: number | undefined;
    try {
        dirFd = openSync(dir, 'r');
        fsyncSync(dirFd);
    } catch (error) {
        const code = errorCode(error);
        // Platforms and filesystems differ on whether directory descriptors may be opened or fsynced.
        if (code !== 'EINVAL' && code !== 'EPERM' && code !== 'EISDIR' && code !== 'EBADF' && code !== 'EACCES') {
            throw error;
        }
    } finally {
        if (dirFd !== undefined) {
            try {
                closeSync(dirFd);
            } catch (closeError) {
                if (errorCode(closeError) !== 'EBADF') {
                    console.warn('[safe-start] close dir fd failed:', closeError);
                }
            }
        }
    }
};

const writeFileAtomicSync = (targetPath: string, contents: string): void => {
    const dir = dirname(targetPath);
    mkdirSync(dir, { recursive: true });
    const tempPath = `${targetPath}.tmp.${String(process.pid)}.${String(nextTempId)}`;
    nextTempId += 1;

    const payload = Buffer.from(contents, 'utf8');
    const fd = openSync(tempPath, 'w', 0o600);
    try {
        try {
            writeBufferAll(fd, payload);
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        renameSync(tempPath, targetPath);
    } catch (error) {
        try {
            unlinkSync(tempPath);
        } catch (cleanupError) {
            if (errorCode(cleanupError) !== 'ENOENT') {
                console.warn('[safe-start] cleanup temp marker failed:', cleanupError);
            }
        }
        throw error;
    }

    fsyncDirectoryBestEffort(dir);
};

const unlinkMarkerIfExists = (markerPath: string): void => {
    try {
        unlinkSync(markerPath);
    } catch (error) {
        if (errorCode(error) !== 'ENOENT') {
            throw error;
        }
    }
};

type ActiveMarkerDraft = {
    projectOpen: boolean;
    activeStartedAtMs: number | undefined;
    lastProjectId: string | undefined;
    lastProjectName: string | undefined;
    loadingPlugins: Map<string, SafeStartPluginEntry>;
};

const buildActiveMarker = (state: ActiveMarkerDraft, now: () => number): SafeStartMarker => {
    state.activeStartedAtMs ??= now();
    return buildMarker({
        startedAtMs: state.activeStartedAtMs,
        projectOpen: state.projectOpen,
        projectId: state.lastProjectId,
        projectName: state.lastProjectName,
        loadingPlugins: [...state.loadingPlugins.values()],
    });
};

const clearMarkerWhenIdle = (markerPath: string, state: ActiveMarkerDraft): boolean => {
    if (state.projectOpen || state.loadingPlugins.size > 0) {
        return false;
    }
    state.activeStartedAtMs = undefined;
    state.lastProjectId = undefined;
    state.lastProjectName = undefined;
    unlinkMarkerIfExists(markerPath);
    return true;
};

export const createSafeStartMarkerStore = ({
    markerPath,
    requestedByLaunch = false,
    now = () => Date.now(),
}: CreateSafeStartMarkerStoreInput): SafeStartMarkerStore => {
    let pendingCrashMarker = readExistingMarker(markerPath, now);
    let lastCrashMarker: SafeStartMarker | null = pendingCrashMarker;
    let pendingRequestedByLaunch = requestedByLaunch;
    let launchDismissed = false;
    let hasProjectOpenStarted = false;
    const active: ActiveMarkerDraft = {
        projectOpen: false,
        activeStartedAtMs: undefined,
        lastProjectId: undefined,
        lastProjectName: undefined,
        loadingPlugins: new Map<string, SafeStartPluginEntry>(),
    };

    const persistActiveMarker = (): void => {
        writeFileAtomicSync(markerPath, JSON.stringify(buildActiveMarker(active, now)));
    };

    return {
        getLaunchState: () => ({
            crashMarker: pendingCrashMarker,
            requestedByLaunch: pendingRequestedByLaunch,
        }),

        getLastCrashMarker: () => lastCrashMarker,

        noteLaunchSafeStartRequested: () => {
            if (!launchDismissed && !hasProjectOpenStarted) {
                pendingRequestedByLaunch = true;
            }
        },

        dismissLaunchState: () => {
            launchDismissed = true;
            pendingCrashMarker = null;
            pendingRequestedByLaunch = false;
            if (!active.projectOpen && active.loadingPlugins.size === 0) {
                unlinkMarkerIfExists(markerPath);
            }
        },

        beginProjectOpen: (input) => {
            hasProjectOpenStarted = true;
            launchDismissed = true;
            pendingCrashMarker = null;
            pendingRequestedByLaunch = false;
            active.projectOpen = true;
            active.lastProjectId = normalizeOptionalString(input?.projectId);
            active.lastProjectName = normalizeOptionalString(input?.projectName);
            persistActiveMarker();
        },

        endProjectOpen: () => {
            active.projectOpen = false;
            if (!clearMarkerWhenIdle(markerPath, active)) {
                persistActiveMarker();
            }
        },

        beginPluginLoad: (entry) => {
            active.loadingPlugins.set(entry.instanceId, {
                instanceId: entry.instanceId,
                pluginId: entry.pluginId,
                pluginName: entry.pluginName,
            });
            persistActiveMarker();
        },

        endPluginLoad: (instanceId) => {
            if (!active.loadingPlugins.delete(instanceId)) {
                return;
            }
            if (!clearMarkerWhenIdle(markerPath, active)) {
                persistActiveMarker();
            }
        },

        promoteActiveMarkerOnRendererCrash: () => {
            if (!active.projectOpen && active.loadingPlugins.size === 0) {
                return;
            }
            pendingCrashMarker = buildActiveMarker(active, now);
            lastCrashMarker = pendingCrashMarker;
            active.projectOpen = false;
            active.loadingPlugins.clear();
            active.activeStartedAtMs = undefined;
            active.lastProjectId = undefined;
            active.lastProjectName = undefined;
            launchDismissed = false;
            hasProjectOpenStarted = false;
        },
    };
};
