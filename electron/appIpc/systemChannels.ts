import {
    PATHS_JOIN_CHANNEL,
    PATHS_SAMPLES_BASE_CHANNEL,
    SYSTEM_GPU_MEMORY_BUDGET_CHANNEL,
    SYSTEM_TOTAL_MEMORY_CHANNEL,
    type GpuMemoryBudget,
} from '../channels.js';
import { senderFrameUrl, withTrustedSender, withTrustedSenderEvent, type IpcMainLike } from '../router.js';
import { normalizeOrigin } from '../security.js';

import { isStringList, type TrustGuard } from './inputs.js';

export type RegisterSystemChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    /** `os.totalmem`. Injected so the specs do not depend on the host machine. */
    readonly totalMemoryBytes: () => number;
    /** The native addon's GPU memory read, answering unknown when no addon is loaded. */
    readonly gpuMemoryBudget: () => GpuMemoryBudget;
};

export const registerSystemChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    totalMemoryBytes,
    gpuMemoryBudget,
}: RegisterSystemChannelsInput): void => {
    ipcMain.handle(
        SYSTEM_TOTAL_MEMORY_CHANNEL,
        withTrustedSender('system.totalMemoryBytes', isTrustedFrameUrl, () => totalMemoryBytes())
    );
    ipcMain.handle(
        SYSTEM_GPU_MEMORY_BUDGET_CHANNEL,
        withTrustedSender('system.gpuMemoryBudgetBytes', isTrustedFrameUrl, () => gpuMemoryBudget())
    );
};

export type RegisterPathChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    /** `node:path`'s `join`. Injected so the specs do not depend on the host OS. */
    readonly join: (...segments: string[]) => string;
};

export const registerPathChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    join,
}: RegisterPathChannelsInput): void => {
    ipcMain.handle(
        PATHS_SAMPLES_BASE_CHANNEL,
        withTrustedSenderEvent('paths.samplesBase', isTrustedFrameUrl, (event) => {
            const frameUrl = senderFrameUrl(event);
            const origin = normalizeOrigin(frameUrl);
            if (origin === undefined || !isTrustedFrameUrl(frameUrl)) {
                throw new Error('paths.samplesBase rejected: the sender frame is not the application');
            }
            return `${origin}/samples`;
        })
    );

    ipcMain.handle(
        PATHS_JOIN_CHANNEL,
        withTrustedSender('paths.join', isTrustedFrameUrl, (segments) => {
            if (!isStringList(segments)) {
                throw new TypeError('paths.join expects string segments');
            }
            return join(...segments);
        })
    );
};
