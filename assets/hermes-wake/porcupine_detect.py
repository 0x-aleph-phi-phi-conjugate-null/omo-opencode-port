# Hermes-parity wake-word detector: Picovoice Porcupine (MIT, Nous Research
# Hermes Agent speech/wake_word/engines.py behavior). Requires
# PICOVOICE_ACCESS_KEY in env (named refusal otherwise, handled TS-side).
# Reads a 16kHz mono PCM16 WAV, prints "true" if "hey jarvis" fires.
import os
import sys
import wave

def main() -> None:
    path = sys.argv[1]
    access_key = os.environ.get("PICOVOICE_ACCESS_KEY", "")
    if not access_key:
        print("false")
        return
    import pvporcupine
    porcupine = pvporcupine.create(
        access_key=access_key,
        keyword_paths=[pvporcupine.KEYWORD_PATHS["hey jarvis"]],
        sensitivities=[0.5],
    )
    try:
        with wave.open(path, "rb") as wf:
            frames = wf.readframes(wf.getnframes())
            width = wf.getsampwidth()
        if width != 2:
            print("false")
            return
        import numpy as np
        audio = np.frombuffer(frames, dtype=np.int16)
        frame_len = porcupine.frame_length
        detected = False
        for i in range(0, len(audio) - frame_len + 1, frame_len):
            if porcupine.process(audio[i:i + frame_len]) >= 0:
                detected = True
                break
        print("true" if detected else "false")
    finally:
        porcupine.delete()

if __name__ == "__main__":
    main()
