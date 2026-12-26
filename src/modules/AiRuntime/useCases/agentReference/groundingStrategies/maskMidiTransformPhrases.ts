import { getMidiTransformDescriptors } from '#/modules/Command/stores';

import { escapeRegExp } from '../../../transformers/escapeRegExp';

/** Phrases that name a thing other than a chord to add, though they hold the word chord. No command adds one. */
const NON_CHORD_PHRASES = ['chord track', 'chord tracks'];

/**
 * The text with every phrase that holds the word chord yet asks for no chord add blanked: the intent
 * phrases of a registered MIDI transform ("chord progression", "backing chords"), which the compiler
 * expands as a command of its own, and "chord track".
 */
export function maskMidiTransformPhrases(text: string): string {
    const phrases = [
        ...getMidiTransformDescriptors().flatMap((descriptor) => descriptor.intentPhrases),
        ...NON_CHORD_PHRASES,
    ];
    return phrases.reduce(
        (result, phrase) =>
            result.replaceAll(
                new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(phrase)}(?![\\p{L}\\p{N}])`, 'giu'),
                (found) => ' '.repeat(found.length)
            ),
        text
    );
}
