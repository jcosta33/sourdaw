//! Shared fader gesture law, observed through the mapped native command and PCM.

use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{batch, map_unbound_batch, sample_pool, strip_state};
use crate::commands::offline_plugins::InFlightRender;
use serde_json::json;
use serde_json::Value;

#[test]
fn fader_parity_maps_gestures_to_stereo_pcm_at_each_rate() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fader_parity.json"
    ))
    .unwrap();
    let time_constant = fixture["timeConstantSeconds"].as_f64().unwrap();
    for rate in fixture["rates"].as_array().unwrap() {
        let rate = rate.as_u64().unwrap() as usize;
        for (name, case) in fixture["cases"].as_object().unwrap() {
            let input = case["input"].as_f64().unwrap();
            let target = case["target"].as_f64().unwrap();
            let commands = batch(json!([
                { "kind": "create-track-strip", "trackId": "t", "name": "T",
                  "state": strip_state(1.0), "devices": [], "honorMuted": true, "contributesAudio": true },
                { "kind": "schedule-clip", "playback": { "trackId": "t",
                  "source": { "sourceId": "source-a" }, "startTime": 0, "sourceOffsetSeconds": 0,
                  "durationSeconds": 0.1, "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } },
                { "kind": "set-master-gain", "gain": input }
            ]));
            let mapped = map_unbound_batch(
                &commands,
                &mut GraphRegistry::default(),
                &sample_pool(),
                rate as f32,
            )
            .expect("legal fader gesture maps");
            let (left, right) = render_offline_ops(
                mapped.ops,
                (2.0 * time_constant * rate as f64).round() as usize + 1,
                OfflineRenderHead::EngineFrameZero,
                rate as f32,
                None,
                None,
                &InFlightRender::uncancellable(),
            )
            .expect("mapped live command renders through the scheduler");
            for (point, decay) in fixture["decay"].as_array().unwrap().iter().enumerate() {
                let frame = (point as f64 * time_constant * rate as f64).round() as usize;
                let expected = 0.5 * (target + (1.0 - target) * decay.as_f64().unwrap());
                for channel in [&left, &right] {
                    assert!(
                        (f64::from(channel[frame]) - expected).abs() < 0.0005,
                        "{} at {rate} Hz frame {frame}: {} expected {expected}",
                        name,
                        channel[frame]
                    );
                }
            }
        }
    }
}
