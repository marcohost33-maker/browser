# NR: Dependabot war eingerichtet und lief nie

- **Datum:** 2026-12-28
- **Ort:** `.github/dependabot.yml`

## Was scheiterte

Die Datei kam am 2026-07-14 mit #17. Seither gab es keinen einzigen Pull Request von
Dependabot, auch nicht fuer npm. Der Abschnitt `github-actions` nannte
`semver-major-days`, `semver-minor-days` und `semver-patch-days`; dieses Oekosystem kennt
nur `default-days`. GitHub verwirft dann die **ganze** Datei.

## Root-Cause

Das einzige Zeichen war ein roter Check am Commit auf `main`, nachdem der Pull Request
schon gemergt war. Danach blieb es still. Ausbleibende Vorschlaege sahen aus wie "alles
aktuell".

## Behebung

- Angaben entfernt, alle Actions in einer Gruppe.
- `tests/governance/update-config.test.js` prueft vor dem Merge, dass jedes Oekosystem nur
  Angaben enthaelt, die es dort gibt, und dass npm und die Actions beide erfasst sind.

## Lehre

Ein Dienst, der nur etwas sagt, wenn er etwas findet, braucht einen Beleg, dass er laeuft.
Nach dem Einrichten gehoert der erste echte Lauf angesehen.
