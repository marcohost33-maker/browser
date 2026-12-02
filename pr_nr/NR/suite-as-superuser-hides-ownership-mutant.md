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
