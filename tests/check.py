"""Проверки программы — одной командой, без окна и без настроек автора.

Запуск из папки проекта::

    .venv\\Scripts\\python.exe tests\\check.py            все проверки
    .venv\\Scripts\\python.exe tests\\check.py --golden   только команды монтажа
    .venv\\Scripts\\python.exe tests\\check.py --update   переписать образцы команд

Что делает:

1. Заводит временную папку: в ней своя папка данных программы (настройки,
   запасы) и рабочая папка с пробными роликами, звуком и картинками,
   которые рисует сам ffmpeg. Настройки и файлы человека не трогаются.
2. Поднимает сервер программы без окна на свободном порту и проверяет
   обработку так, как её запускает окно: ставит задачу, ждёт, а результат
   смотрит ffprobe — кодек, длину, размер кадра, число каналов.
3. Сверяет команды сборки монтажа с образцами (`tests/golden`): любое
   случайное изменение того, как собирается монтаж, всплывёт сразу. Если
   изменение нарочное — `--update` переписывает образцы, а разницу видно в
   git.

Код выхода 0 — всё прошло, 1 — что-то упало (список в конце).
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import wave
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BACKEND = ROOT / "backend"
GOLDEN = Path(__file__).resolve().parent / "golden"
PYTHON = sys.executable

# Папка данных — своя, до первого импорта программы: иначе она взяла бы
# настройки человека.
WORK = Path(tempfile.mkdtemp(prefix="anvil-check-"))
DATA = WORK / "data"
MEDIA = WORK / "media"
os.environ["SGH_DATA_DIR"] = str(DATA)
sys.path.insert(0, str(BACKEND))

from app.core import binaries  # noqa: E402

FFMPEG = binaries.ffmpeg()
FFPROBE = binaries.ffprobe()

results: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, ok, detail))
    mark = "ок " if ok else "ОШИБКА"
    print(f"  {mark}  {name}" + (f" — {detail}" if detail and not ok else ""))


# --- пробные файлы ---------------------------------------------------------

def run(args: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(args, capture_output=True, env=binaries.subprocess_env())


def make_media() -> dict[str, Path]:
    """Ролики, звук и картинки для проверок — рисует ffmpeg."""
    MEDIA.mkdir(parents=True)
    files = {
        "video": MEDIA / "ролик.mp4",
        "video2": MEDIA / "второй ролик.mp4",
        "tracks": MEDIA / "две дорожки.mkv",
        "mono": MEDIA / "голос моно.wav",
        "image": MEDIA / "картинка.png",
        "percent": MEDIA / "photo%20dog.png",
        "broken": MEDIA / "битый.png",
    }
    base = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y"]
    run(base + ["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=4", "-f", "lavfi", "-i", "sine=f=440:d=4",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
                str(files["video"])])
    run(base + ["-f", "lavfi", "-i", "smptebars=s=640x360:r=30:d=4", "-f", "lavfi", "-i", "sine=f=660:d=4",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
                str(files["video2"])])
    # Две звуковые дорожки: первая — тишина, вторая — громкий тон. По
    # громкости результата видно, какую взяли.
    run(base + ["-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=3",
                "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-f", "lavfi", "-i", "sine=f=880:d=3",
                "-map", "0:v", "-map", "1:a", "-map", "2:a", "-t", "3",
                "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac",
                "-metadata:s:a:0", "language=jpn", "-metadata:s:a:1", "language=rus",
                str(files["tracks"])])
    run(base + ["-f", "lavfi", "-i", "sine=f=300:d=3", "-ac", "1", str(files["mono"])])
    run(base + ["-f", "lavfi", "-i", "testsrc2=s=800x600:d=1", "-frames:v", "1", "-update", "1", str(files["image"])])
    shutil.copy(files["image"], files["percent"])
    files["broken"].write_bytes(b"not a png at all")
    for name, path in files.items():
        if not path.exists():
            raise SystemExit(f"Не удалось сделать пробный файл: {name}")
    return files


def probe(path: Path) -> dict:
    out = run([FFPROBE, "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)])
    return json.loads(out.stdout or b"{}")


def stream(info: dict, kind: str) -> dict | None:
    return next((s for s in info.get("streams", []) if s.get("codec_type") == kind), None)


def duration(info: dict) -> float:
    return float(info.get("format", {}).get("duration", 0) or 0)


def loudness(path: Path) -> float:
    out = run([FFMPEG, "-hide_banner", "-i", str(path), "-af", "volumedetect", "-f", "null", "-"])
    found = re.findall(r"mean_volume: (-?[\d.]+) dB", out.stderr.decode("utf-8", "replace"))
    return float(found[-1]) if found else -999.0


# --- сервер ----------------------------------------------------------------

class Server:
    def __init__(self) -> None:
        with socket.socket() as probe_socket:
            probe_socket.bind(("127.0.0.1", 0))
            self.port = probe_socket.getsockname()[1]
        self.base = f"http://127.0.0.1:{self.port}"
        log = open(WORK / "server.log", "w", encoding="utf-8")
        self.process = subprocess.Popen(
            [PYTHON, str(BACKEND / "run.py"), "--headless", "--port", str(self.port)],
            cwd=str(ROOT), stdout=log, stderr=log, env={**os.environ, "SGH_DATA_DIR": str(DATA)},
        )
        deadline = time.time() + 40
        while time.time() < deadline:
            try:
                if self.call("GET", "/api/status")[0] == 200:
                    return
            except OSError:
                pass
            time.sleep(0.3)
        raise SystemExit("Сервер не поднялся — см. " + str(WORK / "server.log"))

    def call(self, method: str, path: str, body: object = None, headers: dict | None = None,
             timeout: float = 120) -> tuple[int, object]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        request = urllib.request.Request(self.base + path, data=data, method=method, headers={
            **({"Content-Type": "application/json"} if data else {}), **(headers or {}),
        })
        try:
            with urllib.request.urlopen(request, timeout=timeout) as answer:
                raw = answer.read()
                status = answer.status
        except urllib.error.HTTPError as error:
            raw = error.read()
            status = error.code
        try:
            return status, json.loads(raw)
        except ValueError:
            return status, raw

    def wait(self, job: dict, limit: float = 180) -> dict:
        deadline = time.time() + limit
        while time.time() < deadline:
            status, data = self.call("GET", f"/api/jobs/{job['id']}")
            if status != 200:
                return {"status": f"http {status}"}
            if data["status"] in {"done", "error", "canceled"}:
                return data
            time.sleep(0.25)
        return {"status": "timeout"}

    def export(self, payload: dict) -> dict:
        status, data = self.call("POST", "/api/export", payload)
        if status != 200:
            return {"status": f"отказ {status}: {str(data)[:200]}"}
        return self.wait(data)

    def stop(self) -> None:
        self.process.terminate()
        try:
            self.process.wait(10)
        except subprocess.TimeoutExpired:
            self.process.kill()


def done_file(job: dict) -> Path | None:
    output = job.get("output")
    if job.get("status") == "done" and output and Path(output).exists() and Path(output).stat().st_size > 0:
        return Path(output)
    return None


ALL_GROUPS = ("server", "encode", "downloads", "compose", "ocr", "speech")


def server_checks(media: dict[str, Path], groups: set[str]) -> None:
    server = Server()
    try:
        if media:
            server.call("POST", "/api/settings/workspaces/add", {"path": str(MEDIA)})

        if "server" in groups:
            print("\n== Сервер")
            status, data = server.call("GET", "/api/status")
            check("сервер отвечает и называет себя", status == 200 and data.get("app") == "anvil")

            # Защита от чужих страниц.
            status, _ = server.call("GET", "/api/status", headers={"Host": "evil.example"})
            check("чужой адрес в Host — отказ", status == 403, f"код {status}")
            status, _ = server.call("POST", "/api/export", {"source": "x"}, headers={"Origin": "http://evil.example"})
            check("запрос с чужой страницы — отказ", status == 403, f"код {status}")
            status, data = server.call("GET", "/api/nothing-here")
            check("неизвестный адрес API — 404 с JSON", status == 404 and isinstance(data, dict), f"код {status}")

            # Подключение окна к фоновому серверу (--headless).
            status, data = server.call("POST", "/api/window/show")
            check("фоновый сервер сообщает headless=true на /api/window/show",
                  status == 200 and isinstance(data, dict)
                  and data.get("shown") is False and data.get("headless") is True,
                  f"код {status}, {data}")
            status, data = server.call("POST", "/api/window/attach", {"hwnd": 0})
            check("подключение окна отвергает пустой дескриптор",
                  status == 200 and isinstance(data, dict) and data.get("attached") is False,
                  f"код {status}, {data}")
            status, _ = server.call("POST", "/api/window/attach", {"hwnd": 1}, headers={"Origin": "http://evil.example"})
            check("подключение окна с чужой страницы — отказ", status == 403, f"код {status}")
            status, data = server.call("POST", "/api/window/detach", {"hwnd": 0})
            check("отключение окна отвечает detached=true",
                  status == 200 and isinstance(data, dict) and data.get("detached") is True,
                  f"код {status}, {data}")
            status, data = server.call("GET", "/api/window/state")
            check("состояние окна включает флаг fullscreen",
                  status == 200 and isinstance(data, dict) and data.get("fullscreen") is False,
                  f"код {status}, {data}")

            # Подбор актуальной стабильной сборки ffmpeg из релиза BtbN.
            from app.core import toolchain
            picked = toolchain._pick_stable_ffmpeg([
                ("ffmpeg-master-latest-win64-gpl.zip", "https://ex/master.zip"),
                ("ffmpeg-n8.1-latest-win64-gpl-8.1.zip", "https://ex/8.1.zip"),
                ("ffmpeg-n9.1-latest-win64-gpl-9.1.zip", "https://ex/9.1.zip"),
                ("ffmpeg-n9.1-latest-win64-gpl-shared-9.1.zip", "https://ex/shared.zip"),
                ("ffmpeg-n10.0-latest-win64-lgpl-10.0.zip", "https://ex/lgpl.zip"),
                ("ffmpeg-n10.0-latest-winarm64-gpl-10.0.zip", "https://ex/arm.zip"),
                ("ffmpeg-n10.0-latest-win64-gpl-10.0.zip", "https://ex/10.0.zip"),
            ])
            check("подбор ffmpeg выбирает старшую стабильную win64-gpl сборку",
                  picked == "https://ex/10.0.zip", str(picked))
            only_master = toolchain._pick_stable_ffmpeg([
                ("ffmpeg-master-latest-win64-gpl.zip", "https://ex/master.zip"),
            ])
            check("подбор ffmpeg игнорирует master-сборку", only_master is None, str(only_master))

            # Кэш звуковой дорожки и быстрый поток плеера.
            audio_ws = WORK / "audio-test"
            audio_ws.mkdir(parents=True, exist_ok=True)
            audio_mkv = audio_ws / "sample.mkv"
            run([
                FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", "color=c=black:s=160x90:r=24:d=2",
                "-f", "lavfi", "-i", "sine=f=440:d=2",
                "-f", "lavfi", "-i", "sine=f=880:d=2",
                "-map", "0:v", "-map", "1:a", "-map", "2:a",
                "-c:v", "libx264", "-preset", "ultrafast",
                "-c:a:0", "aac", "-c:a:1", "ac3",
                str(audio_mkv),
            ])
            server.call("POST", "/api/settings/workspaces/add", {"path": str(audio_ws)})
            status, _ = server.call(
                "POST", "/api/media/audio-track",
                {"path": str(audio_mkv), "track": 1, "sid": "chk"},
                headers={"Origin": "http://evil.example"},
            )
            check("кэш дорожки с чужой страницы — отказ", status == 403, f"код {status}")
            status, _ = server.call("GET", "/api/media/audio-track/..%2Fconfig.json")
            check("кэш дорожки не пускает за свою папку", status == 404, f"код {status}")
            track_url = ""
            for _ in range(25):
                status, data = server.call(
                    "POST", "/api/media/audio-track",
                    {"path": str(audio_mkv), "track": 1, "sid": "chk"},
                )
                if status == 200 and isinstance(data, dict) and data.get("state") == "ready":
                    track_url = str(data.get("url") or "")
                    break
                time.sleep(0.15)
            check("кэш AC-3 дорожки собирается в .m4a", track_url.endswith(".m4a"), track_url or str(data))
            if track_url:
                req_r = urllib.request.Request(server.base + track_url, headers={"Range": "bytes=0-255"})
                with urllib.request.urlopen(req_r, timeout=5) as resp_r:
                    part = resp_r.read()
                    check("кэшированная дорожка отдаётся с Range (206)",
                          resp_r.status == 206 and len(part) == 256, f"код {resp_r.status}, {len(part)} Б")
            stream_url = (
                f"{server.base}/api/media/audio-stream?"
                + urllib.parse.urlencode({"path": str(audio_mkv), "track": 1, "start": 0.5, "sid": "chk"})
            )
            with urllib.request.urlopen(stream_url, timeout=5) as resp_s:
                head = resp_s.read(16)
                check("живой аудиопоток плеера отдаёт WAV",
                      resp_s.status == 200 and head[:4] == b"RIFF" and head[8:12] == b"WAVE", repr(head))
            status, data = server.call("POST", "/api/media/audio-stream/stop", {"sid": "chk"})
            check("остановка живого аудиопотока отвечает 200", status == 200 and isinstance(data, dict), str(data))

            # Живой H.264 видеопоток (для тяжёлого H.265 и неподдерживаемых форматов) + стоп-кадр JPEG.
            status, _ = server.call(
                "POST", "/api/media/video-stream/stop", {"sid": "chk"},
                headers={"Origin": "http://evil.example"},
            )
            check("остановка видеопотока с чужой страницы — отказ", status == 403, f"код {status}")
            status, _ = server.call("GET", "/api/media/video-stream?" + urllib.parse.urlencode({"path": str(WORK / "nope.mp4")}))
            check("видеопоток не пускает за рабочую папку", status == 404, f"код {status}")
            vstream_url = (
                f"{server.base}/api/media/video-stream?"
                + urllib.parse.urlencode({"path": str(audio_mkv), "start": 0.4, "audio_track": 0, "sid": "vchk"})
            )
            with urllib.request.urlopen(vstream_url, timeout=8) as resp_v:
                vhead = resp_v.read(4096)
                has_audio_hdr = resp_v.headers.get("X-Has-Audio")
                check("живой видеопоток плеера отдаёт фрагментированный MP4",
                      resp_v.status == 200 and b"ftyp" in vhead and b"moov" in vhead and has_audio_hdr == "1",
                      f"код {resp_v.status}, X-Has-Audio={has_audio_hdr}, len={len(vhead)}")
            status, data = server.call("POST", "/api/media/video-stream/stop", {"sid": "vchk"})
            check("остановка живого видеопотока отвечает 200", status == 200 and isinstance(data, dict), str(data))
            vframe_url = (
                f"{server.base}/api/media/video-frame?"
                + urllib.parse.urlencode({"path": str(audio_mkv), "time": 0.5})
            )
            with urllib.request.urlopen(vframe_url, timeout=8) as resp_f:
                jpg = resp_f.read()
                check("запасной стоп-кадр плеера отдаёт JPEG",
                      resp_f.status == 200 and jpg[:3] == b"\xff\xd8\xff" and len(jpg) > 200,
                      f"код {resp_f.status}, len={len(jpg)}")

            # Прогрессивная звуковая волна, единый кэш (моно/стерео/raw) и отмена по sid.
            status, _ = server.call(
                "POST", "/api/library/waveform/stop", {"sid": "wchk"},
                headers={"Origin": "http://evil.example"},
            )
            check("остановка волны с чужой страницы — отказ", status == 403, f"код {status}")
            wf_data = None
            for _ in range(20):
                status, wf_data = server.call(
                    "GET",
                    "/api/library/waveform/progress?"
                    + urllib.parse.urlencode({"path": str(audio_mkv), "buckets": 240, "sid": "wchk", "wait": 400}),
                )
                if status == 200 and isinstance(wf_data, dict) and wf_data.get("ready"):
                    break
                time.sleep(0.1)
            check("прогрессивная волна собирается и отдаёт ready=true",
                  isinstance(wf_data, dict) and wf_data.get("ready") is True
                  and len(wf_data.get("peaks") or []) == 240,
                  str(wf_data)[:160])
            # Повторный запрос в другом режиме (raw + другое число столбиков) мгновенно берёт единый кэш.
            status, wf_raw = server.call(
                "GET",
                "/api/library/waveform/progress?"
                + urllib.parse.urlencode({"path": str(audio_mkv), "buckets": 600, "raw": 1, "wait": 0}),
            )
            check("единый кэш волны сразу отдаёт другой размер и режим raw",
                  status == 200 and isinstance(wf_raw, dict) and wf_raw.get("ready") is True
                  and len(wf_raw.get("peaks") or []) == 600,
                  str(wf_raw)[:160])
            status, wstop = server.call("POST", "/api/library/waveform/stop", {"sid": "wchk"})
            check("остановка волны отвечает 200", status == 200 and isinstance(wstop, dict), str(wstop))

            # Детальная знаковая волна: крупный зум (minmax) и предельный зум (line с колебаниями +/-).
            st_mm, wf_mm = server.call(
                "GET",
                "/api/library/waveform/detail?"
                + urllib.parse.urlencode({"path": str(audio_mkv), "start": 0.0, "end": 1.0, "columns": 400}),
            )
            mm_vals = wf_mm.get("minmax") if isinstance(wf_mm, dict) else None
            check("детальная волна (minmax) отдаёт знаковые пары min/max",
                  st_mm == 200 and isinstance(wf_mm, dict) and wf_mm.get("mode") == "minmax"
                  and isinstance(mm_vals, list) and len(mm_vals) == 800
                  and min(mm_vals) < -0.05 and max(mm_vals) > 0.05,
                  str(wf_mm)[:160])
            st_ln, wf_ln = server.call(
                "GET",
                "/api/library/waveform/detail?"
                + urllib.parse.urlencode({"path": str(audio_mkv), "start": 0.1, "end": 0.13, "columns": 1200}),
            )
            ln_vals = wf_ln.get("samples") if isinstance(wf_ln, dict) else None
            check("детальная волна (line) на предельном зуме отдаёт живые знаковые отсчёты",
                  st_ln == 200 and isinstance(wf_ln, dict) and wf_ln.get("mode") == "line"
                  and isinstance(ln_vals, list) and len(ln_vals) > 500
                  and min(ln_vals) < -0.05 and max(ln_vals) > 0.05,
                  str(wf_ln)[:160])

            # Бинарная PCM-плитка: int16le поток и заголовки для плиточного движка волны.
            import array as _array
            pcm_url = (
                f"{server.base}/api/library/waveform/pcm?"
                + urllib.parse.urlencode({"path": str(audio_mkv), "start": 0.0, "duration": 1.0, "rate": 44100})
            )
            with urllib.request.urlopen(pcm_url, timeout=10) as pcm_resp:
                pcm_bytes = pcm_resp.read()
                pcm_rate = int(pcm_resp.headers.get("X-Wave-Rate") or 0)
                pcm_ch = int(pcm_resp.headers.get("X-Wave-Channels") or 0)
                pcm_end = float(pcm_resp.headers.get("X-Wave-End") or 0.0)
            pcm_arr = _array.array("h")
            pcm_arr.frombytes(pcm_bytes)
            check("бинарная PCM-плитка (44.1 кГц) отдаёт int16le с реальными колебаниями",
                  pcm_rate == 44100 and pcm_ch == 1 and pcm_end > 0.8
                  and len(pcm_arr) > 35000 and min(pcm_arr) < -2000 and max(pcm_arr) > 2000,
                  f"rate={pcm_rate} ch={pcm_ch} len={len(pcm_arr)} end={pcm_end}")

            pcm_mid_url = (
                f"{server.base}/api/library/waveform/pcm?"
                + urllib.parse.urlencode({"path": str(audio_mkv), "start": 0.0, "duration": 1.0, "rate": 8000, "stereo": 1})
            )
            with urllib.request.urlopen(pcm_mid_url, timeout=10) as pcm_mid_resp:
                pcm_mid_bytes = pcm_mid_resp.read()
                pcm_mid_rate = int(pcm_mid_resp.headers.get("X-Wave-Rate") or 0)
            check("бинарная PCM-плитка (8 кГц) работает для среднего зума",
                  pcm_mid_rate == 8000 and len(pcm_mid_bytes) > 10000,
                  f"rate={pcm_mid_rate} bytes={len(pcm_mid_bytes)}")

            pcm_lo_url = (
                f"{server.base}/api/library/waveform/pcm?"
                + urllib.parse.urlencode({"path": str(audio_mkv), "start": 0.0, "duration": 1.0, "rate": 2000})
            )
            with urllib.request.urlopen(pcm_lo_url, timeout=10) as pcm_lo_resp:
                pcm_lo_bytes = pcm_lo_resp.read()
                pcm_lo_rate = int(pcm_lo_resp.headers.get("X-Wave-Rate") or 0)
            check("бинарная PCM-плитка (2 кГц) работает для промежуточного зума",
                  pcm_lo_rate == 2000 and len(pcm_lo_bytes) > 2000,
                  f"rate={pcm_lo_rate} bytes={len(pcm_lo_bytes)}")

            # Прогрессивная редкая/черновая лента кадров (раз в ~30 с на длинных видео).
            from app.core import filmstrip as _filmstrip
            check("плотность редких кадров подбирается по длительности (~раз в 30 с)",
                  _filmstrip.target_frames(1800) == 60
                  and _filmstrip.target_frames(3600) == 120
                  and _filmstrip.target_frames(7200) == 240
                  and 8 <= _filmstrip.target_frames(20) <= 16)
            fs_data = None
            for _ in range(25):
                status, fs_data = server.call(
                    "GET",
                    "/api/library/filmstrip/progress?"
                    + urllib.parse.urlencode({"path": str(audio_mkv), "height": 72}),
                )
                if status == 200 and isinstance(fs_data, dict) and fs_data.get("ready"):
                    break
                time.sleep(0.15)
            check("прогрессивная лента кадров собирается и отдаёт ready=true",
                  isinstance(fs_data, dict) and fs_data.get("ready") is True
                  and len(fs_data.get("times") or []) >= 4 and bool(fs_data.get("url")),
                  str(fs_data)[:160])

            # Поиск субтитров, озвучек и шрифтов в любых подпапках до 2 уровней.
            sub_d2 = audio_ws / "Любая папка" / "Внутри"
            fnt_d2 = audio_ws / "Буквы" / "Набор"
            sub_d3 = audio_ws / "a" / "b" / "c"
            for d in (sub_d2, fnt_d2, sub_d3):
                d.mkdir(parents=True, exist_ok=True)
            (sub_d2 / "sample_rus.ass").write_text("[Script Info]\n", encoding="utf-8")
            (sub_d2 / "sample_dub.opus").write_bytes(b"0000")
            (fnt_d2 / "AnyFont.ttf").write_bytes(b"0000")
            (sub_d3 / "too_deep.srt").write_text("1\n00:00:00,000 --> 00:00:01,000\nx\n", encoding="utf-8")
            status, info_d = server.call("GET", "/api/library/info?" + urllib.parse.urlencode({"path": str(audio_mkv)}))
            check("сводка файла отдаёт videoBFrames",
                  status == 200 and isinstance(info_d, dict)
                  and isinstance(info_d.get("media"), dict) and "videoBFrames" in info_d["media"],
                  str(info_d.get("media") if isinstance(info_d, dict) else info_d))
            sub_names = [x["name"] for x in (info_d.get("nearbySubtitles") or [])] if isinstance(info_d, dict) else []
            aud_names = [x["name"] for x in (info_d.get("nearbyAudio") or [])] if isinstance(info_d, dict) else []
            check("подхватываются субтитры и звук из любых подпапок до 2 уровней",
                  "Любая папка / Внутри / sample_rus.ass" in sub_names
                  and "Любая папка / Внутри / sample_dub.opus" in aud_names
                  and not any("too_deep" in n for n in sub_names),
                  f"subs={sub_names}, aud={aud_names}")
            status, fnt_d = server.call("GET", "/api/media/subtitle-fonts?" + urllib.parse.urlencode({"path": str(audio_mkv)}))
            fnt_urls = (fnt_d.get("fonts") or []) if isinstance(fnt_d, dict) else []
            check("подхватываются шрифты из любых подпапок до 2 уровней",
                  any("AnyFont.ttf" in u for u in fnt_urls), str(fnt_urls))

            # Новые аудиоформаты и аккуратное слияние приписок (_anvil_anvil).
            from app.core import fsutil as _fsutil, pipeline as _pipeline
            check(".eac3/.ac3/.dts/.mka распознаются как аудио",
                  all(_fsutil.media_kind(f"track{ext}") == "audio" for ext in (".eac3", ".ac3", ".dts", ".mka")))
            check("приписка _anvil не дублируется при повторной обработке",
                  _pipeline._merge_suffix("серия_anvil", "_anvil") == "серия_anvil"
                  and _pipeline._merge_suffix("серия_anvil (2)", "_anvil") == "серия_anvil"
                  and _pipeline._merge_suffix("серия_anvil_экономия", "_anvil") == "серия_anvil_экономия"
                  and _pipeline._merge_suffix("серия_anvil_экономия", "_anvil_баланс") == "серия_anvil_баланс")

            from app.core import encode as _encode
            from app.models import AudioOptions as _AudioOptions
            aac512 = _encode.audio_codec_args(_AudioOptions(codec="aac", bitrate_kbps=512), channels=2)
            opus512_st = _encode.audio_codec_args(_AudioOptions(codec="opus", bitrate_kbps=512), channels=2)
            opus512_mono = _encode.audio_codec_args(_AudioOptions(codec="opus", bitrate_kbps=512, mono=True), channels=2)
            opus512_1ch = _encode.audio_codec_args(_AudioOptions(codec="opus", bitrate_kbps=512), channels=1)
            check("аудиобитрейт 512 для AAC/Opus стерео и страховка 256 для Opus моно",
                  "512k" in aac512
                  and "512k" in opus512_st
                  and "256k" in opus512_mono
                  and "256k" in opus512_1ch)
            af = _encode.build_audio_filters(_AudioOptions(codec="opus", loudnorm=True, volume=0.4), duration=10.0)
            i_ln = next((i for i, f in enumerate(af) if f.startswith("loudnorm=")), -1)
            i_vol = next((i for i, f in enumerate(af) if f.startswith("volume=")), -1)
            check("громкость дорожки применяется после выравнивания (loudnorm)",
                  i_ln >= 0 and i_vol > i_ln, str(af))

        if "encode" in groups:
            _server_encode_checks(server, media)

        if "compose" in groups:
            _server_compose_checks(server, media)

        if "encode" in groups:
            print("\n== Очередь после вылета")
            survive_crash(server, media)
            server = Server()

        if "server" in groups:
            print("\n== Запасы")
            # При запуске только группы server кэш ещё пуст — кладём пробный файл.
            thumbs = DATA / "thumbnails"
            thumbs.mkdir(parents=True, exist_ok=True)
            (thumbs / "probe.bin").write_bytes(b"x" * 128)
            status, data = server.call("GET", "/api/storage")
            check("сводка запасов", status == 200 and isinstance(data, dict) and data.get("total", 0) > 0, str(data)[:200])
            status, data = server.call("POST", "/api/storage/clear")
            check("очистка запасов", status == 200 and isinstance(data, dict) and "freed" in data, str(data)[:200])
    finally:
        server.stop()


def _server_encode_checks(server: Server, media: dict[str, Path]) -> None:
    if True:
        print("\n== Обработка видео")
        job = server.export({"source": str(media["video"]), "kind": "video"})
        out = done_file(job)
        info = probe(out) if out else {}
        check("видео по умолчанию → AV1 + Opus", bool(out) and (stream(info, "video") or {}).get("codec_name") == "av1"
              and (stream(info, "audio") or {}).get("codec_name") == "opus", job.get("error") or str(job.get("status")))
        check("длина не изменилась", abs(duration(info) - 4) < 0.15, f"{duration(info):.2f} с")

        job = server.export({"source": str(media["video"]), "kind": "video", "trim": {"start": 1.0, "end": 3.0}})
        out = done_file(job)
        check("обрезка 1–3 с → 2 с", bool(out) and abs(duration(probe(out)) - 2) < 0.15,
              job.get("error") or (f"{duration(probe(out)):.2f} с" if out else str(job.get("status"))))

        job = server.export({"source": str(media["video"]), "kind": "video",
                             "video": {"codec": "h264", "crf": 28, "container": "mkv", "max_height": 240}})
        out = done_file(job)
        video = stream(probe(out), "video") if out else {}
        check("H.264 в MKV, 240p", bool(out) and out.suffix == ".mkv" and (video or {}).get("codec_name") == "h264"
              and (video or {}).get("height") == 240, job.get("error") or str(video))

        job = server.export({"source": str(media["video"]), "kind": "video", "audio": {"volume": 0}})
        out = done_file(job)
        check("громкость 0 → без звуковой дорожки", bool(out) and stream(probe(out), "audio") is None,
              job.get("error") or "")

        job = server.export({"source": str(media["tracks"]), "kind": "video",
                             "audio": {"track": 1, "track_language": "rus"}})
        out = done_file(job)
        check("выбранная звуковая дорожка (вторая, громкая)", bool(out) and loudness(out) > -40,
              job.get("error") or (f"{loudness(out):.1f} дБ" if out else ""))

        # Полный диапазон яркости (PC / yuvj420p): определяется в probe,
        # по умолчанию приводится к стандарту TV / BT.709 с сохранением тона,
        # а с normalize_range=False остаётся как в исходнике.
        pc_video = MEDIA / "полный-диапазон.mp4"
        run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-f", "lavfi", "-i", "color=c=#191919:s=320x180:r=25:d=1",
             "-vf", "scale=out_color_matrix=bt470bg:out_range=full,format=yuvj420p",
             "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16",
             "-pix_fmt", "yuvj420p", "-colorspace", "bt470bg", "-color_range", "pc",
             str(pc_video)])
        from urllib.parse import quote
        _, info_pc = server.call("GET", f"/api/library/info?path={quote(str(pc_video))}")
        _, info_tv = server.call("GET", f"/api/library/info?path={quote(str(media['video']))}")
        check("probe видит полный диапазон (PC) и не путает с обычным",
              bool((info_pc or {}).get("media", {}).get("fullRange"))
              and not (info_tv or {}).get("media", {}).get("fullRange"),
              f"pc={info_pc}, tv={info_tv}")

        job = server.export({"source": str(pc_video), "kind": "video",
                             "video": {"codec": "h264", "crf": 18, "max_height": 0}})
        out = done_file(job)
        v_tv = stream(probe(out), "video") if out else {}
        px_tv = None
        if out:
            raw = run([FFMPEG, "-v", "error", "-i", str(out), "-frames:v", "1",
                       "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout
            off = (90 * 320 + 160) * 3
            px_tv = (raw[off], raw[off + 1], raw[off + 2]) if len(raw) > off + 2 else None
        check("PC-видео по умолчанию переводится в TV / BT.709 без провала теней",
              bool(out)
              and (v_tv or {}).get("pix_fmt") == "yuv420p"
              and (v_tv or {}).get("color_range") == "tv"
              and (v_tv or {}).get("color_space") == "bt709"
              and (v_tv or {}).get("color_primaries") == "bt709"
              and (v_tv or {}).get("color_transfer") == "bt709"
              and px_tv is not None and all(20 <= c <= 30 for c in px_tv),
              f"stream={v_tv} rgb={px_tv}")

        job = server.export({"source": str(pc_video), "kind": "video",
                             "video": {"codec": "h264", "crf": 18, "max_height": 0, "normalize_range": False}})
        out = done_file(job)
        v_pc = stream(probe(out), "video") if out else {}
        check("с выключенным normalize_range PC-диапазон остаётся как есть",
              bool(out) and ((v_pc or {}).get("color_range") == "pc" or (v_pc or {}).get("pix_fmt") == "yuvj420p"),
              f"stream={v_pc}")

        # Соседние субтитры, перепаковка контейнера «Без сжатия», вырезка звука,
        # мягкая вшивка и вжигание в картинку (hardsub).
        sub_file = MEDIA / "ролик.rus.srt"
        sub_file.write_text(
            "1\n00:00:00,000 --> 00:00:03,000\nHELLO SUBTITLES\n",
            encoding="utf-8",
        )
        _, info_vid = server.call("GET", f"/api/library/info?path={quote(str(media['video']))}")
        nearby = (info_vid or {}).get("nearbySubtitles") or []
        check("info находит соседний файл субтитров рядом с видео",
              any(item.get("name") == "ролик.rus.srt" for item in nearby), str(nearby))

        job = server.export({
            "source": str(media["video"]),
            "kind": "video",
            "stream_copy": True,
            "video": {"container": "mkv"},
            "audio": {"codec": "none"},
            "subtitles": {"embed": True, "external": str(sub_file)},
        })
        out = done_file(job)
        remux_info = probe(out) if out else {}
        check("«Без сжатия»: смена контейнера на MKV + без звука + вшитый .srt",
              bool(out)
              and out.suffix == ".mkv"
              and stream(remux_info, "audio") is None
              and stream(remux_info, "subtitle") is not None,
              job.get("error") or str(remux_info.get("streams")))

        black_vid = MEDIA / "чёрный.mp4"
        run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-f", "lavfi", "-i", "color=c=black:s=320x180:r=25:d=2",
             "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", str(black_vid)])
        job = server.export({
            "source": str(black_vid),
            "kind": "video",
            "video": {"codec": "h264", "crf": 20, "max_height": 0},
            "subtitles": {"embed": True, "burn": True, "external": str(sub_file)},
        })
        out = done_file(job)
        burn_info = probe(out) if out else {}
        bright = 0
        if out:
            raw = run([FFMPEG, "-v", "error", "-ss", "0.5", "-i", str(out), "-frames:v", "1",
                       "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout
            bright = sum(1 for i in range(0, len(raw), 3) if raw[i] > 180 and raw[i + 1] > 180 and raw[i + 2] > 180)
        check("вжигание субтитров в картинку (hardsub) рисует текст в кадре",
              bool(out) and stream(burn_info, "subtitle") is None and bright > 20,
              job.get("error") or f"bright={bright} sub={stream(burn_info, 'subtitle')}")

        # Внешняя звуковая дорожка в видео без звука + извлечение дорожки файлом + предпросмотр дорожки 2.
        job = server.export({
            "source": str(black_vid),
            "kind": "video",
            "stream_copy": True,
            "video": {"container": "mp4"},
            "audio": {"external": str(media["mono"])},
        })
        out = done_file(job)
        ext_aud_info = probe(out) if out else {}
        check("внешний WAV-звук вшивается в видео без звука (в MP4 переводится в AAC)",
              bool(out) and stream(ext_aud_info, "audio") is not None,
              job.get("error") or str(ext_aud_info.get("streams")))

        job = server.export({
            "source": str(media["tracks"]),
            "kind": "video",
            "stream_copy": True,
            "audio": {"track": 1, "extract": True},
        })
        out = done_file(job)
        ex_info = probe(out) if out else {}
        check("извлечение звуковой дорожки из видео отдельным файлом",
              bool(out) and stream(ex_info, "video") is None and stream(ex_info, "audio") is not None and loudness(out) > -40,
              job.get("error") or (f"streams={ex_info.get('streams')}" if out else ""))

        # Совместное извлечение всех аудиодорожек + субтитров без копии видео,
        # с названиями дорожек в именах файлов и без приписки «Без сжатия».
        combo_vid = MEDIA / "серия-комбо.mkv"
        run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-i", str(media["tracks"]), "-i", str(sub_file), "-i", str(sub_file),
             "-map", "0:v", "-map", "0:a", "-map", "1:0", "-map", "2:0",
             "-c", "copy",
             "-metadata:s:a:0", "title=Оригинал",
             "-metadata:s:a:1", "title=Anilibria",
             "-metadata:s:s:0", "language=rus", "-metadata:s:s:0", "title=Надписи (Anilibria)",
             "-metadata:s:s:1", "language=rus", "-metadata:s:s:1", "title=Полные (Anilibria)",
             str(combo_vid)])
        out_dir = WORK / "extract-combo"
        job = server.export({
            "source": str(combo_vid),
            "kind": "video",
            "stream_copy": True,
            "preset_label": "Без сжатия",
            "suffix": "_без сжатия",
            "output_dir": str(out_dir),
            "trim": {"start": 0.0, "end": 3.0},
            "audio": {"tracks": [-1], "extract": True},
            "subtitles": {"tracks": [-1], "extract": True},
        })
        names = sorted(p.name for p in out_dir.iterdir()) if out_dir.exists() else []
        check("достать все озвучки и субтитры разом — с названиями дорожек, без копии и без «Без сжатия»",
              job.get("status") == "done"
              and job.get("meta", {}).get("preset") == "Звук и субтитры"
              and any("Надписи (Anilibria)" in n and n.endswith(".rus.srt") for n in names)
              and any("Полные (Anilibria)" in n and n.endswith(".rus.srt") for n in names)
              and any("Anilibria" in n and n.endswith(".rus.m4a") for n in names)
              and any("Оригинал" in n and n.endswith(".jpn.m4a") for n in names)
              and not any("без сжатия" in n.lower() for n in names)
              and not any(n.endswith((".mkv", ".mp4")) for n in names),
              job.get("error") or f"preset={job.get('meta', {}).get('preset')} files={names}")

        out_sub_only = WORK / "extract-sub-only"
        job = server.export({
            "source": str(combo_vid),
            "kind": "video",
            "stream_copy": True,
            "preset_label": "Без сжатия",
            "output_dir": str(out_sub_only),
            "trim": {"start": 0.0, "end": 3.0},
            "subtitles": {"tracks": [-1], "extract": True},
        })
        sub_names = sorted(p.name for p in out_sub_only.iterdir()) if out_sub_only.exists() else []
        check("достать одни субтитры в «Без сжатия» даже с полным trim — без копии видео",
              job.get("status") == "done"
              and job.get("meta", {}).get("preset") == "Субтитры"
              and len([n for n in sub_names if n.endswith(".srt")]) == 2
              and not any(n.endswith((".mkv", ".mp4")) for n in sub_names),
              job.get("error") or f"preset={job.get('meta', {}).get('preset')} files={sub_names}")

        # .eac3 + .m4a одновременно в «голое» видео (без звука) с авто-подхватом
        # через _anvil-приписку и с сохранением названий/языков дорожек в метаданных.
        multi_dir = MEDIA / "multi-embed"
        multi_dir.mkdir(exist_ok=True)
        naked_vid = multi_dir / "Uma Musume - 01_anvil_качество (3).mkv"
        run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-i", str(black_vid), "-c:v", "copy", "-an", "-sn", str(naked_vid)])
        ext_m4a = multi_dir / "Uma Musume - 01 - Anilibria.rus.m4a"
        ext_eac3 = multi_dir / "Uma Musume - 01 - Оригинальная.jpn.eac3"
        ext_other = multi_dir / "other_track.mp3"
        ext_ass = multi_dir / "Uma Musume - 01 - Полные (Anilibria).rus.ass"
        run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-i", str(media["mono"]), "-c:a", "aac", "-b:a", "96k", str(ext_m4a)])
        run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-i", str(media["mono"]), "-c:a", "eac3", "-b:a", "192k", str(ext_eac3)])
        run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-i", str(media["mono"]), "-c:a", "libmp3lame", "-b:a", "96k", str(ext_other)])
        ext_ass.write_text(
            "[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\n"
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
            "Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1\n\n"
            "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
            "Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Привет мир\n",
            encoding="utf-8",
        )
        st_info, info_data = server.call("GET", f"/api/library/info?path={quote(str(naked_vid))}")
        na = info_data.get("nearbyAudio", []) if isinstance(info_data, dict) else []
        ns = info_data.get("nearbySubtitles", []) if isinstance(info_data, dict) else []
        check("поиск файлов рядом находит .eac3 и .ass даже при приписке _anvil_качество (3)",
              st_info == 200
              and any(item["name"] == ext_eac3.name and item.get("matched") for item in na)
              and any(item["name"] == ext_m4a.name and item.get("matched") for item in na)
              and any(item["name"] == ext_other.name and not item.get("matched") for item in na)
              and any(item["name"] == ext_ass.name and item.get("matched") for item in ns),
              f"audio={na}, subs={ns}")

        job = server.export({
            "source": str(naked_vid),
            "kind": "video",
            "stream_copy": True,
            "video": {"container": "mkv"},
            "audio": {"externals": [str(ext_m4a), str(ext_eac3)]},
            "subtitles": {"embed": True, "externals": [str(ext_ass)]},
        })
        out = done_file(job)
        m_probe = probe(out) if out else {}
        a_streams = [s for s in m_probe.get("streams", []) if s.get("codec_type") == "audio"]
        s_streams = [s for s in m_probe.get("streams", []) if s.get("codec_type") == "subtitle"]
        check("несколько внешних озвучек (.m4a + .eac3) и .ass вшиваются с названиями и языками",
              bool(out)
              and len(a_streams) == 2
              and a_streams[0].get("tags", {}).get("title") == "Anilibria"
              and a_streams[0].get("tags", {}).get("language") == "rus"
              and a_streams[1].get("tags", {}).get("title") == "Оригинальная"
              and a_streams[1].get("tags", {}).get("language") == "jpn"
              and len(s_streams) == 1
              and s_streams[0].get("tags", {}).get("title") == "Полные (Anilibria)"
              and s_streams[0].get("tags", {}).get("language") == "rus",
              job.get("error") or f"a={[s.get('tags') for s in a_streams]}, s={[s.get('tags') for s in s_streams]}")

        # Вшивка внешнего .ass с сохранением встроенных субтитров исходника.
        job = server.export({
            "source": str(combo_vid),
            "kind": "video",
            "stream_copy": True,
            "video": {"container": "mkv"},
            "subtitles": {"embed": True, "tracks": [-1], "externals": [str(ext_ass)]},
        })
        out = done_file(job)
        keep_probe = probe(out) if out else {}
        keep_subs = [s for s in keep_probe.get("streams", []) if s.get("codec_type") == "subtitle"]
        check("добавление внешнего .ass не стирает встроенные субтитры (2 встроенных + 1 внешний)",
              bool(out) and len(keep_subs) == 3
              and keep_subs[2].get("tags", {}).get("language") == "rus",
              job.get("error") or f"subs={len(keep_subs)} tags={[s.get('tags') for s in keep_subs]}")

        # Волна таймлайна под выбранную звуковую дорожку (0 — тихая, 1 — громкая, raw=1).
        st_w0, w0 = server.call("GET", f"/api/library/waveform?path={quote(str(media['tracks']))}&raw=1&track=0")
        st_w1, w1 = server.call("GET", f"/api/library/waveform?path={quote(str(media['tracks']))}&raw=1&track=1")
        peak0 = max(w0.get("peaks", [0.0])) if isinstance(w0, dict) else 0.0
        peak1 = max(w1.get("peaks", [0.0])) if isinstance(w1, dict) else 0.0
        check("звуковая волна перестраивается под выбранную дорожку (track=1 громче track=0)",
              st_w0 == 200 and st_w1 == 200 and peak1 > peak0 * 2,
              f"peak0={peak0}, peak1={peak1}")

        # Просмотр субтитров в плеере: встроенная дорожка и внешний .ass → WebVTT.
        st_sb, sb_bytes = server.call("GET", f"/api/media/subtitle-track?path={quote(str(combo_vid))}&track=0")
        st_sf, sf_bytes = server.call("GET", f"/api/media/subtitle-track?file={quote(str(ext_ass))}")
        sb_txt = sb_bytes.decode("utf-8", "replace") if isinstance(sb_bytes, (bytes, bytearray)) else ""
        sf_txt = sf_bytes.decode("utf-8", "replace") if isinstance(sf_bytes, (bytes, bytearray)) else ""
        check("предпросмотр субтитров в плеере (/api/media/subtitle-track) отдаёт WebVTT для встроенных и .ass",
              st_sb == 200 and st_sf == 200 and "WEBVTT" in sb_txt and "WEBVTT" in sf_txt and "Привет мир" in sf_txt,
              f"built={st_sb}/{len(sb_txt)}, ext={st_sf}/{len(sf_txt)}")

        # Потоковая озвучка (0 байт на диск) + оригинальный ASS + шрифты из папки Fonts.
        st_as, as_bytes = server.call("GET", f"/api/media/audio-stream?path={quote(str(media['tracks']))}&track=1&start=0.5")
        check("потоковая озвучка в плеере (/api/media/audio-stream) отдаёт MP3",
              st_as == 200 and isinstance(as_bytes, (bytes, bytearray)) and len(as_bytes) > 500,
              f"status={st_as}, bytes={len(as_bytes) if isinstance(as_bytes, (bytes, bytearray)) else 0}")

        st_ass1, ass1 = server.call("GET", f"/api/media/subtitle-ass?path={quote(str(combo_vid))}&track=0")
        st_ass2, ass2 = server.call("GET", f"/api/media/subtitle-ass?file={quote(str(ext_ass))}")
        ass1_txt = ass1.decode("utf-8", "replace") if isinstance(ass1, (bytes, bytearray)) else ""
        ass2_txt = ass2.decode("utf-8", "replace") if isinstance(ass2, (bytes, bytearray)) else ""
        check("оригинальные ASS субтитры (/api/media/subtitle-ass) сохраняют стили для libass",
              st_ass1 == 200 and st_ass2 == 200 and "[V4+ Styles]" in ass1_txt and "[V4+ Styles]" in ass2_txt and "Привет мир" in ass2_txt,
              f"built={st_ass1}/{len(ass1_txt)}, ext={st_ass2}/{len(ass2_txt)}")

        fonts_dir = multi_dir / "Fonts"
        fonts_dir.mkdir(exist_ok=True)
        fake_ttf = fonts_dir / "TestAnimeFont.ttf"
        fake_ttf.write_bytes(b"\x00\x01\x00\x00TESTFONT")
        st_fn, fn_data = server.call("GET", f"/api/media/subtitle-fonts?path={quote(str(naked_vid))}&file={quote(str(ext_ass))}")
        font_urls = fn_data.get("fonts", []) if isinstance(fn_data, dict) else []
        st_fp, fp_bytes = server.call("GET", font_urls[0]) if font_urls else (0, b"")
        check("поиск шрифтов субтитров находит папку Fonts рядом с видео/субтитрами и отдаёт файл",
              st_fn == 200 and any("TestAnimeFont.ttf" in u for u in font_urls) and st_fp == 200 and fp_bytes == b"\x00\x01\x00\x00TESTFONT",
              f"st={st_fn}, urls={font_urls}, fetch={st_fp}")

        # Выборочное оставление 1 из 2 встроенных дорожек + добавление внешней озвучки.
        job = server.export({
            "source": str(combo_vid),
            "kind": "video",
            "stream_copy": True,
            "video": {"container": "mkv"},
            "audio": {"tracks": [1], "externals": [str(ext_eac3)], "keep_builtin": True},
            "subtitles": {"embed": True, "tracks": [0]},
        })
        out = done_file(job)
        part_probe = probe(out) if out else {}
        part_a = [s for s in part_probe.get("streams", []) if s.get("codec_type") == "audio"]
        part_s = [s for s in part_probe.get("streams", []) if s.get("codec_type") == "subtitle"]
        check("выборочные дорожки: 1 встроенная + 1 внешняя озвучка и 1 из 2 субтитров",
              bool(out) and len(part_a) == 2 and len(part_s) == 1
              and part_a[0].get("tags", {}).get("title") == "Anilibria"
              and "Оригинальная" in (part_a[1].get("tags", {}).get("title") or ""),
              job.get("error") or f"a={[s.get('tags') for s in part_a]}, s={len(part_s)}")

        print("\n== Звук")
        job = server.export({"source": str(media["video"]), "kind": "audio", "audio": {"codec": "mp3", "bitrate_kbps": 128}})
        out = done_file(job)
        check("звук из ролика → MP3", bool(out) and out.suffix == ".mp3", job.get("error") or "")
        job = server.export({"source": str(media["mono"]), "kind": "audio", "audio": {"codec": "mp3", "bitrate_kbps": 128}})
        out = done_file(job)
        channels = (stream(probe(out), "audio") or {}).get("channels") if out else None
        check("моно → MP3 остаётся моно", channels == 1, f"каналов {channels}")
        job = server.export({"source": str(media["mono"]), "kind": "audio",
                             "audio": {"codec": "opus", "bitrate_kbps": 96, "loudnorm": True}})
        check("выравнивание громкости", bool(done_file(job)), job.get("error") or "")

        print("\n== Картинки")
        for fmt in ("avif", "webp", "jpg", "png"):
            job = server.export({"source": str(media["image"]), "kind": "image", "image": {"format": fmt, "quality": 80}})
            out = done_file(job)
            check(f"картинка → {fmt.upper()}", bool(out) and out.suffix == f".{fmt}", job.get("error") or "")
        for fmt in ("jpg", "png"):
            job = server.export({"source": str(media["percent"]), "kind": "image", "image": {"format": fmt, "quality": 80}})
            out = done_file(job)
            check(f"«%20» в имени → {fmt.upper()} под своим именем", bool(out) and "%20" in out.name,
                  job.get("error") or (out.name if out else ""))
        stray = [p.name for p in MEDIA.rglob("*") if re.search(r"0{6,}", p.name)]
        check("нет мусорных файлов с номерами кадров", not stray, ", ".join(stray))

        job = server.export({"source": str(media["broken"]), "kind": "image", "image": {"format": "avif"},
                             "replace_original": True})
        check("битый файл — ошибка с подсказкой, исходник цел",
              job.get("status") == "error" and bool(job.get("hint")) and media["broken"].exists(),
              str(job.get("status")))

        def center_rgb(path: Path) -> tuple[int, int, int]:
            info_img = probe(path)
            v = stream(info_img, "video") or {}
            w, h = int(v.get("width", 0)), int(v.get("height", 0))
            raw = run([FFMPEG, "-v", "error", "-i", str(path), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout
            off = ((h // 2) * w + (w // 2)) * 3
            return raw[off], raw[off + 1], raw[off + 2]

        job_box_top = server.export({
            "source": str(media["image"]),
            "kind": "image",
            "image": {
                "format": "png",
                "boxes": [{"x": 300, "y": 220, "width": 200, "height": 160, "color": "#00ff00", "z": 10}],
                "texts": [{"x": 400, "y": 300, "text": "W", "font": "Arial", "size": 72, "color": "#ff0000", "box": True, "boxColor": "#ff0000", "boxAlpha": 1.0, "boxPad": 40, "z": 5}],
            },
        })
        out_box_top = done_file(job_box_top)
        rgb_box_top = center_rgb(out_box_top) if out_box_top else (0, 0, 0)
        check("слои картинки: заливка с большим z перекрывает надпись",
              bool(out_box_top) and rgb_box_top[1] > 200 and rgb_box_top[0] < 30,
              f"rgb={rgb_box_top}")

        job_text_top = server.export({
            "source": str(media["image"]),
            "kind": "image",
            "image": {
                "format": "png",
                "boxes": [{"x": 300, "y": 220, "width": 200, "height": 160, "color": "#00ff00", "z": 5}],
                "texts": [{"x": 400, "y": 300, "text": "W", "font": "Arial", "size": 72, "color": "#ff0000", "box": True, "boxColor": "#ff0000", "boxAlpha": 1.0, "boxPad": 40, "z": 15}],
            },
        })
        out_text_top = done_file(job_text_top)
        rgb_text_top = center_rgb(out_text_top) if out_text_top else (0, 0, 0)
        check("слои картинки: надпись с большим z перекрывает заливку",
              bool(out_text_top) and rgb_text_top[0] > 200 and rgb_text_top[1] < 30,
              f"rgb={rgb_text_top}")

        def make_rgba_b64(w: int, h: int, pixel_fn) -> str:
            import base64
            rows = bytearray()
            for y in range(h):
                rows.append(0)
                for x in range(w):
                    rows.extend(pixel_fn(x, y))
            def chunk(tag: bytes, payload: bytes) -> bytes:
                return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", zlib.crc32(tag + payload) & 0xffffffff)
            png = (
                b"\x89PNG\r\n\x1a\n"
                + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(bytes(rows)))
                + chunk(b"IEND", b"")
            )
            return "data:image/png;base64," + base64.b64encode(png).decode("ascii")

        def pixel_rgba(path: Path, x: int, y: int) -> tuple[int, int, int, int]:
            info_img = probe(path)
            v = stream(info_img, "video") or {}
            w = int(v.get("width", 0))
            raw = run([FFMPEG, "-v", "error", "-i", str(path), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"]).stdout
            off = (y * w + x) * 4
            return raw[off], raw[off + 1], raw[off + 2], raw[off + 3]

        hole_png = make_rgba_b64(
            800, 600,
            lambda x, y: (0, 0, 0, 0) if 200 <= x < 400 and 150 <= y < 350 else (20, 40, 220, 255),
        )
        job_hole = server.export({
            "source": str(media["image"]),
            "kind": "image",
            "image": {
                "format": "png",
                "replace_base": True,
                "raster_layers": [{"png": hole_png, "z": 10000}],
            },
        })
        out_hole = done_file(job_hole)
        inside_a = pixel_rgba(out_hole, 300, 250)[3] if out_hole else -1
        outside_rgba = pixel_rgba(out_hole, 50, 50) if out_hole else (0, 0, 0, 0)
        check("слои картинки: replace_base с вырезом оставляет прозрачную дыру",
              bool(out_hole) and inside_a == 0 and outside_rgba[3] == 255 and outside_rgba[2] > 200,
              f"inside_a={inside_a}, outside={outside_rgba}")

        red_band = make_rgba_b64(
            800, 600,
            lambda x, y: (240, 10, 10, 255) if 300 <= x < 500 and 200 <= y < 400 else (0, 0, 0, 0),
        )
        job_raster_top = server.export({
            "source": str(media["image"]),
            "kind": "image",
            "image": {
                "format": "png",
                "boxes": [{"x": 300, "y": 200, "width": 200, "height": 200, "color": "#00ff00", "z": 10005}],
                "raster_layers": [{"png": red_band, "z": 20001}],
            },
        })
        out_raster_top = done_file(job_raster_top)
        rgb_raster_top = center_rgb(out_raster_top) if out_raster_top else (0, 0, 0)
        check("слои картинки: верхний растровый слой перекрывает заливку",
              bool(out_raster_top) and rgb_raster_top[0] > 200 and rgb_raster_top[1] < 30,
              f"rgb={rgb_raster_top}")

        # Точность цветов тёмного интерфейса при сжатии (AVIF, WebP 100, JPEG):
        # 4 полосы — [27,27,27], [32,32,32], [39,39,39], [31,106,100].
        # В TV-диапазоне 8 бит (16–235) градации 32 и 39 пропадали (32→31, 39→40),
        # а без явного BT.709 Windows «Фотографии» сдвигали бирюзу в сине-тёмный.
        def _swatch_px(x: int, _y: int) -> tuple[int, int, int, int]:
            if x < 64:
                return (27, 27, 27, 255)
            if x < 128:
                return (32, 32, 32, 255)
            if x < 192:
                return (39, 39, 39, 255)
            return (31, 106, 100, 255)

        import base64 as _b64
        swatch_png = MEDIA / "ui_swatches.png"
        swatch_png.write_bytes(_b64.b64decode(make_rgba_b64(256, 64, _swatch_px).split(",", 1)[1]))

        def _read_swatches(path: Path) -> list[tuple[int, int, int]]:
            raw = run([FFMPEG, "-v", "error", "-i", str(path), "-frames:v", "1",
                       "-vf", "scale=flags=accurate_rnd+full_chroma_int",
                       "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout
            pts = []
            for cx in (32, 96, 160, 224):
                off = (32 * 256 + cx) * 3
                pts.append((raw[off], raw[off + 1], raw[off + 2]))
            return pts

        expected_swatches = [(27, 27, 27), (32, 32, 32), (39, 39, 39), (31, 106, 100)]

        job_av_col = server.export({"source": str(swatch_png), "kind": "image",
                                    "image": {"format": "avif", "quality": 90}})
        out_av_col = done_file(job_av_col)
        av_nclx_ok = bool(out_av_col) and (b"colrnclx\x00\x01\x00\r\x00\x01\x80" in out_av_col.read_bytes())
        av_pts = _read_swatches(out_av_col) if out_av_col else []
        av_tol_ok = len(av_pts) == 4 and all(
            max(abs(a - b) for a, b in zip(got, exp)) <= 1
            for got, exp in zip(av_pts, expected_swatches)
        )
        check("AVIF: 10-бит полный BT.709 (без сдвига тёмных панелей и бирюзы)",
              av_nclx_ok and av_tol_ok, f"nclx={av_nclx_ok}, pts={av_pts}")

        job_wp100 = server.export({"source": str(swatch_png), "kind": "image",
                                   "image": {"format": "webp", "quality": 100}})
        out_wp100 = done_file(job_wp100)
        wp_vp8l = bool(out_wp100) and (b"VP8L" in out_wp100.read_bytes()[:32])
        wp_pts = _read_swatches(out_wp100) if out_wp100 else []
        check("WebP (качество 100): без потерь VP8L, точные цвета RGB",
              wp_vp8l and wp_pts == expected_swatches, f"vp8l={wp_vp8l}, pts={wp_pts}")

        job_jpg_col = server.export({"source": str(swatch_png), "kind": "image",
                                     "image": {"format": "jpg", "quality": 85}})
        out_jpg_col = done_file(job_jpg_col)
        jpg_pts = _read_swatches(out_jpg_col) if out_jpg_col else []
        jpg_tol_ok = len(jpg_pts) == 4 and all(
            max(abs(a - b) for a, b in zip(got, exp)) <= 2
            for got, exp in zip(jpg_pts, expected_swatches)
        )
        check("JPEG: полный BT.601 без зелёного оттенка на серых панелях",
              jpg_tol_ok, f"pts={jpg_pts}")

        alpha_png = MEDIA / "alpha_10bit.png"
        alpha_png.write_bytes(_b64.b64decode(
            make_rgba_b64(64, 64, lambda x, y: (31, 106, 100, 0 if x < 32 else 255)).split(",", 1)[1]
        ))
        job_av_alpha = server.export({"source": str(alpha_png), "kind": "image",
                                      "image": {"format": "avif", "quality": 90}})
        out_av_alpha = done_file(job_av_alpha)
        alpha_streams = [s.get("pix_fmt") for s in (probe(out_av_alpha).get("streams") or [])] if out_av_alpha else []
        check("AVIF с прозрачностью: цвет и альфа одной 10-битной глубины",
              alpha_streams == ["yuv420p10le", "gray10le"], f"streams={alpha_streams}")

        print("\n== Кадр и отмена")
        status, data = server.call("POST", "/api/export/frame", {"source": str(media["video"]), "time": 1.0})
        job = server.wait(data) if status == 200 else {"status": f"отказ {status}"}
        out = done_file(job)
        video = stream(probe(out), "video") if out else {}
        check("«Сохранить кадр» → PNG 640×360", bool(out) and (video or {}).get("width") == 640,
              job.get("error") or str(job.get("status")))

        from app.core.probe import moves

        for fmt in ("webp", "gif"):
            status, data = server.call("POST", "/api/export/animation", {
                "source": str(media["video"]), "start": 1.0, "end": 3.0, "format": fmt, "width": 320, "fps": 10})
            job = server.wait(data) if status == 200 else {"status": f"отказ {status}: {str(data)[:200]}"}
            out = done_file(job)
            frame = stream(probe(out), "video") if out else {}
            check(f"{fmt.upper()} из отрезка: 320 px и движется",
                  bool(out) and out.suffix == f".{fmt}" and (frame or {}).get("width") == 320 and moves(out),
                  job.get("error") or str(job.get("status")))

        status, data = server.call("POST", "/api/export", {"source": str(media["video"]), "kind": "video",
                                                           "video": {"speed_preset": "2", "crf": 20}})
        if status == 200:
            time.sleep(0.6)
            server.call("POST", f"/api/jobs/{data['id']}/cancel")
            job = server.wait(data)
            output = job.get("output")
            leftover = bool(output) and Path(output).exists()
            check("отменённая задача не оставляет огрызка",
                  job.get("status") in {"canceled", "done"} and (job.get("status") == "done" or not leftover),
                  f"{job.get('status')}, файл {'остался' if leftover else 'убран'}")


def _server_compose_checks(server: Server, media: dict[str, Path]) -> None:
    if True:
        print("\n== Монтаж")
        project = montage(media)
        status, data = server.call("POST", "/api/compose/frame", {"project": project, "at": 1.0, "preview_width": 640})
        check("кадр под иглой (PNG без потерь)", status == 200 and isinstance(data, bytes) and data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) > 1000, f"код {status}")
        status, data = server.call("POST", "/api/compose/draft", {"project": project, "at": 0, "span": 2, "total": 6, "height": 360})
        check("кусок просмотра", status == 200 and isinstance(data, dict) and abs(data.get("span", 0) - 2) < 0.01,
              f"код {status}: {str(data)[:200]}")

        # Совпадение цветокоррекции между стоп-кадром (/frame) и куском просмотра (/draft):
        # раньше JPEG кодировался матрицей BT.709 без тегов (браузер читал как BT.601),
        # а PNG с унаследованным color_trc=bt709 получал двойную гамму.
        color_src = MEDIA / "color_bt709.mp4"
        run([
            FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i",
            "color=c=#252831:s=360x640:r=30:d=1,"
            "drawbox=x=40:y=60:w=110:h=110:color=#c85032:t=fill,"
            "drawbox=x=210:y=60:w=110:h=110:color=#32a852:t=fill,"
            "drawbox=x=40:y=210:w=110:h=110:color=#3264c8:t=fill,"
            "drawbox=x=210:y=210:w=110:h=110:color=#d0b040:t=fill,"
            "scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv420p,"
            "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
            str(color_src),
        ])
        color_proj = {
            "width": 360, "height": 640, "fps": 30, "quality": 360, "shape": "16:9", "turned": True, "custom": False,
            "tracks": [{"id": "cv", "kind": "video", "level": 1, "name": "Видео", "clips": [
                {"id": "cc1", "source": str(color_src), "kind": "video",
                 "start": 0.0, "duration": 1.0, "sourceIn": 0.0, "sourceDuration": 1.0, "hasAudio": False},
            ]}],
        }
        scf, dcf = server.call("POST", "/api/compose/frame", {"project": color_proj, "at": 0.2, "preview_width": 360})
        scd, dcd = server.call("POST", "/api/compose/draft", {"project": color_proj, "at": 0.0, "span": 1.0, "total": 1.0, "height": 640})
        color_ok = False
        color_msg = f"frame={scf} draft={scd}"
        if scf == 200 and isinstance(dcf, bytes) and scd == 200 and isinstance(dcd, dict) and dcd.get("url"):
            f_png = WORK / "color_frame.png"
            f_png.write_bytes(dcf)
            sv, raw_mp4 = server.call("GET", dcd["url"])
            if sv == 200 and isinstance(raw_mp4, (bytes, bytearray)):
                f_mp4 = WORK / "color_draft.mp4"
                f_mp4.write_bytes(raw_mp4)
                fi = stream(probe(f_png), "video") or {}
                di = stream(probe(f_mp4), "video") or {}
                tags_ok = (
                    fi.get("codec_name") == "png"
                    and fi.get("color_transfer", "unknown") == "unknown"
                    and di.get("color_space") == "bt709"
                    and di.get("color_transfer") == "bt709"
                    and di.get("color_primaries") == "bt709"
                    and di.get("color_range") == "tv"
                )
                raw_f = run([FFMPEG, "-v", "error", "-i", str(f_png), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout
                raw_d = run([FFMPEG, "-v", "error", "-i", str(f_mp4), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout
                max_diff = 999.0
                if len(raw_f) == 360 * 640 * 3 and len(raw_d) == 360 * 640 * 3:
                    max_diff = 0.0
                    for px, py in [(95, 115), (265, 115), (95, 265), (265, 265), (180, 480)]:
                        rf = gf = bf = rd = gd = bd = n = 0
                        for yy in range(py - 8, py + 9):
                            for xx in range(px - 8, px + 9):
                                idx = (yy * 360 + xx) * 3
                                rf += raw_f[idx]; gf += raw_f[idx + 1]; bf += raw_f[idx + 2]
                                rd += raw_d[idx]; gd += raw_d[idx + 1]; bd += raw_d[idx + 2]
                                n += 1
                        max_diff = max(max_diff, abs(rf - rd) / n, abs(gf - gd) / n, abs(bf - bd) / n)
                color_ok = tags_ok and max_diff <= 2.0
                color_msg = (
                    f"frame={fi.get('codec_name')}/{fi.get('color_transfer')} "
                    f"draft={di.get('color_space')}/{di.get('color_transfer')}/{di.get('color_primaries')}/{di.get('color_range')} "
                    f"max_rgb_diff={max_diff:.2f}"
                )
        check("цвет стоп-кадра и черновика просмотра совпадает (BT.709 / sRGB)", color_ok, color_msg)

        gap_proj = {
            "width": 640, "height": 360, "fps": 30, "quality": 360, "shape": "16:9", "turned": False, "custom": False,
            "tracks": [{"id": "gv", "kind": "video", "level": 1, "name": "Видео", "clips": [
                {"id": "gc1", "source": str(media["video"]), "kind": "video",
                 "start": 1.5, "duration": 2.5, "sourceIn": 1.0, "sourceDuration": 4.0, "hasAudio": True},
            ]}],
        }
        sg, dg = server.call("POST", "/api/compose/draft", {
            "project": gap_proj, "at": 0, "span": 4.0, "total": 4.0, "height": 360,
        })
        wav_ok = False
        wav_msg = f"код {sg}"
        if sg == 200 and isinstance(dg, dict) and dg.get("audio"):
            sa, raw_wav = server.call("GET", dg["audio"])
            if sa == 200 and isinstance(raw_wav, (bytes, bytearray)):
                with wave.open(io.BytesIO(raw_wav)) as w:
                    sr, ch = w.getframerate(), w.getnchannels()
                    pcm = struct.unpack(f"<{w.getnframes() * ch}h", w.readframes(w.getnframes()))
                head_peak = max((abs(x) for x in pcm[:int(1.2 * sr * ch)]), default=0)
                body_peak = max((abs(x) for x in pcm[int(2.0 * sr * ch):int(3.5 * sr * ch)]), default=0)
                wav_ok = head_peak < 500 and body_peak > 500
                wav_msg = f"до клипа={head_peak}, в клипе={body_peak}"
            else:
                wav_msg = f"wav код {sa}"
        check("звук после пустого места и обрезки не пропадает", wav_ok, wav_msg)
        status, data = server.call("POST", "/api/compose/build", {
            "project": project, "output_dir": str(MEDIA / "монтаж"), "output_name": "Проверка",
            "render": {"video_codec": "h264", "speed_preset": "ultrafast", "crf": 30, "audio_codec": "aac"},
        })
        job = server.wait(data, limit=300) if status == 200 else {"status": f"отказ {status}: {str(data)[:200]}"}
        out = done_file(job)
        info = probe(out) if out else {}
        check("сборка монтажа: длина и звук", bool(out) and abs(duration(info) - 6) < 0.2 and stream(info, "audio") is not None,
              job.get("error") or str(job.get("status")) + (f", {duration(info):.2f} с" if out else ""))

        if out and out.is_file():
            import struct as _struct
            _raw = out.read_bytes()
            _pos, _atoms = 0, []
            while _pos + 8 <= len(_raw):
                _sz, _tp = _struct.unpack(">I4s", _raw[_pos : _pos + 8])
                if _sz == 1:
                    _sz = _struct.unpack(">Q", _raw[_pos + 8 : _pos + 16])[0]
                elif _sz == 0:
                    _sz = len(_raw) - _pos
                _atoms.append(_tp.decode("latin1"))
                if _sz < 8:
                    break
                _pos += _sz
            check("сборка монтажа MP4: оглавление в начале (faststart)",
                  "moov" in _atoms and "mdat" in _atoms and _atoms.index("moov") < _atoms.index("mdat"),
                  f"атомы: {_atoms}")

        tail_mp4 = MEDIA / "хвост.mp4"
        run([
            FFMPEG, "-v", "error", "-y",
            "-f", "lavfi", "-i", "color=c=#224466:s=320x240:r=25:d=2.0",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.2",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "96k", str(tail_mp4),
        ])
        st_tail, tail_info = server.call("GET", "/api/library/info?" + urllib.parse.urlencode({"path": str(tail_mp4)}))
        tail_media = tail_info.get("media") if isinstance(tail_info, dict) else None
        v_dur = (tail_media or {}).get("videoDuration")
        a_tracks = (tail_media or {}).get("audioTracks") or []
        a_dur = a_tracks[0].get("duration") if a_tracks else None
        check("probe отдаёт отдельные длины видео и звука (видно хвост)",
              st_tail == 200 and v_dur is not None and a_dur is not None
              and abs(v_dur - 2.0) < 0.15 and abs(a_dur - 1.2) < 0.15 and v_dur - a_dur > 0.5,
              f"код={st_tail}, videoDuration={v_dur}, audioDuration={a_dur}")

        status, _ = server.call("POST", "/api/compose/autosave", {"project": project, "savedAt": 123})
        status2, data = server.call("GET", "/api/compose/autosave")
        check("автосохранение монтажа файлом", status == 200 and status2 == 200
              and isinstance(data, dict) and data.get("savedAt") == 123 and data.get("project", {}).get("fps") == 30)

        status, data = server.call("GET", "/api/compose/ocr")
        check("OCR статус отвечает и перечисляет языки",
              status == 200 and isinstance(data, dict)
              and "ready" in data and "folder" in data and bool(data.get("languages")),
              f"код {status}")

        ef_proj = {
            "width": 640, "height": 360, "fps": 30, "quality": 360, "shape": "16:9", "turned": False, "custom": False,
            "tracks": [
                {"id": "ef_top", "kind": "video", "level": 1, "name": "Корректирующий", "clips": [
                    # blur в прямоугольнике
                    {"id": "ef1", "source": "", "kind": "effect", "start": 0.5, "duration": 2.0,
                     "size": 0.4, "sizeY": 0.25, "x": 0.5, "y": 0.5, "opacity": 1.0,
                     "fadeIn": 0.3, "fadeOut": 0.3,
                     "effects": [{"id": "b1", "type": "blur", "on": True, "params": {"strength": 10}}]},
                    # пустой корректирующий клип — не должен падать
                    {"id": "ef2", "source": "", "kind": "effect", "start": 2.6, "duration": 0.5,
                     "size": 0.3, "sizeY": 0.2, "x": 0.5, "y": 0.5, "effects": []},
                ]},
                {"id": "ef_delogo", "kind": "video", "level": 1, "name": "Ретушь", "clips": [
                    # delogo строго в левом верхнем углу x=0, y=0 — не должен падать
                    {"id": "ef3", "source": "", "kind": "effect", "start": 0.5, "duration": 2.0,
                     "size": 0.3, "sizeY": 0.2, "x": 0.15, "y": 0.1, "opacity": 1.0,
                     "effects": [{"id": "d1", "type": "delogo", "on": True,
                                  "params": {"left": 0, "top": 0, "width": 100, "height": 100, "show": 0}}]},
                ]},
                {"id": "ef_vid", "kind": "video", "level": 1, "name": "Видео", "clips": [
                    {"id": "v_ef", "source": str(media["video"]), "kind": "video", "start": 0.0, "duration": 3.5},
                ]},
            ],
        }
        s_ef_f, d_ef_f = server.call("POST", "/api/compose/frame", {"project": ef_proj, "at": 1.5, "preview_width": 640})
        check("корректирующий клип: кадр под иглой (blur + угловой delogo)",
              s_ef_f == 200 and isinstance(d_ef_f, bytes) and len(d_ef_f) > 1000, f"код {s_ef_f}")
        s_ef_d, d_ef_d = server.call("POST", "/api/compose/draft", {
            "project": ef_proj, "at": 0, "span": 3.5, "total": 3.5, "height": 360,
        })
        check("корректирующий клип: кусок просмотра с пустым, blur и угловым delogo",
              s_ef_d == 200 and isinstance(d_ef_d, dict) and abs(d_ef_d.get("span", 0) - 3.5) < 0.01,
              f"код {s_ef_d}: {str(d_ef_d)[:200]}")

        multi_fx_proj = {
            "width": 640, "height": 360, "fps": 30, "masterVolume": 1.0, "loudnorm": False,
            "tracks": [
                {"id": "mv", "kind": "video", "level": 0, "name": "Видео", "clips": [
                    {
                        "id": "mv1", "source": str(media["video"]), "kind": "video",
                        "start": 0.0, "duration": 2.0,
                        "effects": [
                            {"id": "d_rect", "type": "delogo", "on": True,
                             "params": {"left": 5, "top": 5, "width": 20, "height": 15, "shape": "rect"}},
                            {"id": "d_poly", "type": "delogo", "on": True,
                             "params": {"shape": "polygon", "left": 55, "top": 55, "width": 30, "height": 30,
                                        "points": "0.551,0.551;0.823,0.58;0.851,0.821;0.65,0.851;0.521,0.72"}},
                            {"id": "b1", "type": "blur", "on": True, "params": {"strength": 4}},
                            {"id": "b2", "type": "blur", "on": True, "params": {"strength": 8}},
                        ],
                        "anim": {
                            "fx.b1.strength": [{"t": 0.0, "v": 2.0}, {"t": 1.5, "v": 10.0}],
                            "fx.b2.strength": [{"t": 0.0, "v": 12.0}, {"t": 1.5, "v": 3.0}],
                        },
                    },
                ]},
            ],
        }
        s_mf_f, d_mf_f = server.call("POST", "/api/compose/frame", {"project": multi_fx_proj, "at": 1.0, "preview_width": 640})
        check("монтаж: два delogo (прямоугольник + полигон) и два blur с разными ключами — кадр",
              s_mf_f == 200 and isinstance(d_mf_f, bytes) and len(d_mf_f) > 1000, f"код {s_mf_f}")
        s_mf_d, d_mf_d = server.call("POST", "/api/compose/draft", {
            "project": multi_fx_proj, "at": 0, "span": 2.0, "total": 2.0, "height": 360,
        })
        check("монтаж: два delogo (прямоугольник + полигон) и два blur с разными ключами — видео",
              s_mf_d == 200 and isinstance(d_mf_d, dict) and abs(d_mf_d.get("span", 0) - 2.0) < 0.01,
              f"код {s_mf_d}: {str(d_mf_d)[:200]}")

        from app.core import effects as _fx
        dbl_mask = _fx._rasterize_polygon_mask(
            100, 100, [(10, 10), (90, 10), (90, 90), (10, 90), (10, 10), (90, 10), (90, 90), (10, 90)],
        )
        thin_mask = _fx._rasterize_polygon_mask(60, 4, [(4, 0), (56, 0), (56, 4), (4, 4)])
        check("полигон ретуши: самопересечение (nonzero) и тонкая полоса не исчезают",
              dbl_mask[50 * 100 + 50] > 200 and thin_mask[2 * 60 + 30] > 200,
              f"dbl={dbl_mask[50 * 100 + 50]}, thin={thin_mask[2 * 60 + 30]}")

        poly60_proj = {
            "width": 640, "height": 360, "fps": 60, "masterVolume": 1.0, "loudnorm": False,
            "tracks": [
                {"id": "p60", "kind": "video", "level": 0, "name": "Видео", "clips": [
                    {
                        "id": "p60_c", "source": str(media["video"]), "kind": "video",
                        "start": 0.0, "duration": 2.0,
                        "effects": [
                            {"id": "dp60", "type": "delogo", "on": True,
                             "params": {"shape": "polygon", "left": 20, "top": 20, "width": 30, "height": 30,
                                        "points": "0.2,0.2;0.5,0.2;0.5,0.5;0.2,0.5"}},
                        ],
                    },
                ]},
            ],
        }
        s_p60, d_p60 = server.call("POST", "/api/compose/draft", {
            "project": poly60_proj, "at": 0, "span": 2.0, "total": 2.0, "height": 360,
        })
        p60_frames = 0
        if s_p60 == 200 and isinstance(d_p60, dict) and d_p60.get("url"):
            sv60, raw60 = server.call("GET", d_p60["url"])
            if sv60 == 200 and isinstance(raw60, (bytes, bytearray)):
                p60_file = WORK / "poly60.mp4"
                p60_file.write_bytes(raw60)
                v_s60 = stream(probe(p60_file), "video") or {}
                p60_frames = int(v_s60.get("nb_frames") or 0)
        check("полигон ретуши на 60fps: не обрезает кадры до 25fps",
              p60_frames >= 115, f"код {s_p60}, кадров={p60_frames}")

        rot_mask_proj = {
            "width": 640, "height": 360, "fps": 30, "masterVolume": 1.0, "loudnorm": False,
            "tracks": [
                {"id": "rm", "kind": "video", "level": 0, "name": "Видео", "clips": [
                    {
                        "id": "rm_c", "source": str(media["video"]), "kind": "video",
                        "start": 0.0, "duration": 2.0,
                        "mask": {
                            "shape": "rect", "x": 0.5, "y": 0.5, "w": 0.4, "h": 0.15,
                            "angle": 45.0, "feather": 0.0, "showInside": True, "showOutside": False,
                            "effectsArea": "all", "on": True,
                        },
                    },
                ]},
            ],
        }
        s_rm, d_rm = server.call("POST", "/api/compose/frame", {
            "project": rot_mask_proj, "at": 0.5, "preview_width": 640,
        })
        from app.models import ClipMask as _ClipMask, ComposeClip as _ComposeClip
        rot_clip = _ComposeClip(
            id="rc", source="", kind="video", start=0.0, duration=1.0,
            mask=_ClipMask(
                shape="custom", x=0.5, y=0.5, w=0.5, h=0.1, angle=45.0,
                points=[(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)],
            ),
        )
        rot_buf = _fx.sequence_frame(rot_clip, 0.0, (100, 100))
        check("маска с поворотом 45°: кадр и своя форма крутятся по часовой стрелке",
              s_rm == 200 and isinstance(d_rm, bytes) and len(d_rm) > 1000
              and rot_buf[67 * 100 + 67] > 200 and rot_buf[33 * 100 + 67] == 0,
              f"код {s_rm}, cw={rot_buf[67 * 100 + 67]}, ccw={rot_buf[33 * 100 + 67]}")

        rich_proj = {
            "width": 640, "height": 360, "fps": 30, "masterVolume": 1.0, "loudnorm": False,
            "tracks": [
                {"id": "rt", "kind": "video", "level": 0, "name": "Текст", "clips": [
                    {
                        "id": "rt_c", "source": "", "kind": "text",
                        "start": 0.0, "duration": 2.0,
                        "text": "Большое красное слово",
                        "x": 0.5, "y": 0.5, "fontSize": 0.08,
                        "textColor": "#ffffff", "strokeOn": True, "stroke": 0.006,
                        "textSpans": [
                            {"start": 0, "end": 7, "color": "", "fontSize": 0.13},
                            {"start": 8, "end": 15, "color": "#ff3333", "fontSize": 0.06},
                        ],
                    },
                ]},
            ],
        }
        s_rich, d_rich = server.call("POST", "/api/compose/frame", {
            "project": rich_proj, "at": 0.5, "preview_width": 640,
        })
        check("разноцветные и разноразмерные слова (textSpans) внутри одной надписи рендерятся",
              s_rich == 200 and isinstance(d_rich, bytes) and len(d_rich) > 2500,
              f"код {s_rich}, байт={len(d_rich) if isinstance(d_rich, bytes) else 0}")

        # Проверка уменьшения высоты пустой строки через textSpans
        import asyncio as _asyncio, re as _re
        from app.models import ComposeClip as _RTClip, TextSpan as _TextSpan
        from app.core import binaries as _bin, compose as _comp

        async def _measure_empty_gap():
            c_big = _RTClip(
                id="gap_big", source="", kind="text", start=0.0, duration=1.0,
                text="ВЕРХ\n\nНИЗ", x=0.5, y=0.5, font_size=0.10, text_color="#ffffff",
                text_spans=[_TextSpan(start=0, end=4, color="#ff0000")],
            )
            c_small = _RTClip(
                id="gap_small", source="", kind="text", start=0.0, duration=1.0,
                text="ВЕРХ\n\nНИЗ", x=0.5, y=0.5, font_size=0.10, text_color="#ffffff",
                text_spans=[_TextSpan(start=5, end=6, font_size=0.015)],
            )
            heights = []
            for clp in (c_big, c_small):
                chain = await _comp._rich_text_chain(clp, 640, 360)
                proc = await _asyncio.create_subprocess_exec(
                    _bin.ffmpeg(), "-v", "info", "-f", "lavfi", "-i",
                    f"color=c=black:s=640x360:d=0.04,{chain},bbox=min_val=20",
                    "-frames:v", "1", "-f", "null", "-",
                    stdout=_asyncio.subprocess.DEVNULL, stderr=_asyncio.subprocess.PIPE,
                    creationflags=_bin.CREATE_NO_WINDOW, env=_bin.subprocess_env(),
                )
                _, err = await proc.communicate()
                m_box = _re.findall(r"y1:(\d+) y2:(\d+)", err.decode("utf-8", "replace"))
                heights.append(int(m_box[-1][1]) - int(m_box[-1][0]) if m_box else 0)
            return heights

        gap_heights = _asyncio.run(_measure_empty_gap())
        check("уменьшение размера пустой строки (textSpans) реально сжимает интервал в кадре",
              len(gap_heights) == 2 and gap_heights[0] > 0 and gap_heights[1] > 0 and gap_heights[1] < gap_heights[0] - 12,
              f"высота без сжатия={gap_heights[0]}px, со сжатой пустой строкой={gap_heights[1]}px")

        async def _measure_align_centers():
            centers = {}
            for al in ("left", "center", "right"):
                clp = _RTClip(
                    id=f"al_{al}", source="", kind="text", start=0.0, duration=1.0,
                    text="Hi\nVery Long Middle Line\nEnd", x=0.5, y=0.5,
                    font="Arial", font_size=0.08, text_color="#ffffff", align=al,
                )
                chain = _comp.text_filter(clp, 640, 360)
                proc = await _asyncio.create_subprocess_exec(
                    _bin.ffmpeg(), "-v", "info", "-f", "lavfi", "-i",
                    f"color=c=black:s=640x360:d=0.04,{chain},bbox=min_val=40",
                    "-frames:v", "1", "-f", "null", "-",
                    stdout=_asyncio.subprocess.DEVNULL, stderr=_asyncio.subprocess.PIPE,
                    creationflags=_bin.CREATE_NO_WINDOW, env=_bin.subprocess_env(),
                )
                _, err = await proc.communicate()
                m_x = _re.findall(r"x1:(\d+) x2:(\d+)", err.decode("utf-8", "replace"))
                centers[al] = (int(m_x[-1][0]) + int(m_x[-1][1])) / 2.0 if m_x else -1.0
            return centers

        al_centers = _asyncio.run(_measure_align_centers())
        check("смена выравнивания текста (left/center/right) не двигает сам блок в кадре",
              all(v > 0 for v in al_centers.values())
              and abs(al_centers["left"] - al_centers["center"]) <= 2.0
              and abs(al_centers["right"] - al_centers["center"]) <= 2.0,
              f"центры блока по x: {al_centers}")


def survive_crash(server: Server, media: dict[str, Path]) -> None:
    """Пачка, оборванная вылетом программы, продолжается после запуска."""
    folder = MEDIA / "после вылета"
    folder.mkdir(exist_ok=True)
    sources = []
    for number in range(3):
        copy = folder / f"кусок {number}.mp4"
        shutil.copy(media["video"], copy)
        sources.append(copy)
    for source in sources:
        # Медленный кодек: к моменту вылета первая задача ещё идёт.
        server.call("POST", "/api/export", {"source": str(source), "kind": "video",
                                            "video": {"speed_preset": "1", "crf": 30}})
    time.sleep(2.5)
    # Как выключение компьютера: программа и её ffmpeg обрываются разом, без
    # закрытия очереди. (При падении одной программы ffmpeg доживает сам, и
    # его файл до конца занят — тогда продолжение получит «(2)».)
    subprocess.run(["taskkill", "/F", "/T", "/PID", str(server.process.pid)], capture_output=True)
    server.process.wait(10)
    time.sleep(0.5)
    saved = DATA / "queue.json"
    check("незаконченные задачи записаны в файл", saved.exists())

    again = Server()
    try:
        status, data = again.call("GET", "/api/queue/leftover")
        check("после запуска предлагает продолжить", status == 200 and data.get("count", 0) >= 2,
              str(data)[:200])
        status, data = again.call("POST", "/api/queue/leftover/resume")
        check("продолжение поставило задачи", status == 200 and data.get("started", 0) >= 2 and not data.get("failed"),
              str(data)[:200])
        deadline = time.time() + 300
        while time.time() < deadline:
            _, jobs = again.call("GET", "/api/jobs")
            if jobs and all(job["status"] in {"done", "error", "canceled"} for job in jobs.get("jobs", [])):
                break
            time.sleep(0.5)
        results = sorted(p.name for p in (folder / "Обработанное").glob("*.mp4")) if (folder / "Обработанное").exists() else []
        check("все три файла готовы, огрызков и «(2)» нет",
              len(results) == 3 and not any("(" in name for name in results), ", ".join(results))
        time.sleep(1.5)  # очередь пишет файл с паузой в полсекунды
        _, data = again.call("GET", "/api/queue/leftover")
        check("после продолжения предлагать нечего", data.get("count") == 0 and not saved.exists())
    finally:
        again.stop()


# --- монтаж ----------------------------------------------------------------

def montage(media: dict[str, Path], kind: str = "basic") -> dict:
    """Пробные монтажи. ``basic`` — то, что собирает проверка сервера."""
    video = lambda cid, path, start, dur, **extra: {  # noqa: E731
        "id": cid, "kind": "video", "source": str(path), "start": start, "duration": dur, **extra}
    sound = lambda cid, path, start, dur, **extra: {  # noqa: E731
        "id": cid, "kind": "audio", "source": str(path), "start": start, "duration": dur, **extra}
    text = lambda cid, start, dur, words, **extra: {  # noqa: E731
        "id": cid, "kind": "text", "source": "", "start": start, "duration": dur, "text": words,
        "font": "Arial", "fontSize": 0.08, "y": 0.85, **extra}
    projects: dict[str, list[dict]] = {
        "basic": [
            {"id": "t", "kind": "video", "clips": [text("t1", 0.5, 2, "Проверка надписи")]},
            {"id": "v", "kind": "video", "clips": [
                video("v1", media["video"], 0, 3), video("v2", media["video2"], 3, 3)]},
            {"id": "a", "kind": "audio", "clips": [
                sound("a1", media["video"], 0, 3), sound("a2", media["video2"], 3, 3)]},
        ],
        "crossfade": [
            {"id": "v", "kind": "video", "clips": [
                video("v1", media["video"], 0, 3, fadeIn=0.5), video("v2", media["video2"], 2, 3, fadeOut=1)]},
            {"id": "a", "kind": "audio", "clips": [
                sound("a1", media["video"], 0, 3, volume=0.7), sound("a2", media["video2"], 2, 3, pan=0.5)]},
        ],
        "layers": [
            {"id": "top", "kind": "video", "clips": [
                {"id": "i1", "kind": "image", "source": str(media["image"]), "start": 0, "duration": 4,
                 "size": 0.35, "x": 0.8, "y": 0.2, "opacity": 0.8}]},
            {"id": "mid", "kind": "video", "clips": [
                {"id": "c1", "kind": "color", "source": "", "start": 0, "duration": 4, "color": "#2a9d8f",
                 "size": 0.5, "sizeY": 0.15, "x": 0.5, "y": 0.8, "radius": 0.03}]},
            {"id": "v", "kind": "video", "clips": [video("v1", media["video"], 0, 4, zoom=1.5)]},
        ],
        "effects": [
            {"id": "v", "kind": "video", "effects": [{"id": "tf", "type": "mono"}], "clips": [
                video("v1", media["video"], 0, 4, flipH=True, effects=[
                    {"id": "e1", "type": "blur", "params": {"strength": 6}},
                    {"id": "e2", "type": "lut", "params": {"look": "warm", "strength": 60}},
                    {"id": "e3", "type": "color", "params": {"brightness": 10, "contrast": 10}}])]},
        ],
        "subtitles": [
            {"id": "t", "kind": "video", "clips": [
                text("t1", 0, 2, "Слово за словом", stroke_on=True, stroke=0.004, highlights=[
                    {"start": 0, "end": 5, "color": "#ffd23f", "shownFrom": 0, "shownTo": 0.7},
                    {"start": 6, "end": 8, "color": "#ffd23f", "shownFrom": 0.7, "shownTo": 1.3},
                    {"start": 9, "end": 15, "color": "#ffd23f", "shownFrom": 1.3}]),
                text("t2", 2, 2, "Надпись с подложкой", box=True, boxColor="#000000", boxAlpha=0.7,
                     boxRadius=0.01, shadowOn=True, shadowX=0.003, shadowY=0.003)]},
            {"id": "v", "kind": "video", "clips": [video("v1", media["video"], 0, 4)]},
        ],
    }
    return {"width": 1280, "height": 720, "fps": 30, "tracks": projects[kind]}


def normalize(text: str) -> str:
    """Убирает из команды то, что зависит от машины и временной папки."""
    forms: list[tuple[str, str]] = []
    for path, label in ((MEDIA, "<MEDIA>"), (DATA, "<DATA>"), (Path(FFMPEG).parent, "<BIN>")):
        raw = str(path)
        posix = path.as_posix()
        for form in (raw, posix, posix.replace(":", "\\\\:"), posix.replace(":", "\\:")):
            forms.append((form, label))
    for form, label in sorted(forms, key=lambda item: -len(item[0])):
        text = text.replace(form, label)
    text = re.sub(r"[0-9a-f]{16,40}", "<HASH>", text)
    return text


async def golden_commands(media: dict[str, Path]) -> dict[str, str]:
    from app import config
    from app.core import compose
    from app.models import ComposeProject

    # Пробные файлы — в рабочей папке: монтаж берёт только файлы из рабочих.
    # Сервер к этому времени остановлен, писать настройки можно.
    config.update({"workspaces": [str(MEDIA)], "active_workspace": str(MEDIA)})
    found: dict[str, str] = {}
    for kind in ("crossfade", "layers", "effects", "subtitles"):
        for mode in ("preview", "final"):
            project = await compose.prepare(ComposeProject.model_validate(montage(media, kind)), skip_missing=False, lost=[])
            width, height = (640, 360) if mode == "preview" else (1280, 720)
            await compose.prepare_fills(project, width, height, at=0, span=4)
            args = compose.build_segment(
                project, DATA / "golden.mp4", at=0, span=4, width=width, height=height, preview=mode == "preview",
                codec=None if mode == "preview" else ["-c:v", "libx264", "-crf", "20", "-c:a", "aac"],
            )
            lines = []
            for item in args[1:]:
                if item.endswith(".txt") and Path(item).exists():
                    lines.append("<FILE>\n" + Path(item).read_text("utf-8").replace(";", ";\n") + "\n</FILE>")
                else:
                    lines.append(item)
            found[f"{kind}-{mode}"] = normalize("\n".join(lines)) + "\n"
            # Собирается ли эта команда на самом деле: образец без сборки
            # ничего не стоит.
            out = run(args)
            check(f"монтаж «{kind}» ({mode}) собирается", out.returncode == 0,
                  out.stderr.decode("utf-8", "replace").strip().splitlines()[-1] if out.returncode else "")
    return found


async def audio_effect_checks() -> None:
    """Звуковые эффекты монтажа меняют звук так, как обещают: меряем громкость
    собранного звука против того же звука без эффекта."""
    from app.core import compose
    from app.models import ComposeProject

    base = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y"]
    sounds = {
        "bass": ("sine=f=100:d=3", "anull"),
        "loud": ("sine=f=440:d=3", "volume=7"),
        "hush": ("anoisesrc=d=3:a=0.001", "anull"),
        "hiss": ("anoisesrc=d=3:a=0.3:c=white", "anull"),
    }
    for name, (source, shape) in sounds.items():
        run(base + ["-f", "lavfi", "-i", source, "-af", shape, "-ar", "48000", str(MEDIA / f"fx-{name}.wav")])
    cases = [
        ("eq", "bass", {"low": 9}, lambda before, after: after > before + 4, "низы +9 дБ — громче"),
        ("compressor", "loud", {"threshold": -18, "ratio": 4, "makeup": 4}, lambda before, after: after < before - 3, "громкое — тише"),
        ("gate", "hush", {"threshold": -45}, lambda before, after: after < before - 10, "тихий шум — глушится"),
        ("deesser", "hiss", {"strength": 60}, lambda before, after: after < before - 3, "шипение — тише"),
    ]
    for kind, sound, params, good, what in cases:
        loud: list[float] = []
        for effects in ([], [{"id": "fx", "type": kind, "params": params}]):
            model = {"width": 640, "height": 360, "fps": 30, "tracks": [{"id": "a", "kind": "audio", "clips": [
                {"id": "a1", "kind": "audio", "source": str(MEDIA / f"fx-{sound}.wav"), "start": 0, "duration": 3,
                 "effects": effects}]}]}
            project = await compose.prepare(ComposeProject.model_validate(model), skip_missing=False, lost=[])
            target = DATA / f"fx-{kind}-{len(effects)}.wav"
            args = compose.build_segment(project, target, at=0, span=3, width=640, height=360, preview=False,
                                         codec=["-c:a", "pcm_s16le"], audio_only=True)
            out = run(args)
            if out.returncode:
                check(f"звуковой эффект «{kind}» собирается", False,
                      out.stderr.decode("utf-8", "replace").strip().splitlines()[-1])
                break
            loud.append(loudness(target))
        else:
            check(f"звуковой эффект «{kind}»: {what}", good(*loud), f"{loud[0]:.1f} → {loud[1]:.1f} дБ")

    # Уход через весь клип: прежде затухание упиралось в половину клипа, а
    # дольше 30 секунд модель не принимала вовсе.
    long_fade = ComposeProject.model_validate({"width": 640, "height": 360, "fps": 30, "tracks": [
        {"id": "a", "kind": "audio", "clips": [{"id": "a1", "kind": "audio", "source": "x.wav",
                                                "start": 0, "duration": 60, "fadeOut": 60}]}]})
    check("затухание длиннее 30 секунд принимается", long_fade.tracks[0].clips[0].fade_out == 60)
    loud = []
    for fade in (0, 3):
        model = {"width": 640, "height": 360, "fps": 30, "tracks": [{"id": "a", "kind": "audio", "clips": [
            {"id": "a1", "kind": "audio", "source": str(MEDIA / "fx-loud.wav"), "start": 0, "duration": 3,
             "fadeOut": fade}]}]}
        project = await compose.prepare(ComposeProject.model_validate(model), skip_missing=False, lost=[])
        target = DATA / f"fade-whole-{fade}.wav"
        run(compose.build_segment(project, target, at=0, span=3, width=640, height=360, preview=False,
                                  codec=["-c:a", "pcm_s16le"], audio_only=True))
        loud.append(loudness(target))
    check("уход через весь клип слышен", loud[1] < loud[0] - 2.4, f"{loud[0]:.1f} → {loud[1]:.1f} дБ")

    # Обработка: уход ровно во весь отрезок прежде молча выбрасывался.
    from app.core import encode
    from app.models import AudioOptions, VideoOptions

    picture = encode.build_video_filters(VideoOptions(fade_out=4), None, duration=4)
    sound = encode.build_audio_filters(AudioOptions(fade_out=4), duration=4)
    check("обработка: уход во весь отрезок в команде",
          any(item.startswith("fade=t=out") for item in picture)
          and any(item.startswith("afade=t=out") for item in sound), f"{picture} {sound}")


def golden_checks(media: dict[str, Path], update: bool) -> None:
    import asyncio

    print("\n== Команды сборки монтажа")
    found = asyncio.run(golden_commands(media))
    asyncio.run(audio_effect_checks())
    GOLDEN.mkdir(exist_ok=True)
    for name, text in found.items():
        target = GOLDEN / f"{name}.txt"
        if update or not target.exists():
            target.write_text(text, encoding="utf-8", newline="\n")
            check(f"образец «{name}» записан", True)
            continue
        same = target.read_text("utf-8") == text
        if not same:
            (WORK / f"{name}.new.txt").write_text(text, encoding="utf-8", newline="\n")
        check(f"команда «{name}» как в образце", same,
              f"новая — в {WORK / (name + '.new.txt')}; если так и задумано — --update")


def failure_checks() -> None:
    """Ошибки загрузчиков: код ответа сайта узнаётся на любом сайте, а
    объяснение идёт отдельно от вывода загрузчика."""
    from app.core import binaries, download

    print("\n== Объяснения ошибок загрузки")
    reddit = ("[cookies][info] Extracted 392 cookies from Firefox\n"
              "[reddit][error] HttpError: '403 Blocked' for 'https://www.reddit.com/r/a/s/b'")
    cases = [
        (reddit, 403),
        ("ERROR: [vk] 1: Unable to download webpage: HTTP Error 404: Not Found", 404),
        ("[twitter][error] HttpError: '429 Too Many Requests' for 'https://x.com/a'", 429),
        ("ERROR: unable to download video data: HTTP Error 503: Service Unavailable", 503),
        ("ERROR: [generic] https://site.com/video_403_cut.mp4 Unable to extract title", None),
    ]
    for text, code in cases:
        check(f"код ответа {code} узнаётся", download.http_status(text) == code, text.splitlines()[-1])
    error = download.failure(reddit)
    check("объяснение 403 — отдельно от вывода",
          getattr(error, "hint", "").startswith("Сайт отказал в доступе") and str(error) == reddit,
          str(getattr(error, "hint", None))[:80])

    check("обновление yt-dlp идёт с extra [default]",
          binaries.upgrade_package("yt-dlp") == "yt-dlp[default]"
          and binaries.upgrade_package("gallery-dl") == "gallery-dl")

    req_lines = [
        "yt-dlp-ejs==0.8.0; extra == 'pin'",
        "yt-dlp-ejs==0.9.0; extra == 'default'",
    ]
    check("требование yt-dlp-ejs берётся с приоритетом default",
          binaries._required_ejs(req_lines) == ("==", "0.9.0")
          and binaries._required_ejs(["yt-dlp-ejs>=0.9.0"]) == (">=", "0.9.0"),
          str(binaries._required_ejs(req_lines)))

    check("проверка совместимости версий yt-dlp-ejs",
          binaries._ejs_version_ok("0.9.0", "==", "0.9.0")
          and not binaries._ejs_version_ok("0.8.0", "==", "0.9.0")
          and not binaries._ejs_version_ok(None, "==", "0.9.0")
          and binaries._ejs_version_ok("0.10.0", ">=", "0.9.0")
          and not binaries._ejs_version_ok("0.8.0", ">=", "0.9.0"))

    check("в текущем окружении yt-dlp и yt-dlp-ejs совместимы",
          binaries.ejs_mismatch() is None,
          str(binaries.ejs_mismatch()))

    fmt_err = "ERROR: [youtube] 4Wzp88raXGE: Requested format is not available. Use --list-formats for a list of available formats"
    orig_mismatch = binaries.ejs_mismatch
    try:
        binaries.ejs_mismatch = lambda: ("0.8.0", "0.9.0", "yt-dlp-ejs==0.9.0")
        explained = download.failure(fmt_err)
        check("при рассинхроне yt-dlp-ejs форматная ошибка объясняется",
              isinstance(explained, download.ExplainedFailure)
              and "yt-dlp-ejs" in getattr(explained, "hint", ""),
              str(getattr(explained, "hint", None))[:80])

        binaries.ejs_mismatch = lambda: None
        plain = download.failure(fmt_err)
        check("без рассинхрона yt-dlp-ejs форматная ошибка не подменяется",
              not isinstance(plain, download.ExplainedFailure) and str(plain) == fmt_err,
              str(type(plain)))
    finally:
        binaries.ejs_mismatch = orig_mismatch


def subtitle_download_checks() -> None:
    """Офлайн-проверки загрузки субтитров: без автоперевода tlang= и с честным сообщением."""
    import asyncio
    from app.core import download
    from app.core.jobs import Job, JobContext, manager

    print("\n== Субтитры при скачивании")
    out_dir = WORK / "subs-test"
    out_dir.mkdir(parents=True, exist_ok=True)
    info_dir = WORK / "subs-info"
    info_dir.mkdir(parents=True, exist_ok=True)
    print_file = WORK / "subs-print.txt"

    for m in ("subtitles", "video"):
        args = download.build_ytdlp_args(
            "https://youtu.be/i1L6jrFmuGw", out_dir,
            mode=m, max_height=1080, audio_format="opus",
            print_file=print_file, subtitles="ru",
            subtitles_file=(m == "subtitles"), subtitles_embed=(m != "subtitles"),
            info_dir=info_dir,
        )
        readable = download._readable_args(args)
        check(f"режим {m}: без --write-auto-subs и со скрытым infojson",
              "--write-subs" in args
              and "--write-auto-subs" not in args
              and "--write-info-json" in args
              and f"infojson:{info_dir}" in args
              and "--write-info-json" not in readable
              and "infojson:" not in readable,
              readable)

    check("tlang= в ссылке распознаётся как автоперевод",
          download._is_translated_caption([
              {"ext": "vtt", "url": "https://www.youtube.com/api/timedtext?v=abc&lang=en&tlang=ru&fmt=vtt"}
          ])
          and not download._is_translated_caption([
              {"ext": "vtt", "url": "https://www.youtube.com/api/timedtext?v=abc&lang=ru&fmt=vtt"}
          ]))

    en_video_info = {
        "subtitles": {},
        "automatic_captions": {
            "en-orig": [{"ext": "vtt", "url": "https://www.youtube.com/api/timedtext?v=abc&lang=en"}],
            "en": [{"ext": "vtt", "url": "https://www.youtube.com/api/timedtext?v=abc&lang=en"}],
            "ru": [{"ext": "vtt", "url": "https://www.youtube.com/api/timedtext?v=abc&lang=en&tlang=ru"}],
            "de": [{"ext": "vtt", "url": "https://www.youtube.com/api/timedtext?v=abc&lang=en&tlang=de"}],
        },
    }
    ru_video_info = {
        "subtitles": {},
        "automatic_captions": {
            "ru-orig": [{"ext": "vtt", "url": "https://www.youtube.com/api/timedtext?v=abc&lang=ru"}],
            "ru": [{"ext": "vtt", "url": "https://www.youtube.com/api/timedtext?v=abc&lang=ru"}],
            "en": [{"ext": "vtt", "url": "https://www.youtube.com/api/timedtext?v=abc&lang=ru&tlang=en"}],
        },
    }
    ru_manual_info = {
        "subtitles": {"ru": [{"ext": "vtt", "url": "https://www.youtube.com/api/timedtext?v=abc&lang=ru"}]},
        "automatic_captions": ru_video_info["automatic_captions"],
    }
    other_site_info = {
        "subtitles": {},
        "automatic_captions": {
            "ru": [{"ext": "vtt", "url": "https://example.com/subs/ru.vtt"}],
        },
    }

    check("англоязычное видео + запрос ru -> автоперевод и английские не берутся",
          download._native_auto_sub_langs(en_video_info, "ru") == [],
          str(download._native_auto_sub_langs(en_video_info, "ru")))
    check("русскоязычное видео без ручных сабов + запрос ru -> берётся родной ru-orig",
          download._native_auto_sub_langs(ru_video_info, "ru") == ["ru-orig"],
          str(download._native_auto_sub_langs(ru_video_info, "ru")))
    check("видео с ручными ru-сабами -> второй проход по автосабам не нужен",
          download._native_auto_sub_langs(ru_manual_info, "ru") == [],
          str(download._native_auto_sub_langs(ru_manual_info, "ru")))
    check("запрос all берёт только родные субтитры, отбрасывая переводы",
          download._native_auto_sub_langs(en_video_info, "all") == ["en-orig"],
          str(download._native_auto_sub_langs(en_video_info, "all")))
    check("сторонний сайт с родными auto ru без -orig -> берётся ru",
          download._native_auto_sub_langs(other_site_info, "ru") == ["ru"],
          str(download._native_auto_sub_langs(other_site_info, "ru")))

    check("сообщение об отсутствии субтитров читаемое",
          download.missing_subtitles_message("ru") == "У видео не было русских субтитров"
          and download.missing_subtitles_message("en") == "У видео не было английских субтитров"
          and download.missing_subtitles_message("all") == "У видео не было субтитров")

    video_path = out_dir / "sample.mp4"
    video_path.write_bytes(b"fake")
    en_sub = out_dir / "sample.en.srt"
    en_sub.write_text("1\n00:00:00,000 --> 00:00:01,000\nHi\n", encoding="utf-8")
    job = Job(id="sub-test", kind="download", title="sample")
    ctx = JobContext(job, manager)
    asyncio.run(download._finish_subtitles(ctx, [video_path], "ru", None, False, True))
    check("_finish_subtitles не трогает чужой язык и отмечает отсутствие русских сабов",
          en_sub.exists()
          and job.meta.get("subtitlesMissing") == "У видео не было русских субтитров",
          str(job.meta))


def ocr_checks() -> None:
    """Офлайн-проверки логики OCR: трекинг, отсев вотермарок и сборка черновика."""
    from app.core import ocr
    from app.models import ComposeProject

    print("\n== OCR: трекинг, вотермарки и черновик")
    fps = 24.0
    W, H = 1920, 1080
    frames = [
        {"frame": 0, "blocks": [
            {"text": "Hello world!", "box": [600, 960, 1320, 1010], "score": 0.95, "lines": 1, "f0": 0, "f1": 5},
            {"text": "Top title", "box": [700, 40, 1220, 90], "score": 0.92, "lines": 1, "f0": 0, "f1": 5},
        ]},
        {"frame": 6, "blocks": [
            {"text": "Hello world!", "box": [604, 962, 1324, 1012], "score": 0.96, "lines": 1, "f0": 6, "f1": 11},
            {"text": "Top title", "box": [700, 40, 1220, 90], "score": 0.91, "lines": 1, "f0": 6, "f1": 11},
        ]},
        # пропуск 1 опорного кадра (кадр 12 пустой — 6 кадров < max_gap_sec 0.45с)
        {"frame": 18, "blocks": [
            {"text": "Hello world", "box": [602, 961, 1322, 1011], "score": 0.90, "lines": 1, "f0": 18, "f1": 23},
        ]},
        # однокадровая вспышка шума короче min_duration с низким score
        {"frame": 30, "blocks": [
            {"text": "x", "box": [100, 100, 120, 120], "score": 0.60, "lines": 1, "f0": 30, "f1": 30},
        ]},
        # 2-кадровый блик из 1-2 символов с высоким score — тоже должен отсеиваться
        {"frame": 40, "blocks": [
            {"text": "0", "box": [400, 300, 420, 320], "score": 0.95, "lines": 1, "f0": 40, "f1": 41},
        ]},
        # одиночный опорный кадр (_obs == 1) с раздутым интервалом 6 кадров (0.292 с) — отсеивается
        {"frame": 60, "blocks": [
            {"text": "8", "box": [400, 300, 425, 330], "score": 0.92, "lines": 1, "f0": 60, "f1": 66},
            {"text": "AI", "box": [500, 300, 560, 340], "score": 0.96, "lines": 1, "f0": 60, "f1": 66},
        ]},
        # ложный гигантский бокс с "AI" 1400x380 даже на двух опорных кадрах — отсеивается
        {"frame": 80, "blocks": [
            {"text": "AI", "box": [200, 200, 1600, 580], "score": 0.95, "lines": 1, "f0": 80, "f1": 85},
        ]},
        {"frame": 86, "blocks": [
            {"text": "AI", "box": [200, 200, 1600, 580], "score": 0.95, "lines": 1, "f0": 86, "f1": 90},
        ]},
        # 2-кадровый одиночный символ "8" (0.29 с) и неуверенный фоновый текстурный шум — отсеиваются
        {"frame": 92, "blocks": [
            {"text": "8", "box": [1174, 868, 1233, 918], "score": 0.92, "lines": 1, "f0": 92, "f1": 92},
            {"text": "XS", "box": [630, 807, 720, 848], "score": 0.69, "lines": 1, "f0": 92, "f1": 92},
            {"text": "WAMAMH", "box": [1296, 610, 1432, 711], "score": 0.58, "lines": 1, "f0": 92, "f1": 92},
        ]},
        {"frame": 98, "blocks": [
            {"text": "8", "box": [1176, 868, 1234, 918], "score": 0.91, "lines": 1, "f0": 98, "f1": 98},
            {"text": "XS", "box": [632, 807, 720, 848], "score": 0.70, "lines": 1, "f0": 98, "f1": 98},
            {"text": "WAMAMH", "box": [1296, 610, 1432, 711], "score": 0.59, "lines": 1, "f0": 98, "f1": 98},
        ]},
        {"frame": 104, "blocks": [
            {"text": "WAMAMH", "box": [1296, 610, 1432, 711], "score": 0.58, "lines": 1, "f0": 104, "f1": 104},
        ]},
        # нормальная короткая реплика "Да!" на 2+ опорных кадрах — остаётся
        {"frame": 120, "blocks": [
            {"text": "Да!", "box": [900, 960, 990, 1010], "score": 0.95, "lines": 1, "f0": 120, "f1": 125},
        ]},
        {"frame": 126, "blocks": [
            {"text": "Да!", "box": [901, 960, 991, 1010], "score": 0.96, "lines": 1, "f0": 126, "f1": 130},
        ]},
    ]
    merged = ocr.merge_frame_tracks(frames, fps, W, H, max_gap_sec=0.45, min_duration=0.18)
    by_txt = {e["text"]: (e["f0"], e["f1"]) for e in merged}
    check("трекинг склеил дрожащие дубли, отсеял 1-кадровые 8/AI и гигантские боксы, оставил «Да!»",
          len(merged) == 3 and by_txt.get("Hello world!") == (0, 23)
          and by_txt.get("Top title") == (0, 11) and by_txt.get("Да!") == (120, 130),
          str([(e["text"], e["f0"], e["f1"]) for e in merged]))

    events = [
        {"i": 0, "start": 0.0, "end": 12.0, "f0": 0, "f1": 287, "lines": 1, "box": [30, 30, 260, 70], "text": "WaterMark"},
        {"i": 1, "start": 1.0, "end": 2.5, "f0": 24, "f1": 59, "lines": 1, "box": [40, 40, 200, 75], "text": "Bounce"},
        {"i": 2, "start": 4.0, "end": 5.5, "f0": 96, "f1": 131, "lines": 1, "box": [1400, 50, 1580, 85], "text": "Bounce"},
        {"i": 3, "start": 7.0, "end": 8.5, "f0": 168, "f1": 203, "lines": 1, "box": [900, 500, 1080, 535], "text": "Bounce"},
        {"i": 4, "start": 2.0, "end": 3.5, "f0": 48, "f1": 83, "lines": 1, "box": [50, 900, 260, 935], "text": "@test_channel"},
        {"i": 5, "start": 6.0, "end": 7.5, "f0": 144, "f1": 179, "lines": 1, "box": [50, 900, 260, 935], "text": "@test_channel"},
        {"i": 6, "start": 1.0, "end": 3.0, "f0": 24, "f1": 71, "lines": 1, "box": [500, 980, 1420, 1012], "text": "Normal line one"},
        {"i": 7, "start": 3.083, "end": 5.0, "f0": 74, "f1": 119, "lines": 1, "box": [500, 980, 1420, 1012], "text": "Normal line two"},
        {"i": 8, "start": 3.5, "end": 4.5, "f0": 84, "f1": 107, "lines": 1, "box": [600, 80, 1300, 112], "text": "Simultaneous top"},
        # правый @handle и субтитр с прилипшим хвостом вотермарки
        {"i": 9, "start": 8.0, "end": 9.5, "f0": 192, "f1": 227, "lines": 1, "box": [1625, 975, 1870, 1015], "text": "@ZeyHashimoto"},
        {"i": 10, "start": 11.0, "end": 12.5, "f0": 264, "f1": 299, "lines": 1, "box": [1625, 975, 1870, 1015], "text": "@ZeyHashimoto"},
        {"i": 11, "start": 9.6, "end": 10.9, "f0": 230, "f1": 261, "lines": 2, "box": [235, 920, 1870, 1020],
         "text": "I didn't mean—\nI didn't know it was that kind of spell!yHashimoto"},
    ]
    marked = ocr.detect_watermarks(events, 20.0, W, H)
    reasons = {e["i"]: (e["watermark"], e["watermarkReason"]) for e in marked}
    by_id = {e["i"]: e for e in marked}
    check("статичная, плавающая вотермарки и @handle помечены, обычные — нет",
          reasons[0] == (True, "static")
          and reasons[1] == (True, "floating")
          and reasons[4] == (True, "handle")
          and reasons[9] == (True, "handle")
          and not reasons[6][0] and not reasons[7][0] and not reasons[8][0] and not reasons[11][0],
          str(reasons))
    check("прилипший к субтитру хвост @handle обрезан и бокс выровнен",
          by_id[11]["text"].endswith("spell!") and by_id[11]["box"][2] <= 1700,
          str((by_id[11]["text"], by_id[11]["box"])))

    # Статичная мем-шапка (даже короче 45 символов и на весь ролик) не должна
    # отфильтровываться как вотермарка, в отличие от @ника в углу.
    meme_marked = ocr.detect_watermarks([
        {"i": 0, "start": 0.07, "end": 10.0, "f0": 2, "f1": 300, "lines": 3,
         "box": [105, 169, 614, 367], "text": '"Bro, let\'s start\na Minecraft server"\nDay 1:'},
        {"i": 1, "start": 0.07, "end": 10.0, "f0": 2, "f1": 300, "lines": 1,
         "box": [551, 441, 682, 462], "text": "@berserk_grindset"},
    ], 10.1, 720, 1280)
    check(
        "статичная мем-шапка на весь ролик не помечается как вотермарка, а @ник — помечается",
        not meme_marked[0]["watermark"] and meme_marked[1]["watermark"] and meme_marked[1]["watermarkReason"] == "handle",
        str([(e["text"], e["watermark"], e["watermarkReason"]) for e in meme_marked]),
    )

    # Смена числа или слова в конце длинной шапки (сходство >95%) должна делить реплику на две.
    change_frames = [
        {"frame": f, "blocks": [{"text": '"Bro, let\'s start\na Minecraft server"\nDay 1:', "box": [105, 169, 614, 365], "score": 0.99, "f0": f, "f1": f}]}
        for f in (8, 16, 24, 32)
    ] + [
        {"frame": f, "blocks": [{"text": '"Bro, let\'s start\na Minecraft server"\nDay 13:', "box": [105, 169, 614, 365], "score": 0.99, "f0": f, "f1": f}]}
        for f in (40, 48, 56, 64)
    ]
    change_evs = ocr.merge_frame_tracks(change_frames, 30.0, 720, 1280)
    word_frames = [
        {"frame": f, "blocks": [{"text": '"Bro, let\'s start\na Minecraft server"\nDay one:', "box": [105, 169, 614, 365], "score": 0.99, "f0": f, "f1": f}]}
        for f in (8, 16, 24, 32)
    ] + [
        {"frame": f, "blocks": [{"text": '"Bro, let\'s start\na Minecraft server"\nDay two:', "box": [105, 169, 614, 365], "score": 0.99, "f0": f, "f1": f}]}
        for f in (40, 48, 56, 64)
    ]
    word_evs = ocr.merge_frame_tracks(word_frames, 30.0, 720, 1280)
    check(
        "OCR разделяет длинную надпись при смене цифры («Day 1» → «Day 13») или слова («Day one» → «Day two»)",
        len(change_evs) == 2 and "Day 1:" in change_evs[0]["text"] and "Day 13:" in change_evs[1]["text"]
        and len(word_evs) == 2 and "Day one:" in word_evs[0]["text"] and "Day two:" in word_evs[1]["text"],
        str(([e["text"] for e in change_evs], [e["text"] for e in word_evs])),
    )

    built = ocr.build_draft_project(
        MEDIA / "ролик.mp4" if (MEDIA / "ролик.mp4").exists() else Path("sample.mp4"),
        {"W": W, "H": H, "fps": fps, "duration": 20.0, "audio": True},
        marked,
        {"ignore_watermarks": True, "bridge_gap_frames": 2},
    )
    proj = built["project"]
    validated = ComposeProject.model_validate(proj)
    track_names = [t["name"] for t in proj["tracks"]]
    check("черновик валиден, 2 дорожки, пауза в 2 кадра склеена, вотермарки убраны",
          validated.width == W and built["lanes"] == 2 and built["bridgedGaps"] == 1
          and "Текст 2" in track_names and "Заливка 2" in track_names
          and sum(len(t["clips"]) for t in proj["tracks"] if t["name"].startswith("Текст")) == 4
          and built["fontPx"] < 60,
          f"fontPx={built['fontPx']}, lanes={built['lanes']}, gaps={built['bridgedGaps']}, tracks={track_names}")

    built_retouch = ocr.build_draft_project(
        MEDIA / "ролик.mp4" if (MEDIA / "ролик.mp4").exists() else Path("sample.mp4"),
        {"W": W, "H": H, "fps": fps, "duration": 20.0, "audio": True},
        marked,
        {"ignore_watermarks": True, "bridge_gap_frames": 2, "cover_mode": "retouch"},
    )
    retouch_clips = [
        c for t in built_retouch["project"]["tracks"] for c in t["clips"] if c.get("kind") == "effect"
    ]
    retouch_ok = bool(retouch_clips) and all(
        c["size"] == 1 and c["sizeY"] == 0 and c["x"] == 0.5 and c["y"] == 0.5
        and len(c["effects"]) == 1 and c["effects"][0]["type"] == "delogo"
        and 0 < c["effects"][0]["params"]["width"] < 100
        and 0 < c["effects"][0]["params"]["height"] < 100
        and c["effects"][0]["params"].get("show") == 1
        for c in retouch_clips
    )
    check(
        "OCR retouch создаёт корректирующий слой во весь кадр, а область задаёт в delogo",
        retouch_ok,
        str(retouch_clips[:1]),
    )

    from app.core import ocr_worker

    geom = ocr_worker._region_geometry(W, H, [0.0, 0.65, 1.0, 1.0])
    check("область «Нижняя часть» строит crop до scale начиная с 0.65*H",
          geom["ox"] == 0 and geom["oy"] == 702 and geom["cw"] == 1920 and geom["ch"] == 378
          and geom["vf"] == "crop=1920:378:0:702,scale=1280:252",
          str(geom))

    clustered_bad = ocr_worker._cluster_lines([
        {"text": "Heh, that's our Draco.", "box": [672, 962, 1245, 1028], "score": 0.99},
        {"text": "16", "box": [920, 1032, 970, 1076], "score": 0.92},
    ], W)
    clustered_ok = ocr_worker._cluster_lines([
        {"text": "Heh, that's our Draco.", "box": [672, 962, 1245, 1028], "score": 0.99},
        {"text": "No!", "box": [890, 1032, 1020, 1076], "score": 0.95},
    ], W)
    check("короткий числовой мусор не приклеивается к нормальной строке, а реальная вторая строка склеивается",
          len(clustered_bad) == 2 and clustered_bad[0]["text"] == "Heh, that's our Draco."
          and len(clustered_ok) == 1 and clustered_ok[0]["text"] == "Heh, that's our Draco.\nNo!",
          str((clustered_bad, clustered_ok)))

    h_merged = ocr_worker._cluster_lines([
        {"text": "Of course I am,", "box": [668, 963, 1030, 1031], "score": 0.99},
        {"text": "Goyle.", "box": [1048, 966, 1245, 1030], "score": 0.98},
        {"text": "@ZeyHashimoto", "box": [1320, 968, 1550, 1020], "score": 0.99},
    ], W)
    check("разорванная строка на одном уровне склеивается горизонтально, а правый @handle остаётся отдельно",
          len(h_merged) == 2 and h_merged[0]["text"] == "Of course I am, Goyle."
          and h_merged[1]["text"] == "@ZeyHashimoto",
          str(h_merged))

    nested_frames = [
        {"frame": 0, "blocks": [
            {"text": "Of course I am, Goyle.", "box": [668, 963, 1245, 1032], "score": 0.99, "f0": 0, "f1": 5},
            {"text": "Top subtitle", "box": [700, 60, 1220, 110], "score": 0.96, "f0": 0, "f1": 5},
        ]},
        {"frame": 6, "blocks": [
            {"text": "Of course I am, Goyle.", "box": [668, 963, 1245, 1032], "score": 0.99, "f0": 6, "f1": 11},
            {"text": "Top subtitle", "box": [700, 60, 1220, 110], "score": 0.96, "f0": 6, "f1": 11},
        ]},
        {"frame": 12, "blocks": [
            {"text": "Of course I am, Goyle.", "box": [668, 963, 1245, 1032], "score": 0.99, "f0": 12, "f1": 17},
            {"text": ",Goyle.", "box": [1044, 966, 1245, 1031], "score": 0.96, "f0": 12, "f1": 17},
        ]},
        {"frame": 18, "blocks": [
            {"text": "Of course I am, Goyle.", "box": [668, 963, 1245, 1032], "score": 0.99, "f0": 18, "f1": 23},
            {"text": ",Goyle.", "box": [1044, 966, 1245, 1031], "score": 0.96, "f0": 18, "f1": 23},
        ]},
    ]
    nested_res = ocr.merge_frame_tracks(nested_frames, fps, W, H, max_gap_sec=0.45, min_duration=0.18)
    nested_txts = [e["text"] for e in nested_res]
    check("вложенный дубль «Goyle.» внутри «Of course I am, Goyle.» отбрасывается, а верхняя реплика остаётся",
          len(nested_txts) == 2 and set(nested_txts) == {"Of course I am, Goyle.", "Top subtitle"},
          str(nested_txts))

    st_ocr = ocr.status()
    dml_ok = True
    if st_ocr.get("installed"):
        pkg = str(ocr._packages_dir())
        if pkg not in sys.path:
            sys.path.insert(0, pkg)
        dml_params, is_dml = ocr_worker._build_engine_params("ru", str(ocr._models_dir()), use_gpu=True)
        dml_ok = (
            dml_params.get("Det.limit_side_len") == 960
            and "EngineConfig.onnxruntime.dml_ep_cfg" not in dml_params
            and (not is_dml or dml_params.get("EngineConfig.onnxruntime.use_dml") is True)
        )
    check("OCR статус и DirectML-параметры: поля gpu/gpuCapable есть, dml_ep_cfg не ломает провайдер",
          isinstance(st_ocr.get("gpu"), bool) and isinstance(st_ocr.get("gpuCapable"), bool) and dml_ok,
          str(st_ocr))

    from types import SimpleNamespace

    class _FakeFrame:
        shape = (120, 300, 3)
        size = 108000

        def __getitem__(self, _slice):
            return self

    class _StatefulRapidMock:
        def __init__(self) -> None:
            self.use_det = True

        def __call__(self, img, use_det=None, use_cls=None, use_rec=None):
            if use_det is not None:
                self.use_det = use_det
            if not self.use_det:
                # Имитация rapidocr TextRecOutput: поля .boxes нет вообще.
                return SimpleNamespace(txts=("I told you.",), scores=(0.95,))
            return SimpleNamespace(
                boxes=[[[10.0, 20.0], [220.0, 20.0], [220.0, 56.0], [10.0, 56.0]]],
                txts=("I told you.",),
                scores=(0.95,),
            )

    stateful_eng = _StatefulRapidMock()
    dummy_frame = _FakeFrame()
    matched = ocr_worker._crop_matches(
        stateful_eng, dummy_frame, [10, 20, 220, 56], "I told you.", 0.6, 1.0, 1.0, 0, 0,
    )
    detected_after = ocr_worker._detect_frame(
        stateful_eng, dummy_frame, 0.6, 1.0, 1.0, 0, 0, 300, 120,
    )
    check(
        "OCR воркер не ломается на TextRecOutput после однострочного refine",
        matched and stateful_eng.use_det is True and len(detected_after) == 1 and detected_after[0]["text"] == "I told you.",
        str((matched, stateful_eng.use_det, detected_after)),
    )


def speech_checks() -> None:
    print("\n== Распознавание речи (Whisper + GigaAM)")
    from types import SimpleNamespace
    from app.core import gigaam_worker, speech

    st = speech.status()
    ids = [m["id"] for m in st["models"]]
    backends = {m["id"]: m["backend"] for m in st["models"]}
    check(
        "список моделей речи содержит 6 моделей (3 Whisper + 2 GigaAM v4 + TinyASR)",
        ids == ["turbo-q5", "turbo", "large-v3", "gigaam-v4-int8", "gigaam-v4", "tinyasr"]
        and backends == {
            "turbo-q5": "whisper",
            "turbo": "whisper",
            "large-v3": "whisper",
            "gigaam-v4-int8": "gigaam",
            "gigaam-v4": "gigaam",
            "tinyasr": "tinyasr",
        },
        str((ids, backends)),
    )

    tr = gigaam_worker.segments_to_transcript([
        SimpleNamespace(
            start=3.0,
            end=5.0,
            text="Привет, мир!",
            tokens=[" При", "вет", ",", " м", "ир", "!"],
            timestamps=[0.1, 0.25, 0.4, 0.8, 0.9, 1.2],
        ),
        SimpleNamespace(
            start=6.0,
            end=7.5,
            text="Ещё фраза",
            tokens=[],
            timestamps=[],
        ),
    ])
    words = tr["words"]
    check(
        "gigaam_worker пересчитывает относительные таймстемпы, склеивает субтокены и держит монотонность",
        len(words) == 4
        and [w["word"] for w in words] == ["Привет,", "мир!", "Ещё", "фраза"]
        and abs(words[0]["start"] - 3.1) < 1e-3
        and abs(words[0]["end"] - 3.8) < 1e-3
        and abs(words[1]["start"] - 3.8) < 1e-3
        and abs(words[1]["end"] - 5.0) < 1e-3
        and words[2]["start"] >= words[1]["end"]
        and words[3]["end"] == 7.5,
        str(tr),
    )


def text_and_rotation_checks() -> None:
    """Метрики базовой линии шрифта (CSS 1:1) и поворот текста и заливки по оси."""
    print("Проверка базовой линии шрифтов и поворота текста/заливки...")
    import asyncio
    from app.core import compose, fonts
    from app.models import ComposeClip, ComposeProject, ComposeTrack, TextSpan

    arial = fonts.path_for("Arial")
    arial_base = fonts.baseline_ratio(arial)
    check("Arial baseline_ratio совпадает с CSS/DirectWrite (>0.90)", arial_base > 0.90, f"{arial_base:.4f}")
    prib = fonts.path_for("Pribambas")
    if "Pribambas" in prib:
        prib_base = fonts.baseline_ratio(prib)
        check("Pribambas baseline_ratio учитывает OS/2 usWinAscent (>0.99)", prib_base > 0.99, f"{prib_base:.4f}")

    async def _render_rotated() -> tuple[int, int, int, int]:
        from app.core import effects
        from app.models import ClipEffect

        t_clip = ComposeClip(
            id="rot_t1", source="", kind="text", start=0.0, duration=2.0,
            text="Большой текст\nмаленький", font="Arial", font_size=0.09,
            x=0.5, y=0.5, angle=25.0,
            text_spans=[
                TextSpan(start=0, end=7, font="Impact"),
                TextSpan(start=14, end=23, color="#ff4444", font_size=0.045),
            ],
        )
        c_clip = ComposeClip(
            id="rot_c1", source="", kind="color", start=0.0, duration=2.0,
            color="#3366cc", size=0.4, size_y=0.2, x=0.5, y=0.5, angle=-20.0,
        )
        proj = ComposeProject(width=640, height=360, fps=30, tracks=[
            ComposeTrack(id="v1", kind="video", clips=[c_clip]),
            ComposeTrack(id="v2", kind="video", clips=[t_clip]),
        ])
        await compose.prepare_fills(proj, 640, 360, at=0.5, span=0.05)
        png_bytes = Path(t_clip.text_image).stat().st_size if t_clip.text_image and Path(t_clip.text_image).exists() else 0
        out = WORK / "rotated_frame.jpg"
        args = compose.build_frame(proj, out, 0.5, 640)
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        await proc.communicate()
        jpg_bytes = out.stat().st_size if out.exists() else 0

        neutral_audio = all(
            effects._audio_effect(ClipEffect(id=f"n{i}", type=t, params=p)) == ""
            for i, (t, p) in enumerate([
                ("gain", {"db": 0}),
                ("voice_denoise", {"strength": 0}),
                ("leveler", {"strength": 0}),
                ("compressor", {"threshold": 0, "ratio": 0, "makeup": 0}),
            ])
        )
        idle_stab = effects.stabilizer(
            ComposeClip(
                id="vs1", source="", kind="video", start=0, duration=1,
                effects=[ClipEffect(id="st1", type="stabilize", params={"shakiness": 0, "smoothing": 0, "tripod": 0})],
            )
        ) is None
        return png_bytes, proc.returncode or 0, jpg_bytes, int(neutral_audio and idle_stab)

    png_bytes, rc, jpg_bytes, neutrals_ok = asyncio.run(_render_rotated())
    check(
        "Повёрнутая надпись (с разными шрифтами/размерами) и повёрнутая заливка рендерятся",
        png_bytes > 500 and rc == 0 and jpg_bytes > 1000,
        f"png={png_bytes}, rc={rc}, jpg={jpg_bytes}",
    )
    check("Нулевые настройки аудиоэффектов и стабилизатора не меняют звук и не запускают обсчёт", neutrals_ok == 1)


def mask_smooth_and_stabilize_checks(media: dict[str, Path]) -> None:
    print("\n── Маски (субпиксельное сглаживание) и стабилизатор ──")
    import asyncio
    import inspect
    from app.core import compose, effects, jobs, stabilize
    from app.models import AnimKey, ClipEffect, ClipMask, ComposeClip, ComposeProject, ComposeTrack

    # 1. Анимированная маска использует format=yuv444 и flags=area (4x на малом кадре) и рендерится FFmpeg без ошибок.
    m_clip = ComposeClip(
        id="am1",
        source=str(media["video"]),
        kind="video",
        start=0.0,
        duration=0.6,
        source_width=640,
        source_height=360,
        mask=ClipMask(on=True, shape="rect", x=0.3, y=0.3, w=0.3, h=0.3, feather=0.0),
        anim={
            "mask.x": [AnimKey(t=0.0, v=0.25), AnimKey(t=0.6, v=0.75)],
            "mask.y": [AnimKey(t=0.0, v=0.25), AnimKey(t=0.6, v=0.75)],
        },
    )
    proj = ComposeProject(
        width=640,
        height=360,
        fps=30,
        tracks=[ComposeTrack(id="v1", kind="video", clips=[m_clip])],
    )

    async def _render_anim_mask() -> tuple[bool, bool, int, int]:
        await compose.prepare_fills(proj, 640, 360, at=0.0, span=0.4)
        out = WORK / "anim_mask.mp4"
        args = compose.build_segment(proj, out, at=0.0, span=0.4, width=640, height=360)
        joined = " ".join(args)
        has_yuv444 = "format=yuv444" in joined
        has_area = "scale=640:360:flags=area" in joined
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        await proc.communicate()
        sz = out.stat().st_size if out.exists() else 0
        return has_yuv444, has_area, proc.returncode or 0, sz

    has_yuv444, has_area, rc, sz = asyncio.run(_render_anim_mask())
    check(
        "Анимированная маска рендерится с format=yuv444 и суперсэмплингом flags=area",
        has_yuv444 and has_area and rc == 0 and sz > 500,
        f"yuv444={has_yuv444}, area={has_area}, rc={rc}, size={sz}",
    )

    # 2. Сглаживание диагональных краёв в sequence_frame (промежуточные серые пиксели 0 < v < 255).
    poly_clip = ComposeClip(
        id="pm1",
        source=str(media["video"]),
        kind="video",
        start=0.0,
        duration=1.0,
        source_width=640,
        source_height=360,
        mask=ClipMask(
            on=True,
            shape="custom",
            x=0.5,
            y=0.5,
            w=0.8,
            h=0.8,
            points=[(0.5, 0.05), (0.95, 0.5), (0.5, 0.95), (0.05, 0.5)],
        ),
        anim={
            "mask.points": [
                AnimKey(t=0.0, v=0.0, p=[(0.5, 0.05), (0.95, 0.5), (0.5, 0.95), (0.05, 0.5)]),
                AnimKey(t=1.0, v=1.0, p=[(0.5, 0.15), (0.85, 0.5), (0.5, 0.85), (0.15, 0.5)]),
            ]
        },
    )
    frame_bytes = effects.sequence_frame(poly_clip, 0.5, effects.sequence_size(poly_clip))
    aa_pixels = sum(1 for b in frame_bytes if 0 < b < 255)
    check(
        "Своя форма маски даёт сглаженные полутона на диагональных рёбрах",
        aa_pixels > 50,
        f"aa_pixels={aa_pixels}",
    )

    # 3. Стабилизатор при start=False не стартует в фоне и _start не лезет в общую очередь.
    st_settings = stabilize.Settings(shakiness=4, smoothing=15)
    tasks_before = len(stabilize._tasks)
    jobs_before = len(jobs.manager.list())
    res_ready = stabilize.ready(str(media["video"]), st_settings, start=False)
    tasks_after = len(stabilize._tasks)
    jobs_after = len(jobs.manager.list())
    check(
        "stabilize.ready(start=False) не запускает просчёт и не создаёт задач в очереди",
        res_ready is None and tasks_after == tasks_before and jobs_after == jobs_before,
        f"ready={res_ready}, tasks={tasks_before}->{tasks_after}, jobs={jobs_before}->{jobs_after}",
    )
    start_src = inspect.getsource(stabilize._start)
    check(
        "stabilize._start не вызывает jobs.manager и ctx.note",
        "jobs.manager" not in start_src and ".note(" not in start_src,
    )
    unapplied = effects.stabilizer(
        ComposeClip(
            id="st_unapplied",
            source=str(media["video"]),
            kind="video",
            start=0,
            duration=1,
            effects=[ClipEffect(id="st1", type="stabilize", params={"shakiness": 4, "smoothing": 15})],
        )
    )
    applied_ok = effects.stabilizer(
        ComposeClip(
            id="st_applied",
            source=str(media["video"]),
            kind="video",
            start=0,
            duration=1,
            effects=[ClipEffect(id="st2", type="stabilize", params={"shakiness": 4, "smoothing": 15, "applied": 1})],
        )
    )
    check(
        "effects.stabilizer не включается без applied=1 (кнопки «Применить эффект»)",
        unapplied is None and applied_ok == st_settings,
        f"unapplied={unapplied}, applied_ok={applied_ok}",
    )

    # 4. Анимированная ретушь области (прямоугольник и полигон, на клипе и на корректирующем слое).
    sq_vid = WORK / "delogo_anim_squares.mp4"
    subprocess.check_call([
        binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i",
        "color=c=black:s=200x120:r=10:d=1.0,"
        "drawbox=x=20:y=20:w=20:h=20:color=white:t=fill,"
        "drawbox=x=140:y=60:w=20:h=20:color=white:t=fill",
        "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", str(sq_vid),
    ])

    def _box_luma(video_path: Path, t: float, x0: int, y0: int) -> float:
        raw = subprocess.check_output([
            binaries.ffmpeg(), "-hide_banner", "-loglevel", "error",
            "-ss", f"{t:.3f}", "-i", str(video_path), "-frames:v", "1",
            "-vf", f"crop=16:16:{x0}:{y0},format=gray", "-f", "rawvideo", "-",
        ])
        return sum(raw) / max(len(raw), 1)

    async def _check_anim_delogo() -> tuple[bool, bool, str]:
        from app.core import anim as compose_anim

        # Прямоугольная ретушь на видеоклипе
        ef1 = ClipEffect(id="ad1", type="delogo", on=True, params={"shape": "rect", "left": 8, "top": 14, "width": 14, "height": 22})
        c1 = ComposeClip(
            id="dc1", source=str(sq_vid), kind="video", start=0.0, duration=1.0,
            source_width=200, source_height=120, effects=[ef1],
            anim={
                "fx.ad1.left": [AnimKey(t=0.0, v=8.0, e="linear"), AnimKey(t=0.8, v=68.0)],
                "fx.ad1.top": [AnimKey(t=0.0, v=14.0, e="linear"), AnimKey(t=0.8, v=46.0)],
            },
        )
        p1 = ComposeProject(width=200, height=120, fps=10, tracks=[ComposeTrack(id="v1", kind="video", clips=[c1])])
        compose_anim.settle(c1)
        await compose.prepare_fills(p1, 200, 120, at=0.0, span=1.0)
        out1 = WORK / "anim_delogo_rect.mp4"
        subprocess.check_call(compose.build_segment(p1, out1, at=0.0, span=1.0, width=200, height=120))
        r1 = (_box_luma(out1, 0.0, 22, 22), _box_luma(out1, 0.0, 142, 62), _box_luma(out1, 0.8, 22, 22), _box_luma(out1, 0.8, 142, 62))
        ok_rect = r1[0] < 40 and r1[1] > 200 and r1[2] > 200 and r1[3] < 40

        # Многоугольная ретушь на корректирующем клипе
        base = ComposeClip(id="db1", source=str(sq_vid), kind="video", start=0.0, duration=1.0, source_width=200, source_height=120)
        pts0 = [(0.08, 0.14), (0.22, 0.14), (0.22, 0.36), (0.08, 0.36)]
        pts1 = [(0.68, 0.46), (0.82, 0.46), (0.82, 0.68), (0.68, 0.68)]
        ef2 = ClipEffect(id="ad2", type="delogo", on=True, params={"shape": "polygon", "left": 8, "top": 14, "width": 14, "height": 22, "points": "0.08,0.14;0.22,0.14;0.22,0.36;0.08,0.36"})
        adj = ComposeClip(
            id="da1", source="", kind="effect", start=0.0, duration=1.0, effects=[ef2],
            anim={
                "fx.ad2.left": [AnimKey(t=0.0, v=8.0, e="linear"), AnimKey(t=0.8, v=68.0)],
                "fx.ad2.top": [AnimKey(t=0.0, v=14.0, e="linear"), AnimKey(t=0.8, v=46.0)],
                "fx.ad2.points": [AnimKey(t=0.0, v=0.0, p=pts0, e="linear"), AnimKey(t=0.8, v=0.0, p=pts1)],
            },
        )
        p2 = ComposeProject(width=200, height=120, fps=10, tracks=[
            ComposeTrack(id="v2", kind="video", clips=[adj]),
            ComposeTrack(id="v1", kind="video", clips=[base]),
        ])
        compose_anim.settle(adj)
        await compose.prepare_fills(p2, 200, 120, at=0.0, span=1.0)
        out2 = WORK / "anim_delogo_poly_adj.mp4"
        subprocess.check_call(compose.build_segment(p2, out2, at=0.0, span=1.0, width=200, height=120))
        r2 = (_box_luma(out2, 0.0, 22, 22), _box_luma(out2, 0.0, 142, 62), _box_luma(out2, 0.8, 22, 22), _box_luma(out2, 0.8, 142, 62))
        ok_poly = r2[0] < 40 and r2[1] > 200 and r2[2] > 200 and r2[3] < 40
        return ok_rect, ok_poly, f"rect={r1}, poly={r2}"

    ok_rect, ok_poly, dl_detail = asyncio.run(_check_anim_delogo())
    check("Анимированная ретушь (прямоугольник) двигается по ключам на видеоклипе", ok_rect, dl_detail)
    check("Анимированная ретушь (полигон) двигается по ключам на корректирующем клипе", ok_poly, dl_detail)

    # 5. Предпросмотр с дробной секунды (at = 4/24 = 0.166667 -> -ss 0.1667) не должен
    # сдвигать видео на кадр раньше относительно склейки и ретуши.
    step_vid = WORK / "seek_step_24fps.mp4"
    subprocess.check_call([
        binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i",
        "color=c=black:s=160x120:r=24:d=1.0,"
        "drawbox=x=40:y=30:w=80:h=60:color=white:t=fill:enable='gte(n,7)'",
        "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", str(step_vid),
    ])
    cut_at = 7 / 24.0
    seek_proj = ComposeProject(
        width=160, height=120, fps=24,
        tracks=[ComposeTrack(id="v1", kind="video", clips=[
            ComposeClip(
                id="sk1", source=str(step_vid), kind="video",
                start=0.0, duration=cut_at, source_in=0.0,
                source_width=160, source_height=120, source_fps=24.0,
            ),
            ComposeClip(
                id="sk2", source=str(step_vid), kind="video",
                start=cut_at, duration=1.0 - cut_at, source_in=cut_at,
                source_width=160, source_height=120, source_fps=24.0,
                effects=[ClipEffect(id="de1", type="delogo", on=True, params={"left": 20, "top": 20, "width": 60, "height": 60})],
            ),
        ])],
    )
    out_seek = WORK / "seek_step_draft.mp4"
    # at = 4/24 = 0.1666667: прежде округление вверх до 0.1667 выбрасывало кадр 4,
    # и белый кадр 7 попадал на позицию 6 (в клип sk1 без ретуши) — мелькал незакрытый кадр.
    subprocess.check_call(compose.build_segment(
        seek_proj, out_seek, at=4 / 24.0, span=0.5, width=160, height=120, preview=True
    ))
    lumas = []
    for idx in range(6):
        raw = subprocess.check_output([
            binaries.ffmpeg(), "-hide_banner", "-loglevel", "error",
            "-i", str(out_seek), "-vf", f"select=eq(n\\,{idx}),crop=40:30:60:45,format=gray",
            "-vframes", "1", "-f", "rawvideo", "-",
        ])
        lumas.append(round(sum(raw) / max(len(raw), 1), 1))
    check(
        "Предпросмотр с дробной секунды не сдвигает видео на кадр раньше ретуши (кадр 6 не мелькает белым)",
        all(v < 35 for v in lumas),
        f"lumas(f4..f9)={lumas}",
    )

    # 6. Много корректирующих слоёв подряд (как после OCR) не должны вешать ffmpeg
    # из-за экспоненциальной цепочки split=2 -> overlay.
    many_delogo_clips = [
        ComposeClip(
            id=f"md{i}", source="", kind="effect",
            start=round(i * 0.05, 3), duration=0.04,
            x=0.5, y=0.5, size=1.0, size_y=0.0,
            effects=[ClipEffect(id=f"mde{i}", type="delogo", on=True, params={"left": 10 + (i % 5) * 10, "top": 20, "width": 25, "height": 25})],
        )
        for i in range(18)
    ]
    many_blur_clips = [
        ComposeClip(
            id=f"mb{i}", source="", kind="effect",
            start=round(i * 0.08, 3), duration=0.06,
            x=0.5, y=0.5, size=0.4, size_y=0.3,
            effects=[ClipEffect(id=f"mbe{i}", type="blur", on=True, params={"strength": 6})],
        )
        for i in range(12)
    ]
    many_proj = ComposeProject(
        width=160, height=120, fps=24,
        tracks=[
            ComposeTrack(id="mb_t", kind="video", clips=many_blur_clips),
            ComposeTrack(id="md_t", kind="video", clips=many_delogo_clips),
            ComposeTrack(id="mv_t", kind="video", clips=[
                ComposeClip(
                    id="mv1", source=str(step_vid), kind="video",
                    start=0.0, duration=1.0, source_in=0.0,
                    source_width=160, source_height=120, source_fps=24.0,
                )
            ]),
        ],
    )
    out_many = WORK / "many_effect_layers.mp4"
    args_many = compose.build_segment(many_proj, out_many, at=0.0, span=1.0, width=160, height=120, preview=True)
    fc_many = (
        args_many[args_many.index("-filter_complex") + 1]
        if "-filter_complex" in args_many
        else Path(args_many[args_many.index("-/filter_complex") + 1]).read_text("utf-8")
    )
    t_many = time.time()
    subprocess.check_call(args_many)
    dt_many = time.time() - t_many
    check(
        "Много корректирующих слоёв (18 ретушей + 12 размытий) собираются быстро без цепочки split=2",
        out_many.exists() and out_many.stat().st_size > 0 and dt_many < 8.0 and "split=2" not in fc_many and "split=13" in fc_many,
        f"dt={dt_many:.2f}s splits={fc_many.count('split=')}",
    )


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Проверки ANVIL (без аргументов — все группы сразу)",
    )
    parser.add_argument(
        "groups",
        nargs="*",
        choices=ALL_GROUPS,
        metavar="ГРУППА",
        help="выборочный запуск: " + ", ".join(ALL_GROUPS),
    )
    parser.add_argument("--golden", action="store_true", help="только команды сборки монтажа")
    parser.add_argument("--update", action="store_true", help="переписать образцы команд")
    parser.add_argument("--keep", action="store_true", help="не удалять временную папку")
    args = parser.parse_args()
    selected = set(args.groups) if args.groups else set(ALL_GROUPS)
    started = time.time()
    print(f"Временная папка: {WORK}")
    if args.groups and not args.golden:
        print(f"Группы: {', '.join(args.groups)}")
    try:
        need_media = args.golden or bool(selected & {"encode", "compose"})
        media = make_media() if need_media else {}
        if args.golden:
            golden_checks(media, args.update)
        else:
            if selected & {"server", "encode", "compose"}:
                server_checks(media, selected)
            if "compose" in selected:
                golden_checks(media, args.update)
            if "downloads" in selected:
                failure_checks()
                subtitle_download_checks()
            if "ocr" in selected:
                ocr_checks()
            if "speech" in selected:
                speech_checks()
            if "compose" in selected:
                text_and_rotation_checks()
                mask_smooth_and_stabilize_checks(media)
    finally:
        if not args.keep:
            shutil.rmtree(WORK, ignore_errors=True)
    failed = [item for item in results if not item[1]]
    print(f"\nИтого: {len(results) - len(failed)} из {len(results)} за {time.time() - started:.0f} с")
    for name, _, detail in failed:
        print(f"  ОШИБКА: {name}" + (f" — {detail}" if detail else ""))
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
