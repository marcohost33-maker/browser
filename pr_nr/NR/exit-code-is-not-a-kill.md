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

## Lehre

Zu jeder Sperre, die zwischen zwei Schritten steht, gehoeren zwei Mutanten: einer ohne sie
und einer mit ihr auf der falschen Seite. Und eine Toetungszahl gilt nur mit gruener
Grundlinie und benanntem Zeugen.
