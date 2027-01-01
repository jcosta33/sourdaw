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
            const [paths, retryQuarantined] = asPositionalArguments(args);
            if (!isStringList(paths)) {
                throw new TypeError(`${SCAN_PLUGINS} expects a list of paths`);
            }
            if (retryQuarantined !== undefined && typeof retryQuarantined !== 'boolean') {
                throw new TypeError(`${SCAN_PLUGINS} expects retry_quarantined to be a boolean`);
            }
            // Omitted rather than sent as `false`/`undefined`: keeps the ordinary
            // scan call's request shape identical to before this flag existed.
            return supervisor.scan(retryQuarantined === true ? { paths, retryQuarantined: true } : { paths });
        })
    );
};
