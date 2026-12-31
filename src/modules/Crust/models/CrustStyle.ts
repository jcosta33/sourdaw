import { type CrustAlgorithm, type CrustPatch } from './CrustPatch';

export type CrustStyle = CrustPatch['style'];

/** PLAY `style` → SHAPE `algorithm`, matching `Algorithm::from_style_index`. */
const STYLE_TO_ALGORITHM = {
    transparent: 'transparent',
    punchy: 'punchy',
    loud: 'wall',
} as const satisfies Record<CrustStyle, CrustAlgorithm>;

export function algorithmOfStyle(style: CrustStyle): (typeof STYLE_TO_ALGORITHM)[CrustStyle] {
    return STYLE_TO_ALGORITHM[style];
}

export function isCrustStyle(value: string): value is CrustStyle {
    return Object.hasOwn(STYLE_TO_ALGORITHM, value);
}

/** The style that stands for a running algorithm, or null where no style picks it. */
export function styleFromAlgorithm(algorithm: CrustAlgorithm): CrustStyle | null {
    const styles = Object.keys(STYLE_TO_ALGORITHM).filter(isCrustStyle);

    return styles.find((style) => STYLE_TO_ALGORITHM[style] === algorithm) ?? null;
}
