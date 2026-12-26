import("stdfaust.lib");
cs = library("sourdaw-current-sound.lib");
freq = hslider("freq", 440, 20, 10000, 0.1);
gain = hslider("gain", 0.5, 0, 1, 0.01);
gate = button("gate");
brightness = hslider("brightness", 0.5, 0, 1, 0.01);
body_decay = hslider("body_decay", 1.5, 0.1, 5, 0.01);
bell_decay = hslider("bell_decay", 0.15, 0.01, 1, 0.01);
modIdx = (0.5 + brightness * 3.0) * gain;
bodyEnv = en.adsr(0.001, body_decay, 0.15, 0.3, gate);
bellEnv = en.adsr(0.001, bell_decay, 0.0, 0.1, gate);
// Phase modulation keeps the voice zero-mean; 0.45 leaves headroom for the summed chord.
bodyMod = cs.osc(freq) * modIdx;
body = cs.oscp(freq, bodyMod) * bodyEnv * 0.7;
// Bell phase index is modIdx/28, one twenty-eighth of the body's.
bellMod = cs.osc(freq * 14) * modIdx / 28;
bell = cs.oscp(freq * 14, bellMod) * bellEnv * 0.3;
process = (body + bell) * gain * 0.45 <: _, _;
