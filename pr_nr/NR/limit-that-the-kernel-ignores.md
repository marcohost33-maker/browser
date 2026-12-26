# NR: Grenze, die der Kernel ignoriert

- **Datum:** 2026-12-25
- **Ort:** `spike/outer-sandbox/box.js`, `spike/outer-sandbox/observe.js`

## Was geschah

Die Box setzte die Grenze fuer Speicherabbilder auf 0, und die Pruefung von aussen verlangte
genau das. Lokal war alles gruen. Auf dem CI-Rechner blieb der Absturz des Renderers im
Electron-Geruest unbemerkt.

Es sah nach einem Zeitproblem aus. Tatsaechlich reicht dieser Rechner Speicherabbilder an
`systemd-coredump` weiter. Dann ignoriert der Kernel die Grenze, ausser sie ist genau 1. Der
Speicher des Browsers ging also an ein Programm ausserhalb der Box, und solange das
dauerte, galt der Prozess nicht als beendet.

## Regel

- Einen roten Lauf auf einer anderen Maschine zuerst als Befund lesen. Eine laengere
  Schranke haette den Test gruen gemacht und die Luecke verdeckt.
- Eine Grenze gilt erst, wenn im Quelltext steht, wann sie nicht gilt.
