import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { Sidebar } from '../Sidebar';

const catalogMocks = vi.hoisted(() => ({
    getPlatformPlugins: vi.fn(),
    getFactoryPresets: vi.fn(),
    getUserPresets: vi.fn(),
}));

const commandMocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn(),
}));

vi.mock('../../hooks/useTracks', () => ({
    useTracks: () => ({
        tracks: [],
        selectedTrackId: null,
    }),
}));

vi.mock('../../hooks/usePreviewAudio', () => ({
    usePreviewAudio: () => ({
        playingId: null,
        play: vi.fn(),
        playTone: vi.fn(),
        playFile: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn(),
    }),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    getPlatformPlugins: catalogMocks.getPlatformPlugins,
    getFactoryPresets: catalogMocks.getFactoryPresets,
    getUserPresets: catalogMocks.getUserPresets,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: commandMocks.executeUserAppAction,
}));

const mockPlugins = [
    {
        id: 'builtin-eq',
        name: 'EQ',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        parameters: [],
        hasCustomUI: false,
    },
];

const renderBrowser = () =>
    render(
        <TooltipProvider>
            <Sidebar />
        </TooltipProvider>
    );

describe('Sidebar route focus across browser tabs', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        catalogMocks.getPlatformPlugins.mockReturnValue(mockPlugins);
        catalogMocks.getFactoryPresets.mockReturnValue([]);
        catalogMocks.getUserPresets.mockReturnValue([]);
    });

    it('returns focus to the Effects opener after a tab switch and a later Back uses its new opener', () => {
        renderBrowser();

        fireEvent.click(screen.getByRole('tab', { name: 'Effects', exact: true }));
        const opener = screen.getByRole('button', { name: 'EQ & Filter' });
        opener.focus();
        fireEvent.click(opener);
        expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('tab', { name: 'Instruments', exact: true }));
        expect(screen.getByRole('button', { name: /^My Presets/ })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('tab', { name: 'Effects', exact: true }));
        expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Back' }));
        expect(screen.getByRole('button', { name: 'EQ & Filter' })).toHaveFocus();

        const nextOpener = screen.getByRole('button', { name: 'MIDI Effects' });
        nextOpener.focus();
        fireEvent.click(nextOpener);
        fireEvent.click(screen.getByRole('tab', { name: 'Instruments', exact: true }));
        fireEvent.click(screen.getByRole('tab', { name: 'Effects', exact: true }));
        fireEvent.click(screen.getByRole('button', { name: 'Back' }));
        expect(screen.getByRole('button', { name: 'MIDI Effects' })).toHaveFocus();
    });

    it('returns focus to the Instruments My Presets opener after a tab switch', () => {
        renderBrowser();

        const opener = screen.getByRole('button', { name: /^My Presets/ });
        opener.focus();
        fireEvent.click(opener);
        expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('tab', { name: 'Effects', exact: true }));
        expect(screen.getByRole('button', { name: 'EQ & Filter' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('tab', { name: 'Instruments', exact: true }));
        expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Back' }));
        expect(screen.getByRole('button', { name: /^My Presets/ })).toHaveFocus();
    });
});
