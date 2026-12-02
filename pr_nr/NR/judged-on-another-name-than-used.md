# NR: Regel richtig, aber an einem anderen Namen geprueft als benutzt

- **Datum:** 2026-12-02 (kritische Eigenpruefung, am selben Tag behoben)
- **Ort:** `spike/activation-store/activation-store.js` (`_open`, `_checkAncestors`),
  `spike/tuf-offline-metadata/client/client-core.mjs` (`secureMetadataDir`, `initClient`)

## Was geschah

Beide Spikes wandten die "secure directory"-Regel (SEI CERT FIO15-C) korrekt an,
aber nicht immer auf das Objekt, das danach benutzt wurde:

1. **Angefragter statt kanonischer Pfad.** Der Store beurteilte den Root am
   angefragten Pfad und uebernahm danach den kanonischen. Der TUF-Client pruefte das
   Metadatenverzeichnis vor der Kanonisierung der Vorfahren. Ein Link oberhalb, der
   in diesem Fenster umgebogen wird, liess ein Verzeichnis durchgehen, das danach
   nicht benutzt wurde; das benutzte blieb ungeprueft.
2. **`mkdir` als Beweis.** `mkdir` meldet einen schon vorhandenen Namen nur als
   "nichts zu tun", `mkdir -p` nimmt sogar einen Link auf ein Verzeichnis klaglos
   hin (lokal nachgewiesen, Node 22). In einem Sticky-Elternverzeichnis wie `/tmp`
   kann ein anderes Konto zwischen Pruefung und `mkdir` ein eigenes Verzeichnis oder
   einen Link unterschieben. Beide Spikes schrieben danach ohne zweiten Blick.
3. **Fail-open durch Weglassen.** Der Store uebersprang die Vorfahren still, wenn
   der Adapter kein `realpath` hatte.
4. **Halbe Abdeckung.** Im Store galten Eigentuemer/Modus nur fuer den Root, nicht
   fuer `state/` und `state/CURRENT`; wer den Commit-Record ersetzen kann, spielt
   einen aelteren, gueltig pruefsummierten wieder ein (Rollback).

## Root-Cause

FIO15-C sagt "erst kanonisieren, dann denselben Namen pruefen und benutzen". Das
wurde fuer die Vorfahren umgesetzt, fuer das geschuetzte Objekt selbst nicht zu Ende
gedacht. Die Evidenz (vollstaendiger Regelvergleich, 28/28 Mutanten) pruefte die
Regel, nicht den Ablauf, und sah deshalb gruen aus. Gefunden hat es erst ein
Falsifikationsversuch: "an welchem Namen faellt das Urteil, an welchem die IO?"

## Regel

- Fuer jede Pruefung explizit aufschreiben: welcher Name wird geprueft, welcher
  benutzt. Sind es zwei, ist es ein Fehler.
- Nach jedem `mkdir`, das einen vorhandenen Namen toleriert, neu schauen
  (`lstat`/erneute Pruefung), bevor ein Byte geschrieben wird.
- Fehlt eine Faehigkeit, die die Pruefung braucht: ablehnen, nicht ueberspringen.
- Gruene Regel-Evidenz sagt nichts ueber den Ablauf; der Ablauf braucht eigene
  Tests an den Zeitfenstern (PR `race-seams-make-toctou-testable`).
