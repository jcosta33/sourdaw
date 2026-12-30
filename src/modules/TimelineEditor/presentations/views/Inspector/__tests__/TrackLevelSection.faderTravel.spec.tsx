import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

import { TrackLevelSection } from '../TrackLevelSection';

import type { Track as ArrangementTrack } from '#/modules/Arrangement/stores';
import type { Track } from '../../../../models/TrackViewTypes';

const mockExecuteAppAction = vi.fn<(action: unknown) => Promise<void>>(() => Promise.resolve());

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: (action: unknown) => mockExecuteAppAction(action),
}));

vi.mock('#/modules/ControlSurface/presentations/views', () => ({
    MidiLearnButton: () => <button type="button">Learn</button>,
}));

const PAD_PARENT_ID = 'track-toaster';
const PAD_CHILD_ID = 'track-pad-kick';
const PLAIN_ID = 'track-plain';

const viewTrack = (id: string, gain: number): Track => ({
    id,
    name: 'Test Track',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain,
    pan: 0,
    color: '#ff0000',
    clips: [],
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
    height: 100,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
});

const storeTrack = (id: string, overrides: Partial<ArrangementTrack> = {}): ArrangementTrack => ({
    ...(viewTrack(id, 0.75) as unknown as ArrangementTrack),
    ...overrides,
});

/**
 * The control's own travel, read off what its End key writes rather than off the
 * prop the component passed down: that is the bound a user's gesture stops at.
 */
describe('TrackLevelSection — gain travel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        trackStore.set({
            selectedTrackId: null,
            tracks: [
                storeTrack(PAD_PARENT_ID, {
                    devices: [
                        {
                            id: 'device-toaster',
                            type: 'toaster',
                            name: 'Toaster',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                }),
                storeTrack(PAD_CHILD_ID, { parentId: PAD_PARENT_ID }),
                storeTrack(PLAIN_ID),
            ],
        });
    });

    it('lets the gain readout reach the fader ceiling, from a level already above unity', () => {
        // A track pushed into the fader's `+6 dB` from the mixer reads so here.
        // A control that stopped at unity could not represent that value, and
        // the first touch would have written the make-up gain away.
        render(<TrackLevelSection track={viewTrack(PLAIN_ID, 1.5)} />);
        const control = screen.getByRole('spinbutton', { name: 'Test Track volume' });
        expect(control).toHaveAttribute('aria-valuetext', '3.5 dB');

        fireEvent.keyDown(control, { key: 'End' });

        expect(mockExecuteAppAction).toHaveBeenCalledWith({
            type: 'setTrackGain',
            payload: { trackId: PLAIN_ID, gain: FADER_MAX_GAIN, expectedGain: 1.5 },
        });
    });

    it('gives a Toaster pad child the same fader travel as any other track', () => {
        // The fader no longer mirrors onto the pad's `volume` (#2458) — the pad
        // keeps its own level — so nothing holds this track at unity. Read back
        // from the fader law rather than written out, so this fails if the
        // control and the writer ever diverge again.
        render(<TrackLevelSection track={viewTrack(PAD_CHILD_ID, 0.75)} />);

        fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Test Track volume' }), { key: 'End' });

        expect(mockExecuteAppAction).toHaveBeenCalledWith({
            type: 'setTrackGain',
            payload: { trackId: PAD_CHILD_ID, gain: FADER_MAX_GAIN, expectedGain: 0.75 },
        });
    });
});
