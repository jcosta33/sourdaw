import { describe, expect, it } from 'vitest';

import { mapToProjectData } from '../mapToProjectData';
import { parseProjectXml } from '../parseProjectXml';
import { type ProjectData } from '../projectDataContract';
import { serializeProjectXml } from '../serializeProjectXml';

type Track = ProjectData['arrangement']['tracks'][number];

function buildTrack(overrides: Partial<Track> & Pick<Track, 'id'>): Track {
    return {
        name: 'Track',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#999999',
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
        activeAlternativeId: `${overrides.id}-alt-default`,
        alternatives: [{ id: `${overrides.id}-alt-default`, name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        ...overrides,
    };
}

function buildProject(tracks: Track[]): ProjectData {
    return {
        version: 1,
        meta: {
            name: 'Colors',
            createdAt: 0,
            updatedAt: 0,
            keyRoot: 0,
            scaleName: 'chromatic',
            tuning: { name: 'ET', frequencies: [] },
        },
        transport: {
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            loopStart: 0,
            loopEnd: 16,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.5,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 0,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 1,
            masterGain: 0.8,
        },
        arrangement: { tracks },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        mixer: { master: { gain: 0.8, pan: 0 }, buses: [] },
        markers: [],
        history: { checkpoints: [] },
    };
}

function exportXml(project: ProjectData): string {
    return serializeProjectXml({ project, audioPathByBufferId: new Map() });
}

function roundTrip(project: ProjectData): { xml: string; data: ProjectData; trackColorWarnings: string[] } {
    const xml = exportXml(project);
    const parsedXml = parseProjectXml(xml);
    const warnings = parsedXml.warnings.slice();
    const data = mapToProjectData({
        parsed: {
            meta: { title: project.meta.name, artist: '', comment: '' },
            audioAssets: new Map<string, Uint8Array>(),
            ...parsedXml,
        },
        bufferIdsByPath: new Map(),
        fileName: 'colors.dawproject',
        warnings,
    });
    const trackColorWarnings = warnings
        .filter((warning) => warning.details?.includes('track color'))
        .map((warning) => `${warning.context}: ${(warning.details ?? []).join(', ')}`);
    return { xml, data, trackColorWarnings };
}

function colorOf(project: ProjectData, name: string): string {
    const found = project.arrangement.tracks.find((track) => track.name === name);
    if (!found) {
        throw new Error(`Missing track "${name}"`);
    }
    return found.color;
}

describe('DAWproject track color round-trip (#9678)', () => {
    it('writes standard hex colors for teal and purple swatches and round-trips them without warnings', () => {
        const project = buildProject([
            buildTrack({ id: 't-teal', name: 'Teal Track', color: 'oklch(0.42 0.06 200)' }),
            buildTrack({ id: 't-purple', name: 'Purple Track', color: 'oklch(0.40 0.06 300)' }),
        ]);

        const { xml, data, trackColorWarnings } = roundTrip(project);

        expect(xml).not.toContain('color="oklch(');
        expect(xml).toContain('color="#1b575a"');
        expect(xml).toContain('color="#4d4063"');
        expect(colorOf(data, 'Teal Track')).toBe('#1b575a');
        expect(colorOf(data, 'Purple Track')).toBe('#4d4063');
        expect(trackColorWarnings).toEqual([]);
    });

    it('round-trips unchanged default palette colors and the Master track color without warnings', () => {
        const project = buildProject([
            buildTrack({ id: 'm', name: 'Master', kind: 'master', color: 'oklch(0.40 0.08 250)', outputId: 'hw_out' }),
            buildTrack({ id: 't1', name: 'Default 1', color: 'oklch(0.40 0.08 250)' }),
            buildTrack({ id: 't2', name: 'Default 2', color: 'oklch(0.38 0.09 20)' }),
            buildTrack({ id: 't3', name: 'Default 3', color: 'oklch(0.40 0.08 150)' }),
        ]);

        const { xml, data, trackColorWarnings } = roundTrip(project);

        expect(xml).not.toContain('color="oklch(');
        expect(trackColorWarnings).toEqual([]);
        expect(colorOf(data, 'Master')).toBe('#224a71');
        expect(colorOf(data, 'Default 1')).toBe('#224a71');
        expect(colorOf(data, 'Default 2')).toBe('#6a2b2e');
        expect(colorOf(data, 'Default 3')).toBe('#235430');
        for (const track of project.arrangement.tracks) {
            const returned = colorOf(data, track.name);
            expect(returned).toMatch(/^#[0-9a-f]{6}$/i);
            expect(returned).not.toBe('#ef4444');
        }
        // Once exported as hex, a second export→import round trip preserves the exact string.
        const second = roundTrip(data);
        for (const track of data.arrangement.tracks) {
            expect(colorOf(second.data, track.name)).toBe(track.color);
        }
        expect(second.trackColorWarnings).toEqual([]);
    });

    it('preserves explicit hex track colors byte-for-byte across repeated round trips', () => {
        const project = buildProject([
            buildTrack({ id: 't-a', name: 'Hex A', color: '#ef4444' }),
            buildTrack({ id: 't-b', name: 'Hex B', color: '#3B82F6' }),
        ]);

        const first = roundTrip(project);
        expect(colorOf(first.data, 'Hex A')).toBe('#ef4444');
        expect(colorOf(first.data, 'Hex B')).toBe('#3B82F6');
        expect(first.trackColorWarnings).toEqual([]);

        const second = roundTrip(first.data);
        expect(colorOf(second.data, 'Hex A')).toBe('#ef4444');
        expect(colorOf(second.data, 'Hex B')).toBe('#3B82F6');
        expect(second.trackColorWarnings).toEqual([]);
    });

    it('falls back cleanly on NaN-producing oklch colors on both export and import', () => {
        const exported = buildProject([buildTrack({ id: 't-nan', name: 'BadSwatch', color: 'oklch(. . .)' })]);
        const { xml } = roundTrip(exported);
        expect(xml).toContain('color="#64748b"');
        expect(xml).not.toContain('NaN');

        const parsed = parseProjectXml(
            '<Project version="1.0"><Structure><Track id="t0" name="BadImport" color="oklch(. . .)"/></Structure></Project>'
        );
        expect(parsed.tracks[0]?.color).toBe('#ef4444');
        const colorWarnings = parsed.warnings.filter((warning) => warning.details?.includes('track color'));
        expect(colorWarnings).toHaveLength(1);
        expect(colorWarnings[0]?.handling).toBe('partial');
        expect(colorWarnings[0]?.context).toBe('BadImport');
    });

    it('imports legacy Sourdaw oklch color attributes faithfully without a track color warning', () => {
        const parsed = parseProjectXml(
            '<Project version="1.0"><Structure><Track id="t0" name="Legacy" color="oklch(0.42 0.06 200)"/></Structure></Project>'
        );

        expect(parsed.tracks[0]?.color).toBe('#1b575a');
        expect(parsed.warnings.filter((warning) => warning.details?.includes('track color'))).toEqual([]);
    });

    it('keeps importing external hex colors and tracks without color cleanly, while still warning on invalid colors', () => {
        const external = parseProjectXml(
            '<Project version="1.0"><Structure>' +
                '<Track id="t0" name="Hex" color="#22c55e"/>' +
                '<Track id="t1" name="NoColor"/>' +
                '<Track id="t2" name="Bad" color="red"/>' +
                '</Structure></Project>'
        );

        expect(external.tracks[0]?.color).toBe('#22c55e');
        expect(external.tracks[1]?.color).toBe('#f97316'); // structural index 1 fallback, unchanged
        expect(external.tracks[2]?.color).toBe('#eab308'); // structural index 2 fallback, unchanged

        const colorWarnings = external.warnings.filter((warning) => warning.details?.includes('track color'));
        expect(colorWarnings).toHaveLength(1);
        expect(colorWarnings[0]?.context).toBe('Bad');
    });
});
