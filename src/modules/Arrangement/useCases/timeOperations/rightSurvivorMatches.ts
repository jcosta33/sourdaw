import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { hasExactAudioSourceFields } from '#/utils/hasExactAudioSourceFields';

import { type Clip } from '../../models/Track';

import { timeOperationStateCodec } from './timeOperationStateCodec';

const AUDIO_SOURCE_FIELDS = new Set([
    'audioOffsetSeconds',
    'audioUnwrappedOffsetSeconds',
    'audioLoopStartSeconds',
    'audioLoopPassEntrySeconds',
    'audioLoopPassOriginBeat',
]);

function ownerFacets(clip: Clip): Record<string, unknown> {
    return Object.fromEntries(Object.entries(clip).filter(([key]) => !AUDIO_SOURCE_FIELDS.has(key)));
}

function audioOwnerFacetsMatch(candidate: Clip, original: Clip, expected: Clip): boolean {
    let expectedOwner = expected;
    if (original.loopEnabled) {
        expectedOwner = {
            ...expected,
            loopLength: projectClipLoopExpansion({
                clipDurationBeats: original.endBeat - original.startBeat,
                configuredLoopLengthBeats: original.loopLength,
                loopEnabled: true,
            }).loopLengthBeats,
        };
    }
    // The saved clock may no longer exist. Source-cut production proves source
    // seconds; satellite authority proves this exact range-derived owner.
    return timeOperationStateCodec.valuesEqual(ownerFacets(candidate), ownerFacets(expectedOwner));
}

/** Satellite writes follow erased clips and surviving re-keyed sources, never every shifted clip. */
export function rightSurvivorMatches(candidate: Clip, original: Clip, expected: Clip): boolean {
    if (!hasExactAudioSourceFields(original) || !hasExactAudioSourceFields(candidate)) {
        return false;
    }
    if (original.type !== 'audio') {
        return timeOperationStateCodec.valuesEqual(candidate, expected);
    }
    if (!Object.hasOwn(candidate, 'audioOffsetSeconds')) {
        return (
            !Object.hasOwn(original, 'audioOffsetSeconds') && timeOperationStateCodec.valuesEqual(candidate, expected)
        );
    }
    return audioOwnerFacetsMatch(candidate, original, expected);
}
