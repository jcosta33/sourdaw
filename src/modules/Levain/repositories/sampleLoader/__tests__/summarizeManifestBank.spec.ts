import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { ARTICULATION_ID_BY_TYPE, type ArticulationType } from '../../../models/LevainPatch';
import { WEB_LOD } from '../helpers';
import { parseSampleManifest, type ManifestZone, type SampleManifest } from '../sampleManifest';
import { summarizeManifestBank } from '../summarizeManifestBank';

function zone(overrides: Partial<ManifestZone>): ManifestZone {
    return {
        file: 'a.wav',
        rootNote: 60,
        loKey: 59,
        hiKey: 61,
        loVel: 0,
        hiVel: 127,
        rrPos: 0,
        rrLen: 1,
        micId: 0,
        isRelease: false,
        loop: { mode: 'none' },
        gainDb: 0,
        attack: 0,
        decay: 0,
        sustain: 1,
        release: 0,
        ...overrides,
    };
}

function manifestOf(zones: ManifestZone[]): SampleManifest {
    return {
        version: 1,
        instrumentId: 'violin-1',
        sampleRate: 48_000,
        micPositions: ['close', 'room'],
        articulations: [{ type: 'sustain', id: 0, zones }],
        legatoTransitions: [],
    };
}

describe('summarizeManifestBank', () => {
    it('keeps the note-on recordings of the first mic that the load keeps', () => {
        const summary = summarizeManifestBank(
            manifestOf([
                zone({ rootNote: 60 }),
                zone({ rootNote: 61, isRelease: true }),
                zone({ rootNote: 62, micId: 1 }),
                zone({ rootNote: 63, rrPos: 3 }),
                zone({ rootNote: 64, rrPos: 2 }),
            ]),
            WEB_LOD
        );

        expect(summary).toEqual({
            instrumentId: 'violin-1',
            recordings: [
                { articulationId: 0, rootNote: 60, loKey: 59, hiKey: 61, loVel: 0, hiVel: 127, take: 0 },
                { articulationId: 0, rootNote: 64, loKey: 59, hiKey: 61, loVel: 0, hiVel: 127, take: 2 },
            ],
            recordedSlurs: false,
        });
    });

    it.each([
        ['a slur shared by every mic', undefined, true],
        ['a slur of a mic with notes', 0, true],
        ['a slur of a mic the load leaves out', 2, false],
    ] as const)('says whether the load plays %s', (_case, micId, recordedSlurs) => {
        const manifest: SampleManifest = {
            ...manifestOf([zone({})]),
            legatoTransitions: [
                { file: 'slur.wav', interval: 2, transitionType: 'slurred', dynamic: 'mf', crossfadeOutMs: 80, micId },
            ],
        };

        expect(summarizeManifestBank(manifest, WEB_LOD).recordedSlurs).toBe(recordedSlurs);
    });

    it('counts the shipped Solo Violin bank by articulation', async () => {
        const file = path.join(process.cwd(), 'public/samples/levain/violin-1/manifest.json');
        const manifest = parseSampleManifest(JSON.parse(await readFile(file, 'utf8')));

        const { recordings } = summarizeManifestBank(manifest, WEB_LOD);

        const count = (type: ArticulationType): number =>
            recordings.filter((recording) => recording.articulationId === ARTICULATION_ID_BY_TYPE[type]).length;
        expect(count('sustain')).toBe(30);
        expect(count('tremolo')).toBe(27);
        expect(count('spiccato')).toBe(60);
        expect(count('pizzicato')).toBe(44);
        expect(recordings).toHaveLength(161);
    });
});
