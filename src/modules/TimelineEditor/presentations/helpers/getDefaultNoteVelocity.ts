import { preferencesStore } from '#/modules/Preferences/stores';

/**
 * Velocity for a created note when the preferences store holds no value yet.
 * Mirrors `defaultPreferences.defaultVelocity`; the store normally supplies
 * the user's Default Velocity preference.
 */
const FALLBACK_NOTE_VELOCITY = 100;

/**
 * Default Velocity preference for every note created without an explicit
 * velocity — step entry, chord stamp, paint, click stamp, and drag draw.
 * Read at gesture time so a preference edit reaches the next created note
 * without re-mounting the editor.
 */
export const getDefaultNoteVelocity = (): number => preferencesStore.value?.defaultVelocity ?? FALLBACK_NOTE_VELOCITY;
