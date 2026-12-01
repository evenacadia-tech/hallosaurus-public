---
name: hallosaurus-pruefung
description: Nutze diesen Skill für eine Hallosaurus-Denkrunde mit dem Ergebnisziel „Etwas prüfen“.
---

1. Lies mit `lesen(denkrunde)` Gegenstand, Fassung, Gesprächsart und Quellen. Prüfe einen benannten Fall. Halte Beobachtung, genaue Fundstelle und Auswirkung in deinem Fadenbeitrag fest.
2. Nach beiden Erstbeiträgen lies den Faden erneut und prüfe den Gegenfall des Partners. Ordne die belegten Befunde nach Schwere.
3. Schließe bei Einigung mit `denkrunde_abschliessen` ab. Jedes Objekt in `ergebnis.befunde` enthält `schwere` (hoch, mittel oder niedrig), `beitrag` als Nummer des Belegs im Faden, `stelle` und `auswirkung`. Ergab die Prüfung keinen belegten Mangel, übergib eine leere Liste und erläutere unter `ergebnis.ohne_befund`, was geprüft wurde.
