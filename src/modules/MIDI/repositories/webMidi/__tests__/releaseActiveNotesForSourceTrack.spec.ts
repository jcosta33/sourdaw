import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createWebMidiNoteKey } from '../../../models/WebMidiTypes';
import { releaseActiveNotesForSourceTrack } from '../releaseActiveNotesForSourceTrack';
import { activeNotes, channelToNote } from '../state';

describe('releaseActiveNotesForSourceTrack', () => {
    beforeEach(() => {
        activeNotes.clear();
        channelToNote.clear();
    });

    it('stops only the withheld source’s voices and keeps its held entry for recording', () => {
        const stop = vi.fn();
        const otherStop = vi.fn();
        const sourceKey = createWebMidiNoteKey(0, 60);
        const otherKey = createWebMidiNoteKey(1, 64);
        activeNotes.set(sourceKey, {
            channel: 0,
            note: 60,
            velocity: 100,
            trackId: 'source-track',
            instrumentTrackId: 'dest-track',
            startTime: 0,
            startBeat: 4,
            osc: { stop } as never,
        });
        activeNotes.set(otherKey, {
            channel: 1,
            note: 64,
            velocity: 90,
            trackId: 'other-source',
            instrumentTrackId: 'dest-track',
            startTime: 0,
            startBeat: 0,
            osc: { stop: otherStop } as never,
        });
        channelToNote.set(0, sourceKey);
        channelToNote.set(1, otherKey);

        releaseActiveNotesForSourceTrack('source-track', {
            getCurrentTime: () => 1,
            getTrackStrip: () => undefined,
            releaseNativeNote: () => {},
        });

        expect(stop).toHaveBeenCalledTimes(1);
        expect(otherStop).not.toHaveBeenCalled();
        expect(activeNotes.get(sourceKey)).toMatchObject({
            trackId: 'source-track',
            instrumentTrackId: 'dest-track',
            startBeat: 4,
            velocity: 100,
        });
        expect(activeNotes.get(sourceKey)?.osc).toBeUndefined();
        expect(channelToNote.get(0)).toBe(sourceKey);
        expect(activeNotes.has(otherKey)).toBe(true);
    });

    it('keeps another source’s same-pitch voice on every instrument when a source is muted', () => {
        const sounding = new Set([
            'fermenter:2:60',
            'fermenter:3:60',
            'grandBoule:2:60',
            'grandBoule:3:60',
            'levain:2:60',
            'levain:3:60',
            'crumbs:2:60',
            'crumbs:3:60',
        ]);
        function releaseSounding(device: string, note: number, channel?: number): void {
            if (channel === undefined) {
                for (const voice of sounding) {
                    if (voice.endsWith(`:${note}`)) {
                        sounding.delete(voice);
                    }
                }
                return;
            }
            sounding.delete(`${device}:${channel}:${note}`);
        }
        const fermenter = vi.fn((note: number, _sampleFrame?: number, channel?: number) =>
            releaseSounding('fermenter', note, channel)
        );
        const grandBoule = vi.fn((note: number, _sampleFrame?: number, _releaseVelocity?: number, channel?: number) =>
            releaseSounding('grandBoule', note, channel)
        );
        const levain = vi.fn((note: number, _sampleFrame?: number, channel?: number) =>
            releaseSounding('levain', note, channel)
        );
        const crumbs = vi.fn((note: number, _sampleFrame?: number, channel?: number) =>
            releaseSounding('crumbs', note, channel)
        );
        const sourceKey = createWebMidiNoteKey(2, 60);
        const otherKey = createWebMidiNoteKey(3, 60);
        const devices = {
            fermenterDeviceId: 'fermenter-1',
            grandBouleDeviceId: 'grand-boule-1',
            levainDeviceId: 'levain-1',
            crumbsDeviceId: 'crumbs-1',
        };
        activeNotes.set(sourceKey, {
            channel: 2,
            note: 60,
            trackId: 'source-track',
            instrumentTrackId: 'dest-track',
            startTime: 0,
            startBeat: 4,
            ...devices,
        });
        activeNotes.set(otherKey, {
            channel: 3,
            note: 60,
            trackId: 'other-source',
            instrumentTrackId: 'dest-track',
            startTime: 0,
            startBeat: 0,
            ...devices,
        });
        const strip = {
            deviceNodes: [
                { deviceId: 'fermenter-1', fermenterControls: { noteOff: fermenter } },
                { deviceId: 'grand-boule-1', grandBouleControls: { noteOff: grandBoule } },
                { deviceId: 'levain-1', levainControls: { noteOff: levain } },
                { deviceId: 'crumbs-1', crumbsControls: { noteOff: crumbs } },
            ],
        };

        releaseActiveNotesForSourceTrack('source-track', {
            getCurrentTime: () => 1,
            getTrackStrip: () => strip,
            releaseNativeNote: () => {},
        });

        expect(fermenter).toHaveBeenCalledOnce();
        expect(fermenter).toHaveBeenCalledWith(60, undefined, 2);
        expect(grandBoule).toHaveBeenCalledOnce();
        expect(grandBoule).toHaveBeenCalledWith(60, undefined, undefined, 2);
        expect(levain).toHaveBeenCalledOnce();
        expect(levain).toHaveBeenCalledWith(60, undefined, 2);
        expect(crumbs).toHaveBeenCalledOnce();
        expect(crumbs).toHaveBeenCalledWith(60, undefined, 2);
        expect([...sounding].sort()).toEqual(['crumbs:3:60', 'fermenter:3:60', 'grandBoule:3:60', 'levain:3:60']);
    });
});
