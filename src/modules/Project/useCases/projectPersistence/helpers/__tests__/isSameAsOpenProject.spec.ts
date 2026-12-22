import { describe, expect, it, vi } from 'vitest';

import { isSameAsOpenProject } from '../isSameAsOpenProject';
import { type HydratableProjectData } from '../isHydratableProjectData';

const mocks = vi.hoisted(() => ({ buildProjectData: vi.fn() }));

vi.mock('../../fileIO/buildProjectData', () => ({ buildProjectData: mocks.buildProjectData }));
vi.mock('#/modules/CrdtDocument/useCases', () => ({ captureProjectRevision: vi.fn() }));

/** A project with one note in a four-beat clip that starts at beat 8. */
function projectWithNoteAt(noteStartBeat: number): HydratableProjectData {
    return {
        version: 1,
        meta: {
            name: 'Project',
            createdAt: 0,
            updatedAt: 0,
            keyRoot: 0,
            scaleName: 'Major',
            tuning: { name: 'Equal temperament', frequencies: [] },
        },
        arrangement: {
            tracks: [
                {
                    id: 'track',
                    name: 'Track',
                    kind: 'midi',
                    clips: [
                        {
                            id: 'clip',
                            trackId: 'track',
                            name: 'Clip',
                            startBeat: 8,
                            endBeat: 12,
                            type: 'midi',
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '#000000',
                            locked: false,
                            muted: false,
                        },
                    ],
                },
            ],
        },
        midi: {
            notesByClipId: {
                clip: [{ id: 'note', pitch: 60, startBeat: noteStartBeat, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        },
    };
}

describe('isSameAsOpenProject', () => {
    it.each([
        { place: 'inside its clip', noteStartBeat: 3, same: true },
        { place: 'past the end of its clip', noteStartBeat: 4, same: false },
    ])('answers $same for an unstamped record with a note $place', async ({ noteStartBeat, same }) => {
        const stored = projectWithNoteAt(noteStartBeat);
        const open = projectWithNoteAt(noteStartBeat);
        mocks.buildProjectData.mockResolvedValue({
            data: { ...open, midi: { ...open.midi, noteCoordinateFormat: 'clip-relative' } },
        });

        await expect(isSameAsOpenProject(stored)).resolves.toBe(same);
    });
});
