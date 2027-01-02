import { PLUGIN_SCAN_CANCEL_CHANNEL } from '../channels.js';
import { commandChannel, SCAN_PLUGINS } from '../commands.js';
import { asPositionalArguments, withTrustedSender, type IpcMainLike } from '../router.js';

import { isStringList, type TrustGuard } from './inputs.js';

import type { ScanSupervisor } from '../scan.js';

export type RegisterScanCommandInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    readonly supervisor: ScanSupervisor;
    readonly acceptsCommand?: (command: string) => boolean;
};

export const registerScanCommand = ({
    ipcMain,
    isTrustedFrameUrl,
    supervisor,
    acceptsCommand,
}: RegisterScanCommandInput): void => {
    ipcMain.handle(
        commandChannel(SCAN_PLUGINS),
        withTrustedSender(SCAN_PLUGINS, isTrustedFrameUrl, async (args) => {
            if (acceptsCommand !== undefined && !acceptsCommand(SCAN_PLUGINS)) {
                throw new Error(`${SCAN_PLUGINS} rejected: the application is shutting down`);
            }
            const [paths, retryQuarantined, startOffset] = asPositionalArguments(args);
            if (!isStringList(paths)) {
                throw new TypeError(`${SCAN_PLUGINS} expects a list of paths`);
            }
            if (retryQuarantined !== undefined && typeof retryQuarantined !== 'boolean') {
                throw new TypeError(`${SCAN_PLUGINS} expects retry_quarantined to be a boolean`);
            }
            if (
                startOffset !== undefined &&
                (typeof startOffset !== 'number' ||
                    !Number.isSafeInteger(startOffset) ||
                    startOffset < 0 ||
                    startOffset > 0xffff_ffff)
            ) {
                throw new TypeError(`${SCAN_PLUGINS} expects start_offset to be a non-negative integer`);
            }
            // Omitted rather than sent as `false`/`undefined`: keeps the ordinary
            // scan call's request shape identical to before this flag existed.
            const request: { paths: readonly string[]; retryQuarantined?: boolean; startOffset?: number } = { paths };
            if (retryQuarantined === true) {
                request.retryQuarantined = true;
            }
            if (startOffset !== undefined) {
                request.startOffset = startOffset;
            }
            return supervisor.scan(request);
        })
    );

    ipcMain.handle(
        PLUGIN_SCAN_CANCEL_CHANNEL,
        withTrustedSender(PLUGIN_SCAN_CANCEL_CHANNEL, isTrustedFrameUrl, () => supervisor.cancel())
    );
};
