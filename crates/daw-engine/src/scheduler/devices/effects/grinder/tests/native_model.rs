//! Tests for the owned built-in body.

// @generated-imports-begin
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use daw_dsp::grinder::nam::native_admission::NativeGrinderModelRequest;

use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::effects::grinder::GrinderModelUpdate;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::DeviceParam;
use crate::timeline::DeviceParamTarget;
// @generated-imports-end

use super::*;

fn native_grinder_prepared(
    text: &str,
    authority: Arc<std::sync::atomic::AtomicU64>,
    request: u64,
) -> daw_dsp::grinder::nam::native_admission::NativePreparedNam {
    use daw_dsp::grinder::nam::native_admission::*;
    let plan = NativeNamPlan::inspect(text, GRINDER_RATE).unwrap();
    let transaction = NativeNamTransaction::begin(text.len(), 1).unwrap();
    let mut leases = transaction
        .reserve(&[NativeNamReservation {
            plan: plan.clone(),
            target: NativeNamTarget {
                engine: 1,
                effect: 7,
            },
            authority,
            request,
        }])
        .unwrap();
    NativePreparedNam::build(text, &plan, leases.remove(0), [0; 32]).unwrap()
}

#[test]
fn native_grinder_model_actual_scheduler_matches_direct_network_and_retires_on_clear() {
    let _serial = NATIVE_GRINDER_TEST.lock().unwrap();
    use daw_dsp::grinder::engine::GrinderEngine;
    use daw_dsp::grinder::nam::native_admission::NativeGrinderModelRequest;
    use std::sync::atomic::AtomicU64;
    let text = r#"{"architecture":"Linear","sample_rate":48000,"config":{"receptive_field":2,"bias":false},"weights":[0.25,-0.5]}"#;
    let authority = Arc::new(AtomicU64::new(1));
    let model = native_grinder_prepared(text, Arc::clone(&authority), 1);
    let witness = Arc::downgrade(&model.lease);
    let mut harness = Harness::new(64);
    let material = grinder_burst_material(4096);
    track_with_grinder(&mut harness, material.clone(), &grinder_patch());
    harness.playing();
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(grinder_name(
            "outputGain",
        ))),
        value: -3.0,
        at_frame: 4096,
    });
    let slot = harness.scheduler.effect_index.lookup(7).unwrap();
    assert!(
        matches!(&harness.scheduler.effects[slot].instance, PluginCore::Grinder(body)
            if body.engine.latency_samples() == 7)
    );
    let values = [
        ("neuralEnabled", 0.0),
        ("engineMode", 1.0),
        ("neuralPlacement", 1.0),
        ("outputGain", -6.0),
    ];
    let applied = Arc::new(AtomicBool::new(false));
    let command = GraphCommand::SetGrinderModel {
        effect_id: 7,
        update: Box::new(GrinderModelUpdate {
            admission: NativeGrinderModelRequest {
                model: Some(model),
                authority,
                request: 1,
                applied: Arc::clone(&applied),
            },
            reset_parameter_ids: Box::default(),
            parameters: values
                .map(|(name, value)| (DeviceParam::BuiltinNamed(grinder_name(name)), value))
                .into(),
        }),
    };
    assert!(harness.command_tx.push(command).is_ok());
    let mut actual = vec![0.0; 4096];
    let mut right = vec![0.0; actual.len()];
    assert_no_alloc::assert_no_alloc(|| {
        harness.scheduler.update_graph();
        for (left, right) in actual.chunks_mut(512).zip(right.chunks_mut(512)) {
            harness.scheduler.process_block(left, right, 512);
        }
    });
    assert!(applied.load(Ordering::Acquire));
    assert!(witness.upgrade().unwrap().is_live());
    assert!(
        matches!(&harness.scheduler.effects[slot].instance, PluginCore::Grinder(body)
            if body.engine.latency_samples() == 0)
    );
    assert_eq!(harness.diagnostics().pdc_max_arrival_frames, 0);
    assert_eq!(harness.scheduler.effects[slot].pending_params.len(), 1);
    let mut reference = GrinderEngine::new(GRINDER_RATE);
    for (name, value) in GRINDER_PATCH {
        reference.set_param(name, value);
    }
    for (name, value) in values {
        reference.set_param(name, value);
    }
    reference.load_neural_model(text).unwrap();
    let mut expected = material.clone();
    let mut right = material;
    for (left, right) in expected.chunks_mut(128).zip(right.chunks_mut(128)) {
        reference.process_block(left, right);
    }
    assert!(actual.iter().any(|sample| *sample != 0.0));
    assert!(
        max_abs_difference(&actual, &expected) < 1e-6,
        "native full network differs from direct reference"
    );
    assert!(harness
        .command_tx
        .push(GraphCommand::SetParam(
            7,
            DeviceParam::BuiltinNamed(grinder_name("neuralModelSlot")),
            1.0
        ))
        .is_ok());
    #[cfg(debug_assertions)]
    assert_no_alloc::assert_no_alloc(|| harness.scheduler.update_graph());
    #[cfg(not(debug_assertions))]
    harness.scheduler.update_graph();
    assert!(
        witness.strong_count() > 0,
        "removing a map entry is not final reclamation"
    );
    while let Ok(retired) = harness.retired_rx.pop() {
        drop(retired);
    }
    assert_eq!(
        witness.strong_count(),
        0,
        "the actual off-callback last owner releases the lease"
    );
}

