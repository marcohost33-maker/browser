# NR: Verifizierter Root ging verloren, wenn der Refresh danach scheiterte

- **Datum:** 2026-12-26
- **Ort:** `spike/tuf-offline-metadata/client/client-core.mjs`, `refreshClient()`

## Was scheiterte

Der TUF-Client pruefte einen neuen Root richtig, speicherte ihn aber erst zusammen mit der
ganzen Kette. Scheiterte danach irgendein Schritt (kein `timestamp.json`, naechster Root
gefaelscht, letzter Root abgelaufen), blieb der alte Root auf der Platte. Die Schluessel,
die der neue Root widerrufen hatte, galten damit weiter: der naechste Spiegel konnte eine
mit ihnen signierte Kette liefern, und der Client nahm sie an.

TUF 5.3.8 verlangt, jeden Root sofort nach der Pruefung zu speichern. Der Code-Kommentar
und die README behaupteten genau das.

Alle vorhandenen Pruefungen waren gruen: 168 Tests, 54/54 Mutanten, 86 echte
Prozessabbrueche, 43 Stromausfall-Zustaende, 24 Vergleichsfaelle gegen python-tuf.

## Root-Cause

- Die Crash-Tests fragten "was liegt nach einem Abbruch **waehrend** des Schreibens da?".
  Sie beginnen erst, wenn alles verifiziert ist. Ein Refresh, der ordentlich mit einem
  Fehler endet, kam nicht vor.
- Der Vergleich mit python-tuf nutzte `TrustedMetadataSet`: eine Entscheidung ueber
  Dateien im Speicher. Was ein Client **behaelt**, kann er nicht zeigen. Die Luecke stand
  als "nicht differenziell abgedeckt" in der README, aber nur fuer 5.3.11.
- Die Reihenfolge der Schreibvorgaenge (Root zuerst) wurde mit dem Zeitpunkt verwechselt
  (vor der naechsten Anfrage).

## Behebung

- Jeder Root wird geladen, geprueft und gespeichert, bevor der naechste Abruf beginnt;
  aendert er die Timestamp- oder Snapshot-Schluessel, geht der Reset-Marker voraus. Danach
  arbeitet der Refresh mit dem Zustand auf der Platte weiter, also mit genau dem, den ein
  Abbruch an dieser Stelle hinterliesse. Ein Sonderweg weniger.
- Vergleich zweier vollstaendiger Clients ueber mehrere Refreshes hintereinander
  (`differential/compare-refresh.mjs`, 16 Szenarien, 39 Refreshes, im CI). Nach jedem
  Schritt: Entscheidung, Grund, gespeicherte Versionen.
- Unabhaengig bestaetigt: `test_root_expired` und `test_unsigned_metadata[timestamp]` der
  offiziellen TUF-Suite scheiterten mit dem alten Client und bestehen jetzt.
- Neun Mutanten, darunter "Root wartet auf Timestamp", "Root wartet auf den naechsten
  Root", "Root vor der Pruefung", "Root vor dem Marker".

## Lehre

Zu einem Zustandsautomaten gehoeren drei Fragen: Was entscheidet er? Was liegt nach einem
Abbruch da? **Und was behaelt er, wenn er ordentlich Nein sagt?** Die dritte sieht nur ein
Test ueber mehrere Laeufe hintereinander, am besten gegen eine zweite Implementierung.
