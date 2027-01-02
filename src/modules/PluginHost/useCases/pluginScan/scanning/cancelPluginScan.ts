import { cancelPluginScan as cancelNativePluginScan } from '../../../repositories/pluginBridge/cancelPluginScan';

import { markActiveScanCancelled } from './scanCancellation';

export async function cancelPluginScan(): Promise<boolean> {
    const marked = markActiveScanCancelled();
    const cancelledNative = await cancelNativePluginScan();
    return marked || cancelledNative;
}