#[test]
fn native_grinder_model_rejected_updates_preserve_latency_and_pcm() {
    let _serial = NATIVE_GRINDER_TEST.lock().unwrap();
    use daw_dsp::grinder::engine::GrinderEngine;
    use std::sync::atomic::AtomicU64;

    let text = r#"{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[-0.25]}"#;
    let material = grinder_burst_material(4096);
    let mut harness = Harness::new(64);
    track_with_grinder(&mut harness, material.clone(), &grinder_patch());
    harness.playing();

    for (effect_id, stale_request, stale_lease) in
        [(7, true, false), (7, false, true), (999, false, false)]
    {
        let authority = Arc::new(AtomicU64::new(1));
        let lease_authority = Arc::new(AtomicU64::new(1));
        let model = native_grinder_prepared(text, Arc::clone(&lease_authority), 1);
        let witness = Arc::downgrade(&model.lease);
        if stale_request {
            authority.store(0, Ordering::Release);
        }
        if stale_lease {
            lease_authority.store(0, Ordering::Release);
        }
        let applied = Arc::new(AtomicBool::new(false));
        let command = GraphCommand::SetGrinderModel {
            effect_id,
            update: Box::new(GrinderModelUpdate {
                admission: NativeGrinderModelRequest {
                    model: Some(model),
                    authority,
                    request: 1,
                    applied: Arc::clone(&applied),
                },
                reset_parameter_ids: Box::default(),
                parameters: [("neuralPlacement", 1.0), ("outputGain", -18.0)]
                    .map(|(name, value)| (DeviceParam::BuiltinNamed(grinder_name(name)), value))
                    .into(),
            }),
        };
        assert!(harness.command_tx.push(command).is_ok());
        assert_no_alloc::assert_no_alloc(|| harness.scheduler.update_graph());
        assert!(!applied.load(Ordering::Acquire));
        assert!(witness.strong_count() > 0, "model must leave by retirement");
        drop(harness.retired_rx.pop().unwrap());
        assert_eq!(witness.strong_count(), 0);
    }

    let slot = harness.scheduler.effect_index.lookup(7).unwrap();
    assert!(
        matches!(&harness.scheduler.effects[slot].instance, PluginCore::Grinder(body)
            if !body.has_native_model() && body.engine.latency_samples() == 7)
    );
    let (actual, _) = render_master(&mut harness, 512, 8);
    let mut reference = GrinderEngine::new(GRINDER_RATE);
    for (name, value) in GRINDER_PATCH {
        reference.set_param(name, value);
    }
    let mut expected = material.clone();
    let mut right = material;
    for (left, right) in expected.chunks_mut(128).zip(right.chunks_mut(128)) {
        reference.process_block(left, right);
    }
    assert!(actual.iter().any(|sample| sample.abs() > 1e-5));
    assert!(max_abs_difference(&actual, &expected) < 1e-6);
}

