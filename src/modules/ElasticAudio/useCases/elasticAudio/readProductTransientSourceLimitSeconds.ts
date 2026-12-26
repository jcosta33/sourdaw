import { MAX_SOURCE_SECONDS, PRODUCT_MAX_CHANNEL_SAMPLES } from './transientSourceLimits';
import { transientSourceLimitSeconds, type TransientSourceFormat } from './transientSourceLimitSeconds';

export function readProductTransientSourceLimitSeconds(format: TransientSourceFormat): number {
    return transientSourceLimitSeconds(format, MAX_SOURCE_SECONDS, PRODUCT_MAX_CHANNEL_SAMPLES);
}
