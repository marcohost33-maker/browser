# Changelog

Alle nennenswerten Aenderungen an diesem Projekt werden hier dokumentiert.

Format nach [Keep a Changelog 1.1](https://keepachangelog.com/de/1.1.0/),
Versionierung nach [SemVer](https://semver.org/lang/de/).

## [Unreleased]

### Added

- Netzsperre fuer alle Tests (`scripts/lib/network-guard.cjs`): `npm test` laesst keinen
  Testprozess ins Netz, auch keine DNS-Frage, und erfaehrt jeden Versuch selbst. Ein Test,
  der einen Fehler erwartet, kann ihn deshalb nicht verdecken. Wer einen Server auf dem
  eigenen Rechner braucht, steht in `tests/loopback-tests.json`; heute sind das sieben
  Dateien. Die Sperre deckt Node-Prozesse, sie ist keine Sandbox.
- Vergleich ganzer TUF-Refreshes mit fortschreitender Uhr: 26 Szenarien, 65 Refreshes
  (vorher 18 und 44). Ein gleicher Timestamp wird bis zur Sekunde vor dem Ablauf angenommen
  und ab dieser Sekunde abgelehnt; beide Clients antworten in allen acht neuen Faellen gleich.
- Stromausfall-Modell fuer ganze Verzeichnisbaeume: ein neues Verzeichnis geht mit allem
  darin verloren, bis sein Elternverzeichnis gesichert ist. Die Download-Matrix kennt jetzt
  mehrere Targets je Aufruf (64 Kill-Punkte), und auf einen Kill mit Neustart folgt der
  Stromausfall. Mutationsstudie: 85 Mutanten (vorher 78).
- Abfluss-Test im echten Browser (`tests/e2e/browser-egress.e2e.test.js`, laeuft in
  `security-ci` mit dem Chrome des Runner-Images): 44 Kanaele, je ein eigener
  Empfaenger, mit Positivkontrolle ohne Policy, dazu Worker, Medien, Downloads,
  Speculation Rules, WebTransport und Dokumente ohne eigene Kopfzeilen. Ein eigener Test
  liest aus dem Netzprotokoll des Browsers, welche fremden Namen aufgeloest werden: unter
  der CSP allein auch die von **abgelehnten** Rahmen und Formularen.
- Header `Connection-Allowlist: (response-origin)` in der Baseline 0.5.0 (ADR-011,
  angenommen). Schliesst Navigation, Pop-up, Preconnect und WebRTC, die CSP nicht
  erfasst; wirksam in Chrome/Chromium ab Version 152. Der Pflichtwert wird aus
  `connect-src` abgeleitet.
- Vollstaendigkeits-Gate: `npm test` vergleicht den Lauf mit den Testdateien laut git
  und mit `tests/expected-skips.json`; der Bericht liegt im Security-Evidence-Artefakt.
- `scripts/external-tool-evidence.mjs` fragt bei Netzfehlern, 429 und 5xx bis zu dreimal
  nach. Ein einzelnes 503 machte den Pflicht-Check rot. Was danach noch fehlt, bleibt ein
  Fehler; der gepinnte SHA-256 gilt unveraendert.
- Vertrag fuer Pflicht-Checks (`.github/required-checks.json`,
  `npm run ci:required`): jeder von `main` verlangte Name kommt von genau einem Job,
  der immer laeuft und fehlschlagen kann.
- `scripts/engine-patch-latency.mjs` und der woechentliche, beratende Workflow
  `engine-patch-latency`: Ist das gepinnte Electron hinter seiner Engine zurueck, und wie
  lange brauchte Electron fuer jede Chromium-Version? Gemessen fuer Electron 45: Median
  3,2 Tage, laengstens 8,4. ADR-006 hat dazu einen Vorschlag, wer welchen Schritt eines
  Engine-Fixes verantwortet und wann Electron zu verlassen ist; die Grenzwerte und die
  Runtime-Wahl bleiben beim Owner.
- `actionlint` 1.7.12 (Version und SHA-256 gepinnt) laeuft im Pflicht-Check
  `zizmor workflow audit` mit: GitHub liest einen vertippten Schrittnamen als leeren
  Wert, nicht als Fehler. Das Inventar externer Werkzeuge kennt jetzt auch Go-Programme
  (go.mod plus Toolchain) und lehnt Downloads ab, die es nicht auffuehrt.
- `npm run ci:required` verlangt fuer jeden Job eine Zeitgrenze und fuer jede Pipe
  `pipefail`.
- Vergleich ganzer TUF-Refreshes mit dem `Updater` von python-tuf 7.0.1
  (`spike/tuf-offline-metadata/differential/compare-refresh.mjs`, im Workflow
  `tuf-ed25519-differential`): 18 Szenarien, 44 Refreshes hintereinander, nach jedem
  Entscheidung, Grund und gespeicherte Versionen; schliesst die Luecke bei der
  Fast-Forward-Recovery (5.3.11). Zwei Abweichungen sind begruendet: werden nur die
  Snapshot-Schluessel gewechselt, erholt sich python-tuf nicht, dieser Client schon.
- Offizielle Konformitaets-Suite des TUF-Projekts gegen den stateful Client
  (`spike/tuf-offline-metadata/conformance/`, Job `conformance`), auf einen Commit
  gepinnt und im Profil des Projekts (Ed25519): 82 von 128 Tests passen dazu, 70 bestehen,
  12 weichen begruendet ab. Jede Abweichung ist auf die Zeile genau festgehalten; besteht
  so ein Test unerwartet oder scheitert er woanders, ist der Lauf rot.
- Mutationsurteil (`scripts/lib/mutation-verdict.js`): getoetet ist ein Mutant nur, wenn
  der genannte Test an einer Behauptung scheitert und vorher gruen war. Der
  Activation-Store hat fuenf Mutanten mehr, die eine Sperre verschieben statt entfernen,
  und zwei Crash-Szenarien, ohne die zwei davon ueberlebten: 41/41 getoetet,
  67'188/67'188 Crash-Faelle konsistent, 347/347 reale Prozess-Crashes (Linux).
- Spike `spike/outer-sandbox/` (WS-5): aeussere Linux-Box um einen unveraenderten
  Browser, gebaut von einem gewoehnlichen Konto mit bubblewrap und systemd. Von 44
  Kanaelen einer Seite ohne jede Policy erreichen mit Host-Netz 40 ihr Ziel, ohne Netz keiner.
  Grenzen fuer Speicher, Prozesse, CPU, Dateien, Platz und Zeit; der Start erfolgt erst,
  wenn der Kernel die Box von aussen bestaetigt. Laeuft in `security-ci`. Keine
  T3-Aussage: gleicher Kernel, ohne Fenster, ohne unabhaengiges Review.
  **Haertung nach Selbstpruefung:** exakter Vergleich aller Mounts, Groessen, Grenzen und
  Paket-Bytes von aussen; der Filter kannte `SOCK_PACKET`, `socketpair`, Netlink-Protokolle,
  Schluesselbunde und eigene Mounts nicht; begrenzter Leser ausserhalb der Box.
  Speicherabbilder verliessen die Box auf Rechnern mit `systemd-coredump` oder Apport trotz
  Grenze 0; jetzt gilt der Sonderwert 1, und der Filter haelt ihn fest.
  **Haertung nach einer Pruefung ohne Vorwissen:** geerbte Descriptoren des Supervisors
  fuehrten an allen Mounts vorbei; die Zeitgrenze konnte still ausfallen; eine erlaubte
  Nachricht hielt den Supervisor 22 s auf; gueltiges JSON konnte ihn beenden. Alle acht
  Befunde sind behoben und je mit einem Test belegt.
- Entscheidungsvorlage fuer die Grenze von T3 (`docs/research/2026-12-25_t3-boundary-options.md`):
  Optionen, Ausschlusskriterien, Empfehlung und Auftrag fuer das unabhaengige Review. Keine
  Entscheidung.
- `runtime-eval-ci`: das Electron-Geruest aus ADR-006 (Electron 45.8.2, per SHA-256
  gepinnt) laeuft auf Linux in der Box, ohne Bildschirm und mit allen Kontrollen
  ausgefuehrt; 44 Kanaele unter eigenem Schema, 41 davon mit Kontrolle. Auf Windows
  Server 2025 besteht das Geruest ebenfalls mit allen Kontrollen; der Haenger und der Start
  eines fremden Programms werden dort erstmals nachweislich erkannt. Die beiden
  Exfiltrations-Tests aus #11 laufen damit erstmals in der CI. Keine Runtime-Wahl.
- Spike `spike/consent-surface/`: Vertrag fuer Namen, die ein Paket sich selbst gibt,
  und Entscheidungsautomat fuer "Erlauben". Keine Entscheidung ueber Capabilities.
- CI fuehrt zwei bisher nie gelaufene Pruefungen aus: volle Crash-Matrix (Linux) und
  der TUF-Test mit einem zweiten Konto.
- Scaffold aus `code-factory` Copier-Template (14-Element-Struktur).
- Formatneutraler Activation-Store als Spike fuer ADR-007a Abschnitt 6
  (`spike/activation-store/`): content-adressierte, unveraenderliche Objekte statt
  entpackter Paketpfade (Traversal-, Symlink-, Reparse- und Case-Kollisionsklassen
  entfallen konstruktiv), genau ein atomarer Commit-Punkt `state/CURRENT`,
  Compare-and-Swap auf der Generation, Last-Good-Retention gebunden an den
  autoritativen Commit-Datensatz statt an Dateinamen (schliesst P1-RECOVERY-1 aus dem
  CWAP-v0.1.1-Review; P1-RECOVERY-2 entfaellt durch Content-Adressierung),
  deterministischer Rollback, Commit-Bindings fuer Update-Metadaten im selben
  atomaren Schritt und eine Recovery, die Barrieren wiederherstellt und nie selbst
  Versionen wechselt. Keine Formatwahl, kein Installer, keine Runtime-Anbindung.
  **Evidenz:** Crash-Matrix ueber Prozess-Crash-, POSIX-strikte und
  geordnete-Journal-Persistenzmodelle in drei Plattformvarianten (POSIX-
  Verzeichnisbarriere, NTFS-Journal-Hypothese, keine Barriere): 58'078/58'078
  Crash-Faelle konsistent, 0 Durability-Verletzungen, 4/4 Negativkontrollen
  erkannt, 312/312 reale Prozess-Crashes (Linux); 18/18 Kontroll-Mutationen
  getoetet; Report byteweise reproduzierbar und an die exakten Quell-Digests
  gebunden. Die Matrix fand echte Durability-Fehler im eigenen Entwurf
  (Initialisierung, sichtbarer aber nicht dauerhafter Marker, Barrierenreihenfolge,
  Commit-Abhaengigkeit von der Staging-Historie), alle behoben.
  **Haertung nach Review (2026-09-29):** jeder Commit stellt die Verzeichnis-
  barrieren aller referenzierten Objekte selbst her (haengt nicht mehr davon ab,
  wie die Objekte entstanden sind); `durable_rename` vollstaendig (Datei-fsync unter
  dem neuen Namen, dann Verzeichnis), womit auch Windows ohne Verzeichnis-fsync eine
  Barriere hat und der Store meldet, welche gehalten hat (`directory-fsync`,
  `file-fsync-only`, `unavailable`); Verifikation streamt Objekte statt sie zu
  laden; Store-Root eines fremden Kontos wird abgelehnt; Leser wiederholen eine
  Aufloesung genau einmal gegen einen zwischenzeitlich bewegten Commit.
  **Neu:** Workflow `activation-store-ci` (advisory, pfadgefiltert) mit Tests,
  Plattform-Sonde, realer Prozess-Crash-Matrix und ADR-007a-§9-Benchmark auf
  Linux, Windows und macOS; Benchmark-Reports als Artefakte.
  **Messung (ADR-007a §9, `bench.mjs`):** p50/p95-Latenz von Stage, Activate,
  Verify, Read, Open/Stream und Recover sowie Spitzenspeicher ueber sechs
  Paketformen entlang des Ressourcen-Envelopes (200 KiB bis 512 MiB, 1 bis 10'000
  Objekte). Befunde und Behebung: `readResource` allozierte pro Lesen das ganze
  Objekt (129 MiB Puffer bei 64 MiB) -> neue Primitive `openResource` verifiziert
  ueber ein einziges Handle vor dem ersten Byte und streamt danach aus demselben
  Handle; jedes Lesen validierte den kompletten Versionsdatensatz neu (99 ms bei
  10'000 Ressourcen) -> Cache validierter, content-adressierter Datensaetze nur
  fuer den Servierpfad, Commits/Verifikation/Recovery/GC lesen weiterhin von der
  Platte. Staging ist fsync-gebunden: pro Objekt 0.7-1.0 ms auf ext4
  (Hosted-Runner), 1.8-2.8 ms auf ext4 (Mess-VM) und APFS, 9-12 ms auf NTFS;
  10'000 Objekte kosten 6.5 s / 18 s / 92 s, waehrend Verifikation grosser Objekte
  ueberall bei 850-1'170 MiB/s liegt -- ein Messwert fuer den D4-Containerentscheid
  (wenige Store-Objekte pro Container) und fuer die Installer-UX auf Windows.
  **Offen:** Stromausfall-Evidenz auf Windows/macOS (NTFS-Journal-Hypothese ist
  modelliert, nicht gemessen), realer Stromausfall-Drill, Messung auf Zielhardware
  statt Hosted-Runnern, Installer-Anbindung nach dem D4-Containerentscheid.

### Fixed

- **TUF-Client: ein Stromausfall konnte einen Stand zuruecknehmen, den ein Refresh schon
  bestaetigt hatte.** Starb ein Refresh zwischen dem Umbenennen und der Sicherung des
  Verzeichnisses, fand der naechste den neuen Stand im Zwischenspeicher des Systems, meldete
  "nichts Neues" und sicherte nichts. Dasselbe galt fuer ein Target im Cache und fuer ein
  neues Verzeichnis. Betraf auch den Widerruf von Schluesseln durch einen neuen Root. Jetzt
  sichert jeder Lauf zuerst, worauf er aufbaut, auch wenn er danach ablehnt.
- **Dependabot lief nie.** `.github/dependabot.yml` enthielt seit dem 14. Juli Angaben, die
  es fuer `github-actions` nicht gibt; GitHub verwarf deshalb die ganze Datei, npm
  eingeschlossen. Behoben, dazu ein Test, der gueltige Angaben je Oekosystem verlangt.
  npm schreibt ausserdem keine Registry-Adressen mehr in den Lockfile (`.npmrc`), denn
  daran waere jeder Vorschlag fuer npm gescheitert.
- Zwei Workflows riefen `node --test` direkt auf und umgingen damit das
  Vollstaendigkeits-Gate; sie laufen jetzt ueber `scripts/run-tests.js`.
- Jede Action hat ueberall denselben Pin mit genannter Version (`actions/upload-artifact`
  hatte zwei, jetzt 7.0.2).
- Activation-Store-Benchmark (2026-12-02): Der Durchsatz wurde auf 0,1 MiB/s
  gerundet; das Smoke-Profil (16 KiB) ergab damit 0, sobald das Staging mit fsync
  laenger als ~0,31 s dauerte (Windows-CI an `c4d35dc`, Test
  `throughputMiBps.stage > 0` rot). Jetzt ab 1 MiB/s eine Dezimale, darunter zwei
  signifikante Stellen; Einheitentest in `tests/activation/bench.test.js`.

### Security

- Dev-Abhaengigkeit `katex` per `overrides` auf 0.18.4 (GHSA-238p-pmpm-9mq7, niedrig,
  behoben ab 0.18.2). `markdownlint` haengt noch an 0.16; die Zeile kann weg, sobald es
  selbst eine behobene Fassung verlangt.
- Activation-Store, gemessener Stromausfall (2026-12-28, PR #72): Bisher war der
  Stromausfall fuer den Store nur modelliert, und ein echter Prozess-Absturz verliert
  nichts. Jetzt folgt auf jeden der 347 Absturzpunkte ein Schnitt auf LazyFS, der alle
  ungesyncten Bytes verwirft, und nach der Recovery ein zweiter: 347/347 konsistent.
  Drei Luegen (Sync von Sperre, Objekt oder Commit quittiert, nicht ausgefuehrt) fallen
  genau an den Punkten auf, die aus der Spur folgen: 58, 4 und 1 von 67. Der Store-Code
  ist unveraendert.
  - Befund im Messgeraet: LazyFS oeffnet eine Datei beim `fsync` erneut ueber ihren Pfad
    zum Schreiben und uebergeht einen Fehler. Bei den schreibgeschuetzten Objekten des
    Stores meldete es ohne Sonderrechte Erfolg und schrieb nichts. Die Kalibrierung fand
    das im ersten Lauf; jetzt hat nur das LazyFS-Programm `CAP_DAC_OVERRIDE`
    (`pr_nr/NR/instrument-that-lied-about-fsync.md`).
  - Beide LazyFS-Jobs belegen ihre Vollstaendigkeit mit den Testnamen aus
    `tests/expected-skips.json` statt mit einer festen Testzahl. Gemessen im CI-Lauf
    52273791096 auf `main` an `29e5030`.
  - Nachtrag (Folge von #72): Eine Kontrolle zaehlt nur noch, wenn jeder Schnitt und jeder
    ausgelassene Sync belegt ist, auch dort, wo nichts auffallen soll. Der zweite Schnitt
    hat eine eigene Negativkontrolle (Recovery ohne Datei-Sync). Ein Absturzpunkt zaehlt
    nur, wenn der Absturz dort stattfand. Ist `BROWSER_LAZYFS_BIN` gesetzt, aber nicht
    lauffaehig, schlagen die Tests fehl statt zu ueberspringen. Aenderungen an
    `scripts/lib` und `tests/expected-skips.json` starten den Lauf auf `main`.
- TUF-Mutationsstudie, strengeres Urteil (2026-12-26): Bisher zaehlte jeder fehlschlagende
  Test der ganzen Suite als Fund. Jetzt nennt jeder der 78 Mutanten einen Zeugen, und nur
  eine fehlgeschlagene Zusicherung in diesem Test zaehlt (`scripts/lib/mutation-verdict.js`,
  wie beim Activation-Store). Befunde: Drei Mutanten starben nur an einer fremden Ausnahme;
  ihre Tests sagen jetzt, was sie erwarten. Bei drei weiteren stimmte die Angabe nicht,
  welche Pruefung sie bemerkt; die Studie vergleicht das jetzt in beide Richtungen. Der
  gemeinsame Ablauf liegt in `scripts/lib/witness-run.mjs`. Weil nur noch der Zeuge laeuft
  und mehrere Mutanten zugleich, dauert die Studie in der CI gut 2 statt zuletzt 12 bis
  16 Minuten. Eine Auswahl, bei der kein Mutant beurteilt wird, endet nicht mehr mit
  Exit 0 (2026-12-28).
- TUF-Client-Spike, gemessene Stromausfall-Evidenz und I/O-Fehler (2026-12-26;
  offener Punkt aus `todo/` vom 2026-11-10, PR #70).
  1. **Datenhaelfte des Stromausfalls gemessen, auf LazyFS.** LazyFS ist ein
     FUSE-Dateisystem, das auf Befehl jedes ungesyncte Byte verwirft (Ramos et al.,
     PVLDB 2024). Jeder der 86 Kill-Punkte der Einzel-Kill-Matrix wird danach
     "geschnitten" (Jepsen-Muster: Kill, dann ungesyncte Writes verlieren). Ein
     frischer Prozess prueft K1-K5, nach dem zurueckgekehrten Refresh zusaetzlich
     K6. Laeuft nur im CI (`.github/workflows/power-loss-lazyfs.yml`, `ubuntu-24.04`).
     - **Build:** LazyFS `3edad01` aus gepinnten Quellen (`scripts/build-lazyfs.mjs`),
       spdlog v1.10.0, toml11 v3.7.1, kein anderer Download.
     - **Pin-Wahl:** erst `3edad01` enthaelt Fix a65488d. Davor setzte `readdir` im
       Kernel jede gelistete Datei auf 0 Byte, was falsche K1-Befunde erzeugt haette.
     - **Ergebnis:** K1-K6 halten; 6/12/2, 11/20/2, 11/20/2.
     - **Jeder Schnitt war echt:** an allen 86 Punkten ist die ungesyncte
       Kanarienvogel-Datei verloren, und keine veroeffentlichte Datei hat sich
       geaendert (byteweiser Vergleich vor und nach dem Schnitt).
     - **Kontrollen:**
       - Kalibrierung an jedem Lauf.
       - Negativkontrolle (Datei-`fsync` quittiert, nicht ausgefuehrt, gleiche
         Schrittfolge): erkannt an allen 14 Punkten nach dem ersten Rename, an
         keinem der 6 davor.
       - Null-Backend: keine Erkennung ohne Datenverlust.
       - Blinder Fleck gemessen: ein fehlender Verzeichnis-`fsync` bleibt fuer
         LazyFS unsichtbar; dafuer bleibt das ALICE-Modell zustaendig.
     - **Belege:** Laeufe 51872734264 und 51873581553 (an `6520b33`).
     - **Regeln im Workflow:** Ein Skip ist im CI ein Fehler, die Testzahl ist
       gepinnt, und die Evidenz ist ueber den SHA-256 des Binaries an den Build
       gebunden.
  2. **I/O-Fehler an jedem Schritt** (`tests/tuf/tuf-client-io-error.test.js`, 83
     Punkte): ENOSPC bei mkdir, create und write, EIO bei fsync,
     Verzeichnis-`fsync`, rename und unlink; der Prozess lebt weiter. Neue
     Eigenschaften:
     - **I1:** Der Refresh lehnt mit genau diesem Code ab.
     - **I2:** Nach dem Fehler wird nichts mehr veroeffentlicht, nie ein Temp,
       dessen `fsync` scheiterte ("fsyncgate").
     - **I3:** Es bleibt kein Temp zurueck.

     K1-K5 halten fuer den hinterlassenen Zustand; der Client erfuellt alles schon
     heute. Zwei neue Mutanten, die nur diese Matrix sieht, werden beide durch
     I1-Assertions getoetet: `client-fsync-retried-after-failure` und
     `client-directory-fsync-error-swallowed`. Die Studie toetet damit 56/56
     Mutanten bei sauberer Baseline (Lauf 51873581530, 11,7 min). Nach dem Merge
     mit #69 (umgebauter Client, `5bc2342`): Studie 78/78 (Lauf 52013504318),
     LazyFS mit denselben Zahlen (Lauf 52013504312).
  3. `tuf-ed25519-differential` laeuft wie alle anderen Jobs auf dem gepinnten
     Image `ubuntu-24.04`.

  **Uebernommen aus internen Schwesterprojekten** (destilliert, nichts kopiert):
  - kein stiller Skip, gepinnte Testzahl;
  - Erkennung nur aus dem richtigen Grund (Vertrags-Assertion, kein abgestuerzter
    Beobachter);
  - Kanarienvogel-Datei je Schnitt;
  - ein Leser am Abschluss-FIFO;
  - relativer `--config-path` (ein Wert mit `-o` laedt still die
    Standardkonfiguration);
  - I/O-Fehler statt nur Abstuerze.

  **Grenzen:**
  - keine reale Hardware;
  - keine Umordnung von Metadatenoperationen;
  - der LazyFS-Teil laeuft nicht lokal.

- TUF-Client-Spike, Speicherung des Root (2026-12-26): Der Client pruefte einen neuen Root
  richtig, speicherte ihn aber erst mit der ganzen Kette. Scheiterte danach ein Schritt
  (kein Timestamp, gefaelschter naechster Root, abgelaufener Root), ging er verloren, und
  eine mit den widerrufenen Schluesseln signierte Kette wurde beim naechsten Versuch wieder
  angenommen. Jetzt wird jeder Root sofort nach seiner Pruefung gespeichert, wie es
  TUF 5.3.8 verlangt; der Reset-Marker geht ihm voraus, wenn er die Timestamp- oder
  Snapshot-Schluessel aendert. Folge: nach einem solchen Wechsel lehnt der Start ohne Netz
  ab, bis ein Refresh gelingt. Gefunden durch den Vergleich mit python-tuf,
  `pr_nr/NR/verified-root-lost-when-the-refresh-fails.md`.
- TUF-Client-Spike, Befunde der offiziellen Suite (2026-12-26): Der Client lehnte gueltig
  signierte Roots ab, wenn eine Signatur leer war (Platzhalter von `tuf-on-ci`, auch in der
  oeffentlichen Sigstore-Root 12 und 13) oder eine Rolle eine hoehere Schwelle als Schluessel
  hatte. An einem solchen Root waere er nie mehr vorbeigekommen, auch nicht an der Korrektur.
  Beides wird jetzt angenommen; eine leere Signatur zaehlt nicht, fuer eine nicht
  erfuellbare Rolle wird weiter nichts angenommen. Ausserdem prueft der Refresh jede Datei,
  bevor er die naechste anfordert.
- TUF-Pruefkern, Befunde aus der Review von #69 (2026-12-26): Ein gueltig signierter Root
  sperrte den Client auch dann aus, wenn daneben eine Signatur in anderem Format stand, eine
  Signatur in Grossbuchstaben geschrieben war oder eine Rolle einen Schluessel nannte, den
  der Root nicht enthaelt. Der Vergleich von 34 Root-Varianten mit python-tuf fand dazu
  einen Fehler, der jede Datei betraf: Steuerzeichen in Texten (etwa ein Zeilenumbruch)
  gingen als JSON-Escape in die Signaturpruefung ein statt als das Zeichen selbst, wie OLPC
  Canonical JSON es verlangt; eine von anderen Werkzeugen richtig signierte Datei galt als
  unsigniert. Was das Profil weiterhin absichtlich ablehnt, steht im README des Spikes.
- `npm test` war unter Windows rot oder meldete ungenannte Auslassungen. 46 Tests, die dort
  nicht laufen koennen, stehen jetzt mit Grund in `tests/expected-skips.json`, und
  `security-ci` hat einen beratenden Job `npm test on Windows`.
- `npm run ci:required` liess Gates durch, die nicht fehlschlagen koennen: ein Ergebnis, das
  nur ausgegeben oder im Kommentar genannt wird, `if: false`, `!main` im Branch-Filter, ein
  zweiter Job mit demselben Namen aus einer Matrix, `pipefail` nach der Pipe und eine Pipe in
  `"$(...)"`. Bekannte Grenzen stehen im Kopf der Datei. `npm test` lehnt eine Auslassung ab,
  deren Name in der Datei zweimal vorkommt.
- Activation-Store, Kontogrenze des Store-Orts (2026-12-02; offener Punkt aus
  `todo/` vom 2026-11-03). Bisher lehnte der Store nur einen weltbeschreibbaren
  oder fremden Root ab. Ein gruppenbeschreibbarer Root und ein Elternverzeichnis,
  in dem ein anderes Konto Eintraege umbenennen kann, wurden angenommen: wer dort
  schreiben darf, kann den ganzen Store wegschieben und einen eigenen an seine
  Stelle setzen. Jetzt gilt bei jedem Oeffnen, vor dem ersten Lesen oder Schreiben,
  die "secure directory"-Regel nach SEI CERT FIO15-C wie im TUF-Client: Root
  gehoert dem laufenden (effektiven) Konto und ist nicht gruppen-/weltbeschreibbar;
  jeder Vorfahre gehoert diesem Konto oder dem Superuser und ist nur mit Sticky-Bit
  gruppen-/weltbeschreibbar; geprueft wird von der Dateisystemwurzel abwaerts, danach
  arbeitet der Store auf dem kanonischen Pfad. `currentUserId` ist jetzt die
  effektive uid. **Nachgehaertet nach kritischer Eigenpruefung (gleicher Tag):**
  (1) der Root wurde am angefragten statt am kanonischen Pfad beurteilt, ein
  waehrend der Pruefung umgebogener Link oberhalb haette einen ungeprueften Root
  durchgelassen; jetzt Pruefung am kanonischen Pfad. (2) `mkdir` meldet einen schon
  vorhandenen Namen nur als "nichts zu tun"; in einem Sticky-Elternverzeichnis wie
  `/tmp` haette ein anderes Konto Root oder Link unterschieben koennen; jetzt zweiter
  Blick nach `mkdir`. (3) Ein POSIX-Adapter ohne `realpath` uebersprang die Vorfahren
  still (fail-open); jetzt `INVALID_ARGUMENT`, nur das Crash-Matrix-Modell ist
  ausgenommen. (4) `objects/`, `tmp/`, `state/`, `STORE` und `state/CURRENT` wurden
  nur auf den Typ geprueft; ein ersetzbarer Commit-Record erlaubt das Wiedereinspielen
  eines aelteren, gueltig pruefsummierten Records (Rollback); jetzt dieselbe
  Eintragsregel. **Evidenz:** `tests/activation/trust-boundary.test.js` (13 Tests,
  gruen auch als unprivilegiertes Konto und unter einem verlinkten `TMPDIR`); die
  Regeln sind unabhaengig vom TUF-Client implementiert und stimmen fuer Verzeichnis,
  Datei und Vorfahren ueber alle Typ/Eigentuemer/Modus-Kombinationen mit ihm ueberein
  (983'040 Vergleiche, 0 Abweichungen); 18 Mutanten der Kontogrenze, insgesamt 36/36
  getoetet; Crash-Matrix-Report neu erzeugt und an die geaenderten Quellen gebunden
  (58'078/58'078 konsistent, 4/4 Negativkontrollen, 312/312 reale Prozess-Crashes
  ueber alle acht Szenarien, Linux, lokal). **Grenzen:** Windows- und POSIX-ACLs werden
  nicht geprueft; die Regel gilt beim Oeffnen, nicht fortlaufend. FIO15-C ist eine
  Empfehlung (recommendation), keine Regel; OpenSSH `safe_path()` ist strenger (keine
  Sticky-Ausnahme).
- TUF-Client-Spike, Ort des Vertrauenszustands (2026-12-02, kritische Eigenpruefung):
  (1) `secureMetadataDir()` pruefte das Metadatenverzeichnis am angefragten Pfad,
  bevor die Vorfahren kanonisiert wurden; ein in diesem Fenster umgebogener Link
  oberhalb liess ein Verzeichnis durchgehen, das danach nicht benutzt wurde, und das
  benutzte blieb ungeprueft. Jetzt wird nur der Elternpfad kanonisiert und das
  Verzeichnis am kanonischen Pfad beurteilt. (2) `initClient()` schrieb nach
  `mkdir -p`, das auch ein untergeschobenes Verzeichnis oder einen Link klaglos
  hinnimmt (lokal nachgewiesen); jetzt zweite Pruefung nach `mkdir`, vor dem ersten
  Byte (`INSECURE_LOCAL_STATE`, `LOCAL_STATE_CHANGED`). Die Reihenfolge der
  Vorfahrenpruefung (Blatt zur Wurzel, wie OpenSSH) ist im Threat-Model begruendet.
  **Evidenz:** zwei neue Tests in `tests/tuf/tuf-client-trust-boundary.test.js`
  (Test-Seams `probes.directory.afterCanonicalize`, `initClient(..., probes).beforeWrite`),
  drei neue Mutanten in der Studie, die Boundary-Teilmenge 16/16 getoetet (lokal,
  Detektor `unit`); voller Lauf mit allen Detektoren im CI an `de2f764`: 54/54
  getoetet, Baseline sauber.
- TUF-Client-Spike, `download` und Target-Cache (2026-11-16; offener Punkt aus
  `todo/` vom 2026-11-10). Zuerst gemessen, dann behoben:
  1. **Kill-Matrix fuer `download`:** `tests/tuf/tuf-client-download-kill.test.js`
     toetet einen echten `downloadTargets()`-Prozess vor jedem Schritt im
     Metadaten- UND im Target-Verzeichnis (9 + 26 = 35 Kill-Punkte, zwei Szenarien:
     Erst-Download in nicht existierende Verzeichnisse; Update v2->v3, das ein
     gecachtes Target ersetzt). Vertrag T1-T5: Target fehlt, ist das alte oder das
     neue, nie zerrissen; das neue Target liegt nie vor vollstaendig geschriebenen
     neuen Metadaten auf der Platte; ein Download eines frischen Prozesses
     konvergiert; kein Temp bleibt; der zweite Download ist ein reiner Cache-Treffer.
     Dazu das Stromausfall-Modell fuer das Target-Verzeichnis (6 Operationen,
     4 Zustaende; T6: nach Rueckkehr ist das neue Target dauerhaft).
  2. **Defekt (in `todo/` vermutet, jetzt gemessen):** Ein Kill zwischen `create`
     und `rename` liess `.<datei>.tmp-<pid>-<n>` neben dem Target liegen; nichts
     raeumte es je weg (3 von 9 und 3 von 26 Kill-Punkten). Neu
     `sweepStaleTargetTemps()`: nur Temps genau dieses Targets, nur in dessen
     Verzeichnis, nur tote PID, nur regulaere Datei, ohne Links zu folgen.
  3. **Drei Luecken beim Lesen des Caches (neu gefunden, je vorher gemessen):** Ein
     Link am Ausgabepfad wurde als gecachtes Target geliefert; eine Datei ueber
     2 GiB liess den Download mit `ERR_FS_FILE_TOO_LARGE` scheitern; ein FIFO
     blockierte ihn dauerhaft. Neu entscheidet EIN geoeffneter Deskriptor: ohne
     Link-Folgen, nicht blockierend, regulaere Datei, hoechstens signierte Laenge
     plus ein Byte gelesen. Alles andere gilt als "nicht gecacht" und wird per
     Temp-Datei und Rename ersetzt.
  4. **Fuenf neue Mutanten** fuer Sweep und Cache-Leseregel, je vom vorgesehenen
     Test getoetet. Das Ergebnis von `download` nennt neu `staleTempsRemoved` je
     Target. Der FIFO-Test laeuft in einem Kindprozess mit hartem Zeitlimit: Ohne
     das liess ein bestehender Mutant die ganze Studie haengen.
  **Grenzen:** ein Target je Aufruf; Stromausfall modelliert, nicht gemessen; das
  Modell deckt das bestehende Target-Verzeichnis, nicht das Anlegen neuer
  Verzeichnisse (dort prueft der Test die Verzeichnis-Syncs in der Spur); das
  Target-Verzeichnis bleibt ausserhalb des Vertrauenszustands; Windows ohne
  `O_NOFOLLOW`.
  5. **Rollback differenziell gegen python-tuf (R8-Roadmap 007acc2, 2026-11-15):**
     Das Differential-Korpus kannte nur den Timestamp-Rollback. Neu fuenf Faelle
     gegen einen gemeinsamen Vertrauenszustand v2/v2/v2: Snapshot-Rollback (TUF
     5.4.3.2), Targets-Rollback (5.5.5), Root-Version wiederholt und uebersprungen
     (5.3.5) und eine Accept-Kontrolle (v3/v3/v3). Korpus 18 -> 23 Faelle, 21
     Konformitaetsfaelle, 0 Abweichungen zu python-tuf 7.0.1. Abschnittsnummern
     gegen den Spezifikations-Quelltext v1.0.37 (2026-10-08) geprueft. Drei neue
     Mutanten entfernen je eine Rollback-Schranke im Verifier; jeder muss von Unit,
     Browser-Differential und python-tuf erkannt werden.
  6. **Scheinbeweis verhindert:** Beim ersten Lauf "lehnte" python-tuf die neuen
     Faelle mit `RuntimeError` ab (Bedienfehler der API-Reihenfolge im
     Orakel-Skript), und der Vergleich meldete Uebereinstimmung. Das Orakel folgt
     jetzt dem Ablauf von `ngclient.Updater`; ein Fall kann die erwartete
     Fehlerklasse nennen (`expected_python_error`), und Bedienfehler-Klassen sind nie
     eine gueltige Ablehnung. Zwei Faelschungstests belegen beide Regeln.
  7. **Eigene Orakel-Fehlerklasse und Positivkontrolle (A7-R14, 2026-11-18):**
     Jeder Reject-Fall nennt jetzt Pflichtfelder statt Optionen: den Browser-Code
     (`expected_browser_code`), die python-tuf-Klasse (`expected_python_error`) und
     eine Accept-Kontrolle mit gleichem Orakel-Setup (`positive_control`). Das
     python-Orakel ordnet jede Ausnahme ein (`repository` nur fuer python-tufs
     `RepositoryError`-Hierarchie, sonst `oracle-fault`, nie eine Ablehnung).
     Neue Kontrolle `accept-newer-timestamp-over-trusted-timestamp`; Korpus 24
     Faelle, 22 Konformitaetsfaelle, 0 Abweichungen. Sieben Faelschungstests.
  8. **Referenzzeit gehoert zum Orakel-Setup (Codex r65FJwJ, A7-R17 B7-1, 2026-11-18):**
     `now` steht in `SETUP_FIELDS`. Vorher galt eine Kontrolle als gleiches Setup, auch
     wenn der Reject-Fall zu einer anderen Zeit beurteilt wurde; derselbe Ablauf-Code
     konnte dann von einer anderen abgelaufenen Rolle stammen. Achter Faelschungstest
     (Reject-Fall auf 2028 verschoben); ohne den Fix akzeptiert der Vergleich ihn.
  **Nicht differenziell belegt:** Fast-Forward-Recovery nach Key-Rotation (5.3.11);
  python-tuf bildet sie nicht in `TrustedMetadataSet` ab. Sie bleibt durch die
  Client-Tests C2-C6 und die Crash-Matrizen belegt.
  **Neu getestetes Merge-Objekt:** Diese Linie (#64 inkl. #66) mit `main` bei
  `8bc0ef5` zusammengefuehrt, ohne Konflikte; `npm test` darauf vor den Aenderungen
  492 Tests, 487 bestanden, 0 fehlgeschlagen, 5 uebersprungen (R8-Roadmap 007acc2,
  Punkt `browser#64`).
- TUF-Client-Spike, Selbstpruefung der BR64-Runde (2026-11-10, zweiter Durchgang),
  fuenf Luecken geschlossen:
  1. **Stromausfall statt nur Prozess-Kill:** SIGKILL laesst den Page-Cache stehen
     und kann ein fehlendes `fsync` nicht zeigen. Neu
     `tests/tuf/tuf-client-power-loss.test.js` mit eigenem Persistenzmodell nach
     ALICE (OSDI 2014, `tests/tuf/power-loss-model.mjs`): exakte Operationen eines
     Refresh aufzeichnen, jeden nach Stromausfall moeglichen Plattenzustand bauen
     (Daten erst nach Datei-`fsync`, Verzeichnisoperationen erst nach
     Verzeichnis-`fsync` dauerhaft, beliebige Teilmengen der offenen). Neue
     Eigenschaft **K6**: nach Rueckkehr des Refresh ist jeder Stromausfall-Zustand
     genau der neue. Ergebnis: 82 Operationen, 43 verschiedene Zustaende, K1-K6
     halten. Selbsttest des Modells am klassischen Null-Laengen-Fehler (rename ohne
     `fsync`). Drei neue Mutanten (Datei-`fsync`, Verzeichnis-`fsync`,
     Marker-Loeschung ohne Verzeichnis-`fsync`) – nur ein Stromausfall zeigt sie;
     alle getoetet. LazyFS war vorgesehen, sein Build ist in der verwendeten
     Umgebung als Fremdcode nicht erlaubt; als naechster Schritt eingetragen.
  2. **Doppelabsturz:** zweiter SIGKILL waehrend der Recovery jedes
     unterschiedlichen ersten Absturzzustands: im Standardlauf (Rotation mit
     Reset, jeder dritte Recovery-Schritt und der letzte) 162 Recovery-Kills aus 16
     Zustaenden; vollstaendig (`BROWSER_TUF_CRASH_EXHAUSTIVE=1`, alle drei
     Szenarien, jeder Schritt) **1'115 Recovery-Kills aus 43 Zustaenden, alle
     vertragsgemaess** (232 s, lokal).
  3. **Bootstrap:** Kill an jedem Schritt von `initClient` (9 Punkte): nie ein
     zerrissenes `root.json`; erneutes `init` vervollstaendigt, ein vorhandener Root
     wird nicht ersetzt; der erste Refresh verifiziert und raeumt Temps.
  4. **Drift-Waechter des Harness:** jede Ersetzung einer Rollendatei muss als
     create -> write -> fsync -> rename -> Verzeichnis-fsync in der Spur stehen;
     faellt ein Hook still weg, schlaegt der Lauf fehl statt die Matrix zu
     verkleinern. Fehlgeschlagene Schritte (unlink eines fehlenden Markers) werden
     als solche protokolliert.
  5. **Belege:** CI-Lauf 42798074801 (`ubuntu-latest`, ohne Root) zeigt die
     Kill-Matrix und 40/40 Mutanten am Kopf `ab80620`; `security-ci`/`docs-ci`
     laufen fuer einen gestapelten PR (Basis nicht `main`) nicht – dort gilt nur
     der lokale Lauf.
  Gemeinsame Szenarien und Vertragspruefung in `tests/tuf/crash-matrix-support.mjs`.
  Mutationsstudie 40 -> 43; die Doppel-Kill-Matrix laeuft in der Studie nicht
  (kein Mutant braucht sie als Detektor).
- TUF-Client-Spike, offene Punkte der Cross-Family-Runde zu #64 (2026-11-05,
  `SECURITY_REVIEW_REQUIRED`):
  1. **BR64-04 – echte Prozess-Kills statt nur simulierter Abbrueche:**
     `tests/tuf/tuf-client-process-kill.test.js` startet einen Refresh als eigenen
     Prozess (`process-kill-worker.mjs`) und beendet ihn per SIGKILL vor jedem
     einzelnen Dateisystemschritt (`mkdir`, `create`, `write`, `fsync`, `rename`,
     Verzeichnis-`fsync`, `unlink`) und nach dem letzten. Ein frischer Prozess
     liest danach den hinterlassenen Zustand, bevor er irgendetwas schreibt.
     Vertrag K1–K5 (`client/THREAT-MODEL.md`, "Crash evidence"): keine zerrissene
     Datei; offline wird genau der alte oder der neue vollstaendige Stand
     verifiziert, alles dazwischen mit `PERSISTED_STATE_UNVERIFIED` verweigert;
     ein Replay des alten Buendels gewinnt nie; eine Recovery erreicht genau den
     neuen Stand, die zweite ist ein `no-update`; kein Temp bleibt. Drei
     Szenarien (Update v2→v3, Root-Rotation mit 5.3.11-Reset, Rotation ueber einen
     auf 99999 vorgespulten Targets-Floor): **86/86 Kill-Punkte** vertragsgemaess
     (Linux). Grenze: SIGKILL laesst den Page-Cache stehen; ein fehlendes `fsync`
     zeigt nur eine Stromausfall-Emulation (offen).
     Die Matrix fand **zwei Fehler, beide behoben:** (a) Temp-Dateien eines
     getoeteten Refresh blieben fuer immer liegen (`finally` laeuft nach SIGKILL
     nicht) – neu `sweepStaleTempFiles()` am Anfang jedes Refresh, nur exakte
     Client-Temp-Namen, nur fuer nicht mehr laufende PIDs, nur regulaere Dateien
     ohne Linkverfolgung (`staleTempsRemoved` im Ergebnis); (b) der Read-back
     verweigerte einen zwischen `timestamp.json` und `snapshot.json` getoeteten
     Stand mit dem Verifier-Code `METADATA_HASH` statt dem dokumentierten
     `PERSISTED_STATE_UNVERIFIED` – jetzt ein Code, Verifier-Code in
     `details.cause`.
  2. **BR64-02 – begrenztes, frisches Neu-Lesen:** `loadTrustedState()` liest nach
     `LOCAL_STATE_CHANGED` den gesamten Zustand neu (hoechstens drei Versuche,
     Pausen 10/50 ms). Jeder Versuch prueft die Verzeichnisgrenze erneut und
     oeffnet alle Dateien neu; nichts aus einem verworfenen Versuch wird
     behalten. Nur `LOCAL_STATE_CHANGED` wird wiederholt, `INSECURE_LOCAL_STATE`
     nie; nach dem dritten Versuch Fehler mit `details.attempts = 3`
     (`tests/tuf/tuf-client-read-retry.test.js`, `readAttempts` im Zustand).
  3. **Offline-Startpruefung** `verifyTrustedStateOffline(dir, { now })`: derselbe
     Lese- und Verifikationspfad, aus dem `download` autorisiert; liest und
     verifiziert, schreibt und repariert nie (fuer einen Start mit abgeschalteten
     Updates, ROADMAP M3).
  4. **Mutationsstudie 32 → 40 Mutanten, 40/40 getoetet** (unit, Differential,
     python-tuf 7.0.1, `--require-all`, lokal 5:33 min): neu u. a. In-Place-Write,
     liegengelassene Temps, Sweep ohne Lebendpruefung oder mit Linkverfolgung,
     Retry von `INSECURE_LOCAL_STATE`, Retry ohne erneute Verzeichnispruefung,
     Annahme nach dem letzten Versuch, Verifier-Code im Read-back. Die
     Kill-Matrix laeuft in der Studie nur fuer ihre drei Mutanten
     (`env: BROWSER_TUF_KILL_MATRIX`), damit das CI-Zeitbudget haelt. Der Mutant
     `client-load-skips-secure-directory` sitzt jetzt an der Grenzpruefung im
     Leseversuch. Korrigiert: die Differential-README nannte 17 statt (bisher) 28
     `client-*`-Mutanten; jetzt 36.
- TUF-Client-Spike: Rollback-Recovery-Linie #55/#56/#57 aus den Drafts #58/#59 auf
  aktuellen `main` konsolidiert und den Hold-Befund **P2-BR59-01** aus der
  Cross-Family-Runde vom 2026-10-13 geschlossen (unsignierter
  `rollback-reset.json`-Marker).
  1. **Kontogrenze erzwungen:** Metadatenverzeichnis und vertrauenswuerdige
     Dateien (`root`, `timestamp`, `snapshot`, `targets`, `rollback-reset`), die
     ein Link sind, einem anderen Konto gehoeren oder fuer Gruppe/andere
     beschreibbar sind, werden vor jedem Lesen und jeder Anfrage mit
     `INSECURE_LOCAL_STATE` abgelehnt; der Client legt Verzeichnisse mit `0700`
     an, auch unter einer gruppenbeschreibbaren umask.
  2. **Grenze fuer das eigene Konto belegt statt behauptet:** ein gefaelschter
     Marker bewirkt nachweislich nicht mehr als das Loeschen der drei
     Rollendateien (alle 18 Korpusfaelle: gleiches Ergebnis, gleiche Anfragen,
     gleicher effektiver Vertrauenszustand, Root-Floor unberuehrt). Drei gueltig
     signierte aeltere Ketten kommen bei beiden Manipulationen durch und sind als
     dokumentierte Grenze fixiert. TUF selbst schuetzt den lokalen Speicher nicht
     (Spezifikations-Issue #107); dafuer braeuchte es einen extern verankerten
     monotonen Backstop, den der Spike nicht beansprucht.
  3. **Neuer Fehler gefunden und behoben (C5):** lief ein Refresh unter einem
     bereits offenen Reset und hatte das Repository inzwischen einen neueren Root
     veroeffentlicht, ueberschrieb der Marker die Root-Version; ein Absturz vor
     dem neuen `root.json` liess den Reset verfallen, der vorgespulte
     Snapshot-Floor kehrte zurueck und jeder weitere Refresh scheiterte mit
     `SNAPSHOT_ROLLBACK` (vor dem Fix gemessen). Der Marker behaelt jetzt den
     Root, seit dem der Reset offen ist.
  4. **Selbstpruefung derselben Runde (2026-11-03):** die Kontogrenze pruefte nur
     das Blattverzeichnis; wer einen Elternordner beschreiben konnte, haette das
     Metadatenverzeichnis wegbenennen und ersetzen koennen. Jetzt gilt die Regel
     "sicheres Verzeichnis" nach SEI CERT FIO15-C fuer alle Vorfahren bis `/`
     (Besitzer Konto oder Superuser, Gruppen-/Weltschreibrecht nur mit
     Sticky-Bit), danach laeuft jedes IO ueber den geprueften kanonischen Pfad;
     Besitzerpruefung ueber die effektive uid. Neuer Absturztest C6
     (Snapshot-only-Rotation, jeder Absturzpunkt inkl. Loeschen des Markers),
     den die Cross-Family-Runde verlangt hatte. Zwei falsche Spec-Zitate gegen
     den Spezifikations-Quelltext korrigiert (§5.4.3.1 statt §5.4.3.2;
     Freeze-Pruefung Targets §5.6.5 statt §5.6.6).
  **Evidenz:** `npm test` 452 Tests, 447 pass, 0 fail, 5 skip (als root
  gemessen; unprivilegiert wird der Ende-zu-Ende-Test fuer fremden Besitz
  sichtbar uebersprungen); TUF-Teil 106/106, auch unter `umask 002`. Die 17
  Client-Mutanten stehen jetzt in `mutation-study.mjs` (verankerte Edits auf
  einer Kopie, in CI mit `--require-all`, Report `mutations.json` mit den
  Namen der fehlschlagenden Tests); lokaler Lauf: Basis 106/0, 17/17 getoetet.
  **Offen:** externer monotoner Backstop,
  Windows-ACL-Pruefung, realer Prozess-Kill/Stromausfall, unabhaengige Runde
  auf dem neuen Kopf.

- Supply-Chain / `audit:ci`-Gate wieder gruen, diesmal durch **Entfernen** statt
  Flicken der verwundbaren Dev-Tool-Ketten (Befund: `npm audit` auf `main` meldete
  19 Advisories, davon 11 high; `security-ci` waere auf jedem neuen Lauf rot und
  blockierte u. a. PR #58). Zwei Ursachen, beide im reinen Doku-Tooling:
  1. `markdownlint-cli2` -> globby -> fast-glob -> micromatch -> `braces` <= 3.0.3
     (GHSA-vfj7-8cjw-p6xm, Stack-Exhaustion-DoS). **Es gibt keine gepatchte
     `braces`-Version**; auch `markdownlint-cli2` 0.23.3 haengt weiter daran.
     Ersetzt durch die Regel-Bibliothek `markdownlint` 0.41.1 selbst plus
     eigenen Runner `scripts/markdownlint.js` (Dateisuche per Verzeichnis-Walk,
     dieselben Regeln, dieselbe Konfiguration, jetzt `.markdownlint.jsonc`).
     Ein einmaliger Vergleich gegen globby mit den alten Optionen am
     2026-10-07 ist nicht reproduzierbar (globby ist entfernt) und wird darum
     nicht als Zahl gefuehrt. Dauerhaft gebunden in
     `tests/governance/markdownlint-runner.test.js`: jede von git getrackte
     `*.md` wird gelintet (gegen `git ls-files`), Dotfiles und `node_modules`/
     `.git` in jeder Tiefe, Inline-Disable, abgeschaltete Regeln, und ein
     Regelverstoss beendet die CLI mit Exit 1. **Symbolische Links** werden
     nicht verfolgt und nicht still uebergangen, sondern brechen die Suche mit
     `SYMLINK_IN_MARKDOWN_DISCOVERY` (CLI-Exit 2) ab (Owner-Entscheid
     2026-10-10); `node_modules`/`.git` bleiben unabhaengig vom Typ
     ausgeschlossen. Das alte globby folgte Links -- das ist eine bewusste
     Abweichung, keine Paritaet.
  2. `markdown-link-check` -> proxy-agent -> pac-proxy-agent -> get-uri ->
     `basic-ftp` (GHSA-c475-qrg2-pj4r, high) sowie `ip-address`/`socks`.
     Ersetzt durch [lychee](https://github.com/lycheeverse/lychee) 0.24.2 als
     version- und SHA-256-gepinntes Release-Binary (keine npm-Abhaengigkeit).
     Der Pflicht-Check `link-check` laeuft jetzt `--offline` (nur interne Links
     und Fragmente, Ergebnis haengt nur vom Commit ab); externe Links prueft der
     neue, woechentliche und **advisory** Workflow `docs-external-links`.
     Negativkontrolle: fehlende Datei und unbekanntes Fragment werden erkannt
     -- als eigener Schritt im `link-check`-Job mit demselben Binary, derselben
     `lychee.toml` und `--offline` (`scripts/check-lychee-fragments.mjs`,
     Fixtures `tests/fixtures/lychee-fragments/`); eine Positivkontrolle
     (gueltiges Fragment) laeuft mit, ein Exit ohne Nennung des kaputten Links
     zaehlt nicht als Erkennung.
     Der SHA-256-Pin belegt nur, WELCHES Archiv lief, nicht was es enthaelt:
     `security-ci` inventarisiert das Binary darum zusaetzlich
     (`scripts/external-tool-evidence.mjs`, Manifest
     `scripts/external-tools.json`): Workflow-Pins gegen das Manifest,
     `Cargo.lock` am gepinnten Quell-Commit per SHA-256 geprueft, SPDX-2.3-
     Inventar und OSV-Abfrage je Crate, beide als Artefakt. Grenzen: die
     `Cargo.lock` ist eine Obermenge des gelinkten Binarys (alle Features,
     Targets, Dev-Abhaengigkeiten), und keine Build-Provenienz bindet das
     Binary an sie. Stand der OSV-Abfrage am 2026-10-12 (lokal): 553 Pakete,
     17 davon mit Advisories, darunter GitHub-Schwere HIGH (u. a. `aws-lc-sys`,
     `rustls-webpki`, `quinn-proto`, `hickory-*`). Die Policy steht vorerst
     auf `report` (aufzeichnen, nicht blockieren), bis der Owner zwischen
     `block` mit begruendeten Ausnahmen und reinem Bericht entscheidet.
     OSV-Identitaet: nur crates.io-Registry-Eintraege werden per Name/Version
     abgefragt, Git-Quellen per gesperrtem Commit; Workspace-/Pfad-Mitglieder
     (11 der 553) und fremde Registries stehen als `unqueried` im Bericht
     (unter `block` sperren die fremden). Paginierte Batch-Antworten laufen
     ueber `/v1/querybatch` weiter. Ein Policy-Block endet mit Exit 3 und
     geschriebenen Belegen; `security-ci` laedt sie hoch und setzt die Policy
     erst danach durch.
  Der Weg folgt der Vorgabe aus dem Cross-Family-Review R2 (2026-10-03):
  lychee statt markdown-link-check, kein `basic-ftp`-Major-Sprung per Override.
  Ergebnis: Dev-Abhaengigkeiten 154 -> 49 Pakete (Eintraege in
  `package-lock.json` `packages` ohne den Wurzel-Eintrag `""`, dieselbe Zaehlung
  wie `npm run lockfile:check`; Eltern-Commit 8bcf6ac gegen diesen Stand),
  alle `overrides` entfallen,
  `npm audit` 0 high/critical (3 low: `katex` ueber `micromark-extension-math`,
  nur fuer Mathe-Syntax in eigener Doku, ohne Fix ausser Downgrade). Die
  Check-Namen `markdown-lint (markdownlint-cli2)` und
  `link-check (markdown-link-check)` bleiben **absichtlich** unveraendert, weil
  `protect-main` sie per Name verlangt; eine Umbenennung ist ein Ruleset-Schritt
  des Owners. `zizmor` 1.26.1 (regular und auditor): 0 Befunde; beide
  Doku-Workflows haben jetzt `concurrency`-Grenzen.

- Subresource-Integrity-Zwang (`docs/security/csp-baseline.json` -> 0.4.0):
  `Integrity-Policy: blocked-destinations=(script style)` ergaenzt.
  `script-src 'self'` beantwortet, WELCHE Herkunft ein Skript liefern darf --
  nicht, OB das gelieferte Skript das ausgelieferte ist. `'self'` laesst jedes
  same-origin-Skript ohne Integritaetspruefung zu; wer eine Datei in unserer
  eigenen Herkunft ersetzen kann (schreibbarer Storage-Bucket, CDN-Pfad,
  vergiftetes Build-Artefakt), fuehrt Code aus, den alle uebrigen Kontrollen
  fuer legitim halten -- CSP ist erfuellt, Trusted Types ebenso (das fremde
  Skript fasst schlicht keinen DOM-Sink an), und `connect-src` begrenzt nur,
  WOHIN gesendet werden darf, nicht OB fremder Code laeuft. `style` ist
  mitgesperrt: ein ausgetauschtes Stylesheet ist kein Schoenheitsfehler,
  sondern ein UI-Redressing- und Exfiltrations-Primitiv. `sources` bewusst
  weggelassen (Weglassen ist als `sources=(inline)` definiert), `endpoints`
  ebenfalls -- und `Integrity-Policy-Report-Only` steht jetzt auf der
  Verbotsliste der Endantwort: die Report-Only-Fassung erzwingt nichts, erzeugt
  aber Telemetrie und liest sich im Audit als "Integritaet ist geregelt".
  Entscheid, Alternativen und Ablehnungsgruende: ADR-010.
  **Einschraenkung:** der Header ist NICHT Baseline; Browser ohne
  Unterstuetzung ignorieren ihn -- Tiefenverteidigung ueber `script-src 'self'`,
  kein Ersatz. Die ADR-004-Browsermatrix muss festhalten, wo er wirklich greift.

- CSP (`docs/security/csp-baseline.json` → 0.3.0): `trusted-types 'none'` als
  Gegenstueck zu `require-trusted-types-for 'script'` ergaenzt. Ohne sie bleibt
  die Policy-Erstellung offen — ein kompromittiertes Skript koennte per
  `trustedTypes.createPolicy()` eine eigene Pass-through-Policy anlegen und rohe
  Strings zurueck in DOM-XSS-Sinks leiten. `'none'` verbietet jede Policy-
  Erstellung (striktester Zustand, korrekter fail-closed-Default ohne Runtime-
  Code); ADR-004 lockert bei Bedarf auf eine benannte Allowlist. Exact-Contract
  in `csp.js`/`header-values.js` plus Drift- und Positiv-Test; Beleg MDN/Chrome/
  W3C. Rationale in `docs/security/CSP_AND_SECURITY_HEADERS.md`.
- Origin-Allowlist (`src/security/header-values.js`): eingebettete IPv4-Adressen
  werden jetzt auch aus Teredo- (`2001:0000::/32`, XOR-verschleierte
  Client-IPv4) und ISATAP-Literalen (`..:5efe:a.b.c.d`) dekodiert und gegen den
  Non-Public-Filter geprueft; `192.88.99.0/24` (6to4-Relay-Anycast, RFC 7526)
  ergaenzt den reservierten IPv4-Bereich. Schliesst die zuvor als "residual"
  dokumentierte Luecke, ueber die eine private/link-local IPv4 als
  Uebergangs-IPv6-Origin an der Allowlist vorbeigeschmuggelt werden konnte.
  Regressionstests in `tests/security/production-boundary.test.js`.
- Origin-Allowlist, registry-genaue Fassung (`src/security/header-values.js`):
  Reservierte IPv6-Praefixe werden jetzt als Praefix abgelehnt, wenn ihre Zeile
  in der IANA-Registry `Globally Reachable: False` traegt — `::ffff:0:0/96`
  (RFC 4291), `100::/64` (RFC 6666), `100:0:0:1::/64` (RFC 9780),
  `64:ff9b:1::/48` (RFC 8215) und `2001::/23` (RFC 2928) abzueglich seiner
  einzeln als erreichbar registrierten Unterbloecke, dazu `3fff::/20`
  (RFC 9637) und `5f00::/16` (RFC 9602). `64:ff9b:1::/48` schliesst damit den
  Rest, den reines Dekodieren nicht abdecken kann: RFC 8215 legt die IPv4 an
  einen netzspezifischen Offset.
  **Bewusst NICHT abgelehnt** (Registry sagt `Globally Reachable: True`):
  `64:ff9b::/96`, `2001::/32` (Teredo), `2001:1::1-3/128`, `2001:3::/32`,
  `2001:4:112::/48`, `2001:20::/28` (ORCHIDv2), `2001:30::/28`. Wo ein solches
  Praefix eine IPv4 einbettet, greift stattdessen die Dekodierung — die engere
  und korrekte Kontrolle.
  Achtung bei kuenftigen Aenderungen: die Registry-CSV fuehrt `Forwardable` und
  `Globally Reachable` als getrennte Spalten, die sich fuer `100::/64`,
  `2001:2::/48`, `5f00::/16` und `64:ff9b:1::/48` unterscheiden. Massgeblich ist
  `Globally Reachable` (Spaltenindex 8).
  *Verhaltensaenderung fuer Deployer:* Approved-Origins, die auf eines dieser
  Praefixe zeigen, werden ab jetzt abgelehnt. Legitime Endpunkte sind davon
  nicht betroffen; die Ablehnung ist in beide Richtungen testgedeckt
  (Ablehn- und Annahme-Faelle je an der Praefixgrenze).
- Lokale Gates unter Windows lauffaehig (`scripts/npm-invocation.js`, neu):
  `toolchain:check` und `audit:ci` starteten npm als blosses `npm`. Unter
  Windows heisst der Einstiegspunkt `npm.cmd`, und seit der Haertung zu
  CVE-2024-27980 verweigert Node den Start von `.cmd`/`.bat` ohne `shell: true`.
  Damit liefen **zwei der fuenf lokalen Gates auf dem Entwicklungsrechner
  ueberhaupt nicht** — die Aussage `audit:ci 0/0` war nur in der CI pruefbar,
  was die LOCAL-FIRST-Annahme aushebelt. Der neue Helfer startet npms eigenen
  JS-Einstiegspunkt mit dem laufenden Node-Binary, statt eine Shell zu oeffnen;
  `verify-local.js` nutzt ihn ebenfalls und verliert seinen `shell: true`-Zweig.
- Supply-Chain / `audit:ci`-Gate: vier Advisories im Markdown-Dev-Tooling
  geschlossen (0 high/critical). `markdownlint-cli2` auf `0.23.2` angehoben
  (gepatchtes `js-yaml` 5.2.2 gegen die YAML-DoS-CVEs) und `overrides` fuer
  `ip-address@10.4.0` (u. a. GHSA-22jq-vg5j-6vgg — IPv4-mapped/NAT64-SSRF-
  Fehlklassifikation), `undici@7.29.0` und `xmlbuilder2 > js-yaml@4.3.1`
  ergaenzt. `package-lock.json` deterministisch regeneriert und registry-agnostisch
  gehalten (nur `integrity`, keine `resolved`-URLs); `npm ci`, `lockfile:check`
  und `docs:lint` weiterhin gruen.

<!-- Leere Sektionen weglassen. Verfuegbar: Added, Changed, Deprecated, Removed, Fixed, Security. -->
