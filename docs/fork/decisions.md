# Architekturentscheidungen: Project Coordination

Der Coordinator ist ein normaler T3-Thread mit zusätzlichen Tools. Alles Neue liegt in
`packages/coordination` (reine Domänenlogik) und `apps/server/src/coordination/` (Dienste,
Speicher, Tools). Stand der Vorschläge: 28.12.2026.

## ADR-001: Eigenes Modul, wenige Berührungspunkte

Status: Vorgeschlagen

Entscheidung: Kernänderungen beschränken sich auf Tool-Registrierung, eine Coordinator-Berechtigung in McpSessionRegistry, die herausgelöste Worker-Vorbereitung aus OrchestratorMcpService, Server-Layer, RPC-Verträge, Einstellungen, Übersetzungen und einen UI-Einstieg. Upstream wird wöchentlich gemergt.

Folge: Die Konfliktstellen sind bekannt und klein. Upstreams Regel „alle Clients in einem PR“ übernehmen wir nicht: Das MVP ist nur Web und Desktop. Diese Abweichung steht in der AGENTS.md des Forks.

## ADR-002: PR #65060 nicht als Basis übernehmen

Status: Akzeptiert

Entscheidung: Ideen und einzelne Bausteine übernehmen (MIT, mit Herkunftsangabe), etwa das begrenzte Gedächtnis und die Worker-Übersicht. Nicht den ganzen Branch mergen.

Gründe: Konflikte, große Kerneingriffe, kollidierende Migrationen. Aufgabenmodell und Cloud fehlen.

Preis: Session-Rollover gibt es im MVP nicht.

## ADR-003: Eigene Tabellen und eigene Migrationsfolge

Status: Vorgeschlagen

Entscheidung: Tabellen coord_* in statev2.sqlite mit eigener Migrationstabelle. Nichts in Upstreams Migrations.ts, keine neuen Event-Typen im Orchestrator-Log.

Gründe: Upstream vergibt fortlaufende Nummern. Das Event-Log muss beim Start dekodierbar bleiben.

## ADR-004: Coordinator ist ein Thread mit Rolle

Status: Vorgeschlagen

Entscheidung: Höchstens ein aktiver Coordinator je Projekt, Anbieter und Modell frei wählbar. Die Coordinator-Tools sind nur für diesen Thread sichtbar. Jede Weck-Nachricht enthält eine kurze Board-Zusammenfassung, damit er auch nach Kontext-Kompaktierung weiterarbeiten kann.

Folge: Keine Änderung an Provider-Adaptern.

## ADR-005: Lokale und Remote-Worker über die vorhandene Delegation

Status: Vorgeschlagen

Entscheidung: Vor jedem Start schreibt der Server einen Versuch (coord_task_attempt, eindeutig je Aufgabe und Nummer). Daraus entsteht die Command-ID command:coord:{taskId}:{attempt}. Der Server sendet delegated_task.request selbst und bereitet den Worktree vor. clientRequestId reicht nicht, weil T3 ihn an die MCP-Session bindet, die nach einem Neustart neu ist.

Regeln: Jeder Worker bekommt einen eigenen Worktree. Der Server prüft Abhängigkeiten, Parallelität (Standard 3) und die je Aufgabe angegebenen Dateipfade. delegate_task ist für den Coordinator-Thread gesperrt, ebenso das Anlegen neuer Threads.

Betrieb: Der Berechtigungsmodus der Worker wird beim Start festgelegt. Wartet ein Worker auf eine Freigabe, zeigt das Board das an, denn T3 weckt den Parent dabei nicht. Stop im Coordinator-Chat beendet heute alle delegierten Worker; das Board führt sie dann als abgebrochen. Zeitlimits und Usage-Limits, auch beim Coordinator selbst, sind eigene Zustände.

## ADR-006: Aufgabenmodell mit harten Regeln

Status: Vorgeschlagen

Entscheidung: Zustände Backlog, Bereit, Blockiert, Läuft, Review, Abgeschlossen, dazu Fehlgeschlagen und Abgebrochen. Abhängigkeiten als zyklenfreier Graph, Deduplizierung über einen Schlüssel je Aufgabe, höchstens zwei Review-Runden; nach der zweiten Ablehnung entscheidet der Maintainer. Nicht blockierende Findings werden Backlog-Aufgaben. Bereit und Blockiert werden aus Abhängigkeiten und offenen Fragen berechnet, nicht gespeichert.

