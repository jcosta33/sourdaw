import { vi } from 'vitest';

import { type CrustPatch } from '../models/CrustPatch';

/** Knob gestures that never refuse: every drag owns the value it started on. */
export function openKnobGestures() {
    return {
        authority: (_key: keyof CrustPatch) => ({ acquire: () => 1, isCurrent: () => true }),
        cancel: vi.fn<(key: keyof CrustPatch) => void>(),
    };
}
