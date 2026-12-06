import {
    GRINDER_NEURAL_DIGEST_PARAM_KEYS,
    GRINDER_NEURAL_IMPORTED_MODE_THRESHOLD,
    GRINDER_NEURAL_MODEL_MODE_KEY,
} from '#/utils/grinderNeuralParameterLaw';

import { grinderNeuralModelJson } from './GrinderNeuralModelJson';
import { grinderNeuralProfileFromParamValues, grinderNeuralProfilesEqual } from './GrinderNeuralProfileParams';
import { DEFAULT_PATCH, type GrinderImportedNeuralModel, type GrinderNeuralProfile } from './GrinderPatch';
import { applyGrinderProjectParameters } from './GrinderProjectParameterMap';

export type ResolvedGrinderImportedNeuralAudioPatch = Readonly<{
    neuralModelMode: 'imported';
    profile: GrinderNeuralProfile;
    modelJson: string;
}>;

export type GrinderImportedNeuralPatchResolution =
    | Readonly<{ status: 'none' }>
    | Readonly<{ status: 'resolved'; modelDigest: string; patch: ResolvedGrinderImportedNeuralAudioPatch }>
    | Readonly<{ status: 'unavailable'; reason: string }>
    | Readonly<{ status: 'ambiguous'; reason: string }>;

export function hasGrinderImportedNeuralMode(parameterValues: Readonly<Record<string, unknown>>): boolean {
    const mode = parameterValues[GRINDER_NEURAL_MODEL_MODE_KEY];
    return typeof mode === 'number' && mode > GRINDER_NEURAL_IMPORTED_MODE_THRESHOLD;
}

export function carriesGrinderNeuralModelDigest(parameterValues: Readonly<Record<string, unknown>>): boolean {
    return GRINDER_NEURAL_DIGEST_PARAM_KEYS.some((key) => typeof parameterValues[key] === 'number');
}

export function needsGrinderNeuralLibraryRestore(parameterValues: Readonly<Record<string, unknown>>): boolean {
    if (!hasGrinderImportedNeuralMode(parameterValues)) {
        return false;
    }
    return (
        carriesGrinderNeuralModelDigest(parameterValues) ||
        grinderNeuralProfileFromParamValues(parameterValues) !== null
    );
}

function findMatchingLibraryEntries(
    libraryEntries: readonly GrinderImportedNeuralModel[],
    carriesDigest: boolean,
    recordProfile: GrinderNeuralProfile | null,
    resolvedDigest: string | null
): readonly GrinderImportedNeuralModel[] {
    if (!carriesDigest && recordProfile) {
        return libraryEntries.filter((entry) => grinderNeuralProfilesEqual(entry.profile, recordProfile));
    }
    return libraryEntries.filter((entry) => entry.profile.modelDigest === resolvedDigest);
}

/** Resolve the imported NAM audio patch from project parameters and neural library entries. */
export function resolveGrinderImportedNeuralPatch(
    parameterValues: Readonly<Record<string, unknown>>,
    libraryEntries: readonly GrinderImportedNeuralModel[]
): GrinderImportedNeuralPatchResolution {
    if (!hasGrinderImportedNeuralMode(parameterValues)) {
        return { status: 'none' };
    }
    const carriesDigest = carriesGrinderNeuralModelDigest(parameterValues);
    const recordProfile = grinderNeuralProfileFromParamValues(parameterValues);
    if (carriesDigest && !recordProfile?.modelDigest) {
        return {
            status: 'unavailable',
            reason: 'Imported Grinder NAM content is unavailable in the neural library',
        };
    }
    const patch = applyGrinderProjectParameters(DEFAULT_PATCH, parameterValues, libraryEntries);
    const profile = patch.neuralModelProfile;
    if (!profile?.modelDigest && !carriesDigest) {
        return { status: 'none' };
    }
    if (!profile?.model) {
        return {
            status: 'unavailable',
            reason: 'Imported Grinder NAM content is unavailable in the neural library',
        };
    }
    const modelJson = grinderNeuralModelJson(profile.model);
    const matches = findMatchingLibraryEntries(libraryEntries, carriesDigest, recordProfile, profile.modelDigest);
    if (matches.some((entry) => !entry.profile.model || grinderNeuralModelJson(entry.profile.model) !== modelJson)) {
        return {
            status: 'ambiguous',
            reason: 'Imported Grinder NAM identity is ambiguous in the neural library',
        };
    }
    return {
        status: 'resolved',
        modelDigest: profile.modelDigest ?? '',
        patch: {
            neuralModelMode: 'imported',
            profile,
            modelJson,
        },
    };
}

/** Read the selected library content without retaining its mutable model objects. */
export function selectGrinderNeuralModelContent(
    parameterValues: Readonly<Record<string, unknown>>,
    libraryEntries: readonly GrinderImportedNeuralModel[]
): string | undefined {
    const resolved = resolveGrinderImportedNeuralPatch(parameterValues, libraryEntries);
    if (resolved.status === 'none') {
        return undefined;
    }
    if (resolved.status === 'resolved') {
        return resolved.patch.modelJson;
    }
    throw new Error(resolved.reason);
}
