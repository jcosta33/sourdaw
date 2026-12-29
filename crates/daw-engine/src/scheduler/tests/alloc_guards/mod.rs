//! Allocation guards for the command drain the audio callback runs.
//!
//! `update_graph` is the callback's apply path, and ADR 0020 forbids it
//! to allocate or free: the tables it pushes into are reserved at
//! construction, every owning payload arrives already built, and every
//! refusal hands its payload off over the retirement ring rather than
//! dropping it. These guards install [`assert_no_alloc::AllocDisabler`]
//! as the test binary's global allocator — it intercepts `alloc` and
//! `dealloc` alike, so a constructor call and a destructor free on the
//! drain both abort the process — and run the real drain inside
//! `assert_no_alloc` while every legitimate allocation (building the
//! instance, boxing the plugin, sizing the rings) stays outside it.
//!
//! The interceptor exists only in debug builds (`disable_release` is on
//! by default, so in release `assert_no_alloc(f)` is literally `f()`),
//! which is why the whole module is `#[cfg(debug_assertions)]`.
//!
//! The guards cover the built-in add arms (issue #2547: the apply used to
//! construct `KneadEngine` — some twenty zero-filled heap allocations —
//! on the callback), the already-repaired `AddPlugin`/`AddHostedPlugin`
//! arms, and the MIDI FX arms on the same law (issue #2548: `AddMidiFx`
//! used to box the arpeggiator into a zero-capacity `Vec` on the callback
//! and grow it there, and `SetMidiFxParam` used to drop a `String` name
//! there).

// @generated-imports-begin
use std::any::Any;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use assert_no_alloc::AllocDisabler;

use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::NativePlugin;
use crate::plugin_slot::TransportState;
// @generated-imports-end

#[global_allocator]
static ALLOCATOR: AllocDisabler = AllocDisabler;

/// A body that must be handed a block while no chain runs it, counting
/// the calls it takes and adding a constant to whatever it is handed:
/// the count says the pass ran, and the constant says where its block
/// went.
struct DetachedDrainProbe {
    calls: Arc<AtomicUsize>,
    midi_events: Arc<AtomicUsize>,
}

impl NativePlugin for DetachedDrainProbe {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        self.calls.fetch_add(1, Ordering::Relaxed);
        for index in 0..num_samples {
            left[index] += 1.0;
            right[index] += 1.0;
        }
    }

    fn process_with_events(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        num_samples: usize,
        midi_events: &[MidiNoteEvent],
        _transport: &TransportState,
    ) {
        self.midi_events
            .fetch_add(midi_events.len(), Ordering::Relaxed);
        self.process_audio(left, right, num_samples);
    }

    fn name(&self) -> &str {
        "detached-drain-probe"
    }

    fn runs_while_detached(&self) -> bool {
        true
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

mod commands;
mod effects;
mod fenced;
