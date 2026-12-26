# PR: I/O-Fehler an jedem Schritt, nicht nur Abstuerze

- **Datum:** 2026-12-26 (PR #70)
- **Ort:** `tests/tuf/tuf-client-io-error.test.js`, `process-kill-worker.mjs`
  (`failAt`, `failCode`)

## Was funktioniert hat

Kill-Matrix, Stromausfall-Modell und LazyFS haben eines gemeinsam: Kein Aufruf
scheitert, der Prozess oder die Daten verschwinden nur. Ein voller Datentraeger
(ENOSPC) oder ein defektes Geraet (EIO) laesst den Prozess dagegen leben, und
dann laeuft die Fehlerbehandlung des Clients selbst. Derselbe Worker laesst jetzt
den Schritt *k* mit dem realistischen Code scheitern, statt den Prozess zu toeten.

Geprueft wird I1-I3 plus K1-K5:

- **I1:** Der Refresh lehnt mit genau diesem Code ab.
- **I2:** Nach dem Fehler wird nichts mehr veroeffentlicht.
- **I3:** Es bleibt kein Temp zurueck.

Das sind 83 Punkte in 13 s. Der Client haelt heute schon alles.

## Warum es wirkt

- Die Infrastruktur ist wiederverwendet: Spur, Drift-Waechter und Beobachter.
  Nur der Ausgang eines Schritts ist anders.
- Zwei Mutanten sind nur so sichtbar:
  - ein wiederholter `fsync` nach einem Fehler, der PostgreSQL-"fsyncgate" von
    2018: Linux kann die schmutzigen Seiten verwerfen und den naechsten `fsync`
    als Erfolg melden;
  - ein verschluckter Fehler des Verzeichnis-`fsync`.

  Beide werden genau am vorhergesagten Schritt durch eine I1-Assertion
  (`ERR_ASSERTION`) getoetet und von keinem anderen der 178 Tests gesehen.
- Die Fehlercodes sind nicht beliebig: ENOSPC gilt, wo Platz belegt wird
  (mkdir, create, write), EIO, wo ein Geraet versagt (fsync, rename, unlink).

## Grenze

- Je Lauf scheitert nur ein Schritt einmal, keine Fehlerserien.
- Kein Teil-Write vor ENOSPC.
- Fehler beim Lesen (EIO auf `read`) sind nicht abgedeckt.
