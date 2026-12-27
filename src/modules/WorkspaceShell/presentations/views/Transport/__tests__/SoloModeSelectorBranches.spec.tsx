import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { setSoloMode } from '#/modules/Arrangement/useCases';

import { SoloModeSelector } from '../SoloModeSelector';

vi.mock('#/modules/Arrangement/useCases', () => ({
    setSoloMode: vi.fn(),
}));

const mockedSetSoloMode = vi.mocked(setSoloMode);

beforeEach(() => {
    vi.clearAllMocks();
});

describe('SoloModeSelector — radio group structure', () => {
    it('renders a radiogroup with aria-label "Solo mode"', () => {
        render(<SoloModeSelector soloMode="sip" />);
        expect(screen.getByRole('radiogroup')).toHaveAttribute('aria-label', 'Solo mode');
    });

    it('renders exactly 2 radio buttons (SIP, PFL)', () => {
        render(<SoloModeSelector soloMode="sip" />);
        const radios = screen.getAllByRole('radio');
        expect(radios).toHaveLength(2);
        expect(radios.map((r) => r.textContent)).toEqual(['SIP', 'PFL']);
    });
});

describe('SoloModeSelector — active selection', () => {
    it('marks SIP as checked when soloMode is sip', () => {
        render(<SoloModeSelector soloMode="sip" />);
        const sipButton = screen.getByRole('radio', { name: 'SIP' });
        expect(sipButton).toHaveAttribute('aria-checked', 'true');
        expect(screen.getByRole('radio', { name: 'PFL' })).toHaveAttribute('aria-checked', 'false');
    });

    it('marks PFL as checked when soloMode is pfl', () => {
        render(<SoloModeSelector soloMode="pfl" />);
        const pflButton = screen.getByRole('radio', { name: 'PFL' });
        expect(pflButton).toHaveAttribute('aria-checked', 'true');
        expect(screen.getByRole('radio', { name: 'SIP' })).toHaveAttribute('aria-checked', 'false');
    });
});

describe('SoloModeSelector — click wiring', () => {
    it('calls setSoloMode("sip") when SIP clicked', () => {
        render(<SoloModeSelector soloMode="pfl" />);
        fireEvent.click(screen.getByRole('radio', { name: 'SIP' }));
        expect(mockedSetSoloMode).toHaveBeenCalledWith('sip');
    });

    it('calls setSoloMode("pfl") when PFL clicked', () => {
        render(<SoloModeSelector soloMode="sip" />);
        fireEvent.click(screen.getByRole('radio', { name: 'PFL' }));
        expect(mockedSetSoloMode).toHaveBeenCalledWith('pfl');
    });
});

describe('SoloModeSelector — compact keyboard behavior', () => {
    const renderCompact = (soloMode: 'sip' | 'pfl' = 'sip') =>
        render(
            <TooltipProvider>
                <SoloModeSelector soloMode={soloMode} compact />
            </TooltipProvider>
        );

    it('selects and focuses adjacent modes with arrow keys', () => {
        renderCompact();
        fireEvent.click(screen.getByRole('button', { name: 'Solo mode: SIP' }));
        const sip = screen.getByRole('radio', { name: /SIP/ });
        fireEvent.keyDown(sip, { key: 'ArrowDown' });
        expect(mockedSetSoloMode).toHaveBeenLastCalledWith('pfl');
        expect(screen.getByRole('radio', { name: /PFL/ })).toHaveFocus();

        fireEvent.keyDown(screen.getByRole('radio', { name: /PFL/ }), { key: 'ArrowUp' });
        expect(mockedSetSoloMode).toHaveBeenLastCalledWith('sip');
        expect(screen.getByRole('radio', { name: /SIP/ })).toHaveFocus();
    });

    it('activates a compact mode by click', () => {
        renderCompact();
        fireEvent.click(screen.getByRole('button', { name: 'Solo mode: SIP' }));
        fireEvent.click(screen.getByRole('radio', { name: /PFL/ }));
        expect(mockedSetSoloMode).toHaveBeenCalledWith('pfl');
    });
});
