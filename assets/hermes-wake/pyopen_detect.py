# Hermes-parity wake-word detector (MIT, Nous Research Hermes Agent).
# Reads a 16kHz mono PCM16 WAV path from argv[1], prints "true" if the
# bundled openWakeWord "hey_jarvis" model fires, else "false".
import sys

def main() -> None:
    path = sys.argv[1]
    from openwakeword.model import Model
    try:
        model = Model(wakeword_models=["hey_jarvis"], inference_framework="onnx")
    except Exception:
        from openwakeword.utils import download_models
        download_models()
        model = Model(wakeword_models=["hey_jarvis"], inference_framework="onnx")
    import wave
    with wave.open(path, "rb") as wf:
        frames = wf.readframes(wf.getnframes())
        width = wf.getsampwidth()
    if width != 2:
        print("false")
        return
    import numpy as np
    audio = np.frombuffer(frames, dtype=np.int16)
    prediction = model.predict(audio)
    score = float(prediction.get("hey_jarvis", 0.0))
    print("true" if score > 0.5 else "false")

if __name__ == "__main__":
    main()
