import { useState, type ReactElement } from 'react';

import { DawValueReadout } from './DawValueReadout';

const LEVEL_FLOOR_DB = -60;

function formatLevel(level: number): { text: string; unit: string } {
    if (level <= LEVEL_FLOOR_DB) {
        return { text: '-inf', unit: 'dB' };
    }
    return { text: level.toFixed(1), unit: 'dB' };
}

function parseLevel(text: string): number | null {
    const typed = text.trim();
    if (typed === '-inf') {
        return LEVEL_FLOOR_DB;
    }
    const level = Number(typed);
    if (typed === '' || !Number.isFinite(level)) {
        return null;
    }
    return level;
}

function formatPan(pan: number): { text: string } {
    const amount = Math.round(Math.abs(pan));
    if (amount === 0) {
        return { text: 'C' };
    }
    const side = pan < 0 ? 'L' : 'R';
    return { text: `${side}${amount}` };
}

function parsePan(text: string): number | null {
    const typed = text.trim().toUpperCase();
    if (typed === 'C') {
        return 0;
    }
    const digits = typed.replace(/^[LR]/u, '');
    const amount = Number(digits);
    if (digits === '' || !Number.isFinite(amount)) {
        return null;
    }
    const direction = typed.startsWith('L') ? -1 : 1;
    return direction * amount;
}

export function ValueReadoutGallery(): ReactElement {
    const [level, setLevel] = useState(-6);
    const [pan, setPan] = useState(-20);
    return (
        <div className="flex items-start gap-6">
            <div className="w-24">
                <DawValueReadout
                    label="Level"
                    value={level}
                    min={LEVEL_FLOOR_DB}
                    max={6}
                    step={0.5}
                    format={formatLevel}
                    parse={parseLevel}
                    onChange={setLevel}
                    resetValue={0}
                />
            </div>
            <div className="w-24">
                <DawValueReadout
                    label="Pan"
                    align="right"
                    value={pan}
                    min={-100}
                    max={100}
                    step={1}
                    format={formatPan}
                    parse={parsePan}
                    onChange={setPan}
                    resetValue={0}
                />
            </div>
            <div className="w-24">
                <DawValueReadout
                    label="Locked level"
                    value={-12}
                    min={LEVEL_FLOOR_DB}
                    max={6}
                    step={0.5}
                    format={formatLevel}
                    parse={parseLevel}
                    onChange={() => {}}
                    resetValue={0}
                    readOnly
                />
            </div>
        </div>
    );
}
