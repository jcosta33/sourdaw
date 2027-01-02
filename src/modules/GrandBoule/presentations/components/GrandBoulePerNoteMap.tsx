import {
    type KeyboardEvent as ReactKeyboardEvent,
    type PointerEvent as ReactPointerEvent,
    type ReactElement,
    useRef,
} from 'react';

import {
    PER_NOTE_MAP_HEIGHT,
    PER_NOTE_MAP_WIDTH,
    PER_NOTE_UNAVAILABLE_NOTICE,
    PER_NOTE_X0,
    type PerNoteMapGeometry,
    hitTestPerNoteMap,
    perNoteKeyX,
    perNotePartialY,
} from '../helpers/grandBoulePerNoteModel';
import { PIANO_KEY_COUNT, pianoKeyNoteName } from '../helpers/grandBouleStringsModel';

type GrandBoulePerNoteMapProps = {
    selectedKey: number;
    velocity: number;
    available: boolean;
    geometry: PerNoteMapGeometry;
    onSelectKey: (key: number) => void;
};

const RATIO_LABELS = [1, 4, 8, 12, 16] as const;
const INSET_BOX_X = 700;
const INSET_BOX_TOP = 26;
const INSET_FLOOR_Y = 118;

function nextPerNoteKey(selectedKey: number, key: string): number | null {
    if (key === 'ArrowLeft') {
        return Math.max(1, selectedKey - 1);
    }
    if (key === 'ArrowRight') {
        return Math.min(PIANO_KEY_COUNT, selectedKey + 1);
    }
    if (key === 'Home') {
        return 1;
    }
    if (key === 'End') {
        return PIANO_KEY_COUNT;
    }
    return null;
}

type PerNoteInsetProps = {
    available: boolean;
    selectedNoteName: string;
    asBuiltBarsPath: string;
    nowBarsPath: string;
};

const PerNoteInset = ({
    available,
    selectedNoteName,
    asBuiltBarsPath,
    nowBarsPath,
}: PerNoteInsetProps): ReactElement => {
    const asBuiltSwatchX = PER_NOTE_MAP_WIDTH - (available ? 150 : 81);
    const asBuiltTextX = PER_NOTE_MAP_WIDTH - (available ? 132 : 63);

    return (
        <>
            <rect
                x={INSET_BOX_X}
                y={INSET_BOX_TOP}
                width={PER_NOTE_MAP_WIDTH - INSET_BOX_X}
                height={INSET_FLOOR_Y - INSET_BOX_TOP}
                fill="var(--color-screen)"
            />
            <path d={`M713 ${INSET_FLOOR_Y + 0.5}H${PER_NOTE_MAP_WIDTH - 11}`} stroke="var(--gb-axis)" />
            <path d={asBuiltBarsPath} fill="var(--gb-rest)" />
            {available ? <path d={nowBarsPath} fill="var(--gb-play)" /> : null}
            <path d={`M${asBuiltSwatchX} 16h12v4h-12z`} fill="var(--gb-rest)" />
            <text x={asBuiltTextX} y={22}>
                As built
            </text>
            {available ? (
                <>
                    <path d={`M${PER_NOTE_MAP_WIDTH - 62} 16h12v4h-12z`} fill="var(--gb-play)" />
                    <text x={PER_NOTE_MAP_WIDTH - 44} y={22}>
                        Now
                    </text>
                </>
            ) : null}
            <text className="gb-on" x={713} y={22}>
                {selectedNoteName}
            </text>
        </>
    );
};

type PerNoteLanesAndKeyboardProps = {
    available: boolean;
    geometry: PerNoteMapGeometry;
};

const PerNoteLanesAndKeyboard = ({ available, geometry }: PerNoteLanesAndKeyboardProps): ReactElement => {
    const laneLabelClass = available ? undefined : 'gb-pn-off';

    return (
        <>
            {geometry.lanes.map((lane) => (
                <g key={lane.id}>
                    {available ? (
                        <>
                            <path d={lane.axisPath} stroke="var(--gb-axis)" />
                            <path d={lane.barsPath} fill={`var(${lane.tone})`} fillOpacity="0.78" />
                            <path d={lane.nowPath} fill="var(--gb-play)" />
                        </>
                    ) : null}
                    <text x={12} y={lane.labelY} className={laneLabelClass}>
                        {lane.name}
                    </text>
                </g>
            ))}
            <path d={geometry.whiteKeys.restPath} fill="var(--gb-ivory)" />
            <path d={geometry.whiteKeys.playPath} fill="var(--gb-play)" />
            <path d={geometry.blackKeys.cutoutPath} fill="var(--color-screen)" />
            <path d={geometry.blackKeys.restPath} fill="var(--gb-ebony)" />
            <path d={geometry.blackKeys.playPath} fill="var(--gb-play)" />
            {geometry.octaveLabels.map((item) => (
                <text
                    key={item.label}
                    x={item.x}
                    y={PER_NOTE_MAP_HEIGHT - 4}
                    textAnchor="middle"
                    style={{ fontSize: '10px', fill: item.isSelected ? 'var(--color-screen)' : 'var(--gb-keyink)' }}
                >
                    {item.label}
                </text>
            ))}
        </>
    );
};

