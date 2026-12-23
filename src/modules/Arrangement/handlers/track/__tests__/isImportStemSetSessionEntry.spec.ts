import { describe, expect, it } from 'vitest';

import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { createImportedStemTracks } from '../../../useCases/stemImport/createImportedStemTracks';
import { isDiscardImportedStemSetSessionPayload, isImportStemSetSessionEntry } from '../isImportStemSetSessionEntry';

type ImportStemSetAction = Extract<AppAction, { type: 'importStemSet' }>;

const EMPTY_STEM_MIDI_GUARD = {
    notes: { present: false, value: [] },
    cc: { present: false, value: [] },
    pitchBends: { present: false, value: [] },
    migrated: false,
};

function makeImportAction(): ImportStemSetAction {
    return {
        type: 'importStemSet',
        payload: {
            selectionId: 'sel-1',
            groupName: 'Stems',
            projectTempo: 120,
            folderId: 'folder-stems',
            folderColor: '#556677',
            folderAlternativeId: 'alt-folder',
            stems: [
                {
                    stemId: 'stem-kick',
                    sourceName: 'hihat.wav',
                    role: 'hi-hat',
                    sourceTempo: 100,
                    durationSeconds: 6,
                    sourceBytes: 1024,
                    decodedBytes: 2048,
                    audioBufferId: 'buf-kick',
                    assetHash: 'hash-kick',
                    assetLeaseId: 'lease-kick',
                    trackId: 'track-kick',
                    trackName: 'Hi-Hat',
                    trackGain: 0.58,
                    trackPan: 15,
                    trackColor: '#aa2222',
                    trackAlternativeId: 'alt-kick',
                    clipId: 'clip-kick',
                },
                {
                    stemId: 'stem-bass',
                    sourceName: 'guitar-l.wav',
                    role: 'guitar-left',
                    sourceTempo: 120,
                    durationSeconds: 4,
                    sourceBytes: 512,
                    decodedBytes: 1024,
                    audioBufferId: 'buf-bass',
                    trackId: 'track-bass',
                    trackName: 'Guitar L',
                    trackGain: 0.62,
                    trackPan: -20,
                    trackColor: '#22aa22',
                    trackAlternativeId: 'alt-bass',
                    clipId: 'clip-bass',
                },
            ],
        },
    };
}

function makeValidEntry(action: ImportStemSetAction = makeImportAction()): HandlerSessionActionEntry {
    const { folder, importedTracks } = createImportedStemTracks(action);
    const guards = [
        {
            trackId: folder.id,
            generatedMidiStateGuard: {
                entityJson: JSON.stringify(folder),
                midiByClipIdJson: '{}',
            },
        },
        ...importedTracks.map((track) => ({
            trackId: track.id,
            generatedMidiStateGuard: {
                entityJson: JSON.stringify(track),
                midiByClipIdJson: JSON.stringify({ [track.clips[0]!.id]: EMPTY_STEM_MIDI_GUARD }),
            },
        })),
    ];
    return {
        action,
        inverseAction: {
            type: 'discardImportedStemSet',
            payload: {
                folderId: action.payload.folderId,
                stemTrackIds: action.payload.stems.map((stem) => stem.trackId),
                guards,
            },
        },
        redoAction: action,
    };
}

