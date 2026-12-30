import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { midiStore } from '#/modules/MIDI/stores';

import { type Track } from '../../../../models/TrackViewTypes';
import { TrackClipSlot } from '../TrackClipSlot';

const TRACK: Track = {
    id: 'track-1',
    name: 'Keys',
    kind: 'midi',
    muted: false,
    soloed: false,
    armed: false,
    gain: 1,
    pan: 0,
    color: '#7c3aed',
    clips: [
        {
            id: 'clip-midi',
            trackId: 'track-1',
            name: 'Riff',
            startBeat: 0,
            endBeat: 4,
            type: 'midi',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#7c3aed',
            locked: false,
            muted: false,
        },
    ],
    devices: [],
    midiFx: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 64,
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

const writeNotes = (count: number): void => {
    const notes = Array.from({ length: count }, (_, index) => ({
        id: `note-${index}`,
        pitch: 60,
        startBeat: index,
        duration: 1,
        velocity: 80,
    }));
    midiStore.set({ notesByClipId: { 'clip-midi': notes }, ccByClipId: {}, pitchBendByClipId: {} });
};

describe('TrackClipSlot', () => {
    beforeEach(() => {
        writeNotes(0);
    });

    afterEach(() => {
        writeNotes(0);
    });

    it('says a note written after it rendered, without rendering its parent again', async () => {
        const onParentRender = vi.fn();
        const Parent = () => {
            onParentRender();
            return <TrackClipSlot track={TRACK} selectedClipId="clip-midi" onSelectClip={vi.fn()} />;
        };
        render(<Parent />);
        expect(screen.getByTestId('selected-clip-note-count')).toHaveTextContent('0 notes');
        expect(onParentRender).toHaveBeenCalledTimes(1);

        act(() => writeNotes(1));

        await waitFor(() => expect(screen.getByTestId('selected-clip-note-count')).toHaveTextContent('1 note'));
        expect(onParentRender).toHaveBeenCalledTimes(1);
    });
});
