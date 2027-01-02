import { isOfficialReleaseUrl } from './appUpdateUrl.js';
import {
    APP_UPDATE_CHECK_CHANNEL,
    APP_UPDATE_OPEN_RELEASE_CHANNEL,
    type AppUpdateCheckOptions,
    type AppUpdateCheckResult,
    type SourdawBridge,
} from './channels.js';

import type { RendererIpc } from './bridge.js';

const CHECK_ERROR = 'appUpdate.check returned an unsupported payload';
const OPTIONS_ERROR = 'appUpdate.check expects an options object';
const OPEN_ERROR = 'appUpdate.openReleasePage returned a non-boolean payload';

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
};

const readOwnField = (record: Record<string, unknown>, key: string): unknown =>
    Object.hasOwn(record, key) ? record[key] : undefined;

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

const normalizeCheckOptions = (options: unknown): AppUpdateCheckOptions | undefined => {
    if (options === undefined) {
        return undefined;
    }
    if (!isPlainObject(options)) {
        throw new TypeError(OPTIONS_ERROR);
    }
    const manual = readOwnField(options, 'manual');
    if (manual !== undefined && typeof manual !== 'boolean') {
        throw new TypeError('appUpdate.check manual option must be a boolean');
    }
    return { manual: manual === true };
};

const asUpdateAvailableResult = (value: Record<string, unknown>): AppUpdateCheckResult => {
    const currentVersion = readOwnField(value, 'currentVersion');
    const latestVersion = readOwnField(value, 'latestVersion');
    const releaseUrl = readOwnField(value, 'releaseUrl');
    const summaryLines = readOwnField(value, 'summaryLines');
    const projectFormatNotice = readOwnField(value, 'projectFormatNotice');
    const publishedAt = readOwnField(value, 'publishedAt');
    if (
        !isNonEmptyString(currentVersion) ||
        !isNonEmptyString(latestVersion) ||
        !isOfficialReleaseUrl(releaseUrl) ||
        !Array.isArray(summaryLines) ||
        !summaryLines.every((line) => typeof line === 'string') ||
        (projectFormatNotice !== undefined && typeof projectFormatNotice !== 'string') ||
        (publishedAt !== undefined && typeof publishedAt !== 'string')
    ) {
        throw new TypeError(CHECK_ERROR);
    }
    const result: {
        status: 'update-available';
        currentVersion: string;
        latestVersion: string;
        releaseUrl: string;
        summaryLines: readonly string[];
        projectFormatNotice?: string;
        publishedAt?: string;
    } = {
        status: 'update-available',
        currentVersion,
        latestVersion,
        releaseUrl,
        summaryLines,
    };
    if (projectFormatNotice !== undefined) {
        result.projectFormatNotice = projectFormatNotice;
    }
    if (publishedAt !== undefined) {
        result.publishedAt = publishedAt;
    }
    return result;
};

const asAppUpdateCheckResult = (value: unknown): AppUpdateCheckResult => {
    if (!isPlainObject(value)) {
        throw new TypeError(CHECK_ERROR);
    }
    const status = readOwnField(value, 'status');
    if (status === 'throttled' || status === 'unavailable') {
        return { status };
    }
    if (status === 'up-to-date') {
        const currentVersion = readOwnField(value, 'currentVersion');
        if (isNonEmptyString(currentVersion)) {
            return { status, currentVersion };
        }
        throw new TypeError(CHECK_ERROR);
    }
    if (status === 'update-available') {
        return asUpdateAvailableResult(value);
    }
    throw new TypeError(CHECK_ERROR);
};

export const createAppUpdateBridge = (ipc: RendererIpc): SourdawBridge['appUpdate'] => ({
    check: async (options) => {
        const normalized = normalizeCheckOptions(options);
        let payload: unknown;
        if (normalized === undefined) {
            payload = await ipc.invoke(APP_UPDATE_CHECK_CHANNEL);
        } else {
            payload = await ipc.invoke(APP_UPDATE_CHECK_CHANNEL, normalized);
        }
        return asAppUpdateCheckResult(payload);
    },
    openReleasePage: async (url) => {
        if (!isOfficialReleaseUrl(url)) {
            return false;
        }
        const opened: unknown = await ipc.invoke(APP_UPDATE_OPEN_RELEASE_CHANNEL, url);
        if (typeof opened !== 'boolean') {
            throw new TypeError(OPEN_ERROR);
        }
        return opened;
    },
});
