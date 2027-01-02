import { cancelPluginScan as cancelNativePluginScan } from '../../../repositories/pluginBridge/cancelPluginScan';

import { scanCancellation } from './scanCancellation';

export async function cancelPluginScan(): Promise<boolean> {
    const marked = scanCancellation.markCancelled();
    const cancelledNative = await cancelNativePluginScan();
    return marked || cancelledNative;
}
