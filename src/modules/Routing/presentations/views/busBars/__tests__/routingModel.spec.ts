import { describe, expect, it } from 'vitest';

import { type Track } from '../../../../models/TrackViewTypes';
import { buildRoutingModel } from '../routingModel';

const track = (over: Partial<Track> & Pick<Track, 'id' | 'kind'>): Track => ({
    name: over.id,
    color: '#888',
    sends: [],
    outputId: 'master',
    parentId: null,
    hidden: false,
    collapsed: false,
    ...over,
});

const bus = track({ id: 'bus', kind: 'bus' });
const folder = track({ id: 'kit', kind: 'folder', collapsed: true });

const member = (id: string, over: Partial<Track> = {}): Track =>
    track({ id, kind: 'audio', parentId: 'kit', outputId: 'kit', ...over });

const columnIds = (tracks: Track[]): string[] => buildRoutingModel(tracks).columns.map((line) => line.track.id);

describe('buildRoutingModel', () => {
    it('puts one column at a closed folder place and keeps a bus inside it as a rail', () => {
        const tracks = [
            track({ id: 'lead', kind: 'midi' }),
            folder,
            member('clap'),
            track({ id: 'inside-bus', kind: 'bus', parentId: 'kit' }),
            track({ id: 'vox', kind: 'audio' }),
        ];

        expect(columnIds(tracks)).toEqual(['lead', 'kit', 'vox']);
        expect(buildRoutingModel(tracks).buses.map((line) => line.track.id)).toEqual(['inside-bus']);
    });

    it('gives a closed folder without audio or MIDI tracks no column', () => {
        expect(columnIds([folder, track({ id: 'inside-bus', kind: 'bus', parentId: 'kit' })])).toEqual([]);
    });

    it('bundles the loudest of two different levels', () => {
        const [line] = buildRoutingModel([
            folder,
            member('clap', { sends: [{ busId: 'bus', level: 0.25, preFader: false }] }),
            member('hat', { sends: [{ busId: 'bus', level: 0.5, preFader: false }] }),
            bus,
        ]).columns;

        expect(line?.sends.get('bus')?.level).toBe(0.5);
        expect(line?.sends.get('bus')?.agreement).toBe('differs');
    });

    it('marks a bundled send as some when the senders agree and a track does not send', () => {
        const [line] = buildRoutingModel([
            folder,
            member('clap', { sends: [{ busId: 'bus', level: 0.5, preFader: false }] }),
            member('hat'),
            bus,
        ]).columns;

        expect(line?.sends.get('bus')).toEqual({
            level: 0.5,
            agreement: 'some',
            members: [{ name: 'clap', level: 0.5, preFader: false }],
        });
    });

    it('marks a bundled send as differing when only the tap point differs', () => {
        const [line] = buildRoutingModel([
            folder,
            member('clap', { sends: [{ busId: 'bus', level: 0.5, preFader: false }] }),
            member('hat', { sends: [{ busId: 'bus', level: 0.5, preFader: true }] }),
            bus,
        ]).columns;

        expect(line?.sends.get('bus')).toEqual({
            level: 0.5,
            agreement: 'differs',
            members: [
                { name: 'clap', level: 0.5, preFader: false },
                { name: 'hat', level: 0.5, preFader: true },
            ],
        });
    });

    it('ends a bundle where its folder outputs when its tracks output to the folder or there', () => {
        const [line] = buildRoutingModel([
            { ...folder, outputId: 'bus' },
            member('clap'),
            member('hat', { outputId: 'bus' }),
            bus,
        ]).columns;

        expect(line?.end).toEqual({ kind: 'bus', id: 'bus' });
        expect(line?.splitOutputs).toEqual([]);
    });

    it('ends a bundle whose tracks output to different places on Master and says so', () => {
        const [line] = buildRoutingModel([folder, member('clap'), member('hat', { outputId: 'bus' }), bus]).columns;

        expect(line?.end).toEqual({ kind: 'master' });
        expect(line?.splitOutputs).toEqual([
            { name: 'clap', destination: 'Master' },
            { name: 'hat', destination: 'bus' },
        ]);
    });

    it('treats an output that no longer exists as Master', () => {
        const [line] = buildRoutingModel([track({ id: 'lead', kind: 'audio', outputId: 'gone' })]).columns;

        expect(line?.end).toEqual({ kind: 'master' });
    });

    it('gives a row to each folder an output passes through, in track order', () => {
        const model = buildRoutingModel([
            track({ id: 'group', kind: 'folder' }),
            track({ id: 'sub', kind: 'folder', outputId: 'group' }),
            track({ id: 'lead', kind: 'audio', outputId: 'sub' }),
        ]);

        expect(model.folderRows.map((row) => [row.track.id, row.end])).toEqual([
            ['group', { kind: 'master' }],
            ['sub', { kind: 'folder', id: 'group' }],
        ]);
    });
});
