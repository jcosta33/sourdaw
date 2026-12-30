import { describe, expect, it } from 'vitest';

import type { SourdawBridge } from '../../../electron/channels';

/**
 * Compile-time pin: the ambient `SourdawDesktopBridge` declaration and the
 * preload contract must stay mutually assignable. The renderer build cannot
 * import the electron layer, so the ambient type is a hand-written mirror —
 * these two identity functions are what fail the typecheck the moment either
 * side drifts.
 */
const toPreloadContract = (bridge: SourdawDesktopBridge): SourdawBridge => bridge;
const toAmbientDeclaration = (bridge: SourdawBridge): SourdawDesktopBridge => bridge;

describe('sourdaw-desktop.d.ts', () => {
    it('stays assignable to the preload contract in both directions', () => {
        expect(typeof toPreloadContract).toBe('function');
        expect(typeof toAmbientDeclaration).toBe('function');
    });
});
