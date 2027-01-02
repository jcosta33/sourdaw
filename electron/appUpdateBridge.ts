import { isOfficialReleaseUrl } from './appUpdateUrl.js';
import {
    APP_UPDATE_CHECK_CHANNEL,
    APP_UPDATE_OPEN_RELEASE_CHANNEL,
    type AppUpdateCheckResult,
    type SourdawBridge,
} from './channels.js';

import type { RendererIpc } from './bridge.js';

const CHECK_ERROR = 'appUpdate.check returned an unsupported payload';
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
        return {
            status,
            currentVersion,
            latestVersion,
            releaseUrl,
            summaryLines,
            ...(projectFormatNotice !== undefined ? { projectFormatNotice } : {}),
            ...(publishedAt !== undefined ? { publishedAt } : {}),
        };
    }
    throw new TypeError(CHECK_ERROR);
};

export const createAppUpdateBridge = (ipc: RendererIpc): SourdawBridge['appUpdate'] => ({
    check: async (options) => asAppUpdateCheckResult(await ipc.invoke(APP_UPDATE_CHECK_CHANNEL, options)),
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
