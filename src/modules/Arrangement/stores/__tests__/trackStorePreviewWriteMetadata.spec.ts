import { change, from, toJS, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Container } from '#/infra/di/Container';
import {
    AutomergeStorageWriteConflictError,
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { createTrack, type Clip, type Track } from '../../models/Track';
import { prepareTempoAudioSourceWrite } from '../../useCases/comping/prepareTempoAudioSourceWrite';
import { liveTempoTimeline } from '../../useCases/liveTempoTimeline';
import { prepareTempoAudioSources } from '../../useCases/prepareTempoAudioSources';
import { takeLaneStore } from '../takeLaneStore';
import { runWithTempoAudioSourceTrackIntent } from '../tempoAudioSourceWriteIntent';
import { trackStore } from '../trackStore';

type TrackSlot = { tracks: Track[] };
type RootDocument = Record<string, unknown> & { tracks: TrackSlot };
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

const TEMPO = 120;

let live: Doc<RootDocument>;

const plain = (value: Doc<RootDocument>): RootDocument => toJS(value);

function seedTrack(): Track {
    const clip: Clip = ClipDummy.create({
        id: 'c',
        trackId: 't',
        type: 'audio',
        startBeat: 0,
        endBeat: 8,
        audioOffsetBeats: 1,
    });
    return { ...createTrack({ id: 't', name: 'Audio', kind: 'audio' }), clips: [clip] };
}

/**
 * The tempo edit's source promotion, authored the way the tempo handler authors it: the intent is
 * captured against the live stores, before any preview or transaction scope opens over them.
 */
function prepareSourcePromotion() {
    const promotion = prepareTempoAudioSources({ timeline: liveTempoTimeline });
    if (!promotion) {
        throw new Error('Expected the tempo edit to capture a source promotion');
    }
    const prepared = prepareTempoAudioSourceWrite({
        promotion,
        direction: 'promote',
        timeline: liveTempoTimeline,
        clock: { transport: transportStore.value, tempoMap: tempoMapStore.value },
        target: { tempoChangeId: null, expectedBpm: TEMPO, bpm: 140 },
    });
    if (!prepared?.tracks) {
        throw new Error('Expected the source promotion to prepare a track write');
    }
    const { tracks, projected, intent } = prepared;
    return () =>
        runWithTempoAudioSourceTrackIntent(intent, () => trackStore.set({ ...tracks, tracks: projected.tracks }));
}

const renameTrack = (): void => {
    const current = trackStore.value;
    if (!current) {
        throw new Error('Expected the track store to hold a value');
    }
    trackStore.set({ ...current, tracks: current.tracks.map((track) => ({ ...track, name: 'Renamed' })) });
};

const writeTrackSequence = (promote: () => void) => (): void => {
    promote();
    renameTrack();
};

describe('track writes inside a command preview over a store with write metadata', () => {
    beforeEach(() => {
        Container.clear();
        live = from<RootDocument>({ tracks: { tracks: [] } });
        configureAutomergeStoragePort({
            getDoc: () => live,
            hasDoc: () => true,
            getSemanticMessage: () => undefined,
            mutateDoc: ({ changeFn }: Parameters<TestPort['mutateDoc']>[0]) => {
                live = change(live, (draft) => changeFn(draft));
            },
        });
        resetAutomergeStorageProjections('root');
        transportStore.set({ ...defaultTransportState, tempo: TEMPO });
        tempoMapStore.set({ changes: [] });
        takeLaneStore.set({ lanes: [] });
        trackStore.set({ tracks: [seedTrack()], selectedTrackId: 't', ghostClips: [] });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it('previews a metadata-carrying write sequence to the slot a commit produces, then releases cleanly', () => {
        const before = plain(live);
        const sequence = writeTrackSequence(prepareSourcePromotion());
        const preview = createAutomergeStoragePreview(new Map([['root', live]]));
        let previewed: Readonly<Record<string, unknown>> | undefined;
        try {
            preview.scope(sequence);
            previewed = preview.getDocument('root');
        } finally {
            preview.release();
        }

        // Releasing leaves the live document, the projection and the pending queue as they were.
        expect(plain(live)).toEqual(before);
        expect(trackStore.value?.tracks[0]?.name).toBe('Audio');
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        flushAutomergeStorageWrites();
        expect(plain(live)).toEqual(before);

        runWithAutomergeStorageTransaction(undefined, sequence).commit();
        flushAutomergeStorageWrites();
        const committed = plain(live).tracks;
        expect(committed.tracks[0]?.name).toBe('Renamed');
        expect(committed.tracks[0]?.clips[0]).toHaveProperty('audioOffsetSeconds');
        expect(previewed?.tracks).toEqual(committed);
    });

    it('refuses a source write whose clip inputs a peer changed, in a preview as on a commit', () => {
        const promote = prepareSourcePromotion();
        // The peer moves the clip end after this writer read its inputs: the store was not rehydrated.
        live = change(live, (draft) => {
            const clip = draft.tracks.tracks[0]?.clips[0];
            if (clip) {
                clip.endBeat = 12;
            }
        });
        const before = plain(live);
        expect(before.tracks.tracks[0]?.clips[0]?.endBeat).toBe(12);

        const preview = createAutomergeStoragePreview(new Map([['root', live]]));
        try {
            expect(() => preview.scope(promote)).toThrow(AutomergeStorageWriteConflictError);
        } finally {
            preview.release();
        }

        const transaction = runWithAutomergeStorageTransaction(undefined, promote);
        try {
            expect(() => transaction.commit()).toThrow(AutomergeStorageWriteConflictError);
        } finally {
            transaction.abort();
        }
        expect(plain(live)).toEqual(before);
    });
});
