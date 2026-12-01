// Read models for the display review. Both scenarios use the real app and its normal
// navigation. Only the native bridge, the database and the attachment store are replaced.
const created = '2026-11-26T09:12:00+01:00'
const entry = {
  id: 12, kanal: 'projekt-b', art: 'entscheidung', status: 'offen', betrifft: ['Anna', 'Ben'],
  zustimmungen: [], titel: 'Beide Displaymodi zeigen', text: 'Wir zeigen den gleichen Chat einmal hell und einmal dunkel.',
  verfasser: 'Ben', created_at: created,
}
const examples = {
  hallo_denkrunden: [{
    id: 7, kanal: 'projekt-b', aufgabe: 'Womit beginnen wir die Vorführung?', gestellt_von: 'Anna',
    modus: 'erst_allein', status: 'laeuft', runden: 1, min_runden: 1, max_runden: 2, wartet_auf: ['Claude (Ben)'],
  }],
  hallo_denkrunde_briefing: {
    ziel: 'ideen', skill: 'hallosaurus-ideen', anweisung: 'Schlagt einen Einstieg in die Vorführung vor.', quellen: [],
  },
  hallo_tresor_lesen: [entry, { ...entry, id: 11, status: 'angenommen', titel: 'Wir beginnen mit dem Projekt-B-Chat.', zustimmungen: ['Anna', 'Ben'] }],
  hallo_stil_lesen: [{
    id: 5, status: 'offen', quelle: 'Einstieg in die Vorführung', fassung: '1', phase: 'entwurf',
    original: 'Wir schauen gemeinsam auf den ersten Entwurf.', textart: 'Moderation', zielgruppe: 'Kolleginnen und Kollegen',
  }],
  hallo_arbeit_liste: [{ id: 4, titel: 'Vorführung vorbereiten', status: 'aktiv' }],
  hallo_uebergabe_lesen: { revision: 1, autor: 'Ben', erstellt_am: created, stand: 'Die ersten Bilder liegen bereit.',
    offen: 'Welches Beispiel zeigen wir zuerst?', naechster_schritt: 'Beispiel im Chat auswählen.', zustaendig: 'Anna', belege: [] },
  hallo_werkzeug_liste: [{
    id: 1, request_id: 'probe-12', tool_name: 'Read', agent_name: 'Claude (Anna)', session_label: 'Projekt-B',
    expires_at: '2026-11-26T09:30:00+01:00', description: 'Vorführplan lesen', input_preview: 'docs/vorfuehrplan.md', state: 'open',
  }],
}

export async function installData(page, populated) {
  const messages = populated ? [
    ['Ben', 'Welche Ansicht zeigen wir zuerst?'],
    ['Anna', 'Den Projekt-B-Chat. Danach wechseln wir ins Terminal.'],
    ['Claude (Anna)', 'Ich lege die beiden Ansichten für die Vorführung bereit.'],
  ].map(([user_name, message], index) => ({
    id: index + 1, kanal: 'projekt-b', user_name, art: user_name.startsWith('Claude') ? 'claude' : 'mensch',
    message, created_at: '2026-11-26T09:' + (10 + index) + ':00+01:00',
  })) : []
  await page.routeWebSocket(/\/realtime\//, () => {})
  let attachment
  await page.route(/\/storage\/v1\/object\//, async route => {
    const request = route.request()
    if (request.method() === 'GET') {
      return route.fulfill({ body: attachment, contentType: 'image/png' })
    }
    const form = await new Response(request.postDataBuffer(), { headers: request.headers() }).formData()
    const file = [...form.values()].find(value => typeof value !== 'string')
    attachment = Buffer.from(await file.arrayBuffer())
    return route.fulfill({ json: { Key: 'hallosaurus/Anna/Status.png' } })
  })
  await page.route(/\/rest\/v1\//, async route => {
    const req = route.request()
    const method = new URL(req.url()).pathname.split('/').at(-1)
    const args = req.postDataJSON() || {}
    let data = []
    if (method === 'hallo_wer') data = [{ name: 'Anna', art: 'mensch' }]
    if (method === 'app_config' || method === 'hallo_uebergabe_lesen') data = null
    if (method === 'hallo_stil_offen') data = populated && args.p_kanal === 'projekt-b' ? 1 : 0
    if (method === 'hallo_stil_vergleichsbilanz') data = { anzahl: 0 }
    if (populated && args.p_kanal === 'projekt-b' && Object.hasOwn(examples, method)) data = examples[method]
    if (method === 'hallo_lesen' && args.p_kanal === 'projekt-b') data = messages.filter(row => row.id > args.p_nach_id)
    if (method === 'hallo_schreiben' && args.p_anhang_url) {
      messages.push({ id: messages.length + 1, kanal: args.p_kanal, user_name: 'Anna', art: 'mensch',
        message: args.p_text, attachment_url: args.p_anhang_url, attachment_type: args.p_anhang_typ, created_at: created })
    }
    await route.fulfill({ json: data })
  })
}
