# NR: Leere Umgebung, die ein anderer Prozess noch hatte

- **Datum:** 2026-12-25
- **Ort:** `spike/outer-sandbox/box.js`, `tests/e2e/runner/box-support.mjs`

## Was geschah

`--clearenv` leert die Umgebung des Programms, `env` in der Box zeigte nichts. Prozess 1
der Box ist aber bubblewrap selbst, gestartet mit der ganzen Umgebung des Supervisors, und
`/proc/1/environ` ist fuer das Programm lesbar. Ein Token des Supervisors haette dort
gestanden.

Aufgefallen ist es nur, weil der Mutant "ohne `--clearenv`" ueberlebte: Es gab keinen Test.

Der zweite Fund aus derselben Runde: Zwei Mutanten machten jede Box kaputt, und die Tests
wurden **uebersprungen** statt rot. Die Frage "kann diese Maschine eine Box bauen?" wurde
mit dem Code beantwortet, der geprueft werden sollte.

## Regel

- Geheimnisse gar nicht erst uebergeben, statt sie am Ziel zu loeschen. Der Test sucht den
  Wert in **allen** Prozessen, die das Programm sieht.
- Eine Voraussetzung wird mit dem fremden Werkzeug geprueft, nie mit dem eigenen Code.
