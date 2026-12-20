import { change, from } from '@automerge/automerge';
import { describe, expect, it } from 'vitest';

import { type TempoAudioSourcePromotionSnapshot } from '../../events/tempoAudioSourceSnapshots';
import {
    captureTempoSourceOwnerValue,
    isTempoAudioSourcePromotion,
    normalizeTempoSourceOwnerContext,
    readTempoSourceClockValue,
    tempoSourcePromotionsEqual,
} from '../tempoAudioSourcePromotion';
import { createTempoSourceOwnerContext } from '../tempoSourceOwnerContext';

function plan(): TempoAudioSourcePromotionSnapshot {
    return {
        version: 1,
        clips: [
            {
                trackId: 'audio',
                collection: 'active',
                alternativeId: 'main',
                clipId: 'source',
                inputs: {
                    startBeat: 0,
                    endBeat: 12,
                    audioOffsetBeats: 8,
                    audioBufferId: 'bursts',
                    loopEnabled: true,
                    loopLength: 4,
                },
                before: {},
                after: {
                    audioOffsetSeconds: 4,
                    audioUnwrappedOffsetSeconds: 4,
                    audioLoopStartSeconds: 4,
                    audioLoopPassEntrySeconds: 4,
                    audioLoopPassOriginBeat: 0,
                },
            },
        ],
        takes: [
            {
                trackId: 'audio',
                laneId: 'lane',
                takeId: 'selected',
                clipId: 'source',
                inputs: { startBeat: 0, endBeat: 12, sourceOffsetBeats: 4 },
                before: {},
                after: { sourceOffsetSeconds: 2 },
            },
        ],
        regions: [
            {
                trackId: 'audio',
                laneId: 'lane',
                takeId: 'selected',
                clipId: 'source',
                startBeat: 1,
                endBeat: 11,
                before: { present: false },
                after: {
                    present: true,
                    value: {
                        startBeat: 1,
                        audioOffsetSeconds: 6.5,
                        audioLoopStartSeconds: 6.5,
                        audioLoopPassEntrySeconds: 6.5,
                        audioLoopPassOriginBeat: 1,
                        loopOriginBeat: 1,
                        loopLength: 4,
                    },
                },
            },
        ],
        gaps: [
            {
                trackId: 'audio',
                laneId: 'lane',
                clipId: 'source',
                startBeat: 0,
                endBeat: 1,
                before: { present: false },
                after: {
                    present: true,
                    value: {
                        startBeat: 0,
                        audioOffsetSeconds: 4,
                        audioLoopStartSeconds: 4,
                        audioLoopPassEntrySeconds: 4,
                        audioLoopPassOriginBeat: 0,
                        loopOriginBeat: 0,
                        loopLength: 4,
                    },
                },
            },
        ],
        gapFieldPresence: [{ trackId: 'audio', laneId: 'lane', before: false, after: true }],
    };
}

