// The device's sign-in (`authorize`, index.js) as something the Codex start can wait for: codex.rs
// starts Codex only for a signed-in person, and the probe may still be retrying its sign-in when
// someone clicks "Holen" early. The start waits for it up to a deadline; after that
// it goes ahead and codex.rs names the missing sign-in.
export function anmeldung() {
  let fertig
  const angemeldet = new Promise(resolve => { fertig = resolve })
  return {
    melden: () => fertig(),
    abwarten(frist) {
      let uhr
      const ablauf = new Promise(resolve => { uhr = setTimeout(() => resolve(false), frist) })
      return Promise.race([angemeldet.then(() => true), ablauf]).finally(() => clearTimeout(uhr))
    },
  }
}

// The one sign-in of this window.
export const geraetAnmeldung = anmeldung()
