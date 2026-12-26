# NR: Die kanonische Form wurde nur mit sich selbst verglichen

- **Datum:** 2026-12-26
- **Ort:** `spike/tuf-offline-metadata/tuf-offline.js`, `canonicalJsonValue()`

## Was scheiterte

TUF signiert nicht die Datei, sondern ihre kanonische Form (OLPC Canonical JSON). Dort wird in
Texten nur `"` und `\` maskiert, ein Zeilenumbruch bleibt ein Byte. Der Client benutzte
`JSON.stringify()` und bekam `\n`, zwei Zeichen. Jede Datei mit einem Steuerzeichen in
irgendeinem Text hatte damit eine andere kanonische Form als bei python-tuf: Was dort richtig
signiert war, galt hier als unsigniert, und umgekehrt.

Aufgefallen ist es an einem Root mit einem ECDSA-Schluessel im PEM-Format (mehrzeilig):
python-tuf zaehlte 0 von 2 gueltigen Signaturen, obwohl der Root nach unserer Rechnung
richtig signiert war.

## Root-Cause

- Alle Fixtures werden mit der Funktion signiert, die auch prueft. Ein Fehler darin hebt sich
  auf.
- Der Vergleich mit python-tuf haette ihn sehen koennen, aber kein Text im Korpus enthielt ein
  Steuerzeichen. Die Doku sagte "OLPC", und gepruefte Reihenfolge der Schluessel (Unicode)
  sah aus wie ein Beleg fuer das Ganze.

## Behebung

- `canonicalString()` maskiert nur die zwei Zeichen. 20'000 Zufallswerte, davon 5'111 mit
  Steuerzeichen: gleiche Bytes wie `securesystemslib` (einmaliger Vergleich, 2026-12-26).
- Dauerhaft: ein Korpusfall mit Steuerzeichen in Name und Wert, ein Unit-Test mit
  ausgeschriebenem Ergebnis, ein Mutant (`canonical-strings-as-json`).

## Lehre

Wo Signieren und Pruefen denselben Code benutzen, belegt ein gruener Test nur, dass er sich
selbst versteht. Es braucht **ausgeschriebene Bytes oder eine zweite Implementierung, und
Eingaben aus jeder Zeichenklasse, die das Format anders behandelt** (Maskierung,
Steuerzeichen, ausserhalb der BMP), nicht nur aus der, an die man zuletzt gedacht hat.
