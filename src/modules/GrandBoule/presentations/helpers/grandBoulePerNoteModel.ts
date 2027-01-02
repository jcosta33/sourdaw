import { type GrandBoulePerNoteValues } from '../../models/GrandBoulePerNoteParams';

import { type SimulatedKeyStrike } from './grandBoulePerNoteStrike';
import { PIANO_KEY_COUNT, isBlackPianoKey } from './grandBouleStringsModel';

export {
    type AllKeysStrikesInput,
    type AllKeysStrikesResult,
    type KeyStrikeInput,
    type PerNoteResultInput,
    type PerNoteResultRow,
    type SimulatedKeyStrike,
    type SimulatedPartial,
    computeAllKeysStrikes,
    computePerNoteResultRows,
    inharmonicityB,
    simulateKeyStrike,
} from './grandBoulePerNoteStrike';

export const PER_NOTE_MAP_WIDTH = 1168;
export const PER_NOTE_MAP_HEIGHT = 415;
export const PER_NOTE_X0 = 82;
export const PER_NOTE_KEY_WIDTH = 12.15;
export const PER_NOTE_BASE_Y = 217;
export const PER_NOTE_UNIT_Y = 11;
export const PER_NOTE_TOP_Y = 34;
export const PER_NOTE_BOARD_Y = PER_NOTE_MAP_HEIGHT - 34;
export const PER_NOTE_DEFAULT_VELOCITY = 84;
export const PER_NOTE_UNAVAILABLE_NOTICE = 'The piano engine does not use per-note settings yet';
export const PER_NOTE_UNAVAILABLE_TOOLTIP = 'The piano engine does not use per-note settings yet.';
export const PER_NOTE_NO_DAMPER_TOOLTIP = 'Keys above C7 have no damper.';

const PARTIAL_OPACITY_STEPS = 14;
const INSET_BOX_X = 700;
const INSET_FLOOR_Y = 118;

export type PerNoteParamId = keyof GrandBoulePerNoteValues;
export type PerNoteGroupTone = '--gb-felt' | '--gb-dev' | '--gb-brass';

export type PerNoteKnobSpec = {
    readonly id: PerNoteParamId;
    readonly label: string;
    readonly min: number;
    readonly max: number;
    readonly step: number;
    readonly defaultValue: number;
    readonly tone: PerNoteGroupTone;
    readonly big: boolean;
};

export type PerNoteGroupSpec = {
    readonly name: string;
    readonly tone: PerNoteGroupTone;
    readonly knobs: readonly PerNoteKnobSpec[];
};

export const PER_NOTE_KNOB_SPECS: readonly PerNoteKnobSpec[] = [
    {
        id: 'hammerHardness',
        label: 'Hardness',
        min: 0.5,
        max: 2,
        step: 0.01,
        defaultValue: 1,
        tone: '--gb-felt',
        big: true,
    },
    { id: 'hammerMass', label: 'Mass', min: 0.5, max: 2, step: 0.01, defaultValue: 1, tone: '--gb-felt', big: false },
    {
        id: 'strikePosition',
        label: 'Strike',
        min: 0.5,
        max: 1.5,
        step: 0.01,
        defaultValue: 1,
        tone: '--gb-felt',
        big: false,
    },
    {
        id: 'stringStiffness',
        label: 'Stiffness',
        min: 0.5,
        max: 2,
        step: 0.01,
        defaultValue: 1,
        tone: '--gb-dev',
        big: true,
    },
    {
        id: 'toneBrightness',
        label: 'Brightness',
        min: 0.5,
        max: 2,
        step: 0.01,
        defaultValue: 1,
        tone: '--gb-dev',
        big: false,
    },
    {
        id: 'damperFirmness',
        label: 'Damper',
        min: 0.5,
        max: 2,
        step: 0.01,
        defaultValue: 1,
        tone: '--gb-brass',
        big: true,
    },
    {
        id: 'sympatheticGain',
        label: 'Sympathetic',
        min: 0,
        max: 2,
        step: 0.01,
        defaultValue: 1,
        tone: '--gb-brass',
        big: false,
    },
    {
        id: 'bridgeCoupling',
        label: 'Bridge',
        min: 0,
        max: 2,
        step: 0.01,
        defaultValue: 1,
        tone: '--gb-brass',
        big: false,
    },
];