describe('tempo source owner normalization work', () => {
    it('authenticates every raw clip before reading unrelated projected fields', () => {
        const clips = [
            {
                id: 'first',
                startBeat: 1,
                get name(): string {
                    throw new Error('unrelated field read');
                },
            },
            { id: 'second', startBeat: 4 },
        ];
        const value = (startBeat: number) => ({ present: true as const, value: { startBeat } });
        const rows = clips.map(({ id }, index) => ({
            owner: {
                kind: 'clip' as const,
                trackId: 'track',
                collection: 'active' as const,
                alternativeId: 'main',
                clipId: id,
            },
            fields: ['startBeat'],
            before: value(index + 1),
            read: value(index + 10),
            after: value(index + 20),
        }));
        expect(
            normalizeTempoSourceOwnerContext(
                { tracks: { tracks: [{ id: 'track', activeAlternativeId: 'main', clips }] } },
                { rows },
                'clip'
            )
        ).toBeNull();
    });

    it('refuses a mismatched witness before reading unrelated fields', () => {
        const clip = {
            id: 'clip',
            startBeat: 4,
            get name(): string {
                throw new Error('unrelated field read');
            },
        };
        const owner = {
            kind: 'clip' as const,
            trackId: 'track',
            collection: 'active' as const,
            alternativeId: 'main',
            clipId: 'clip',
        };
        const value = (startBeat: number) => ({ present: true as const, value: { startBeat } });
        const witness = { rows: [{ owner, fields: ['startBeat'], before: value(1), read: value(2), after: value(3) }] };
        expect(
            normalizeTempoSourceOwnerContext(
                { tracks: { tracks: [{ id: 'track', activeAlternativeId: 'main', clips: [clip] }] } },
                witness
            )
        ).toBeNull();
    });

    it('shares a real draft row with its fork and reads missing fields afresh', () => {
        const owner = {
            kind: 'clip' as const,
            trackId: 'track',
            collection: 'active' as const,
            alternativeId: 'main',
            clipId: 'clip',
        };
        const context: {
            tracks: {
                tracks: {
                    id: string;
                    activeAlternativeId: string;
                    clips: { id: string; name: string; startBeat?: number }[];
                }[];
            };
        } = {
            tracks: { tracks: [{ id: 'track', activeAlternativeId: 'main', clips: [{ id: 'clip', name: 'keep' }] }] },
        };
        const doc = from(context);
        change(doc, (draft) => {
            const original = createTempoSourceOwnerContext(draft);
            const row = original.read(owner);
            let forkRow: Readonly<Record<string, unknown>> | undefined;
            const projected = original.fork((source, field) => {
                forkRow = source;
                return source[field];
            });
            expect(projected.replace(owner, ['startBeat'], { present: true, value: { startBeat: 2 } })).toBe(true);
            expect(forkRow).toBe(row);
            expect(projected.finish()?.tracks.tracks[0]?.clips[0]?.startBeat).toBe(2);
            const clip = draft.tracks.tracks[0]!.clips[0]!;
            const value = (value: Record<string, number>) => ({ present: true as const, value });
            const witness = {
                rows: [
                    {
                        owner,
                        fields: ['startBeat'],
                        before: value({}),
                        read: value({ startBeat: 2 }),
                        after: value({ startBeat: 3 }),
                    },
                ],
            };
            expect(normalizeTempoSourceOwnerContext(draft, witness)?.tracks.tracks[0]?.clips[0]?.startBeat).toBe(2);
            expect(
                normalizeTempoSourceOwnerContext(draft, witness, 'clip')?.tracks.tracks[0]?.clips[0]?.startBeat
            ).toBe(2);
            clip.startBeat = 3;
            expect(normalizeTempoSourceOwnerContext(draft, witness)?.tracks.tracks[0]?.clips[0]?.startBeat).toBe(2);
            expect(normalizeTempoSourceOwnerContext(draft, witness, 'clip')).toBeNull();
            delete clip.startBeat;
            expect(normalizeTempoSourceOwnerContext(draft, witness)?.tracks.tracks[0]?.clips[0]?.startBeat).toBe(2);
            expect(
                normalizeTempoSourceOwnerContext(draft, witness, 'clip')?.tracks.tracks[0]?.clips[0]?.startBeat
            ).toBe(2);
        });
    });
    it('reads each witnessed raw leaf once while preserving unselected fields', () => {
        let reads = 0;
        const clips = Array.from({ length: 128 }, (_, index) => ({
            id: `clip-${index}`,
            get startBeat() {
                reads += 1;
                return index;
            },
            name: `name-${index}`,
        }));
        const rows = clips.map((_, index) => ({
            owner: {
                kind: 'clip' as const,
                trackId: 'track',
                collection: 'active' as const,
                alternativeId: 'main',
                clipId: `clip-${index}`,
            },
            fields: ['startBeat'],
            before: { present: true as const, value: { startBeat: index } },
            read: { present: true as const, value: { startBeat: index + 1000 } },
            after: { present: true as const, value: { startBeat: index + 2000 } },
        }));
        const normalized = normalizeTempoSourceOwnerContext(
            { tracks: { tracks: [{ id: 'track', activeAlternativeId: 'main', clips }] } },
            { rows }
        );
        expect(reads).toBe(clips.length);
        expect(normalized?.tracks.tracks[0]?.clips[127]).toMatchObject({ startBeat: 1127, name: 'name-127' });
    });

    it('normalizes each current draft state and observes a later slot afresh', () => {
        const owner = {
            kind: 'clip' as const,
            trackId: 'track',
            collection: 'active' as const,
            alternativeId: 'main',
            clipId: 'clip',
        };
        const witness = {
            rows: [
                {
                    owner,
                    fields: ['startBeat'],
                    before: { present: true as const, value: { startBeat: 1 } },
                    read: { present: true as const, value: { startBeat: 2 } },
                    after: { present: true as const, value: { startBeat: 3 } },
                },
            ],
        };
        const doc = from({
            tracks: {
                tracks: [
                    { id: 'track', activeAlternativeId: 'main', clips: [{ id: 'clip', startBeat: 1, name: 'keep' }] },
                ],
            },
        });
        change(doc, (draft) => {
            const clip = draft.tracks.tracks[0]!.clips[0]!;
            for (const value of [1, 2, 3]) {
                clip.startBeat = value;
                const result = normalizeTempoSourceOwnerContext(draft, witness);
                expect(result?.tracks.tracks[0]?.clips[0]).toEqual({ id: 'clip', startBeat: 2, name: 'keep' });
                const strict = normalizeTempoSourceOwnerContext(draft, witness, 'clip');
                if (value === 1) {
                    expect(strict?.tracks.tracks[0]?.clips[0]?.startBeat).toBe(2);
                } else {
                    expect(strict).toBeNull();
                }
                expect(clip.startBeat).toBe(value);
            }
            clip.startBeat = 4;
            expect(normalizeTempoSourceOwnerContext(draft, witness)).toBeNull();
        });
    });

    it('reads inherited and non-enumerable selected fields from the original row', () => {
        const owner = {
            kind: 'clip' as const,
            trackId: 'track',
            collection: 'active' as const,
            alternativeId: 'main',
            clipId: 'clip',
        };
        const inherited = Object.assign(Object.create({ startBeat: 1 }), { id: 'clip', name: 'keep' });
        const hidden = Object.defineProperty({ id: 'clip', name: 'keep' }, 'startBeat', { value: 1 });
        const value = (startBeat: number) => ({ present: true as const, value: { startBeat } });
        const witness = { rows: [{ owner, fields: ['startBeat'], before: value(1), read: value(2), after: value(3) }] };
        for (const clip of [inherited, hidden]) {
            const result = normalizeTempoSourceOwnerContext(
                { tracks: { tracks: [{ id: 'track', activeAlternativeId: 'main', clips: [clip] }] } },
                witness
            );
            expect(result?.tracks.tracks[0]?.clips[0]).toEqual({ id: 'clip', name: 'keep', startBeat: 2 });
        }
    });

    it('shares row proxies between raw capture and projected replacement', () => {
        const present = (value: Readonly<Record<string, unknown>>) => ({ present: true as const, value });
        let rowReads = 0;
        let leafAccesses = 0;
        const rows = [{ id: 'clip', startBeat: 1, name: 'keep' }];
        const clips = new Proxy(rows, {
            get(target, key, receiver) {
                const value: unknown = Reflect.get(target, key, receiver);
                if (key !== '0' || !value || typeof value !== 'object') {
                    return value;
                }
                rowReads += 1;
                return new Proxy(value, {
                    get(row, field, rowReceiver) {
                        if (field === 'startBeat') leafAccesses += 1;
                        return Reflect.get(row, field, rowReceiver);
                    },
                    getOwnPropertyDescriptor(row, field) {
                        if (field === 'startBeat') leafAccesses += 1;
                        return Reflect.getOwnPropertyDescriptor(row, field);
                    },
                });
            },
        });
        const owner = {
            kind: 'clip' as const,
            trackId: 'track',
            collection: 'active' as const,
            alternativeId: 'main',
            clipId: 'clip',
        };
        const result = normalizeTempoSourceOwnerContext(
            { tracks: { tracks: [{ id: 'track', activeAlternativeId: 'main', clips }] } },
            {
                rows: [
                    {
                        owner,
                        fields: ['startBeat'],
                        before: present({ startBeat: 1 }),
                        read: present({ startBeat: 2 }),
                        after: present({ startBeat: 3 }),
                    },
                ],
            }
        );
        expect(rowReads).toBe(1);
        expect(leafAccesses).toBe(2);
        expect(result?.tracks.tracks[0]?.clips[0]).toEqual({ id: 'clip', startBeat: 2, name: 'keep' });
    });

    it('normalizes dense sources on a mutable Automerge draft without changing the draft', () => {
        const tracks = Array.from({ length: 24 }, (_, trackIndex) => ({
            id: `track-${trackIndex}`,
            activeAlternativeId: 'main',
            clips: Array.from({ length: 32 }, (_, clipIndex) => ({
                id: `clip-${clipIndex}`,
                startBeat: clipIndex,
                endBeat: clipIndex + 4,
                type: 'audio',
                fileId: `file-${trackIndex}-${clipIndex}`,
            })),
        }));
        const rows = tracks.flatMap((track) =>
            track.clips.map((clip) => {
                const owner = {
                    kind: 'clip' as const,
                    trackId: track.id,
                    collection: 'active' as const,
                    alternativeId: 'main',
                    clipId: clip.id,
                };
                const before = { present: true as const, value: { startBeat: clip.startBeat } };
                const read = { present: true as const, value: { startBeat: clip.startBeat + 100 } };
                return { owner, fields: ['startBeat'], before, read, after: read };
            })
        );
        const doc = from({ tracks: { tracks } });
        change(doc, (draft) => {
            const result = normalizeTempoSourceOwnerContext(draft, { rows });
            expect(result?.tracks.tracks[23]?.clips[31]).toMatchObject({ fileId: 'file-23-31', startBeat: 131 });
            expect(draft.tracks.tracks[23]?.clips[31]?.startBeat).toBe(31);
        });
    });

    it('bounds raw clip identity reads while preserving every normalized row', () => {
        let identityReads = 0;
        let trackIdentityReads = 0;
        const tracks = Array.from({ length: 8 }, (_, trackIndex) => ({
            get id() {
                trackIdentityReads += 1;
                return `track-${trackIndex}`;
            },
            activeAlternativeId: 'main',
            clips: Array.from({ length: 16 }, (_, clipIndex) => ({
                get id() {
                    identityReads += 1;
                    return `clip-${clipIndex}`;
                },
                startBeat: clipIndex,
                name: `untouched-${trackIndex}-${clipIndex}`,
            })),
        }));
        const rows = tracks.flatMap((track) =>
            track.clips.map((clip) => {
                const owner = {
                    kind: 'clip' as const,
                    trackId: track.id,
                    collection: 'active' as const,
                    alternativeId: 'main',
                    clipId: clip.id,
                };
                const before = { present: true as const, value: { startBeat: clip.startBeat } };
                const read = { present: true as const, value: { startBeat: clip.startBeat + 100 } };
                const after = { present: true as const, value: { startBeat: clip.startBeat + 200 } };
                return { owner, fields: ['startBeat'], before, read, after };
            })
        );
        identityReads = 0;
        trackIdentityReads = 0;
        const normalized = normalizeTempoSourceOwnerContext({ tracks: { tracks } }, { rows });
        const reads = identityReads;
        const trackReads = trackIdentityReads;
        expect(
            normalized?.tracks.tracks.map((track) =>
                track.clips.map(({ id, startBeat, name }) => ({ id, startBeat, name }))
            )
        ).toStrictEqual(
            tracks.map((track) =>
                track.clips.map(({ id, startBeat, name }) => ({ id, startBeat: startBeat + 100, name }))
            )
        );
        expect(tracks.map((track) => track.clips.map((clip) => clip.startBeat))).toStrictEqual(
            Array.from({ length: 8 }, () => Array.from({ length: 16 }, (_, index) => index))
        );
        // Ten identity reads per row permits several linear source passes.
        expect(reads).toBeLessThanOrEqual(rows.length * 10);
        expect(trackReads).toBeLessThanOrEqual(tracks.length * 10);
    });
});

