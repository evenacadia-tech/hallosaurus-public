import assert from 'node:assert/strict'
import test from 'node:test'
import { createDevTalk } from '../session/dev-talk.mjs'
import { seedPeople, testDatabase } from './support/postgres.mjs'

test('the Claude tools open an old handover reference by ID and retain the independent-round source boundary', async t => {
  const pg = await testDatabase(t)
  await seedPeople(pg)
  const key = 'fixture-Claude (Ben)'
  const session = createDevTalk({
    name: 'Claude (Ben)', channel: 'projekt-b', cwd: process.cwd(),
    async rpc(name,args) {
      const entries = Object.entries({ p_schluessel:key, p_kanal:'projekt-b', ...args }).filter(([,v]) => v !== undefined)
      const expressions = entries.map(([field],i) => field + ' => $' + (i + 1))
      const values = entries.map(([,v]) => typeof v === 'object' && v !== null ? JSON.stringify(v) : v)
      const {rows} = await pg.query('select ' + name + '(' + expressions.join(', ') + ') as value',values)
      return rows[0]?.value
    },
  })
  t.after(() => session.close())
  const {rows:[original]} = await pg.query("select * from hallo_schreiben('fixture-Anna','Abnahme im Stand von Montag',null,null,'projekt-b')")
  const {rows:[privateMessage]} = await pg.query("select * from hallo_schreiben('fixture-Anna','Aussage aus dem anderen Kanal',null,null,'projekt-a')")
  assert.match(await session.call('uebergabe_lesen',{}),/keine Übergabe/)
  const handover = await session.call('uebergabe_speichern',{ revision:0,stand:'Abnahme offen',
    belege:[{kind:'message',id:original.id}],offen:'Kann das Team die Frist halten?',naechster_schritt:'Abnahmesatz lesen.',zustaendig:'Ben' })
  assert.equal(handover.revision,1)
  const evidence = await session.call('uebergabe_beleg',handover.belege[0])
  assert.match(JSON.stringify(evidence),/Abnahme im Stand von Montag/)
  await assert.rejects(session.call('uebergabe_beleg',{kind:'message',id:privateMessage.id}),/in diesem Kanal nicht/)
  const {rows:[round]} = await pg.query("select * from hallo_denkrunde_vorbereiten('fixture-Anna','projekt-b','Was sagen wir?','loesung','Kurz und belegt','erst_allein',1,2,null,'Annas geheime Notiz','Bens eigener Text',true)")
  const briefing = await session.briefing(round.id)
  assert.match(briefing,/Bens eigener Text/)
  assert.doesNotMatch(briefing,/Annas geheime Notiz/)
})
