/**
 * Muted industrial color presets for tracks&clips.
 * oklch with low chroma (0.08–0.10) ensures desaturated, professional feel.
 */
export const NAMED_TRACK_COLORS = [
    { name: 'steel blue', value: 'oklch(0.42 0.07 250)' },
    { name: 'muted coral', value: 'oklch(0.40 0.07 20)' },
    { name: 'sage green', value: 'oklch(0.42 0.07 150)' },
    { name: 'dusty amber', value: 'oklch(0.42 0.07 70)' },
    { name: 'muted plum', value: 'oklch(0.40 0.06 300)' },
    { name: 'dusty rose', value: 'oklch(0.40 0.06 340)' },
    { name: 'slate teal', value: 'oklch(0.42 0.06 200)' },
    { name: 'warm terracotta', value: 'oklch(0.41 0.07 45)' },
    { name: 'muted mint', value: 'oklch(0.42 0.06 170)' },
    { name: 'muted indigo', value: 'oklch(0.40 0.06 270)' },
    { name: 'olive sage', value: 'oklch(0.41 0.06 110)' },
    { name: 'muted brick', value: 'oklch(0.40 0.07 0)' },
];

export const TRACK_COLOR_PRESETS = NAMED_TRACK_COLORS.map((color) => color.value);

/** The track colours as a menu's chips, each named after its colour. */
export const TRACK_COLOR_SWATCHES = NAMED_TRACK_COLORS.map(({ name, value }) => ({
    value,
    label: `Set color ${name}`,
}));

export const CLIP_COLOR_PRESETS = [
    'oklch(0.42 0.07 250)', // steel blue
    'oklch(0.40 0.07 20)', // muted coral
    'oklch(0.42 0.07 150)', // sage green
    'oklch(0.42 0.07 70)', // dusty amber
    'oklch(0.40 0.06 300)', // muted plum
    'oklch(0.40 0.06 340)', // dusty rose
    'oklch(0.42 0.06 200)', // slate teal
    'oklch(0.41 0.07 45)', // warm terracotta
];
