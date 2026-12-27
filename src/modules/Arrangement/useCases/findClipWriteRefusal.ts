import { findWriteProtectionRefusal } from '../handlers/clip/writeProtection';

/** Why this clip may not be written (it is locked, or its track is frozen), or null. */
export function findClipWriteRefusal(clipId: string): string | null {
    return findWriteProtectionRefusal({ clipIds: [clipId] });
}
