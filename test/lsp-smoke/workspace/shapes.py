"""Python fixture: a definition, a use, and one undefined name."""


def area(width: float, height: float) -> float:
    return width * height


def total(width: float, height: float) -> float:
    return area(width, height) * 2


# Deliberate: `missing_helper` does not exist. pylsp must complain here.
RESULT = missing_helper(1, 2)
