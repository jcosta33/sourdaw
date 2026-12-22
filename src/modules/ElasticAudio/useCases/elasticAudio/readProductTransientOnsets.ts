import { readTransientOnsetSource } from './readTransientOnsetSource';
import { PRODUCT_MAX_CHANNEL_SAMPLES } from './transientSourceLimits';

/** Product detection keeps its own channel-sample limit, independently of analysis queries. */
export function readProductTransientOnsets(
    input: Parameters<typeof readTransientOnsetSource>[0]
): ReturnType<typeof readTransientOnsetSource> {
    return readTransientOnsetSource(input, PRODUCT_MAX_CHANNEL_SAMPLES);
}
