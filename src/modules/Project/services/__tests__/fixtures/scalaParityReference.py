"""Generate the synthetic portion of scalaParity.json with Python 3.

Each tone pairs its Scala spelling with an independently specified ratio or
decimal-cent value. The frequency oracle never parses Scala text. Historical
entries and their provenance are retained.
"""

from decimal import Decimal, localcontext
import json
from pathlib import Path


def ratio(numerator, denominator=None):
    token = str(numerator) if denominator is None else f"{numerator}/{denominator}"
    return token, Decimal(numerator) / Decimal(denominator or 1), "ratio"


def cents(value, spelling=None):
    token = spelling or value
    if "." not in token:
        raise ValueError(f"Scala cents spelling must contain a decimal point: {token!r}")
    return token, Decimal(value), "cents"


def cases():
    r = ratio
    c = cents
    return [
        ("singleton-near-above", [r(1001, 1000)]),
        ("singleton-near-below", [r(999, 1000)]),
        ("two-cent-steps", [c("50.0"), c("100.0")]),
        ("two-ratios", [r(17, 16), r(9, 8)]),
        ("two-negative", [c("-75.0"), c("100.0")]),
        ("three-ratios", [r(17, 16), r(9, 8), r(6, 5)]),
        ("three-nonoctave", [c("50.0"), c("125.0"), c("200.0")]),
        ("three-duplicate", [r(9, 8), r(9, 8), r(6, 5)]),
        ("three-unordered", [c("150.0"), c("25.0"), c("200.0")]),
        ("four-ratios", [r(17, 16), r(9, 8), r(6, 5), r(5, 4)]),
        ("four-mixed", [c("45.5"), r(9, 8), c("250.25"), r(5, 4)]),
        ("four-negative", [c("-200.0"), c("-50.0"), c("100.0"), c("300.0")]),
        ("four-unison", [r(1, 1), r(17, 16), r(9, 8), r(5, 4)]),
        ("five-pentatonic", [r(9, 8), r(5, 4), r(4, 3), r(3, 2), r(4, 3)]),
        ("five-nonoctave", [r(5, 4), r(3, 2), r(7, 4), r(5, 2), r(3, 2)]),
        ("five-descending", [c("800.0"), c("600.0"), c("400.0"), c("200.0"), c("1000.0")]),
        ("five-microsteps", [c("0.125"), c("0.25"), c("0.375"), c("0.5"), c("1.0")]),
        ("six-ratios", [r(16, 15), r(9, 8), r(6, 5), r(5, 4), r(4, 3), r(3, 2)]),
        ("six-negative-period", [c("-100.0"), c("-200.0"), c("-300.0"), c("-400.0"), c("-500.0"), c("-600.0")]),
        ("seven-diatonic", [r(9, 8), r(5, 4), r(4, 3), r(3, 2), r(5, 3), r(15, 8), r(2)]),
        (
            "thirteen-tritave",
            [c(str(Decimal(i) * Decimal("1901.955") / 13)) for i in range(1, 13)] + [c("1901.955")],
        ),
        ("seven-mixed", [c("100.5"), r(9, 8), c("350.25"), r(4, 3), c("700.0"), r(15, 8), r(2)]),
        ("eight-harmonics", [r(9, 8), r(10, 8), r(11, 8), r(12, 8), r(13, 8), r(14, 8), r(15, 8), r(2)]),
        ("eight-duplicates", [c("0.0"), c("0.0"), c("300.0"), c("300.0"), c("600.0"), c("600.0"), c("900.0"), c("1200.0")]),
        ("nine-rational", [r(11, 10), r(6, 5), r(5, 4), r(4, 3), r(7, 5), r(3, 2), r(8, 5), r(9, 5), r(2)]),
        ("ten-equal", [c(f"{i * 120}.0") for i in range(1, 11)]),
        ("eleven-odd", [r(1, 1), r(9, 8), r(7, 6), r(5, 4), r(21, 16), r(3, 2), r(14, 9), r(5, 3), r(7, 4), r(15, 8), r(2)]),
        ("twelve-altered", [c(f"{i}.0") for i in (80, 210, 290, 390, 510, 610, 710, 810, 900, 1010, 1100, 1200)]),
        ("thirteen-nonoctave", [c(f"{i * 100}.0") for i in range(1, 14)]),
        ("nineteen-equal", [c(str(Decimal(i) * 1200 / 19)) for i in range(1, 19)] + [c("1200.0")]),
        ("five-near-unison", [c("1.0"), c("2.0"), c("3.0"), c("4.0"), c("5.0")]),
        (
            "exponent-mixed",
            [c("125", "+1.25e2"), r(9, 8), c("350", "3.5E2"), r(4, 3), c("700", "7.0e2"), c("950", "+9.5E+2"), r(2)],
        ),
        ("physical-lines", [r(9, 8), r(5, 4), r(4, 3), r(3, 2), r(5, 3), r(15, 8), r(2)]),
        ("twenty-four-quartertone", [c(f"{i * 50}.0") for i in range(1, 25)]),
    ]


