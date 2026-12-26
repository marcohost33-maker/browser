# NR: Kontrolle, die nie gelingen konnte

- **Datum:** 2026-12-25
- **Ort:** `spike/runtime-eval/harness/electron/main.js`

## Was geschah

Das Geruest haelt eine Seite in einer Endlosschleife an und wartet auf das Ereignis
`unresponsive`. Es kam nie. Der Bericht meldete ehrlich "nicht gemessen" und erklaerte es
mit der Schranke von 12 s. So stand es monatelang da, als waere es eine Eigenschaft der
Messung.

Ein Versuch mit drei Fenstern zeigte die Ursache: Chromium startet seinen Zeitgeber erst,
wenn eine Eingabe unbeantwortet bleibt, und meldet sich dann nach rund 16 s. Ohne Eingabe
kommt nichts, egal wie lange man wartet. Zwei Fehler verdeckten sich also gegenseitig.

## Regel

- "Nicht beobachtet" ist ein Befund ueber die Messung. Er bleibt offen, bis ein Aufbau
  gefunden ist, in dem das Ereignis eintritt.
- Eine Erklaerung im Bericht ("kann laenger dauern") wird geprueft wie jede andere Aussage.