describe('isDiscardImportedStemSetSessionPayload and isImportStemSetSessionEntry', () => {
    it('accepts a valid importStemSet entry and discardImportedStemSet payload', () => {
        const entry = makeValidEntry();
        expect(isDiscardImportedStemSetSessionPayload(entry.inverseAction?.payload)).toBe(true);
        expect(isImportStemSetSessionEntry(entry)).toBe(true);
    });

    it('rejects unpaired assetLeaseId/assetHash, invalid role, and duplicate stem identities', () => {
        const unpaired = makeImportAction();
        unpaired.payload.stems[0] = { ...unpaired.payload.stems[0]!, assetLeaseId: undefined };
        expect(isImportStemSetSessionEntry(makeValidEntry(unpaired))).toBe(false);

        const badRole = makeImportAction();
        badRole.payload.stems[0] = {
            ...badRole.payload.stems[0]!,
            role: 'cowbell' as ImportStemSetAction['payload']['stems'][number]['role'],
        };
        expect(isImportStemSetSessionEntry(makeValidEntry(badRole))).toBe(false);

        const dupClip = makeImportAction();
        dupClip.payload.stems[1] = { ...dupClip.payload.stems[1]!, clipId: dupClip.payload.stems[0]!.clipId };
        expect(isImportStemSetSessionEntry(makeValidEntry(dupClip))).toBe(false);

        const emptyAssetPair = makeImportAction();
        emptyAssetPair.payload.stems[0] = { ...emptyAssetPair.payload.stems[0]!, assetHash: '', assetLeaseId: '' };
        expect(isImportStemSetSessionEntry(makeValidEntry(emptyAssetPair))).toBe(false);

        const outOfRangePan = makeImportAction();
        outOfRangePan.payload.stems[0] = { ...outOfRangePan.payload.stems[0]!, trackPan: 50.1 };
        expect(isImportStemSetSessionEntry(makeValidEntry(outOfRangePan))).toBe(false);

        const negativeOutOfRangePan = makeImportAction();
        negativeOutOfRangePan.payload.stems[0] = { ...negativeOutOfRangePan.payload.stems[0]!, trackPan: -50.1 };
        expect(isImportStemSetSessionEntry(makeValidEntry(negativeOutOfRangePan))).toBe(false);
    });

    it('rejects forged sends and alternative clips inside importStemSet guards', () => {
        const action = makeImportAction();
        const valid = makeValidEntry(action);
        const inversePayload = valid.inverseAction?.payload as Extract<
            AppAction,
            { type: 'discardImportedStemSet' }
        >['payload'];
        const forgedGuards = structuredClone(inversePayload.guards);
        const folder: unknown = JSON.parse(forgedGuards[0]!.generatedMidiStateGuard.entityJson);
        if (typeof folder !== 'object' || folder === null) {
            throw new Error('Expected parsed folder object');
        }
        forgedGuards[0]!.generatedMidiStateGuard.entityJson = JSON.stringify({
            ...folder,
            sends: [{ busId: 'bus-x', level: 0.5, preFader: false }],
        });
        expect(isDiscardImportedStemSetSessionPayload({ ...inversePayload, guards: forgedGuards })).toBe(false);

        const altGuards = structuredClone(inversePayload.guards);
        const stem: unknown = JSON.parse(altGuards[1]!.generatedMidiStateGuard.entityJson);
        if (
            typeof stem !== 'object' ||
            stem === null ||
            !('clips' in stem) ||
            !('alternatives' in stem) ||
            !Array.isArray(stem.alternatives)
        ) {
            throw new Error('Expected parsed stem object');
        }
        const firstAlt: unknown = stem.alternatives[0];
        if (typeof firstAlt !== 'object' || firstAlt === null) {
            throw new Error('Expected parsed alternative object');
        }
        altGuards[1]!.generatedMidiStateGuard.entityJson = JSON.stringify({
            ...stem,
            alternatives: [{ ...firstAlt, clips: stem.clips }],
        });
        expect(isDiscardImportedStemSetSessionPayload({ ...inversePayload, guards: altGuards })).toBe(false);

        const monitoringGuards = structuredClone(inversePayload.guards);
        monitoringGuards[1]!.generatedMidiStateGuard.entityJson = JSON.stringify({
            ...stem,
            inputMonitoring: 'off',
        });
        expect(isDiscardImportedStemSetSessionPayload({ ...inversePayload, guards: monitoringGuards })).toBe(false);

        const clips = Array.isArray(stem.clips) ? stem.clips : [];
        const firstClip: unknown = clips[0];
        if (typeof firstClip !== 'object' || firstClip === null) {
            throw new Error('Expected parsed stem clip object');
        }
        for (const extraClipFields of [{ loopEnabled: true }, { audioOffsetSeconds: 1 }, { assetHash: '' }]) {
            const extraClipGuards = structuredClone(inversePayload.guards);
            extraClipGuards[1]!.generatedMidiStateGuard.entityJson = JSON.stringify({
                ...stem,
                clips: [{ ...firstClip, ...extraClipFields }],
            });
            expect(isDiscardImportedStemSetSessionPayload({ ...inversePayload, guards: extraClipGuards })).toBe(false);
        }
    });

    it('rejects mismatched redo, mismatched stretch ratio, and non-empty stem MIDI guard', () => {
        const entry = makeValidEntry();
        expect(
            isImportStemSetSessionEntry({
                ...entry,
                redoAction: {
                    type: 'importStemSet',
                    payload: { ...(entry.action.payload as ImportStemSetAction['payload']), projectTempo: 125 },
                },
            })
        ).toBe(false);

        const inversePayload = entry.inverseAction?.payload as Extract<
            AppAction,
            { type: 'discardImportedStemSet' }
        >['payload'];
        const tamperedGuards = structuredClone(inversePayload.guards);
        tamperedGuards[1]!.generatedMidiStateGuard.midiByClipIdJson = JSON.stringify({
            'clip-kick': { ...EMPTY_STEM_MIDI_GUARD, migrated: true },
        });
        expect(
            isDiscardImportedStemSetSessionPayload({
                ...inversePayload,
                guards: tamperedGuards,
            })
        ).toBe(false);

        const badTempo = makeImportAction();
        badTempo.payload.projectTempo = 140;
        expect(
            isImportStemSetSessionEntry({
                action: badTempo,
                inverseAction: entry.inverseAction,
                redoAction: badTempo,
            })
        ).toBe(false);
    });

    it('rejects extra keys on discard payload and reordered guards', () => {
        const entry = makeValidEntry();
        const inversePayload = entry.inverseAction?.payload as Extract<
            AppAction,
            { type: 'discardImportedStemSet' }
        >['payload'];
        expect(isDiscardImportedStemSetSessionPayload({ ...inversePayload, extra: true })).toBe(false);
        expect(
            isDiscardImportedStemSetSessionPayload({
                ...inversePayload,
                guards: [inversePayload.guards[0]!, inversePayload.guards[2]!, inversePayload.guards[1]!],
            })
        ).toBe(false);
    });
});
