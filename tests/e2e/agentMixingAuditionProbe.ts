import { type Page } from '@playwright/test';

import { installAuditionDatingProbe } from './agentMixingAuditionDatingProbe';
import { installAuditionFailureReceiptProbe } from './agentMixingAuditionFailureReceiptProbe';
import { installAuditionOutputProbe } from './agentMixingAuditionOutputProbe';
import { auditionProcessorSource } from './agentMixingAuditionProcessors';

/** Actual browser software output; this deliberately makes no physical-device claim. */
export async function installOutputProbe(page: Page, confirmationId: string): Promise<void> {
    const processorSource = auditionProcessorSource(page.url());
    await installAuditionOutputProbe(page, { id: confirmationId, processorSource });
    await installAuditionDatingProbe(page);
    await installAuditionFailureReceiptProbe(page);
}
