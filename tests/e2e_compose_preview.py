"""Сквозная пиксельная и хоткей-проверка предпросмотра вкладки «Монтаж» в реальном Edge.

Запуск:
    .venv\\Scripts\\python.exe tests\\e2e_compose_preview.py

Гарантированно БЕЗЗВУЧНО:
- Edge запускается с `--mute-audio`,
- в `localStorage` ставится `sgh.composeVolume = 0`,
- тестовый ролик генерируется с полной тишиной (`anullsrc`).

Что ловит (реальными скриншотами `Page.captureScreenshot`, а не DOM-метриками):
1. Расхождение цветокоррекции между стоп-кадром (`<img>` из `/api/compose/frame`)
   и воспроизведением (`<video>` из `/api/compose/draft`) на насыщенных R/G/B/Y
   патчах и фоне.
2. 1-пиксельный сдвиг кадра или краёв на зумах 100%, 87%, 231% с дробным паном,
   включая дробный масштаб монитора Windows 125% (DPR 1.25).
3. Хоткеи воспроизведения: `Space`, `Shift+Space` (перезапуск с белой иглы без
   остановки), `J`, `K`, `Shift+K`, `L`.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import websockets

ROOT = Path(__file__).resolve().parent.parent
PYTHON = sys.executable
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def dec_png(path: Path) -> tuple[int, int, bytes]:
    info = subprocess.check_output(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(path)],
        text=True,
    ).strip()
    w, h = map(int, info.split(","))
    raw = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(path), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
    return w, h, raw


def make_synth_video(target: Path) -> None:
    """720x1280 9:16 30fps 10s BT.709 с тишиной, цветными патчами, 4px рамкой и крестом."""
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-f", "lavfi", "-i",
            "color=c=#252831:s=720x1280:r=30:d=10,"
            "drawbox=x=0:y=0:w=720:h=1280:color=#4080ff:t=4,"
            "drawbox=x=80:y=120:w=220:h=220:color=#c85032:t=fill,"
            "drawbox=x=420:y=120:w=220:h=220:color=#32a852:t=fill,"
            "drawbox=x=80:y=420:w=220:h=220:color=#3264c8:t=fill,"
            "drawbox=x=420:y=420:w=220:h=220:color=#d0b040:t=fill,"
            "drawbox=x=160:y=760:w=400:h=4:color=#ffffff:t=fill,"
            "drawbox=x=358:y=680:w=4:h=360:color=#ffffff:t=fill,"
            "scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv420p,"
            "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
            "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
            "-t", "10",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
            "-c:a", "aac", "-b:a", "128k",
            str(target),
        ],
        check=True,
    )


def analyze_pair(label: str, p_img: Path, p_vid: Path, rect: dict, dpr: float) -> dict:
    w1, h1, b1 = dec_png(p_img)
    w2, h2, b2 = dec_png(p_vid)
    assert (w1, h1) == (w2, h2), f"Size mismatch {w1}x{h1} vs {w2}x{h2}"

    left = rect["left"] * dpr
    top = rect["top"] * dpr
    right = rect["right"] * dpr
    bottom = rect["bottom"] * dpr
    rw = rect["width"] * dpr
    rh = rect["height"] * dpr

    vx0 = max(2, int(round(left)) + 4)
    vy0 = max(2, int(round(top)) + 4)
    vx1 = min(w1 - 2, int(round(right)) - 4)
    vy1 = min(h1 - 2, int(round(bottom)) - 4)

    mid_y = max(vy0 + 10, min(vy1 - 10, int((vy0 + vy1) / 2)))
    border_max_diff = 0
    border_details = []
    for side, edge_x in [("L", int(round(left))), ("R", int(round(right)) - 1)]:
        if 4 < edge_x < w1 - 4:
            for dx in (-2, -1, 0, 1, 2):
                x = edge_x + dx
                i = (mid_y * w1 + x) * 3
                d = max(abs(b1[i] - b2[i]), abs(b1[i + 1] - b2[i + 1]), abs(b1[i + 2] - b2[i + 2]))
                if d > border_max_diff:
                    border_max_diff = d
                if d > 12:
                    border_details.append((side, x, tuple(b1[i : i + 3]), tuple(b2[i : i + 3])))

    def sad(dx: int, dy: int) -> float:
        s = 0
        n = 0
        y_start = max(vy0 + 2, int(65 * dpr))
        y_end = vy1 - 2
        x_start = vx0 + 2
        x_end = vx1 - 2
        if y_end <= y_start or x_end <= x_start:
            return 0.0
        for y in range(y_start, y_end):
            for x in range(x_start, x_end):
                i1 = (y * w1 + x) * 3
                i2 = ((y + dy) * w1 + (x + dx)) * 3
                s += abs(b1[i1] - b2[i2]) + abs(b1[i1 + 1] - b2[i2 + 1]) + abs(b1[i1 + 2] - b2[i2 + 2])
                n += 3
        return s / n if n else 0.0

    sad_00 = sad(0, 0)
    sad_m10, sad_p10 = sad(-1, 0), sad(1, 0)
    sad_0m1, sad_0p1 = sad(0, -1), sad(0, 1)
    denom_x = sad_m10 + sad_p10 - 2 * sad_00
    est_dx = 0.5 * (sad_m10 - sad_p10) / denom_x if abs(denom_x) > 0.1 else 0.0
    denom_y = sad_0m1 + sad_0p1 - 2 * sad_00
    est_dy = 0.5 * (sad_0m1 - sad_0p1) / denom_y if abs(denom_y) > 0.1 else 0.0

    patches = {
        "R": (190 / 720, 230 / 1280),
        "G": (530 / 720, 230 / 1280),
        "B": (190 / 720, 530 / 1280),
        "Y": (530 / 720, 530 / 1280),
        "BG": (360 / 720, 360 / 1280),
    }
    color_deltas = {}
    max_color_delta = 0.0
    for pname, (fx, fy) in patches.items():
        px = int(round(left + fx * rw))
        py = int(round(top + fy * rh))
        if vx0 + 10 <= px <= vx1 - 10 and max(vy0 + 10, int(70 * dpr)) <= py <= vy1 - 10:
            r1 = g1 = bl1 = r2 = g2 = bl2 = cnt = 0
            for yy in range(py - 6, py + 7):
                for xx in range(px - 6, px + 7):
                    i = (yy * w1 + xx) * 3
                    r1 += b1[i]; g1 += b1[i + 1]; bl1 += b1[i + 2]
                    r2 += b2[i]; g2 += b2[i + 1]; bl2 += b2[i + 2]
                    cnt += 1
            dr = (r2 - r1) / cnt
            dg = (g2 - g1) / cnt
            db = (bl2 - bl1) / cnt
            color_deltas[pname] = (round(dr, 2), round(dg, 2), round(db, 2))
            max_color_delta = max(max_color_delta, abs(dr), abs(dg), abs(db))

    res = {
        "label": label,
        "phys_rect": (round(left, 3), round(top, 3), round(rw, 3), round(rh, 3)),
        "sad00": round(sad_00, 3),
        "est_shift_px": (round(est_dx, 3), round(est_dy, 3)),
        "max_color_delta": round(max_color_delta, 2),
        "color_deltas": color_deltas,
        "border_max_diff": border_max_diff,
        "border_details": border_details[:3],
    }
    print(f"  {label:18s}: {json.dumps(res, ensure_ascii=False)}")
    return res


def main() -> int:
    if not Path(EDGE).exists():
        print(f"SKIP: Edge not found at {EDGE}")
        return 0

    work = Path(tempfile.mkdtemp(prefix="anvil-e2e-"))
    data_dir = work / "data"
    media_dir = work / "media"
    shots_dir = work / "shots"
    data_dir.mkdir()
    media_dir.mkdir()
    shots_dir.mkdir()
    synth_mp4 = media_dir / "synth_720x1280.mp4"
    make_synth_video(synth_mp4)

    (data_dir / "config.json").write_text(
        json.dumps({"workspaces": [str(media_dir)], "active_workspace": str(media_dir), "hints": False}),
        encoding="utf-8",
    )

    srv_port = free_port()
    cdp_port = free_port()
    env = os.environ.copy()
    env["SGH_DATA_DIR"] = str(data_dir)
    srv = subprocess.Popen(
        [PYTHON, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", str(srv_port), "--log-level", "warning"],
        cwd=str(ROOT / "backend"),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    edge_prof = work / "edge_prof"
    edge_prof.mkdir()
    edge = None
    failures: list[str] = []

    try:
        for _ in range(50):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{srv_port}/api/settings", timeout=1)
                break
            except Exception:
                time.sleep(0.2)
        else:
            raise RuntimeError("Backend server did not start")

        edge = subprocess.Popen(
            [
                EDGE,
                "--headless=new",
                "--mute-audio",
                f"--remote-debugging-port={cdp_port}",
                f"--user-data-dir={edge_prof}",
                "--window-size=1440,900",
                "--disable-direct-composition-video-overlays",
                "--autoplay-policy=no-user-gesture-required",
                f"http://127.0.0.1:{srv_port}/",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        ws_url = None
        for _ in range(50):
            try:
                tabs = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json").read())
                ws_url = next(t["webSocketDebuggerUrl"] for t in tabs if t.get("type") == "page")
                break
            except Exception:
                time.sleep(0.2)
        assert ws_url, "Edge CDP did not start"

        async def run_browser() -> None:
            async with websockets.connect(ws_url, max_size=50 * 1024 * 1024) as ws:
                mid = 0

                async def cdp(method: str, params: dict | None = None) -> dict:
                    nonlocal mid
                    mid += 1
                    await ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
                    while True:
                        msg = json.loads(await ws.recv())
                        if msg.get("id") == mid:
                            return msg.get("result", {})

                async def ev(expr: str):
                    r = await cdp("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True})
                    if "exceptionDetails" in r:
                        raise RuntimeError(f"JS error: {r['exceptionDetails']}")
                    return r.get("result", {}).get("value")

                async def key(k: str, code: str, shift: bool = False) -> None:
                    mods = 8 if shift else 0
                    await cdp("Input.dispatchKeyEvent", {"type": "rawKeyDown", "key": k, "code": code, "modifiers": mods})
                    await cdp("Input.dispatchKeyEvent", {"type": "keyUp", "key": k, "code": code, "modifiers": mods})

                proj = {
                    "width": 720, "height": 1280, "fps": 30, "quality": 720,
                    "shape": "16:9", "turned": True, "custom": False,
                    "tracks": [
                        {
                            "id": "v1", "kind": "video", "level": 1, "name": "",
                            "clips": [{
                                "id": "c1", "kind": "video", "source": str(synth_mp4), "name": synth_mp4.name,
                                "start": 0, "duration": 10.0, "sourceIn": 0, "sourceDuration": 10.0,
                                "hasAudio": True, "volume": 1, "fadeIn": 0, "fadeOut": 0, "muted": True,
                                "opacity": 1, "zoom": 1, "size": 1, "sizeY": 0, "ratio": 0.5625,
                                "x": 0.5, "y": 0.5, "groupId": "g1", "angle": 0, "color": "#000000",
                                "radius": 0, "effects": [], "anim": {},
                            }],
                        },
                        {
                            "id": "a1", "kind": "audio", "level": 1, "name": "",
                            "clips": [{
                                "id": "c2", "kind": "audio", "source": str(synth_mp4), "name": synth_mp4.name,
                                "start": 0, "duration": 10.0, "sourceIn": 0, "sourceDuration": 10.0,
                                "hasAudio": True, "volume": 1, "fadeIn": 0, "fadeOut": 0, "muted": False,
                                "opacity": 1, "zoom": 1, "size": 1, "sizeY": 0, "ratio": 0.5625,
                                "x": 0.5, "y": 0.5, "audioTrack": 0, "groupId": "g1", "angle": 0,
                                "color": "#000000", "radius": 0, "effects": [], "anim": {},
                            }],
                        },
                    ],
                    "renderIn": None, "renderOut": None, "markers": [], "masterVolume": 1,
                    "loudnorm": False, "recordFolder": "", "speechLanguage": "auto", "speechTrack": "",
                }
                req = urllib.request.Request(
                    f"http://127.0.0.1:{srv_port}/api/compose/autosave",
                    data=json.dumps({"savedAt": time.time() * 1000, "project": proj}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                urllib.request.urlopen(req).read()

                await cdp("Emulation.setDeviceMetricsOverride", {"width": 1440, "height": 900, "deviceScaleFactor": 1.0, "mobile": False})
                await cdp("Page.navigate", {"url": f"http://127.0.0.1:{srv_port}/"})
                for _ in range(50):
                    if await ev("Boolean(document.querySelector('button'))"):
                        break
                    await asyncio.sleep(0.1)
                await ev("localStorage.setItem('sgh.composeQuality', '720'); localStorage.setItem('sgh.composeVolume', '0'); localStorage.setItem('sgh.tab', 'compose');")
                await cdp("Page.reload", {})
                for _ in range(60):
                    ok = await ev(
                        """(() => {
                        const tab = [...document.querySelectorAll('button')].find(b => b.textContent && b.textContent.trim() === 'Монтаж');
                        if (tab && !document.querySelector('video')) tab.click();
                        const img = document.querySelector('.stage img');
                        return Boolean(img && img.complete && img.naturalWidth > 0);
                    })()"""
                    )
                    if ok:
                        break
                    await asyncio.sleep(0.15)
                await asyncio.sleep(0.3)

                async def get_frame_rect() -> dict:
                    return json.loads(
                        await ev(
                            """(() => {
                            const img = document.querySelector('.stage img');
                            const vid = [...document.querySelectorAll('.stage video')].find(v => !v.className.includes('opacity-0')) || document.querySelector('.stage video');
                            const r = (img || vid).parentElement.getBoundingClientRect();
                            return JSON.stringify({left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height});
                        })()"""
                        )
                    )

                async def capture_pair(label: str, dpr: float) -> dict:
                    for _ in range(40):
                        if await ev("(() => { const i = document.querySelector('.stage img'); return Boolean(i && i.complete && i.naturalWidth > 0); })()"):
                            break
                        await asyncio.sleep(0.1)
                    await asyncio.sleep(0.15)
                    rect = await get_frame_rect()
                    p1 = shots_dir / f"{label}_paused.png"
                    p1.write_bytes(base64.b64decode((await cdp("Page.captureScreenshot", {"format": "png"}))["data"]))

                    await key(" ", "Space")
                    for _ in range(60):
                        if await ev("[...document.querySelectorAll('.stage video')].some(v => !v.className.includes('opacity-0') && v.readyState >= 2 && !v.paused)"):
                            break
                        await asyncio.sleep(0.1)
                    await asyncio.sleep(0.12)
                    p2 = shots_dir / f"{label}_playing.png"
                    p2.write_bytes(base64.b64decode((await cdp("Page.captureScreenshot", {"format": "png"}))["data"]))

                    await ev("([...document.querySelectorAll('button')].find(b => (b.title || b.dataset.tip || '').startsWith('Стоп')))?.click()")
                    await asyncio.sleep(0.25)
                    return analyze_pair(label, p1, p2, rect, dpr)

                async def wheel_zoom(steps: int, cx_off: float = 0.0, cy_off: float = 0.0) -> None:
                    r = await get_frame_rect()
                    mx = r["left"] + r["width"] / 2 + cx_off
                    my = r["top"] + r["height"] / 2 + cy_off
                    delta = -120 if steps > 0 else 120
                    for _ in range(abs(steps)):
                        await cdp("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": mx, "y": my, "deltaX": 0, "deltaY": delta})
                        await asyncio.sleep(0.03)
                    await asyncio.sleep(0.15)

                async def reset_zoom() -> None:
                    await ev("([...document.querySelectorAll('button')].find(b => b.textContent && /^\\d+%$/.test(b.textContent.trim())))?.click()")
                    await asyncio.sleep(0.15)

                print("== Пиксельное сравнение стоп-кадра и видео в Edge ==")
                for label, setup_fn, dpr in [
                    ("100%_dpr1", lambda: asyncio.sleep(0), 1.0),
                    ("87%_dpr1", lambda: wheel_zoom(-1, 17.3, -11.7), 1.0),
                ]:
                    await setup_fn()
                    r = await capture_pair(label, dpr)
                    if r["max_color_delta"] > 2.0 or abs(r["est_shift_px"][0]) > 0.25 or abs(r["est_shift_px"][1]) > 0.25 or r["border_max_diff"] > 20:
                        failures.append(f"{label} failed: {r}")

                await reset_zoom()
                await wheel_zoom(6, 23.7, -31.4)
                r231 = await capture_pair("231%_dpr1", 1.0)
                if r231["max_color_delta"] > 2.0 or abs(r231["est_shift_px"][0]) > 0.25 or abs(r231["est_shift_px"][1]) > 0.25 or r231["border_max_diff"] > 20:
                    failures.append(f"231%_dpr1 failed: {r231}")

                await cdp("Emulation.setDeviceMetricsOverride", {"width": 1440, "height": 900, "deviceScaleFactor": 1.25, "mobile": False})
                await ev("window.dispatchEvent(new Event('resize'))")
                await asyncio.sleep(0.25)
                r125 = await capture_pair("231%_dpr125", 1.25)
                for coord in r125["phys_rect"]:
                    if abs(coord - round(coord)) > 0.01:
                        failures.append(f"231%_dpr125 not exact physical px: {r125['phys_rect']}")
                if r125["max_color_delta"] > 2.0 or abs(r125["est_shift_px"][0]) > 0.25 or abs(r125["est_shift_px"][1]) > 0.25 or r125["border_max_diff"] > 25:
                    failures.append(f"231%_dpr125 failed: {r125}")

                await cdp("Emulation.setDeviceMetricsOverride", {"width": 1440, "height": 900, "deviceScaleFactor": 1.0, "mobile": False})
                await reset_zoom()
                await asyncio.sleep(0.2)

                print("== Горячие клавиши воспроизведения (Space, Shift+Space, J/K/L) ==")
                async def tc() -> str:
                    return await ev("([...document.querySelectorAll('span, div')].find(e => e.children.length === 0 && /^\\d+:\\d{2}:\\d{2}$/.test((e.textContent || '').trim()))?.textContent || '').trim()")

                async def playing() -> bool:
                    return bool(await ev("[...document.querySelectorAll('.stage video')].some(v => !v.className.includes('opacity-0') && !v.paused)"))

                async def wait_playing(sec: float = 5.0) -> bool:
                    for _ in range(int(sec * 10)):
                        if await playing():
                            return True
                        await asyncio.sleep(0.1)
                    return False

                def to_sec(s: str) -> float:
                    m, sc, fr = map(int, s.split(":"))
                    return m * 60 + sc + fr / 30.0

                await key(" ", "Space")
                assert await wait_playing(), "Space start"
                await asyncio.sleep(0.7)
                t1 = await tc()

                # Shift+Space перезапускает с белой иглы, не останавливая воспроизведение
                await key(" ", "Space", shift=True)
                ok_ss = await wait_playing()
                await asyncio.sleep(0.15)
                t2 = await tc()
                print(f"  Shift+Space: {t1} -> {t2}, playing={ok_ss}")
                if not ok_ss or to_sec(t2) >= to_sec(t1):
                    failures.append(f"Shift+Space failed: {t1} -> {t2}, playing={ok_ss}")

                # L (+5s) и J (-5s) во время воспроизведения
                await key("l", "KeyL")
                ok_l = await wait_playing()
                await asyncio.sleep(0.15)
                tl = await tc()
                print(f"  L (+5s): {t2} -> {tl}, playing={ok_l}")
                if not ok_l or to_sec(tl) < to_sec(t2) + 4.0:
                    failures.append(f"L failed: {t2} -> {tl}, playing={ok_l}")

                await key("j", "KeyJ")
                ok_j = await wait_playing()
                await asyncio.sleep(0.15)
                tj = await tc()
                print(f"  J (-5s): {tl} -> {tj}, playing={ok_j}")
                if not ok_j or to_sec(tj) > to_sec(tl) - 3.0:
                    failures.append(f"J failed: {tl} -> {tj}, playing={ok_j}")

                # K пауза на месте и продолжение, Shift+K с белой иглы
                await asyncio.sleep(0.35)
                tk0 = await tc()
                await key("k", "KeyK")
                await asyncio.sleep(0.2)
                ok_kp = not await playing()
                tk1 = await tc()
                print(f"  K (pause): {tk0} -> {tk1}, paused={ok_kp}")
                if not ok_kp or abs(to_sec(tk1) - to_sec(tk0)) > 0.35:
                    failures.append(f"K pause failed: {tk0} -> {tk1}, paused={ok_kp}")

                await key("k", "KeyK")
                ok_kr = await wait_playing()
                await asyncio.sleep(0.55)
                tsk0 = await tc()
                await key("K", "KeyK", shift=True)
                ok_sk = await wait_playing()
                await asyncio.sleep(0.15)
                tsk1 = await tc()
                print(f"  K (resume) + Shift+K: {tsk0} -> {tsk1}, playing={ok_kr and ok_sk}")
                if not (ok_kr and ok_sk) or to_sec(tsk1) >= to_sec(tsk0):
                    failures.append(f"Shift+K failed: {tsk0} -> {tsk1}, playing={ok_sk}")

                await key(" ", "Space")
                await asyncio.sleep(0.2)
                if await playing():
                    failures.append("Space pause failed")

                # Проверка 1: верхняя полоска уровня/непрозрачности скрыта (opacity: 0), пока её не трогали
                level_opacities = await ev(
                    "JSON.stringify([...document.querySelectorAll('.cursor-ns-resize > div')].map(el => getComputedStyle(el).opacity))"
                )
                print(f"  Скрытая верхняя полоска клипов (opacity): {level_opacities}")
                ops = json.loads(level_opacities)
                if not ops or any(float(v) > 0.01 for v in ops):
                    failures.append(f"Top level line still visible at rest: {ops}")

                # Проверка 2: старт с середины ролика (5 с) дорендеривает хвост до конца,
                # а затем автоматически заворачивает в 0:00 и добирает первую половину.
                await cdp("Page.navigate", {"url": f"http://127.0.0.1:{srv_port}/?r=2"})
                for _ in range(60):
                    ok = await ev(
                        """(() => {
                        if (window.location.search !== '?r=2') return false;
                        const tab = [...document.querySelectorAll('button')].find(b => b.textContent && b.textContent.trim() === 'Монтаж');
                        if (tab && !document.querySelector('video')) tab.click();
                        const img = document.querySelector('.stage img');
                        return Boolean(img && img.complete && img.naturalWidth > 0);
                    })()"""
                    )
                    if ok:
                        break
                    await asyncio.sleep(0.15)
                # Прыгаем на 5 с на паузе и запускаем просмотр с середины (чистый usePreviewReady)
                await asyncio.sleep(0.2)
                await key("l", "KeyL")
                await asyncio.sleep(0.15)
                await key(" ", "Space")
                assert await wait_playing(), "Start from middle failed"
                # Ждём, пока фоновый предпросчёт покроет и 0:00..5:00, и 5:00..10:00
                covered_start = False
                bars = []
                for _ in range(60):
                    bars = json.loads(
                        await ev(
                            """JSON.stringify([...document.querySelectorAll('[class*="bg-accent/45"]')].map(el => ({
                                left: parseFloat(el.style.left || '0'),
                                width: parseFloat(el.style.width || '0')
                            })))"""
                        )
                    )
                    # Должен быть единый или покрывающий отрезок начиная от 0:00 (left <= 2) и шириной на весь ролик
                    if any(b["left"] <= 2 and b["width"] > 50 for b in bars):
                        covered_start = True
                        break
                    await asyncio.sleep(0.15)
                tc_mid = await tc()
                await key(" ", "Space")
                print(f"  Полный фон-предпросчёт со старта в середине (tc={tc_mid}): covered_start={covered_start} bars={bars}")
                if not covered_start:
                    failures.append("Wrap-around background prebuild did not render 0:00..5:00 when started from middle")

        asyncio.run(run_browser())
    finally:
        if edge:
            edge.terminate()
        srv.terminate()
        shutil.rmtree(work, ignore_errors=True)

    if failures:
        print("\nОШИБКИ:")
        for f in failures:
            print("  -", f)
        return 1
    print("\nВсе пиксельные и хоткей-проверки пройдены.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
