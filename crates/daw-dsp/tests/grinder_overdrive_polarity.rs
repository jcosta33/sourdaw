use daw_dsp::grinder::pedals::OverdrivePedal;

fn pedal(rate: f32, settled: bool) -> OverdrivePedal {
    let mut pedal = OverdrivePedal::new(rate);
    for (key, value) in [
        ("drive", 2.2),
        ("tone", 4.6),
        ("level", 5.6),
        ("enabled", 1.0),
    ] {
        pedal.set_param(key, value);
    }
    if settled {
        for _ in 0..rate as usize / 5 {
            pedal.process_sample(0.0);
        }
    }
    pedal
}

#[test]
fn overdrive_near_zero_is_continuous_and_driven_inputs_remain_active() {
    for rate in [44_100.0, 48_000.0, 96_000.0] {
        for settled in [false, true] {
            let inputs = [
                -1.0_f32, -0.1, -1.0e-7, -1.0e-11, 0.0, 1.0e-11, 1.0e-7, 0.1, 1.0,
            ];
            let outputs: Vec<_> = inputs
                .into_iter()
                .map(|input| pedal(rate, settled).process_sample(input))
                .collect();
            assert!(outputs.iter().all(|x| x.is_finite()));
            assert_eq!(outputs[4], 0.0, "{rate} settled={settled}");
            assert!(
                outputs[3] < 0.0 && outputs[5] > 0.0,
                "{rate} settled={settled} {outputs:?}"
            );
            assert!(
                outputs[2] < outputs[3] && outputs[5] < outputs[6],
                "{rate} settled={settled} {outputs:?}"
            );
            assert!(
                (outputs[6] - outputs[2]).abs() < 1.0e-5,
                "{rate} settled={settled} {outputs:?}"
            );
            assert!(outputs[0] < outputs[1] && outputs[1] < outputs[2]);
            assert!(outputs[8] > outputs[7] && outputs[7] > outputs[6]);
            println!("rate={rate} settled={settled} outputs={outputs:?}");
        }
        let drive = 0.22_f32;
        let hp = 2.0 * std::f32::consts::PI * (95.0 + drive * 220.0) / rate;
        let edge_input = -0.0005 * 1.02 / ((1.0 - hp) * (1.0 + drive * 4.4));
        let h = 1.0e-7;
        let below = pedal(rate, false).process_sample(edge_input - h);
        let at = pedal(rate, false).process_sample(edge_input);
        let above = pedal(rate, false).process_sample(edge_input + h);
        assert!(below.is_finite() && at.is_finite() && above.is_finite());
        assert!(
            below < at && at < above,
            "{rate} edge [{below}, {at}, {above}]"
        );
        assert!(
            (above - below).abs() < 2.0e-4,
            "{rate} edge [{below}, {at}, {above}]"
        );
        println!("rate={rate} edge_input={edge_input} below={below} at={at} above={above}");
    }
}
