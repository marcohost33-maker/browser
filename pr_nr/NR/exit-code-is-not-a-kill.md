# NR: "Exit-Code ungleich 0" ist noch kein getoeteter Mutant

- **Datum:** 2026-12-26
- **Ort:** `spike/activation-store/harness/mutation-check.mjs`,
  `scripts/lib/mutation-verdict.js`

## Was scheiterte

Die Mutationspruefung des Activation-Store meldete 36/36 getoetet. Sie zaehlte jeden
Lauf mit Exit-Code ungleich 0 als Fund. Mit strengem Urteil sah es anders aus:

- Vier Mutanten starben nicht an einer Behauptung, sondern daran, dass Testaufbau oder
  Crash-Matrix mit einer Ausnahme abbrachen. Ein fuenfter fiel erst im Lauf als
  unprivilegiertes Konto auf.
- In einer Kopie, in der zwei Dateien fehlten, waeren 17 weitere Mutanten "getoetet"
  gewesen: die Tests luden gar nicht.
- Zwei Mutanten, die eine Sperre **verschieben** statt entfernen, ueberlebten: Raeumen,
  bevor der sichtbare Commit dauerhaft ist, einmal beim ausdruecklichen Aufruf und einmal
  in der Recovery. Nach einem Stromausfall fehlten dann Objekte des alten Commits.

Der Store selbst war in allen Faellen richtig. Falsch war die Aussage ueber die Tests.

## Root-Cause

Der Exit-Code beantwortet "ging etwas schief?", nicht "hat der genannte Test diesen Fehler
bemerkt?". Und alle Mutanten entfernten etwas; niemand hatte gefragt, ob ein Test auch die
falsche **Reihenfolge** sieht.

## Behebung

- Urteil aus den Testereignissen: getoetet ist ein Mutant nur, wenn der genannte Test an
  einer Behauptung scheitert, nachdem derselbe Test auf der unveraenderten Kopie gruen war.
  Absturz, Zeitgrenze, nicht ladbare Kopie, veralteter Anker und fehlender Zeuge haben
  eigene Namen und lassen die Pruefung scheitern.
- Laeufe in temporaeren Kopien, nie im Arbeitsverzeichnis; dadurch auch parallel.
- Fuenf Mutanten mit verschobener Sperre, dazu zwei Crash-Szenarien, deren Vorgaenger
  direkt hinter dem Umbenennen des Commits stirbt. Matrix 58'078 -> 67'188 Faelle,
  41/41 getoetet als uid 0 und als `nobody`.

## Nachtrag (2026-12-26): die Schwesterstudie hatte denselben Fehler

Die TUF-Mutationsstudie schloss Abstuerze der Vergleichsprogramme aus, zaehlte aber jeden
fehlschlagenden Test. Die Messung ueber alle 78 Mutanten:

- Drei starben nur an einer fremden Ausnahme (`client-reset-without-marker-not-recorded`,
  `client-target-cache-unbounded-read`, `client-sweep-follows-any-entry`). Zwei der Tests
  liessen eine unerwartete Ablehnung einfach durchfallen; im dritten warf das Loeschen eines
  Verzeichnisses, bevor die Zusicherung zum Link an der Reihe war.
- `detectableBy` war eine Behauptung, die niemand pruefte. Bei drei Mutanten war sie falsch:
  einmal stand eine Pruefung darin, die ihn nicht sieht, zweimal fehlte eine.

Behebung: ein Zeuge je Mutant, dasselbe Urteil, und der Vergleich der Angabe mit dem
Ergebnis in beide Richtungen. Der Fund am Activation-Store war kein Einzelfall; nach einem
Fehler im Messwerkzeug gehoert jedes Werkzeug derselben Art angesehen.

## Nachtrag (2026-12-28): 0 von 0 getoetet war gruen

Auch die neue Fassung hatte noch einen Weg zu einem gruenen Ende ohne Ergebnis. Waehlt man
nur Mutanten, die keine der gewaehlten Pruefungen beurteilt (`--detectors differential`
und ein Mutant nur fuer `unit`), dann ist nichts getoetet und nichts zu toeten: Exit 0.
Die CI war nie betroffen, denn dort gilt `--require-all`. Ein Lauf ohne beurteilten
Mutanten scheitert jetzt. Leere Eingaben der beiden Vergleiche und des Testlaufs waren
schon vorher Fehler.

Zwei verwandte Fragen ergaben keinen Befund. Ein Test, der den Quelltext des geprueften
Moduls als Daten liest, wird bei jeder Aenderung rot und taugt nicht als Zeuge. Zur Laufzeit
gemessen (Kindprozesse eingeschlossen) gibt es in `tests/tuf` und `tests/activation` genau
einen: Er bindet den Bericht der Crash-Matrix an die Quellen, und keine der 41 Mutationen
nennt ihn. Und zwei Laeufe der Studie nennen fuer alle 78 Mutanten dieselben Zeugen.

## Lehre

Zu jeder Sperre, die zwischen zwei Schritten steht, gehoeren zwei Mutanten: einer ohne sie
und einer mit ihr auf der falschen Seite. Und eine Toetungszahl gilt nur mit gruener
Grundlinie und benanntem Zeugen.
