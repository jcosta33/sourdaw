/**
 * Per-pad parameter ids for the Toaster's scheduled-hit path.
 *
 * A sequencer step's parameter/sound locks are applied by the worklet inside
 * `process()`, on the audio render thread. The string-keyed `set_pad_param`
 * wasm-bindgen glue marshals the name into WASM linear memory via
 * `__wbindgen_malloc` — one heap allocation per locked parameter per hit — so
 * the wire message carries numeric ids instead and Rust stages them through
 * `set_pad_param_lock_by_id`, a per-hit overlay `note_on` consumes and clears.
 * Ordinal agreement is the whole contract and no compiler checks it; both sides
 * pin it in tests.
 *
 * Keys are the camelCase `PadState` names the producer emits; `engineType`
 * covers the sound lock, which rides the same overlay and needs no restore
 * write.
 *
 * Lives in models for the same reason as the Toaster automation table: the node
 * translates names to ids on the main thread and the AudioWorklet processor —
 * which may not import the engine layer — dispatches them to the engine's lock
 * overlay.
 *
 * The table is a `Record`; consumers must not assume the ids stay dense
 * `0..n-1`. Membership (`Object.hasOwn`), not a key count, is the guard.
 */
export const TOASTER_PAD_PARAM_IDS: Readonly<Record<string, number>> = {
    volume: 0,
    pan: 1,
    muted: 2,
    soloed: 3,
    chokeGroup: 4,
    tune: 5,
    decay: 6,
    tone: 7,
    drive: 8,
    filterCutoff: 9,
    filterResonance: 10,
    sendReverb: 11,
    sendDelay: 12,
    transientAttack: 13,
    transientSustain: 14,
    busRoute: 15,
    engineType: 16,
};
