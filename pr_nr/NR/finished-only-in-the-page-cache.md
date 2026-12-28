# NR: fertig, aber nur im Zwischenspeicher

- **Datum:** 2026-12-28
- **Ort:** `spike/tuf-offline-metadata/client/client-core.mjs`

## Was scheiterte

Ein Refresh stirbt zwischen dem Umbenennen einer Datei und der Sicherung des
Verzeichnisses. Der naechste Refresh findet den neuen Stand vor, meldet `no-update` und ist
fertig. Faellt danach der Strom aus, ist der alte Stand wieder da, obwohl ein Refresh Erfolg
gemeldet hatte. Mit dem Stand verschwindet auch ein neuer Root und damit der Widerruf der
Schluessel, die er ersetzt hat. Dasselbe galt fuer ein Target im Cache und fuer ein eben
angelegtes Verzeichnis.

## Root-Cause

Fuer Kill und Stromausfall gab es je eine Matrix, fuer die Folge aus beiden keine. Jede
hatte einen blinden Fleck genau dort: Ein Kill verliert nichts, was im Zwischenspeicher des
Systems liegt. Und das Modell des Stromausfalls begann immer mit Dateien, die schon
gesichert waren.

Im Code stand die Annahme "wer nichts schreibt, muss nichts sichern". Ein Prozess sieht
aber nicht, ob das, was er liest, die Platte erreicht hat.

## Behebung

- Jeder Lauf sichert zuerst, worauf er aufbaut: der Refresh das Verzeichnis mit den
  Metadaten, der Download das Verzeichnis jedes Targets aus dem Cache. Neue Verzeichnisse
  entstehen Ebene fuer Ebene; so bleibt nach einem Kill hoechstens ein leeres ungesichert,
  und das erkennt der naechste Lauf.
- Die erste Fassung sicherte am Ende und nur bei Erfolg. Lehnt der zweite Refresh ab, blieb
  der gefundene Root fluechtig. Aufgefallen beim Gegenlesen, nicht durch einen Test; der
  Test dazu kam danach und ist ohne die Sicherung rot.
- Beide Prozesse schreiben in dasselbe Protokoll, und das Modell rechnet den Stromausfall
  ueber das ganze Protokoll. Sechs Mutanten halten die neuen Stellen fest.

## Lehre

Zwei Fehlerarten einzeln zu pruefen sagt nichts ueber ihre Folge. Zu jeder Matrix gehoert
die Frage, welchen Anfangszustand sie voraussetzt und wer ihn herstellt.
