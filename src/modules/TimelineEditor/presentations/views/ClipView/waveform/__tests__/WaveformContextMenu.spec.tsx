import { createRef } from 'react';

import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { WaveformContextMenu } from '../WaveformContextMenu';

vi.mock('#/utils/desktopRuntime', () => ({ isDesktopRuntime: vi.fn() }));
vi.mock('#/modules/AiGeneration/useCases', () => ({ handleAiDenoiseClip: vi.fn() }));
vi.mock('#/modules/Arrangement/useCases', () => ({ disableWarp: vi.fn(), enableWarp: vi.fn() }));
vi.mock('#/modules/AudioAnalysis/useCases', () => ({ audioToMidi: vi.fn() }));
vi.mock('#/modules/Command/useCases', () => ({ executeUserAppAction: vi.fn() }));

const denoiseEntry = (): HTMLElement => {
    render(
        <WaveformContextMenu
            menu={{ x: 0, y: 0 }}
            menuRef={createRef<HTMLDivElement>()}
            clipId="clip-1"
            audioBufferId="buffer-1"
            warpEnabled={false}
            tracks={[]}
            onClose={() => undefined}
        />
    );
    return screen.getByRole('menuitem', { name: /AI Denoise/ });
};

describe('WaveformContextMenu AI Denoise badge', () => {
    beforeEach(() => {
        vi.mocked(isDesktopRuntime).mockReset();
    });

    it('stays readable and at full strength while the entry cannot be used', () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const entry = denoiseEntry();
        const badge = within(entry).getByText('Web');

        expect(entry).toBeDisabled();
        expect(badge).toHaveClass('text-text-secondary!', 'forced-colors:text-[CanvasText]!', 'text-[11px]');
        expect(badge).not.toHaveClass('opacity-60');
    });

    it('is dimmed and takes the colour of the entry while it can be used', () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        const entry = denoiseEntry();
        const badge = within(entry).getByText('Desktop');

        expect(entry).toBeEnabled();
        expect(badge).toHaveClass('opacity-60');
        expect(badge).not.toHaveClass('text-text-secondary!');
    });
});
