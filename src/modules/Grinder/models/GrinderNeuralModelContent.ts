import {
    carriesGrinderNeuralDigestWords,
    GRINDER_NEURAL_IMPORTED_MODE_THRESHOLD,
    GRINDER_NEURAL_MODEL_MODE_KEY,
} from '#/utils/grinderNeuralParameterLaw';

import { grinderNeuralModelJson } from './GrinderNeuralModelJson';
import {
    grinderNeuralModelDigest,
    grinderNeuralProfileFromParamValues,
    grinderNeuralProfilesEqual,
} from './GrinderNeuralProfileParams';
import { type GrinderImportedNeuralModel, type GrinderNeuralProfile } from './GrinderPatch';

export const GRINDER_NAM_UNAVAILABLE_REASON = 'Imported Grinder NAM content is unavailable in the neural library';
const AMBIGUOUS_REASON = 'Imported Grinder NAM identity is ambiguous in the neural library';

type ResolvedGrinderImportedNeuralAudioPatch = Readonly<{
    neuralModelMode: 'imported';
    profile: GrinderNeuralProfile;
    modelJson: string;
}>;

export type GrinderImportedNeuralPatchResolution =
    | Readonly<{ status: 'none' }>
    | Readonly<{ status: 'resolved'; modelDigest: string; patch: ResolvedGrinderImportedNeuralAudioPatch }>
    | Readonly<{ status: 'unavailable'; reason: string }>
    | Readonly<{ status: 'ambiguous'; reason: string }>;

function hasGrinderImportedNeuralMode(parameterValues: Readonly<Record<string, unknown>>): boolean {
    const mode = parameterValues[GRINDER_NEURAL_MODEL_MODE_KEY];
    return typeof mode === 'number' && mode > GRINDER_NEURAL_IMPORTED_MODE_THRESHOLD;
}

function carriesGrinderNeuralModelDigest(parameterValues: Readonly<Record<string, unknown>>): boolean {
    return carriesGrinderNeuralDigestWords(parameterValues);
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

function buildResolvedPatch(
    matches: readonly GrinderImportedNeuralModel[],
    baseProfile: GrinderNeuralProfile,
    model: NonNullable<GrinderNeuralProfile['model']>,
    modelJson: string
): GrinderImportedNeuralPatchResolution {
    const digestedEntry = matches.find((entry) => Boolean(entry.profile.modelDigest));
    const modelDigest = digestedEntry?.profile.modelDigest ?? grinderNeuralModelDigest(model);
    let profile = baseProfile;
    if (profile.modelDigest !== modelDigest) {
        profile = { ...profile, modelDigest };
    }
    return {
        status: 'resolved',
        modelDigest,
        patch: {
            neuralModelMode: 'imported',
            profile,
            modelJson,
        },
    };
}

function resolveCandidateMatches(
    matches: readonly GrinderImportedNeuralModel[],
    carriesDigest: boolean
): GrinderImportedNeuralPatchResolution {
    if (matches.length === 0) {
        if (carriesDigest) {
            return { status: 'unavailable', reason: GRINDER_NAM_UNAVAILABLE_REASON };
        }
        return { status: 'none' };
    }
    if (!carriesDigest && matches.every((entry) => !entry.profile.model && !entry.profile.modelDigest)) {
        return { status: 'none' };
    }
    const firstWithModel = matches.find((entry) => Boolean(entry.profile.model));
    if (!firstWithModel?.profile.model) {
        return { status: 'unavailable', reason: GRINDER_NAM_UNAVAILABLE_REASON };
    }
    const modelJson = grinderNeuralModelJson(firstWithModel.profile.model);
    if (matches.some((entry) => !entry.profile.model || grinderNeuralModelJson(entry.profile.model) !== modelJson)) {
        return { status: 'ambiguous', reason: AMBIGUOUS_REASON };
    }
    return buildResolvedPatch(matches, firstWithModel.profile, firstWithModel.profile.model, modelJson);
}

function canonicalEntryDigest(entry: GrinderImportedNeuralModel): string | null {
    if (entry.profile.modelDigest) {
        return entry.profile.modelDigest;
    }
    return entry.profile.model ? grinderNeuralModelDigest(entry.profile.model) : null;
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
    if (carriesDigest) {
        const digest = recordProfile?.modelDigest;
        if (!digest) {
            return { status: 'unavailable', reason: GRINDER_NAM_UNAVAILABLE_REASON };
        }
        const matches = libraryEntries.filter((entry) => canonicalEntryDigest(entry) === digest);
        return resolveCandidateMatches(matches, true);
    }
    if (!recordProfile) {
        return { status: 'none' };
    }
    const matches = libraryEntries.filter((entry) => grinderNeuralProfilesEqual(entry.profile, recordProfile));
    return resolveCandidateMatches(matches, false);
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