describe('source owner projection boundaries', () => {
    const present = (value: Readonly<Record<string, unknown>>) => ({ present: true as const, value });
    const absent = { present: false as const };

    it('distinguishes absent, duplicate, invalid and active alternative owners', () => {
        const owner = {
            kind: 'clip' as const,
            trackId: 't',
            collection: 'active' as const,
            alternativeId: 'a',
            clipId: 'c',
        };
        const context = {
            tracks: {
                tracks: [
                    {
                        id: 't',
                        activeAlternativeId: 'a',
                        clips: [{ id: 'c' }],
                        alternatives: [
                            { id: 'a', clips: [{ id: 'c' }] },
                            { id: 'b', clips: [{ id: 'd' }] },
                        ],
                    },
                ],
            },
        };
        expect(captureTempoSourceOwnerValue(context, owner, ['id'])).toEqual(present({ id: 'c' }));
        expect(captureTempoSourceOwnerValue(context, { ...owner, clipId: 'missing' }, ['id'])).toEqual(absent);
        expect(captureTempoSourceOwnerValue(context, { ...owner, collection: 'alternative' }, ['id'])).toBeNull();
        expect(
            captureTempoSourceOwnerValue(
                context,
                { ...owner, collection: 'alternative', alternativeId: 'b', clipId: 'd' },
                ['id']
            )
        ).toEqual(present({ id: 'd' }));
        expect(
            captureTempoSourceOwnerValue(
                { tracks: { tracks: [context.tracks.tracks[0], context.tracks.tracks[0]] } },
                owner,
                ['id']
            )
        ).toBeNull();
        expect(
            captureTempoSourceOwnerValue(
                { tracks: { tracks: [{ ...context.tracks.tracks[0], clips: [{ id: 'c' }, { id: 'c' }] }] } },
                owner,
                ['id']
            )
        ).toBeNull();
    });

    it('keeps sparse and malformed rows while resolving a later valid owner', () => {
        const owner = {
            kind: 'clip' as const,
            trackId: 't',
            collection: 'active' as const,
            alternativeId: 'a',
            clipId: 'c',
        };
        const clips: unknown[] = ['malformed', { startBeat: 9 }, { id: 'c', startBeat: 1, name: 'kept' }];
        const tracks: unknown[] = ['malformed'];
        tracks[2] = { id: 't', activeAlternativeId: 'a', clips };
        const context = { tracks: { tracks } };
        const before = present({ startBeat: 1 });
        const read = present({ startBeat: 2 });
        expect(captureTempoSourceOwnerValue(context, owner, ['startBeat'])).toEqual(before);
        expect(captureTempoSourceOwnerValue({}, owner, ['startBeat'])).toBeNull();
        expect(
            captureTempoSourceOwnerValue({}, { kind: 'take', trackId: 't', laneId: 'l', takeId: 'x' }, [])
        ).toBeNull();
        const result = normalizeTempoSourceOwnerContext(context, {
            rows: [{ owner, fields: ['startBeat'], before, read, after: before }],
        });
        expect(Object.hasOwn(tracks, 1)).toBe(false);
        expect(Object.hasOwn(result?.tracks.tracks ?? [], 1)).toBe(false);
        expect(result?.tracks.tracks[0]).toBe('malformed');
        expect(result?.tracks.tracks[2]).toEqual({
            id: 't',
            activeAlternativeId: 'a',
            clips: ['malformed', { startBeat: 9 }, { id: 'c', startBeat: 2, name: 'kept' }],
        });
        expect(clips[2]).toEqual({ id: 'c', startBeat: 1, name: 'kept' });
        const alternatives: unknown[] = [];
        alternatives[1] = { id: 'b', clips: [{ id: 'alt', startBeat: 1 }] };
        const lanes: unknown[] = [];
        lanes[1] = { id: 'l', trackId: 't', takes: [{ id: 'take', sourceOffsetSeconds: 1 }] };
        const other = {
            tracks: { tracks: [{ id: 't', activeAlternativeId: 'a', alternatives }] },
            takeLanes: { lanes },
        };
        const alt = {
            kind: 'clip' as const,
            trackId: 't',
            collection: 'alternative' as const,
            alternativeId: 'b',
            clipId: 'alt',
        };
        const take = { kind: 'take' as const, trackId: 't', laneId: 'l', takeId: 'take' };
        const projected = normalizeTempoSourceOwnerContext(other, {
            rows: [
                { owner: alt, fields: ['startBeat'], before, read, after: before },
                {
                    owner: take,
                    fields: ['sourceOffsetSeconds'],
                    before: present({ sourceOffsetSeconds: 1 }),
                    read: present({ sourceOffsetSeconds: 2 }),
                    after: present({ sourceOffsetSeconds: 1 }),
                },
            ],
        });
        expect(Object.hasOwn(projected?.tracks.tracks[0]?.alternatives ?? [], 0)).toBe(false);
        expect(Object.hasOwn(projected?.takeLanes.lanes ?? [], 0)).toBe(false);
        expect(projected?.tracks.tracks[0]?.alternatives[1]).toEqual({ id: 'b', clips: [{ id: 'alt', startBeat: 2 }] });
        expect(projected?.takeLanes.lanes[1]).toEqual({
            id: 'l',
            trackId: 't',
            takes: [{ id: 'take', sourceOffsetSeconds: 2 }],
        });
    });

    it('retains canonical selected values and rejects present unsupported fields', () => {
        const owner = {
            kind: 'clip' as const,
            trackId: 't',
            collection: 'active' as const,
            alternativeId: 'a',
            clipId: 'c',
        };
        const context = {
            tracks: {
                tracks: [
                    {
                        id: 't',
                        activeAlternativeId: 'a',
                        clips: [{ id: 'c', startBeat: -0, endBeat: Infinity, extra: 'x' }],
                    },
                ],
            },
        };
        expect(captureTempoSourceOwnerValue(context, owner, ['startBeat', 'endBeat', 'missing'])).toEqual(
            present({ startBeat: 0, endBeat: null })
        );
        expect(captureTempoSourceOwnerValue(context, owner, ['extra'])).toBeNull();
    });

    it('projects missing gaps explicitly, rejects missing take and region collections, and inserts in order', () => {
        const gap = { kind: 'gap' as const, trackId: 't', laneId: 'l', clipId: 'c', startBeat: 2, endBeat: 3 };
        const context = { takeLanes: { lanes: [{ id: 'l', trackId: 't', label: 'keep' }] } };
        const empty = normalizeTempoSourceOwnerContext(context, {
            rows: [{ owner: gap, fields: [], before: absent, read: absent, after: absent }],
        });
        expect(empty?.takeLanes.lanes[0]).toEqual({ id: 'l', trackId: 't', label: 'keep', baseGapAudioSources: [] });
        const inheritedLane = Object.assign(
            Object.create({ baseGapAudioSources: [{ clipId: 'c', startBeat: 2, endBeat: 3 }] }),
            { id: 'l', trackId: 't' }
        );
        expect(captureTempoSourceOwnerValue({ takeLanes: { lanes: [inheritedLane] } }, gap, [])).toEqual(absent);
        expect(normalizeTempoSourceOwnerContext(context, { rows: [] })).toBe(context);
        expect(
            captureTempoSourceOwnerValue(context, { kind: 'take', trackId: 't', laneId: 'l', takeId: 'x' }, [])
        ).toBeNull();
        expect(
            captureTempoSourceOwnerValue(
                context,
                { kind: 'region', trackId: 't', laneId: 'l', takeId: 'x', startBeat: 2, endBeat: 3 },
                []
            )
        ).toBeNull();
        const existing = {
            takeLanes: {
                lanes: [
                    {
                        id: 'l',
                        trackId: 't',
                        baseGapAudioSources: [{ clipId: 'c', startBeat: 4, endBeat: 5, name: 'later' }],
                    },
                ],
            },
        };
        const read = present({ clipId: 'c', startBeat: 2, endBeat: 3 });
        const result = normalizeTempoSourceOwnerContext(existing, {
            rows: [{ owner: gap, fields: ['clipId', 'startBeat', 'endBeat'], before: absent, read, after: absent }],
        });
        expect(result?.takeLanes.lanes[0]?.baseGapAudioSources).toEqual([
            { clipId: 'c', startBeat: 2, endBeat: 3 },
            { clipId: 'c', startBeat: 4, endBeat: 5, name: 'later' },
        ]);
    });

    it('projects active and inactive clips, takes, regions and gaps together on a mutable draft', () => {
        const context = {
            tracks: {
                tracks: [
                    {
                        id: 't',
                        activeAlternativeId: 'a',
                        clips: [{ id: 'active', startBeat: 1, name: 'main' }],
                        alternatives: [{ id: 'b', clips: [{ id: 'other', startBeat: 2, name: 'alt' }] }],
                    },
                ],
            },
            takeLanes: {
                lanes: [
                    {
                        id: 'l',
                        trackId: 't',
                        takes: [{ id: 'take', sourceOffsetSeconds: 1, name: 'take' }],
                        activeCompRegions: [{ takeId: 'take', startBeat: 1, endBeat: 2, sourceOffsetSeconds: 1 }],
                        baseGapAudioSources: [{ clipId: 'active', startBeat: 2, endBeat: 3, sourceOffsetSeconds: 1 }],
                    },
                ],
            },
        };
        const values = (value: number) => ({
            before: present({ sourceOffsetSeconds: value }),
            read: present({ sourceOffsetSeconds: value + 1 }),
            after: present({ sourceOffsetSeconds: value }),
        });
        const clipValues = (value: number) => ({
            before: present({ startBeat: value }),
            read: present({ startBeat: value + 10 }),
            after: present({ startBeat: value }),
        });
        const rows = [
            {
                owner: {
                    kind: 'clip' as const,
                    trackId: 't',
                    collection: 'active' as const,
                    alternativeId: 'a',
                    clipId: 'active',
                },
                fields: ['startBeat'],
                ...clipValues(1),
            },
            {
                owner: {
                    kind: 'clip' as const,
                    trackId: 't',
                    collection: 'alternative' as const,
                    alternativeId: 'b',
                    clipId: 'other',
                },
                fields: ['startBeat'],
                ...clipValues(2),
            },
            {
                owner: { kind: 'take' as const, trackId: 't', laneId: 'l', takeId: 'take' },
                fields: ['sourceOffsetSeconds'],
                ...values(1),
            },
            {
                owner: { kind: 'region' as const, trackId: 't', laneId: 'l', takeId: 'take', startBeat: 1, endBeat: 2 },
                fields: ['sourceOffsetSeconds'],
                ...values(1),
            },
            {
                owner: { kind: 'gap' as const, trackId: 't', laneId: 'l', clipId: 'active', startBeat: 2, endBeat: 3 },
                fields: ['sourceOffsetSeconds'],
                ...values(1),
            },
        ];
        change(from(context), (draft) => {
            const result = normalizeTempoSourceOwnerContext(draft, { rows });
            expect(result?.tracks.tracks[0]?.clips[0]).toEqual({ id: 'active', startBeat: 11, name: 'main' });
            expect(result?.tracks.tracks[0]?.alternatives[0]?.clips[0]).toEqual({
                id: 'other',
                startBeat: 12,
                name: 'alt',
            });
            expect(result?.takeLanes.lanes[0]?.takes[0]).toEqual({ id: 'take', sourceOffsetSeconds: 2, name: 'take' });
            expect(result?.takeLanes.lanes[0]?.activeCompRegions[0]?.sourceOffsetSeconds).toBe(2);
            expect(result?.takeLanes.lanes[0]?.baseGapAudioSources[0]?.sourceOffsetSeconds).toBe(2);
            expect(draft.takeLanes.lanes[0]?.takes[0]?.sourceOffsetSeconds).toBe(1);
            draft.takeLanes.lanes[0]!.takes[0]!.sourceOffsetSeconds = 2;
            const strict = normalizeTempoSourceOwnerContext(draft, { rows }, 'clip');
            expect(strict?.takeLanes.lanes[0]?.takes[0]?.sourceOffsetSeconds).toBe(2);
        });
        const duplicateLane = { takeLanes: { lanes: [context.takeLanes.lanes[0], context.takeLanes.lanes[0]] } };
        expect(captureTempoSourceOwnerValue(duplicateLane, rows[2]!.owner, ['sourceOffsetSeconds'])).toBeNull();
        const duplicateRegion = {
            takeLanes: {
                lanes: [
                    {
                        ...context.takeLanes.lanes[0],
                        activeCompRegions: [
                            context.takeLanes.lanes[0]!.activeCompRegions[0],
                            context.takeLanes.lanes[0]!.activeCompRegions[0],
                        ],
                    },
                ],
            },
        };
        expect(captureTempoSourceOwnerValue(duplicateRegion, rows[3]!.owner, ['sourceOffsetSeconds'])).toBeNull();
        const duplicateAlternative = {
            tracks: {
                tracks: [
                    {
                        ...context.tracks.tracks[0],
                        alternatives: [
                            context.tracks.tracks[0]!.alternatives[0],
                            context.tracks.tracks[0]!.alternatives[0],
                        ],
                    },
                ],
            },
        };
        expect(captureTempoSourceOwnerValue(duplicateAlternative, rows[1]!.owner, ['startBeat'])).toBeNull();
    });

    it('rejects ambiguity introduced by an earlier projected rekey', () => {
        const owner = {
            kind: 'clip' as const,
            trackId: 't',
            collection: 'active' as const,
            alternativeId: 'a',
            clipId: 'old',
        };
        const occupied = { ...owner, clipId: 'occupied' };
        const context = {
            tracks: { tracks: [{ id: 't', activeAlternativeId: 'a', clips: [{ id: 'old' }, { id: 'occupied' }] }] },
        };
        const witness = {
            rows: [
                {
                    owner,
                    fields: ['id'],
                    before: present({ id: 'old' }),
                    read: present({ id: 'occupied' }),
                    after: present({ id: 'old' }),
                },
                {
                    owner: occupied,
                    fields: ['id'],
                    before: present({ id: 'occupied' }),
                    read: present({ id: 'occupied' }),
                    after: present({ id: 'occupied' }),
                },
            ],
        };
        expect(normalizeTempoSourceOwnerContext(context, witness)).toBeNull();
        expect(context.tracks.tracks[0]?.clips).toEqual([{ id: 'old' }, { id: 'occupied' }]);
    });

    it('matches signed zero range identities but never matches NaN', () => {
        const owner = {
            kind: 'region' as const,
            trackId: 't',
            laneId: 'l',
            takeId: 'take',
            startBeat: -0,
            endBeat: Infinity,
        };
        const context = {
            takeLanes: {
                lanes: [
                    {
                        id: 'l',
                        trackId: 't',
                        activeCompRegions: [
                            { takeId: 'take', startBeat: 0, endBeat: Infinity, sourceOffsetSeconds: 1 },
                            { takeId: 'take', startBeat: NaN, endBeat: 2 },
                        ],
                    },
                ],
            },
        };
        expect(captureTempoSourceOwnerValue(context, owner, ['sourceOffsetSeconds'])).toEqual(
            present({ sourceOffsetSeconds: 1 })
        );
        expect(captureTempoSourceOwnerValue(context, { ...owner, startBeat: NaN, endBeat: 2 }, [])).toEqual(absent);
    });

    it('applies rekeys in sequence and reads a fresh draft on each call', () => {
        const owner = {
            kind: 'clip' as const,
            trackId: 't',
            collection: 'active' as const,
            alternativeId: 'a',
            clipId: 'old',
        };
        const newer = { ...owner, clipId: 'new' };
        const initial = {
            tracks: { tracks: [{ id: 't', activeAlternativeId: 'a', clips: [{ id: 'old', name: 'keep' }] }] },
        };
        const witness = {
            rows: [
                {
                    owner,
                    fields: ['id'],
                    before: present({ id: 'old' }),
                    read: present({ id: 'new' }),
                    after: present({ id: 'old' }),
                },
                { owner: newer, fields: ['id'], before: absent, read: present({ id: 'final' }), after: absent },
            ],
        };
        const result = normalizeTempoSourceOwnerContext(initial, witness);
        expect(result?.tracks.tracks[0]?.clips).toEqual([{ id: 'final', name: 'keep' }]);
        const doc = from(initial);
        change(doc, (draft) => {
            expect(captureTempoSourceOwnerValue(draft, owner, ['id'])).toEqual(present({ id: 'old' }));
            draft.tracks.tracks[0]!.clips[0]!.id = 'new';
            expect(captureTempoSourceOwnerValue(draft, owner, ['id'])).toEqual(absent);
            expect(captureTempoSourceOwnerValue(draft, newer, ['id'])).toEqual(present({ id: 'new' }));
        });
    });
});

