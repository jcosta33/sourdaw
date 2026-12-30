/** A lane or track colour as the graph draws it: pulled toward the theme's mark ink so it reads on the lane. */
export const buildLineColor = (color: string): string =>
    `color-mix(in oklab, ${color} 62%, var(--color-mixer-track-mark-mix))`;
