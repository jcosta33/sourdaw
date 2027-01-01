import { DEFAULT_PAN_LAW_DB, type PanLawDb } from '#/utils/audioLevelLaw';

/**
 * Current project-wide pan law (`0`, `-3`, `-4.5`, or `-6` dB), as last applied
 * to the live audio engine and native live graph session.
 *
 * Seeded with `DEFAULT_PAN_LAW_DB` (`-3` dB), matching Web Audio's
 * `StereoPannerNode` and the native timeline's default `PanLaw::Minus3Db`.
 */
export const panLawState: { panLawDb: PanLawDb } = { panLawDb: DEFAULT_PAN_LAW_DB };
