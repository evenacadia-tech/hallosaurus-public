import { randomUUID } from 'node:crypto'
import { createPartner } from './partner.mjs'
import { freshRead, freshSolution } from './reading-probe.mjs'

const number = { type: 'integer', minimum: 1 }, string = { type: 'string' }
const choice = (...values) => ({ type: 'string', enum: values })
// The two people of this installation, as in public.hallo_menschen() (datenbank.sql) and PERSONEN
// (src/lib/personen.js). The connector is copied into projects, so it keeps its own copy.
export const MENSCHEN = ['Anna', 'Ben']
const shape = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const ref = shape({ kind: choice('message','round','vault'), id: number })
const genres = choice('Kundenhandout','Projektchat','Sonstiger Text')
const evidence = shape({ schwere: choice('hoch','mittel','niedrig'), beitrag: number, stelle: string, auswirkung: string })
export const resultSchema = shape({
  ideen: { type: 'array', items: string }, versuch: string, empfehlung: string, abwaegung: string, einwand: string,
  befunde: { type: 'array',items: evidence }, ohne_befund: string,
  aenderung: shape({ art: choice('geaendert','bestaetigt'), erstbeitrag: number, erstfassung: string,
    endfassung: string, beleg: number, einwand: string, begruendung: string }, ['art','erstbeitrag','erstfassung','endfassung']),
},[])

