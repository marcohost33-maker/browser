# NR: Als Superuser laufende Suite laesst einen Eigentuemer-Mutanten ueberleben

- **Datum:** 2026-12-02
- **Ort:** `tests/activation/trust-boundary.test.js`,
  `spike/activation-store/harness/mutation-check.mjs`

## Was scheiterte

Der Mutant "ein Vorfahre des Superusers wird abgelehnt" (`stat.uid !== 0` entfernt)
ueberlebte beim ersten Lauf der Mutationspruefung: 27/28. Alle Tests waren gruen.

## Root-Cause

Die Suite lief im Cloud-Container als uid 0. Fuer dieses Konto sind "mein Konto" und
"der Superuser" derselbe Fall: jeder Vorfahre gehoert uid 0 und besteht schon ueber
`stat.uid === uid`. Die Ausnahme fuer den Superuser wurde nie ausgewertet. In der CI
(unprivilegiert) waere der Mutant gestorben; die Aussage "28/28" haette also von der
Umgebung abgehangen, in der man sie misst.

## Behebung

Der Test spielt jetzt ueber den IO-Adapter ein gewoehnliches Konto: alles, was dem
echten Konto gehoert, erscheint als `me` (ungleich 0), und genau ein Vorfahre wird
als fremd, eigen oder Superuser gemeldet. Das Urteil haengt nicht mehr davon ab, wer
die Suite startet. Danach 28/28; zusaetzlich lief die Suite als `nobody` (48/48).

## Lehre

Eine Regel mit Sonderfall fuer eine Identitaet braucht einen Test, in dem der
Pruefling NICHT diese Identitaet ist. Mutationspruefungen in der Umgebung messen, in
der die Sonderfaelle unterscheidbar sind, oder die Unterscheidung im Test herstellen.

## Wiederholung, umgekehrt (2026-12-02, CI an `de2f764`)

Derselbe Fehler in Gegenrichtung: Im ersten CI-Lauf des neuen Mutationsschritts
(`activation-store-ci`, ubuntu, unprivilegiert) ueberlebte "root ownership is not
checked" (35/36); lokal als uid 0 starb er. Der Test `a store root owned by another
account is refused` spielte ein fremdes Konto per `currentUserId + 1`. Unprivilegiert
gehoert dann auch das eigene Workspace-Verzeichnis UEBER dem Root einem "fremden"
Konto, und die Vorfahrenregel lehnte zuerst ab, mit demselben Fehlercode. Die
Eigentuemerpruefung des Roots wurde nie erreicht. Als uid 0 gehoerte der Workspace
dem Superuser, die Vorfahrenregel liess ihn durch, und erst die Root-Regel lehnte ab.

Behebung: Nur der Root erscheint ueber den Adapter fremd, und der Test prueft die
Meldung (`store root is owned by another account`), nicht nur den Code. Danach 36/36
als uid 0 UND als `nobody`.

Ergaenzte Lehre: Den Mutationslauf selbst (nicht nur die Tests) unter beiden
Identitaeten laufen lassen, bevor eine Zahl berichtet wird; ein Test, der nur den
Fehlercode prueft, kann von einer frueheren Regel mit demselben Code "bestanden"
werden.
