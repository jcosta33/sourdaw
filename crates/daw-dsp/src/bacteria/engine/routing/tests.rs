use super::super::test_support::{
    impulse_centroid, noise_block, rms, ROUTING_PARALLEL, ROUTING_SERIAL, SAMPLE_RATE,
};
use super::super::*;

// ---- serial routing --------------------------------------------------

/// `Serial` shared an arm with `Parallel` and summed band slices exactly
/// like it, so the routing chip changed nothing — on the mode the shipped
/// patch selects by default.
///
/// Probed where chaining is the whole difference: band 0 clips hard and
/// band 1 low-passes. Summed, the filter never sees the clipper's
/// harmonics because they are in another band's slice. Chained, it removes
/// them, and the two outputs cannot agree. A fresh engine must render the
/// same chain as the panel's Serial default without a routing write.
#[test]
fn default_routing_is_serial_and_explicit_parallel_remains_distinct() {
    const BLOCK: usize = 8_192;

    let render = |routing: Option<f32>| -> (Vec<f32>, Vec<f32>) {
        let mut engine = BacteriaEngine::new(SAMPLE_RATE);
        engine.set_param("bandCount", 2.0);
        engine.set_param("crossoverFreq1", 1_000.0);
        engine.set_param("mix", 1.0);

        engine.set_param("band0_distortionEnabled", 1.0);
        engine.set_param("band0_distortionMode", 1.0); // hard clip
        engine.set_param("band0_drive", 12.0);

        engine.set_param("band1_filterEnabled", 1.0);
        engine.set_param("band1_filterMode", 0.0); // low pass
        engine.set_param("band1_filterCutoff", 300.0);

        if let Some(routing) = routing {
            engine.set_param("globalRouting", routing);
        }

        let mut seed = 23u32;
        let mut left = noise_block(BLOCK, &mut seed);
        let mut right = noise_block(BLOCK, &mut seed);
        engine.process_block(&mut left, &mut right);
        (left, right)
    };

    let default = render(None);
    let serial = render(Some(ROUTING_SERIAL));
    let parallel = render(Some(ROUTING_PARALLEL));

    let tail = 2_048..BLOCK;
    let difference: Vec<f32> = serial.0[tail.clone()]
        .iter()
        .zip(parallel.0[tail.clone()].iter())
        .map(|(s, p)| s - p)
        .collect();

    let serial_rms = rms(&serial.0[tail.clone()]);
    assert!(
        serial_rms > 1.0e-3,
        "the serial reference is silent ({serial_rms}) — nothing to compare against"
    );
    let parallel_rms = rms(&parallel.0[tail]);
    assert!(
        parallel_rms > 1.0e-3,
        "the parallel reference is silent ({parallel_rms}) — nothing to compare against"
    );
    let difference_rms = rms(&difference);
    assert!(
        difference_rms > 0.25 * parallel_rms,
        "serial and parallel routing produced the same audio \
         (difference {difference_rms:.5} against {parallel_rms:.5}) — the bands are \
         still being summed rather than chained"
    );
    assert!(
        default == serial,
        "a new engine without a routing write must render exactly like explicit Serial on both channels"
    );
    assert!(
        default != parallel,
        "the default still renders like explicit Parallel instead of the panel's Serial default"
    );
}

/// A chain's delays add where a sum's do not, so the number handed to host
/// PDC has to follow the routing. Reported as the longest band under a
/// sum, it would undercut a serial cascade by every band after the first.
#[test]
fn serial_routing_reports_the_whole_chains_delay() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("bandCount", 2.0);
    engine.set_param("distortionEnabled", 1.0);
    engine.set_param("oversampling", 8.0);

    engine.set_param("globalRouting", ROUTING_PARALLEL);
    let summed = engine.latency_samples();
    assert_eq!(summed, 11, "two 8x bands summed present one band's delay");

    engine.set_param("globalRouting", ROUTING_SERIAL);
    assert_eq!(
        engine.latency_samples(),
        23,
        "chained, the two 8x bands present 2 × 11.375 samples"
    );
}

