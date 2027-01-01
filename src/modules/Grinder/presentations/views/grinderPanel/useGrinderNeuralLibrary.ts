import { useEffect } from 'react';

import { useStore } from '#/infra/store/useStore';

import { type GrinderImportedNeuralModel, type GrinderPatch } from '../../../models/GrinderPatch';
import {
    DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
    grinderNeuralLibraryStore,
} from '../../../stores/grinderNeuralLibraryStore';
import { importGrinderNeuralModels } from '../../../useCases/importGrinderNeuralModels';
import { removeGrinderNeuralModel } from '../../../useCases/removeGrinderNeuralModel';
import { restoreGrinderNeuralLibrary } from '../../../useCases/restoreGrinderNeuralLibrary';

function visibleImportedEntries(
    patch: GrinderPatch,
    imported_entries: GrinderImportedNeuralModel[]
): GrinderImportedNeuralModel[] {
    const profile = patch.neuralModelProfile;
    if (
        patch.neuralModelSource === 'imported' &&
        profile !== null &&
        patch.neuralModelName !== '' &&
        !imported_entries.some((entry) => entry.id === patch.neuralModelId)
    ) {
        return [
            {
                id: patch.neuralModelId,
                source: 'imported' as const,
                name: patch.neuralModelName,
                family: patch.neuralModelFamily,
                placement: patch.neuralPlacement,
                description: 'Selected in this patch',
                importedAt: 0,
                sourceFileName: null,
                sourceFileText: null,
                profile,
            },
            ...imported_entries,
        ];
    }
    return imported_entries;
}

export function useGrinderNeuralLibrary(patch: GrinderPatch, replacePatch: (next: GrinderPatch) => void) {
    const neural_library_state = useStore(grinderNeuralLibraryStore, DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
    const imported_neural_entries = neural_library_state.entries;
    const visible_imported_entries = visibleImportedEntries(patch, imported_neural_entries);
    const is_importing_models = neural_library_state.importing;

    useEffect(() => {
        if (neural_library_state.hydrated || neural_library_state.loading) {
            return;
        }
        void restoreGrinderNeuralLibrary();
    }, [neural_library_state.hydrated, neural_library_state.loading]);

    function selectImportedNeuralModel(entry: GrinderImportedNeuralModel): void {
        replacePatch({
            ...patch,
            neuralModelId: entry.id,
            neuralModelName: entry.name,
            neuralModelFamily: entry.family,
            neuralModelSource: 'imported',
            neuralModelProfile: entry.profile,
            neuralPlacement: entry.placement,
            neuralTier: entry.profile.preferredTier,
        });
    }

    async function importNeuralModels(): Promise<void> {
        // The in-flight status is owned by importGrinderNeuralModels via the shared store,
        // so this handler stays free of component-local flag bookkeeping (and the unmount
        // hazard that came with resetting local state in an async finally).
        const imported_entries = await importGrinderNeuralModels();
        const first_entry = imported_entries[0];
        if (first_entry) {
            selectImportedNeuralModel(first_entry);
        }
    }

    async function removeImportedNeuralModel(entry: GrinderImportedNeuralModel): Promise<void> {
        await removeGrinderNeuralModel({ model_id: entry.id });
    }

    return {
        state: neural_library_state,
        visibleImportedEntries: visible_imported_entries,
        isImporting: is_importing_models,
        importNeuralModels,
        removeImportedNeuralModel,
        selectImportedNeuralModel,
    };
}

export type GrinderNeuralLibrary = ReturnType<typeof useGrinderNeuralLibrary>;
