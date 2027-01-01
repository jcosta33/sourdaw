import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { formatChordName } from '../formatChordName';

const originalProjectState = projectStore.value;

describe('formatChordName', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        if (originalProjectState !== null) {
            projectStore.set(originalProjectState);
        }
    });

    it('should format major chords as the root only', () => {
        projectStore.set({ ...defaultProjectStoreState, keyRoot: 0, scaleName: 'chromatic' });
        expect(
            formatChordName({
                id: '1',
                beat: 0,
                root: 0,
                quality: 'major',
                duration: 4,
            })
        ).toBe('C');
    });

    it('should append the quality for non-major chords', () => {
        projectStore.set({ ...defaultProjectStoreState, keyRoot: 0, scaleName: 'chromatic' });
        expect(
            formatChordName({
                id: '2',
                beat: 0,
                root: 9,
                quality: 'min7',
                duration: 2,
            })
        ).toBe('Amin7');
    });

    it('spells roots with flats when the project key uses flats and useFlats is omitted', () => {
        projectStore.set({ ...defaultProjectStoreState, keyRoot: 5, scaleName: 'minor' });

        expect(formatChordName({ id: '1', beat: 0, root: 8, quality: 'major', duration: 4 })).toBe('Ab');
        expect(formatChordName({ id: '2', beat: 4, root: 1, quality: 'maj7', duration: 4 })).toBe('Dbmaj7');
        expect(formatChordName({ id: '3', beat: 8, root: 3, quality: 'major', duration: 4 })).toBe('Eb');
    });

    it('spells roots with sharps when the project key is chromatic', () => {
        projectStore.set({ ...defaultProjectStoreState, keyRoot: 0, scaleName: 'chromatic' });

        expect(formatChordName({ id: '1', beat: 0, root: 8, quality: 'major', duration: 4 })).toBe('G#');
        expect(formatChordName({ id: '2', beat: 4, root: 1, quality: 'maj7', duration: 4 })).toBe('C#maj7');
        expect(formatChordName({ id: '3', beat: 8, root: 3, quality: 'major', duration: 4 })).toBe('D#');
    });

    it('defaults to sharps when projectStore has no project', () => {
        vi.spyOn(projectStore, 'value', 'get').mockReturnValue(null);

        expect(formatChordName({ id: '1', beat: 0, root: 8, quality: 'major', duration: 4 })).toBe('G#');
    });

    it('honors an explicit useFlats override regardless of project key', () => {
        projectStore.set({ ...defaultProjectStoreState, keyRoot: 5, scaleName: 'minor' });
        expect(formatChordName({ id: '1', beat: 0, root: 8, quality: 'major', duration: 4 }, false)).toBe('G#');

        projectStore.set({ ...defaultProjectStoreState, keyRoot: 0, scaleName: 'major' });
        expect(formatChordName({ id: '1', beat: 0, root: 8, quality: 'major', duration: 4 }, true)).toBe('Ab');
    });

    it.each([
        [0, 'minor', 'Ab'],
        [5, 'chromatic', 'G#'],
        [5, 'lydian', 'G#'],
    ] as const)('combines keyRoot %i and scaleName %s when resolving spelling', (keyRoot, scaleName, expected) => {
        projectStore.set({ ...defaultProjectStoreState, keyRoot, scaleName });

        expect(formatChordName({ id: '1', beat: 0, root: 8, quality: 'major', duration: 4 })).toBe(expected);
    });
});
