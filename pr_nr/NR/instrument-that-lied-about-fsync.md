# NR: Das Messgeraet log selbst ueber `fsync`

- **Datum:** 2026-12-28 (PR #72)
- **Ort:** `tests/activation/activation-store-lazyfs.test.js`,
  `.github/actions/build-lazyfs/action.yml`

## Was schiefging

Der erste Lauf der Store-Matrix auf LazyFS war rot: Gesyncte Objekte waren nach dem
Schnitt leer. Das sah aus wie ein Fehler im Store. Es war einer im Messgeraet.

LazyFS schreibt beim `fsync` nicht ueber den offenen Deskriptor. Es oeffnet die Datei
erneut ueber ihren Pfad (`O_WRONLY`), prueft das Ergebnis nicht, markiert alles als
geschrieben und meldet Erfolg. Der Store legt Objekte mit Modus `0444` an, und der
CI-Nutzer hat keine Sonderrechte: Das Oeffnen scheitert, und `fsync` tut nichts. Der
TUF-Client nutzt `0600`, dort fiel es nie auf.

## Root-Cause

Vor dem Einsatz habe ich den Quelltext gegen den einen neuen Aufruf gelesen (`link`).
Neu war aber auch der **Dateimodus**. Dieselbe Lehre wie bei
`pin-proven-elsewhere-not-for-this-workload`, nur weiter gefasst: Zur Last gehoeren die
Aufrufe, ihre Argumente und das Konto, unter dem sie laufen.

Lokal war der Fehler nicht zu sehen. Dort lief der Test mit einer Emulation und als
Superuser.

## Behebung

- Nur das LazyFS-Programm bekommt `CAP_DAC_OVERRIDE` (`setcap`). Die Tests laufen weiter
  ohne Sonderrechte, und der Store bleibt, wie er ist.
- Das Recht hat eine Nebenwirkung: LazyFS haette damit auch Schreibzugriffe durchgelassen,
  die ein Dateimodus verbietet. Deshalb prueft jetzt der Kernel die Modi
  (`default_permissions`), und die Kalibrierung verlangt die Ablehnung.
- Die Kalibrierung prueft beide Modi des Stores (`0600`, `0444`), je gesynct und
  ungesynct, ueber zwei Hardlinks.

## Lehre

- Die Kalibrierung gehoert vor das Urteil ueber den Pruefling: Sie zeigte sofort, dass das
  Messgeraet falsch lag. Ohne sie haette der naheliegende Schritt den Store "repariert".
- Eine Kalibrierung gilt fuer die Last, mit der sie gemacht wurde. Kommt ein neuer
  Pruefling dazu, kommen seine Modi, Aufrufe und Groessen in die Kalibrierung.