def frequency_table(tones):
    values = [
        value if kind == "ratio" else (Decimal(2).ln() * value / 1200).exp()
        for _, value, kind in tones
    ]
    period = values[-1]
    degrees = [Decimal(1), *values[:-1]]
    frequencies = []
    for note in range(128):
        periods, degree = divmod(note - 69, len(degrees))
        frequencies.append(float(440 * period ** periods * degrees[degree]))
    return frequencies


def reference_case(name, tones):
    description = f"Synthetic {name}"
    if name == "physical-lines":
        lines = [
            "! π scale",
            "",
            "\u2003" + description + "\u2003",
            "",
            str(len(tones)),
            "! first",
            tones[0][0],
            "",
            tones[1][0],
            "! second",
            *(token for token, _, _ in tones[2:]),
        ]
        content = "\r\n".join(lines) + "\r\n"
    else:
        lines = ["! synthetic reference", description, str(len(tones))]
        lines.extend(token for token, _, _ in tones)
        content = "\n".join(lines) + "\n"
    return {
        "id": f"synthetic-{name}",
        "content": content,
        "name": "Unnamed",
        "description": description,
        "frequencies": frequency_table(tones),
    }


def format_float(value):
    text = json.dumps(value)
    if "e" in text:
        mantissa, exponent = text.split("e", 1)
        sign = "-" if exponent.startswith("-") else ""
        digits = exponent.lstrip("+-0") or "0"
        return f"{mantissa}e{sign}{digits}"
    return text


def format_frequencies(frequencies):
    indent = " " * 16
    lines = []
    current = ""
    last_index = len(frequencies) - 1
    for index, value in enumerate(frequencies):
        token = format_float(value) + ("," if index < last_index else "")
        if not current:
            current = indent + token
        elif len(current) + 1 + len(token) <= 120:
            current = f"{current} {token}"
        else:
            lines.append(current)
            current = indent + token
    if current:
        lines.append(current)
    return "\n".join(lines)


def format_entry(entry):
    fields = [
        f'            "id": {json.dumps(entry["id"], ensure_ascii=False)},',
        f'            "content": {json.dumps(entry["content"], ensure_ascii=False)},',
        f'            "name": {json.dumps(entry["name"], ensure_ascii=False)},',
        f'            "description": {json.dumps(entry["description"], ensure_ascii=False)},',
        '            "frequencies": [',
        format_frequencies(entry["frequencies"]),
        "            ]",
    ]
    return "        {\n" + "\n".join(fields) + "\n        }"


def upsert_synthetic_reference(text, decoder):
    provenance = {
        "generator": "scalaParityReference.py",
        "method": "100-digit Decimal, explicit rational and cents semantics; direct period multiplication",
        "caseIdPrefix": "synthetic-",
    }
    metadata = json.dumps(provenance, indent=4).replace("\n", "\n    ")
    marker = '    "syntheticReference":'
    if marker in text:
        key_start = text.index(marker)
        value_start = next(
            index
            for index in range(key_start + len(marker), len(text))
            if not text[index].isspace()
        )
        _, value_end = decoder.raw_decode(text, value_start)
        return text[:key_start] + f"{marker} {metadata}" + text[value_end:]
    return text.replace('    "parsed":', f"{marker} {metadata},\n    \"parsed\":", 1)


def write_corpus():
    path = Path(__file__).with_name("scalaParity.json")
    original = path.read_text(encoding="utf-8")
    decoder = json.JSONDecoder()
    start = original.index('"parsed":') + len('"parsed":')
    cursor = original.index("[", start) + 1
    last_original_end = cursor
    while True:
        cursor = next(index for index in range(cursor, len(original)) if not original[index].isspace())
        if original[cursor] == "]":
            break
        entry, end = decoder.raw_decode(original, cursor)
        if not entry["id"].startswith("synthetic-"):
            last_original_end = end
        cursor = next(index for index in range(end, len(original)) if not original[index].isspace())
        if original[cursor] == ",":
            cursor += 1
    with localcontext() as context:
        context.prec = 100
        corpus = [reference_case(name, tones) for name, tones in cases()]
    additions = [format_entry(entry) for entry in corpus]
    output = original[:last_original_end] + ",\n" + ",\n".join(additions) + "\n    " + original[cursor:]
    output = upsert_synthetic_reference(output, decoder)
    path.write_text(output, encoding="utf-8")


if __name__ == "__main__":
    write_corpus()
