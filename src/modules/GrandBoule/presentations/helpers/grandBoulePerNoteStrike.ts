import { type TemperamentIndex } from '../../models/GrandBouleDeviceState';
import { BUILTIN_PIANO_MODELS, type GrandBouleMorphState, findPianoModelById } from '../../models/GrandBouleMorphState';
import { type GrandBoulePerNoteValues, createDefaultPerNoteValues } from '../../models/GrandBoulePerNoteParams';
import { effectiveMorphPosition } from '../../models/ProjectGrandBouleMorphState';

import {
    PIANO_KEY_COUNT,
    REFERENCE_SAMPLE_RATE,
    hammerStrikeRatio,
    keyFundamentalHz,
    keyRingTimeSeconds,
    unisonStringCount,
} from './grandBouleStringsModel';

export type SimulatedPartial = {
    readonly n: number;
    readonly f: number;
    readonly prompt: number;
    readonly after: number;
    readonly level: number;
    readonly carry: number;
};

export type SimulatedKeyStrike = {
    readonly f1: number;
    readonly B: number;
    readonly at: number;
    readonly contact: number;
    readonly partials: readonly SimulatedPartial[];
};

export type KeyStrikeInput = {
    readonly key: number;
    readonly velocity: number;
    readonly stretchAmount: number;
    readonly temperament: TemperamentIndex;
    readonly velocityCurve: number;
    readonly unaCorda: boolean;
    readonly morph: GrandBouleMorphState;
    readonly overrides?: Partial<GrandBoulePerNoteValues>;
};

export type AllKeysStrikesInput = Omit<KeyStrikeInput, 'key' | 'overrides'> & {
    readonly available: boolean;
    readonly perNoteOverrides: ReadonlyMap<number, GrandBoulePerNoteValues>;
};

export type AllKeysStrikesResult = {
    readonly asBuilt: readonly SimulatedKeyStrike[];
    readonly current: readonly SimulatedKeyStrike[];
};

export type PerNoteResultInput = {
    readonly key: number;
    readonly asBuilt: SimulatedKeyStrike;
    readonly current: SimulatedKeyStrike;
    readonly stretchAmount: number;
    readonly temperament: TemperamentIndex;
    readonly sustain: number;
    readonly sustainThreshold: number;
    readonly damperFirmness: number;
};

export type PerNoteResultRow = {
    readonly label: string;
    readonly asBuilt: string;
    readonly now: string;
};

type ModalPartialState = {
    readonly n: number;
    readonly f: number;
    readonly w: number;
    readonly gain: number;
    readonly prompt: number;
    readonly after: number;
    readonly c1: number;
    readonly c2: number;
    readonly d1: number;
    readonly d2: number;
    x1: number;
    x2: number;
    y1: number;
    y2: number;
    u1: number;
    u2: number;
    z1: number;
    z2: number;
    re: number;
    im: number;
};

export function inharmonicityB(key: number): number {
    return 0.00018 * Math.exp(6 * ((key - 1) / 87) ** 1.55);
}

function resolveHammerScales(morph: GrandBouleMorphState): { hardnessScale: number; massScale: number } {
    const modelA = findPianoModelById(morph.modelA) ?? BUILTIN_PIANO_MODELS[0];
    const modelB = findPianoModelById(morph.modelB) ?? BUILTIN_PIANO_MODELS[2];
    let mix = 0;
    if (morph.enabled) {
        mix = effectiveMorphPosition(morph.morphPosition, morph.layerBalance);
    }
    return {
        hardnessScale: modelA.hammerHardnessScale + (modelB.hammerHardnessScale - modelA.hammerHardnessScale) * mix,
        massScale: modelA.hammerMassScale + (modelB.hammerMassScale - modelA.hammerMassScale) * mix,
    };
}

function buildModalBank({
    f1,
    inharmonicity,
    strikeAt,
    toneBrightness,
}: {
    f1: number;
    inharmonicity: number;
    strikeAt: number;
    toneBrightness: number;
}): ModalPartialState[] {
    const reg = Math.min(1, Math.log2(Math.max(f1, 27.5) / 27.5) / 7.25);
    const bank: ModalPartialState[] = [];

    for (let n = 1; n <= 80; n += 1) {
        const f = f1 * n * Math.sqrt(1 + inharmonicity * n * n);
        if (f >= REFERENCE_SAMPLE_RATE * 0.49) {
            break;
        }
        const base = 0.05 + 0.0002 * f1 + 0.000005 * f ** 1.5;
        const prompt = base + 0.58 + 0.72 * reg + 7.2 * reg ** 2.4;
        const after = base + 0.012 + 0.025 * reg + 0.105 * reg * reg;
        const w = (2 * Math.PI * f) / REFERENCE_SAMPLE_RATE;
        const r = Math.exp((-Math.PI * prompt) / REFERENCE_SAMPLE_RATE);
        const s = Math.exp((-Math.PI * after) / REFERENCE_SAMPLE_RATE);
        const gain =
            (((Math.abs(Math.sin(n * Math.PI * strikeAt)) / n) * n ** (toneBrightness - 1) * (1 - r * r)) *
                Math.sin(w)) /
            2;

        bank.push({
            n,
            f,
            w,
            gain,
            prompt,
            after,
            c1: 2 * r * Math.cos(w),
            c2: -r * r,
            d1: 2 * s * Math.cos(w),
            d2: -s * s,
            x1: 0,
            x2: 0,
            y1: 0,
            y2: 0,
            u1: 0,
            u2: 0,
            z1: 0,
            z2: 0,
            re: 0,
            im: 0,
        });
    }
    return bank;
}

