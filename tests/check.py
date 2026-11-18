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
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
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


def server_checks(media: dict[str, Path]) -> None:
    print("\n== Сервер")
    server = Server()
    try:
        server.call("POST", "/api/settings/workspaces/add", {"path": str(MEDIA)})
        status, data = server.call("GET", "/api/status")
        check("сервер отвечает и называет себя", status == 200 and data.get("app") == "anvil")

        # Защита от чужих страниц.
        status, _ = server.call("GET", "/api/status", headers={"Host": "evil.example"})
        check("чужой адрес в Host — отказ", status == 403, f"код {status}")
        status, _ = server.call("POST", "/api/export", {"source": "x"}, headers={"Origin": "http://evil.example"})
        check("запрос с чужой страницы — отказ", status == 403, f"код {status}")
        status, data = server.call("GET", "/api/nothing-here")
        check("неизвестный адрес API — 404 с JSON", status == 404 and isinstance(data, dict), f"код {status}")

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

        print("\n== Монтаж")
        project = montage(media)
        status, data = server.call("POST", "/api/compose/frame", {"project": project, "at": 1.0, "preview_width": 640})
        check("кадр под иглой", status == 200 and isinstance(data, bytes) and len(data) > 1000, f"код {status}")
        status, data = server.call("POST", "/api/compose/draft", {"project": project, "at": 0, "span": 2, "total": 6, "height": 360})
        check("кусок просмотра", status == 200 and isinstance(data, dict) and abs(data.get("span", 0) - 2) < 0.01,
              f"код {status}: {str(data)[:200]}")
        status, data = server.call("POST", "/api/compose/build", {
            "project": project, "output_dir": str(MEDIA / "монтаж"), "output_name": "Проверка",
            "render": {"video_codec": "h264", "speed_preset": "ultrafast", "crf": 30, "audio_codec": "aac"},
        })
        job = server.wait(data, limit=300) if status == 200 else {"status": f"отказ {status}: {str(data)[:200]}"}
        out = done_file(job)
        info = probe(out) if out else {}
        check("сборка монтажа: длина и звук", bool(out) and abs(duration(info) - 6) < 0.2 and stream(info, "audio") is not None,
              job.get("error") or str(job.get("status")) + (f", {duration(info):.2f} с" if out else ""))

        status, _ = server.call("POST", "/api/compose/autosave", {"project": project, "savedAt": 123})
        status2, data = server.call("GET", "/api/compose/autosave")
        check("автосохранение монтажа файлом", status == 200 and status2 == 200
              and isinstance(data, dict) and data.get("savedAt") == 123 and data.get("project", {}).get("fps") == 30)

        print("\n== Очередь после вылета")
        survive_crash(server, media)
        server = Server()

        print("\n== Запасы")
        status, data = server.call("GET", "/api/storage")
        check("сводка запасов", status == 200 and isinstance(data, dict) and data.get("total", 0) > 0, str(data)[:200])
        status, data = server.call("POST", "/api/storage/clear")
        check("очистка запасов", status == 200 and isinstance(data, dict) and "freed" in data, str(data)[:200])
    finally:
        server.stop()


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
        ("compressor", "loud", {}, lambda before, after: after < before - 3, "громкое — тише"),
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
    from app.core import download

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


def main() -> int:
    parser = argparse.ArgumentParser(description="Проверки ANVIL")
    parser.add_argument("--golden", action="store_true", help="только команды монтажа")
    parser.add_argument("--update", action="store_true", help="переписать образцы команд")
    parser.add_argument("--keep", action="store_true", help="не удалять временную папку")
    args = parser.parse_args()
    started = time.time()
    print(f"Временная папка: {WORK}")
    try:
        media = make_media()
        if not args.golden:
            server_checks(media)
        golden_checks(media, args.update)
        failure_checks()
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
