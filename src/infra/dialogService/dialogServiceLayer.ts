/**
 * Stacking layer of the dialog service's questions, the confirmation and the
 * prompt, and of a notice while no dialog is open.
 *
 * The questions are the app's only channels for asking the user, so one asked
 * while a full-screen surface is up (the launch screen and loading overlay at
 * `z-[9999]`, the load-failure overlay and onboarding tour at `z-[10000]`)
 * must paint above it, or its caller waits on an answer the user cannot see.
 * This is the highest of those layers; the confirmation and prompt portal into
 * `document.body` after the app root, so they also win the tie with the
 * surfaces at the same value. A notice stands in the app root before the
 * load-failure overlay and the tour, so those two keep their buttons.
 */
export const DIALOG_SERVICE_LAYER = 'z-[10000]';

/**
 * One above the questions, for the history window, and for a notice while a dialog is open: a question would
 * otherwise paint over it and hide an error behind itself.
 */
export const NOTICE_LAYER = 'z-[10001]';
