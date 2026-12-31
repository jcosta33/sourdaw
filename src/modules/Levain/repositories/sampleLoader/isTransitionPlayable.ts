import type { ManifestLegatoTransition } from './sampleManifest';

/** Whether a load plays a recorded slur: one tagged for a microphone needs that microphone to have notes. */
export function isTransitionPlayable(
    { micId }: ManifestLegatoTransition,
    playableMicIds: ReadonlySet<number>
): boolean {
    return micId === undefined || playableMicIds.has(micId);
}
