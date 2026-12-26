import { engineCount } from './FermenterEngineCount';

/** The unison voices the engine plays for a stored count (`unison_voices` in `layer.rs`). */
export function effectiveUnisonVoices(stored: number): number {
    return engineCount(stored, 16);
}
