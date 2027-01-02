import {
    SAFE_START_BEGIN_PLUGIN_LOAD_CHANNEL,
    SAFE_START_BEGIN_PROJECT_OPEN_CHANNEL,
    SAFE_START_DISMISS_CHANNEL,
    SAFE_START_END_PLUGIN_LOAD_CHANNEL,
    SAFE_START_END_PROJECT_OPEN_CHANNEL,
    SAFE_START_GET_LAUNCH_STATE_CHANNEL,
} from '../channels.js';
import { withTrustedSender, type IpcMainLike } from '../router.js';

import type {
    SafeStartMarkerStore,
    SafeStartPluginEntry,
    SafeStartProjectOpenInput,
} from '../safeStartMarker.js';
import type { TrustGuard } from './inputs.js';

const MAX_SAFE_START_STRING_LENGTH = 512;

export type RegisterSafeStartChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    readonly store: SafeStartMarkerStore;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
};

const readOwnField = (record: Record<string, unknown>, key: string): unknown =>
    Object.hasOwn(record, key) ? record[key] : undefined;

const requireBoundedNonEmptyString = (value: unknown, label: string): string => {
    if (
        typeof value !== 'string' ||
        value.trim().length === 0 ||
        value.length > MAX_SAFE_START_STRING_LENGTH
    ) {
        throw new TypeError(`${label} must be a non-empty string within ${String(MAX_SAFE_START_STRING_LENGTH)} chars`);
    }
    return value;
};

const optionalBoundedNonEmptyString = (value: unknown, label: string): string | undefined => {
    if (value === undefined) {
        return undefined;
    }
    return requireBoundedNonEmptyString(value, label);
};

const parseProjectOpenInput = (value: unknown): SafeStartProjectOpenInput | undefined => {
    if (value === undefined) {
        return undefined;
    }
    if (!isPlainObject(value)) {
        throw new TypeError('safeStart.beginProjectOpen input must be an object');
    }
    for (const key of Object.keys(value)) {
        if (!Object.hasOwn(value, key) || (key !== 'projectId' && key !== 'projectName')) {
            throw new TypeError(`safeStart.beginProjectOpen received unexpected field ${key}`);
        }
    }
    const projectId = optionalBoundedNonEmptyString(readOwnField(value, 'projectId'), 'projectId');
    const projectName = optionalBoundedNonEmptyString(readOwnField(value, 'projectName'), 'projectName');
    const parsed: { projectId?: string; projectName?: string } = {};
    if (projectId !== undefined) {
        parsed.projectId = projectId;
    }
    if (projectName !== undefined) {
        parsed.projectName = projectName;
    }
    return parsed;
};

const parsePluginLoadInput = (value: unknown): SafeStartPluginEntry => {
    if (!isPlainObject(value)) {
        throw new TypeError('safeStart.beginPluginLoad input must be an object');
    }
    for (const key of Object.keys(value)) {
        if (
            !Object.hasOwn(value, key) ||
            (key !== 'instanceId' && key !== 'pluginId' && key !== 'pluginName')
        ) {
            throw new TypeError(`safeStart.beginPluginLoad received unexpected field ${key}`);
        }
    }
    return {
        instanceId: requireBoundedNonEmptyString(readOwnField(value, 'instanceId'), 'instanceId'),
        pluginId: requireBoundedNonEmptyString(readOwnField(value, 'pluginId'), 'pluginId'),
        pluginName: requireBoundedNonEmptyString(readOwnField(value, 'pluginName'), 'pluginName'),
    };
};

const parseEndPluginLoadInput = (value: unknown): string =>
    requireBoundedNonEmptyString(value, 'safeStart.endPluginLoad instanceId');

export const registerSafeStartChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    store,
}: RegisterSafeStartChannelsInput): void => {
    ipcMain.handle(
        SAFE_START_GET_LAUNCH_STATE_CHANNEL,
        withTrustedSender('safeStart.getLaunchState', isTrustedFrameUrl, () => store.getLaunchState())
    );
    ipcMain.handle(
        SAFE_START_DISMISS_CHANNEL,
        withTrustedSender('safeStart.dismiss', isTrustedFrameUrl, () => {
            store.dismissLaunchState();
        })
    );
    ipcMain.handle(
        SAFE_START_BEGIN_PROJECT_OPEN_CHANNEL,
        withTrustedSender('safeStart.beginProjectOpen', isTrustedFrameUrl, (input) => {
            store.beginProjectOpen(parseProjectOpenInput(input));
        })
    );
    ipcMain.handle(
        SAFE_START_END_PROJECT_OPEN_CHANNEL,
        withTrustedSender('safeStart.endProjectOpen', isTrustedFrameUrl, () => {
            store.endProjectOpen();
        })
    );
    ipcMain.handle(
        SAFE_START_BEGIN_PLUGIN_LOAD_CHANNEL,
        withTrustedSender('safeStart.beginPluginLoad', isTrustedFrameUrl, (input) => {
            store.beginPluginLoad(parsePluginLoadInput(input));
        })
    );
    ipcMain.handle(
        SAFE_START_END_PLUGIN_LOAD_CHANNEL,
        withTrustedSender('safeStart.endPluginLoad', isTrustedFrameUrl, (instanceId) => {
            store.endPluginLoad(parseEndPluginLoadInput(instanceId));
        })
    );
};
