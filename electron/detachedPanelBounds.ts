import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { DETACHED_PANEL_IDS, isDetachedPanelId, type DetachedPanelId } from './detachedPanelIds.js';

export { DETACHED_PANEL_IDS, isDetachedPanelId, type DetachedPanelId };

export const DETACHED_PANEL_FRAME_PREFIX = 'sourdaw-panel:';

export const parseDetachedPanelFrameName = (frameName: string): DetachedPanelId | null => {
    if (!frameName.startsWith(DETACHED_PANEL_FRAME_PREFIX)) {
        return null;
    }
    const suffix = frameName.slice(DETACHED_PANEL_FRAME_PREFIX.length);
    return isDetachedPanelId(suffix) ? suffix : null;
};

export type WindowBounds = {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
};

export type DisplayWorkArea = {
    readonly id: number;
    readonly workArea: WindowBounds;
    readonly scaleFactor: number;
};

export type DetachedPanelDefaults = {
    readonly width: number;
    readonly height: number;
    readonly minWidth: number;
    readonly minHeight: number;
    readonly title: string;
};

export const DETACHED_PANEL_DEFAULTS: Record<DetachedPanelId, DetachedPanelDefaults> = {
    mixer: { width: 1120, height: 420, minWidth: 520, minHeight: 280, title: 'Sourdaw — Mixer' },
    editor: { width: 1080, height: 560, minWidth: 520, minHeight: 300, title: 'Sourdaw — Editor' },
    device: { width: 1200, height: 680, minWidth: 360, minHeight: 240, title: 'Sourdaw — Device' },
};

export type DetachedPanelBoundsMap = Record<string, Partial<Record<DetachedPanelId, WindowBounds>>>;

export type DetachedPanelBoundsStore = {
    readonly getAll: () => DetachedPanelBoundsMap;
    readonly record: (topologyKey: string, panelId: DetachedPanelId, bounds: WindowBounds) => void;
};

const compareDisplays = (a: DisplayWorkArea, b: DisplayWorkArea): number =>
    a.id - b.id ||
    a.workArea.x - b.workArea.x ||
    a.workArea.y - b.workArea.y ||
    a.workArea.width - b.workArea.width ||
    a.workArea.height - b.workArea.height ||
    a.scaleFactor - b.scaleFactor;

/** Build a deterministic key identifying the current display layout. */
export const computeDisplayTopologyKey = (displays: readonly DisplayWorkArea[]): string => {
    if (displays.length === 0) {
        return 'default';
    }
    return displays
        .toSorted(compareDisplays)
        .map(
            (display) =>
                `${String(display.id)}:${String(display.workArea.x)},${String(display.workArea.y)},${String(display.workArea.width)}x${String(display.workArea.height)}@${String(display.scaleFactor)}`
        )
        .join('|');
};

const clampNumber = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);

const safeRound = (value: number, fallback: number): number => (Number.isFinite(value) ? Math.round(value) : fallback);

const intersectionArea = (a: WindowBounds, b: WindowBounds): number => {
    const left = Math.max(a.x, b.x);
    const top = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.width, b.x + b.width);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    if (right <= left || bottom <= top) {
        return 0;
    }
    return (right - left) * (bottom - top);
};

const pickTargetDisplay = (bounds: WindowBounds, displays: readonly DisplayWorkArea[]): DisplayWorkArea | undefined => {
    const first = displays[0];
    if (first === undefined) {
        return undefined;
    }
    let best = first;
    let bestArea = 0;
    for (const display of displays) {
        const area = intersectionArea(bounds, display.workArea);
        if (area > bestArea) {
            best = display;
            bestArea = area;
        }
    }
    return best;
};

