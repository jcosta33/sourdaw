import { type ReactElement } from 'react';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { type CrustAlgorithm, type CrustPatch } from '../../models/CrustPatch';
import { CRUST_HEADING_CLASS_NAME } from '../helpers/crustHeadingClassName';
import { crustReleaseCurve } from '../helpers/crustReleaseCurve';

import { CrustCurveRows } from './CrustCurveRows';
import { type CrustSetParam } from './CrustKnob';

const ALGORITHMS: readonly { value: CrustAlgorithm; label: string }[] = [
    { value: 'transparent', label: 'Transparent' },
    { value: 'punchy', label: 'Punchy' },
    { value: 'dynamic', label: 'Dynamic' },
    { value: 'allround', label: 'Allround' },
    { value: 'aggressive', label: 'Aggressive' },
    { value: 'bus', label: 'Bus' },
    { value: 'safe', label: 'Safe' },
    { value: 'wall', label: 'Wall' },
];

/** The eight algorithms, each drawn as what it would do to one short hit with the patch's timing. */
export const CrustAlgorithmList = ({
    patch,
    setParam,
}: {
    patch: CrustPatch;
    setParam: CrustSetParam;
}): ReactElement => {
    const rows = ALGORITHMS.map((algorithm) => ({
        value: algorithm.value,
        label: algorithm.label,
        gainsDb: crustReleaseCurve({
            algorithm: algorithm.value,
            lookahead: patch.lookahead,
            attack: patch.attack,
            attackAuto: patch.attackAuto,
            release: patch.release,
            releaseAuto: patch.releaseAuto,
            truePeak: patch.truePeak,
        }),
    }));

    return (
        <div className="flex flex-col gap-2 @[720px]:contents">
            <div className="flex items-center justify-between gap-2 @[720px]:col-start-1 @[720px]:row-start-1">
                <h2 className={CRUST_HEADING_CLASS_NAME}>Algorithm</h2>
                <span className="text-[11px] whitespace-nowrap text-text-tertiary">After one 6 dB hit, 0.5 s</span>
            </div>
            <div className="@[720px]:col-start-1 @[720px]:row-start-3 @[720px]:self-start">
                <CrustCurveRows
                    name="Limiter algorithm"
                    rows={rows}
                    rowHeight="tall"
                    chosen={patch.algorithm}
                    onChoose={(value) => setParam(CRUST_PARAM_IDS.algorithm, value)}
                />
            </div>
        </div>
    );
};
