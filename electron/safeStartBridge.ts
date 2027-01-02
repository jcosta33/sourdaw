import {
    SAFE_START_BEGIN_PLUGIN_LOAD_CHANNEL,
    SAFE_START_BEGIN_PROJECT_OPEN_CHANNEL,
    SAFE_START_DISMISS_CHANNEL,
    SAFE_START_END_PLUGIN_LOAD_CHANNEL,
    SAFE_START_END_PROJECT_OPEN_CHANNEL,
    SAFE_START_GET_LAUNCH_STATE_CHANNEL,
    type SafeStartLaunchState,
    type SafeStartMarker,
    type SafeStartPluginEntry,
    type SourdawBridge,
} from './channels.js';

import type { RendererIpc } from './bridge.js';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

const asPluginEntry = (value: unknown): SafeStartPluginEntry | null => {
    if (!isPlainObject(value)) {
        return null;
    }
    const instanceId: unknown = Reflect.get(value, 'instanceId');
    const pluginId: unknown = Reflect.get(value, 'pluginId');
    const pluginName: unknown = Reflect.get(value, 'pluginName');
    if (!isNonEmptyString(instanceId) || !isNonEmptyString(pluginId) || !isNonEmptyString(pluginName)) {
        return null;
    }
    return { instanceId, pluginId, pluginName };
};

const asCrashMarker = (value: unknown): SafeStartMarker | null => {
    if (!isPlainObject(value) || Reflect.get(value, 'version') !== 1) {
        return null;
    }
    const startedAtMs: unknown = Reflect.get(value, 'startedAtMs');
    const projectOpen: unknown = Reflect.get(value, 'projectOpen');
    const projectId: unknown = Reflect.get(value, 'projectId');
    const projectName: unknown = Reflect.get(value, 'projectName');
    const rawPlugins: unknown = Reflect.get(value, 'loadingPlugins');
    if (
        typeof startedAtMs !== 'number' ||
        !Number.isFinite(startedAtMs) ||
        startedAtMs < 0 ||
        typeof projectOpen !== 'boolean' ||
        (projectId !== undefined && !isNonEmptyString(projectId)) ||
        (projectName !== undefined && !isNonEmptyString(projectName)) ||
        !Array.isArray(rawPlugins)
    ) {
        return null;
    }
    const loadingPlugins: SafeStartPluginEntry[] = [];
    for (const rawEntry of rawPlugins) {
        const entry = asPluginEntry(rawEntry);
        if (entry === null) {
            return null;
        }
        loadingPlugins.push(entry);
    }
    return {
        version: 1,
        startedAtMs,
        projectOpen,
        ...(projectId !== undefined ? { projectId } : {}),
        ...(projectName !== undefined ? { projectName } : {}),
        loadingPlugins,
    };
};

const asLaunchState = (value: unknown): SafeStartLaunchState => {
    if (!isPlainObject(value)) {
        throw new TypeError('safeStart.getLaunchState returned an unsupported payload');
    }
    const requestedByLaunch: unknown = Reflect.get(value, 'requestedByLaunch');
    const rawMarker: unknown = Reflect.get(value, 'crashMarker');
    if (typeof requestedByLaunch !== 'boolean') {
        throw new TypeError('safeStart.getLaunchState returned an unsupported payload');
    }
    if (rawMarker === null) {
        return { crashMarker: null, requestedByLaunch };
    }
    const crashMarker = asCrashMarker(rawMarker);
    if (crashMarker === null) {
        throw new TypeError('safeStart.getLaunchState returned an unsupported payload');
    }
    return { crashMarker, requestedByLaunch };
};

export const createSafeStartBridge = (ipc: RendererIpc): SourdawBridge['safeStart'] => ({
    getLaunchState: async () => asLaunchState(await ipc.invoke(SAFE_START_GET_LAUNCH_STATE_CHANNEL)),
    dismiss: async () => {
        await ipc.invoke(SAFE_START_DISMISS_CHANNEL);
    },
    beginProjectOpen: async (input) => {
        await ipc.invoke(SAFE_START_BEGIN_PROJECT_OPEN_CHANNEL, input);
    },
    endProjectOpen: async () => {
        await ipc.invoke(SAFE_START_END_PROJECT_OPEN_CHANNEL);
    },
    beginPluginLoad: async (input) => {
        await ipc.invoke(SAFE_START_BEGIN_PLUGIN_LOAD_CHANNEL, input);
    },
    endPluginLoad: async (instanceId) => {
        await ipc.invoke(SAFE_START_END_PLUGIN_LOAD_CHANNEL, instanceId);
    },
});