/** Keep child window bounds visible on a connected display and within minimum size limits. */
export const clampBoundsToVisibleDisplays = (
    bounds: WindowBounds,
    displays: readonly DisplayWorkArea[],
    minSize: { readonly width: number; readonly height: number }
): WindowBounds => {
    const targetDisplay = pickTargetDisplay(bounds, displays);
    if (targetDisplay === undefined) {
        const minW = Math.max(1, safeRound(minSize.width, 1));
        const minH = Math.max(1, safeRound(minSize.height, 1));
        return {
            x: safeRound(bounds.x, 0),
            y: safeRound(bounds.y, 0),
            width: Math.max(minW, safeRound(bounds.width, minW)),
            height: Math.max(minH, safeRound(bounds.height, minH)),
        };
    }

    const { workArea } = targetDisplay;
    const areaX = safeRound(workArea.x, 0);
    const areaY = safeRound(workArea.y, 0);
    const areaWidth = Math.max(1, safeRound(workArea.width, 1));
    const areaHeight = Math.max(1, safeRound(workArea.height, 1));

    const minWidth = Math.min(Math.max(1, safeRound(minSize.width, 1)), areaWidth);
    const minHeight = Math.min(Math.max(1, safeRound(minSize.height, 1)), areaHeight);

    const width = clampNumber(safeRound(bounds.width, minWidth), minWidth, areaWidth);
    const height = clampNumber(safeRound(bounds.height, minHeight), minHeight, areaHeight);
    const x = clampNumber(safeRound(bounds.x, areaX), areaX, areaX + areaWidth - width);
    const y = clampNumber(safeRound(bounds.y, areaY), areaY, areaY + areaHeight - height);

    return { x, y, width, height };
};

export const resolveInitialDetachedBounds = (
    panelId: DetachedPanelId,
    saved: DetachedPanelBoundsMap,
    displays: readonly DisplayWorkArea[]
): WindowBounds => {
    const defaults = DETACHED_PANEL_DEFAULTS[panelId];
    const minSize = { width: defaults.minWidth, height: defaults.minHeight };
    const topologyKey = computeDisplayTopologyKey(displays);
    const topologySaved = Object.hasOwn(saved, topologyKey) ? saved[topologyKey] : undefined;
    const savedPanelBounds = topologySaved?.[panelId];
    if (savedPanelBounds !== undefined) {
        return clampBoundsToVisibleDisplays(savedPanelBounds, displays, minSize);
    }

    const primary = displays[0];
    if (primary === undefined) {
        return clampBoundsToVisibleDisplays(
            { x: 0, y: 0, width: defaults.width, height: defaults.height },
            displays,
            minSize
        );
    }

    const centered: WindowBounds = {
        x: Math.round(primary.workArea.x + (primary.workArea.width - defaults.width) / 2),
        y: Math.round(primary.workArea.y + (primary.workArea.height - defaults.height) / 2),
        width: defaults.width,
        height: defaults.height,
    };
    return clampBoundsToVisibleDisplays(centered, displays, minSize);
};

const FORBIDDEN_RECORD_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
};

const parseWindowBounds = (value: unknown): WindowBounds | undefined => {
    if (!isPlainRecord(value)) {
        return undefined;
    }
    const x: unknown = Reflect.get(value, 'x');
    const y: unknown = Reflect.get(value, 'y');
    const width: unknown = Reflect.get(value, 'width');
    const height: unknown = Reflect.get(value, 'height');
    if (
        typeof x !== 'number' ||
        typeof y !== 'number' ||
        typeof width !== 'number' ||
        typeof height !== 'number' ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0
    ) {
        return undefined;
    }
    return {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
    };
};

const errorCode = (error: unknown): string | undefined => {
    if (typeof error === 'object' && error !== null && 'code' in error) {
        const code: unknown = Reflect.get(error, 'code');
        return typeof code === 'string' ? code : undefined;
    }
    return undefined;
};

