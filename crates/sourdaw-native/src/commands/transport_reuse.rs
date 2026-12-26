//! Control-side proof for a stopped topology's reuse of an installed transport map.

use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::engine_transport::{TransportMapsApplied, TransportMapsPayload};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WarmTransportToken {
    pub engine_incarnation: String,
    pub topology_fence: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WarmTransportReceipt {
    pub engine_incarnation: String,
    pub topology_fence: u64,
    pub sample_rate: f64,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum WarmTransportRequest {
    Claim { maps: TransportMapsPayload },
    Consume { receipt: WarmTransportToken },
}

#[derive(Debug, Clone)]
struct InstalledMaps {
    maps: Arc<TransportMapsPayload>,
    sample_rate: f64,
    incarnation: String,
    applied: TransportMapsApplied,
}

#[derive(Debug, Clone)]
struct ParkedClaim {
    token: WarmTransportToken,
    stream_epoch: Option<u64>,
    park_frame: u64,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct TransportReuse {
    installed: Option<InstalledMaps>,
    claim: Option<ParkedClaim>,
}

impl TransportReuse {
    pub(crate) fn invalidate(&mut self) {
        self.claim = None;
    }

    pub(crate) fn installed(
        &mut self,
        maps: TransportMapsPayload,
        sample_rate: f64,
        incarnation: Option<String>,
        applied: TransportMapsApplied,
    ) {
        self.invalidate();
        self.installed = incarnation.map(|incarnation| InstalledMaps {
            maps: Arc::new(maps),
            sample_rate,
            incarnation,
            applied,
        });
    }

    // The callback snapshot dates the stopped state against every previously
    // published fence, including direct map writes. A queued writer cannot be
    // inferred from the stopped flag alone.
    pub(crate) fn candidate(
        &self,
        maps: &TransportMapsPayload,
        sample_rate: f64,
        incarnation: Option<&str>,
        playing: bool,
        batches_applied: u64,
        batches_sent: u64,
    ) -> Option<TransportMapsApplied> {
        let installed = self.installed.as_ref()?;
        if playing
            || batches_applied != batches_sent
            || installed.applied.admitted_batch > batches_applied
            || installed.applied.loop_enabled
            || maps.loop_region.is_some_and(|region| region.enabled)
            || installed.sample_rate != sample_rate
            || Some(installed.incarnation.as_str()) != incarnation
            || installed.maps.as_ref() != maps
        {
            return None;
        }
        Some(installed.applied)
    }

    pub(crate) fn grant(
        &mut self,
        incarnation: String,
        topology_fence: u64,
        applied: TransportMapsApplied,
        stream_epoch: Option<u64>,
        park_frame: u64,
    ) -> WarmTransportReceipt {
        self.claim = Some(ParkedClaim {
            token: WarmTransportToken {
                engine_incarnation: incarnation.clone(),
                topology_fence,
            },
            stream_epoch,
            park_frame,
        });
        WarmTransportReceipt {
            engine_incarnation: incarnation,
            topology_fence,
            sample_rate: applied.sample_rate,
        }
    }

    pub(crate) fn accepts_clock(&self, stream_epoch: Option<u64>) -> bool {
        self.claim
            .as_ref()
            .is_some_and(|claim| claim.stream_epoch == stream_epoch)
    }

    pub(crate) fn accepts_frame(&self, frame: u64) -> bool {
        self.claim
            .as_ref()
            .is_some_and(|claim| claim.park_frame == frame)
    }

    pub(crate) fn accepts(&self, receipt: &WarmTransportToken, incarnation: Option<&str>) -> bool {
        self.claim
            .as_ref()
            .is_some_and(|claim| &claim.token == receipt)
            && Some(receipt.engine_incarnation.as_str()) == incarnation
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn maps() -> TransportMapsPayload {
        serde_json::from_value(serde_json::json!({
            "tempo": [{ "startSeconds": 0, "beatsPerMinute": 120 }],
            "timeSignature": [{ "startSeconds": 0, "numerator": 4, "denominator": 4 }],
            "loopRegion": { "enabled": false, "startSeconds": 0, "endSeconds": 4 }
        }))
        .unwrap()
    }

    fn applied() -> TransportMapsApplied {
        TransportMapsApplied {
            sample_rate: 48_000.0,
            tempo_segments: 1,
            time_signature_segments: 1,
            loop_enabled: false,
            admitted_batch: 3,
        }
    }

    #[test]
    fn warm_stopped_claim_requires_the_callback_and_exact_maps() {
        let mut reuse = TransportReuse::default();
        reuse.installed(maps(), 48_000.0, Some("engine".into()), applied());
        let candidate = |maps: &TransportMapsPayload, playing, applied, sent| {
            reuse.candidate(maps, 48_000.0, Some("engine"), playing, applied, sent)
        };
        assert!(candidate(&maps(), false, 5, 5).is_some());
        assert!(candidate(&maps(), true, 5, 5).is_none());
        assert!(candidate(&maps(), false, 4, 5).is_none());
        let mut changed = maps();
        changed.tempo[0].beats_per_minute = 100.0;
        assert!(candidate(&changed, false, 5, 5).is_none());
        assert!(reuse
            .candidate(&maps(), 44_100.0, Some("engine"), false, 5, 5)
            .is_none());
        assert!(reuse
            .candidate(&maps(), 48_000.0, Some("other"), false, 5, 5)
            .is_none());
    }

    #[test]
    fn warm_candidate_requires_the_rendered_map_fence() {
        use crate::block_on_test;
        use crate::commands::engine_transport::set_transport_maps;
        use crate::state::AppState;

        let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let state = AppState::default();
        *state.engine.lock().unwrap() = Some(engine);

        let maps = maps();
        let applied = block_on_test(set_transport_maps(maps.clone(), &state)).unwrap();
        let candidate = || {
            let registry = state.graph.lock().unwrap();
            let mut engine = state.engine.lock().unwrap();
            let engine = engine.as_mut().unwrap();
            let position = engine.transport_position_snapshot();
            registry.transport_reuse.candidate(
                &maps,
                f64::from(engine.sample_rate()),
                registry.engine_incarnation().as_deref(),
                position.playing,
                position.batches_applied,
                registry.fenced_batches(),
            )
        };

        assert!(candidate().is_none());
        driver.render(128).unwrap();
        assert_eq!(candidate(), Some(applied));

        block_on_test(set_transport_maps(maps.clone(), &state)).unwrap();
        assert!(candidate().is_none());
        driver.render(128).unwrap();
        assert!(candidate().is_some());
    }

    #[test]
    fn warm_topology_receipt_is_single_use_and_rejects_a_queued_map() {
        use crate::block_on_test;
        use crate::commands::crumbs::CrumbsState;
        use crate::commands::engine_transport::set_transport_maps;
        use crate::commands::graph::apply_graph_commands;
        use crate::commands::timeline_sample_lifecycle::timeline_sample_lifecycle;
        use crate::state::AppState;
        use serde_json::{json, Value};

        let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let state = AppState::default();
        let crumbs = CrumbsState::default();
        *state.engine.lock().unwrap() = Some(engine);

        let opened =
            block_on_test(timeline_sample_lifecycle(json!({"action": "open"}), &state)).unwrap();
        let prepared = block_on_test(timeline_sample_lifecycle(
            json!({"action": "prepare", "owner": opened["owner"], "materials": []}),
            &state,
        ))
        .unwrap();
        let lease = prepared["lease"].as_str().expect("prepared material lease");
        let apply =
            |batch: Value| block_on_test(apply_graph_commands(batch, &state, &crumbs)).unwrap();
        let parked = json!({
            "schemaVersion": 1, "timelineLease": lease, "replaceTopology": true,
            "commands": [{ "kind": "set-transport", "playing": false, "positionSeconds": 4, "locate": true }]
        });
        assert_eq!(apply(parked)["application"], "applied");
        let maps = maps();
        block_on_test(set_transport_maps(maps.clone(), &state)).unwrap();
        driver.render(128).unwrap();
        let map_wire = json!({
            "tempo": [{ "startSeconds": 0, "beatsPerMinute": 120 }],
            "timeSignature": [{ "startSeconds": 0, "numerator": 4, "denominator": 4 }],
            "loopRegion": { "enabled": false, "startSeconds": 0, "endSeconds": 4 }
        });
        let claim = || {
            apply(json!({
                "schemaVersion": 1, "timelineLease": lease, "replaceTopology": true,
                "warmTransport": { "kind": "claim", "maps": map_wire },
                "commands": [
                    { "kind": "set-monitor-shadow", "shadowed": false },
                    { "kind": "set-transport", "playing": false, "positionSeconds": 4, "locate": true }
                ]
            }))
        };
        let token = |result: &Value| {
            assert_eq!(result["application"], "applied", "{result}");
            let receipt = &result["warmTransportReceipt"];
            assert!(receipt.is_object(), "{result}");
            json!({ "engineIncarnation": receipt["engineIncarnation"], "topologyFence": receipt["topologyFence"] })
        };
        let roll = |receipt: Value| {
            apply(json!({
                "schemaVersion": 1, "timelineLease": lease,
                "warmTransport": { "kind": "consume", "receipt": receipt },
                "commands": [{ "kind": "set-transport", "playing": true, "positionSeconds": 4, "locate": false }]
            }))
        };

        let first = token(&claim());
        driver.render(128).unwrap();
        let changed = apply(json!({
            "schemaVersion": 1, "timelineLease": lease,
            "commands": [{ "kind": "set-transport-maps", "maps": map_wire }]
        }));
        assert_eq!(changed["application"], "applied", "{changed}");
        let assert_stale = |result: Value, before: u64| {
            assert_eq!(result["acceptance"], "rejected", "{result}");
            assert_eq!(result["application"], "not-applied", "{result}");
            assert_eq!(
                result["reason"], "Warm transport receipt is stale",
                "{result}"
            );
            assert_eq!(state.graph.lock().unwrap().fenced_batches(), before);
        };
        let playing = || {
            state
                .engine
                .lock()
                .unwrap()
                .as_mut()
                .unwrap()
                .transport_position_snapshot()
                .playing
        };
        let before_stale = state.graph.lock().unwrap().fenced_batches();
        assert_stale(roll(first), before_stale);
        driver.render(128).unwrap();
        assert!(!playing());

        let structural = token(&claim());
        driver.render(128).unwrap();
        let changed = apply(json!({
            "schemaVersion": 1, "timelineLease": lease,
            "commands": [{
                "kind": "create-bus-strip", "busId": "return", "name": "Return",
                "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
                "devices": [], "honorMuted": true, "contributesAudio": false
            }]
        }));
        assert_eq!(changed["application"], "applied", "{changed}");
        let before_structural = state.graph.lock().unwrap().fenced_batches();
        assert_stale(roll(structural), before_structural);
        driver.render(128).unwrap();
        assert!(!playing());

        let second = token(&claim());
        let before_mixed = state.graph.lock().unwrap().fenced_batches();
        let mixed = apply(json!({
            "schemaVersion": 1, "timelineLease": lease,
            "warmTransport": { "kind": "consume", "receipt": second },
            "commands": [
                { "kind": "set-transport", "playing": true, "positionSeconds": 4, "locate": false },
                { "kind": "set-monitor-shadow", "shadowed": true }
            ]
        }));
        assert_stale(mixed, before_mixed);
        assert!(!playing());
        let before_wrong_frame = state.graph.lock().unwrap().fenced_batches();
        let wrong_frame = apply(json!({
            "schemaVersion": 1, "timelineLease": lease,
            "warmTransport": { "kind": "consume", "receipt": second },
            "commands": [{ "kind": "set-transport", "playing": true, "positionSeconds": 4.001, "locate": false }]
        }));
        assert_stale(wrong_frame, before_wrong_frame);
        assert!(!playing());
        let scalar = apply(json!({
            "schemaVersion": 1, "timelineLease": lease,
            "commands": [{ "kind": "set-master-gain", "gain": 1.0 }]
        }));
        assert_eq!(scalar["application"], "applied", "{scalar}");
        driver.render(128).unwrap();
        let before_roll = state.graph.lock().unwrap().fenced_batches();
        let same_frame = apply(json!({
            "schemaVersion": 1, "timelineLease": lease,
            "warmTransport": { "kind": "consume", "receipt": second },
            "commands": [{ "kind": "set-transport", "playing": true, "positionSeconds": 4.000001, "locate": false }]
        }));
        assert_eq!(same_frame["application"], "applied", "{same_frame}");
        let before_duplicate = state.graph.lock().unwrap().fenced_batches();
        assert_eq!(before_duplicate, before_roll + 1);
        assert!(!playing());
        assert_stale(roll(second), before_duplicate);
        assert!(!playing());
        driver.render(128).unwrap();
        assert!(playing());
    }

    #[test]
    fn warm_receipt_uses_the_new_topology_fence_and_is_invalidated_by_a_writer() {
        let mut reuse = TransportReuse::default();
        reuse.installed(maps(), 48_000.0, Some("engine".into()), applied());
        let receipt = reuse.grant("engine".into(), 8, applied(), Some(2), 192000);
        assert_eq!(receipt.topology_fence, 8);
        assert_eq!(receipt.sample_rate, 48_000.0);
        let token = WarmTransportToken {
            engine_incarnation: "engine".into(),
            topology_fence: 8,
        };
        assert!(reuse.accepts(&token, Some("engine")));
        assert!(reuse.accepts_clock(Some(2)));
        assert!(!reuse.accepts_clock(Some(3)));
        assert!(!reuse.accepts_clock(None));
        reuse.invalidate();
        assert!(!reuse.accepts(&token, Some("engine")));
        reuse.grant("engine".into(), 9, applied(), None, 192000);
        assert!(!reuse.accepts(&token, Some("engine")));
        reuse.installed(maps(), 48_000.0, Some("engine".into()), applied());
        assert!(!reuse.accepts(&token, Some("engine")));
    }
}
