import { type ShortcutDefinition } from '#/modules/CommandInterface/stores';

export const LEFT_COLUMN_CATEGORIES: readonly ShortcutDefinition['category'][] = ['transport', 'view'];

export const RIGHT_COLUMN_CATEGORIES: readonly ShortcutDefinition['category'][] = ['editing', 'workflow'];

export const CATEGORY_LABELS: Record<ShortcutDefinition['category'], string> = {
    transport: 'Transport',
    editing: 'Editing',
    view: 'View',
    workflow: 'Workflow',
};

export const LOOP_STATION_COLUMN_COUNT = 8;

export type LoopStationPadKind = 'play' | 'record';

export type LoopStationPadEntry = {
    definition: ShortcutDefinition;
    row: number;
    col: number;
    kind: LoopStationPadKind;
};

export type PartitionedShortcuts = {
    grouped: Map<ShortcutDefinition['category'], ShortcutDefinition[]>;
    loopStationPads: LoopStationPadEntry[];
    loopStationRowCount: number;
};

const LOOP_STATION_PAD_PATTERN = /^loopStation\.pad\.r(\d+)c(\d+)\.(play|record)$/;

function parseLoopStationPad(definition: ShortcutDefinition): LoopStationPadEntry | null {
    const match = LOOP_STATION_PAD_PATTERN.exec(definition.id);
    if (!match) {
        return null;
    }
    const rowText = match[1];
    const colText = match[2];
    const kind = match[3];
    if (rowText === undefined || colText === undefined || (kind !== 'play' && kind !== 'record')) {
        return null;
    }
    return {
        definition,
        row: Number.parseInt(rowText, 10),
        col: Number.parseInt(colText, 10),
        kind,
    };
}

export function partitionShortcuts(definitions: readonly ShortcutDefinition[]): PartitionedShortcuts {
    const grouped = new Map<ShortcutDefinition['category'], ShortcutDefinition[]>();
    const loopStationPads: LoopStationPadEntry[] = [];
    let maxRow = -1;

    for (const def of definitions) {
        const pad = parseLoopStationPad(def);
        if (pad) {
            loopStationPads.push(pad);
            if (pad.row > maxRow) {
                maxRow = pad.row;
            }
            continue;
        }
        const bucket = grouped.get(def.category);
        if (bucket) {
            bucket.push(def);
        } else {
            grouped.set(def.category, [def]);
        }
    }

    for (const bucket of grouped.values()) {
        bucket.sort((alpha, beta) => alpha.label.localeCompare(beta.label));
    }

    return {
        grouped,
        loopStationPads,
        loopStationRowCount: loopStationPads.length > 0 ? maxRow + 1 : 0,
    };
}