describe('tempo source-promotion value decoder', () => {
    it('captures selected raw source fields with the former JSON number representation', () => {
        const owner = {
            kind: 'clip' as const,
            trackId: 'audio',
            collection: 'active' as const,
            alternativeId: 'main',
            clipId: 'source',
        };
        const audioSource = {
            startBeat: -0,
            audioOffsetSeconds: -0,
            audioLoopStartSeconds: -0,
            audioLoopPassEntrySeconds: -0,
            audioLoopPassOriginBeat: -0,
            loopOriginBeat: -0,
            loopLength: 4,
        };
        const clip = { id: 'source', startBeat: -0, audioOffsetSeconds: -0, audioSource, name: 'cosmetic' };
        const context = { tracks: { tracks: [{ id: 'audio', activeAlternativeId: 'main', clips: [clip] }] } };
        const fields = ['id', 'startBeat', 'audioOffsetSeconds', 'audioSource', 'fileId'];
        const expected = {
            present: true,
            value: {
                id: clip.id,
                startBeat: 0,
                audioOffsetSeconds: 0,
                audioSource: {
                    startBeat: 0,
                    audioOffsetSeconds: 0,
                    audioLoopStartSeconds: 0,
                    audioLoopPassEntrySeconds: 0,
                    audioLoopPassOriginBeat: 0,
                    loopOriginBeat: 0,
                    loopLength: 4,
                },
            },
        };
        expect(captureTempoSourceOwnerValue(context, owner, fields)).toStrictEqual(expected);
        expect(captureTempoSourceOwnerValue(from(context), owner, fields)).toStrictEqual(expected);
        expect(Object.hasOwn(expected.value, 'fileId')).toBe(false);
    });

    it('keeps the former selected nonfinite number capture as null', () => {
        const owner = {
            kind: 'clip' as const,
            trackId: 'audio',
            collection: 'active' as const,
            alternativeId: 'main',
            clipId: 'source',
        };
        const context = {
            tracks: {
                tracks: [
                    { id: 'audio', activeAlternativeId: 'main', clips: [{ id: 'source', startBeat: Number.NaN }] },
                ],
            },
        };
        expect(captureTempoSourceOwnerValue(context, owner, ['startBeat'])).toStrictEqual({
            present: true,
            value: { startBeat: null },
        });
    });

    it('decodes a complete bounded source programme without consulting live project state', () => {
        const wire = JSON.stringify(plan());
        expect(wire).toContain('"audioOffsetSeconds":4');
        expect(wire).toContain('"audioLoopPassOriginBeat":0');
        expect(wire).toContain('"before":{}');
        expect(isTempoAudioSourcePromotion(JSON.parse(wire))).toBe(true);
    });

    it('keeps canonical zero and fresh defaults independent of stale legacy beats', () => {
        const original = plan();
        const clip = original.clips[0]!;
        const value = {
            ...original,
            takes: [],
            regions: [],
            gaps: [],
            gapFieldPresence: [],
            clips: [
                {
                    ...clip,
                    inputs: { ...clip.inputs, audioOffsetBeats: 99 },
                    before: { audioOffsetSeconds: 0 },
                    after: {
                        audioOffsetSeconds: 0,
                        audioUnwrappedOffsetSeconds: 0,
                        audioLoopStartSeconds: 0,
                        audioLoopPassEntrySeconds: 0,
                        audioLoopPassOriginBeat: 0,
                    },
                },
            ],
        };
        expect(isTempoAudioSourcePromotion(value)).toBe(true);
        expect(
            isTempoAudioSourcePromotion({
                ...value,
                clips: [
                    {
                        ...value.clips[0],
                        after: {
                            ...value.clips[0]!.after,
                            audioOffsetSeconds: 49.5,
                        },
                    },
                ],
            })
        ).toBe(false);
    });

    it.each([
        { audioUnwrappedOffsetSeconds: 0 },
        { audioLoopStartSeconds: 0 },
        { audioOffsetSeconds: Number.NaN },
        { audioOffsetSeconds: undefined },
    ])('rejects orphan or malformed prior source fields %j', (before) => {
        const value = plan();
        expect(isTempoAudioSourcePromotion({ ...value, clips: [{ ...value.clips[0], before }] })).toBe(false);
    });

    it('rejects an incomplete newly written loop tuple', () => {
        const value = plan();
        const { audioLoopPassOriginBeat: _omitted, ...after } = value.clips[0]!.after;
        expect(isTempoAudioSourcePromotion({ ...value, clips: [{ ...value.clips[0], after }] })).toBe(false);
    });

    it('rejects unknown fields rather than treating copied private authorization as input', () => {
        expect(isTempoAudioSourcePromotion({ ...plan(), authorization: true })).toBe(false);
    });

    it('rejects an active stored-copy alias and duplicate located source owner', () => {
        const value = plan();
        expect(isTempoAudioSourcePromotion({ ...value, clips: [...value.clips, value.clips[0]] })).toBe(false);
        expect(
            isTempoAudioSourcePromotion({
                ...value,
                clips: [
                    ...value.clips,
                    {
                        ...value.clips[0],
                        collection: 'alternative',
                        clipId: 'stale-copy',
                    },
                ],
            })
        ).toBe(false);
    });

    it('rejects cross-owner and out-of-source-range support metadata', () => {
        const value = plan();
        expect(
            isTempoAudioSourcePromotion({ ...value, regions: [{ ...value.regions[0], trackId: 'peer-track' }] })
        ).toBe(false);
        expect(isTempoAudioSourcePromotion({ ...value, gaps: [{ ...value.gaps[0], endBeat: 13 }] })).toBe(false);
        expect(isTempoAudioSourcePromotion({ ...value, gapFieldPresence: [] })).toBe(false);
    });

    it('rejects a split placed origin pair and admits the original finite signed source basis', () => {
        const value = plan();
        const take = value.takes[0]!;
        const inputs = { ...take.inputs, passAnchorSeconds: 6, passDepthSeconds: 2, passSourceEndSeconds: 6 };
        const placed = {
            ...value,
            regions: [],
            takes: [
                { ...take, inputs, after: { sourceOffsetSeconds: 2, passOriginBeat: 0, passOriginSourceSeconds: 4 } },
            ],
        };
        expect(isTempoAudioSourcePromotion(placed)).toBe(true);
        expect(
            isTempoAudioSourcePromotion({
                ...placed,
                takes: [{ ...placed.takes[0], after: { sourceOffsetSeconds: 2, passOriginBeat: 0 } }],
            })
        ).toBe(false);
        expect(
            isTempoAudioSourcePromotion({
                ...placed,
                takes: [
                    {
                        ...placed.takes[0],
                        after: { sourceOffsetSeconds: 2, passOriginBeat: 0, passOriginSourceSeconds: -4 },
                    },
                ],
            })
        ).toBe(false);
    });
});