function advanceModalBank(bank: ModalPartialState[], force: number, unison: number, stepIndex: number): number {
    let back = 0;
    for (const mode of bank) {
        const y = mode.gain * (force - mode.x2) + mode.c1 * mode.y1 + mode.c2 * mode.y2;
        mode.x2 = mode.x1;
        mode.x1 = force;
        mode.y2 = mode.y1;
        mode.y1 = y;

        const drive = y * 30;
        const z = mode.gain * (drive - mode.u2) + mode.d1 * mode.z1 + mode.d2 * mode.z2;
        mode.u2 = mode.u1;
        mode.u1 = drive;
        mode.z2 = mode.z1;
        mode.z1 = z;

        back += unison * (y + 0.7 * z);
        mode.re += force * Math.cos(mode.w * stepIndex);
        mode.im += force * Math.sin(mode.w * stepIndex);
    }
    return back;
}

function stepHammerContact({
    bank,
    unison,
    speed,
    stiffnessK,
    mass,
    exponentP,
    alpha,
}: {
    bank: ModalPartialState[];
    unison: number;
    speed: number;
    stiffnessK: number;
    mass: number;
    exponentP: number;
    alpha: number;
}): number {
    const dt = 1 / REFERENCE_SAMPLE_RATE / 4;
    let pos = 0;
    let vel = -speed;
    let smooth = 0;
    let back = 0;
    let contact = 0;

    for (let i = 0; i < 960; i += 1) {
        let sum = 0;
        const push = Math.max(-0.003, Math.min(0.003, back * 5e-5));
        for (let j = 0; j < 4; j += 1) {
            const squeeze = Math.max(0, push - pos);
            let springForce = 0;
            if (squeeze > 0) {
                springForce = stiffnessK * squeeze ** exponentP;
                contact += dt;
            }
            smooth = alpha * smooth + (1 - alpha) * springForce;
            vel += (smooth / mass) * dt;
            pos += vel * dt;
            sum += smooth;
        }
        const force = (sum / 4) * 80;
        back = advanceModalBank(bank, force, unison, i);
        if (vel > 0 && pos > push && smooth < 1e-3) {
            break;
        }
    }
    return contact;
}

function resolveStrikeOverrides(overrides?: Partial<GrandBoulePerNoteValues>): GrandBoulePerNoteValues {
    const resolved = createDefaultPerNoteValues();
    if (overrides === undefined) {
        return resolved;
    }
    const keys = Object.keys(resolved) as (keyof GrandBoulePerNoteValues)[];
    for (const key of keys) {
        const value = overrides[key];
        if (value !== undefined) {
            resolved[key] = value;
        }
    }
    return resolved;
}

export function simulateKeyStrike(input: KeyStrikeInput): SimulatedKeyStrike {
    const {
        hammerHardness,
        hammerMass,
        stringStiffness,
        strikePosition,
        toneBrightness,
        bridgeCoupling,
    } = resolveStrikeOverrides(input.overrides);

    const t = (input.key - 1) / 87;
    const scales = resolveHammerScales(input.morph);
    const v = Math.max(0, Math.min(1, input.velocity)) ** input.velocityCurve;
    const speed = 0.8 + 4 * v;
    const unaCordaScale = input.unaCorda ? 0.7 : 1;
    const stiffnessK =
        10 ** (7.86 + 1.88 * t ** 1.32 + 0.14 * t * (1 - t)) * scales.hardnessScale * unaCordaScale * hammerHardness;
    const mass = (3.6 + 7.8 * (1 - t) ** 1.22) * 0.001 * scales.massScale * hammerMass;
    const exponentP = 2.28 + 1.12 * t ** 1.18 + 0.1 * t * (1 - t);
    const low = 200 + 1800 * t;
    const high = 500 + 5500 * t;
    const cornerHz = low + (high - low) * (1 - Math.exp(-0.6 * speed));
    const alpha = Math.exp((-2 * Math.PI * cornerHz) / REFERENCE_SAMPLE_RATE);

    const f1 = keyFundamentalHz({
        key: input.key,
        stretchAmount: input.stretchAmount,
        temperament: input.temperament,
    });
    const B = inharmonicityB(input.key) * stringStiffness;
    const at = hammerStrikeRatio(input.key) * strikePosition;
    const bank = buildModalBank({ f1, inharmonicity: B, strikeAt: at, toneBrightness });
    const unison = unisonStringCount(input.key);
    const contact = stepHammerContact({ bank, unison, speed, stiffnessK, mass, exponentP, alpha });

    const partials: SimulatedPartial[] = bank.map((mode) => ({
        n: mode.n,
        f: mode.f,
        prompt: mode.prompt,
        after: mode.after,
        level: 2 * mode.gain * Math.hypot(mode.re, mode.im) * unison * bridgeCoupling,
        carry: (0.7 * 30 * mode.gain * REFERENCE_SAMPLE_RATE) / (Math.PI * (mode.prompt - mode.after)),
    }));

    return { f1, B, at, contact, partials };
}

