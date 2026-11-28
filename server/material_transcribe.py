"""Recognize speech from a bounded 16 kHz mono PCM file."""
import json
from pathlib import Path
import sys
import wave

import numpy as np
import sherpa_onnx

RATE = 16000
MAX_FRAMES = 30 * 60 * RATE


def recognize(source, models):
    speech = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(models / "model.int8.onnx"), tokens=str(models / "tokens.txt"),
        language="auto", use_itn=True, num_threads=1,
    )
    config = sherpa_onnx.VadModelConfig()
    config.sample_rate = RATE
    config.num_threads = 1
    config.silero_vad.model = str(models / "silero_vad.onnx")
    config.silero_vad.min_silence_duration = 0.35
    config.silero_vad.max_speech_duration = 15
    vad = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=30)
    segments = []

    def collect():
        while not vad.empty():
            segment = vad.front
            stream = speech.create_stream()
            stream.accept_waveform(RATE, segment.samples)
            speech.decode_stream(stream)
            text = " ".join(stream.result.text.split()).strip()
            if text:
                segments.append([int(segment.start * 1000 / RATE), text])
            vad.pop()

    with wave.open(source, "rb") as audio:
        if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (RATE, 1, 2):
            raise ValueError("expected 16 kHz mono 16-bit PCM")
        remaining = min(audio.getnframes(), MAX_FRAMES)
        truncated = audio.getnframes() > MAX_FRAMES
        while remaining:
            count = min(remaining, config.silero_vad.window_size * 16)
            frames = audio.readframes(count)
            if not frames:
                break
            vad.accept_waveform(np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768)
            remaining -= len(frames) // 2
            collect()
        vad.flush()
        collect()
    return {"segments": segments, "truncated": truncated}


if __name__ == "__main__":
    print(json.dumps(recognize(sys.argv[1], Path(sys.argv[2])), ensure_ascii=False))
