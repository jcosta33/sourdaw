const COMPACT_TRANSPORT_MAX_WIDTH = 1199;
/** Below this width the transport row has room for Loop alone; the other toggles are in its settings. */
const NARROW_TRANSPORT_MAX_WIDTH = 999;

export type TransportLayout = 'wide' | 'compact' | 'narrow';

export const readTransportLayout = (): TransportLayout => {
    if (typeof window === 'undefined') {
        return 'wide';
    }
    const width = window.innerWidth;
    if (width <= 0 || width > COMPACT_TRANSPORT_MAX_WIDTH) {
        return 'wide';
    }
    if (width > NARROW_TRANSPORT_MAX_WIDTH) {
        return 'compact';
    }
    return 'narrow';
};
