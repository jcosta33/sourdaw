import { type ReactElement, useState } from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../models/TrackViewTypes';

import { createNameMeasure } from './createNameMeasure';
import { RoutingCrossings } from './RoutingCrossings';
import { RoutingDrawing } from './RoutingDrawing';
import { canPinNames, LABEL_WIDTH, layoutRouting } from './routingLayout';
import { buildRoutingModel } from './routingModel';
import { ColumnNames, RowNames } from './RoutingNames';
import { useElementSize } from './useElementSize';

/** Used until the panel has been measured. */
const INITIAL_SIZE = { width: 930, height: 250 };

export const RoutingBusBars = ({
    tracks,
    selectedTrackId,
}: {
    tracks: Track[];
    selectedTrackId: string | null;
}): ReactElement => {
    const { widthRef, heightRef, width, height } = useElementSize(INITIAL_SIZE);
    const fontRevision = useFontRevision();
    const [pointedLineId, setPointedLineId] = useState<string | null>(null);

    const model = buildRoutingModel(tracks);
    const layout = layoutRouting({ model, width, height, measure: createNameMeasure(fontRevision) });
    const bodyTop = layout.top - 2;
    const isPinned = canPinNames(layout, height, model.buses.length);
    const pinnedHeight = isPinned ? bodyTop : 0;
    const lines = [...model.columns, ...model.buses];
    const selectedLine = lines.find((line) => selectedTrackId !== null && line.trackIds.includes(selectedTrackId));
    const selectedLineId = selectedLine?.track.id ?? null;

    // A drawing that fits takes the width its scroller has, and is cut there, so that a vertical scrollbar
    // covers the margin past the last line instead of bringing a horizontal one.
    const contentWidth = layout.width > width ? layout.width : '100%';

    return (
        // The width is the outer box's, which only the panel sizes. The height is the scroller's, so that the
        // drawing fits above a sideways scrollbar. The two cannot chase each other: that scrollbar follows
        // from the outer width and the drawing's width, and neither depends on the height.
        <div ref={widthRef} className="h-full min-h-0 overflow-hidden rounded-sm bg-routing-floor">
            <div
                ref={heightRef}
                className="h-full overflow-auto"
                style={{ scrollPaddingLeft: LABEL_WIDTH, scrollPaddingTop: pinnedHeight }}
            >
                <div className="relative overflow-x-clip" style={{ width: contentWidth, height: layout.height }}>
                    <div
                        className={cn('z-20 bg-routing-floor', isPinned ? 'sticky top-0' : 'relative')}
                        style={{ height: bodyTop }}
                    >
                        <ColumnNames
                            columns={model.columns}
                            layout={layout}
                            hotLineIds={[selectedLineId, pointedLineId]}
                            pinnedHeight={pinnedHeight}
                            onPoint={setPointedLineId}
                        />
                        <div className="sticky left-0 z-10 flex h-full w-28 items-end bg-routing-floor">
                            {model.buses.length === 0 ? (
                                <span className="pb-1 pl-2 text-[11px] text-text-secondary">No buses yet</span>
                            ) : null}
                        </div>
                    </div>
                    <div className="relative" style={{ height: layout.height - bodyTop }}>
                        <RoutingDrawing
                            model={model}
                            layout={layout}
                            selectedLineId={selectedLineId}
                            pointedLineId={pointedLineId}
                        />
                        <RoutingCrossings
                            model={model}
                            layout={layout}
                            tracks={tracks}
                            offsetY={bodyTop}
                            onPoint={setPointedLineId}
                        />
                        <div className="sticky left-0 z-10 h-full w-28 border-r border-routing-gap bg-routing-rail">
                            <RowNames model={model} layout={layout} offsetY={bodyTop} />
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
};
