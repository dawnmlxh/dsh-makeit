"""faster-whisper 本地转写子进程：stdout 输出一行 JSON。"""
import json
import os
import sys


def out(payload, code=0):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.stdout.flush()
    sys.exit(code)


def main():
    audio_path = sys.argv[1]
    model_dir = sys.argv[2]
    language = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None
    if not os.path.isfile(audio_path) or os.path.getsize(audio_path) == 0:
        out({"ok": False, "code": "empty_audio", "error": "音频文件为空（0 字节），无法进行语音识别"})
    try:
        from faster_whisper import WhisperModel
    except Exception as exc:
        out({"ok": False, "code": "engine_missing", "error": f"当前 Python 环境缺少 faster-whisper：{exc}"})
    try:
        device = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else "cpu"
        model = None
        last_err = None
        attempts = [(device, "float16")] if device == "cuda" else [("cpu", "int8")]
        if device == "cuda":
            attempts.append(("cpu", "int8"))
        for dev, ctype in attempts:
            try:
                model = WhisperModel(model_dir, device=dev, compute_type=ctype)
                break
            except Exception as load_exc:
                last_err = load_exc
        if model is None:
            raise last_err or RuntimeError("模型加载失败")
        segments, info = model.transcribe(
            audio_path,
            language=None if language in (None, "auto", "") else language,
            vad_filter=True,
            beam_size=5,
            condition_on_previous_text=False,
        )
        parts = [seg.text.strip() for seg in segments if seg.text and seg.text.strip()]
        text = "".join(parts).strip()
        duration = float(getattr(info, "duration", 0) or 0)
        if not text:
            out({"ok": False, "code": "empty_result", "error": "未识别到有效语音内容（音频可能为静音、纯噪声或无人声）", "duration": duration})
        out({"ok": True, "text": text, "duration": duration, "language": getattr(info, "language", language or "auto")})
    except Exception as exc:
        out({"ok": False, "code": "transcribe_failed", "error": f"本地语音识别失败：{exc}"})


if __name__ == "__main__":
    main()