export const PER_NOTE_GROUPS: readonly PerNoteGroupSpec[] = [
    { name: 'Hammer', tone: '--gb-felt', knobs: PER_NOTE_KNOB_SPECS.slice(0, 3) },
    { name: 'String', tone: '--gb-dev', knobs: PER_NOTE_KNOB_SPECS.slice(3, 5) },
    { name: 'Ringing', tone: '--gb-brass', knobs: PER_NOTE_KNOB_SPECS.slice(5, 8) },
];

export type PerNotePartialLayer = {
    readonly d: string;
    readonly opacity: string;
};

export type PerNoteLaneGeometry = {
    readonly id: PerNoteParamId;
    readonly name: string;
    readonly tone: PerNoteGroupTone;
    readonly labelY: number;
    readonly axisPath: string;
    readonly barsPath: string;
    readonly nowPath: string;
};

export type PerNoteOctaveLabel = {
    readonly x: number;
    readonly label: string;
    readonly isSelected: boolean;
};

export type PerNoteMapGeometryInput = {
    readonly selectedKey: number;
    readonly available: boolean;
    readonly asBuilt: readonly SimulatedKeyStrike[];
    readonly current: readonly SimulatedKeyStrike[];
    readonly perNoteOverrides: ReadonlyMap<number, GrandBoulePerNoteValues>;
};

export type PerNoteMapGeometry = {
    readonly gridPath: string;
    readonly selectedColumnHeight: number;
    readonly unselectedPartials: readonly PerNotePartialLayer[];
    readonly selectedPartials: readonly PerNotePartialLayer[];
    readonly asBuiltBarsPath: string;
    readonly nowBarsPath: string;
    readonly lanes: readonly PerNoteLaneGeometry[];
    readonly whiteKeys: { readonly restPath: string; readonly playPath: string };
    readonly blackKeys: { readonly cutoutPath: string; readonly restPath: string; readonly playPath: string };
    readonly octaveLabels: readonly PerNoteOctaveLabel[];
};

export function perNoteKeyX(key: number): number {
    return PER_NOTE_X0 + (key - 1) * PER_NOTE_KEY_WIDTH;
}

export function perNotePartialY(ratio: number): number {
    return PER_NOTE_BASE_Y - ratio * PER_NOTE_UNIT_Y;
}

function maxPartialLevel(strike: SimulatedKeyStrike): number {
    let peak = 1e-24;
    for (const partial of strike.partials) {
        if (partial.level > peak) {
            peak = partial.level;
        }
    }
    return peak;
}

function toPartialLayers(bins: readonly string[]): PerNotePartialLayer[] {
    const layers: PerNotePartialLayer[] = [];
    for (let step = 0; step < bins.length; step += 1) {
        const d = bins[step];
        if (d !== undefined && d.length > 0) {
            const opacity = (0.16 + 0.84 * ((step + 1) / PARTIAL_OPACITY_STEPS) ** 1.3).toFixed(3);
            layers.push({ d, opacity });
        }
    }
    return layers;
}

function buildPartialLayers(
    asBuilt: readonly SimulatedKeyStrike[],
    current: readonly SimulatedKeyStrike[],
    selectedKey: number
): { unselectedPartials: PerNotePartialLayer[]; selectedPartials: PerNotePartialLayer[] } {
    const bins = Array.from({ length: PARTIAL_OPACITY_STEPS }, () => '');
    const lit = Array.from({ length: PARTIAL_OPACITY_STEPS }, () => '');
    const rectWidth = PER_NOTE_KEY_WIDTH - 2;

    for (let index = 0; index < current.length; index += 1) {
        const strike = current[index];
        const plain = asBuilt[index];
        if (strike === undefined || plain === undefined) {
            continue;
        }
        const loud = maxPartialLevel(plain);
        const targetBins = index + 1 === selectedKey ? lit : bins;
        const rectX = (perNoteKeyX(index + 1) + 1).toFixed(1);

        for (const partial of strike.partials) {
            const ratio = partial.f / strike.f1;
            const db = 20 * Math.log10(Math.max(partial.level, 1e-24) / loud);
            const q = Math.min(1, Math.max(0, 1 + db / 72));
            if (q <= 0 || ratio > 16.2) {
                continue;
            }
            const h = 1 + 6 * q ** 3;
            const step = Math.min(PARTIAL_OPACITY_STEPS - 1, Math.floor(q * PARTIAL_OPACITY_STEPS));
            const y = (perNotePartialY(ratio) - h / 2).toFixed(2);
            targetBins[step] += `M${rectX} ${y}h${rectWidth}v${h.toFixed(2)}h-${rectWidth}z`;
        }
    }

    return {
        unselectedPartials: toPartialLayers(bins),
        selectedPartials: toPartialLayers(lit),
    };
}

