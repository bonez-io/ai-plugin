"""Retry schedule for outgoing webhooks."""

MAX_ATTEMPTS = 5


def next_delay(attempt: int) -> int:
    """Seconds to wait before the given attempt (1-based): 1, 4, 16, 64, 256."""
    return 4 ** (attempt - 1)


def should_retry(attempt: int, status: int) -> bool:
    return attempt < MAX_ATTEMPTS and status >= 500
