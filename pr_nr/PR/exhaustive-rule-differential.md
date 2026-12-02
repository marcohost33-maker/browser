# PR: Zwei unabhaengige Implementierungen einer Regel, vollstaendig verglichen

- **Datum:** 2026-12-02 (offener Punkt aus `todo/` vom 2026-11-03)
- **Ort:** `spike/activation-store/activation-store.js` (`storeEntryProblem`,
  `storeRootProblem`, `storeAncestorProblem`), `tests/activation/trust-boundary.test.js`

## Was funktioniert hat

Der Activation-Store brauchte dieselbe Kontogrenze wie der TUF-Client (SEI CERT
FIO15-C). Der naheliegende Weg war ein gemeinsames Modul. Gewaehlt wurde das
Gegenteil: eine zweite, unabhaengige Implementierung und ein Test, der beide ueber
den GANZEN Eingaberaum vergleicht (Typ x Eigentuemer x 4096 Modi x POSIX/Windows x
bekanntes/unbekanntes Konto, fuer Verzeichnis-, Datei- und Vorfahrenregel; zuerst
655'360, seit der Nachhaertung 983'040 Vergleiche, 0 Abweichungen).

## Warum es wirkt

- **Der Eingaberaum ist klein genug fuer "alle".** Eine reine Funktion ueber
  (Typ, uid, 12 Modusbits) laesst sich vollstaendig aufzaehlen; Stichproben oder
  Fuzzing waeren hier schwaecher und nicht billiger.
- **Kein gemeinsamer Fehler.** Ein geteiltes Modul haette einen Fehler in der Regel
  in beide Spikes getragen. Zwei Fassungen, die sich gegenseitig pruefen, melden
  jede einseitige Aenderung als roten Test.
- **Keine fremde Evidenz angefasst.** Der TUF-Client ist an 51 quellgebundene
  Mutanten und ein Differential gegen python-tuf gebunden; ein Umbau dort haette
  diese Belege entwertet, ohne dass der Store davon sicherer wuerde.
- **Der Vergleich prueft, dass er etwas unterscheidet.** Er verlangt mehr als
  10'000 Annahmen UND mehr als 10'000 Ablehnungen; ein Vergleich, der nur eine
  Antwort sieht, beweist nichts (siehe NR `agreeing-rejections-for-the-wrong-reason`).

## Grenze

Verglichen werden die reinen Entscheidungsfunktionen, nicht der Ablauf darum
(Reihenfolge der Vorfahren, kanonischer Pfad). Genau dort lagen die Fehler, die die
kritische Eigenpruefung am selben Tag in BEIDEN Spikes fand (NR
`judged-on-another-name-than-used`): Regel richtig, aber am falschen Namen
angewandt. Der Differential-Test konnte sie prinzipiell nicht sehen. Der Ablauf
braucht eigene Tests mit Naehten an den Zeitfenstern (PR
`race-seams-make-toctou-testable`). Die Reihenfolge der Vorfahren ist kein Fehler,
sondern begruendet (`client/THREAT-MODEL.md`).
