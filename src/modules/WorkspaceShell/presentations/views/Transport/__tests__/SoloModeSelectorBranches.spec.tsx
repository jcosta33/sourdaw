import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { soloModeStore, type SoloMode } from '#/modules/Arrangement/stores';
import { setSoloMode } from '#/modules/Arrangement/useCases';

import { PlaybackOptionRows } from '../PlaybackOptionRows';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    setSoloMode: vi.fn(),
}));

const mockedSetSoloMode = vi.mocked(setSoloMode);

const renderRows = (soloMode: SoloMode): void => {
    soloModeStore.set({ soloMode });
    render(
        <TooltipProvider>
            <PlaybackOptionRows
                barToggles={[]}
                holdsRippleAndFollow={false}
                overdubEnabled={false}
                overdubAvailable={false}
                metronomeVolume={0.5}
                countInBars={1}
            />
        </TooltipProvider>
    );
};

const soloRadios = () => within(screen.getByRole('radiogroup', { name: 'Solo mode' }));

beforeEach(() => {
    vi.clearAllMocks();
});

afterEach(() => {
    act(() => {
        soloModeStore.set({ soloMode: 'sip' });
    });
});

describe('Solo mode option — radio group structure', () => {
    it('renders a radiogroup with aria-label "Solo mode"', () => {
        renderRows('sip');
        expect(screen.getByRole('radiogroup', { name: 'Solo mode' })).toBeInTheDocument();
    });

    it('renders exactly 2 radio buttons (SIP, PFL)', () => {
        renderRows('sip');
        const radios = soloRadios().getAllByRole('radio');
        expect(radios.map((r) => r.textContent)).toEqual(['SIP', 'PFL']);
    });
});

describe('Solo mode option — active selection', () => {
    it('marks SIP as checked when soloMode is sip', () => {
        renderRows('sip');
        expect(soloRadios().getByRole('radio', { name: 'SIP' })).toHaveAttribute('aria-checked', 'true');
        expect(soloRadios().getByRole('radio', { name: 'PFL' })).toHaveAttribute('aria-checked', 'false');
    });

    it('marks PFL as checked when soloMode is pfl', () => {
        renderRows('pfl');
        expect(soloRadios().getByRole('radio', { name: 'PFL' })).toHaveAttribute('aria-checked', 'true');
        expect(soloRadios().getByRole('radio', { name: 'SIP' })).toHaveAttribute('aria-checked', 'false');
    });
});

describe('Solo mode option — click wiring', () => {
    it('calls setSoloMode("sip") when SIP clicked', () => {
        renderRows('pfl');
        fireEvent.click(soloRadios().getByRole('radio', { name: 'SIP' }));
        expect(mockedSetSoloMode).toHaveBeenCalledWith('sip');
    });

    it('calls setSoloMode("pfl") when PFL clicked', () => {
        renderRows('sip');
        fireEvent.click(soloRadios().getByRole('radio', { name: 'PFL' }));
        expect(mockedSetSoloMode).toHaveBeenCalledWith('pfl');
    });
});

describe('Solo mode option — keyboard behavior', () => {
    it.each([
        { forward: 'ArrowRight', back: 'ArrowLeft' },
        { forward: 'ArrowDown', back: 'ArrowUp' },
    ])('selects and focuses adjacent modes with $forward and $back', ({ forward, back }) => {
        renderRows('sip');
        const sip = soloRadios().getByRole('radio', { name: 'SIP' });
        const pfl = soloRadios().getByRole('radio', { name: 'PFL' });

        fireEvent.keyDown(sip, { key: forward });
        expect(mockedSetSoloMode).toHaveBeenLastCalledWith('pfl');
        expect(pfl).toHaveFocus();

        fireEvent.keyDown(pfl, { key: back });
        expect(mockedSetSoloMode).toHaveBeenLastCalledWith('sip');
        expect(sip).toHaveFocus();
    });
});
