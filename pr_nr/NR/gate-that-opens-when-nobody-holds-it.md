# NR: Ein Tor, das aufgeht, wenn es niemand haelt

- **Datum:** 2026-12-25
- **Ort:** `spike/outer-sandbox/box.js`

## Was geschah

Der Supervisor soll die Box pruefen, bevor das Programm startet. Der erste Entwurf nahm
dafuer `--block-fd` von bubblewrap: Die Box wartet, bis ein Byte kommt. Beim ersten
Abbruch blieb alles haengen. Der Quelltext zeigte zwei Ursachen:

- `read()` liefert auch am Dateiende. Stirbt der Supervisor, geht das Tor **auf**.
- Die Box haengt erst nach dem Tor am Leben ihres Elternprozesses (`--die-with-parent`).

Beides zusammen haette ein Programm ohne Aufsicht gestartet, genau im Fehlerfall.

Spaeter dieselbe Form im eigenen Code: `stop()` wartete auf das Ende der Ausgabe, bevor es
Uebriggebliebene beendete. Die hielten die Ausgabe offen, also kam es nie dazu. Gefunden
hat das erst der Test fuer einen Mutanten, der ueberlebt hatte.

## Root-Cause

Geprueft war der Fall "der Supervisor sagt nein", nicht "der Supervisor sagt nichts mehr".

## Regel

Eine Freigabe muss etwas **mitbringen**, das zum Start fehlt. Hier ist es der Filter fuer
Systemaufrufe: Kommt er nicht, lehnt der Kernel den leeren Filter ab und nichts startet.
Zu jedem Tor gehoert ein Test, in dem der Waechter mit SIGKILL endet.
