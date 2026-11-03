#!/usr/bin/env python3
"""
Generate original background music for the stream: calm piano-and-pad
pieces, synthesised from scratch with numpy so no track can draw a Content
ID claim. Each track is seeded, so the same seed always renders the same
piece.

    python3 generate-music.py OUT_DIR [--tracks 10] [--minutes 3.5] [--seed 1]

Writes OUT_DIR/cobblebob-NN.ogg (needs ffmpeg). The stream picks tracks up
from ~/.local/share/cobblebob-stream/music/ on its next start.
"""
import argparse
import os
import subprocess
import sys

import numpy as np

RATE = 44100

# Scale degrees (semitones from the tonic) and gentle progressions over them.
MAJOR = [0, 2, 4, 5, 7, 9, 11]
LYDIAN = [0, 2, 4, 6, 7, 9, 11]
DORIAN = [0, 2, 3, 5, 7, 9, 10]
MODES = {"major": MAJOR, "lydian": LYDIAN, "dorian": DORIAN}
# Chords as scale-degree roots (0-based); each chord stacks thirds in the mode.
PROGRESSIONS = {
    "major": [[0, 5, 3, 4], [0, 3, 5, 4], [5, 3, 0, 4], [0, 2, 3, 3], [3, 4, 2, 5]],
    "lydian": [[0, 1, 0, 1], [0, 1, 5, 4], [0, 4, 1, 0]],
    "dorian": [[0, 3, 0, 3], [0, 6, 3, 0], [0, 4, 6, 3]],
}


def midi_hz(note):
    return 440.0 * 2 ** ((note - 69) / 12)