#[test]
fn native_grinder_model_resets_constructor_defaults_on_the_same_amp() {
    use std::sync::atomic::AtomicU64;

    let material = grinder_burst_material(4096);
    let mut patch = grinder_patch();
    patch.push((grinder_name("transformerDrive"), 0.95));
    let mut harness = Harness::new(64);
    track_with_grinder(&mut harness, material.clone(), &patch);
    harness.playing();
    let applied = Arc::new(AtomicBool::new(false));
    assert!(harness
        .command_tx
        .push(GraphCommand::SetGrinderModel {
            effect_id: 7,
            update: Box::new(GrinderModelUpdate {
                admission: NativeGrinderModelRequest {
                    model: None,
                    authority: Arc::new(AtomicU64::new(1)),
                    request: 1,
                    applied: Arc::clone(&applied),
                },
                parameters: Box::default(),
                reset_parameter_ids: [grinder_name("transformerDrive")].into(),
            }),
        })
        .is_ok());
    assert_no_alloc::assert_no_alloc(|| harness.scheduler.update_graph());
    assert!(applied.load(Ordering::Acquire));
    let (actual, _) = render_master(&mut harness, 512, 8);

    let mut fresh = Harness::new(64);
    track_with_grinder(&mut fresh, material, &grinder_patch());
    fresh.playing();
    let (expected, _) = render_master(&mut fresh, 512, 8);
    assert!(expected.iter().any(|sample| sample.abs() > 1e-5));
    assert!(max_abs_difference(&actual, &expected) < 1e-6);
}

#[test]
fn native_grinder_model_retired_queue_retains_budget_and_stale_incoming_ownership() {
    let _serial = NATIVE_GRINDER_TEST.lock().unwrap();
    use daw_dsp::grinder::nam::native_admission::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    let text = r#"{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[0.5]}"#;
    let authority = Arc::new(AtomicU64::new(1));
    let mut harness = Harness::new(128);
    track_with_grinder(&mut harness, grinder_burst_material(4096), &grinder_patch());
    for request in 1..=32 {
        authority.store(request, Ordering::Release);
        let model = native_grinder_prepared(text, Arc::clone(&authority), request);
        harness.send(GraphCommand::SetGrinderModel {
            effect_id: 7,
            update: Box::new(GrinderModelUpdate {
                admission: NativeGrinderModelRequest {
                    model: Some(model),
                    authority: Arc::clone(&authority),
                    request,
                    applied: Arc::new(AtomicBool::new(false)),
                },
                reset_parameter_ids: Box::default(),
                parameters: Box::default(),
            }),
        });
    }
    let plan = NativeNamPlan::inspect(text, GRINDER_RATE).unwrap();
    let transaction = NativeNamTransaction::begin(text.len(), 1).unwrap();
    assert!(transaction
        .reserve(&[NativeNamReservation {
            plan,
            target: NativeNamTarget {
                engine: 1,
                effect: 7
            },
            authority: Arc::clone(&authority),
            request: 33
        }])
        .is_err());
    drop(transaction);
    while let Ok(retired) = harness.retired_rx.pop() {
        drop(retired);
    }
    authority.store(33, Ordering::Release);
    let stale = native_grinder_prepared(text, Arc::clone(&authority), 33);
    let witness = Arc::downgrade(&stale.lease);
    authority.store(34, Ordering::Release);
    harness.send(GraphCommand::SetGrinderModel {
        effect_id: 999,
        update: Box::new(GrinderModelUpdate {
            admission: NativeGrinderModelRequest {
                model: Some(stale),
                authority,
                request: 33,
                applied: Arc::new(AtomicBool::new(false)),
            },
            reset_parameter_ids: Box::default(),
            parameters: Box::default(),
        }),
    });
    assert!(
        witness.strong_count() > 0,
        "wrong-target model must retire, not free oncallback"
    );
    while let Ok(retired) = harness.retired_rx.pop() {
        drop(retired);
    }
    assert_eq!(witness.strong_count(), 0);
}

