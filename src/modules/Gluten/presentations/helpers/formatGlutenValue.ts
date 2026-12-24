import { type GlutenPatch } from '../../models/GlutenPatch';

import { TOPOLOGY_META } from './glutenTypeAndStyle';

function formatMilliseconds(value: number): string {
    if (value < 1) {
        return `${(value * 1000).toFixed(0)} µs`;
    }
    if (value >= 1000) {
        return `${(value / 1000).toFixed(2)} s`;
    }
    return `${value.toFixed(0)} ms`;
}

export function formatValue(value: number, unit?: string): string {
    if (!unit) {
        return `${value.toFixed(2)}`;
    }

    if (unit === 'dB') {
        return `${value > 0 ? '+' : ''}${value.toFixed(1).replace('-', '−')} dB`;
    }

    // A span of dB, such as the knee, is not a level above or below zero, so it takes no sign.
    if (unit === 'dB-width') {
        return `${value.toFixed(1)} dB`;
    }

    if (unit === ':1') {
        if (value >= 20) {
            return '∞:1';
        }
        return `${value.toFixed(1)}:1`;
    }

    if (unit === 'mix') {
        return `${Math.round(value * 100)}%`;
    }

    if (unit === 'link') {
        return `${Math.round(value * 100)}%`;
    }

    if (unit === 'ms') {
        return formatMilliseconds(value);
    }

    if (unit === 'Hz') {
        if (value >= 1000) {
            return `${(value / 1000).toFixed(1)} kHz`;
        }
        return `${value.toFixed(0)} Hz`;
    }

    return `${value.toFixed(2)} ${unit}`;
}

export function describePreset(patch: GlutenPatch): string {
    const topologyLabel = TOPOLOGY_META[patch.topology].label;
    return `${topologyLabel} · ${formatValue(patch.ratio, ':1')} · ${formatValue(patch.threshold, 'dB')}`;
}