function buildInsetSpikePath(strike: SimulatedKeyStrike | undefined, peak: number, barWidth: number): string {
    if (strike === undefined) {
        return '';
    }
    let path = '';
    for (const partial of strike.partials) {
        const ratio = partial.f / strike.f1;
        const db = 20 * Math.log10(Math.max(partial.level, 1e-24) / peak);
        const h = Math.max(0, 1 + db / 72) * 74;
        if (h < 1 || ratio > 17) {
            continue;
        }
        const x = (INSET_BOX_X + ratio * 26.5 - barWidth / 2).toFixed(1);
        const hStr = h.toFixed(1);
        path += `M${x} ${INSET_FLOOR_Y}v-${hStr}h${barWidth}v${hStr}z`;
    }
    return path;
}

function buildSingleLaneBars({
    spec,
    mid,
    selectedKey,
    perNoteOverrides,
}: {
    spec: PerNoteKnobSpec;
    mid: number;
    selectedKey: number;
    perNoteOverrides: ReadonlyMap<number, GrandBoulePerNoteValues>;
}): { barsPath: string; nowPath: string } {
    let barsPath = '';
    let nowPath = '';
    const rectWidth = PER_NOTE_KEY_WIDTH - 2;

    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        const value = perNoteOverrides.get(key)?.[spec.id] ?? 1;
        let h = 0;
        if (value > 1) {
            h = ((value - 1) / (spec.max - 1)) * 8.5;
        } else if (value < 1) {
            h = -((1 - value) / (1 - spec.min)) * 8.5;
        }
        if (h === 0) {
            continue;
        }
        const nudge = h > 0 ? 0.5 : -0.5;
        const top = (mid - Math.max(h, 0) - nudge).toFixed(2);
        const rectHeight = Math.max(Math.abs(h), 1).toFixed(2);
        const rect = `M${(perNoteKeyX(key) + 1).toFixed(1)} ${top}h${rectWidth}v${rectHeight}h-${rectWidth}z`;
        if (key === selectedKey) {
            nowPath += rect;
        } else {
            barsPath += rect;
        }
    }
    return { barsPath, nowPath };
}

function buildParameterLanes(
    available: boolean,
    selectedKey: number,
    perNoteOverrides: ReadonlyMap<number, GrandBoulePerNoteValues>
): PerNoteLaneGeometry[] {
    const lanes: PerNoteLaneGeometry[] = [];
    let ly = 224;

    for (let index = 0; index < PER_NOTE_KNOB_SPECS.length; index += 1) {
        const spec = PER_NOTE_KNOB_SPECS[index];
        if (spec === undefined) {
            continue;
        }
        const previous = PER_NOTE_KNOB_SPECS[index - 1];
        if (index > 0 && previous !== undefined && previous.tone !== spec.tone) {
            ly += 3;
        }
        const mid = ly + 9.5;
        let axisPath = '';
        let barsPath = '';
        let nowPath = '';
        if (available) {
            axisPath = `M${PER_NOTE_X0} ${mid}H${PER_NOTE_MAP_WIDTH - 11}`;
            const bars = buildSingleLaneBars({ spec, mid, selectedKey, perNoteOverrides });
            barsPath = bars.barsPath;
            nowPath = bars.nowPath;
        }
        lanes.push({
            id: spec.id,
            name: spec.label,
            tone: spec.tone,
            labelY: mid + 4,
            axisPath,
            barsPath,
            nowPath,
        });
        ly += 18.8;
    }

    return lanes;
}

function whiteKeyRightX(key: number): number {
    if (key === PIANO_KEY_COUNT) {
        return perNoteKeyX(PIANO_KEY_COUNT + 1) + PER_NOTE_KEY_WIDTH / 2;
    }
    if (isBlackPianoKey(key + 1)) {
        return perNoteKeyX(key + 1) + PER_NOTE_KEY_WIDTH / 2;
    }
    return perNoteKeyX(key + 1);
}

