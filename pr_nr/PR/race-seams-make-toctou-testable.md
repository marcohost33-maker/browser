# PR: Zeitfenster-Naehte machen TOCTOU-Fehler test- und mutierbar

- **Datum:** 2026-12-02
- **Ort:** `tests/activation/trust-boundary.test.js`,
  `tests/tuf/tuf-client-trust-boundary.test.js`

## Was funktioniert hat

Die Fehler aus NR `judged-on-another-name-than-used` zeigen sich nur, wenn sich
zwischen zwei Schritten etwas aendert. Statt auf echte Nebenlaeufigkeit zu hoffen,
setzt der Test genau dort an:

- **Store:** ein Adapter-Wrapper, der in `realpath()` zuerst einen Link umbiegt, und
  einer, der in `mkdir()` zuerst einen Link an den Root-Namen legt.
- **TUF-Client:** Test-Naehte `probes.directory.afterCanonicalize` (Link nach der
  Kanonisierung umbiegen) und `initClient(..., probes).beforeWrite` (Verzeichnis oder
  Link zwischen Pruefung und `mkdir -p` unterschieben), in Produktion nie gesetzt.

Jede Naht hat mindestens einen Mutanten, der genau den alten Ablauf wiederherstellt
(Pruefung am angefragten Pfad, `mkdir` vertraut, Ortsvergleich entfernt), und der
Mutant stirbt am gezielten Test, nicht nur zufaellig an einem anderen (einzeln mit
`--test-name-pattern` nachgeprueft).

## Warum es wirkt

- Deterministisch: das Fenster wird jedes Mal getroffen, kein Flake.
- Der Angriff wird so ausgefuehrt, wie ihn ein anderes Konto ausfuehren wuerde
  (Link umbiegen, Eintrag in Sticky-Verzeichnis anlegen), nur ohne zweites Konto.
- Die Naht liegt am Beginn des Fensters (Lehre aus NR `test-seam-after-the-guard`).

## Grenze

Eigentum eines anderen Kontos laesst sich ohne Privilegien nicht herstellen; dafuer
meldet der Adapter (Store) einen fremden Eigentuemer, oder der Test laeuft nur als
root (TUF-Client, im CI sichtbar uebersprungen).
