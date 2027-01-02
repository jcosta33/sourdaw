import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { defaultPreferences } from '../../../../models/Preferences';
import { PerformanceSection } from '../PerformanceSection';

const mocks = vi.hoisted(() => ({
    getEngineDiagnostics: vi.fn(),
    isDesktopRuntime: vi.fn(() => false),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getEngineDiagnostics: mocks.getEngineDiagnostics,
}));

vi.mock('#/utils/desktopRuntime', () => ({
    isDesktopRuntime: () => mocks.isDesktopRuntime(),
}));

const chosen = (name: string) => screen.getByRole('radio', { name });

describe('PerformanceSection', () => {
    beforeEach(() => {
        mocks.isDesktopRuntime.mockReturnValue(false);
        mocks.getEngineDiagnostics.mockReturnValue({ context: { latencyProfile: 'lowLatency' } });
    });

    it('shows the selected named audio profile, browser explanation, and restart boundary on web', () => {
        render(
            <PerformanceSection
                prefs={{ ...defaultPreferences, audioLatencyProfile: 'highCapacity' }}
                update={vi.fn()}
            />
        );

        expect(chosen('High capacity')).toBeChecked();
        expect(chosen('Low latency')).not.toBeChecked();
        expect(screen.getByRole('radiogroup', { name: 'Audio processing profile' })).toHaveAccessibleDescription(
            /Chrome chooses the actual device latency\. Takes effect after reloading Sourdaw\.$/
        );
        expect(screen.getByRole('status')).toHaveTextContent('Waits for a reload of Sourdaw.');
        expect(
            screen.getByText(/browser controls hardware buffer size and sample rate directly/i)
        ).toBeInTheDocument();
        expect(screen.queryByRole('combobox', { name: 'Buffer size' })).not.toBeInTheDocument();
        expect(screen.queryByRole('combobox', { name: 'Sample rate' })).not.toBeInTheDocument();
    });

    it.each(['lowLatency', null])('waits for no reload when the engine runs %s', (latencyProfile) => {
        mocks.getEngineDiagnostics.mockReturnValue({ context: { latencyProfile } });
        render(<PerformanceSection prefs={defaultPreferences} update={vi.fn()} />);

        expect(chosen('Low latency')).toBeChecked();
        expect(screen.queryByText('Waits for a reload of Sourdaw.')).not.toBeInTheDocument();
    });

    it('persists a high-capacity profile choice instead of a fictitious buffer size', () => {
        const update = vi.fn();
        render(
            <PerformanceSection prefs={{ ...defaultPreferences, audioLatencyProfile: 'lowLatency' }} update={update} />
        );

        fireEvent.click(chosen('High capacity'));

        expect(update).toHaveBeenCalledWith({ audioLatencyProfile: 'highCapacity' });
    });

    it('does not persist a press on the profile already chosen', () => {
        const update = vi.fn();
        render(<PerformanceSection prefs={defaultPreferences} update={update} />);

        fireEvent.click(chosen('Low latency'));

        expect(update).not.toHaveBeenCalled();
    });

    it('hides the browser-only processing profile section on desktop', () => {
        mocks.isDesktopRuntime.mockReturnValue(true);

        const { container } = render(<PerformanceSection prefs={defaultPreferences} update={vi.fn()} />);

        expect(container).toBeEmptyDOMElement();
        expect(screen.queryByRole('radiogroup', { name: 'Audio processing profile' })).not.toBeInTheDocument();
    });
});
