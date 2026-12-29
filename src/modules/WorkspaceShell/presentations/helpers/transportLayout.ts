/** Up to this width the title row is compact, while the transport row is still full. */
const COMPACT_TITLE_MAX_WIDTH = 1199;
/** Up to this width the transport row drops Ripple, Follow and the output; the playback options keep them. */
const COMPACT_TRANSPORT_MAX_WIDTH = 1179;
/** Below this width the transport row has room for Loop alone; the other toggles are in the playback options. */
const NARROW_TRANSPORT_MAX_WIDTH = 999;

export type TransportLayout = 'wide' | 'compact-title' | 'compact' | 'narrow';

export const readTransportLayout = (): TransportLayout => {
    if (typeof window === 'undefined') {
        return 'wide';
    }
    const width = window.innerWidth;
    if (width <= 0 || width > COMPACT_TITLE_MAX_WIDTH) {
        return 'wide';
    }
    if (width > COMPACT_TRANSPORT_MAX_WIDTH) {
        return 'compact-title';
    }
    if (width > NARROW_TRANSPORT_MAX_WIDTH) {
        return 'compact';
    }
    return 'narrow';
};
