import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useSignalFlowJump } from '../useSignalFlowJump';

function renderJump() {
    const setSection = vi.fn();
    const view = renderHook((owner: string) => useSignalFlowJump(owner, setSection, 'tabs', 'panel'), {
        initialProps: 'first',
    });
    return { ...view, setSection };
}

describe('useSignalFlowJump', () => {
    it('asks for the effect it opened', () => {
        const { result, setSection } = renderJump();
        act(() => result.current.openDestination({ section: 'fx', effect: 'reverb' }));

        expect(setSection).toHaveBeenCalledWith('fx');
        expect(result.current.initialEffect).toBe('reverb');
    });

    it('forgets the effect when the device or patch owner changes, also on the way back', () => {
        const { result, rerender } = renderJump();
        act(() => result.current.openDestination({ section: 'fx', effect: 'reverb' }));

        rerender('second');
        expect(result.current.initialEffect).toBeUndefined();

        rerender('first');
        expect(result.current.initialEffect).toBeUndefined();
    });

    it('forgets the effect when told to', () => {
        const { result } = renderJump();
        act(() => result.current.openDestination({ section: 'fx', effect: 'reverb' }));
        act(() => result.current.forgetEffect());

        expect(result.current.initialEffect).toBeUndefined();
    });
});
