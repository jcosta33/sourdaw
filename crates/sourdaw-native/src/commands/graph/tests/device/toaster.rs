use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::device::{builtin_param_writes, inserted_chain_kinds};
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, midi_batch, note_at, sample_pool, strip_state, strip_with_device,
    MIDI_PROBABILITY_SEED,
};
use crate::commands::levain::LevainBankStore;
use daw_engine::scheduler::{GraphCommand, PluginCore};
use daw_engine::timeline::DeviceKind;
use serde_json::json;
use serde_json::Value;

/// A toaster device is registered as a built-in instrument: it carries a
/// note store of its own, and it splices onto the chain as a `Generator`.
///
/// Both halves follow from `BuiltinEffectType::sounds_notes`, which is the
/// one registry either decision reads. A drum machine sounds its own pads
/// and processes nothing it is handed, so a registration with no store
/// leaves a kit nothing can ever be scheduled at, and an `Effect` splice
/// runs it over the strip's signal in place of summing its pads into the
/// chain.
#[test]
fn a_toaster_device_registers_as_an_instrument_with_a_note_store() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-toaster", "toaster", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a toaster device has a native body");

    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::Toaster(_), Some(_))
        )),
        "the toaster is not registered as a built-in body holding a note store"
    );
    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Generator],
        "an instrument spliced as an effect processes the strip instead of feeding it"
    );
}

/// A toaster on a contributing strip, handed one hit at the top of the
/// render, built with `parameter_values` as its patch.
///
/// The note is 60, which is the first pad of the machine's high bank
/// (`toaster_pad_for_note`, `crates/daw-engine/src/scheduler.rs`), so the
/// hit lands on pad 0 and what the patch did to that pad is audible here —
/// or the patch never reached the instance the mapper built.
fn render_patched_toaster(parameter_values: Value) -> Vec<f32> {
    const SAMPLE_RATE: f32 = 48_000.0;
    const FRAMES: usize = 1_440;

    render_offline_batch(
        &midi_batch(json!([
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Drums",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-toaster", "type": "toaster", "bypassed": false,
                               "parameterValues": parameter_values } ],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "schedule-midi",
                "trackId": "t1",
                "deviceId": "d-toaster",
                "probabilitySeed": MIDI_PROBABILITY_SEED,
                "notes": [ note_at(0.0, 60, 0) ],
            }
        ])),
        &sample_pool(),
        &mut LevainBankStore::default(),
        FRAMES,
        SAMPLE_RATE,
    )
    .expect("a toaster renders offline")
}

/// A toaster's patch is written into the instance on the mapping thread and
/// no `SetParam` command carries any of it.
///
/// The same law the other instruments are held to, and for the same reason:
/// a kit's patch is the machine's own globals plus some twenty parameters
/// for each of sixteen pads, and the command ring is finite. The render is
/// what says the patch was applied rather than merely not sent —
/// `master_gain` scales the machine's output and `pad0_tune` moves the pitch
/// of the struck pad, so a patch that reached nothing renders the samples an
/// unpatched kit does.
#[test]
fn a_toaster_patch_is_applied_control_side_and_carries_no_set_param_op() {
    let patch = json!({ "master_gain": 0.2, "pad0_tune": 7.0 });
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-toaster", "toaster", patch.clone())),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("the machine's own names are toaster parameter addresses");

    assert!(
        builtin_param_writes(&mapped.ops).is_empty(),
        "the toaster's patch was sent over the command ring: {:?}",
        builtin_param_writes(&mapped.ops)
    );
    let patched = render_patched_toaster(patch);
    assert!(
        patched.iter().any(|sample| *sample != 0.0),
        "the patched render is silent, so the inequality below proves nothing"
    );
    assert_ne!(
        patched,
        render_patched_toaster(json!({})),
        "the patch never reached the instance the mapper built"
    );
}

/// The device type a project spells as a display name resolves to the same
/// body as the key.
///
/// `builtin_device_type` case-folds before asking the registry, because the
/// web side spells a body as a display name as often as a key, and this
/// machine's display name differs from its key by case alone. Unfolded, the
/// strip would be refused by name and take the whole batch with it.
#[test]
fn a_display_cased_toaster_device_type_still_resolves() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-toaster", "Toaster", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("the mapper folds a display-cased device type onto its key");

    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::Toaster(_), Some(_))
        )),
        "a display-cased device type registered something other than the drum machine"
    );
}
