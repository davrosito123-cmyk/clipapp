/* logica.js — Recortador de escenas
   Lógica pura, sin DOM y sin vídeo: decide QUÉ tramos se quedan y qué recorte
   (zoom) lleva cada vídeo. Funciona en Node (tests) y en el navegador. */
(function (raiz) {
  'use strict';

  /* ---------- tramos donde sale el personaje ----------
     muestras: [{t, ok}] tomadas cada `paso` segundos.
     Cada muestra buena cubre [t - paso/2, t + paso/2]; se unen las seguidas,
     se rellenan huecos cortos (un plano lejano donde la cara no se ve) y se
     tiran los tramos demasiado breves para que el montaje no parpadee. */
  function planSegmentos(muestras, paso, duracion, o) {
    o = o || {};
    var hueco = o.hueco == null ? 2.0 : o.hueco;       // hueco máximo que se rellena
    var minSeg = o.minSeg == null ? 1.2 : o.minSeg;    // tramo mínimo que se conserva
    var margen = o.margen == null ? 0.35 : o.margen;   // aire antes y después

    var tramos = [];
    var abierto = null;
    for (var i = 0; i < muestras.length; i++) {
      var m = muestras[i];
      if (!m.ok) continue;
      var t0 = m.t - paso / 2, t1 = m.t + paso / 2;
      if (abierto && t0 - abierto.t1 <= paso * 0.6) abierto.t1 = t1;
      else { abierto = { t0: t0, t1: t1 }; tramos.push(abierto); }
    }

    /* huecos cortos: se rellenan */
    var unidos = [];
    for (var j = 0; j < tramos.length; j++) {
      var u = unidos[unidos.length - 1];
      if (u && tramos[j].t0 - u.t1 <= hueco) u.t1 = tramos[j].t1;
      else unidos.push({ t0: tramos[j].t0, t1: tramos[j].t1 });
    }

    /* margen, recorte a los límites y mínimo */
    var res = [];
    for (var k = 0; k < unidos.length; k++) {
      var s = {
        t0: Math.max(0, unidos[k].t0 - margen),
        t1: Math.min(duracion, unidos[k].t1 + margen)
      };
      var prev = res[res.length - 1];
      if (prev && s.t0 <= prev.t1 + 0.01) { prev.t1 = Math.max(prev.t1, s.t1); continue; }
      res.push(s);
    }
    return res.filter(function (x) { return x.t1 - x.t0 >= minSeg; });
  }

  /* ---------- por planos: si el personaje aparece UNA vez en un plano continuo,
     el plano ENTERO es suyo ----------
     La cámara no cambia de protagonista sin un corte: dentro de un mismo plano,
     aunque se ponga de perfil, de espaldas o lejos (y la cara ya no se reconozca),
     sigue siendo él. Solo se tira un plano si en TODO el plano no se le ve.
     muestras: [{t, ok, corte}] — corte = entre esta muestra y la anterior hubo
     un cambio de plano. */
  function planPorPlanos(muestras, paso, duracion, o) {
    o = o || {};
    var hueco = o.hueco == null ? 3.0 : o.hueco;
    var minSeg = o.minSeg == null ? 1.0 : o.minSeg;
    var umbral = o.umbral == null ? 0.6 : o.umbral;
    var antiguos = !!o.antiguos;   // v11.6: material viejo/borroso (480p o menos)
    if (!muestras.length) return [];

    /* 1) agrupar en planos con lo visto en cada uno.
       Cada muestra trae: best (mejor parecido de cualquier cara con firma; menor = más él),
       bestDom + hayDom (lo mismo pero solo de las caras grandes del plano), nCaras, maxArea,
       corte (hubo cambio de plano desde la muestra anterior) y tCorte (el instante EXACTO del
       corte, medido fotograma a fotograma; si no se sabe, se usa el punto medio). */
    /* cambio de persona sin corte visible (un fundido en penumbra que no se detecta):
       si a partir de una muestra sale otra persona clara durante 2+ muestras seguidas, ahí
       empieza otro plano, aunque no se haya visto el corte */
    var af = muestras.map(function (m) { return !!m.ajenoF; });
    var corteVirtual = muestras.map(function (m, i) {
      if (i === 0 || mismaToma(i - 1, i)) return false;   // misma toma (él/ella sigue ahí aunque no se le vea la cara)
      if (af[i] && !af[i - 1] && i + 1 < af.length && af[i + 1]) return true;
      if (!af[i] && af[i - 1] && i >= 2 && af[i - 2]) return true;
      return false;
    });
    var planos = [];
    var actual = null;
    for (var i = 0; i < muestras.length; i++) {
      var m = muestras[i];
      if (corteVirtual[i]) m = Object.assign({}, m, { corte: true, suave: false, virtual: true });
      var borde = 0;
      if (i > 0) {
        var tp = muestras[i - 1].t;
        borde = (m.tCorte != null && m.tCorte > tp && m.tCorte <= m.t + 0.001) ? m.tCorte : (tp + m.t) / 2;
      }
      if (!actual || m.corte) {
        if (actual) actual.t1 = borde;
        actual = { t0: actual ? borde : 0, t1: duracion, best: Infinity, iIni: i, iFin: i, suave: !!(actual && m.suave), virtual: !!m.virtual,
          buenas: 0, casis: 0, malas: 0, doms: 0, debiles: 0, conCara: false, maxN: 0, maxArea: 0,
          maxAreaPers: 0, sumAreaPers: 0, nAreaPers: 0, maxCaballo: 0 };
        planos.push(actual);
      }
      actual.iFin = i;
      var best = (m.ok || m.fuerte) ? 0 : (m.best == null ? Infinity : m.best);
      if (m.debil && best > umbral + 0.05) best = umbral + 0.05;
      if (best < actual.best) actual.best = best;
      if (best <= umbral + 0.03) actual.casis++;
      var buena = best <= umbral;
      if (buena) actual.buenas++;
      /* área de la cara del personaje cuando se le reconoce con margen: guardamos
         el máximo y la media para descartar planos donde solo aparece muy lejos.
         Un pico aislado (una sola muestra con la cara grande) no vale: también la
         MEDIA tiene que ser decente, para que un plano general con un solo zoom-in
         no cuele. */
      if (best <= umbral + 0.05) {
        var ba = m.bestArea || 0;
        if (ba > actual.maxAreaPers) actual.maxAreaPers = ba;
        actual.sumAreaPers += ba;
        actual.nAreaPers++;
      }
      if (m.hayDom || m.ajeno) {
        actual.doms++;
        if (!buena && (m.bestDom >= umbral + 0.08 || m.ajeno)) actual.malas++;
      }
      if (m.domDebil) actual.debiles++;
      var n = m.nCaras || 0;
      if (n > 0) actual.conCara = true;
      if (n > actual.maxN) actual.maxN = n;
      if ((m.maxArea || 0) > actual.maxArea) actual.maxArea = m.maxArea || 0;
      if ((m.maxCaballo || 0) > actual.maxCaballo) actual.maxCaballo = m.maxCaballo || 0;
    }

    /* v12.0 (idea de Diego): ¿el artista canta A CABALLO en ESTE video? Se
       confirma solo si en algun momento se le reconoce con CERTEZA (best<=0.40)
       Y hay un caballo en pantalla. Solo entonces confiamos en "caballo = el"
       para rescatar sus tomas de espaldas o de costado. Asi NO afecta a videos
       donde no monta, y no confunde con otros charros salvo que haya multitud. */
    /* v12.1: el umbral de confirmacion sigue al modo, para que el caballo
       sirva en AMBAS calidades: 0.40 en video nitido; 0.50 en VIDEOS ANTIGUOS
       (borroso), donde su cara se reconoce peor y nunca bajaria de 0.40. */
    var CONF_CABALLO = antiguos ? 0.50 : 0.40;
    var artistaCabalga = muestras.some(function (m) {
      return m && m.best != null && m.best <= CONF_CABALLO && (m.maxCaballo || 0) > 0.12;
    });

    /* 2) clasificar cada plano:
       'si'   = suyo: se le reconoce con seguridad al menos una vez, o casi-seguro dos veces
                → el plano entra ENTERO (nunca se pica por dentro);
       'no'   = ajeno: la mayoría de sus caras grandes no se le parecen (otra persona), o
                público (muchas caras pequeñas y él no);
       'duda' = todo lo demás. */
    /* Para que un plano cuente como SUYO el rostro tiene que ser NOTORIO:
         - MAX: en algún momento la cara ocupa al menos el 2 % del fotograma
           (cara de ~230×160 px en 1920×1080 — visible, no un puntito)
         - MEDIA: en promedio la cara ocupa al menos un 1 %, para que un plano
           general con un solo zoom-in puntual NO cuele por ese único pico.
       Umbrales calibrados tras probar con un concierto completo. */
    var MIN_AREA_PERS = 0.020;
    var MIN_AREA_PERS_MED = 0.010;
    /* v11.7: DOS metodos segun el material (boton VIDEOS ANTIGUOS):
       - NITIDO (apagado): corte DURO. Solo entra el artista reconocido con
         CONFIANZA (best <= 0.50). En concierto el publico esta en 0.54+ con un
         hueco limpio (comprobado: artista <=0.40, publico >=0.53, casi nada en
         medio), asi que NUNCA se cuela. Es la v11.5, intacta.
       - ANTIGUOS (encendido): en video viejo/borroso el parecido es poco fiable
         y el corte duro se vuelve fragil (hasta el artista real sube a 0.45-0.60),
         asi que se usa el metodo ESTRUCTURAL de la v10.43 — el que funciono con
         Vicente Fernandez y Luis Aguilar: un match confiable entra siempre; un
         match BORROSO con su cara propia queda en 'duda' y SOLO se salva si la
         continuidad lo liga a una toma YA confirmada del artista (asi el publico
         aislado no entra); multitud (maxN>=3) y caras ajenas -> fuera.
       La identidad por FOTO de referencia (respetar el nombre: quedarse con
       Pedro Infante y descartar a Maria Felix aunque ella salga mas) NO se toca:
       vive en elegirIdentidad y manda en AMBOS modos. */
    var CONF_DURO = 0.50;                        // "es el" seguro, cualquier material
    var UMBRAL_CONF = antiguos ? 0.62 : 0.50;    // en antiguos, borde borroso del artista
    planos.forEach(function (pl) {
      var mediaArea = pl.nAreaPers > 0 ? pl.sumAreaPers / pl.nAreaPers : 0;
      var caraNotoria = pl.maxAreaPers >= MIN_AREA_PERS && mediaArea >= MIN_AREA_PERS_MED;

      /* bandera "lejos" (se usa en el troceo interno y en la continuidad de su
         misma toma mas abajo) */
      pl.lejos = false;
      if (pl.maxAreaPers > 0 && !caraNotoria) pl.lejos = true;
      if (pl.conCara && pl.maxArea > 0 && pl.maxArea < MIN_AREA_PERS) pl.lejos = true;
      if (!pl.conCara && (pl.t1 - pl.t0) > 2) pl.lejos = true;

      /* ES EL con CONFIANZA -> entra, este cerca o lejos (en AMBOS modos) */
      if (pl.best <= CONF_DURO) { pl.estado = 'si'; pl.matchFuerte = true; return; }

      if (!antiguos) {
        /* MODO NITIDO (v11.5): nada mas entra. Publico (0.54+) FUERA. */
        pl.estado = 'no';
        pl.motivoNo = (pl.best <= umbral) ? 'match flojo (posible publico)' : 'no es el / sin cara';
        return;
      }

      /* MODO ANTIGUOS: estructural v10.43 + guarda anti-publico */
      if (pl.maxN >= 3) { pl.estado = 'no'; pl.motivoNo = 'multitud (publico)'; return; }
      if (pl.buenas === 0 && pl.malas >= 1 && pl.malas * 2 >= pl.doms) { pl.estado = 'no'; pl.motivoNo = 'otra persona'; return; }
      /* borroso con SU cara propia y sin caras ajenas -> DUDA: solo lo salva la
         continuidad con una toma suya ya confirmada (pasos 3a/3b de abajo). Asi
         el artista borroso de su actuacion entra y el publico aislado no. */
      if (pl.best <= UMBRAL_CONF && caraNotoria && pl.malas === 0) { pl.estado = 'duda'; return; }
      if (pl.casis >= 2 && pl.malas === 0 && caraNotoria) { pl.estado = 'duda'; return; }
      pl.estado = 'no';
      pl.motivoNo = (pl.best <= umbral) ? 'match flojo (posible publico)' : 'no es el / sin cara';
    });

    /* v12.0: RESCATE POR CABALLO (solo si confirmamos que el artista cabalga
       en ESTE video). Una toma con caballo notorio y UNA sola persona (no
       multitud/jaripeo) y sin una cara claramente ajena = el artista montado,
       aunque este de espaldas o de costado y no se le vea la cara. Recupera
       justo lo que el reconocimiento facial no puede: sus planos de jinete. */
    if (artistaCabalga) {
      planos.forEach(function (pl) {
        if (pl.estado === 'si') return;
        if ((pl.maxCaballo || 0) < 0.12) return;   // no hay caballo notorio
        if (pl.maxN >= 2) return;                   // multitud / jaripeo: no arriesgar
        if (pl.malas >= 1) return;                  // hay una cara claramente ajena
        pl.estado = 'si'; pl.matchFuerte = true; pl.porCaballo = true;
      });
    }

    /* v11.7: en ANTIGUOS, si el video es tan borroso que NUNCA llega al corte
       duro (0.50) no habria ninguna ancla 'si' y se tiraria entero. Sembramos
       una: el plano mas parecido con su cara, sin multitud ni cara ajena, hasta
       0.58. Desde esa ancla la continuidad recupera el resto de su actuacion. */
    if (antiguos && !planos.some(function (p) { return p.estado === 'si'; })) {
      var semilla = null;
      planos.forEach(function (p) {
        if (p.maxN <= 2 && p.malas === 0 && p.best <= 0.58
            && p.maxAreaPers >= MIN_AREA_PERS && (!semilla || p.best < semilla.best)) semilla = p;
      });
      if (semilla) { semilla.estado = 'si'; semilla.matchFuerte = true; }
    }

    /* un vídeo donde no se le reconoce NI UNA vez: fuera entero */
    var haySi = planos.some(function (p) { return p.estado === 'si'; });
    if (!haySi) { var nada = []; nada.planos = planos; nada.sinEl = true; return nada; }

    /* ¿dos muestras son la MISMA toma? Se mira qué parte del cuadro sigue igual
       (permitiendo que la cámara se haya movido un poco y que cambie la luz): si alguien
       pasa por delante tapando media imagen, la otra media sigue siendo la misma toma. */
    function mismaToma(a, b) {
      var ma = muestras[a] && muestras[a].mini, mb = muestras[b] && muestras[b].mini;
      if (!ma || !mb || ma.length !== 576 || mb.length !== 576) return false;
      var CW = 32, CH = 18, mejor = 0;
      /* dos imágenes casi planas (oscuras, sin detalle) "se parecen" siempre: no prueban nada */
      function desv(v) { var mm = 0, q = 0; for (var k = 0; k < v.length; k++) mm += v[k]; mm /= v.length; for (var k2 = 0; k2 < v.length; k2++) q += (v[k2] - mm) * (v[k2] - mm); return Math.sqrt(q / v.length); }
      var sd = (desv(ma) + desv(mb)) / 2;
      if (sd < 7) return false;
      var tol = Math.max(6, Math.min(12, sd * 0.35)), mejorR = -1;
      for (var dy = -2; dy <= 2; dy++) for (var dx = -3; dx <= 3; dx++) {
        var ds = [], va = [], vb = [];
        for (var y = Math.max(0, dy); y < CH + Math.min(0, dy); y++) for (var x = Math.max(0, dx); x < CW + Math.min(0, dx); x++) {
          var pa = ma[y * CW + x], pb = mb[(y - dy) * CW + (x - dx)];
          ds.push(pa - pb); va.push(pa); vb.push(pb);
        }
        var orden = ds.slice().sort(function (p, q) { return p - q; }), med = orden[orden.length >> 1], iguales = 0;
        for (var k = 0; k < ds.length; k++) if (Math.abs(ds[k] - med) < tol) iguales++;
        mejor = Math.max(mejor, iguales / (CW * CH));
        /* y el parecido del DIBUJO (correlación): las zonas lisas y oscuras no cuentan */
        var n = va.length, sa = 0, sb = 0;
        for (var k3 = 0; k3 < n; k3++) { sa += va[k3]; sb += vb[k3]; }
        sa /= n; sb /= n;
        var cov = 0, qa = 0, qb = 0;
        for (var k4 = 0; k4 < n; k4++) { var da = va[k4] - sa, db = vb[k4] - sb; cov += da * db; qa += da * da; qb += db * db; }
        if (qa > 0 && qb > 0) mejorR = Math.max(mejorR, cov / Math.sqrt(qa * qb));
      }
      /* cortes reales entre tomas distintas: parte igual ≤ 0,22 y correlación ≤ 0,5 */
      return (mejor >= 0.38 && mejorR >= 0.55) || mejorR >= 0.8;
    }

    /* 3a) TOMAS LARGAS: un cambio SIN corte brusco (la cámara se mueve, se acerca, cambia
       la luz, un fundido) no es otra toma. Lo que viene detrás de su plano por un cambio
       así sigue siendo suyo mientras se vea una cara (de perfil, a contraluz…) — solo se
       corta si es claramente otra persona ('no'). Y si la cámara se aparta de su cara un
       momento (enseña las manos, la guitarra) y vuelve a él sin corte, también entra. */
    /* un corte "brusco" entre dos trozos que son la MISMA toma (alguien pasó por delante,
       un barrido rápido) se trata como cambio sin corte */
    for (var ps = 1; ps < planos.length; ps++) {
      planos[ps].misma = !planos[ps].virtual && mismaToma(planos[ps - 1].iFin, planos[ps].iIni);
      if (planos[ps].misma) planos[ps].suave = true;
    }
    /* dentro de SU misma toma, unos segundos en que su cara no se reconoce o se ve otra
       (alguien le tapa, se cruza por delante) no la parten: hasta 8 s entran */
    for (var n0 = 0; n0 < planos.length; n0++) {
      if (planos[n0].estado !== 'no') continue;
      var n1 = n0, todoMisma = true;
      while (n1 + 1 < planos.length && planos[n1 + 1].estado === 'no') n1++;
      for (var nn = n0 + 1; nn <= n1; nn++) if (!planos[nn].misma) todoMisma = false;
      var deIzq = n0 > 0 && planos[n0 - 1].estado === 'si' && planos[n0].misma;
      var aDer = n1 < planos.length - 1 && planos[n1 + 1].estado === 'si' && planos[n1 + 1].misma;
      if (todoMisma && (deIzq || aDer) && planos[n1].t1 - planos[n0].t0 <= 8) {
        for (var nm = n0; nm <= n1; nm++) if (!planos[nm].lejos) planos[nm].estado = 'si';
      }
      n0 = n1;
    }
    var cambio = true;
    while (cambio) {
      cambio = false;
      for (var a = 0; a < planos.length; a++) {
        var pa = planos[a];
        if (pa.estado !== 'duda' || !pa.conCara) continue;
        var porIzq = a > 0 && planos[a - 1].estado === 'si' && pa.suave;
        var porDer = a < planos.length - 1 && planos[a + 1].estado === 'si' && planos[a + 1].suave;
        if ((porIzq || porDer) && !pa.lejos) { pa.estado = 'si'; cambio = true; }
      }
    }
    for (var b0 = 0; b0 < planos.length; b0++) {
      if (planos[b0].estado !== 'duda') continue;
      var b1 = b0, todoSinCara = true;
      while (b1 + 1 < planos.length && planos[b1 + 1].estado === 'duda') b1++;
      for (var bb = b0; bb <= b1; bb++) if (planos[bb].conCara) todoSinCara = false;
      var entraSuave = b0 > 0 && planos[b0 - 1].estado === 'si' && planos[b0].suave;
      var saleSuave = b1 < planos.length - 1 && planos[b1 + 1].estado === 'si' && planos[b1 + 1].suave;
      var todoSuave = true;
      for (var bc = b0 + 1; bc <= b1; bc++) if (!planos[bc].suave) todoSuave = false;
      if (todoSinCara && entraSuave && saleSuave && todoSuave && planos[b1].t1 - planos[b0].t0 <= 8) {
        for (var bd = b0; bd <= b1; bd++) if (!planos[bd].lejos) planos[bd].estado = 'si';
      }
      b0 = b1;
    }

    /* 3b) resolver las demás dudas por vecindad */
    for (var d0 = 0; d0 < planos.length; d0++) {
      if (planos[d0].estado !== 'duda') continue;
      var d1 = d0, rara = false, sinCara = true;
      while (d1 + 1 < planos.length && planos[d1 + 1].estado === 'duda') d1++;
      for (var r0 = d0; r0 <= d1; r0++) { if (planos[r0].caraRara) rara = true; if (planos[r0].conCara) sinCara = false; }
      var izq = d0 > 0 ? planos[d0 - 1].estado : 'borde';
      var der = d1 < planos.length - 1 ? planos[d1 + 1].estado : 'borde';
      var durRun = planos[d1].t1 - planos[d0].t0;
      var tope;
      if (sinCara) {
        /* no sale NADIE: es relleno (paisaje, escenario, objetos) → fuera.
           Solo se salva si es su MISMA toma (alguien pasó por delante, la cámara se apartó
           un momento): entonces sigue siendo su toma, hasta 8 s. */
        var mismo = false;
        if (izq === 'si' && mismaToma(planos[d0 - 1].iFin, planos[d0].iIni)) mismo = true;
        if (der === 'si' && mismaToma(planos[d1].iFin, planos[d1 + 1].iIni)) mismo = true;
        tope = mismo ? 8 : 0;      // su misma toma con la cara tapada o fuera un momento
      } else if (izq === 'no' || der === 'no') tope = 0;                // pegada a material ajeno
      else if (izq === 'si' && der === 'si') tope = hueco;              // inserto DENTRO de su material (él lejos, de perfil…)
      else if (izq === 'si' || der === 'si') tope = Math.min(hueco, 2); // al borde de su material
      else tope = 0;
      if (rara) tope = Math.min(tope, 1.3);   // una cara grande que nunca fue él: casi nada se perdona
      /* su cara grande de perfil o borrosa (solo firmas "de rescate", ninguna cara ajena clara):
         entre planos suyos se perdona bastante más */
      var soloPerfil = true;
      for (var r1 = d0; r1 <= d1; r1++) if (!(planos[r1].debiles > 0 && planos[r1].doms === 0)) soloPerfil = false;
      if (soloPerfil && !sinCara) tope = (izq === 'si' && der === 'si') ? 10 : (izq === 'si' || der === 'si') ? 4 : 0;
      var quedan = tope > 0 && durRun <= tope;
      for (var q = d0; q <= d1; q++) planos[q].estado = (quedan && !planos[q].lejos) ? 'si' : 'no';
      d0 = d1;
    }

    /* DIAG v11.3r: registro escena por escena (solo anota; no cambia nada).
       best = parecido al artista (menor = mas es el; <=umbral = reconocido).
       caraArt = cuanto ocupa SU cara; caraMax = la cara mas grande del plano;
       nCaras = cuantas caras habia. Asi vemos si tiro sus planos lejanos y
       dejo pasar primeros planos del publico. */
    try {
      if (typeof window !== 'undefined' && window.ClipCut && window.ClipCut.recDiagLog) {
        var _si = 0, _no = 0, _duda = 0, _lineas = [];
        planos.forEach(function (pl, idx) {
          var e = pl.estado || '?';
          if (e === 'si') _si++; else if (e === 'no') _no++; else _duda++;
          var mediaA = pl.nAreaPers > 0 ? (pl.sumAreaPers / pl.nAreaPers) : 0;
          _lineas.push('#' + idx + ' ' + (pl.t0 || 0).toFixed(1) + '->' + (pl.t1 || 0).toFixed(1) + 's '
            + e.toUpperCase()
            + ' best=' + (pl.best === Infinity ? 'inf' : (pl.best || 0).toFixed(2))
            + ' caraArtMax=' + ((pl.maxAreaPers || 0) * 100).toFixed(1) + '%'
            + ' caraArtMed=' + (mediaA * 100).toFixed(1) + '%'
            + ' caraMax=' + ((pl.maxArea || 0) * 100).toFixed(1) + '%'
            + ' nCarasMax=' + (pl.maxN || 0)
            + ' caballo=' + ((pl.maxCaballo || 0) * 100).toFixed(0) + '%'
            + ' lejos=' + (pl.lejos ? 1 : 0)
            + (pl.porCaballo ? ' [RESCATE-CABALLO]' : '')
            + (pl.motivoNo ? ' motivo="' + pl.motivoNo + '"' : ''));
        });
        window.ClipCut.recDiagLog('===== RECORTADOR umbral=' + umbral + ' conf=' + UMBRAL_CONF
          + (antiguos ? ' MODO=ANTIGUOS' : ' MODO=NITIDO')
          + ' artistaCabalga=' + (artistaCabalga ? 'SI' : 'no') + ' planos=' + planos.length
          + ' (SI=' + _si + ' NO=' + _no + ' DUDA=' + _duda + ') =====\n' + _lineas.join('\n'));
      }
    } catch (e) {}

    /* 4) TROCEO INTERNO con detector de personas (v2.3):
       Dentro de cada plano "si" cortamos lo que no sea "persona notoria en
       pantalla". Combinamos DOS detectores que trabajan en paralelo:
         1) face-api: ¿hay una cara con área >= 2 % del fotograma?
         2) centernet (Human): ¿hay una persona cuya altura >= 22 % del alto?
       Si CUALQUIERA de los dos dice sí → CERCA. Si ambos dicen no → LEJOS.
       Esto es muy robusto: un plano general del paisaje (jinete lejano)
       falla ambas pruebas → se corta. Un closeup del trompetista en un
       concierto pasa la primera (cara grande) → se mantiene. Un plano
       medio sin cara visible pero con persona entera visible pasa la
       segunda (persona grande) → se mantiene. */
    var MAX_LEJOS_INTERNO = 1.5;
    var MIN_AREA_PERS_INT = 0.020;
    var MIN_PERSONA_H = 0.22;
    function esCerca(m) {
      /* v11.5: un match CONFIABLE al artista cuenta como "cerca" aunque su cara
         sea chica — para no recortar los planos donde canta de lejos pero se le
         reconoce con certeza. Mismo criterio que arriba (UMBRAL_CONF, que en
         modo VIDEOS ANTIGUOS se afloja a 0.62). */
      if (m && m.best != null && m.best <= UMBRAL_CONF) return true;
      if ((m.maxArea || 0) >= MIN_AREA_PERS_INT) return true;
      if ((m.maxPersonH || 0) >= MIN_PERSONA_H) return true;
      /* v12.0: si el artista cabalga en este video, un fotograma con caballo
         cuenta como "cerca" para no recortarle sus tomas de jinete. */
      if (artistaCabalga && (m.maxCaballo || 0) > 0.12) return true;
      return false;
    }
    function trocearPlanoLejos(pl) {
      /* 1) clasificar cada muestra del plano */
      var N = pl.iFin - pl.iIni + 1;
      var cls = new Array(N);
      for (var k = 0; k < N; k++) cls[k] = esCerca(muestras[pl.iIni + k]) ? 'c' : 'l';
      /* 2) suavizado: una 'c' aislada entre dos 'l' pasa a 'l' */
      for (var s = 1; s < N - 1; s++) {
        if (cls[s] === 'c' && cls[s - 1] === 'l' && cls[s + 1] === 'l') cls[s] = 'l';
      }
      /* 3) construir sub-rangos: cortamos ráfagas 'l' > 1,5s en el medio y
         CUALQUIER ráfaga 'l' en los bordes */
      var sub = [];
      var curT0 = pl.t0;
      var lejosT0 = null;
      var algunoCerca = false;
      for (var i = 0; i < N; i++) {
        var m = muestras[pl.iIni + i];
        var cl = cls[i];
        var tMid = m.t;
        if (cl === 'l') {
          if (lejosT0 == null) lejosT0 = (i > 0) ? (muestras[pl.iIni + i - 1].t + tMid) / 2 : pl.t0;
        } else { /* 'c' */
          algunoCerca = true;
          if (lejosT0 != null) {
            var lejosFin = (i > 0 && muestras[pl.iIni + i - 1].t < tMid) ? (muestras[pl.iIni + i - 1].t + tMid) / 2 : tMid;
            var durLejos = lejosFin - lejosT0;
            /* borde inicial del plano: se recorta sea cual sea su duración */
            var enBorde = (lejosT0 <= pl.t0 + 0.05);
            if (durLejos > MAX_LEJOS_INTERNO || enBorde) {
              if (lejosT0 > curT0 + 0.1) sub.push({ t0: curT0, t1: lejosT0 });
              curT0 = lejosFin;
            }
            lejosT0 = null;
          }
        }
      }
      /* ráfaga lejos al final del plano: se recorta sea cual sea su duración */
      if (lejosT0 != null) {
        if (lejosT0 > curT0 + 0.1) sub.push({ t0: curT0, t1: lejosT0 });
      } else {
        if (pl.t1 > curT0 + 0.1) sub.push({ t0: curT0, t1: pl.t1 });
      }
      /* SAFETY NET POR PLANO: si el plano no tiene NINGUNA muestra 'cerca'
         (ni suavizado ayudó), se descarta entero. Si sí tenía 'cerca' pero el
         troceo lo dejó muy corto, mantenemos lo poco que haya. */
      if (!algunoCerca) return [];
      var sumSub = sub.reduce(function (a, s2) { return a + (s2.t1 - s2.t0); }, 0);
      if (sumSub < 0.3) return [];
      return sub;
    }

    /* tramos de planos buenos seguidos: solo se unen si están pegados (sin nada ajeno entre medias) */
    var tramos = [];
    var tramosSinTrocear = [];
    for (var j = 0; j < planos.length; j++) {
      if (planos[j].estado !== 'si') continue;
      /* lista sin trocear (safety global) */
      var ut = tramosSinTrocear[tramosSinTrocear.length - 1];
      if (ut && planos[j].t0 <= ut.t1 + 0.05) ut.t1 = planos[j].t1;
      else tramosSinTrocear.push({ t0: Math.max(0, planos[j].t0), t1: Math.min(duracion, planos[j].t1) });
      /* lista troceada */
      var subs = trocearPlanoLejos(planos[j]);
      for (var ss = 0; ss < subs.length; ss++) {
        var sub = subs[ss];
        if (sub.t1 - sub.t0 < 0.3) continue;
        var u = tramos[tramos.length - 1];
        var t0s = Math.max(0, sub.t0), t1s = Math.min(duracion, sub.t1);
        if (u && t0s <= u.t1 + 0.05) u.t1 = t1s;
        else tramos.push({ t0: t0s, t1: t1s });
      }
    }
    /* SAFETY NET GLOBAL: solo revertimos el troceo si NO queda prácticamente
       nada (< 10 % del total). Si queda al menos un 10 %, confiamos en lo que
       el troceo eligió — Diego prefiere perder material mediocre antes que
       dejar colar escenas lejanas. */
    var durTroceo = tramos.reduce(function (a, s) { return a + (s.t1 - s.t0); }, 0);
    var durOrig = tramosSinTrocear.reduce(function (a, s) { return a + (s.t1 - s.t0); }, 0);
    if (durOrig > 1 && durTroceo < durOrig * 0.10) tramos = tramosSinTrocear;
    var res = tramos.filter(function (x) { return x.t1 - x.t0 >= minSeg; });
    res.planos = planos;
    return res;
  }

  function duracionSegmentos(segs) {
    return segs.reduce(function (a, s) { return a + (s.t1 - s.t0); }, 0);
  }

  /* ---------- máscara de logos y rótulos → cuánto recortar por cada borde ----------
     Entra una máscara pequeña (W×H, 0/1) de píxeles que parecen añadidos.
     Se agrupan en cajas (cada logo o rótulo) y, para CADA caja, se elige el borde
     más barato por el que echarla fuera del encuadre sin tocar al personaje:
     un logo arriba a la derecha se quita recortando la derecha si arriba está la
     cabeza. Si no hay forma de taparlo sin cortar al personaje, se deja estar. */
  function cajasDeMascara(mask, W, H, minArea) {
    minArea = minArea || 0.0006;
    var lab = new Int32Array(W * H), pila = new Int32Array(W * H), cajas = [], n = 0;
    for (var p0 = 0; p0 < mask.length; p0++) {
      if (!mask[p0] || lab[p0]) continue;
      n++;
      var tope = 0, area = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
      pila[tope++] = p0; lab[p0] = n;
      while (tope) {
        var p = pila[--tope], px = p % W, py = (p / W) | 0;
        area++;
        if (px < x0) x0 = px; if (px > x1) x1 = px;
        if (py < y0) y0 = py; if (py > y1) y1 = py;
        for (var dy = -1; dy <= 1; dy++) {
          var yy = py + dy; if (yy < 0 || yy >= H) continue;
          for (var dx = -1; dx <= 1; dx++) {
            var xx = px + dx; if (xx < 0 || xx >= W) continue;
            var q = yy * W + xx;
            if (mask[q] && !lab[q]) { lab[q] = n; pila[tope++] = q; }
          }
        }
      }
      var w = x1 - x0 + 1, h = y1 - y0 + 1;
      if (area < W * H * minArea) continue;                // motas sueltas
      if (area / (w * h) < 0.18) continue;                 // demasiado disperso: no es un cartel
      cajas.push({ x0: x0 / W, y0: y0 / H, x1: (x1 + 1) / W, y1: (y1 + 1) / H });
    }
    return cajas;
  }
  function insetsDeMascara(mask, W, H, cara, topes, minArea) {
    /* zoom hasta que el logo desaparezca: se permite comer hasta un 22-26 % por lado */
    topes = topes || { arriba: 0.22, abajo: 0.26, izq: 0.22, der: 0.22 };
    var aire = 0.02;
    var ins = { arriba: 0, abajo: 0, izq: 0, der: 0 };
    var cajas = cajasDeMascara(mask, W, H, minArea);
    for (var i = 0; i < cajas.length; i++) {
      var b = cajas[i];
      /* un logo es pequeño: una mancha enorme es decorado, no se persigue con zoom */
      if (b.x1 - b.x0 > 0.45 || b.y1 - b.y0 > 0.35 || (b.x1 - b.x0) * (b.y1 - b.y0) > 0.08) continue;
      var ops = [
        { lado: 'arriba', coste: b.y1, cabe: !cara || b.y1 <= cara.y0 - aire },
        { lado: 'abajo', coste: 1 - b.y0, cabe: !cara || b.y0 >= cara.y1 + aire },
        { lado: 'izq', coste: b.x1, cabe: !cara || b.x1 <= cara.x0 - aire },
        { lado: 'der', coste: 1 - b.x0, cabe: !cara || b.x0 >= cara.x1 + aire }
      ].filter(function (o) { return o.cabe && o.coste <= topes[o.lado]; });
      if (!ops.length) continue;                           // el personaje manda: este se queda
      ops.sort(function (a, c) { return a.coste - c.coste; });
      var el = ops[0];
      ins[el.lado] = Math.max(ins[el.lado], el.coste);
    }
    return ins;
  }

  /* ---------- recorte final de un vídeo ----------
     sw×sh: tamaño del vídeo. insets: lo que tapan los logos por cada borde.
     cara: caja típica del personaje {x0,y0,x1,y1} en fracción (o null).
     zoomMin: zoom obligatorio (1.05 = siempre un 5 % más cerca).
     Sale un rectángulo {x,y,w,h} en píxeles del vídeo con el aspecto pedido.
     Prioridad: el personaje entero > tapar logos > zoom mínimo. */
  function calcularRecorte(sw, sh, insets, cara, zoomMin, aspecto, caraJusta) {
    zoomMin = zoomMin || 1.05;
    caraJusta = caraJusta || cara;
    aspecto = aspecto || 16 / 9;
    var i = { arriba: insets.arriba || 0, abajo: insets.abajo || 0, izq: insets.izq || 0, der: insets.der || 0 };

    /* el recorte nunca se come al personaje (su caja justa): si un borde llega, se frena */
    if (caraJusta) {
      var aire = 0.015;
      i.arriba = Math.min(i.arriba, Math.max(0, caraJusta.y0 - aire));
      i.abajo = Math.min(i.abajo, Math.max(0, 1 - caraJusta.y1 - aire));
      i.izq = Math.min(i.izq, Math.max(0, caraJusta.x0 - aire));
      i.der = Math.min(i.der, Math.max(0, 1 - caraJusta.x1 - aire));
    }

    /* zoom obligatorio: cada eje queda como mucho en 1/zoomMin del original. Si el vídeo
       es 4:3 (o más estrecho), pasar a 16:9 ya es un zoom: no se añade más encima */
    var arS = sw / sh, zAsp = arS < aspecto ? aspecto / arS : arS / aspecto;
    var zExtra = Math.max(1, zoomMin / zAsp);
    var maxW = 1 / zExtra, maxH = 1 / zExtra;
    var w = Math.min(maxW, 1 - i.izq - i.der);
    var h = Math.min(maxH, 1 - i.arriba - i.abajo);

    /* aspecto: se recorta más el eje que sobre */
    var rw = w * sw, rh = h * sh;
    if (rw / rh > aspecto) w = (rh * aspecto) / sw;
    else h = (rw / aspecto) / sh;

    /* posición: dentro de los límites de los logos, lo más centrada en el personaje */
    var minX = i.izq, maxX = 1 - i.der - w;
    var minY = i.arriba, maxY = 1 - i.abajo - h;
    if (maxX < minX) { var mx = (minX + maxX) / 2; minX = maxX = Math.max(0, Math.min(1 - w, mx)); }
    if (maxY < minY) { var my = (minY + maxY) / 2; minY = maxY = Math.max(0, Math.min(1 - h, my)); }
    var cx = cara ? (cara.x0 + cara.x1) / 2 : 0.5;
    var cy = cara ? (cara.y0 + cara.y1) / 2 : 0.42;
    var x = Math.max(minX, Math.min(maxX, cx - w / 2));
    var y = Math.max(minY, Math.min(maxY, cy - h * 0.42));

    /* si aun así el personaje no cabe entero, manda el personaje — pero solo su caja
       justa: por un poco de aire no se destapa un logo */
    if (caraJusta) {
      if (caraJusta.x1 - caraJusta.x0 <= w) x = Math.max(Math.min(x, caraJusta.x0), caraJusta.x1 - w);
      if (caraJusta.y1 - caraJusta.y0 <= h) y = Math.max(Math.min(y, caraJusta.y0), caraJusta.y1 - h);
      /* dentro de los límites de los logos siempre que la caja justa quepa ahí */
      var loX = Math.max(minX, Math.min(maxX, x)), loY = Math.max(minY, Math.min(maxY, y));
      if (caraJusta.x0 >= loX - 0.001 && caraJusta.x1 <= loX + w + 0.001) x = loX;
      if (caraJusta.y0 >= loY - 0.001 && caraJusta.y1 <= loY + h + 0.001) y = loY;
      x = Math.max(0, Math.min(1 - w, x));
      y = Math.max(0, Math.min(1 - h, y));
    }

    return {
      x: Math.round(x * sw), y: Math.round(y * sh),
      w: Math.max(2, Math.round(w * sw / 2) * 2), h: Math.max(2, Math.round(h * sh / 2) * 2)
    };
  }

  /* ---------- identidad: la cara que más se repite es el personaje ---------- */
  function dist(a, b) {
    var s = 0;
    for (var i = 0; i < 128; i++) { var d = a[i] - b[i]; s += d * d; }
    return Math.sqrt(s);
  }
  function puntuacion(d, refs) {
    var ds = refs.map(function (r) { return dist(d, r); }).sort(function (a, b) { return a - b; });
    var k = Math.min(3, ds.length), s = 0;
    for (var i = 0; i < k; i++) s += ds[i];
    return k ? s / k : Infinity;
  }
  /* todas: [{d, peso, ref}] — peso = área de la cara; ref = viene de la foto del artista */
  function elegirIdentidad(todas, umbral) {
    umbral = umbral || 0.5;
    if (!todas.length) return null;
    var lista = todas;
    if (lista.length > 900) {                        // muestreo para no tardar
      var salto = Math.ceil(lista.length / 900);
      lista = lista.filter(function (x, i) { return x.ref || i % salto === 0; });
    }
    var hayRef = false;
    for (var h = 0; h < lista.length; h++) { if (lista[h].ref) { hayRef = true; break; } }
    var mejor = null, mejorConRef = null;
    for (var i = 0; i < lista.length; i++) {
      var a = lista[i], puntos = 0, vecinos = [];
      for (var j = 0; j < lista.length; j++) {
        if (dist(a.d, lista[j].d) <= umbral) { vecinos.push(lista[j]); puntos += (lista[j].peso || 1); }
      }
      var tieneRef = vecinos.some(function (v) { return v.ref; });
      if (tieneRef) puntos *= 3;
      if (!mejor || puntos > mejor.puntos) mejor = { puntos: puntos, vecinos: vecinos };
      if (tieneRef && (!mejorConRef || puntos > mejorConRef.puntos)) mejorConRef = { puntos: puntos, vecinos: vecinos };
    }
    /* v10.43: si el usuario dio un NOMBRE y encontramos su FOTO de referencia,
       la identidad debe ser ESA persona, aunque un co-protagonista salga más en
       la película (p.ej. Andrés Soler junto a Pedro Infante/Cantinflas, que
       aparecen más y antes ganaban la votación). Con referencia presente nos
       quedamos con el mejor grupo que la CONTENGA; sin referencia, igual que
       siempre (gana la cara más repetida). */
    if (hayRef && mejorConRef) mejor = mejorConRef;
    /* se amplía con las que de verdad se parecen (otras luces, otros ángulos) */
    var grupo = mejor.vecinos.slice();
    for (var v = 0; v < 2; v++) {
      var refs = grupo.map(function (g) { return g.d; });
      var nuevos = lista.filter(function (x) {
        return grupo.indexOf(x) < 0 && puntuacion(x.d, refs) <= umbral;
      });
      if (!nuevos.length) break;
      grupo = grupo.concat(nuevos);
    }
    if (grupo.length < 3 && !grupo.some(function (g) { return g.ref; })) return null;
    grupo.sort(function (a, b) { return (b.peso || 1) - (a.peso || 1); });
    return grupo.slice(0, 48).map(function (g) { return g.d; });
  }

  /* ---------- LETRAS EN PANTALLA: se cortan ----------
     El detector de texto devuelve un mapa de probabilidad (W×H) por fotograma.
     cajasTexto lo convierte en cajas {x0,y0,x1,y1,s} en fracción del lienzo. */
  function cajasTexto(prob, W, H, o) {
    o = o || {};
    var umbralPx = o.umbralPx == null ? 0.3 : o.umbralPx;
    var umbralCaja = o.umbralCaja == null ? 0.6 : o.umbralCaja;
    var lab = new Uint8Array(W * H), pila = new Int32Array(W * H), cajas = [];
    for (var p0 = 0; p0 < W * H; p0++) {
      if (lab[p0] || prob[p0] <= umbralPx) continue;
      var tope = 0, area = 0, suma = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
      pila[tope++] = p0; lab[p0] = 1;
      while (tope) {
        var p = pila[--tope], px = p % W, py = (p / W) | 0;
        area++; suma += prob[p];
        if (px < x0) x0 = px; if (px > x1) x1 = px;
        if (py < y0) y0 = py; if (py > y1) y1 = py;
        if (px > 0 && !lab[p - 1] && prob[p - 1] > umbralPx) { lab[p - 1] = 1; pila[tope++] = p - 1; }
        if (px < W - 1 && !lab[p + 1] && prob[p + 1] > umbralPx) { lab[p + 1] = 1; pila[tope++] = p + 1; }
        if (py > 0 && !lab[p - W] && prob[p - W] > umbralPx) { lab[p - W] = 1; pila[tope++] = p - W; }
        if (py < H - 1 && !lab[p + W] && prob[p + W] > umbralPx) { lab[p + W] = 1; pila[tope++] = p + W; }
      }
      var w = x1 - x0 + 1, h = y1 - y0 + 1;
      if (area < 6 || Math.min(w, h) < 2) continue;
      var s = suma / area;
      if (s < umbralCaja) continue;
      /* el detector marca el texto "encogido": se ensancha como hace el OCR original */
      var d = (w * h * 1.5) / (2 * (w + h));
      cajas.push({
        x0: Math.max(0, x0 - d) / W, y0: Math.max(0, y0 - d) / H,
        x1: Math.min(W, x1 + 1 + d) / W, y1: Math.min(H, y1 + 1 + d) / H, s: s
      });
    }
    return cajas;
  }

  /* ¿esta caja es "letras" que obligan a cortar? (no motas ni texto diminuto del decorado)
     ar = ancho/alto del vídeo */
  function cajaEsLetra(c, ar) {
    var w = c.x1 - c.x0, h = c.y1 - c.y0;
    if ((c.s || 0) < 0.6) return false;
    if (h < 0.028) return false;                       // texto enano (camisetas, carteles lejanos)
    if (w * (ar || 16 / 9) < h * 1.4 && h < 0.07) return false;   // no parece una línea de texto
    return true;
  }
  function firmaLetras(cajas, ar) {
    var celdas = {};
    (cajas || []).forEach(function (c) {
      if (!cajaEsLetra(c, ar)) return;
      for (var gy = Math.floor(c.y0 * 9); gy <= Math.min(8, Math.floor(c.y1 * 9 - 1e-6)); gy++)
        for (var gx = Math.floor(c.x0 * 16); gx <= Math.min(15, Math.floor(c.x1 * 16 - 1e-6)); gx++) celdas[gy * 16 + gx] = 1;
    });
    return Object.keys(celdas).sort().join(',');
  }

  /* puntos: [{t, cajas, principal, corte}] ordenados por t (muestras normales + submuestras
     alrededor de donde aparecen o desaparecen letras).
     1) lo que está SIEMPRE en el mismo sitio (nombre del canal, marca de agua) es un logo:
        no corta, se tapa con zoom ('fijas');
     2) todo lo demás que sea letras → se quita desde el último punto limpio antes
        hasta el primer punto limpio después. */
  function analizarLetras(puntos, duracion, ar, bordes) {
    bordes = (bordes || []).slice().sort(function (a, b) { return a - b; });
    var GW = 64, GH = 36, N = GW * GH;
    var cuenta = new Float32Array(N), primera = new Float32Array(N), ultima = new Float32Array(N);
    var nPl = new Int32Array(N), ultPl = new Int32Array(N);
    for (var q = 0; q < N; q++) { primera[q] = Infinity; ultima[q] = -Infinity; ultPl[q] = -1; }
    var principales = puntos.filter(function (p) { return p.principal; });
    var plano = 0;
    principales.forEach(function (p, i) {
      if (i > 0 && p.corte) plano++;
      var marca = new Uint8Array(N);
      (p.cajas || []).forEach(function (c) {
        if ((c.s || 0) < 0.5) return;
        for (var gy = Math.floor(c.y0 * GH); gy <= Math.min(GH - 1, Math.floor(c.y1 * GH - 1e-6)); gy++)
          for (var gx = Math.floor(c.x0 * GW); gx <= Math.min(GW - 1, Math.floor(c.x1 * GW - 1e-6)); gx++) marca[gy * GW + gx] = 1;
      });
      for (var k = 0; k < N; k++) {
        if (!marca[k]) continue;
        cuenta[k]++;
        if (p.t < primera[k]) primera[k] = p.t;
        if (p.t > ultima[k]) ultima[k] = p.t;
        if (ultPl[k] !== plano) { nPl[k]++; ultPl[k] = plano; }
      }
    });
    var nP = principales.length, nPlanos = plano + 1;
    var fijas = new Uint8Array(N);
    for (var f = 0; f < N; f++) {
      if (cuenta[f] >= Math.max(3, nP * 0.35) && (ultima[f] - primera[f]) >= duracion * 0.6 &&
          (nPlanos < 3 || nPl[f] >= Math.max(2, nPlanos * 0.3))) fijas[f] = 1;
    }
    function esFija(c) {
      var tot = 0, fij = 0;
      for (var gy = Math.floor(c.y0 * GH); gy <= Math.min(GH - 1, Math.floor(c.y1 * GH - 1e-6)); gy++)
        for (var gx = Math.floor(c.x0 * GW); gx <= Math.min(GW - 1, Math.floor(c.x1 * GW - 1e-6)); gx++) { tot++; fij += fijas[gy * GW + gx]; }
      return tot > 0 && fij / tot >= 0.5;
    }
    /* LETRAS PUESTAS ENCIMA vs letras DEL DECORADO (etiquetas de botellas, carteles, camisetas):
       las puestas encima (títulos, rótulos, créditos, marcas de agua, letras de canción)
       aparecen o desaparecen SIN que cambie el plano, o siguen igual al cambiar de plano, o
       salen al empezar el vídeo, o son grandes. Las del decorado nacen y mueren con su plano
       (o entran porque la cámara se mueve). Solo las puestas encima obligan a cortar. */
    var cand = puntos.map(function (p) {
      return (p.cajas || []).filter(function (c) {
        /* pegada al borde del cuadro = decorado (los títulos siempre dejan margen) */
        return cajaEsLetra(c, ar) && !esFija(c) && c.x0 > 0.012 && c.x1 < 0.988 && c.y1 < 0.99;
      });
    });
    function iou(a, b) {
      var ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)), iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
      var i = ix * iy, u = (a.x1 - a.x0) * (a.y1 - a.y0) + (b.x1 - b.x0) * (b.y1 - b.y0) - i;
      return u > 0 ? i / u : 0;
    }
    var pistas = [];
    cand.forEach(function (lista, i) {
      lista.forEach(function (c) {
        var mejor = null, mv = 0.25;
        pistas.forEach(function (pi) {
          var ult = pi.items[pi.items.length - 1];
          if (ult.i === i || puntos[i].t - puntos[ult.i].t > 1.8) return;
          var v = iou(ult.c, c);
          if (v > mv) { mv = v; mejor = pi; }
        });
        if (mejor) mejor.items.push({ i: i, c: c });
        else pistas.push({ items: [{ i: i, c: c }] });
      });
    });
    function planoDe(t) {
      var s0 = 0, s1 = duracion;
      for (var k = 0; k < bordes.length; k++) { if (bordes[k] <= t) s0 = bordes[k]; else { s1 = bordes[k]; break; } }
      return { s0: s0, s1: s1 };
    }
    /* ¿el fondo (fuera de la caja) sigue igual entre dos muestras? = no se movió la cámara */
    function fondoIgual(ia, ib, c) {
      var ma = puntos[ia] && puntos[ia].mini, mb = puntos[ib] && puntos[ib].mini;
      if (!ma || !mb || ma.length !== 576 || mb.length !== 576) return false;
      var ds = [];
      for (var y = 0; y < 18; y++) for (var x = 0; x < 32; x++) {
        var cx = (x + 0.5) / 32, cy = (y + 0.5) / 18;
        if (cx >= c.x0 - 0.04 && cx <= c.x1 + 0.04 && cy >= c.y0 - 0.06 && cy <= c.y1 + 0.06) continue;
        ds.push(ma[y * 32 + x] - mb[y * 32 + x]);
      }
      if (ds.length < 100) return false;
      var o = ds.slice().sort(function (p, q) { return p - q; }), med = o[o.length >> 1], ig = 0;
      for (var k = 0; k < ds.length; k++) if (Math.abs(ds[k] - med) < 12) ig++;
      return ig / ds.length >= 0.6;
    }
    function principalAntes(i, s0) {
      for (var k = i - 1; k >= 0; k--) { if (puntos[k].t < s0) return -1; if (puntos[k].principal) return k; }
      return -1;
    }
    function principalDespues(i, s1) {
      for (var k = i + 1; k < puntos.length; k++) { if (puntos[k].t >= s1) return -1; if (puntos[k].principal) return k; }
      return -1;
    }
    function principalEn(items, desdeFin) {
      var arr = desdeFin ? items.slice().reverse() : items;
      for (var k = 0; k < arr.length; k++) if (puntos[arr[k].i].principal) return arr[k].i;
      return -1;
    }
    var marcados = puntos.map(function () { return false; });
    pistas.forEach(function (pi) {
      var iA = pi.items[0].i, iB = pi.items[pi.items.length - 1].i;
      var tA = puntos[iA].t, tB = puntos[iB].t;
      var encima = false;
      if (tA < 1.5) encima = true;                                            // título al empezar
      pi.items.forEach(function (it) { if (it.c.y1 - it.c.y0 >= 0.08 && it.c.x1 - it.c.x0 >= 0.3) encima = true; });   // letras grandes
      if (!encima) for (var k = 0; k < bordes.length; k++) if (bordes[k] > tA && bordes[k] <= tB) { encima = true; break; }   // sigue tras un corte
      /* para "aparece/desaparece sin cambiar el plano" hace falta una línea de texto de verdad
         (ancha o alta): las etiquetas pequeñas del decorado a veces se detectan a ratos */
      var maxW = 0, maxH = 0;
      pi.items.forEach(function (it) { maxW = Math.max(maxW, it.c.x1 - it.c.x0); maxH = Math.max(maxH, it.c.y1 - it.c.y0); });
      var linea = maxW >= 0.12 || maxH >= 0.06;
      if (!encima && linea) {
        var pa = planoDe(tA), antes = principalAntes(iA, pa.s0), conA = principalEn(pi.items, false);
        if (antes >= 0 && tA - pa.s0 >= 0.6 && conA >= 0 && fondoIgual(antes, conA, pi.items[0].c)) encima = true;   // aparece sin cambiar el plano
      }
      if (!encima && linea) {
        var pb = planoDe(tB), despues = principalDespues(iB, pb.s1), conB = principalEn(pi.items, true);
        if (despues >= 0 && pb.s1 - tB >= 0.6 && conB >= 0 && fondoIgual(conB, despues, pi.items[pi.items.length - 1].c)) encima = true;   // desaparece sin cambiar el plano
      }
      /* una detección suelta (un solo instante) no basta, salvo títulos grandes o del principio */
      var nPrin = pi.items.filter(function (it) { return puntos[it.i].principal; }).length;
      var grande = pi.items.some(function (it) { return it.c.y1 - it.c.y0 >= 0.08 && it.c.x1 - it.c.x0 >= 0.3; });
      if (encima && nPrin < 2 && !grande && tA >= 1.5) encima = false;
      pi.encima = encima;
      if (encima) pi.items.forEach(function (it) { marcados[it.i] = true; });
    });
    var quitar = [];
    for (var i = 0; i < puntos.length; i++) {
      if (!marcados[i]) continue;
      var j = i;
      while (j + 1 < puntos.length && marcados[j + 1]) j++;
      var t0 = i > 0 ? puntos[i - 1].t : 0;
      var t1 = j < puntos.length - 1 ? puntos[j + 1].t : duracion;
      var u = quitar[quitar.length - 1];
      if (u && t0 <= u.t1) u.t1 = Math.max(u.t1, t1);
      else quitar.push({ t0: t0, t1: t1 });
      i = j;
    }
    return { quitar: quitar, fijas: fijas, GW: GW, GH: GH, marcados: marcados, pistas: pistas };
  }

  /* tramos menos intervalos a quitar; los trozos que quedan muy cortos se tiran */
  function restarIntervalos(segs, quitar, minSeg) {
    minSeg = minSeg == null ? 1.0 : minSeg;
    var res = [];
    segs.forEach(function (s) {
      var trozos = [{ t0: s.t0, t1: s.t1 }];
      quitar.forEach(function (q) {
        var nuevos = [];
        trozos.forEach(function (tz) {
          if (q.t1 <= tz.t0 || q.t0 >= tz.t1) { nuevos.push(tz); return; }
          if (q.t0 > tz.t0) nuevos.push({ t0: tz.t0, t1: q.t0 });
          if (q.t1 < tz.t1) nuevos.push({ t0: q.t1, t1: tz.t1 });
        });
        trozos = nuevos;
      });
      trozos.forEach(function (tz) { if (tz.t1 - tz.t0 >= minSeg) res.push(tz); });
    });
    if (segs.planos) res.planos = segs.planos;
    return res;
  }

  function escribirDuracion(seg) {
    seg = Math.max(0, Math.round(seg));
    var m = Math.floor(seg / 60), s = seg % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  var api = {
    planSegmentos: planSegmentos, planPorPlanos: planPorPlanos, duracionSegmentos: duracionSegmentos,
    insetsDeMascara: insetsDeMascara, calcularRecorte: calcularRecorte,
    dist: dist, puntuacion: puntuacion, elegirIdentidad: elegirIdentidad,
    escribirDuracion: escribirDuracion,
    cajasTexto: cajasTexto, cajaEsLetra: cajaEsLetra, firmaLetras: firmaLetras,
    analizarLetras: analizarLetras, restarIntervalos: restarIntervalos,
    cajasDeMascara: cajasDeMascara
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  raiz.LogicaEscenas = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