export function computeAllKeysStrikes(input: AllKeysStrikesInput): AllKeysStrikesResult {
    const asBuilt: SimulatedKeyStrike[] = [];
    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        asBuilt.push(
            simulateKeyStrike({
                key,
                velocity: input.velocity,
                stretchAmount: input.stretchAmount,
                temperament: input.temperament,
                velocityCurve: input.velocityCurve,
                unaCorda: input.unaCorda,
                morph: input.morph,
            })
        );
    }

    if (!input.available) {
        return { asBuilt, current: asBuilt };
    }

    const current: SimulatedKeyStrike[] = [];
    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        const overrides = input.perNoteOverrides.get(key);
        if (overrides === undefined) {
            const plain = asBuilt[key - 1];
            if (plain !== undefined) {
                current.push(plain);
            }
            continue;
        }
        current.push(
            simulateKeyStrike({
                key,
                velocity: input.velocity,
                stretchAmount: input.stretchAmount,
                temperament: input.temperament,
                velocityCurve: input.velocityCurve,
                unaCorda: input.unaCorda,
                morph: input.morph,
                overrides,
            })
        );
    }
    return { asBuilt, current };
}

function strikePowerDb(strike: SimulatedKeyStrike): number {
    let sum = 0;
    for (const partial of strike.partials) {
        sum += partial.level ** 2;
    }
    return 10 * Math.log10(Math.max(sum, 1e-24));
}

function tenthPartialSharpCents(strike: SimulatedKeyStrike): number {
    const fallback = strike.partials[strike.partials.length - 1];
    const target = strike.partials[Math.min(9, strike.partials.length - 1)] ?? fallback;
    if (target === undefined) {
        return 0;
    }
    return 1200 * Math.log2(target.f / strike.f1 / target.n);
}

function formatSignedDb(db: number): string {
    const fixed = db.toFixed(1);
    if (fixed === '0.0' || fixed === '-0.0') {
        return '0.0 dB';
    }
    if (db > 0) {
        return `+${fixed} dB`;
    }
    return `${fixed.replaceAll('-', '\u2212')} dB`;
}

export function computePerNoteResultRows(input: PerNoteResultInput): readonly PerNoteResultRow[] {
    const ringAsBuilt = keyRingTimeSeconds({
        key: input.key,
        isHeld: false,
        stretchAmount: input.stretchAmount,
        temperament: input.temperament,
        sustain: input.sustain,
        sustainThreshold: input.sustainThreshold,
    });
    const ringNow = keyRingTimeSeconds({
        key: input.key,
        isHeld: false,
        stretchAmount: input.stretchAmount,
        temperament: input.temperament,
        sustain: input.sustain,
        sustainThreshold: input.sustainThreshold,
        damperFirmness: input.damperFirmness,
    });
    const powerDiff = strikePowerDb(input.current) - strikePowerDb(input.asBuilt);

    return [
        {
            label: 'Felt on the string',
            asBuilt: `${(input.asBuilt.contact * 1000).toFixed(1)} ms`,
            now: `${(input.current.contact * 1000).toFixed(1)} ms`,
        },
        {
            label: 'Weakest partial',
            asBuilt: (1 / input.asBuilt.at).toFixed(1),
            now: (1 / input.current.at).toFixed(1),
        },
        {
            label: 'Partial 10, sharp by',
            asBuilt: `${tenthPartialSharpCents(input.asBuilt).toFixed(0)} ct`,
            now: `${tenthPartialSharpCents(input.current).toFixed(0)} ct`,
        },
        {
            label: 'Loudness',
            asBuilt: '0.0 dB',
            now: formatSignedDb(powerDiff),
        },
        {
            label: 'Rings after letting go',
            asBuilt: `${ringAsBuilt.toFixed(1)} s`,
            now: `${ringNow.toFixed(1)} s`,
        },
    ];
}
