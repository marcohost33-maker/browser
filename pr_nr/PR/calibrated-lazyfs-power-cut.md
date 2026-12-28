# PR: Gemessener Stromausfall auf LazyFS, kalibriert und mit Kontrollen

- **Datum:** 2026-12-26 (PR #70)
- **Ort:** `tests/tuf/tuf-client-lazyfs.test.js`, `tests/support/lazyfs.mjs`,
  `scripts/build-lazyfs.mjs`, `.github/workflows/power-loss-lazyfs.yml`

## Was funktioniert hat

Seit dem 2026-11-10 war der Stromausfall nur modelliert (ALICE). Jetzt wird die
Datenhaelfte gemessen, nach dem Jepsen-Muster "Kill, dann ungesyncte Writes
verlieren". Jeder Kill-Punkt der bestehenden Matrix wird mit `lazyfs::clear-cache`
geschnitten, und derselbe Beobachter prueft K1-K6. Der Fremdcode wird nur im CI
gebaut, aus gepinnten Commits und ohne weiteren Download. Die Laeufe 51872734264
und 51873581553 waren beim ersten Versuch gruen: 86/86 Schnitte.

## Warum es wirkt

Ein gruener Lauf kann hier nicht leer sein, weil jede Kontrolle das Gegenteil
festnagelt:

- **Kalibrierung an jedem Lauf:** Ungesynct geht verloren, gesynct bleibt, Rename
  und Unlink werden nie zurueckgerollt.
- **Kanarienvogel je Schnitt:** Eine ungesyncte Datei muss danach leer sein, sonst
  hat dieser Schnitt nichts bewiesen.
- **Byte-Vergleich der veroeffentlichten Dateien vor und nach dem Schnitt:** Mit
  allen Barrieren aendert er nichts, mit der Luege genau ab dem ersten Rename.
- **Negativkontrolle mit identischer Schrittfolge:** Der Worker quittiert `fsync`,
  ohne ihn auszufuehren. Der Drift-Waechter bleibt gruen, nur die Barriere fehlt.
  - Gefordert: erkannt an jedem Punkt nach dem ersten Rename und an keinem davor.
  - Als Erkennung zaehlt nur eine Vertrags-Assertion, kein abgestuerzter Beobachter.
- **Null-Backend:** Dieselbe Luege ohne Datenverlust bleibt unerkannt. Die
  Erkennung stammt also aus LazyFS, nicht aus dem Harness.
- **Blinder Fleck als Test:** Ein fehlender Verzeichnis-`fsync` bleibt fuer LazyFS
  unsichtbar, weil Metadaten direkt durchgereicht werden. Aendert sich das, sagt
  es der Test, und die Doku muss nachziehen.
- **Kein stiller Skip:** Im CI ist ein Skip ein Fehler, und die gelaufenen Tests
  werden mit den Namen in `tests/expected-skips.json` verglichen (bis 2026-12-28 mit
  einer festen Zahl). Die Evidenz haengt ueber den SHA-256 des Binaries am Build.

Aus Schwesterprojekten uebernommen (destilliert):

- ein Leser am Abschluss-FIFO fuer die ganze Lebensdauer des Mounts;
- relativer `--config-path`: ein Wert, der "-o" enthaelt, laedt still die
  Standardkonfiguration;
- CMake-Policy-Floor fuer toml11 unter CMake 4;
- Kanarienvogel je Fall.

## Nachtrag (2026-12-28): derselbe Aufbau fuer den Activation-Store

347 Absturzpunkte, je ein Schnitt vor und nach der Recovery (PR #72). Zwei Dinge kamen
dazu:

- **Eine Luege je Barriere statt einer fuer alle.** Mit allen Syncs zugleich verdeckt die
  leere Sperrdatei jeden anderen Schaden. Getrennt zeigt jede Luege ihre eigene Stelle.
- **Die Stellen kommen aus der Spur.** Der Test rechnet aus dem Ablauf aus, an welchen
  Punkten eine Luege auffallen muss, und verlangt genau diese.

## Grenze

- Nur die Datenhaelfte; Verzeichniseintraege bleiben beim Modell.
- Keine reale Hardware, keine Umordnung von Metadatenoperationen.
- Das Artefakt war aus der Arbeitsumgebung nicht ladbar (Blob-Host gesperrt).
  Deshalb schreibt die Kalibrierung Commit, Binary, Backing-Dateisystem, Kernel und
  FUSE-Version zusaetzlich ins Job-Log.
