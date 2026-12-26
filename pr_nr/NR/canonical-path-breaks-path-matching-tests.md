# NR: Kanonischer Store-Pfad brach Tests, die Adapter-Pfade vergleichen (nur macOS)

- **Datum:** 2026-12-02
- **Ort:** `tests/activation/activation-store.test.js` (Hilfsfunktion `workspace`)

## Was scheiterte

Nach der Kontogrenze (Store arbeitet auf dem kanonischen Pfad) waren lokal unter
Linux alle Tests gruen, im CI-Lauf `activation store (macos-15)` fielen zwei:
"verification streams objects ..." (`readFile: 0` statt `1`) und "a read racing a
commit ...". Kein Fehler im Store, Fehler im Testcode.

## Root-Cause

Beide Tests zaehlen bzw. stoeren Adapter-Aufrufe ueber einen Pfadvergleich mit dem
eigenen, nicht kanonischen `root`. Unter macOS ist `/var` ein Link auf
`/private/var`, also meldet `os.tmpdir()` einen Pfad, der nach `realpath` anders
heisst. Unter Linux ist `/tmp` kein Link, der Unterschied blieb unsichtbar. Das
Risiko war beim Entwurf erkannt ("Tests nutzen ihr eigenes `root`"), aber nur fuer
Dateioperationen durchdacht, nicht fuer Pfadvergleiche.

## Behebung

`workspace()` liefert den kanonischen Pfad. Vorher/nachher lokal reproduziert mit
`TMPDIR` auf einen Link: 69 bestanden / 2 Fehler, danach 71 / 0; Real-FS-Matrix
unter demselben `TMPDIR` 312/312.

## Lehre

Eine Aenderung, die Pfade kanonisiert, lokal mit einem verlinkten `TMPDIR` pruefen,
bevor die CI es auf einer anderen Plattform tut.
