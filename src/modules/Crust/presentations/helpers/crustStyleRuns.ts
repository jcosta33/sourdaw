import { type CrustAlgorithm, type CrustPatch } from '../../models/CrustPatch';
import { algorithmOfStyle } from '../../models/CrustStyle';

import { type CrustHit, crustHitRun, type CrustHitRun } from './crustHitRun';
import { crustAlgorithmName } from './crustPictureLabels';

export type CrustStyleRun = { algorithm: CrustAlgorithm; name: string; run: CrustHitRun };

export type CrustStyleRuns = {
    /** The three styles, and the running algorithm too where no style stands for it. */
    runs: CrustStyleRun[];
    /** The run of the algorithm the patch runs. */
    chosen: CrustStyleRun;
};

export function crustStyleRuns(patch: CrustPatch, hit: CrustHit, sampleRate: number): CrustStyleRuns {
    const runOf = (algorithm: CrustAlgorithm, name: string): CrustStyleRun => ({
        algorithm,
        name,
        run: crustHitRun({ ...patch, algorithm }, hit, sampleRate),
    });
    const styles = [
        runOf(algorithmOfStyle('transparent'), 'Transparent'),
        runOf(algorithmOfStyle('punchy'), 'Punchy'),
        runOf(algorithmOfStyle('loud'), 'Loud'),
    ];

    const styled = styles.find((style) => style.algorithm === patch.algorithm);
    if (styled !== undefined) {
        return { runs: styles, chosen: styled };
    }

    const chosen = runOf(patch.algorithm, crustAlgorithmName(patch.algorithm));
    return { runs: [...styles, chosen], chosen };
}
