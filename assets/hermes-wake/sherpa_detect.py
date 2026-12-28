# Hermes-parity wake-word detector: sherpa-onnx KeywordSpotter (MIT, Nous
# Research Hermes Agent speech/wake_word/engines.py behavior). Downloads the
# gigaspeech zipformer KWS model on first use into a cache dir, runs offline
# keyword spotting on a 16kHz mono WAV, prints "true" if any keyword fires.
import os
import sys
import tarfile
import urllib.request
import wave

MODEL_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2"
MODEL_DIRNAME = "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"

def ensure_model() -> str:
    cache = os.environ.get("HERMES_SHERPA_KWS_DIR") or os.path.join(os.path.expanduser("~"), ".cache", "hermes-wake")
    root = os.path.join(cache, MODEL_DIRNAME)
    if os.path.exists(os.path.join(root, "tokens.txt")):
        return root
    os.makedirs(cache, exist_ok=True)
    archive = os.path.join(cache, MODEL_DIRNAME + ".tar.bz2")
    if not os.path.exists(archive):
        urllib.request.urlretrieve(MODEL_URL, archive)
    with tarfile.open(archive) as tf:
        tf.extractall(cache)
    return root

def main() -> None:
    path = sys.argv[1]
    root = ensure_model()
    import numpy as np
    import sherpa_onnx
    spotter = sherpa_onnx.KeywordSpotter(
        tokens=os.path.join(root, "tokens.txt"),
        encoder=os.path.join(root, "encoder-epoch-12-avg-2-chunk-16-left-64.onnx"),
        decoder=os.path.join(root, "decoder-epoch-12-avg-2-chunk-16-left-64.onnx"),
        joiner=os.path.join(root, "joiner-epoch-12-avg-2-chunk-16-left-64.onnx"),
        keywords_file=os.path.join(root, "keywords.txt"),
        num_threads=1,
        sample_rate=16000,
        keywords_threshold=0.25,
    )
    with wave.open(path, "rb") as wf:
        frames = wf.readframes(wf.getnframes())
        rate = wf.getframerate()
        width = wf.getsampwidth()
    if width != 2:
        print("false")
        return
    samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    stream = spotter.create_stream()
    stream.accept_waveform(rate, samples)
    spotter.decode_stream(stream)
    result = spotter.get_result(stream)
    keyword = getattr(result, "keyword", "") or ""
    print("true" if keyword.strip() else "false")

if __name__ == "__main__":
    main()
