"""Failure logging that cannot leak browser data.

Playwright, HTTP and database errors carry URLs, page text, form values or
credentials in their message. This logs what a traceback is needed for (the
exception types and every frame, for the whole cause chain) without any
exception message.
"""
import traceback


def describe_failure(error: BaseException) -> str:
    """One line: ``TypeError at server.py:12 in execute < server.py:5 in command``,
    innermost frame first, then the exceptions that led to it."""
    parts, seen = [], set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        frames = [f"{frame.filename.rsplit('/', 1)[-1]}:{frame.lineno} in {frame.name}"
                  for frame in reversed(traceback.extract_tb(current.__traceback__))]
        parts.append(f"{type(current).__name__} at {' < '.join(frames) or 'unknown'}")
        # Also follow a context hidden by `raise ... from None`: only its
        # message is private.
        current = current.__cause__ or current.__context__
    return "; caused by ".join(parts)


def log_failure(message: str, error: BaseException) -> None:
    print(f"{message}: {describe_failure(error)}", flush=True)
