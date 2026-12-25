# PR: Positivkontrolle je Abflusskanal

- **Datum:** 2026-12-25
- **Ort:** `tests/e2e/browser-egress.e2e.test.js`, ADR-011

## Was funktioniert hat

Die Frage "was verlaesst eine kompromittierte Seite?" wurde bisher aus Spezifikationen
beantwortet. Jetzt laeuft jeder Kanal (zuerst 20, heute 44) in einem eigenen Tab gegen einen eigenen
Empfaenger, der Verbindungen am Socket zaehlt. Zuerst **ohne** Policy: Ein Kanal, der
dann nichts sendet, sagt spaeter nichts aus. Erst danach zaehlt die Stille mit Policy.

Ergebnis: `<a ping>` und `prefetch` sind durch CSP geschlossen (das Bedrohungsmodell
sagte offen), WebRTC und `preconnect` sind offen (das Bedrohungsmodell schwieg dazu).
Drei Kanaele der ersten Fassung (Medien, Skript, Worker) fielen in der Kontrolle auf:
Sie sendeten auch ohne Policy nichts, ihr "blockiert" waere wertlos gewesen. Skript
bekam Integritaetsangaben, die beiden anderen wurden zuerst gestrichen und als nicht
gemessen gefuehrt. Spaeter sprachen auch sie: Medien laden nur in einem sichtbaren
Fenster, Vorab-Rendern nur ohne angehaengte DevTools, WebTransport nur gegen UDP.

Zwei Ergaenzungen haben sich gelohnt. Jede Massnahme wird auch **allein** geprueft, sonst
verdeckt die eine ein Loch der anderen. Und neben Verbindungen zaehlen **Namensanfragen**:
Ein abgelehnter Rahmen verbindet nicht, verraet seinen Zielnamen aber trotzdem.

## Warum wiederverwendbar

Jede Aussage "X wird verhindert" braucht im selben Aufbau den Fall, in dem X geschieht.
Der Test verlangt auch das Offene: Schliesst ein Browser einen der elf Kanaele, wird er
rot und nennt die Dokumente, die dann falsch sind.
