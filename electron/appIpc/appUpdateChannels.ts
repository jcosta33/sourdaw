import { isOfficialReleaseUrl } from '../appUpdateUrl.js';
import {
    APP_UPDATE_CHECK_CHANNEL,
    APP_UPDATE_OPEN_RELEASE_CHANNEL,
    type AppUpdateCheckOptions,
    type AppUpdateCheckResult,
} from '../channels.js';
import { withTrustedSender, type IpcMainLike } from '../router.js';

import type { TrustGuard } from './inputs.js';

export type RegisterAppUpdateChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    readonly checkForUpdate: (options: AppUpdateCheckOptions) => Promise<AppUpdateCheckResult>;
    readonly openExternal: (url: string) => Promise<void>;
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
};

const parseCheckOptions = (rawOptions: unknown): AppUpdateCheckOptions => {
    if (rawOptions === undefined) {
        return { manual: false };
    }
    if (!isPlainRecord(rawOptions)) {
        throw new TypeError('appUpdate.check expects an options object');
    }
    const manual = Object.hasOwn(rawOptions, 'manual') ? rawOptions.manual : undefined;
    if (manual !== undefined && typeof manual !== 'boolean') {
        throw new TypeError('appUpdate.check manual option must be a boolean');
    }
    return { manual: manual === true };
};

export const registerAppUpdateChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    checkForUpdate,
    openExternal,
}: RegisterAppUpdateChannelsInput): void => {
    ipcMain.handle(
        APP_UPDATE_CHECK_CHANNEL,
        withTrustedSender('appUpdate.check', isTrustedFrameUrl, (rawOptions) =>
            checkForUpdate(parseCheckOptions(rawOptions))
        )
    );

    ipcMain.handle(
        APP_UPDATE_OPEN_RELEASE_CHANNEL,
        withTrustedSender('appUpdate.openReleasePage', isTrustedFrameUrl, async (rawUrl): Promise<boolean> => {
            if (!isOfficialReleaseUrl(rawUrl)) {
                return false;
            }
            await openExternal(rawUrl);
            return true;
        })
    );
};
