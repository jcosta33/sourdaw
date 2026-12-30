// The browser rounds a fraction of a pixel up or down with the knob's position, so 1.5 would show unequal pointers.
const FINE_POINTER = { width: 2, length: '34%' } as const;

const DEVICE_SMALL_KNOB = { px: 36, ring: 3, pointer: FINE_POINTER } as const;

/** Each size's width, the ring its cap leaves uncovered for the value arc, and its pointer. */
export const KNOB_SIZES = {
    strip: { px: 25, ring: 3, pointer: FINE_POINTER },
    sm: { px: 24, ring: 2, pointer: FINE_POINTER },
    md: { px: 32, ring: 3, pointer: FINE_POINTER },
    lg: { px: 40, ring: 3, pointer: FINE_POINTER },
    xl: { px: 72, ring: 3, pointer: { width: 3, length: '25%' } },
    'panel-xs': DEVICE_SMALL_KNOB,
    card: DEVICE_SMALL_KNOB,
    'panel-sm': { px: 38, ring: 3, pointer: FINE_POINTER },
    panel: { px: 56, ring: 4, pointer: FINE_POINTER },
    'panel-lg': { px: 78, ring: 5, pointer: FINE_POINTER },
} as const;

export type KnobSize = keyof typeof KNOB_SIZES;