function buildHorizontalKeyboard(selectedKey: number): {
    whiteKeys: { restPath: string; playPath: string };
    blackKeys: { cutoutPath: string; restPath: string; playPath: string };
    octaveLabels: PerNoteOctaveLabel[];
} {
    let whiteRest = '';
    let whitePlay = '';
    let blackCutout = '';
    let blackRest = '';
    let blackPlay = '';
    const octaveLabels: PerNoteOctaveLabel[] = [];
    let from = perNoteKeyX(1);

    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        if (isBlackPianoKey(key)) {
            const x = perNoteKeyX(key);
            const cutX = (x - 1).toFixed(2);
            const cutW = PER_NOTE_KEY_WIDTH + 2;
            blackCutout += `M${cutX} ${PER_NOTE_BOARD_Y}h${cutW}v20h-${cutW}z`;
            const fg = `M${x.toFixed(2)} ${PER_NOTE_BOARD_Y}h${PER_NOTE_KEY_WIDTH}v19h-${PER_NOTE_KEY_WIDTH}z`;
            if (key === selectedKey) {
                blackPlay += fg;
            } else {
                blackRest += fg;
            }
            continue;
        }
        const to = whiteKeyRightX(key);
        const left = (from + 0.5).toFixed(2);
        const right = (to - 0.5).toFixed(2);
        const path = `M${left} ${PER_NOTE_BOARD_Y}H${right}V${PER_NOTE_MAP_HEIGHT}H${left}Z`;
        if (key === selectedKey) {
            whitePlay += path;
        } else {
            whiteRest += path;
        }
        if ((key + 20) % 12 === 0) {
            octaveLabels.push({
                x: Number(((from + to) / 2).toFixed(1)),
                label: `C${(key + 20) / 12 - 1}`,
                isSelected: key === selectedKey,
            });
        }
        from = to;
    }

    return {
        whiteKeys: { restPath: whiteRest, playPath: whitePlay },
        blackKeys: { cutoutPath: blackCutout, restPath: blackRest, playPath: blackPlay },
        octaveLabels,
    };
}

export function buildPerNoteMapGeometry(input: PerNoteMapGeometryInput): PerNoteMapGeometry {
    const gridPath = [4, 8, 12, 16]
        .map((ratio) => `M${PER_NOTE_X0} ${perNotePartialY(ratio) + 0.5}H${PER_NOTE_MAP_WIDTH - 11}`)
        .join('');
    const columnBottom = input.available ? PER_NOTE_BOARD_Y : 222;
    const { unselectedPartials, selectedPartials } = buildPartialLayers(
        input.asBuilt,
        input.current,
        input.selectedKey
    );
    const plainChosen = input.asBuilt[input.selectedKey - 1];
    const currentChosen = input.current[input.selectedKey - 1];
    let peak = 1e-24;
    if (plainChosen !== undefined) {
        peak = maxPartialLevel(plainChosen);
    }
    const asBuiltBarsPath = buildInsetSpikePath(plainChosen, peak, 12);
    let nowBarsPath = '';
    if (input.available) {
        nowBarsPath = buildInsetSpikePath(currentChosen, peak, 5);
    }
    const lanes = buildParameterLanes(input.available, input.selectedKey, input.perNoteOverrides);
    const keyboard = buildHorizontalKeyboard(input.selectedKey);

    return {
        gridPath,
        selectedColumnHeight: columnBottom - PER_NOTE_TOP_Y,
        unselectedPartials,
        selectedPartials,
        asBuiltBarsPath,
        nowBarsPath,
        lanes,
        whiteKeys: keyboard.whiteKeys,
        blackKeys: keyboard.blackKeys,
        octaveLabels: keyboard.octaveLabels,
    };
}

function hitTestHorizontalKeyboard(svgX: number, svgY: number): number | null {
    if (svgY <= PER_NOTE_BOARD_Y + 20) {
        for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
            if (!isBlackPianoKey(key)) {
                continue;
            }
            const x = perNoteKeyX(key);
            if (svgX >= x && svgX <= x + PER_NOTE_KEY_WIDTH) {
                return key;
            }
        }
    }

    let from = perNoteKeyX(1);
    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        if (isBlackPianoKey(key)) {
            continue;
        }
        const to = whiteKeyRightX(key);
        if (svgX >= from && svgX <= to) {
            return key;
        }
        from = to;
    }
    return null;
}

export function hitTestPerNoteMap(svgX: number, svgY: number): number | null {
    if (svgY < PER_NOTE_TOP_Y || svgY > PER_NOTE_MAP_HEIGHT) {
        return null;
    }
    if (svgY >= PER_NOTE_BOARD_Y) {
        return hitTestHorizontalKeyboard(svgX, svgY);
    }
    const maxX = PER_NOTE_X0 + PIANO_KEY_COUNT * PER_NOTE_KEY_WIDTH;
    if (svgX < PER_NOTE_X0 || svgX > maxX) {
        return null;
    }
    const key = Math.floor((svgX - PER_NOTE_X0) / PER_NOTE_KEY_WIDTH) + 1;
    return Math.max(1, Math.min(PIANO_KEY_COUNT, key));
}
