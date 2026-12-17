"""Очередь фоновых задач.

Кодирование и загрузка выполняются в отдельных пулах воркеров, поэтому
HTTP-эндпоинты никогда не блокируются: запрос ставит задачу в очередь и
сразу отвечает, а прогресс уходит клиенту через SSE.

Пулов два, потому что нагрузка разная: кодирование упирается в процессор
(1-2 параллельных задачи), а скачивание — в сеть (можно больше).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Any, Awaitable, Callable

from .. import config, paths
from .events import bus
from . import failures

#: Сколько строк лога держим в памяти на задачу.
_LOG_LIMIT = 400
#: Сколько символов ошибки доносим до окна. Остальное всегда лежит в журнале
#: задачи целиком.
_ERROR_LIMIT = 2000
#: Сколько завершённых задач храним в истории.
_HISTORY_LIMIT = 300


class StalledProcessError(RuntimeError):
    """Процесс ffmpeg завис и перестал продвигаться по времени."""

    def __init__(
        self,
        out_time: float,
        timeout: float,
        *,
        mode: str = "cpu",
    ) -> None:
        if mode == "gpu":
            message = (
                f"Кодирование на видеокарте зависло на отметке {out_time:.1f} с "
                f"(нет прогресса более {int(timeout)} с)."
            )
        elif mode == "gpu_fallback":
            message = (
                f"Кодирование зависло на видеокарте и повторно на процессоре "
                f"на отметке {out_time:.1f} с (нет прогресса более {int(timeout)} с)."
            )
        elif mode == "copy":
            message = (
                f"Нарезка зависла на отметке {out_time:.1f} с "
                f"(нет прогресса более {int(timeout)} с)."
            )
        else:
            message = (
                f"Кодирование на процессоре зависло на отметке {out_time:.1f} с "
                f"(нет прогресса более {int(timeout)} с)."
            )
        super().__init__(message)
        self.out_time = out_time
        self.timeout = timeout
        self.mode = mode
        self.hint = failures.stall_hint(mode)


class JobStatus(str, Enum):
    QUEUED = "queued"
    RUNNING = "running"
    DONE = "done"
    ERROR = "error"
    CANCELED = "canceled"


@dataclass
class Job:
    id: str
    kind: str                       # encode | image | download
    title: str
    status: JobStatus = JobStatus.QUEUED
    progress: float = 0.0           # 0..1
    message: str = "В очереди"
    source: str | None = None
    output: str | None = None
    error: str | None = None
    #: Понятное объяснение ошибки, если программа её узнала.
    hint: str | None = None
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    meta: dict[str, Any] = field(default_factory=dict)
    log: deque[str] = field(default_factory=lambda: deque(maxlen=_LOG_LIMIT))
    #: Как поставить задачу заново после перезапуска: вид и запрос
    #: (`core/leftover.py`). ``None`` — такую задачу не возвращаем.
    resume: dict[str, Any] | None = None

    def to_dict(self, *, with_log: bool = False) -> dict[str, Any]:
        data: dict[str, Any] = {
            "id": self.id,
            "kind": self.kind,
            "title": self.title,
            "status": self.status.value,
            "progress": round(self.progress, 4),
            "message": self.message,
            "source": self.source,
            "output": self.output,
            "error": self.error,
            "hint": self.hint,
            "createdAt": self.created_at,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "meta": self.meta,
        }
        if with_log:
            data["log"] = list(self.log)
        return data


class JobContext:
    """Ручки, которые доступны выполняющейся задаче."""

    def __init__(self, job: Job, manager: "JobManager") -> None:
        self.job = job
        self._manager = manager
        self._processes: set[asyncio.subprocess.Process] = set()
        self._last_emit = 0.0
        #: Файлы, которые задача начала писать: при отмене убираются они и
        #: всё, что начинается с их имени (``.part``, ``.ytdl``, куски).
        self.partials: set[Path] = set()

    # --- прогресс -------------------------------------------------------
    def progress(self, value: float, message: str | None = None) -> None:
        """Обновляет прогресс. События throttle-ятся, чтобы не залить SSE."""
        self.job.progress = max(0.0, min(1.0, value))
        if message:
            self.job.message = message
        now = time.monotonic()
        if now - self._last_emit >= 0.15 or self.job.progress >= 1.0:
            self._last_emit = now
            self._manager.emit(self.job)

    def log(self, line: str) -> None:
        line = line.rstrip()
        if not line:
            return
        self.job.log.append(line)
        bus.publish("job.log", {"id": self.job.id, "line": line})

    def meta(self, **values: Any) -> None:
        self.job.meta.update(values)

    # --- дочерние процессы ---------------------------------------------
    def partial(self, path: Path) -> None:
        """Запоминает недописанный файл — убрать его, если задачу отменят."""
        self.partials.add(path)
        self._remember()

    def track(self, process: asyncio.subprocess.Process) -> None:
        self._processes.add(process)
        self._remember()

    def _remember(self) -> None:
        """Задача начала писать файл — переписать файл незаконченного: если
        программа сейчас вылетит, его огрызок надо будет найти и убрать.
        Раньше этого места имя результата ещё не известно."""
        if self.job.resume:
            self._manager.save_soon()

    def untrack(self, process: asyncio.subprocess.Process) -> None:
        self._processes.discard(process)

    def kill_all(self) -> None:
        for process in list(self._processes):
            with contextlib.suppress(ProcessLookupError, OSError):
                process.kill()


Runner = Callable[[JobContext], Awaitable[None]]


def _discard_partial(job: Job, partials: set[Path] | None = None) -> None:
    """Убирает недописанный результат отменённой задачи.

    Кодировщик останавливают на полуслове, и в папке остаётся файл с обычным
    именем: в медиатеке он выглядит готовым, открывается в плеере, а внутри —
    половина ролика. Человек узнаёт об этом, когда файл уже отправлен.

    Тянуть время нельзя, но и торопиться некуда: файл ещё может быть занят
    только что убитым процессом, поэтому убираем его отдельной задачей, в
    несколько заходов.

    Загрузка своего результата до конца не знает, поэтому отмечает начатые
    файлы сама (``partials``): yt-dlp оставлял после отмены дорожки
    «.f299.mp4.part», «.ytdl» и куски «.part-Frag», и всё это лежало в
    «Скачанном» мусором.
    """
    targets = {Path(job.output)} if job.output else set()
    if not targets and not partials:
        return

    def leftovers() -> list[Path]:
        found = [path for path in targets if path.exists()]
        for base in partials or ():
            with contextlib.suppress(OSError):
                found += [
                    item for item in base.parent.iterdir()
                    if item.is_file() and item.name.startswith(base.name)
                ]
        return found

    async def cleanup() -> None:
        for delay in (0.0, 0.3, 1.0, 3.0):
            if delay:
                await asyncio.sleep(delay)
            left = 0
            for path in await asyncio.to_thread(leftovers):
                try:
                    await asyncio.to_thread(path.unlink)
                except FileNotFoundError:
                    pass
                except OSError:
                    left += 1
            if not left:
                return

    with contextlib.suppress(RuntimeError):
        asyncio.get_running_loop().create_task(cleanup())


class JobManager:
    def __init__(self) -> None:
        self._jobs: dict[str, Job] = {}
        self._order: deque[str] = deque()
        self._runners: dict[str, Runner] = {}
        self._contexts: dict[str, JobContext] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._queues: dict[str, asyncio.Queue[str]] = {}
        #: Воркеры по очередям. Список, а не число: его длину можно менять
        #: на ходу, не перезапуская программу.
        self._workers: dict[str, list[asyncio.Task[None]]] = {}
        #: Сколько воркеров в очереди должно остаться.
        self._limits: dict[str, int] = {}
        #: Кто из них сейчас ждёт задачу. Такого можно снять без потерь.
        self._idle: dict[str, set[asyncio.Task[None]]] = {}
        self._started = False
        #: Программа закрывается. Отличает остановку всей очереди от отмены
        #: одной задачи: в первом случае воркер обязан уйти, во втором — нет.
        self._stopping = False
        #: Незаконченное с прошлого запуска — ждёт ответа «продолжить» или
        #: «забыть» и до тех пор пишется в файл вместе с нынешним.
        self.leftover: list[dict[str, Any]] = []
        self._save_handle: asyncio.TimerHandle | None = None
        self._cpu_active = 0
        self._cpu_free = asyncio.Event()
        self._cpu_free.set()
        #: Завершённые временные задачи (ephemeral): в видимой очереди их нет,
        #: но по своему id они ещё пару минут отдают статус ``done`` клиентам,
        #: которые опрашивают /api/jobs/{id}.
        self._ephemeral_done: dict[str, tuple[float, Job]] = {}

    # --- жизненный цикл --------------------------------------------------
    async def start(self) -> None:
        if self._started:
            return
        self._started = True
        self._cpu_active = 0
        self._cpu_free = asyncio.Event()
        self._cpu_free.set()
        #: Завершённые временные задачи (ephemeral): в видимой очереди их нет,
        #: но по своему id они ещё пару минут отдают статус ``done`` клиентам,
        #: которые опрашивают /api/jobs/{id}.
        self._ephemeral_done: dict[str, tuple[float, Job]] = {}
        self.leftover = _read_unfinished()
        settings = config.load()
        # У видео и картинок свои очереди: кодирование видео занимает все ядра
        # само, а картинка маленькая, и на хорошем процессоре их идёт много.
        # Сколько именно — решает человек: подходящее число зависит от
        # конкретного компьютера, угадать его за него нельзя.
        pools = {
            "encode": max(1, settings.export.concurrency),
            "gpu": max(1, settings.export.gpu_concurrency),
            "image": max(1, settings.export.image_concurrency),
            "download": 3,
        }

        for pool, size in pools.items():
            self._queues[pool] = asyncio.Queue()
            self._workers[pool] = []
            self._idle[pool] = set()
            self._limits[pool] = size
            self._spawn(pool, size)

    def _spawn(self, pool: str, count: int) -> None:
        for _ in range(count):
            index = len(self._workers[pool])
            self._workers[pool].append(
                asyncio.create_task(self._worker(pool), name=f"{pool}-{index}")
            )

    def sizes(self) -> dict[str, int]:
        """Сколько задач каждая очередь ведёт прямо сейчас."""
        return {pool: len(tasks) for pool, tasks in self._workers.items()}

    def resize(self, pool: str, size: int) -> int:
        """Меняет число одновременных задач без перезапуска программы.

        Лишних воркеров снимаем среди тех, кто сейчас ждёт задачу: они стоят
        на пустой очереди, и отмена там ничего не рвёт. Занятые файлом уходят
        сами, закончив его, — прерывать готовую наполовину работу нельзя.
        """
        if pool not in self._queues:
            return 0
        size = max(1, size)
        self._limits[pool] = size
        if pool == "encode":
            self._cpu_free.set()
        workers = self._workers[pool]
        if len(workers) < size:
            self._spawn(pool, size - len(workers))
            return size
        extra = len(workers) - size
        for task in list(self._idle[pool]):
            if extra <= 0:
                break
            task.cancel()
            extra -= 1
        return size

    @contextlib.asynccontextmanager
    async def cpu_slot(self):
        """Общий лимит одновременных задач на процессоре по настройке ``encode``.

        Его делят и обычная очередь CPU, и задачи, переключившиеся с видеокарты.
        """
        while self._cpu_active >= self._limits.get("encode", 1):
            self._cpu_free.clear()
            await self._cpu_free.wait()
        self._cpu_active += 1
        try:
            yield
        finally:
            self._cpu_active -= 1
            self._cpu_free.set()

    async def stop(self) -> None:
        self._stopping = True
        for tasks in self._workers.values():
            for task in tasks:
                task.cancel()
        for task in self._tasks.values():
            task.cancel()
        for ctx in self._contexts.values():
            ctx.kill_all()
        everyone = [task for tasks in self._workers.values() for task in tasks]
        await asyncio.gather(*everyone, return_exceptions=True)
        self._workers.clear()
        self._idle.clear()
        self._started = False

    # --- публичный API ---------------------------------------------------
    def submit(
        self,
        *,
        kind: str,
        title: str,
        runner: Runner,
        pool: str = "encode",
        source: str | None = None,
        meta: dict[str, Any] | None = None,
        resume: dict[str, Any] | None = None,
    ) -> Job:
        job = Job(
            id=uuid.uuid4().hex[:12],
            kind=kind,
            title=title,
            source=source,
            meta=meta or {},
            resume=resume,
        )
        self._jobs[job.id] = job
        self._order.append(job.id)
        self._runners[job.id] = runner
        self._trim_history()
        self._queues[pool if pool in self._queues else "encode"].put_nowait(job.id)
        self.emit(job, event="job.created")
        if resume:
            self.save_soon()
        return job

    def _prune_ephemeral(self, ttl: float = 180.0) -> None:
        if not self._ephemeral_done:
            return
        cutoff = time.monotonic() - ttl
        stale = [jid for jid, (ts, _) in self._ephemeral_done.items() if ts < cutoff]
        for jid in stale:
            self._ephemeral_done.pop(jid, None)
        while len(self._ephemeral_done) > 64:
            oldest = next(iter(self._ephemeral_done))
            self._ephemeral_done.pop(oldest, None)

    def get(self, job_id: str) -> Job | None:
        job = self._jobs.get(job_id)
        if job is not None:
            return job
        self._prune_ephemeral()
        entry = self._ephemeral_done.get(job_id)
        return entry[1] if entry is not None else None

    def list(self) -> list[dict[str, Any]]:
        return [self._jobs[jid].to_dict() for jid in self._order if jid in self._jobs]

    def cancel(self, job_id: str) -> bool:
        job = self._jobs.get(job_id)
        if not job or job.status in {JobStatus.DONE, JobStatus.ERROR, JobStatus.CANCELED}:
            return False
        ctx = self._contexts.get(job_id)
        if ctx:
            ctx.kill_all()
        task = self._tasks.get(job_id)
        if task:
            task.cancel()
        else:
            # Задача ещё не стартовала — помечаем отменённой, воркер её пропустит.
            job.status = JobStatus.CANCELED
            job.message = "Отменено"
            job.finished_at = time.time()
            self.emit(job)
        self.save_soon()
        return True

    def clear_finished(self) -> int:
        removed = 0
        for job_id in list(self._order):
            job = self._jobs.get(job_id)
            if job and job.status in {JobStatus.DONE, JobStatus.ERROR, JobStatus.CANCELED}:
                self._forget(job_id)
                removed += 1
        bus.publish("jobs.cleared", {"removed": removed})
        return removed

    def emit(self, job: Job, event: str = "job.updated") -> None:
        bus.publish(event, job.to_dict())

    # --- внутреннее ------------------------------------------------------
    def _forget(self, job_id: str) -> None:
        self._jobs.pop(job_id, None)
        self._runners.pop(job_id, None)
        self._contexts.pop(job_id, None)
        self._tasks.pop(job_id, None)
        with contextlib.suppress(ValueError):
            self._order.remove(job_id)

    def _trim_history(self) -> None:
        finished = [
            jid for jid in self._order
            if (job := self._jobs.get(jid))
            and job.status in {JobStatus.DONE, JobStatus.ERROR, JobStatus.CANCELED}
        ]
        while len(self._order) > _HISTORY_LIMIT and finished:
            self._forget(finished.pop(0))

    async def _worker(self, pool: str) -> None:
        queue = self._queues[pool]
        me = asyncio.current_task()
        try:
            while True:
                # Если число задач уменьшили, лишний воркер уходит здесь —
                # когда предыдущий файл уже дописан, а новый ещё не взят.
                if me is not None and len(self._workers[pool]) > self._limits[pool]:
                    return
                if me is not None:
                    self._idle[pool].add(me)
                try:
                    job_id = await queue.get()
                finally:
                    if me is not None:
                        self._idle[pool].discard(me)
                try:
                    job = self._jobs.get(job_id)
                    runner = self._runners.get(job_id)
                    if not job or not runner or job.status is JobStatus.CANCELED:
                        continue
                    if pool == "encode":
                        async with self.cpu_slot():
                            if job.status is JobStatus.CANCELED:
                                continue
                            await self._execute(job, runner)
                    else:
                        await self._execute(job, runner)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # воркер не должен умирать из-за одной задачи
                    bus.publish("job.error", {"id": job_id, "error": str(exc)})
                finally:
                    queue.task_done()
        finally:
            if me is not None:
                with contextlib.suppress(ValueError):
                    self._workers[pool].remove(me)

    async def _execute(self, job: Job, runner: Runner) -> None:
        ctx = JobContext(job, self)
        self._contexts[job.id] = ctx
        job.status = JobStatus.RUNNING
        job.started_at = time.time()
        job.message = "Выполняется"
        self.emit(job)

        task = asyncio.current_task()
        if task:
            self._tasks[job.id] = task

        try:
            await runner(ctx)
            if job.status is JobStatus.RUNNING:
                job.status = JobStatus.DONE
                job.progress = 1.0
                job.message = "Готово"
        except asyncio.CancelledError:
            job.status = JobStatus.CANCELED
            job.message = "Отменено"
            ctx.kill_all()
            _discard_partial(job, ctx.partials)
            if self._stopping:
                # Программа закрывается — здесь воркер обязан уйти вместе с
                # ней. Проглоченная отмена оставляла его ждать новых задач, и
                # остановка очереди не заканчивалась никогда.
                raise
            # Отмена одной задачи не должна ронять воркер, поэтому дальше
            # исключение не пробрасываем.
        except Exception as exc:
            job.status = JobStatus.ERROR
            job.error = str(exc)
            # Разбираем всё, а не только вывод ffmpeg: «[WinError 2] Не удается
            # найти указанный файл» приходит от самой Windows и объяснения
            # требует не меньше. Загрузчики приносят объяснение сами,
            # отдельно от вывода (`download.ExplainedFailure`).
            job.hint = getattr(exc, "hint", None)
            if not job.hint and "Что делать" not in job.error:
                job.hint = failures.hint(job.error)
            job.message = "Ошибка"
            ctx.log(str(exc))
        finally:
            job.finished_at = time.time()
            self._tasks.pop(job.id, None)
            self._contexts.pop(job.id, None)
            if job.meta.get("ephemeral") and job.status is JobStatus.DONE:
                self._ephemeral_done[job.id] = (time.monotonic(), job)
                self._prune_ephemeral()
                self._forget(job.id)
            self.emit(job, event="job.finished")
            # Программа закрывается — файл не трогаем: в нём как раз то, что
            # не успело доделаться, и это вернём при следующем запуске.
            if job.resume and not self._stopping:
                self.save_soon()

    # --- незаконченное между запусками -----------------------------------
    def save_soon(self) -> None:
        """Записать незаконченные задачи в файл — с паузой: пачка из сотни
        файлов меняет очередь сотню раз подряд, а писать хватит одного."""
        if self._stopping:
            return
        with contextlib.suppress(RuntimeError):
            loop = asyncio.get_running_loop()
            if self._save_handle is None:
                self._save_handle = loop.call_later(0.5, self._save_now)

    def _save_now(self) -> None:
        self._save_handle = None
        items = [*self.leftover]
        for job_id in self._order:
            job = self._jobs.get(job_id)
            if not job or not job.resume or job.status not in {JobStatus.QUEUED, JobStatus.RUNNING}:
                continue
            item: dict[str, Any] = {**job.resume, "title": job.title}
            if job.status is JobStatus.RUNNING:
                # Оборвётся посередине — останется огрызок; его надо будет убрать.
                ctx = self._contexts.get(job.id)
                parts = [str(path) for path in (ctx.partials if ctx else ())]
                if job.output:
                    parts.append(job.output)
                item["partials"] = parts
            items.append(item)
        with contextlib.suppress(RuntimeError):
            asyncio.get_running_loop().create_task(asyncio.to_thread(_write_unfinished, items))


def failure_text(lines: list[str], code: int = 1) -> str:
    """Собирает сообщение об ошибке из вывода ffmpeg.

    Берём начало, а не конец: причина стоит первой, а дальше идут её
    последствия. Раньше до человека доходило «Task finished with error»,
    а настоящее «Invalid PNG signature» отрезалось.
    """
    text = chr(10).join(lines).strip()
    if not text:
        return f"ffmpeg завершился с кодом {code}"
    if len(text) > _ERROR_LIMIT:
        hidden = len(text) - _ERROR_LIMIT
        text = (
            text[:_ERROR_LIMIT].rstrip()
            + f"{chr(10)}… и ещё {hidden} символов — весь вывод в журнале задачи."
        )
    # Разбор здесь не зовём: он один на всю задачу и стоит в `_execute`,
    # куда стекаются и ошибки ffmpeg, и ошибки самой Windows.
    return text


manager = JobManager()


def apply_limits() -> dict[str, int]:
    """Приводит очереди в соответствие с настройками — без перезапуска."""
    settings = config.load()
    manager.resize("encode", settings.export.concurrency)
    manager.resize("gpu", settings.export.gpu_concurrency)
    manager.resize("image", settings.export.image_concurrency)
    return manager.sizes()


# --- утилита запуска ffmpeg с разбором прогресса -------------------------

async def run_ffmpeg(
    ctx: JobContext,
    args: list[str],
    *,
    total_duration: float | None,
    base: float = 0.0,
    span: float = 1.0,
    label: str = "Кодирование",
    stall_timeout: float | None = None,
    stall_mode: str = "cpu",
) -> None:
    """Запускает ffmpeg и транслирует прогресс из ``-progress pipe:1``.

    Если задан ``stall_timeout``, следит за ростом ``out_time`` и принудительно
    останавливает зависший процесс, выбрасывая ``StalledProcessError``.
    """
    from . import binaries

    process = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
        # Ручная команда без `-nostats` пишет строку статистики без перевода
        # строки, и она растёт; при обычном пределе в 64 КБ чтение падало.
        limit=1024 * 1024,
    )
    ctx.track(process)

    saw_progress = False
    finished_encoding = False
    last_out_time: float | None = None
    last_advance = time.monotonic()
    stalled = False
    stalled_limit = stall_timeout or 0.0

    async def read_progress() -> None:
        nonlocal saw_progress, finished_encoding, last_out_time, last_advance
        assert process.stdout is not None
        speed = ""
        async for raw in process.stdout:
            line = raw.decode("utf-8", "replace").strip()
            if not line or "=" not in line:
                continue
            key, _, value = line.partition("=")
            if key == "speed":
                speed = value.strip()
            elif key in {"out_time_us", "out_time_ms"}:
                if not saw_progress:
                    saw_progress = True
                    last_advance = time.monotonic()
                try:
                    micros = float(value)
                except ValueError:
                    continue
                # out_time_ms в ffmpeg исторически тоже в микросекундах.
                seconds = micros / 1_000_000
                if last_out_time is None or seconds > last_out_time + 0.05:
                    last_out_time = seconds
                    last_advance = time.monotonic()
                if total_duration and total_duration > 0:
                    ratio = min(seconds / total_duration, 1.0)
                    suffix = f" · {speed}" if speed and speed != "N/A" else ""
                    ctx.progress(base + span * ratio, f"{label}{suffix}")
            elif key == "progress":
                if not saw_progress:
                    saw_progress = True
                    last_advance = time.monotonic()
                if value == "end":
                    finished_encoding = True
                    ctx.progress(base + span, label)

    stderr_lines: list[str] = []

    async def read_stderr() -> None:
        assert process.stderr is not None
        async for raw in process.stderr:
            line = raw.decode("utf-8", "replace").rstrip()
            if line:
                stderr_lines.append(line)
                ctx.log(line)

    async def watchdog() -> None:
        nonlocal stalled, stalled_limit
        assert stall_timeout is not None
        while process.returncode is None:
            await asyncio.sleep(2.0)
            if finished_encoding:
                return
            if not saw_progress:
                limit = max(stall_timeout * 2, 90.0)
            else:
                # В конце файла ffmpeg может долго переносить заголовок MP4
                # (-movflags +faststart) на жёстком диске — даём запас.
                near_end = (
                    total_duration is not None
                    and total_duration > 0
                    and last_out_time is not None
                    and last_out_time >= total_duration - 2.0
                )
                limit = max(stall_timeout * 4, 240.0) if near_end else stall_timeout
            if time.monotonic() - last_advance > limit:
                stalled = True
                stalled_limit = limit
                at = max(last_out_time or 0.0, 0.0)
                ctx.log(
                    f"Кодировщик перестал выдавать кадры на {at:.1f} с "
                    f"(нет прогресса более {int(limit)} с) — останавливаем процесс."
                )
                with contextlib.suppress(ProcessLookupError, OSError):
                    process.kill()
                return

    watch_task = (
        asyncio.create_task(watchdog())
        if stall_timeout and stall_timeout > 0
        else None
    )

    try:
        await asyncio.gather(read_progress(), read_stderr())
        code = await process.wait()
    finally:
        if watch_task is not None:
            watch_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await watch_task
        ctx.untrack(process)
        # Чтение вывода упало — задача станет «Ошибкой», а ffmpeg не должен
        # остаться дописывать файл в фоне.
        if process.returncode is None:
            with contextlib.suppress(ProcessLookupError, OSError):
                process.kill()
            with contextlib.suppress(Exception):
                await process.wait()

    if stalled:
        raise StalledProcessError(
            max(last_out_time or 0.0, 0.0),
            stalled_limit,
            mode=stall_mode,
        )

    if code != 0:
        raise RuntimeError(failure_text(stderr_lines, code))


def _unfinished_file() -> Path:
    return paths.data_dir() / "queue.json"


def _read_unfinished() -> list[dict[str, Any]]:
    """Незаконченные задачи прошлого запуска (`JobManager.save_soon`)."""
    with contextlib.suppress(OSError, ValueError):
        data = json.loads(_unfinished_file().read_text("utf-8"))
        if isinstance(data, list):
            return [item for item in data if isinstance(item, dict) and item.get("type")]
    return []


_write_lock = threading.Lock()


def _write_unfinished(items: list[dict[str, Any]]) -> None:
    target = _unfinished_file()
    with _write_lock, contextlib.suppress(OSError):
        if not items:
            target.unlink(missing_ok=True)
            return
        partial = target.with_suffix(".part")
        partial.write_text(json.dumps(items, ensure_ascii=False), "utf-8")
        partial.replace(target)
