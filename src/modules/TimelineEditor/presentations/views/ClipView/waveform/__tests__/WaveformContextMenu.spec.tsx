import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { WaveformContextMenu } from '../WaveformContextMenu';

vi.mock('#/modules/AiGeneration/useCases', () => ({ handleAiDenoiseClip: vi.fn() }));
vi.mock('#/modules/Arrangement/useCases', () => ({ disableWarp: vi.fn(), enableWarp: vi.fn() }));
vi.mock('#/modules/AudioAnalysis/useCases', () => ({ audioToMidi: vi.fn() }));
vi.mock('#/modules/Command/useCases', () => ({ executeUserAppAction: vi.fn() }));

const renderMenu = () =>
    render(
        <WaveformContextMenu
            menu={{ x: 10, y: 10 }}
            menuRef={{ current: null }}
            clipId="clip-1"
            audioBufferId="audio-1"
            warpEnabled={false}
            tracks={[]}
            onClose={vi.fn()}
        />
    );

describe('WaveformContextMenu row tones', () => {
    it('writes the clip rows quietly until they are acted on', () => {
        renderMenu();

        for (const name of ['Normalize', 'Reverse', 'Enable Warp']) {
            expect(screen.getByRole('menuitem', { name })).toHaveClass(
                'text-text-secondary',
                'hover:text-text-primary',
                'focus-visible:text-text-primary'
            );
        }
    });

    it('turns an unavailable AI row quiet by colour only, its tag included', () => {
        renderMenu();

        expect(screen.getByRole('menuitem', { name: /AI Denoise/ })).toBeDisabled();
        expect(screen.getByText('Web')).not.toHaveClass('opacity-60');
    });

    it('keeps an AI row in its own tone at rest, under the pointer and on focus', () => {
        renderMenu();

        const row = screen.getByRole('menuitem', { name: /Audio → MIDI/ });
        expect(row).toHaveClass(
            'text-[var(--color-accent-lavender)]',
            'hover:text-[var(--color-accent-lavender)]',
            'focus-visible:text-[var(--color-accent-lavender)]'
        );
        expect(row).not.toHaveClass(
            'text-text-secondary',
            'hover:text-text-primary',
            'focus-visible:text-text-primary'
        );
    });
});
