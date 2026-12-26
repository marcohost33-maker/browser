# NR (Beinahe-Fehler): Ein anderswo bewaehrter Pin passt nicht zur eigenen Last

- **Datum:** 2026-12-26 (PR #70)
- **Ort:** `scripts/build-lazyfs.mjs` (Pin `3edad01`)

## Was fast schiefging

Ein Schwesterprojekt hat einen LazyFS-Job, der im CI gruen laeuft. Sein Pin
`fa7d32e` (2026-08-24) lag als "bewaehrt" nahe. Zwischen diesem Pin und `3edad01`
liegt aber Fix a65488d. Davor meldete `readdir` Eintraege mit
`FUSE_FILL_DIR_PLUS` und genullten Attributen, und der Kernel setzte jede
gelistete Datei auf 0 Byte. Der TUF-Client und sein Beobachter listen das
Metadatenverzeichnis (Sweep, Snapshot). Mit dem alten Pin haette die Matrix
leere Rollendateien gesehen und falsche K1-Befunde gemeldet. Oder schlimmer: Der
Harness waere so angepasst worden, dass er sie hinnimmt.

## Root-Cause

"Bewaehrt" galt fuer eine andere Last. Ob diese Last den Fehler ausloest, ist
nicht geprueft. Gruenes CI anderswo belegt, dass der Build laeuft, aber nicht,
dass die Semantik fuer die eigenen Systemaufrufe stimmt.

## Gegenmassnahme

- Bei Pins von Fremdcode das Upstream-Log zwischen den Kandidaten gegen die
  eigenen Systemaufrufe lesen (hier: `readdir`, `rename`, `fsync`, `open` auf
  Verzeichnissen).
- Den Grund des Pins neben den Pin schreiben (`PINS.lazyfs.why`). Ein
  Governance-Test verlangt diesen Grund.
- Die Kalibrierung misst die tragenden Eigenschaften an jedem Lauf, statt sie aus
  dem Quelltext anzunehmen.
