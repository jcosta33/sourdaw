import { describe, expect, it } from 'vitest';

import { isExactTrackSnapshot } from '../../stores/isExactTrackSnapshot';
import { decodeTrackSnapshot } from '../../stores/trackSnapshotDecode';
import { isDefaultTrackName, nextDefaultTrackName } from '../DefaultTrackName';
import { createTrack, normalizeTrack } from '../Track';

describe('Canonical VCA track model and snapshot invariants', () => {
    it('creates a canonical vca track with unity gain and no audio path', () => {
        const track = createTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' });

        expect(track.kind).toBe('vca');
        expect(track.gain).toBe(1.0);
        expect(track.pan).toBe(0);
        expect(track.armed).toBe(false);
        expect(track.clips).toEqual([]);
        expect(track.devices).toEqual([]);
        expect(track.sends).toEqual([]);
        expect(track.midiFx).toEqual([]);
        expect(track.frozen).toBe(false);
        expect(track.freezeState).toEqual({ status: 'unfrozen' });
        expect(track.inputId).toBeNull();
        expect(track.outputId).toBe('');
        expect(track.soloSafe).toBe(false);
        expect(track.vcaGroupId).toBeNull();
        expect(track.midiOutputTrackId).toBeNull();
        expect(track.followChordTrack).toBe(false);
        expect(isExactTrackSnapshot(track, 'vca-1')).toBe(true);
    });

    it('numbers default VCA track names sequentially under the VCA label', () => {
        expect(nextDefaultTrackName('vca', [])).toBe('VCA 1');
        expect(nextDefaultTrackName('vca', [{ kind: 'vca', name: 'VCA 1' }])).toBe('VCA 2');
        expect(isDefaultTrackName({ kind: 'vca', name: 'VCA 2' })).toBe(true);
        expect(isDefaultTrackName({ kind: 'audio', name: 'VCA 1' })).toBe(false);
    });

    it('strips audio-path fields when normalizing a vca track, including alternative clips', () => {
        const normalized = normalizeTrack({
            id: 'vca-1',
            name: 'VCA 1',
            kind: 'vca',
            armed: true,
            pan: -30,
            outputId: 'master',
            inputId: 'mic-1',
            soloSafe: true,
            vcaGroupId: 'vca-parent',
            midiOutputTrackId: 'midi-1',
            followChordTrack: true,
            frozen: true,
            frozenBufferId: 'buf-1',
            freezeState: { status: 'frozen', frozenBufferId: 'buf-1' },
            clips: [
                {
                    id: 'c1',
                    trackId: 'vca-1',
                    name: 'Clip',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'audio',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#fff',
                    locked: false,
                    muted: false,
                },
            ],
            devices: [{ id: 'd1', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }],
            sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
            midiFx: [{ id: 'fx-1', name: 'Arp', type: 'arp', bypassed: false, parameterValues: {} }],
            alternatives: [
                {
                    id: 'alt-1',
                    name: 'Alt 1',
                    clips: [
                        {
                            id: 'c2',
                            trackId: 'vca-1',
                            name: 'Alt Clip',
                            startBeat: 0,
                            endBeat: 2,
                            type: 'audio',
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '#fff',
                            locked: false,
                            muted: false,
                        },
                    ],
                },
            ],
        });

        expect(normalized.gain).toBe(1.0);
        expect(normalized.pan).toBe(0);
        expect(normalized.armed).toBe(false);
        expect(normalized.outputId).toBe('');
        expect(normalized.inputId).toBeNull();
        expect(normalized.soloSafe).toBe(false);
        expect(normalized.vcaGroupId).toBeNull();
        expect(normalized.midiOutputTrackId).toBeNull();
        expect(normalized.followChordTrack).toBe(false);
        expect(normalized.frozen).toBe(false);
        expect(normalized.frozenBufferId).toBeUndefined();
        expect(normalized.freezeState).toEqual({ status: 'unfrozen' });
        expect(normalized.clips).toEqual([]);
        expect(normalized.devices).toEqual([]);
        expect(normalized.sends).toEqual([]);
        expect(normalized.midiFx).toEqual([]);
        expect(normalized.alternatives).toEqual([{ id: 'alt-1', name: 'Alt 1', clips: [] }]);
    });

    it('rejects forged vca snapshots carrying audio-path state in isExactTrackSnapshot and decodeTrackSnapshot', () => {
        const validVca = createTrack({ id: 'vca-1', name: 'VCA 1', kind: 'vca' });
        expect(decodeTrackSnapshot(validVca)).not.toBeNull();

        expect(isExactTrackSnapshot({ ...validVca, outputId: 'master' }, 'vca-1')).toBe(false);
        expect(isExactTrackSnapshot({ ...validVca, armed: true }, 'vca-1')).toBe(false);
        expect(isExactTrackSnapshot({ ...validVca, vcaGroupId: 'vca-2' }, 'vca-1')).toBe(false);
        expect(isExactTrackSnapshot({ ...validVca, soloSafe: true }, 'vca-1')).toBe(false);

        const forgedWithDevice = {
            ...validVca,
            devices: [{ id: 'd1', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }],
        };
        expect(isExactTrackSnapshot(forgedWithDevice, 'vca-1')).toBe(false);
        expect(decodeTrackSnapshot(forgedWithDevice)).toBeNull();

        const forgedWithSend = {
            ...validVca,
            sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
        };
        expect(decodeTrackSnapshot(forgedWithSend)).toBeNull();
    });

    it('preserves a saved VCA track with gain: 2 across normalization and snapshot decoding', () => {
        const savedVca = {
            ...createTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' }),
            gain: 2,
        };

        expect(normalizeTrack(savedVca).gain).toBe(2);
        expect(isExactTrackSnapshot(savedVca, 'vca-1')).toBe(true);
        expect(decodeTrackSnapshot(savedVca)?.gain).toBe(2);
    });
});
