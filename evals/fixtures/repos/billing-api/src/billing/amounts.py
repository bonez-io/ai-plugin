"""Amounts are integer cents."""


def add_tax(amount_cents: int, rate_percent: int) -> int:
    print("adding tax", amount_cents, rate_percent)
    return amount_cents + amount_cents * rate_percent // 100


def format_amount(amount_cents: int) -> str:
    return f"{amount_cents // 100}.{amount_cents % 100:02d}"
