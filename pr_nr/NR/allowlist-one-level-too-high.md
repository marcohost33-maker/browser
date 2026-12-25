# NR: Positivliste eine Ebene zu hoch

- **Datum:** 2026-12-25
- **Ort:** `spike/outer-sandbox/syscall-filter.js`, `spike/outer-sandbox/observe.js`

## Was geschah

Der Filter der Box erlaubte vier Adressfamilien und lehnte alle anderen ab. Der Test fragte
alle 256 Familien ab und war gruen. Trotzdem gab es drei Wege vorbei:

- `AF_INET` mit dem alten Typ `SOCK_PACKET` wird im Kernel zu `AF_PACKET`.
- `socketpair()` ist ein anderer Aufruf und erreicht zum Beispiel TIPC.
- Netlink ist eine Familie, aber ihr Protokoll waehlt zwischen Routen, Paketfilter und IPsec.

Dasselbe Muster bei den Mounts: Geprueft wurde "nichts ist beschreibbar", nicht "es sind
genau diese". Ein zusaetzlicher Ordner fiel nicht auf.

Gefunden durch Lesen des Kernel-Quelltexts und durch Angriffe auf die eigene Box, nicht
durch die Tests.

## Regel

- Eine Positivliste nennt alles, was die Entscheidung des Kernels bestimmt, hier Familie,
  Typ und Protokoll. Vorher im Quelltext nachlesen, was aus den Argumenten wird.
- Beim Vergleich mit einem Plan zaehlt Gleichheit. "Kein Verstoss gefunden" laesst alles
  durch, woran niemand gedacht hat.
