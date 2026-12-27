import { type Clip } from '../models/Track';

/** Copies only `true` values of `skipMicroFadeIn`/`skipMicroFadeOut`, leaving false/absent keys omitted. */
export function applySkipMicroFadeFlags(value: Record<string, unknown>, clip: Clip): void {
    for (const key of ['skipMicroFadeIn', 'skipMicroFadeOut'] as const) {
        if (value[key] === true) {
            clip[key] = true;
        }
    }
}
