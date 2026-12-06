import { grinderNeuralModelJson } from './GrinderNeuralModelJson';
import { grinderNeuralProfileFromParamValues } from './GrinderNeuralProfileParams';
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

const DIGEST_PARAM_INDICES = [0, 1, 2, 3] as const;

export function hasGrinderImportedNeuralMode(parameterValues: Readonly<Record<string, unknown>>): boolean {
    return typeof parameterValues.neuralModelMode === 'number' && parameterValues.neuralModelMode > 0.5;
}

export function carriesGrinderNeuralModelDigest(parameterValues: Readonly<Record<string, unknown>>): boolean {
    return DIGEST_PARAM_INDICES.some((index) => typeof parameterValues[`neuralCustomModelDigest${index}`] === 'number');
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

/** Resolve the imported NAM audio patch from project parameters and neural library entries. */
export function resolveGrinderImportedNeuralPatch(
    parameterValues: Readonly<Record<string, unknown>>,
    libraryEntries: readonly GrinderImportedNeuralModel[]
): GrinderImportedNeuralPatchResolution {
    if (!hasGrinderImportedNeuralMode(parameterValues)) {
        return { status: 'none' };
    }
    const patch = applyGrinderProjectParameters(DEFAULT_PATCH, parameterValues, libraryEntries);
    const profile = patch.neuralModelProfile;
    const carriesDigest = carriesGrinderNeuralModelDigest(parameterValues);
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
    const matches = libraryEntries.filter((entry) => entry.profile.modelDigest === profile.modelDigest);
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
