# NR: Ein abgelehnter, aber gueltig signierter Root sperrt den Client fuer immer aus

- **Datum:** 2026-12-26
- **Ort:** `spike/tuf-offline-metadata/tuf-offline.js`, `assertRootShape()` und
  `verifyRoleSignatures()`

## Was scheiterte

Der TUF-Pruefkern lehnte zwei Arten von Root ab, obwohl genug Schluessel sie signiert
hatten:

- Eine Signatur ist leer (`"sig": ""`). `tuf-on-ci` schreibt das fuer jeden, der noch nicht
  signiert hat (`_signer_repository.py`, Version 0.22.0). Die oeffentlichen Sigstore-Roots
  12 und 13 enthalten solche Eintraege (nachgesehen in den npm-Paketen `@sigstore/tuf` 3.1.1
  und 4.0.0).
- Eine Rolle hat eine hoehere Schwelle als Schluessel, ein Fehler des Betreibers.

Roots werden der Reihe nach geholt, keiner darf uebersprungen werden, und ein
veroeffentlichter Root bleibt, wie er ist. Wer Root 2 ablehnt, sieht Root 3 mit der
Korrektur nie. Der Betreiber kann das von seiner Seite aus nicht mehr beheben.

Gefunden hat es die offizielle TUF-Suite (`test_invalid_sig_in_valid_metadata`,
`test_snapshot_has_too_few_keys`). python-tuf nimmt beide Roots an.

## Root-Cause

- "Im Zweifel ablehnen" galt fuer jede Datei gleich. Bei Timestamp, Snapshot und Targets
  heilt die naechste Version eine Ablehnung, bei einem Root nicht.
- Die eigenen Fixtures signierten immer vollstaendig. Was echte Werkzeuge schreiben, kam
  nicht vor.

## Behebung

- Eine leere Signatur zaehlt nicht, macht die Datei aber nicht ungueltig. Alles andere, was
  keine Ed25519-Signatur ist, wurde zunaechst weiter abgelehnt (siehe Nachtrag).
- Der Root mit der unerfuellbaren Schwelle wird angenommen. Fuer die Rolle selbst reicht
  dann keine Zahl von Signaturen, ihre Dateien werden abgelehnt, bis der naechste Root es
  richtet.
- Beide Faelle stehen im Vergleich mit python-tuf und in den Unit-Tests; drei Mutanten.

## Nachtrag: die erste Behebung war zu eng

Eine Review von #69 zeigte am selben Tag einen weiteren Root derselben Art: gueltig
signiert, dazu eine Signatur eines fremden Schluessels in anderem Format. Behoben war nur
der Fall gewesen, den die Suite gezeigt hatte, nicht die Klasse. Erst 34 Varianten eines
richtig signierten Roots, beiden Clients vorgelegt, zeigten den Rest: Signatur eines eigenen
Schluessels in anderem Format, Hex in Grossbuchstaben, Rolle mit einem Schluessel, den der
Root nicht enthaelt, und einen Fehler in der kanonischen Form
(`canonical-form-checked-against-itself.md`). Jetzt gilt: reicht die Schwelle, wird der Root
angenommen, gleich was sonst zwischen den Signaturen steht.

## Lehre

Vor jeder strengen Regel fragen: **Kann die Gegenseite sie nach einer Ablehnung noch
reparieren?** Wenn nicht, gehoert die Strenge an die Stelle, an der die Daten benutzt
werden, nicht an die, an der sie ankommen. Offen bleibt derselbe Punkt bei der genauen
Versionsnummer der Spezifikation (`spec_version`), siehe `todo/README.md`.

Und: **Nach einem Fund die Klasse durchprobieren, nicht den Fall beheben.** Eine Liste von
Varianten gegen eine zweite Implementierung kostet eine halbe Stunde.
