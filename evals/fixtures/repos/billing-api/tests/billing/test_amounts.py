from src.billing.amounts import to_display


def test_to_display():
    assert to_display(1050) == "10.50"
