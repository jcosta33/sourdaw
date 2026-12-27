import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { type Track } from '../../../../models/Track';
import { TrackRowActions } from '../TrackRowActions';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

const baseTrack: Track = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '#ff0000',
    clips: [],
    devices: [],
    sends: [],
    midiFx: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 80,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'main',
    alternatives: [],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
};

const renderActions = (track: Track) =>
    render(
        <TooltipProvider>
            <TrackRowActions track={track} />
        </TooltipProvider>
    );

describe('TrackRowActions arm button', () => {
    it.each([true, false])('marks the arm dot icon-dot only when armed (armed: %s)', (armed) => {
        renderActions({ ...baseTrack, armed });

        const arm = screen.getByTestId('track-arm-track-1');
        // The filled dot keeps its own stroke; the empty ring takes the icon line.
        const dot = arm.querySelector('svg');
        expect(dot?.classList.contains('icon-dot')).toBe(armed);
    });
});
