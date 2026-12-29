use super::tempo_maps::tempo_maps;
use crate::hosted_touch::{
    TouchIdentity, TouchOperation, TouchOwnership, TouchReceipt, TouchRefusal, TouchRequest,
};
use crate::plugin_slot::NativePlugin;
use crate::scheduler::tests::support::Harness;
use crate::scheduler::{GraphCommand, PluginCore};
use crate::timeline::DeviceParamTarget;
use crate::transport_map::TempoSegment;
use std::any::Any;
use std::sync::Arc;

struct TouchProbe {
    writes: [(u32, f64); 16],
    count: usize,
    value: f32,
    refuse: bool,
}

impl TouchProbe {
    fn write(&mut self, id: u32, value: f64) -> bool {
        if self.refuse {
            return false;
        }
        self.writes[self.count] = (id, value);
        self.count += 1;
        self.value = value as f32;
        true
    }
}

impl NativePlugin for TouchProbe {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], frames: usize) {
        left[..frames].fill(self.value);
        right[..frames].fill(self.value);
    }
    fn parameter_event_generation(&self) -> Option<u64> {
        Some(55)
    }
    fn acquire_parameter_on_audio_thread(&mut self, id: u32, value: f64) -> bool {
        self.write(id, value)
    }
    fn write_live_parameter_on_audio_thread(&mut self, id: u32, value: f64) -> bool {
        self.write(id, value)
    }
    fn apply_parameter_on_audio_thread(&mut self, id: u32, value: f64, _: u32) -> bool {
        self.write(id, value)
    }
    fn name(&self) -> &str {
        "Touch fixture"
    }
    fn as_any(&self) -> &dyn Any {
        self
    }
    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

fn prepared(refuse: bool) -> Harness {
    let mut harness = Harness::new(32);
    harness.send(GraphCommand::AddPlugin(
        7,
        Box::new(TouchProbe {
            writes: [(0, 0.0); 16],
            count: 0,
            value: 0.2,
            refuse,
        }),
        None,
    ));
    harness.send(GraphCommand::SetTransportMaps(tempo_maps(&[
        TempoSegment {
            start_frame: 0,
            beats_per_minute: 120.0,
        },
        TempoSegment {
            start_frame: 24_000,
            beats_per_minute: 240.0,
        },
    ])));
    harness.send(GraphCommand::SeekFrames(36_000));
    harness.playing();
    harness
}

fn request(
    gesture: u64,
    operation: TouchOperation,
    value: f64,
) -> (GraphCommand, Arc<TouchReceipt>) {
    let receipt = Arc::new(TouchReceipt::default());
    (
        GraphCommand::HostedParameterTouch {
            effect_id: 7,
            request: TouchRequest {
                identity: TouchIdentity {
                    generation: 55,
                    gesture,
                },
                parameter_id: 4,
                operation,
                value,
            },
            receipt: Arc::clone(&receipt),
        },
        receipt,
    )
}

fn probe(harness: &Harness) -> &TouchProbe {
    match &harness.scheduler.effects[0].instance {
        PluginCore::Native(plugin) => plugin
            .as_any()
            .downcast_ref::<TouchProbe>()
            .expect("Touch fixture"),
        _ => panic!("hosted fixture required"),
    }
}

#[test]
#[cfg(debug_assertions)]
fn acquire_and_first_value_share_the_callback_clock_and_cancel_only_the_selected_tail() {
    let mut harness = prepared(false);
    for (id, value) in [(4, 0.1), (8, 0.8)] {
        harness.send(GraphCommand::AutomateDeviceParam {
            effect_id: 7,
            param: DeviceParamTarget::Hosted { id },
            value,
            at_frame: 36_001,
        });
    }
    let (acquire, receipt) = request(1, TouchOperation::Acquire, 0.7);
    harness.queue_in_one_drain([acquire]);
    let mut left = [0.0; 8];
    let mut right = [0.0; 8];
    assert_no_alloc::assert_no_alloc(|| {
        harness.scheduler.update_graph();
        harness.scheduler.process_block(&mut left, &mut right, 8);
    });
    let result = receipt.read().expect("the callback answered");
    assert_eq!(result.refusal, None);
    assert_eq!(
        (
            result.placement.frame,
            result.placement.loop_wraps,
            result.placement.beat
        ),
        (36_000, 0, 2.0)
    );
    assert_eq!(
        &probe(&harness).writes[..probe(&harness).count],
        &[(4, 0.7), (8, 0.8)]
    );
    assert!(left.iter().all(|sample| *sample > 0.1));

    let (takeover, _) = request(2, TouchOperation::Acquire, 0.6);
    harness.send(takeover);
    let (stale_finish, stale) = request(1, TouchOperation::Release, 0.0);
    harness.send(stale_finish);
    assert_eq!(
        stale.read().expect("stale callback").ownership,
        TouchOwnership::Different
    );
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: DeviceParamTarget::Hosted { id: 4 },
        value: 0.2,
        at_frame: 36_008,
    });
    harness.render(8);
    assert_eq!(probe(&harness).value, 0.6);
    let (finish, released) = request(2, TouchOperation::Release, 0.0);
    harness.send(finish);
    assert_eq!(released.read().expect("release callback").refusal, None);
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: DeviceParamTarget::Hosted { id: 4 },
        value: 0.3,
        at_frame: 36_016,
    });
    harness.render(8);
    assert_eq!(probe(&harness).value, 0.3);
}

#[test]
fn acquire_refusal_leaves_the_prior_scheduled_tail_in_place() {
    let mut harness = prepared(true);
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: DeviceParamTarget::Hosted { id: 4 },
        value: 0.2,
        at_frame: 36_001,
    });
    let (acquire, receipt) = request(1, TouchOperation::Acquire, 0.7);
    harness.send(acquire);
    assert_eq!(
        receipt.read().expect("refusal callback").refusal,
        Some(TouchRefusal::Busy)
    );
    assert_eq!(harness.scheduler.effects[0].pending_params.len(), 1);
    assert_eq!(probe(&harness).count, 0);
}

#[test]
fn an_unserved_takeover_refuses_without_revoking_the_prior_owner_or_neighbor_tail() {
    let mut harness = prepared(false);
    let (acquire, acquired) = request(1, TouchOperation::Acquire, 0.7);
    harness.send(acquire);
    assert_eq!(acquired.read().expect("acquire callback").refusal, None);
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: DeviceParamTarget::Hosted { id: 8 },
        value: 0.8,
        at_frame: 48_000,
    });
    harness.send(GraphCommand::SetBypass(7, true));
    let (takeover, refused) = request(2, TouchOperation::Acquire, 0.9);
    harness.send(takeover);
    let refusal = refused.read().expect("unserved callback");
    assert_eq!(refusal.refusal, Some(TouchRefusal::Unserved));
    assert_eq!(refusal.ownership, TouchOwnership::Different);
    assert!(harness.scheduler.hosted_touches.holds(7, 4));
    assert_eq!(harness.scheduler.effects[0].pending_params.len(), 1);
    let (finish, released) = request(1, TouchOperation::Release, 0.0);
    harness.send(finish);
    assert_eq!(
        released.read().expect("matching terminal callback").refusal,
        None
    );
    assert!(!harness.scheduler.hosted_touches.holds(7, 4));
    assert_eq!(harness.scheduler.effects[0].pending_params.len(), 1);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: DeviceParamTarget::Hosted { id: 4 },
        value: 0.3,
        at_frame: 36_000,
    });
    harness.render(8);
    assert_eq!(probe(&harness).value, 0.3);
    assert_eq!(harness.scheduler.effects[0].pending_params.len(), 1);
}
