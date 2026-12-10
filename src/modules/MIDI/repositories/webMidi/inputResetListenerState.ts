/**
 * Who hears that the input was reset, unplugged or torn down. A repository
 * that resets the input cannot import the use cases that answer it, so the
 * answer registers itself here.
 */
export const inputResetListenerState: { listener: (() => void) | null } = { listener: null };
