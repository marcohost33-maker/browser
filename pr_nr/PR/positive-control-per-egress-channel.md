# PR: Positivkontrolle je Abflusskanal

- **Datum:** 2026-12-25
- **Ort:** `tests/e2e/browser-egress.e2e.test.js`, ADR-011

## Was funktioniert hat

Die Frage "was verlaesst eine kompromittierte Seite?" wurde bisher aus Spezifikationen
beantwortet. Jetzt laeuft jeder der 20 Kanaele in einem eigenen Tab gegen einen eigenen
Empfaenger, der Verbindungen am Socket zaehlt. Zuerst **ohne** Policy: Ein Kanal, der
dann nichts sendet, sagt spaeter nichts aus. Erst danach zaehlt die Stille mit Policy.

Ergebnis: `<a ping>` und `prefetch` sind durch CSP geschlossen (das Bedrohungsmodell
sagte offen), WebRTC und `preconnect` sind offen (das Bedrohungsmodell schwieg dazu).
Drei Kanaele der ersten Fassung (Medien, Skript, Worker) fielen in der Kontrolle auf:
Sie sendeten auch ohne Policy nichts, ihr "blockiert" waere wertlos gewesen. Skript
bekam Integritaetsangaben, die beiden anderen wurden gestrichen und stehen als
nicht gemessen im ADR.

## Warum wiederverwendbar

Jede Aussage "X wird verhindert" braucht im selben Aufbau den Fall, in dem X geschieht.
Der Test verlangt auch das Offene: Schliesst ein Browser einen der fuenf Kanaele, wird er
rot und nennt die Dokumente, die dann falsch sind.