describe('tempoSourcePromotionsEqual', () => {
    it('treats two separately built structurally equal promotions as the same', () => {
        expect(tempoSourcePromotionsEqual(plan(), plan())).toBe(true);
    });

    it.each([
        [
            'clips',
            (promotion: TempoAudioSourcePromotionSnapshot) => ({
                ...promotion,
                clips: [{ ...promotion.clips[0]!, after: { ...promotion.clips[0]!.after, audioOffsetSeconds: 7.25 } }],
            }),
        ],
        [
            'takes',
            (promotion: TempoAudioSourcePromotionSnapshot) => ({
                ...promotion,
                takes: [{ ...promotion.takes[0]!, after: { sourceOffsetSeconds: 3.75 } }],
            }),
        ],
        [
            'regions',
            (promotion: TempoAudioSourcePromotionSnapshot) => ({
                ...promotion,
                regions: [{ ...promotion.regions[0]!, endBeat: 9.5 }],
            }),
        ],
        [
            'gaps',
            (promotion: TempoAudioSourcePromotionSnapshot) => ({
                ...promotion,
                gaps: [{ ...promotion.gaps[0]!, clipId: 'other-source' }],
            }),
        ],
    ])('is unequal in both directions when only %s differ', (_field, change) => {
        const changed = change(plan());

        expect(tempoSourcePromotionsEqual(plan(), changed)).toBe(false);
        expect(tempoSourcePromotionsEqual(changed, plan())).toBe(false);
    });

    it.each(['clips', 'takes', 'regions', 'gaps'] as const)('is unequal when %s gain a row', (field) => {
        const base = plan();
        const grown = { ...plan(), [field]: [...base[field], ...base[field]] };

        expect(tempoSourcePromotionsEqual(base, grown)).toBe(false);
        expect(tempoSourcePromotionsEqual(grown, base)).toBe(false);
    });

    it('ignores row order within a collection', () => {
        const base = plan();
        const second = { ...base.clips[0]!, clipId: 'second', trackId: 'audio-2' };
        const forward = { ...base, clips: [base.clips[0]!, second] };
        const reversed = { ...base, clips: [second, base.clips[0]!] };

        expect(tempoSourcePromotionsEqual(forward, reversed)).toBe(true);
        expect(tempoSourcePromotionsEqual(reversed, forward)).toBe(true);
    });

    it('still tells a reordered pair from one whose second row differs', () => {
        const base = plan();
        const second = { ...base.clips[0]!, clipId: 'second' };
        const third = { ...base.clips[0]!, clipId: 'third' };

        expect(
            tempoSourcePromotionsEqual(
                { ...base, clips: [base.clips[0]!, second] },
                { ...base, clips: [third, base.clips[0]!] }
            )
        ).toBe(false);
    });
});

