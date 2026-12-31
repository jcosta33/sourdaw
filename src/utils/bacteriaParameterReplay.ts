export const BACTERIA_LINEAR_CROSSOVER_REVISION_KEY = 'linearCrossoverRevision';
export const BACTERIA_CORRECTED_LINEAR_CROSSOVER_REVISION = 2 as const;

export function isCorrectedBacteriaLinearCrossoverRevision(value: unknown): value is 2 {
    return value === BACTERIA_CORRECTED_LINEAR_CROSSOVER_REVISION;
}

/** Parameter keys carried in a device topology; the revision names a constructor, not a control. */
export function projectBacteriaConstructionParameterIds(
    deviceType: string,
    values: Readonly<Record<string, number>>
): string[] {
    return Object.keys(values)
        .filter(
            (key) =>
                deviceType !== 'bacteria' ||
                key !== BACTERIA_LINEAR_CROSSOVER_REVISION_KEY ||
                isCorrectedBacteriaLinearCrossoverRevision(values[key])
        )
        .sort((left, right) => left.localeCompare(right));
}

export const BACTERIA_MAX_BANDS = 6;

export const BACTERIA_BAND_PARAMETER_IDS = [
    'enabled',
    'solo',
    'mute',
    'gain',
    'oversampling',
    'distortionEnabled',
    'filterEnabled',
    'granularEnabled',
    'spectralEnabled',
    'modulationEnabled',
    'convolutionEnabled',
    'freqShiftEnabled',
    'chorusEnabled',
    'phaserEnabled',
    'lofiEnabled',
    'distortionMode',
    'drive',
    'asymmetry',
    'foldbackThreshold',
    'bitDepth',
    'sampleRateReduce',
    'tubeBias',
    'breakdownDepth',
    'driveCurveDrawn',
    'driveCurveX1',
    'driveCurveY1',
    'driveCurveX2',
    'driveCurveY2',
    'filterMode',
    'filterCutoff',
    'filterResonance',
    'filterEnvAmount',
    'filterEnvAttack',
    'filterEnvRelease',
    'chorusRate',
    'chorusDepth',
    'chorusFeedback',
    'chorusMix',
    'phaserRate',
    'phaserDepth',
    'phaserFeedback',
    'phaserMix',
    'grainSize',
    'grainDensity',
    'grainPosOffset',
    'grainPitch',
    'grainWindow',
    'grainFreeze',
    'grainMix',
    'spectralBlur',
    'spectralFreeze',
    'spectralMix',
    'freqShiftHz',
    'freqShiftMix',
    'lofiAmount',
    'codecArtifact',
    'convolutionIr',
    'convolutionMix',
    'convolutionSeparation',
    'routingMode',
] as const;

/** The device-wide id a band's parameter plays while the band saves no value of its own. */
export function getBacteriaBandBareParameterId(paramId: string): string | undefined {
    const match = /^band(\d)_(.+)$/.exec(paramId);
    if (!match || Number(match[1]) >= BACTERIA_MAX_BANDS) {
        return undefined;
    }
    return BACTERIA_BAND_PARAMETER_IDS.find((parameterId) => parameterId === match[2]);
}

function listInheritingBandIds(paramId: string, ownsBand: (bandId: string) => boolean): string[] {
    return Array.from({ length: BACTERIA_MAX_BANDS }, (_value, band) => `band${band}_${paramId}`).filter(
        (bandId) => !ownsBand(bandId)
    );
}

export function listBacteriaBandWriteTargets(paramId: string, ownsBand: (bandId: string) => boolean): string[] {
    const bandParameterIds: readonly string[] = BACTERIA_BAND_PARAMETER_IDS;
    // These legacy patch keys have no corresponding per-band DSP setters.
    if (paramId === 'modulationEnabled' || paramId === 'routingMode' || !bandParameterIds.includes(paramId)) {
        return [paramId];
    }

    const inheriting = listInheritingBandIds(paramId, ownsBand);
    return inheriting.length === BACTERIA_MAX_BANDS ? [paramId] : inheriting;
}

function resolveBandBroadcasts(replay: Map<string, number>): void {
    for (const parameterId of BACTERIA_BAND_PARAMETER_IDS) {
        const value = replay.get(parameterId);
        if (value === undefined || !Number.isFinite(value)) {
            continue;
        }
        const inheriting = listInheritingBandIds(parameterId, (bandId) => replay.has(bandId));
        if (inheriting.length === BACTERIA_MAX_BANDS) {
            continue;
        }

        replay.delete(parameterId);
        for (const bandId of inheriting) {
            replay.set(bandId, value);
        }
    }
}

function protectActiveCrossovers(replay: Map<string, number>): void {
    const bandCount = replay.get('bandCount');
    if (bandCount === undefined || !Number.isFinite(bandCount)) {
        return;
    }

    const activeBandCount = Math.trunc(bandCount);
    let lastActiveFrequency = Number.NEGATIVE_INFINITY;
    for (let corner = 1; corner < BACTERIA_MAX_BANDS; corner++) {
        const parameterId = `crossoverFreq${corner}`;
        const frequency = replay.get(parameterId);
        if (frequency === undefined || !Number.isFinite(frequency)) {
            continue;
        }

        // Reinsert by corner index to match native replay. The engine yields
        // neighboring corners to the latest write, including dormant corners.
        replay.delete(parameterId);
        if (corner < activeBandCount) {
            lastActiveFrequency = frequency;
            replay.set(parameterId, frequency);
        } else {
            replay.set(parameterId, Math.max(frequency, lastActiveFrequency));
        }
    }
}

/** Project saved values onto both carriers, whose write order may differ. */
export function projectBacteriaParameters(parameterValues: Readonly<Record<string, number>>): Record<string, number> {
    const replay = new Map(Object.entries(parameterValues));
    // Replace a colliding broadcast with direct writes so an explicit band
    // override wins even when native replay sorts the record's names.
    resolveBandBroadcasts(replay);
    protectActiveCrossovers(replay);
    return Object.fromEntries(replay);
}
