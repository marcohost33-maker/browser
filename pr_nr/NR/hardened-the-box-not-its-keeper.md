# NR: Die Box gehaertet, nicht ihren Waerter

- **Datum:** 2026-12-25
- **Ort:** `spike/outer-sandbox/box.js`, `observe.js`, `messages.js`

## Was schiefging

Nach zwei Haertungsrunden mit 127 getoeteten Mutanten fand eine Pruefung ohne Vorwissen
acht weitere Fehler. Keiner lag im Inneren der Box, alle im Supervisor davor:

- Ein beim Start geerbter Descriptor (`flock 200`) ging an jedem Mount vorbei in die Box.
- `stop()` las zuerst `/proc` und toetete danach. Ohne freie Descriptoren warf das Lesen,
  der Zeitgeber verschluckte den Fehler, die Box lief ueber ihre Zeit hinaus.
- Eine erlaubte Nachricht von 60 MiB hielt den Supervisor 22 s auf, seine Zeitgeber mit.
- Gueltiges JSON mit `"toString": 0` beendete ihn.

Die erste Reparatur lehnte den Start mit geerbten Descriptoren ab und war in der CI rot:
Der Runner von GitHub startet jeden Schritt mit zwei offenen Pipes (142 und 145). Der Fall
war also keine Theorie, und Ablehnen haette die Box dort unbrauchbar gemacht. Jetzt werden
sie auf dem Weg in die Box geschlossen.

## Root-Cause

Gefragt wurde immer "was kann das Programm in der Box?". Der Supervisor galt als
vertrauenswuerdig und damit als erledigt. Vertrauenswuerdig heisst aber nicht, dass er in
jeder Lage funktioniert: mit fremden Descriptoren, ohne freie Descriptoren, mit einem
blockierten Ereignis-Loop. Mutationen halfen nicht, denn sie pruefen nur Schutz, den es gibt.

## Regel

- Aufraeumen beginnt mit der Handlung, die nichts braucht (`kill`), nicht mit einem Blick.
- Ein verschluckter Fehler in einem Zeitgeber ist eine Grenze, die still ausfaellt.
- Eine Grenze in Bytes braucht die gemessene Zeit daneben.
- Eine Pruefung gibt man jemandem, der die eigenen Begruendungen nicht kennt.
- Wird ein Mutant rot, der nichts Beobachtbares aendert, ist der Test instabil. So fielen
  zwei Rennen in den neuen Tests auf, die fuenf gruene Laeufe nicht gezeigt hatten.
