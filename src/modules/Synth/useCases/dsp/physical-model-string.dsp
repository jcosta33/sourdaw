import("stdfaust.lib");
cs = library("sourdaw-current-sound.lib");
freq = hslider("freq", 440, 20, 12000, 0.01);
gain = hslider("gain", 0.5, 0, 1, 0.01);
gate = button("gate");
damping = hslider("damping", 0.5, 0, 1, 0.01);
excitation = hslider("excitation", 0.8, 0, 1, 0.01);
body = hslider("body", 0.5, 0, 1, 0.01);
safe_freq = min(ma.SR * 0.45, max(20.0, freq));
// Excitation burst: filtered noise, capped within one period so high notes do not pile up
burst_atk = min(0.0001, 0.25 / safe_freq);
burst_len = min(0.003, 0.75 / safe_freq);
burst = no.noise * excitation * en.ar(burst_atk, burst_len, gate);
// Body lowpass with exact bilinear phase-delay compensation
lp_fc = min(ma.SR * 0.45, safe_freq * (8.0 + body * 24.0));
lp_delay = atan(tan(ma.PI * safe_freq / ma.SR) / tan(ma.PI * lp_fc / ma.SR)) / (2.0 * ma.PI * safe_freq / ma.SR);
// Subtract Faust's implicit 1-sample feedback delay and filter phase delay; clamp to fdelay3a minimum (2.5).
delay_samples = max(2.5, ma.SR / safe_freq - 1.0 - lp_delay);
// Per-second T60 loss (0.3 s at damping=1, 2.4 s at damping=0.5, 19.2 s at damping=0)
t60 = 0.3 * pow(64.0, 1.0 - damping);
damp_coeff = pow(0.001, 1.0 / (t60 * safe_freq));
// 3rd-order Thiran allpass preserves unit magnitude across the spectrum.
ks_loop = + ~ (de.fdelay3a(8192, delay_samples) : cs.lowpass(1, lp_fc) : *(damp_coeff));
// DC-block outside the loop so random burst offset neither lingers nor biases the soft-limiter.
process = burst : ks_loop : fi.dcblockerat(10) : *(gain) : *(1.0 / 0.98) : ma.tanh : *(0.98) <: _, _;
