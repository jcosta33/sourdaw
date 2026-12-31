/**
 * A window lifted off the sheet: its own gradient and one plain shadow. Forced colours drop both, so it keeps a
 * border there.
 */
export const LIFTED_SURFACE_CLASS_NAME =
    'rounded-lg bg-linear-to-b from-lift-top to-lift-bottom shadow-(--shadow-lifted) forced-colors:border forced-colors:border-solid forced-colors:border-[CanvasText]';
