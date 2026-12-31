import { type BacteriaBand } from '../../models/BacteriaPatch';

export type PictureRole = 'line' | 'second-line' | 'area' | 'grid' | 'ghost';

export type PictureShape = { role: PictureRole; d: string };

export type PictureSize = 'tile' | 'large';

export type PictureInput = { band: BacteriaBand; width: number; height: number; size: PictureSize };

export type PicturePoint = { x: number; y: number };

export const clampTo = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));

const tenth = (value: number): string => String(Math.round(value * 10) / 10);

export const at = ({ x, y }: PicturePoint): string => `${tenth(x)} ${tenth(y)}`;

export const linePath = (points: readonly PicturePoint[]): string => `M${points.map(at).join('L')}`;

/** `segments + 1` evenly spaced positions from 0 to 1. */
export const across = (segments: number): number[] =>
    Array.from({ length: segments + 1 }, (_, index) => index / segments);

/**
 * `across`, with each feature that falls between the ends read at its own position too. An inner position
 * that would print on top of a feature gives way to it.
 */
export const acrossWith = (segments: number, features: readonly number[], width: number): number[] => {
    const inner = features.filter((feature) => feature > 0 && feature < 1);
    const grid = across(segments).filter(
        (t) => t === 0 || t === 1 || inner.every((feature) => Math.abs(t - feature) * width >= 0.1)
    );
    return [...grid, ...inner].sort((first, second) => first - second);
};
