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
                    sourceName: 'kick.wav',
                    role: 'kick',
                    sourceTempo: 100,
                    durationSeconds: 6,
                    sourceBytes: 1024,
                    decodedBytes: 2048,
                    audioBufferId: 'buf-kick',
                    assetHash: 'hash-kick',
                    assetLeaseId: 'lease-kick',
                    trackId: 'track-kick',
                    trackName: 'Kick',
                    trackGain: 0.9,
                    trackPan: 0,
                    trackColor: '#aa2222',
                    trackAlternativeId: 'alt-kick',
                    clipId: 'clip-kick',
                },
                {
                    stemId: 'stem-bass',
                    sourceName: 'bass.wav',
                    role: 'bass',
                    sourceTempo: 120,
                    durationSeconds: 4,
                    sourceBytes: 512,
                    decodedBytes: 1024,
                    audioBufferId: 'buf-bass',
                    trackId: 'track-bass',
                    trackName: 'Bass',
                    trackGain: 0.8,
                    trackPan: -0.2,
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