#[test]
fn native_grinder_scheduled_clear_waits_for_retirement_capacity_and_shutdown_keeps_pending_owner(
) {
    let _serial = NATIVE_GRINDER_TEST.lock().unwrap();
    use std::sync::atomic::AtomicU64;
    let text = r#"{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[0.5]}"#;
    let authority = Arc::new(AtomicU64::new(1));
    let mut harness = Harness::new(4);
    track_with_grinder(&mut harness, grinder_burst_material(4096), &grinder_patch());
    let mut witness = None;
    for request in 1..=3 {
        authority.store(request, Ordering::Release);
        let model = native_grinder_prepared(text, Arc::clone(&authority), request);
        witness = Some(Arc::downgrade(&model.lease));
        let command = GraphCommand::SetGrinderModel {
            effect_id: 7,
            update: Box::new(GrinderModelUpdate {
                admission: NativeGrinderModelRequest {
                    model: Some(model),
                    authority: Arc::clone(&authority),
                    request,
                    applied: Arc::new(AtomicBool::new(false)),
                },
                reset_parameter_ids: Box::default(),
                parameters: Box::default(),
            }),
        };
        assert!(harness.command_tx.push(command).is_ok());
        assert_no_alloc::assert_no_alloc(|| harness.scheduler.update_graph());
    }
    let witness = witness.unwrap();
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(grinder_name(
            "neuralModelMode",
        ))),
        value: 0.0,
        at_frame: 0,
    });
    assert_no_alloc::assert_no_alloc(|| harness.scheduler.apply_due_device_params(0, 64, 0));
    let slot = harness.scheduler.effect_index.lookup(7).unwrap();
    assert!(
        !harness.scheduler.effects[slot].pending_params.is_empty(),
        "full retirement channel must preserve the actual clear event"
    );
    assert!(
        matches!(&harness.scheduler.effects[slot].instance, PluginCore::Grinder(body) if body.has_native_model())
    );
    drop(harness.retired_rx.pop().unwrap());
    assert_no_alloc::assert_no_alloc(|| harness.scheduler.apply_due_device_params(0, 64, 0));
    assert!(harness.scheduler.effects[slot].pending_params.is_empty());
    assert!(
        matches!(&harness.scheduler.effects[slot].instance, PluginCore::Grinder(body) if !body.has_native_model())
    );
    assert!(witness.strong_count() > 0);
    while let Ok(retired) = harness.retired_rx.pop() {
        drop(retired);
    }
    assert_eq!(witness.strong_count(), 0);

    authority.store(4, Ordering::Release);
    let model = native_grinder_prepared(text, Arc::clone(&authority), 4);
    let removed = Arc::downgrade(&model.lease);
    harness.send(GraphCommand::SetGrinderModel {
        effect_id: 7,
        update: Box::new(GrinderModelUpdate {
            admission: NativeGrinderModelRequest {
                model: Some(model),
                authority: Arc::clone(&authority),
                request: 4,
                applied: Arc::new(AtomicBool::new(false)),
            },
            reset_parameter_ids: Box::default(),
            parameters: Box::default(),
        }),
    });
    assert!(harness
        .command_tx
        .push(GraphCommand::RemovePlugin(7))
        .is_ok());
    assert_no_alloc::assert_no_alloc(|| harness.scheduler.update_graph());
    assert!(removed.strong_count() > 0);
    while let Ok(retired) = harness.retired_rx.pop() {
        drop(retired);
    }
    assert_eq!(removed.strong_count(), 0);

    authority.store(5, Ordering::Release);
    let model = native_grinder_prepared(text, Arc::clone(&authority), 5);
    let pending = Arc::downgrade(&model.lease);
    assert!(harness
        .command_tx
        .push(GraphCommand::SetGrinderModel {
            effect_id: 7,
            update: Box::new(GrinderModelUpdate {
                admission: NativeGrinderModelRequest {
                    model: Some(model),
                    authority,
                    request: 5,
                    applied: Arc::new(AtomicBool::new(false))
                },
                reset_parameter_ids: Box::default(),
                parameters: Box::default(),
            })
        })
        .is_ok());
    let Harness {
        scheduler,
        mut retired_rx,
        command_tx,
    } = harness;
    drop(scheduler);
    drop(command_tx);
    assert!(
        pending.strong_count() > 0,
        "shutdown must hand queued model ownership to the existing reclaimer"
    );
    while let Ok(retired) = retired_rx.pop() {
        drop(retired);
    }
    assert_eq!(pending.strong_count(), 0);
}