/// Soloing or muting a link in a chain bypasses it; it does not cut the
/// chain. The signal still has to reach the bands after it, and it still
/// has to carry the skipped band's alignment, or a monitoring gesture
/// would move the delay the host was told to expect.
#[test]
fn a_soloed_serial_chain_still_passes_signal_to_the_bands_after_it() {
    const BLOCK: usize = 4_096;

    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("bandCount", 3.0);
    engine.set_param("mix", 1.0);
    engine.set_param("globalRouting", ROUTING_SERIAL);
    // Solo the *first* link: bands 1 and 2 are bypassed, and a chain that
    // cut at a bypass would emit nothing at all.
    engine.set_param("band0_solo", 1.0);

    let mut seed = 61u32;
    let mut left = noise_block(BLOCK, &mut seed);
    let mut right = noise_block(BLOCK, &mut seed);
    let input_rms = rms(&left[1_024..]);
    engine.process_block(&mut left, &mut right);

    let output_rms = rms(&left[1_024..]);
    assert!(
        output_rms > 0.5 * input_rms,
        "soloing the first link of a serial chain silenced the device \
         ({output_rms:.5} out of {input_rms:.5})"
    );
}

/// The chain has to *deliver* what it reports, not merely add its targets
/// up correctly.
///
/// Each band's compensation is programmed as a whole-sample deficit while
/// the report was derived a second time from the float targets, so the two
/// only agreed while nothing rounded. Six 2x-class links round up by half a
/// sample each: this chain delivers 52 against a float sum of 50.375, and
/// the host was told 50 — under-reported, with the dry tap set from the
/// same wrong figure and combing against the wet path two samples ahead of
/// it.
///
/// The bands carry unequal factors so the divergence cannot be an artefact
/// of one factor's rounding, and `distortionEnabled` stays off so nothing
/// but the alignment rings is in the path — the delay is then whole-sample
/// and the centroid is exact rather than approximate.
#[test]
fn a_serial_chain_delivers_the_delay_it_reports() {
    const IMPULSE: f32 = 0.01;
    const BLOCK: usize = 512;

    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("bandCount", 6.0);
    engine.set_param("globalRouting", ROUTING_SERIAL);
    engine.set_param("drive", 0.0);
    for (index, factor) in [2.0_f32, 2.0, 2.0, 4.0, 4.0, 8.0].iter().enumerate() {
        engine.set_param(&format!("band{index}_oversampling"), *factor);
    }

    let reported = engine.latency_samples();
    assert_eq!(
        reported, 52,
        "three 2x, two 4x and one 8x link deliver 3x7 + 2x10 + 11 samples"
    );

    let mut left = vec![0.0_f32; BLOCK];
    left[0] = IMPULSE;
    let mut right = left.clone();
    engine.process_block(&mut left, &mut right);

    let centroid = impulse_centroid(&left);
    assert!(
        (centroid - reported as f32).abs() < 0.55,
        "the chain reports {reported} samples and delivers a centroid of \
         {centroid:.3} — the report is derived from the float targets \
         rather than from the delays actually programmed"
    );
}

/// Muting a link must not shorten the chain.
///
/// A bypassed link runs none of its stages, so the alignment ring is the
/// only thing left to carry its share of the delay and has to be programmed
/// to the whole target rather than to a deficit against stages that are not
/// running. Programmed as a deficit, muting band 0 here dropped 2048
/// samples — 43 ms — out of the path while `latency_samples` went on
/// reporting them: host compensation wrong in the direction this file calls
/// unsafe, and a flam against the dry tap at any mix below 1.
///
/// The spectral window is what makes the gap visible: it is the one stage
/// whose delay is engaged independently of `distortionEnabled`, so a muted
/// band holding one has a real deficit to get wrong. With the band muted
/// its transform is out of the path entirely, so what is left is a clean
/// whole-sample ring and the centroid is exact.
#[test]
fn muting_a_link_does_not_shorten_the_serial_chain() {
    const IMPULSE: f32 = 0.01;
    const BLOCK: usize = 8_192;

    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("bandCount", 2.0);
    engine.set_param("globalRouting", ROUTING_SERIAL);
    engine.set_param("band0_spectralEnabled", 1.0);
    engine.set_param("band0_mute", 1.0);

    let reported = engine.latency_samples();
    assert_eq!(
        reported, 2_048,
        "the muted link still owes the chain its spectral window"
    );

    let mut left = vec![0.0_f32; BLOCK];
    left[0] = IMPULSE;
    let mut right = left.clone();
    engine.process_block(&mut left, &mut right);

    let centroid = impulse_centroid(&left);
    assert!(
        (centroid - reported as f32).abs() < 0.55,
        "muting the spectral link left the chain reporting {reported} \
         samples while delivering a centroid of {centroid:.3} — the \
         bypassed band was padded to its deficit instead of its target"
    );
}
