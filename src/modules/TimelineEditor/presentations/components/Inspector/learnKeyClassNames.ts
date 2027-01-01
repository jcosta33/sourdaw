/*
 * The MIDI learn key draws no surface at rest, and its letter sits 7.5px inside its 24px button.
 * These margins put the letter, not the button, on the box's inner edge.
 */

/** For a key, or the row it opens, on the left of its box. */
export const LEARN_KEY_LEADING_CLASS_NAME = '-ml-[7.5px]';

/** For a key, or the row it closes, on the right of its box. */
export const LEARN_KEY_TRAILING_CLASS_NAME = '-mr-[7.5px]';
