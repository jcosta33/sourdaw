import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';

import { resetGrandBouleStores } from '../../../stores/grandBouleStore';
import { GrandBouleEventBus, setGrandBouleEventBus } from '../../../useCases/grandBouleEventBus';
import { PER_NOTE_UNAVAILABLE_NOTICE } from '../../helpers/grandBoulePerNoteModel';
import { GrandBoulePanel } from '../GrandBoulePanel';

// Mount the panel on typed defaults without the global useStore blob.
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store, defaultValue) => defaultValue),
}));

// The panel subscribes to a MIDI event bus on mount; a silent bus lets it
// mount without wiring real transports.
class SilentEventBus extends GrandBouleEventBus {
    emit(): Promise<void> {
        return Promise.resolve();
    }

    on(): () => void {
        return () => {};
    }
}

describe('GrandBoulePanel per-note honest surface (MD-2)', () => {
    beforeEach(() => {
        Container.clear();
        setGrandBouleEventBus(new SilentEventBus());
        resetGrandBouleStores();
    });

    it('shows the honest switched-off state with all 8 knobs and Reset key disabled', () => {
        render(<GrandBoulePanel deviceId="gb-per-note-gate" />);
        fireEvent.click(screen.getByRole('tab', { name: 'Per note' }));

        expect(screen.getByText(PER_NOTE_UNAVAILABLE_NOTICE)).toBeVisible();
        expect(screen.getByRole('button', { name: 'Reset key' })).toBeDisabled();

        for (const knobName of [
            'Hardness',
            'Mass',
            'Strike',
            'Stiffness',
            'Brightness',
            'Damper',
            'Sympathetic',
            'Bridge',
        ]) {
            expect(screen.getByRole('slider', { name: knobName })).toHaveAttribute('aria-disabled', 'true');
        }
    });

    it('still allows stepping and keyboard-selecting keys while per-note overrides are unavailable', () => {
        render(<GrandBoulePanel deviceId="gb-per-note-gate" />);
        fireEvent.click(screen.getByRole('tab', { name: 'Per note' }));

        expect(screen.getByText('40 of 88')).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Key above' }));
        expect(screen.getByText('41 of 88')).toBeVisible();

        const keybed = screen.getByRole('slider', { name: 'Selected key' });
        fireEvent.keyDown(keybed, { key: 'ArrowLeft' });
        expect(screen.getByText('40 of 88')).toBeVisible();
    });
});
