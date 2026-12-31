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
    return spelling or value, Decimal(value), "cents"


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
        ("seven-tritave", [c("271.7"), c("543.4"), c("815.1"), c("1086.8"), c("1358.5"), c("1630.2"), c("1901.955")]),
        ("seven-mixed", [c("100.5"), r(9, 8), c("350.25"), r(4, 3), c("700.0"), r(15, 8), r(2)]),
        ("eight-harmonics", [r(9), r(10), r(11), r(12), r(13), r(14), r(15), r(16)]),
        ("eight-duplicates", [c("0.0"), c("0.0"), c("300.0"), c("300.0"), c("600.0"), c("600.0"), c("900.0"), c("1200.0")]),
        ("nine-rational", [r(11, 10), r(6, 5), r(5, 4), r(4, 3), r(7, 5), r(3, 2), r(8, 5), r(9, 5), r(2)]),
        ("ten-equal", [c(f"{i * 120}.0") for i in range(1, 11)]),
        ("eleven-odd", [r(1, 1), r(9, 8), r(7, 6), r(5, 4), r(21, 16), r(3, 2), r(14, 9), r(5, 3), r(7, 4), r(15, 8), r(2)]),
        ("twelve-altered", [c(f"{i}.0") for i in (80, 210, 290, 390, 510, 610, 710, 810, 900, 1010, 1100, 1200)]),
        ("thirteen-nonoctave", [c(f"{i * 100}.0") for i in range(1, 14)]),
        ("nineteen-equal", [c(str(Decimal(i) * 1200 / 19)) for i in range(1, 20)]),
        ("five-near-unison", [c("1.0"), c("2.0"), c("3.0"), c("4.0"), c("5.0")]),
        ("exponent-mixed", [c("125", "+1.25e2"), r(3, 2), c("900", "9.0e2"), r(2)]),
        ("physical-lines", [r(9, 8), r(4, 3), r(3, 2), r(2)]),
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
    lines = ["! synthetic reference", description, str(len(tones))]
    lines.extend(token for token, _, _ in tones)
    if name == "physical-lines":
        lines = ["! π scale", "", "\u2003" + description + "\u2003", "", "4", "! first", tones[0][0],
                 "", tones[1][0], "! second", tones[2][0], tones[3][0]]
        content = "\r\n".join(lines) + "\r\n"
    else:
        content = "\n".join(lines) + "\n"
    return {
        "id": f"synthetic-{name}",
        "content": content,
        "name": "Unnamed",
        "description": description,
        "frequencies": frequency_table(tones),
    }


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
    additions = []
    for entry in corpus:
        formatted = json.dumps(entry, ensure_ascii=False, indent=4)
        additions.append("\n".join("        " + line for line in formatted.splitlines()))
    output = original[:last_original_end] + ",\n" + ",\n".join(additions) + "\n    " + original[cursor:]
    if '"syntheticReference":' not in output:
        provenance = {
            "generator": "scalaParityReference.py",
            "method": "100-digit Decimal, explicit rational and cents semantics; direct period multiplication",
            "caseIdPrefix": "synthetic-",
        }
        metadata = json.dumps(provenance, indent=4).replace("\n", "\n    ")
        output = output.replace('    "parsed":', f'    "syntheticReference": {metadata},\n    "parsed":', 1)
    path.write_text(output, encoding="utf-8")


if __name__ == "__main__":
    write_corpus()
