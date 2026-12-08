"""Invoice PDF rendering (server side)."""


def render_invoice(invoice: dict) -> bytes:
    lines = [f"Invoice {invoice['id']}"] + [f"{i['name']}: {i['cents']}" for i in invoice["items"]]
    return "\n".join(lines).encode()
