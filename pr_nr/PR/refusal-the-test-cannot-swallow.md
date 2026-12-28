# PR: eine Sperre, deren Meldung der Test nicht verschlucken kann

- **Datum:** 2026-12-28
- **Ort:** `scripts/lib/network-guard.cjs`, `scripts/run-tests.js`

## Was funktioniert hat

Kein Test darf ins Netz. Eine Sperre, die nur einen Fehler wirft, reicht dafuer nicht:
Viele Tests **erwarten** einen Fehler und waeren dann aus dem falschen Grund gruen. Die
Sperre schreibt deshalb jeden Versuch in ein Protokoll, das nur der Testlauf liest, und er
scheitert daran, egal was der Test daraus macht.

## Warum es traegt

- Sie wird geladen, bevor der Test sein erstes Modul importiert. Danach waere es zu spaet,
  weil benannte Importe die urspruengliche Funktion behalten.
- Jede Testdatei muss melden, dass die Sperre geladen war. Fehlt die Meldung, ist der Lauf
  rot; eine nicht geladene Sperre sieht sonst aus wie ein braver Test.
- Ausnahmen stehen mit Grund in einer Liste und gelten nur fuer den eigenen Rechner. Ein
  Eintrag, den niemand mehr braucht, ist ein Fehler.
- Geprueft durch den echten Testlauf und nicht durch Aufruf der Funktion. So fiel auf, dass
  `fetch` Port 9 selbst ablehnt und der erste Test die Sperre nie erreicht hatte.
- Sie fand auch den Fehler ihres Autors: Zwei Dateien mit Electron-Tests fehlten in der
  Liste, weil sie auf dem Entwicklungsrechner uebersprungen werden. Eine Beobachtung sieht
  nur, was gelaufen ist; die CI, in der sie laufen, wurde sofort rot.

## Grenze

Sie deckt Node-Prozesse mit der Umgebung des Laufs. Fremde Programme und native Module
gehen daran vorbei.
