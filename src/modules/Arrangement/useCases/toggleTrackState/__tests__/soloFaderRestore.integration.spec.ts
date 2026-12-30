/**
 * PFL holds a soloed strip's engine gain at unity. Whenever the hold ends the
 * strip must be given the fader as it stands now, and a change of solo mode
 * must re-plan at once. The planner and both use cases are real; only engine
 * writes are doubled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { soloModeStore } from '../../../stores/soloModeStore';
import { trackStore, type Track } from '../../../stores/trackStore';
import { setSoloMode } from '../../soloMode/setSoloMode';
import { applySoloLogic } from '../applySoloLogic';

const engine = vi.hoisted(() => ({
    gain: new Map<string, number>(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setTrackGain: (trackId: string, gain: number) => engine.gain.set(trackId, gain),
    setTrackMute: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

function patchTrack(trackId: string, patch: Partial<Track>): void {
    const tracks = trackStore.value?.tracks ?? [];
    trackStore.set({
        tracks: tracks.map((track) => (track.id === trackId ? { ...track, ...patch } : track)),
        selectedTrackId: null,
        ghostClips: [],
    });
}

function moveFader(trackId: string, gain: number): void {
    patchTrack(trackId, { gain });
    engine.gain.set(trackId, gain);
}

function soloInPfl(): void {
    soloModeStore.set({ soloMode: 'pfl' });
    patchTrack('a', { soloed: true });
    applySoloLogic();
}

beforeEach(() => {
    soloModeStore.set({ soloMode: 'sip' });
    trackStore.set({
        tracks: [
            TrackDummy.create({ id: 'a', kind: 'audio', gain: 0.8 }),
            TrackDummy.create({ id: 'b', kind: 'audio', gain: 0.5 }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    engine.gain.clear();
    engine.gain.set('a', 0.8);
    engine.gain.set('b', 0.5);
    applySoloLogic({ resetSavedGains: true });
});

afterEach(() => {
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    soloModeStore.set({ soloMode: 'sip' });
});

describe('the gain given back when a PFL hold ends', () => {
    it('is the fader as moved after the mode turned to SIP', () => {
        soloInPfl();
        soloModeStore.set({ soloMode: 'sip' });
        moveFader('a', 0.2);

        patchTrack('b', { muted: true });
        applySoloLogic();

        expect(engine.gain.get('a')).toBe(0.2);
    });

    it('is the fader as moved while soloed', () => {
        soloInPfl();
        moveFader('a', 0.2);

        patchTrack('a', { soloed: false });
        applySoloLogic();

        expect(engine.gain.get('a')).toBe(0.2);
    });

    it('is the unmoved fader value', () => {
        soloInPfl();
        expect(engine.gain.get('a')).toBe(1);

        patchTrack('a', { soloed: false });
        applySoloLogic();

        expect(engine.gain.get('a')).toBe(0.8);
    });

    it.each([
        { name: 'a call filtered to another track', options: { trackId: 'b' } },
        { name: 'a calculation-only call', options: { applyActions: false } },
    ])('is still owed after $name', ({ options }) => {
        soloInPfl();
        patchTrack('a', { soloed: false });

        applySoloLogic(options);
        expect(engine.gain.get('a')).toBe(1);

        patchTrack('a', { gain: 0.2 });
        applySoloLogic();

        expect(engine.gain.get('a')).toBe(0.2);
    });
});

describe('changing the solo mode while a solo is engaged', () => {
    it('gives the fader back on PFL to SIP', () => {
        soloInPfl();

        setSoloMode('sip');

        expect(engine.gain.get('a')).toBe(0.8);
    });

    it('holds the soloed strip at unity on SIP to PFL', () => {
        patchTrack('a', { soloed: true });
        applySoloLogic();

        setSoloMode('pfl');

        expect(engine.gain.get('a')).toBe(1);
    });
});
