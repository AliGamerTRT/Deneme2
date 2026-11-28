#!/usr/bin/env python3
"""Create a restrained, original music bed and a few synchronized UI/glass tones.
The browser artifact also exposes the same kind of procedural bus for preview. These
stems are only used by the local MP4 renderer so the delivered file contains audio.
"""
import math
import struct
import sys
import wave

SR = 44100
DURATION = float(sys.argv[1]) if len(sys.argv) > 1 else 63.87
DURATION = max(1.0, DURATION)
N = int(math.ceil(DURATION * SR))
TAU = math.pi * 2


def smoothstep(a, b, x):
    if b <= a:
        return 1.0
    p = max(0.0, min(1.0, (x - a) / (b - a)))
    return p * p * (3.0 - 2.0 * p)


def midi(m):
    return 440.0 * (2.0 ** ((m - 69.0) / 12.0))


# A slow four-chord movement around D minor keeps the bed musical but unobtrusive.
chords = [
    [midi(50), midi(57), midi(62), midi(65)],  # Dm add9-ish
    [midi(46), midi(53), midi(57), midi(62)],  # Bb color
    [midi(48), midi(55), midi(60), midi(64)],  # C / open lift
    [midi(45), midi(52), midi(57), midi(62)],  # A suspended return
]
arp = [midi(74), midi(77), midi(81), midi(77), midi(72), midi(77), midi(81), midi(84)]

print(f"Generating {DURATION:.3f}s audio stems at {SR} Hz ({N:,} frames)")
music = bytearray()
sfx = bytearray()

# Meaningful optical moments, not one sound for every animation movement.
events = [
    (DURATION * .055, "sweep"),
    (DURATION * .145, "glint"),
    (DURATION * .315, "merge"),
    (DURATION * .505, "glint"),
    (DURATION * .695, "merge"),
    (DURATION * .875, "settle"),
]


def event_sample(t, kind, start):
    age = t - start
    if age < 0.0 or age > 0.62:
        return 0.0, 0.0
    # A smooth, glass-like envelope with a short attack and long tail.
    env = (1.0 - math.exp(-age * 55.0)) * math.exp(-age * 7.0)
    if kind == "sweep":
        f = 320.0 + 970.0 * min(1.0, age / .28)
        value = math.sin(TAU * f * age) * env * .20
        return value * .78, value * .42
    if kind == "merge":
        value = (math.sin(TAU * 392.0 * age) + .48 * math.sin(TAU * 587.33 * age)) * env * .11
        return value, value * .76
    if kind == "settle":
        value = (math.sin(TAU * 261.63 * age) + .32 * math.sin(TAU * 523.25 * age)) * env * .14
        return value * .82, value
    value = math.sin(TAU * 880.0 * age) * env * .12
    return value, value * .72


for i in range(N):
    t = i / SR
    # Gentle head/tail shaping avoids hard audio edges in the final mux.
    gate = smoothstep(0.0, 1.2, t) * (1.0 - smoothstep(max(0.0, DURATION - 2.0), DURATION, t))
    chord_index = min(3, int((t / max(1.0, DURATION)) * 4.0))
    chord = chords[chord_index]
    # Warm pad: two detuned partials and a very quiet fifth.
    pad_l = 0.0
    pad_r = 0.0
    for j, freq in enumerate(chord):
        level = .020 if j == 0 else .014
        wobble = 1.0 + .0025 * math.sin(TAU * (.035 + j * .009) * t)
        pad_l += math.sin(TAU * freq * wobble * t + j * .6) * level
        pad_r += math.sin(TAU * freq * (wobble + .0008) * t + j * .6 + .08) * level
    pad_l += math.sin(TAU * chord[0] * .5 * t) * .018
    pad_r += math.sin(TAU * chord[0] * .5 * t + .12) * .018

    # A soft pulse provides editorial momentum without becoming a click track.
    beat_pos = t % 1.0
    pulse_env = math.exp(-beat_pos * 8.0) * (.012 + .006 * math.sin(TAU * t / 16.0) ** 2)
    pulse = math.sin(TAU * (92.5 + 1.5 * math.sin(TAU * t / 12.0)) * t) * pulse_env

    # An airy pluck every two seconds, low enough to stay below speech.
    arp_pos = t % 2.0
    note_index = int((t / 2.0) % len(arp))
    arp_env = math.exp(-arp_pos * 3.8) * .018
    pluck = math.sin(TAU * arp[note_index] * arp_pos) * arp_env
    pluck += .24 * math.sin(TAU * arp[note_index] * 2.01 * arp_pos) * arp_env

    left = (pad_l + pulse + pluck) * gate
    right = (pad_r + pulse * .86 + pluck * .72) * gate
    music.extend(struct.pack('<hh', int(max(-1, min(1, left)) * 32767), int(max(-1, min(1, right)) * 32767)))

    sl = sr = 0.0
    for start, kind in events:
        l, r = event_sample(t, kind, start)
        sl += l
        sr += r
    # Keep effects intentionally sparse and below the narration.
    sfx.extend(struct.pack('<hh', int(max(-1, min(1, sl)) * 32767), int(max(-1, min(1, sr)) * 32767)))

with wave.open('out/music.wav', 'wb') as wf:
    wf.setnchannels(2)
    wf.setsampwidth(2)
    wf.setframerate(SR)
    wf.writeframes(music)
with wave.open('out/sfx.wav', 'wb') as wf:
    wf.setnchannels(2)
    wf.setsampwidth(2)
    wf.setframerate(SR)
    wf.writeframes(sfx)
print('Wrote out/music.wav and out/sfx.wav')
