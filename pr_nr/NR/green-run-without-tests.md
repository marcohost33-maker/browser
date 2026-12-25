# NR: Gruener Testlauf, in dem Tests fehlten

- **Datum:** 2026-12-25
- **Ort:** `package.json` (`test`), `scripts/run-tests.js`

## Was geschah

`npm test` war `node --test "tests/**/*.test.js"`. Gemessen mit Node 22.24.0: der Lauf
endet mit Exit-Code 0, wenn

- eine Testdatei leer ist,
- eine Datei vor dem fehlschlagenden Test `process.exit(0)` aufruft,
- ein Test mit `todo` fehlschlaegt,
- eine Datei `*.test.mjs` heisst und vom Muster nicht erfasst wird,
- das Muster gar keine Datei trifft.

Dazu kam ein stiller Fall im eigenen Bestand: Die volle Crash-Matrix und der Test mit
einem zweiten Konto liefen in keinem Workflow. Beide meldeten "skipped", der Lauf blieb
gruen.

## Root-Cause

Der Exit-Code beantwortet "ist etwas rot?", nicht "ist alles gelaufen?". Niemand hielt
fest, was haette laufen muessen.

## Regel

Vollstaendigkeit ist ein Vergleich, keine Zahl: Plan (Dateien laut git) gegen Ereignisse
(je Datei genau eine Abschlussmeldung), in beide Richtungen. Jeder erlaubte Skip steht
mit Bedingung und Ersatz in `tests/expected-skips.json`; ein Eintrag, der nicht mehr
zutrifft, ist ebenfalls ein Fehler.