Folge: Die Regeln gelten auch, wenn das Modell sie vergisst.

## ADR-007: Typisiertes Projektgedächtnis

Status: Vorgeschlagen

Entscheidung: Einträge mit Typ (Ziel, Anforderung, Entscheidung, Erkenntnis, offene Frage, Ergebnis, Link), Version und Herkunft in SQLite, als Markdown exportierbar. Worker bekommen beim Start ein begrenztes Briefing (8 KB) und keinen Schreibzugriff; der Coordinator übernimmt ihre Ergebnisse.

Alternative: Markdown-Dateien wie in #65060. Von Hand editierbar, aber schwerer gezielt zu filtern.

## ADR-008: Cloud als Execution Provider, nicht als Provider-Adapter

Status: Vorgeschlagen

Entscheidung: Eigene Schnittstelle start, send, cancel, observe. Jede Fähigkeit meldet voll, eingeschränkt oder nicht verfügbar, und die Oberfläche zeigt das an. Der CLI-Prozess läuft losgelöst vom Server und schreibt seine Ausgabe in eine Datei, die nach einem Neustart weitergelesen wird.

Grund: T3s Wiederanlauf würde einem unterbrochenen Adapter-Turn „mach weiter“ schicken. Bei einer Cloud-Session, die noch läuft, riskiert das doppelte Arbeit.

Folge: Cloud-Worker erscheinen auf dem Board mit Link zum Anbieter, nicht als normale Threads. Ob der losgelöste Prozess unter Desktop und Windows überlebt und sauber abbrechbar ist, muss der Spike zeigen.

## ADR-009: Kein automatischer zweiter Cloud-Start

Status: Vorgeschlagen

Entscheidung: Vor jedem Start wird die Absicht mit einer Job-Marke gespeichert. Die Marke steht im Prompt und soll im Branchnamen und PR erscheinen. Ist nach einem Neustart keine externe ID bekannt, geht der Job in „Abgleich nötig“ und wartet auf den Maintainer.

Startpunkt: Cloud nur für Aufgaben, deren Basis gepusht ist. Die Basis-SHA steht im Prompt und wird am Ergebnis geprüft.

Ergebniserkennung: Branch und Pull Request über GitHub, mit Zeitlimit. Das hängt davon ab, dass die Cloud pusht und das Modell die Marke befolgt. Beides ist unbelegt.

## ADR-010: Codex Cloud zuerst, Claude Cloud danach

Status: Vorgeschlagen

Entscheidung (vorbehaltlich Spike P0b): Codex über codex exec --cloud --json (ab 0.175.0). Claude folgt nach dem MVP, dann wird die Routine-API gegen claude --cloud im Pseudo-Terminal abgewogen. Letzteres braucht keine Einrichtung und nutzt den aktuellen Branch, ist aber bruchanfällig.

Einschränkungen: Claude-Sessions lassen sich nicht aus T3 abbrechen. Scheitert der Spike an Push oder Ergebnisweg, wird diese Reihenfolge neu entschieden.

## ADR-011: Nur offizielle Schnittstellen, Tests nur simuliert

Status: Vorgeschlagen

Entscheidung: Keine Zugangsdaten auslesen. Routine-Tokens liegen im Secret Store von T3. Tests nutzen nachgebaute CLI-Programme und einen Fake-HTTP-Server. Echte Cloud-Läufe nur nach Freigabe durch den Maintainer.

## ADR-012: Copilot nach dem MVP

Status: Vorgeschlagen

Entscheidung: Zum Start nur Claude und Codex. Lokale Copilot-Worker sind über den vorhandenen Adapter später leicht zu aktivieren; die Cloud-Anbindung bleibt ein eigenes Paket.

## ADR-013: Ergebnisse abnehmen und zusammenführen

Status: Vorgeschlagen

Entscheidung: Ein Worker liefert Branch und Commit. Der Coordinator oder ein Reviewer-Worker prüft, höchstens zwei Runden. Gemergt wird in einen Integrationsbranch des Projektziels, und erst nach Freigabe durch den Maintainer. Bei Konflikten entsteht eine neue Aufgabe.

Folge: Abhängige Aufgaben starten vom Integrationsbranch. Für Cloud-Aufgaben muss er gepusht sein.
