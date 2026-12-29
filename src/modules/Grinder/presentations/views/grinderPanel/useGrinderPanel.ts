import { useEffect, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';

import { type GrinderPatch, type GrinderUiSection } from '../../../models/GrinderPatch';
import { grinderNeuralLibraryStore } from '../../../stores/grinderNeuralLibraryStore';
import { getGrinderState, grinderStore, type GrinderState } from '../../../stores/grinderStore';
import { loadGrinderPatchWithAudio } from '../../../useCases/grinderParamBridge/loadGrinderPatchWithAudio';
import { hydrateGrinderPatchFromProject } from '../../../useCases/hydrateGrinderPatchFromProject';

import { useGrinderNeuralLibrary } from './useGrinderNeuralLibrary';

function selectProjectParameterSnapshot(state: TrackStoreState | null, deviceId: string): string {
    const tracks = state?.tracks ?? [];
    const targets = tracks.flatMap((track) =>
        track.devices
            .filter((device) => device.id === deviceId)
            .map((device) => ({
                owner: track.id,
                kind: track.kind,
                ownerCount: tracks.filter((candidate) => candidate.id === track.id).length,
                type: device.type,
                parameters: device.parameterValues,
            }))
    );
    // Metadata-only writes must not replay the audio patch. Keep project and
    // eligibility changes visible even when their parameter values are equal.
    return canonicalJson({ project: captureProjectIdentity(), targets });
}

export function useGrinderPanel(deviceId: string) {
    const allInstances = useStore(grinderStore, {});
    const neuralLibraryHydrated = useStoreSelector(grinderNeuralLibraryStore, (library) => library?.hydrated ?? false);
    const projectParameterSnapshot = useStoreSelector(trackStore, (state) =>
        selectProjectParameterSnapshot(state, deviceId)
    );
    const state: GrinderState = allInstances[deviceId] ?? getGrinderState(deviceId);
    const patch = state.patch;
    const [query, setQuery] = useState('');
    const [category, setCategory] = useState('All');
    const [selection, setSelection] = useState({ deviceId, section: patch.uiSection });
    if (selection.deviceId !== deviceId) {
        setSelection({ deviceId, section: patch.uiSection });
    }
    const section = selection.deviceId === deviceId ? selection.section : patch.uiSection;

    function selectSection(next: GrinderUiSection): void {
        setSelection({ deviceId, section: next });
    }

    function replacePatch(next: GrinderPatch): void {
        loadGrinderPatchWithAudio(deviceId, next);
    }

    // The restore effect ran in a child deck in the original panel, so it
    // commits before the parent's hydration effect. Keep that order now that
    // both effects live here.
    const neuralLibrary = useGrinderNeuralLibrary(patch, replacePatch);

    useEffect(() => {
        hydrateGrinderPatchFromProject(deviceId);
    }, [deviceId, projectParameterSnapshot, neuralLibraryHydrated]);

    function changeSearch(value: string): void {
        setQuery(value);
        if (section !== 'browse') {
            selectSection('browse');
        }
    }

    return {
        state,
        patch,
        query,
        category,
        setCategory,
        section,
        selectSection,
        changeSearch,
        replacePatch,
        neuralLibrary,
    };
}
