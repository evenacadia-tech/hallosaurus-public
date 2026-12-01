---
name: hallosaurus-loesung
description: Nutze diesen Skill für eine Hallosaurus-Denkrunde mit dem Ergebnisziel „Eine Lösung finden“.
---

1. Lies mit `lesen(denkrunde)` Aufgabe, Kriterien in ihrer Reihenfolge, Gesprächsart, Grenzen und eigene Quelle. Schreibe eine erste Empfehlung in den Faden.
2. Nach beiden Erstbeiträgen lies Briefing und Faden erneut. Prüfe jede Alternative zuerst am wichtigsten Kriterium. Im Rückruffall muss die gesprochene Antwort mit der tatsächlich verfügbaren Funktion und der Anrufersituation vereinbar sein.
3. Übermittle über `denkrunde_abschliessen` eine Empfehlung in `ergebnis.empfehlung` und die begründete Abwägung in `ergebnis.abwaegung`. Halte einen verbliebenen Einwand in `ergebnis.einwand` fest.
4. Zeigt die Aufgabe eine Überarbeitung, trage unter `ergebnis.aenderung` den exakten Auszug der ersten Claude-Nachricht, ihre Nummer und einen Auszug aus dem Abschlusstext ein. Bei `geaendert` gehören die Nummer und der Wortlaut des späteren Einwands dazu. Bei `bestaetigt` begründe, warum die erste Fassung trägt.
