import { type OpposingVibeQuality } from './readOpposingVibeQualities';
import { vibeCharactersOppose } from './vibeCharactersOppose';

/** The characters, in request order, that oppose another requested character. */
export function readContestedVibeCharacters(
    descriptors: readonly string[],
    opposing: readonly OpposingVibeQuality[]
): string[] {
    return descriptors.filter((descriptor) =>
        descriptors.some((other) => vibeCharactersOppose(opposing, descriptor, other))
    );
}