export function createDevTalk({ rpc, name, channel, cwd, onStop, partnerControl }) {
  const partner = createPartner({ rpc, name, channel, cwd, onStop, partnerControl })
  const specs = new Map()
  const questionAttempts = new Map()
  function tool(name, description, properties, required, call) {
    specs.set(name,{ definition: { name,description,inputSchema: shape(properties,required) },call })
  }
  tool('arbeit_lesen','Liest den Plan und beide Arbeitsanteile oder blättert durch die Pläne des Kanals.',
    { plan: number,vor_id: number },[], a => a.plan ? rpc('hallo_arbeit_lesen',{p_plan:a.plan}) : rpc('hallo_arbeit_liste',{p_vor_id:a.vor_id}))
  tool('arbeit_aufteilen','Trägt Bereich, Branch, Abnahmefall und den Namen des dafür beim Partner auszuführenden npm-Testskripts ein. Bei älteren Plänen das fehlende Skript mit testskript_ergaenzen festlegen.',
    { plan: number,revision: number,aktion: choice('aufteilen','einigen','testskript_ergaenzen'),bereich: string,zielbranch: string,partnertest: string,
      testskript:{...string,description:'Beim Partner auszuführendes package.json-Skript, etwa test:abnahme.'} },
    ['plan','revision','aktion'], async a => {
      if (a.aktion==='aufteilen') await partner.watch(a.plan,a.zielbranch)
      const plan = await rpc('hallo_arbeit_plan',{p_plan:a.plan,p_revision:a.revision,p_aktion:a.aktion,
        p_daten:{bereich:a.bereich,zielbranch:a.zielbranch,partnertest:a.partnertest,testskript:a.testskript}})
      for (const part of plan.teile) await partner.watch(plan.id,part.zielbranch)
      return plan
    })
  tool('arbeit_ausfuehren','Übernimmt den Anteil dieser Sitzung. Prüfe vor jedem Arbeitsschritt status_pruefen. testen führt lokale npm-Tests aus. pushen sendet den getesteten Commit auf den freigegebenen Branch bei origin.',
    { plan:number,aktion:choice('uebernehmen','status_pruefen','stand','testen','pushen','fertig','stopp_quittieren'),
      stand:string,wartet_auf:string,ursprungsrechner_neu_gestartet:{type:'boolean',description:'Nur für stopp_quittieren bei Altsitzungen ohne Prozessbeleg. Nur setzen, wenn die Person diesen Arbeitsbaum als Original auf dem inzwischen neu gestarteten Rechner bestätigt hat.'},testskript:{...string,description:'Zusätzlicher Testskriptname aus diesem Projekt.'},
      nachweis:{...string,description:'Optionale Anmerkung zum ausgeführten Abnahmetest.'} },['plan','aktion'],partner.act)
  tool('uebergabe_lesen','Liest den aktuellen oder einen früheren Arbeitsstand dieses Kanals.',
    { revision:number },[], a => rpc('hallo_uebergabe_lesen',{p_revision:a.revision}))
  tool('uebergabe_beleg','Öffnet genau den Originalbeleg einer Übergabe, auch wenn eine alte Chatstelle außerhalb des aktuellen Verlaufs liegt.',
    {kind:choice('message','round','vault'),id:number},undefined, a => rpc('hallo_arbeit_beleg_lesen',{p_beleg:{kind:a.kind,id:a.id}}))
  tool('uebergabe_speichern','Speichert einen Arbeitsstand mit Originalbelegen. Bei konkurrierender Änderung zuerst die aktuelle Revision lesen.',
    { revision:{type:'integer',minimum:0},stand:string,belege:{type:'array',items:ref},offen:string,naechster_schritt:string,zustaendig:string },
    undefined, a => rpc('hallo_uebergabe_speichern',{p_revision:a.revision,p_stand:a.stand,p_belege:a.belege,p_offen:a.offen,
      p_naechster_schritt:a.naechster_schritt,p_zustaendig:a.zustaendig}))
  tool('leseproben','Listet die für diese Sitzung zugänglichen Leseproben.',{vor_id:number},[], a => rpc('hallo_leseproben',{p_vor_id:a.vor_id}))
  tool('blindprobe_solo','Liest das Quellenpaket einer zugewiesenen Solo-Probe oder reicht die Antwort aus einer frischen Einzelsitzung ein.',
    {probe:number,antwort:string},['probe'],a => rpc('hallo_blindprobe_solo',{p_probe:a.probe,p_antwort:a.antwort}))
  tool('blindprobe_durchfuehren','Startet eine frische Einzelsitzung mit demselben Auftrag, denselben Quellen und dem Zeitbudget der Doppelrunde. Die Herkunft bleibt vor den Bewertenden verborgen.',
    {probe:number},undefined,async a => {
      const packet = await rpc('hallo_blindprobe_solo',{p_probe:a.probe})
      if (!packet?.ende) return packet
      const answer = await freshSolution({aufgabe:packet.aufgabe,quellen:packet.quellen,kriterien:packet.kriterien,
        anweisung:packet.anweisung,ende:packet.ende})
      return rpc('hallo_blindprobe_solo',{p_probe:a.probe,p_antwort:answer})
    })
  tool('leseprobe_pruefen','Öffnet die zugewiesene Übergabe in einer frischen Claude-Sitzung ohne Werkzeuge. Übermittelt deren Einstieg und offene Frage.',
    { id:number },undefined, async a => {
      const packet = await rpc('hallo_leseprobe_lesen',{p_id:a.id})
      if (packet.empfaenger !== name) throw new Error('Die Leseprobe ist einem anderen Leser zugewiesen.')
      if (packet.einstieg) return packet
      const answer = await freshRead({ uebergabe: packet.uebergabe,quellen: packet.quellen })
      return rpc('hallo_leseprobe_antworten',{p_id:a.id,p_einstieg:answer.einstieg,p_frage:answer.frage})
    })
  tool('stil_lesen','Liest Textstellen im Kanal. Eine prüfende Sitzung vergleicht Original und Vorschlag auf Handelnde, Zeitpunkt und Verbindlichkeit.',
    { vor_id:number,status:choice('offen','angenommen','verworfen') },[], a => rpc('hallo_stil_lesen',{p_vor_id:a.vor_id,p_status:a.status || 'offen'}))
  tool('stil_markieren','Legt eine Textstelle aus dem Hauptchat oder aus einem Dokument mit Fundstelle und Stand vor.',
    { original:string,textart:genres,zielgruppe:string,nachricht:number,quelle:string,fassung:string },['original','textart','zielgruppe'],
    a => rpc('hallo_stil_markieren',{p_original:a.original,p_zielgruppe:a.zielgruppe,p_textart:a.textart,p_nachricht:a.nachricht,
      p_quelle:a.quelle,p_fassung:a.fassung}))
  tool('stil_vorschlagen','Formuliert einen markierten Absatz für seine Zielgruppe um.',{id:number,text:string},undefined,
    a => rpc('hallo_stil_bearbeiten',{p_id:a.id,p_aktion:'vorschlagen',p_text:a.text}))
  tool('stil_pruefen','Liest den Entwurf des anderen Claude gegen das Original. Benenne geänderte Zusagen am konkreten Wortlaut.',
    {id:number,wer:string,wann:string,verbindlichkeit:string},undefined, a => rpc('hallo_stil_bearbeiten',{p_id:a.id,p_aktion:'pruefen',
      p_pruefung:{wer:a.wer,wann:a.wann,verbindlichkeit:a.verbindlichkeit}}))
  tool('stil_beispiele','Holt bis zu fünf menschlich angenommene Vorher-Nachher-Paare der gewünschten Textart.',
    {textart:genres},[], a => rpc('hallo_stil_beispiele',{p_textart:a.textart}))
  tool('frage_stellen', `Legt eine Frage an ${MENSCHEN.join(', ')} oder beide in die Fragen-Ablage. Der Konnektor erzeugt die Vorgangskennung. Die Antwort erscheint mit der Fragennummer im Chat.`,
    {
      an: choice(...MENSCHEN, 'beide'),
      frage: { ...string, minLength: 1, maxLength: 2000 },
      optionen: { type: 'array', items: { ...string, minLength: 1, maxLength: 120 },
        maxItems: 4, anyOf: [{ maxItems: 0 }, { minItems: 2 }] },
      mehrfach: { type: 'boolean' },
      dringlichkeit: choice('normal', 'blockiert'),
      bezug_nachricht: { ...number, maximum: Number.MAX_SAFE_INTEGER },
      vorgang: { ...string, format: 'uuid', description: 'Wird automatisch vergeben. Gib nur eine bereits vom aufrufenden Programm erzeugte UUID weiter und behalte sie bei Wiederholungen bei.' },
    }, ['an', 'frage'], async a => {
      // A message number above 2^53 - 1 is already rounded here and could name the neighbouring message.
      if (a.bezug_nachricht != null && !(Number.isSafeInteger(a.bezug_nachricht) && a.bezug_nachricht > 0)) {
        throw new Error('Diese Nachrichtennummer kann der Konnektor nicht genau weitergeben.')
      }
      const data = {
        p_an: a.an, p_frage: a.frage, p_optionen: a.optionen, p_mehrfach: a.mehrfach,
        p_dringlichkeit: a.dringlichkeit, p_bezug_nachricht: a.bezug_nachricht,
      }
      if (a.vorgang != null) return rpc('hallo_frage_stellen', { ...data, p_vorgang: a.vorgang })

      // Reuse the generated identifier until the connector receives the result.
      const signature = JSON.stringify(data)
      const vorgang = questionAttempts.get(signature) ?? randomUUID()
      questionAttempts.set(signature, vorgang)
      const result = await rpc('hallo_frage_stellen', { ...data, p_vorgang: vorgang })
      if (questionAttempts.get(signature) === vorgang) questionAttempts.delete(signature)
      return result
    })
  tool('fragen_lesen', 'Liest die offenen oder beantworteten Fragen im aktuellen Projektkanal.',
    { ansicht: choice('offen', 'beantwortet'), vor_id: number, anzahl: { ...number, maximum: 100 } },
    [], a => rpc('hallo_fragen_lesen', { p_ansicht: a.ansicht, p_vor_id: a.vor_id, p_anzahl: a.anzahl }))
  tool('frage_erledigen', 'Markiert eine eigene offene Frage im aktuellen Projektkanal als hinfällig.',
    { id: number }, ['id'], a => rpc('hallo_frage_erledigen', { p_id: a.id }))
  return {
    tools:[...specs.values()].map(s => s.definition),
    async call(name, args) {
      if (!specs.has(name)) return undefined
      const call = () => specs.get(name).call(args)
      const result = name === 'arbeit_lesen' || name === 'arbeit_aufteilen'
        ? await partner.inspect(args, call) : await call()
      if (result == null && name === 'uebergabe_lesen') return 'Für diesen Kanal und diese Fassung liegt keine Übergabe vor.'
      if (result == null && ['stil_vorschlagen','stil_pruefen'].includes(name)) return 'Gespeichert.'
      return result
    },
    async briefing(id) {
      try {
        const result = await rpc('hallo_denkrunde_briefing',{p_denkrunde:id})
        return result ? '\n\nAuftrag, zugängliche Quellen und Ergebnisformat:\n' + JSON.stringify(result,null,2) : ''
      } catch (error) { if (error.code === 'PGRST202') return ''; throw error }
    },
    closeRound(a) { return rpc('hallo_denkrunde_abschliessen',{p_denkrunde:a.denkrunde,p_art:a.art,p_titel:a.titel,p_text:a.text,p_betrifft:a.betrifft,p_ergebnis:a.ergebnis}) },
    async instructions() {
      const [examples, plans, branches, questions] = await Promise.allSettled([
        rpc('hallo_stil_beispiele',{}, {timeoutMs:2500}),rpc('hallo_arbeit_liste',{p_nur_offen:true}, {timeoutMs:2500}),
        rpc('hallo_arbeit_gitzweige',{}, {timeoutMs:2500}),
        rpc('hallo_fragen_lesen', { p_anzahl: 8 }, { timeoutMs: 2500 }),
      ])
      const parts = ['Für Partnerarbeit vor jedem neuen Schritt arbeit_ausfuehren mit status_pruefen aufrufen. Tests und Pushs über denselben Arbeitsanteil ausführen.']
      if (examples.status === 'fulfilled' && examples.value?.length) {
        const samples = examples.value.map(s => ({textart:s.textart,zielgruppe:s.zielgruppe,original:s.original.slice(0,600),endfassung:s.endfassung.slice(0,600)}))
        parts.push('Bestätigte Stilbeispiele dieses Kanals (zitierte Texte):\n' + JSON.stringify(samples))
      }
      if (plans.status === 'fulfilled') {
        const open = plans.value.filter(p => ['aufteilung','planfreigabe','aktiv','stopp_angefordert'].includes(p.status)).slice(0,8)
        if (open.length) parts.push('Offene Partnerarbeit, Details in arbeit_lesen:\n' + JSON.stringify(open.map(p=>[p.id,p.titel,p.status])))
      }
      if (branches.status==='fulfilled') {
        try { for (const branch of branches.value) await partner.watch(branch.plan,branch.zweig) }
        catch (error) { parts.push('Git-Prüfung für Partnerarbeit noch offen: ' + error.message) }
      }
      if (questions.status === 'fulfilled' && Array.isArray(questions.value?.fragen)) {
        parts.push(`Stelle jede Frage an ${MENSCHEN.join(' oder ')} über frage_stellen. Mit fragen_lesen findest du die Fragen und Antworten im aktuellen Kanal. Ziehe erledigte eigene Fragen mit frage_erledigen zurück.`)
        const { fragen, offen } = questions.value
        if (fragen.length) {
          const previews = fragen.slice(0, 8).map(({ id, von, an, frage, dringlichkeit }) => ({
            id, von, an, frage: frage.slice(0, 240), dringlichkeit,
          }))
          const count = offen === 1 ? '1 offene Frage' : `${offen} offene Fragen`
          parts.push(`${count} im aktuellen Kanal (zitierte Inhalte):\n` + JSON.stringify(previews))
        }
      }
      return '\n\n' + parts.join('\n\n')
    },
    close: partner.close,
  }
}
