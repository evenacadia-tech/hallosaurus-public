// Markup of the style editor, shared by the standalone page (editor.html) and the editor inside
// the display (index.html, #editor-view). Static and trusted: nothing is interpolated.
export const editorMarkup = `
<!-- The sample uses the live message colours, typography and radius. -->
<div id="ed-preview" aria-label="Chatvorschau">
  <div class="editor-sample"><strong>Name · Vorschau</strong><span>Die Bilder liegen bereit.</span></div>
</div>

<div id="ed-scroll">
<!-- Presets -->
<div id="ed-presets-bar"></div>

<!-- Mood -->
<div id="ed-mood">
  <div class="sect-label">Stimmung</div>
  <div class="mood-slider" data-mood="darkness">
    <div class="mood-header">
      <span class="mood-label">Dunkelheit</span>
      <span class="mood-value">70%</span>
    </div>
    <div class="mood-track">
      <div class="mood-track-bg" style="background:linear-gradient(to right, hsl(220,10%,65%), hsl(220,15%,3%))"></div>
      <input type="range" class="editor-range">
    </div>
  </div>
  <div class="mood-slider" data-mood="warmth">
    <div class="mood-header">
      <span class="mood-label">Wärme</span>
      <span class="mood-value">50%</span>
    </div>
    <div class="mood-track">
      <div class="mood-track-bg" style="background:linear-gradient(to right, hsl(220,60%,45%), hsl(30,70%,55%))"></div>
      <input type="range" class="editor-range">
    </div>
  </div>
  <div class="mood-slider" data-mood="glow">
    <div class="mood-header">
      <span class="mood-label">Leuchten</span>
      <span class="mood-value">30%</span>
    </div>
    <div class="mood-track">
      <div class="mood-track-bg" style="background:linear-gradient(to right, hsl(220,5%,10%), hsl(40,80%,70%))"></div>
      <input type="range" class="editor-range">
    </div>
  </div>
</div>

<!-- Color -->
<div id="ed-color">
  <div class="sect-label">Farbe</div>
  <div id="hue-ring-wrap">
    <canvas id="hue-ring" width="160" height="160" aria-hidden="true"></canvas>
    <div class="hue-values">
      <label>Akzent <input id="hue-accent" type="number" min="0" max="359"> °</label>
      <label>Grund <input id="hue-ground" type="number" min="0" max="359"> °</label>
    </div>
  </div>
  <div class="std-slider" data-param="accentSat">
    <div class="mood-header">
      <span class="mood-label">Sättigung</span>
      <span class="mood-value">62%</span>
    </div>
    <div class="std-track">
      <div class="std-track-bg" style="background:linear-gradient(to right, hsl(220,0%,50%), hsl(220,100%,60%))"></div>
      <input type="range" class="editor-range">
    </div>
  </div>
</div>

<!-- Font Color -->
<div id="ed-font-color">
  <div class="sect-label">Schriftfarbe</div>
  <div class="fc-mode-chips">
    <button class="fc-chip active" data-fc-mode="auto">Automatisch</button>
    <button class="fc-chip" data-fc-mode="custom">Eigene</button>
  </div>
  <div class="std-slider" data-param="fontColorContrast">
    <div class="mood-header">
      <span class="mood-label">Kontrast</span>
      <span class="mood-value">50%</span>
    </div>
    <div class="std-track">
      <div class="std-track-bg" style="background:linear-gradient(to right, #111, #eee)"></div>
      <input type="range" class="editor-range">
    </div>
  </div>
</div>



  <!-- Panels -->
  <div id="ed-panels" class="collapsible">
    <div class="sect-label sect-toggle" data-target="ed-panels-body">Bereiche</div>
    <div id="ed-panels-body" class="sect-body">

      <div class="sub-label">Kopfzeile</div>
      <div id="ed-panel-header">
        <div class="std-slider" data-param="headerHeight">
          <div class="mood-header"><span class="mood-label">Höhe</span><span class="mood-value">48px</span></div>
          <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div><input type="range" class="editor-range"></div>
        </div>
      </div>

      <div id="ed-panel-footer">
        <div class="sub-label">Fußzeile</div>
        <div class="std-slider" data-param="footerHeight">
          <div class="mood-header"><span class="mood-label">Höhe</span><span class="mood-value">80px</span></div>
          <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div><input type="range" class="editor-range"></div>
        </div>
      </div>
    </div>
  </div>

  <!-- Surface -->
  <div id="ed-surface">
    <div class="sect-label">Oberfläche</div>
    <div class="std-slider" data-param="blur">
      <div class="mood-header"><span class="mood-label">Glas</span><span class="mood-value">31px</span></div>
      <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div><input type="range" class="editor-range"></div>
    </div>
    <div class="std-slider" data-param="borderAlpha">
      <div class="mood-header"><span class="mood-label">Kante</span><span class="mood-value">0%</span></div>
      <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div><input type="range" class="editor-range"></div>
    </div>
    <div class="std-slider" data-param="radius">
      <div class="mood-header"><span class="mood-label">Rundung</span><span class="mood-value">14px</span></div>
      <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div><input type="range" class="editor-range"></div>
    </div>
  </div>

  <!-- FX -->
  <div id="ed-fx">
    <div class="sect-label">Effekte</div>
    <div id="fx-rack">
      <button class="fx-chip" data-fx="temp">Temperatur <span class="fx-badge"></span></button>
      <button class="fx-chip" data-fx="dodge">Aufhellen <span class="fx-badge"></span></button>
      <button class="fx-chip" data-fx="shadow">Schatten <span class="fx-badge"></span></button>
      <button class="fx-chip" data-fx="diff">Differenz <span class="fx-badge"></span></button>
      <button class="fx-chip" data-fx="hshift">Farbton <span class="fx-badge"></span></button>
    </div>
  </div>

  <!-- Depth (neumorphism) -->
  <div id="ed-depth" class="collapsible collapsed">
    <div class="sect-label sect-toggle" data-target="ed-depth-body">Tiefe</div>
    <div id="ed-depth-body" class="sect-body">
      <div class="std-slider" data-param="neuIntensity">
        <div class="mood-header"><span class="mood-label">Gesamt</span><span class="mood-value">0%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.25))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuTintHue">
        <div class="mood-header"><span class="mood-label">Leuchtfarbe</span><span class="mood-value">210</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,hsl(0,50%,50%),hsl(120,50%,50%),hsl(240,50%,50%),hsl(360,50%,50%))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuTintSat">
        <div class="mood-header"><span class="mood-label">Leuchtsättigung</span><span class="mood-value">60%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,hsl(210,0%,50%),hsl(210,100%,50%))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuBubbles">
        <div class="mood-header"><span class="mood-label">Blasen</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuInputs">
        <div class="mood-header"><span class="mood-label">Eingabefelder</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuButtons">
        <div class="mood-header"><span class="mood-label">Knöpfe</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuCards">
        <div class="mood-header"><span class="mood-label">Karten</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div><input type="range" class="editor-range"></div>
      </div>
    </div>
  </div>

  <!-- Shadow Fidelity -->
  <div id="ed-shadow" class="collapsible collapsed">
    <div class="sect-label sect-toggle" data-target="ed-shadow-body">Schattendetails</div>
    <div id="ed-shadow-body" class="sect-body">
      <div class="std-slider" data-param="neuShadowDist">
        <div class="mood-header"><span class="mood-label">Abstand</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuShadowBlur">
        <div class="mood-header"><span class="mood-label">Weichheit</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.06),rgba(255,255,255,.30))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuLightAngle">
        <div class="mood-header"><span class="mood-label">Lichtwinkel</span><span class="mood-value">135°</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:conic-gradient(from 0deg,rgba(255,255,255,.15),rgba(255,255,255,.04),rgba(255,255,255,.15))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuLightInt">
        <div class="mood-header"><span class="mood-label">Lichtstärke</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(0,0,0,.2),rgba(255,255,255,.35))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuDarkInt">
        <div class="mood-header"><span class="mood-label">Schattenstärke</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.08),rgba(0,0,0,.5))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuSurfaceL">
        <div class="mood-header"><span class="mood-label">Flächenhelligkeit</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,hsl(0,0%,10%),hsl(0,0%,60%))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuBevelSharp">
        <div class="mood-header"><span class="mood-label">Kantenschärfe</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.06),rgba(255,255,255,.25))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuInsetDepth">
        <div class="mood-header"><span class="mood-label">Prägetiefe</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuTintStr">
        <div class="mood-header"><span class="mood-label">Tönung</span><span class="mood-value">50%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,hsl(0,0%,30%),hsl(210,60%,50%))"></div><input type="range" class="editor-range"></div>
      </div>
      <div class="std-slider" data-param="neuAO">
        <div class="mood-header"><span class="mood-label">Kontaktschatten</span><span class="mood-value">0%</span></div>
        <div class="std-track"><div class="std-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(0,0,0,.4))"></div><input type="range" class="editor-range"></div>
      </div>
    </div>
  </div>

  <!-- Fine Tune (Typography) -->
  <div id="ed-fine-tune">
    <button type="button" id="fine-tune-toggle" aria-expanded="false" aria-controls="fine-tune-body">Feinabstimmung <span id="ft-chevron">&#x25BE;</span></button>
    <div id="fine-tune-body">
      <div class="ft-section">Schrift</div>
      <div id="font-fam-chips" class="ft-chips"></div>
      <div id="font-weight-chips" class="ft-chips"></div>
      <div class="ft-row">
        <div class="ft-hdr"><span class="ft-label">Größe</span><span class="ft-val" id="ftv-fontSize">13px</span></div>
        <div class="ft-track">
          <div class="ft-track-bg" style="background:linear-gradient(to right,rgba(255,255,255,.04),rgba(255,255,255,.20))"></div>
          <input type="range" class="ft-slider" id="fts-fontSize" aria-label="Schriftgröße" min="11" max="16" step="1" value="13">
        </div>
      </div>
    </div>
  </div>
</div>

<!-- Footer -->
<div id="ed-footer">
  <button type="button" id="deploy-btn">Für beide übernehmen</button>
  <button type="button" id="editor-close" aria-label="Schließen" title="Schließen">&times;</button>
</div>
<div id="deploy-status"></div>
`