def chord_notes(tonic, scale, degree, size=4):
    notes = []
    for i in range(size):
        step = degree + 2 * i
        notes.append(tonic + scale[step % 7] + 12 * (step // 7))
    return notes


def piano(freq, seconds, velocity, rng):
    """A soft, slightly inharmonic struck-string tone with a felt-like attack."""
    n = int(seconds * RATE)
    t = np.arange(n) / RATE
    out = np.zeros(n)
    for k in range(1, 9):
        partial = freq * k * np.sqrt(1 + 0.0004 * k * k)
        if partial > RATE / 2.2:
            break
        decay = 0.9 + 1.6 * k  # upper partials die first
        amp = (1.0 / k ** 1.4) * np.exp(-t * decay / max(seconds, 0.4) * 2.2)
        out += amp * np.sin(2 * np.pi * partial * t + rng.uniform(0, 2 * np.pi))
    attack = np.minimum(1.0, t / 0.008)
    release = np.minimum(1.0, (seconds - t) / 0.25).clip(0, 1)
    return out * attack * release * velocity


def pad(freqs, seconds, rng):
    """Detuned soft voices with a slow swell, for the chord bed."""
    n = int(seconds * RATE)
    t = np.arange(n) / RATE
    out = np.zeros(n)
    for f in freqs:
        for detune in (-0.12, 0.0, 0.11):
            ff = f * 2 ** (detune / 12)
            phase = rng.uniform(0, 2 * np.pi)
            # Triangle-ish: fundamental plus a little third harmonic.
            out += np.sin(2 * np.pi * ff * t + phase) + 0.12 * np.sin(6 * np.pi * ff * t + phase)
    swell = np.minimum(1.0, t / (seconds * 0.35)) * np.minimum(1.0, (seconds - t) / (seconds * 0.4)).clip(0, 1)
    tremolo = 1 + 0.08 * np.sin(2 * np.pi * 0.21 * t)
    return out * swell * tremolo / (len(freqs) * 3)


def lowpass(signal, cutoff):
    spectrum = np.fft.rfft(signal)
    freqs = np.fft.rfftfreq(len(signal), 1 / RATE)
    spectrum *= 1 / np.sqrt(1 + (freqs / cutoff) ** 4)
    return np.fft.irfft(spectrum, len(signal))


def highpass(signal, cutoff):
    spectrum = np.fft.rfft(signal)
    freqs = np.fft.rfftfreq(len(signal), 1 / RATE)
    spectrum *= 1 / np.sqrt(1 + (cutoff / np.maximum(freqs, 1e-6)) ** 4)
    return np.fft.irfft(spectrum, len(signal))


def fft_convolve(signal, kernel):
    size = len(signal) + len(kernel) - 1
    n = 1 << (size - 1).bit_length()
    out = np.fft.irfft(np.fft.rfft(signal, n) * np.fft.rfft(kernel, n), n)
    return out[: len(signal)]


def reverb_ir(seconds, rng):
    n = int(seconds * RATE)
    t = np.arange(n) / RATE
    ir = rng.standard_normal(n) * np.exp(-t * 6.9 / seconds)
    ir = lowpass(ir, 5000)
    ir[: int(0.012 * RATE)] *= np.linspace(0, 1, int(0.012 * RATE))
    return ir / np.sqrt(np.sum(ir ** 2))


def add(buffer, start, sound):
    i = int(start * RATE)
    end = min(len(buffer), i + len(sound))
    if i < end:
        buffer[i:end] += sound[: end - i]


def compose(seed, minutes):
    rng = np.random.default_rng(seed)
    mode = rng.choice(list(MODES))
    scale = MODES[mode]
    tonic = 48 + int(rng.integers(0, 12))  # C3..B3
    progression = PROGRESSIONS[mode][int(rng.integers(len(PROGRESSIONS[mode])))]
    bpm = float(rng.uniform(58, 76))
    beat = 60 / bpm
    bar = 4 * beat
    total = minutes * 60
    bars = int(total / bar)

    piano_l = np.zeros(int((total + 8) * RATE))
    piano_r = np.zeros_like(piano_l)
    pads = np.zeros_like(piano_l)

    # A short melodic motif the piece keeps returning to, varied each time.
    motif = [int(x) for x in rng.integers(-2, 3, size=6)]
    melody_degree = 7 + int(rng.integers(0, 5))  # an octave above the tonic

    for b in range(bars):
        start = b * bar
        degree = progression[b % len(progression)]
        chord = chord_notes(tonic, scale, degree)
        # Quiet intro and outro bars: pad only.
        section = b / max(bars - 1, 1)
        intensity = min(1.0, section * 6, (1 - section) * 5)

        add(pads, start, pad([midi_hz(n) for n in chord[:3]], bar * 1.15, rng))
        # Bass note on the downbeat.
        add(piano_l, start, piano(midi_hz(chord[0] - 12), bar * 0.95, 0.16, rng))
        add(piano_r, start, piano(midi_hz(chord[0] - 12), bar * 0.95, 0.14, rng))

        if intensity < 0.25:
            continue
        # Broken-chord figure, sparse and a little loose in time.
        pattern = rng.choice([[0, 1, 2, 3], [0, 2, 1, 3], [0, 1, 2, 1], [0, 2, 3, 2]])
        steps = 8 if rng.random() < 0.5 else 4
        for s in range(steps):
            if rng.random() < 0.18:
                continue
            note = chord[pattern[s % 4]]
            when = start + s * (bar / steps) + rng.normal(0, 0.012)
            vel = 0.22 * intensity * rng.uniform(0.7, 1.0)
            tone = piano(midi_hz(note), beat * 2.2, vel, rng)
            pan = 0.35 + 0.3 * (pattern[s % 4] / 3)
            add(piano_l, when, tone * (1 - pan))
            add(piano_r, when, tone * pan)

        # Melody: motif fragments on chord tones, with rests.
        if intensity > 0.5 and rng.random() < 0.8:
            moves = motif if rng.random() < 0.6 else [int(x) for x in rng.integers(-2, 3, size=6)]
            slots = sorted(rng.choice(8, size=int(rng.integers(2, 5)), replace=False))
            for i, slot in enumerate(slots):
                melody_degree = int(np.clip(melody_degree + moves[i % len(moves)], 7, 16))
                note = tonic + scale[melody_degree % 7] + 12 * (melody_degree // 7)
                # Lean toward chord tones on strong beats.
                if slot % 2 == 0:
                    pc = [c % 12 for c in chord]
                    while note % 12 not in pc:
                        note -= 1
                when = start + slot * (bar / 8) + rng.normal(0, 0.01)
                vel = 0.55 * intensity * rng.uniform(0.75, 1.0)
                tone = piano(midi_hz(note), beat * 3, vel, rng)
                add(piano_l, when, tone * 0.45)
                add(piano_r, when, tone * 0.55)

    pads = lowpass(pads, 1800)
    ir_l, ir_r = reverb_ir(3.2, rng), reverb_ir(3.2, rng)
    wet = 0.32
    left = highpass(piano_l + pads * 0.45 + wet * fft_convolve(piano_l + pads * 0.3, ir_l), 70)
    right = highpass(piano_r + pads * 0.45 + wet * fft_convolve(piano_r + pads * 0.3, ir_r), 70)
    stereo = np.stack([left, right], axis=1)
    end = int((bars * bar + 5) * RATE)
    stereo = stereo[:end]
    fade = int(4 * RATE)
    stereo[-fade:] *= np.linspace(1, 0, fade)[:, None]
    stereo /= np.max(np.abs(stereo)) / 0.89
    return stereo, {"mode": str(mode), "tonic": tonic, "bpm": round(bpm, 1), "bars": bars}


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("out_dir")
    parser.add_argument("--tracks", type=int, default=10)
    parser.add_argument("--minutes", type=float, default=3.5)
    parser.add_argument("--seed", type=int, default=1)
    args = parser.parse_args()
    os.makedirs(args.out_dir, exist_ok=True)
    for i in range(args.tracks):
        seed = args.seed * 1000 + i
        audio, info = compose(seed, args.minutes)
        path = os.path.join(args.out_dir, f"cobblebob-{i + 1:02d}.ogg")
        pcm = (audio * 32767).astype("<i2").tobytes()
        subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-y", "-f", "s16le", "-ar", str(RATE), "-ac", "2", "-i", "-",
             "-c:a", "libvorbis", "-q:a", "5", "-metadata", f"title=CobbleBob {i + 1:02d}", path],
            input=pcm, check=True,
        )
        print(f"{path}: seed {seed}, {info}", file=sys.stderr)


if __name__ == "__main__":
    main()