describe('tempoSourcePromotionsEqual duplicate rows', () => {
    function withClips(ids: readonly string[]): TempoAudioSourcePromotionSnapshot {
        const base = plan();
        return { ...base, clips: ids.map((clipId) => ({ ...base.clips[0]!, clipId })) };
    }

    it('is unequal when the actual list repeats a row the expected list has once', () => {
        expect(tempoSourcePromotionsEqual(withClips(['a', 'a']), withClips(['a', 'b']))).toBe(false);
    });

    it('is unequal when the expected list repeats a row the actual list has once', () => {
        expect(tempoSourcePromotionsEqual(withClips(['a', 'b']), withClips(['a', 'a']))).toBe(false);
    });

    it('is equal when the same repeated rows appear in another order', () => {
        expect(tempoSourcePromotionsEqual(withClips(['a', 'b', 'a']), withClips(['a', 'a', 'b']))).toBe(true);
    });
});

describe('readTempoSourceClockValue', () => {
    it('reads the base tempo, not a default', () => {
        expect(readTempoSourceClockValue({ transport: { tempo: 93 } }, null)).toBe(93);
    });

    it('reads the named tempo-map change, not the base tempo', () => {
        const context = {
            transport: { tempo: 93 },
            tempoMap: {
                changes: [
                    { id: 'first', tempo: 141 },
                    { id: 'second', tempo: 77.5 },
                ],
            },
        };

        expect(readTempoSourceClockValue(context, 'second')).toBe(77.5);
    });

    it('reads nothing when two tempo-map changes share the id', () => {
        const context = {
            transport: { tempo: 93 },
            tempoMap: {
                changes: [
                    { id: 'shared', tempo: 141 },
                    { id: 'shared', tempo: 77.5 },
                ],
            },
        };

        expect(readTempoSourceClockValue(context, 'shared')).toBeNull();
    });

    it('reads nothing for an unknown change or a non-positive base tempo', () => {
        expect(
            readTempoSourceClockValue({ tempoMap: { changes: [{ id: 'first', tempo: 141 }] } }, 'missing')
        ).toBeNull();
        expect(readTempoSourceClockValue({ transport: { tempo: 0 } }, null)).toBeNull();
    });
});
