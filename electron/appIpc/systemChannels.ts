import {
    PATHS_JOIN_CHANNEL,
    PATHS_SAMPLES_BASE_CHANNEL,
    SYSTEM_GPU_MEMORY_BUDGET_CHANNEL,
    SYSTEM_TOTAL_MEMORY_CHANNEL,
    type GpuMemoryBudget,
} from '../channels.js';
import { withTrustedSender, type IpcMainLike } from '../router.js';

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
    /** Where bundled sample content is reachable from the renderer. */
    readonly samplesBaseUrl: string;
    /** `node:path`'s `join`. Injected so the specs do not depend on the host OS. */
    readonly join: (...segments: string[]) => string;
};

export const registerPathChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    samplesBaseUrl,
    join,
}: RegisterPathChannelsInput): void => {
    ipcMain.handle(
        PATHS_SAMPLES_BASE_CHANNEL,
        withTrustedSender('paths.samplesBase', isTrustedFrameUrl, () => samplesBaseUrl)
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
