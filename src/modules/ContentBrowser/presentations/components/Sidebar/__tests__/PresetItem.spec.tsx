import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { type SoundPresetView } from '../../../../models/SoundPresetViewTypes';
import { type PreviewHandle } from '../../../hooks/usePreviewAudio';
import { PresetItem } from '../PresetItem';

const basePreset: SoundPresetView = {
    id: 'preset-1',
    name: 'Warm Pad',
    category: 'pad',
    description: 'A pad',
    trackKind: 'midi',
    devices: [{ type: 'synth', name: 'Device A', parameterValues: {} }],
    tags: [],
    author: 'test',
    isFactory: true,
};

describe('PresetItem', () => {
    it('should render preset name and invoke onClick', () => {
        const onClick = vi.fn();
        const onToggleFavorite = vi.fn();
        const preview: PreviewHandle = {
            playingId: null,
            play: vi.fn<PreviewHandle['play']>(),
            playTone: vi.fn<PreviewHandle['playTone']>(),
            playFile: vi.fn<PreviewHandle['playFile']>().mockResolvedValue(undefined),
            stop: vi.fn<PreviewHandle['stop']>(),
        };
        render(
            <PresetItem
                preset={basePreset}
                selectedTrackId="track-1"
                favorites={new Set()}
                onToggleFavorite={onToggleFavorite}
                onClick={onClick}
                preview={preview}
            />
        );
        expect(screen.getByText('Warm Pad')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Preview Warm Pad' }));
        expect(preview.play).toHaveBeenCalledWith('preset-1', { kind: 'preset', presetId: 'preset-1' });
        expect(preview.playTone).not.toHaveBeenCalled();
        expect(onClick).not.toHaveBeenCalled();
        expect(onToggleFavorite).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText('Warm Pad'));
        expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('draws its name in the name tone at rest and in the primary tone while the card is under the pointer', () => {
        const preview: PreviewHandle = {
            playingId: null,
            play: vi.fn<PreviewHandle['play']>(),
            playTone: vi.fn<PreviewHandle['playTone']>(),
            playFile: vi.fn<PreviewHandle['playFile']>().mockResolvedValue(undefined),
            stop: vi.fn<PreviewHandle['stop']>(),
        };
        render(
            <PresetItem
                preset={basePreset}
                selectedTrackId="track-1"
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                onClick={vi.fn()}
                preview={preview}
            />
        );
        const name = screen.getByText('Warm Pad');

        expect(name.closest('.group')).not.toBeNull();
        expect(name).toHaveClass('text-text-name', 'group-hover:text-text-primary');
        expect(name).not.toHaveClass('text-foreground/90');
    });
});
