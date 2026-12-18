import { getMidiTransformDescriptors } from '#/modules/Command/stores';

import { escapeRegExp } from './escapeRegExp';

/**
 * The text with every intent phrase of a registered MIDI transform ("chord progression", "backing
 * chords") blanked. A transform is a command of its own that the compiler expands, so the chord words
 * inside its phrase never ask for a chord add.
 */
export function maskMidiTransformPhrases(text: string): string {
    const phrases = getMidiTransformDescriptors().flatMap((descriptor) => descriptor.intentPhrases);
    return phrases.reduce(
        (result, phrase) =>
            result.replaceAll(
                new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(phrase)}(?![\\p{L}\\p{N}])`, 'giu'),
                (found) => ' '.repeat(found.length)
            ),
        text
    );
}
