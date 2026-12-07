import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { auditionOutputStore } from '#/modules/ControlRoom/stores';

import { AuditionOutputControl } from '../AuditionOutputControl';

const execute = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('#/modules/Command/useCases', () => ({ executeUserAppAction: execute }));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    audioEngine: { getCueAvailability: () => 'available', subscribeCueAvailability: () => () => {} },
}));

describe('AuditionOutputControl', () => {
    it('sends a Cue selection through the user action boundary', () => {
        auditionOutputStore.set('main');
        render(<AuditionOutputControl />);
        const output = screen.getByRole('combobox', { name: 'Audition output' });
        fireEvent.change(output, { target: { value: 'cue' } });
        expect(execute).toHaveBeenCalledExactlyOnceWith({ type: 'setAuditionOutput', payload: { destination: 'cue' } });
    });
});
