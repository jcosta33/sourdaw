import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';

import { type TunerPolyStringState } from '../../models/TunerState';

import { formatPolyReadout, GUITAR_STRINGS, polyMarkerLeft } from './polyDisplayModel';

/**
 * The per-string readout of the engine's polyphonic tracker. Each row is one
 * string of the guitar set the tracker is configured with, low string first;
 * `strings[index]` carries that string's live reading, and a string the
 * tracker does not report (silent, muted, or beyond the configured count) is
 * shown at rest with an em dash rather than a stale cents value.
 */
export const PolyDisplay = ({ strings }: { strings: readonly TunerPolyStringState[] }): ReactElement => {
    return (
        <Stack justify="center" gap={2} className="w-full max-w-[480px] py-1" data-testid="tuner-poly-display">
            {GUITAR_STRINGS.map((label, index) => {
                const reading = strings[index];
                const sounding = reading?.active ?? false;
                const stringCents = reading?.cents ?? 0;
                return (
                    <Row key={label} gap={2}>
                        <span className="w-6 text-right font-mono text-[10px] text-text-secondary">{label}</span>
                        <div className="relative h-3 flex-1 overflow-hidden rounded-full bg-black/28">
                            <div className="absolute bottom-0 left-1/2 top-0 w-px bg-emerald-500/20" />
                            {sounding ? (
                                <div
                                    className="absolute top-0 h-3 w-[3px] -translate-x-1/2 rounded-full bg-emerald-400"
                                    style={{ left: `${polyMarkerLeft(stringCents)}%` }}
                                />
                            ) : null}
                        </div>
                        <span className="w-12 text-right font-mono text-[10px] text-text-secondary">
                            {formatPolyReadout(sounding, stringCents)}
                        </span>
                    </Row>
                );
            })}
            <span className="mt-1 text-center text-[10px] text-text-secondary">Strum all open strings</span>
        </Stack>
    );
};