type PerNoteMapSvgProps = {
    svgRef: { current: SVGSVGElement | null };
    selectedKey: number;
    selectedNoteName: string;
    velocity: number;
    available: boolean;
    geometry: PerNoteMapGeometry;
    onPointerDown: (event: ReactPointerEvent<SVGSVGElement>) => void;
};

const PerNoteMapSvg = ({
    svgRef,
    selectedKey,
    selectedNoteName,
    velocity,
    available,
    geometry,
    onPointerDown,
}: PerNoteMapSvgProps): ReactElement => (
    <svg
        ref={svgRef}
        viewBox={`0 0 ${PER_NOTE_MAP_WIDTH} ${PER_NOTE_MAP_HEIGHT}`}
        width={PER_NOTE_MAP_WIDTH}
        height={PER_NOTE_MAP_HEIGHT}
        role="img"
        aria-label="Partials and per-note settings of all 88 keys. Click a key to choose it."
        className="select-none"
        onPointerDown={onPointerDown}
    >
        <path d={geometry.gridPath} stroke="var(--gb-grid)" />
        <rect
            x={perNoteKeyX(selectedKey)}
            y={34}
            width={12.15}
            height={geometry.selectedColumnHeight}
            fill="var(--gb-pick)"
        />
        {geometry.unselectedPartials.map((layer) => (
            <path key={layer.opacity} d={layer.d} fill="var(--gb-dev)" fillOpacity={layer.opacity} />
        ))}
        <PerNoteInset
            available={available}
            selectedNoteName={selectedNoteName}
            asBuiltBarsPath={geometry.asBuiltBarsPath}
            nowBarsPath={geometry.nowBarsPath}
        />
        {geometry.selectedPartials.map((layer) => (
            <path key={layer.opacity} d={layer.d} fill="var(--gb-play)" fillOpacity={layer.opacity} />
        ))}
        <PerNoteLanesAndKeyboard available={available} geometry={geometry} />
        {available ? null : (
            <text
                className="gb-on"
                x={(PER_NOTE_X0 + PER_NOTE_MAP_WIDTH - 11) / 2}
                y={302}
                textAnchor="middle"
                style={{ fontSize: '12.5px' }}
            >
                {PER_NOTE_UNAVAILABLE_NOTICE}
            </text>
        )}
        <text x={12} y={22}>
            {`Partials at the strike, velocity ${velocity}`}
        </text>
        {RATIO_LABELS.map((ratio) => (
            <text key={ratio} x={PER_NOTE_X0 - 10} y={perNotePartialY(ratio) + 4} textAnchor="end">
                {`${ratio}\u00D7`}
            </text>
        ))}
    </svg>
);

export const GrandBoulePerNoteMap = ({
    selectedKey,
    velocity,
    available,
    geometry,
    onSelectKey,
}: GrandBoulePerNoteMapProps): ReactElement => {
    const svgRef = useRef<SVGSVGElement | null>(null);
    const selectedNoteName = pianoKeyNoteName(selectedKey);

    const handleSvgPointerDown = (event: ReactPointerEvent<SVGSVGElement>): void => {
        const svg = svgRef.current;
        if (svg === null) {
            return;
        }
        const rect = svg.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
            return;
        }
        const svgX = ((event.clientX - rect.left) / rect.width) * PER_NOTE_MAP_WIDTH;
        const svgY = ((event.clientY - rect.top) / rect.height) * PER_NOTE_MAP_HEIGHT;
        const hit = hitTestPerNoteMap(svgX, svgY);
        if (hit !== null) {
            onSelectKey(hit);
        }
    };

    const handleKeybedKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
        const target = nextPerNoteKey(selectedKey, event.key);
        if (target === null) {
            return;
        }
        event.preventDefault();
        if (target !== selectedKey) {
            onSelectKey(target);
        }
    };

    return (
        <section className="grand-boule-pn-screen" aria-label="All keys">
            <PerNoteMapSvg
                svgRef={svgRef}
                selectedKey={selectedKey}
                selectedNoteName={selectedNoteName}
                velocity={velocity}
                available={available}
                geometry={geometry}
                onPointerDown={handleSvgPointerDown}
            />
            <div
                className="grand-boule-pn-keybed"
                role="slider"
                tabIndex={0}
                aria-label="Selected key"
                aria-orientation="horizontal"
                aria-valuemin={1}
                aria-valuemax={PIANO_KEY_COUNT}
                aria-valuenow={selectedKey}
                aria-valuetext={selectedNoteName}
                onKeyDown={handleKeybedKeyDown}
            />
        </section>
    );
};