const parseBoundsStoreEntries = (
    rawText: string,
    maxTopologies: number
): Map<string, Partial<Record<DetachedPanelId, WindowBounds>>> => {
    const map = new Map<string, Partial<Record<DetachedPanelId, WindowBounds>>>();
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawText);
    } catch {
        return map;
    }
    if (!isPlainRecord(parsed)) {
        return map;
    }
    for (const [topologyKey, rawPanels] of Object.entries(parsed)) {
        if (topologyKey.length === 0 || FORBIDDEN_RECORD_KEYS.has(topologyKey) || !isPlainRecord(rawPanels)) {
            continue;
        }
        const entry: Partial<Record<DetachedPanelId, WindowBounds>> = {};
        let hasPanel = false;
        for (const panelId of DETACHED_PANEL_IDS) {
            if (!Object.hasOwn(rawPanels, panelId)) {
                continue;
            }
            const parsedBounds = parseWindowBounds(Reflect.get(rawPanels, panelId));
            if (parsedBounds !== undefined) {
                entry[panelId] = parsedBounds;
                hasPanel = true;
            }
        }
        if (hasPanel) {
            map.set(topologyKey, entry);
        }
    }
    while (map.size > maxTopologies) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) {
            break;
        }
        map.delete(oldestKey);
    }
    return map;
};

const loadBoundsMap = (
    filePath: string,
    maxTopologies: number
): Map<string, Partial<Record<DetachedPanelId, WindowBounds>>> => {
    if (filePath.length === 0) {
        return new Map();
    }
    let rawText: string;
    try {
        rawText = readFileSync(filePath, 'utf8');
    } catch (error) {
        if (errorCode(error) !== 'ENOENT') {
            console.warn('[detached-panels] failed to read bounds store:', error);
        }
        return new Map();
    }
    return parseBoundsStoreEntries(rawText, maxTopologies);
};

const cloneBoundsMap = (
    entries: ReadonlyMap<string, Partial<Record<DetachedPanelId, WindowBounds>>>
): DetachedPanelBoundsMap => {
    const result: DetachedPanelBoundsMap = {};
    for (const [topologyKey, panels] of entries) {
        const clonedPanels: Partial<Record<DetachedPanelId, WindowBounds>> = {};
        for (const panelId of DETACHED_PANEL_IDS) {
            const bounds = panels[panelId];
            if (bounds !== undefined) {
                clonedPanels[panelId] = {
                    x: bounds.x,
                    y: bounds.y,
                    width: bounds.width,
                    height: bounds.height,
                };
            }
        }
        result[topologyKey] = clonedPanels;
    }
    return result;
};

export type CreateDetachedPanelBoundsStoreInput = {
    readonly filePath: string;
    readonly maxTopologies?: number;
};

export const createDetachedPanelBoundsStore = ({
    filePath,
    maxTopologies = 16,
}: CreateDetachedPanelBoundsStoreInput): DetachedPanelBoundsStore => {
    const topologyLimit = Number.isInteger(maxTopologies) && maxTopologies > 0 ? maxTopologies : 16;
    const entries = loadBoundsMap(filePath, topologyLimit);

    return {
        getAll: () => cloneBoundsMap(entries),
        record: (topologyKey, panelId, bounds) => {
            if (topologyKey.length === 0 || FORBIDDEN_RECORD_KEYS.has(topologyKey)) {
                return;
            }
            const normalized = parseWindowBounds(bounds);
            if (normalized === undefined) {
                return;
            }
            const existing = entries.get(topologyKey) ?? {};
            const nextPanels: Partial<Record<DetachedPanelId, WindowBounds>> = {
                ...existing,
                [panelId]: normalized,
            };
            entries.delete(topologyKey);
            entries.set(topologyKey, nextPanels);
            while (entries.size > topologyLimit) {
                const oldestKey = entries.keys().next().value;
                if (oldestKey === undefined) {
                    break;
                }
                entries.delete(oldestKey);
            }
            if (filePath.length === 0) {
                return;
            }
            try {
                mkdirSync(dirname(filePath), { recursive: true });
                writeFileSync(filePath, JSON.stringify(cloneBoundsMap(entries), null, 2), 'utf8');
            } catch (error) {
                console.warn('[detached-panels] failed to persist bounds store:', error);
            }
        },
    };
};
