import { type ReactElement, type ReactNode, type Ref, useId, useRef } from 'react';

import { formatSignedDb, isSilent, isTruePeakOverCeiling, NO_READING, overTargetDb } from '../helpers/crustReadouts';
import { type CrustWallFeed, deepestRecentReductionDb } from '../helpers/crustWallFeed';
import { useCrustFeedDrawing } from '../hooks/useCrustFeedDrawing';

const METER_MIN_DB = -60;
const METER_MAX_DB = 6;

/** Writes a readout, in amber while it reports a level past what was asked for. */
function writeReadout(element: HTMLElement | null, text: string, isPast: boolean): void {
    if (element) {
        element.textContent = text;
        element.dataset.tone = isPast ? 'past' : 'plain';
    }
}

/** A cut or an excess to one decimal, which is past what was asked for once it shows a figure. */
function writeExcess(element: HTMLElement | null, db: number): void {
    const text = db.toFixed(1);
    writeReadout(element, `${text} dB`, Number(text) > 0);
}

const Readout = ({ label, children }: { label: string; children: ReactNode }): ReactElement => {
    const labelId = useId();

    return (
        <div className="flex h-5 items-center justify-between gap-2 whitespace-nowrap">
            <dt id={labelId}>{label}</dt>
            <dd aria-labelledby={labelId}>{children}</dd>
        </div>
    );
};

const Value = ({ ref }: { ref: Ref<HTMLSpanElement> }): ReactElement => (
    // Forced colours paint amber as any other text, so there a line under the figure carries it.
    <span
        ref={ref}
        className="text-foreground data-[tone=past]:text-screen-reduction forced-colors:data-[tone=past]:underline"
    />
);

/** The four figures beside the loudness bars. None is announced as it moves. */
export const CrustReadouts = ({
    feed,
    targetLufs,
    ceilingDb,
}: {
    feed: CrustWallFeed;
    targetLufs: number | null;
    ceilingDb: number;
}): ReactElement => {
    const overRef = useRef<HTMLSpanElement>(null);
    const rangeRef = useRef<HTMLSpanElement>(null);
    const shavedRef = useRef<HTMLSpanElement>(null);
    const peakRef = useRef<HTMLSpanElement>(null);
    const peakNoteRef = useRef<HTMLSpanElement>(null);

    useCrustFeedDrawing(feed, function writeReadouts() {
        const meters = feed.meters();
        const isOver = meters !== null && isTruePeakOverCeiling(meters, ceilingDb);
        if (peakNoteRef.current) {
            peakNoteRef.current.hidden = !isOver;
        }

        if (meters === null) {
            for (const readout of [overRef, rangeRef, shavedRef, peakRef]) {
                writeReadout(readout.current, NO_READING, false);
            }
            return;
        }
        const { lufsShortTerm, lra, truepeakMax } = meters;
        if (targetLufs === null) {
            writeReadout(overRef.current, NO_READING, false);
        } else {
            writeExcess(overRef.current, overTargetDb(lufsShortTerm, targetLufs));
        }
        writeReadout(rangeRef.current, `${lra.toFixed(1)} LU`, false);
        writeExcess(shavedRef.current, deepestRecentReductionDb(feed.rows()));
        const peakText = isSilent(truepeakMax) ? NO_READING : `${formatSignedDb(truepeakMax)} dBTP`;
        writeReadout(peakRef.current, peakText, isOver);
    });

    return (
        <dl className="grid grid-cols-2 gap-x-6 px-4 pb-1.5 @[700px]:absolute @[700px]:top-[294px] @[700px]:right-4 @[700px]:left-[76.47%] @[700px]:block @[700px]:p-0">
            <Readout label="Over target">
                <Value ref={overRef} />
            </Readout>
            <Readout label="Loudness range">
                <Value ref={rangeRef} />
            </Readout>
            <Readout label="Shaved off">
                <Value ref={shavedRef} />
            </Readout>
            <Readout label="True peak">
                <Value ref={peakRef} />
                <span ref={peakNoteRef} className="sr-only" hidden>
                    over the ceiling
                </span>
            </Readout>
        </dl>
    );
};

/** The output's level for a screen reader, which the wall shows only as the length of its rows. */
export const CrustOutputMeter = ({ feed }: { feed: CrustWallFeed }): ReactElement => {
    const meterRef = useRef<HTMLDivElement>(null);

    useCrustFeedDrawing(feed, function writeMeter() {
        const meter = meterRef.current;
        if (!meter) {
            return;
        }
        const outputDb = feed.meters()?.outputDb ?? Number.NEGATIVE_INFINITY;
        const now = Math.min(METER_MAX_DB, Math.max(METER_MIN_DB, outputDb));
        const text = isSilent(outputDb) ? 'Below meter floor' : `${formatSignedDb(outputDb)} dBFS`;
        meter.setAttribute('aria-valuenow', String(now));
        meter.setAttribute('aria-valuetext', text);
    });

    return (
        <div
            ref={meterRef}
            role="meter"
            aria-label="Processed peak"
            aria-valuemin={METER_MIN_DB}
            aria-valuemax={METER_MAX_DB}
            aria-valuenow={METER_MIN_DB}
            className="sr-only"
        />
    );
};
