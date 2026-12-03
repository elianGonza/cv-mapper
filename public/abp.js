/* =====================================================================
   abp.js — Sistema Inteligente de Auditoría de Talento (Proyecto ABP)
   Paso 1: vacantes por API + 5 expedientes (CV + certificado con Visión IA)
   Paso 2: mesa de evaluación 1 a 1 (4 filtros + confirmación humana)
   Paso 3: podio, mapa 2D, panel forense y auditoría ética
   La API key NUNCA está aquí: solo se llama a /api/... del propio servidor.
   ===================================================================== */
(function () {
  "use strict";

  const CLAVE_GUARDADO = "abp_auditoria_talento_v1";
  const TIMEOUT_MS = 120000;
  const $ = (id) => document.getElementById(id);
  const esc = (t) =>
    String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (v) => (v === null || v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v));
  const fmtUSD = (v) => (num(v) === null ? "No informado" : "USD " + Number(v).toLocaleString("es-PY"));
  const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ------------------------------------------------------------------ */
  /* Estado (se guarda en el navegador para no perder el avance)          */
  /* ------------------------------------------------------------------ */
  const estadoInicial = () => ({
    vacantes: [],
    infoVacantes: null,
    vacanteId: null,
    candidatos: [1, 2, 3, 4, 5].map((n) => ({
      n, nombre: "", archivoCV: "", texto: "", datos: null,
      certNombre: "", certDataURL: "", vision: null,
      evaluacion: null, confirmado: false, nota: "",
    })),
    actual: 0,
    confirmados: [],
    etica: {},
    umbralX: 60,
  });

  let estado = cargarEstado();
  const ocupado = new Set(); // candidatos que se están procesando

  function cargarEstado() {
    try {
      const guardado = JSON.parse(localStorage.getItem(CLAVE_GUARDADO));
      if (guardado && Array.isArray(guardado.candidatos) && guardado.candidatos.length === 5) {
        return Object.assign(estadoInicial(), guardado);
      }
    } catch { /* sin datos guardados */ }
    return estadoInicial();
  }

  function guardar() {
    try {
      localStorage.setItem(CLAVE_GUARDADO, JSON.stringify(estado));
    } catch {
      // Si el navegador no tiene espacio, guardamos sin las imágenes
      try {
        const liviano = JSON.parse(JSON.stringify(estado));
        liviano.candidatos.forEach((c) => (c.certDataURL = ""));
        localStorage.setItem(CLAVE_GUARDADO, JSON.stringify(liviano));
      } catch { /* almacenamiento no disponible */ }
    }
  }

  const vacanteActual = () => estado.vacantes.find((v) => v.id === estado.vacanteId) || null;
  const nombreDe = (c) => c.nombre || (c.datos && c.datos.nombre) || `Candidato ${c.n}`;

  /* ------------------------------------------------------------------ */
  /* Mensajes y llamadas al servidor                                     */
  /* ------------------------------------------------------------------ */
  function aviso(tipo, titulo, texto = "") {
    const caja = document.createElement("div");
    caja.className = `mensaje mensaje--${tipo}`;
    caja.innerHTML = `<strong>${esc(titulo)}</strong>${esc(texto)}
      <button class="mensaje__cerrar" type="button" aria-label="Cerrar">×</button>`;
    caja.querySelector("button").addEventListener("click", () => caja.remove());
    $("mensajes").appendChild(caja);
    setTimeout(() => caja.remove(), tipo === "error" ? 12000 : 5000);
  }

  async function api(ruta, opciones = {}) {
    const control = new AbortController();
    const temporizador = setTimeout(() => control.abort(), TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(ruta, { ...opciones, signal: control.signal });
    } catch (e) {
      if (e.name === "AbortError") throw new Error("La IA tardó demasiado en responder. Intentá de nuevo.");
      throw new Error("No se pudo conectar con el servidor. ¿Está corriendo uvicorn?");
    } finally {
      clearTimeout(temporizador);
    }
    let datos = null;
    try { datos = await resp.json(); } catch { /* respuesta sin JSON */ }
    if (!resp.ok) {
      let detalle = datos && datos.detail;
      if (Array.isArray(detalle)) detalle = "Faltan datos o tienen un formato inválido: " + detalle.map((d) => d.loc?.slice(-1)[0]).join(", ");
      throw new Error(detalle || `Error del servidor (${resp.status}).`);
    }
    return datos;
  }

  const postJSON = (ruta, cuerpo) =>
    api(ruta, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cuerpo) });

  async function verificarServidor() {
    const pildora = $("estadoServidor");
    try {
      const r = await api("/api/health");
      pildora.textContent = r.clave_configurada ? `Servidor OK · ${r.modelo_llm}` : "Falta GEMINI_API_KEY en .env";
      pildora.className = "pildora " + (r.clave_configurada ? "pildora--ok" : "pildora--aviso");
    } catch {
      pildora.textContent = "Servidor desconectado";
      pildora.className = "pildora pildora--error";
    }
  }

  /* ------------------------------------------------------------------ */
  /* Navegación entre pasos                                              */
  /* ------------------------------------------------------------------ */
  function mostrarPaso(n) {
    document.querySelectorAll(".pasos__item").forEach((b) => b.classList.toggle("activo", b.dataset.paso === String(n)));
    [1, 2, 3].forEach((i) => ($("vista" + i).hidden = i !== n));
    if (n === 2) renderMesa();
    if (n === 3) renderResultados();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /* ================================================================== */
  /* PASO 1 · VACANTES                                                   */
  /* ================================================================== */
  async function sincronizarVacantes() {
    const btn = $("btnSincronizar");
    btn.disabled = true;
    btn.textContent = "⏳ Sincronizando…";
    try {
      const r = await api("/api/vacantes?refrescar=true");
      estado.vacantes = r.vacantes || [];
      estado.infoVacantes = { fuente: r.fuente, normalizado_por: r.normalizado_por, sincronizado: r.sincronizado };
      if (!vacanteActual()) estado.vacanteId = estado.vacantes[0] ? estado.vacantes[0].id : null;
      guardar();
      renderVacantes();
      if (r.aviso) aviso("aviso", "Atención", r.aviso);
      else aviso("exito", "Vacantes sincronizadas", `${estado.vacantes.length} vacantes desde ${r.fuente}.`);
    } catch (e) {
      aviso("error", "No se pudieron sincronizar las vacantes", e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "🔄 Sincronizar Vacantes Reales";
    }
  }

  function renderVacantes() {
    const info = estado.infoVacantes;
    $("infoVacantes").textContent = info
      ? `Fuente: ${info.fuente} · Normalizado por: ${info.normalizado_por}${info.sincronizado ? " · " + info.sincronizado : ""}`
      : "";
    if (!estado.vacantes.length) return;
    $("gridVacantes").innerHTML = estado.vacantes.map((v) => `
      <button type="button" class="vacante ${v.id === estado.vacanteId ? "seleccionada" : ""}" data-id="${esc(v.id)}">
        <span class="vacante__fuente">${esc(v.fuente || "")}</span>
        <strong class="vacante__titulo">${esc(v.titulo)}</strong>
        <span class="vacante__empresa">${esc(v.empresa || "")} · ${esc(v.modalidad || "")}</span>
        <span class="vacante__datos">
          <span>Exp. mín: <b>${num(v.experiencia_minima_anios) ?? "—"} años</b>${v.experiencia_estimada ? " (estimado)" : ""}</span>
          <span>Tope: <b>${esc(fmtUSD(v.presupuesto_max_usd))}</b></span>
        </span>
        <span class="chips">${(v.requisitos || []).map((q) => `<span class="chip">${esc(q)}</span>`).join("")}</span>
        ${v.id === estado.vacanteId ? '<span class="vacante__check">✓ Vacante elegida</span>' : ""}
      </button>`).join("");
  }

  function elegirVacante(id) {
    if (id === estado.vacanteId) return;
    const hayEvaluaciones = estado.candidatos.some((c) => c.evaluacion);
    if (hayEvaluaciones && !window.confirm("Cambiar la vacante borra las evaluaciones y la lista de confirmados. ¿Continuar?")) return;
    estado.vacanteId = id;
    estado.candidatos.forEach((c) => { c.evaluacion = null; c.confirmado = false; c.nota = ""; });
    estado.confirmados = [];
    estado.etica = {};
    guardar();
    renderVacantes();
  }

  /* ================================================================== */
  /* PASO 1 · EXPEDIENTES                                                */
  /* ================================================================== */
  function estadoExpediente(c) {
    if (ocupado.has(c.n)) return { clase: "proceso", texto: "Procesando…" };
    if (c.datos && c.vision) return c.vision.alerta
      ? { clase: "alerta", texto: "Completo · alerta visual" }
      : { clase: "ok", texto: "Completo" };
    if (c.texto || c.certDataURL) return { clase: "pendiente", texto: "Incompleto" };
    return { clase: "vacio", texto: "Sin archivos" };
  }

  function renderExpedientes() {
    $("listaExpedientes").innerHTML = estado.candidatos.map((c, i) => {
      const est = estadoExpediente(c);
      const d = c.datos;
      const v = c.vision;
      return `
      <article class="expediente expediente--${est.clase}">
        <header class="expediente__cab">
          <span class="paso">${c.n}</span>
          <input type="text" class="expediente__nombre" data-i="${i}" data-campo="nombre"
                 value="${esc(c.nombre)}" placeholder="Nombre del candidato">
          <span class="estado estado--${est.clase}">${est.texto}</span>
        </header>

        <div class="expediente__archivos">
          <label class="mini-carga ${c.archivoCV ? "cargado" : ""}">
            <span>📄 CV</span><em>${esc(c.archivoCV || "Elegir PDF o Word")}</em>
            <input type="file" accept=".pdf,.docx" data-i="${i}" data-tipo="cv" hidden>
          </label>
          <label class="mini-carga ${c.certNombre ? "cargado" : ""}">
            <span>🖼 Certificado</span><em>${esc(c.certNombre || "Elegir JPG o PNG")}</em>
            <input type="file" accept="image/png,image/jpeg" data-i="${i}" data-tipo="cert" hidden>
          </label>
        </div>

        ${d ? `
        <div class="expediente__datos">
          <label>Años de experiencia <input type="number" step="0.5" min="0" data-i="${i}" data-campo="anios" value="${num(d.anios_experiencia) ?? ""}"></label>
          <label>Pretensión (USD/mes) <input type="number" step="50" min="0" data-i="${i}" data-campo="salario" value="${num(d.salario_pretendido_usd) ?? ""}"></label>
          <small class="meta">Origen de los números: ${esc(d.origen_numeros || "manual")}. Podés corregirlos.</small>
          <details><summary>Experiencia real (lo que usará la búsqueda semántica)</summary>
            <textarea rows="3" data-i="${i}" data-campo="experiencia">${esc(d.experiencia_real)}</textarea>
          </details>
        </div>` : ""}

        ${c.certDataURL || v ? `
        <div class="expediente__vision">
          ${c.certDataURL ? `<img src="${c.certDataURL}" alt="Certificado de ${esc(nombreDe(c))}" class="miniatura">` : ""}
          <div class="vision">
            ${v ? `
              <div class="vision__cab">
                <strong>👁 Visión IA</strong>
                <span class="badge ${v.alerta ? "badge--mal" : "badge--bien"}">Integridad ${v.score_integridad}/100</span>
              </div>
              ${v.discrepancias_detectadas.length
                ? `<ul class="discrepancias">${v.discrepancias_detectadas.map((x) => `<li><b>${esc(x.tipo || "alerta")}:</b> ${esc(x.detalle)}</li>`).join("")}</ul>`
                : `<p class="bien">Sin discrepancias: el certificado respalda lo declarado en el CV.</p>`}
              <details><summary>Lo que leyó la IA en la imagen</summary>${lecturaImagen(v.lectura_imagen)}</details>
            ` : `<p class="meta">${c.texto ? "Listo para analizar." : "Falta el CV para poder comparar."}</p>`}
            ${c.texto && c.certDataURL ? `<button type="button" class="btn btn--enlace" data-i="${i}" data-accion="vision">${v ? "Re-analizar certificado" : "Analizar con Visión IA"}</button>` : ""}
          </div>
        </div>` : ""}
      </article>`;
    }).join("");

    const completos = estado.candidatos.filter((c) => c.datos && c.vision).length;
    $("resumenExpedientes").textContent = `Expedientes completos: ${completos} / 5` + (vacanteActual() ? "" : " · Falta elegir la vacante");
  }

  function lecturaImagen(l) {
    if (!l || !Object.keys(l).length) return "<p class='meta'>Sin datos.</p>";
    const etiquetas = { tipo_documento: "Tipo", institucion: "Institución", titulo_o_curso: "Título / curso",
                        titular: "Titular", fecha: "Fecha", carga_horaria: "Carga horaria" };
    return `<dl class="lectura">${Object.entries(etiquetas).map(([k, t]) => l[k] ? `<dt>${t}</dt><dd>${esc(l[k])}</dd>` : "").join("")}</dl>`;
  }

  async function cargarCV(i, archivo, analizar = true) {
    const c = estado.candidatos[i];
    if (!/\.(pdf|docx)$/i.test(archivo.name)) {
      aviso("error", "Formato no válido", `"${archivo.name}": el CV debe ser PDF o Word (.docx).`);
      return;
    }
    ocupado.add(c.n); renderExpedientes();
    try {
      const fd = new FormData();
      fd.append("archivo", archivo);
      const t = await api("/api/extraer-texto", { method: "POST", body: fd });
      const d = await postJSON("/api/extraer-datos-cv", { texto_cv: t.texto });
      Object.assign(c, { archivoCV: archivo.name, texto: t.texto, datos: d, vision: null, evaluacion: null, confirmado: false });
      if (!c.nombre && d.nombre) c.nombre = d.nombre;
      quitarDeConfirmados(i);
      guardar();
    } catch (e) {
      aviso("error", `CV del candidato ${c.n}`, e.message);
    } finally {
      ocupado.delete(c.n); renderExpedientes();
    }
    if (analizar && c.texto && c.certDataURL) await analizarVision(i);
  }

  async function cargarCertificado(i, archivo, analizar = true) {
    const c = estado.candidatos[i];
    if (!/^image\/(png|jpe?g)$/i.test(archivo.type)) {
      aviso("error", "Formato no válido", `"${archivo.name}": el certificado debe ser una imagen JPG o PNG.`);
      return;
    }
    if (archivo.size > 5 * 1024 * 1024) {
      aviso("error", "Imagen muy pesada", "El certificado no puede superar los 5 MB.");
      return;
    }
    c.certDataURL = await new Promise((ok, mal) => {
      const lector = new FileReader();
      lector.onload = () => ok(lector.result);
      lector.onerror = mal;
      lector.readAsDataURL(archivo);
    });
    Object.assign(c, { certNombre: archivo.name, vision: null, evaluacion: null, confirmado: false });
    quitarDeConfirmados(i);
    guardar();
    renderExpedientes();
    if (analizar && c.texto) await analizarVision(i);
  }

  async function analizarVision(i) {
    const c = estado.candidatos[i];
    if (!c.texto || !c.certDataURL) return;
    ocupado.add(c.n); renderExpedientes();
    try {
      const blob = await (await fetch(c.certDataURL)).blob();
      const fd = new FormData();
      fd.append("imagen", blob, c.certNombre || "certificado.png");
      fd.append("texto_cv", c.texto);
      fd.append("nombre", nombreDe(c));
      c.vision = await api("/api/analizar-certificado", { method: "POST", body: fd });
      c.evaluacion = null;
      guardar();
      if (c.vision.alerta) aviso("aviso", `Alerta visual · ${nombreDe(c)}`, c.vision.discrepancias_detectadas.map((x) => x.detalle).join(" "));
    } catch (e) {
      aviso("error", `Visión IA · candidato ${c.n}`, e.message);
    } finally {
      ocupado.delete(c.n); renderExpedientes();
    }
  }

  async function cargaMasiva(archivos) {
    const lista = [...archivos].map((f) => ({ f, n: parseInt((f.name.match(/^\s*(\d)/) || [])[1], 10) }));
    const invalidos = lista.filter((x) => !(x.n >= 1 && x.n <= 5));
    if (invalidos.length) {
      aviso("aviso", "Archivos sin número", invalidos.map((x) => x.f.name).join(", ") + " · el nombre debe empezar con 1_ a 5_.");
    }
    const validos = lista.filter((x) => x.n >= 1 && x.n <= 5);
    // Primero las imágenes y después los CV: así la Visión IA corre una sola vez por candidato
    for (const x of validos.filter((x) => x.f.type.startsWith("image/"))) await cargarCertificado(x.n - 1, x.f, false);
    for (const x of validos.filter((x) => !x.f.type.startsWith("image/"))) await cargarCV(x.n - 1, x.f, true);
    aviso("exito", "Carga terminada", `${validos.length} archivos procesados.`);
  }

  function editarCampo(i, campo, valor) {
    const c = estado.candidatos[i];
    if (campo === "nombre") c.nombre = valor.trim();
    if (c.datos) {
      if (campo === "anios") c.datos.anios_experiencia = num(valor);
      if (campo === "salario") c.datos.salario_pretendido_usd = num(valor);
      if (campo === "experiencia") c.datos.experiencia_real = valor;
      if (["anios", "salario", "experiencia"].includes(campo)) c.datos.origen_numeros = "corregido por el analista";
    }
    if (campo !== "nombre" && c.evaluacion) {
      c.evaluacion = null; c.confirmado = false; quitarDeConfirmados(i);
    }
    guardar();
  }

  /* ================================================================== */
  /* PASO 2 · MESA DE EVALUACIÓN 1 A 1                                   */
  /* ================================================================== */
  function quitarDeConfirmados(i) {
    estado.confirmados = estado.confirmados.filter((x) => x !== i);
    estado.candidatos[i].confirmado = false;
  }

  function renderMesa() {
    const vac = vacanteActual();
    $("vacanteMesa").innerHTML = vac
      ? `Vacante: <strong>${esc(vac.titulo)}</strong> · Exp. mín. ${num(vac.experiencia_minima_anios) ?? "—"} años · Tope ${esc(fmtUSD(vac.presupuesto_max_usd))}`
      : "⚠️ Todavía no elegiste una vacante en el Paso 1.";
    $("contadorConfirmados").textContent = `${estado.confirmados.length} / 5`;

    $("tabsCandidatos").innerHTML = estado.candidatos.map((c, i) => `
      <button type="button" class="tab ${i === estado.actual ? "activa" : ""} ${c.confirmado ? "hecha" : ""}" data-i="${i}">
        ${c.confirmado ? "✓ " : ""}${c.n}. ${esc(nombreDe(c))}
      </button>`).join("");

    const c = estado.candidatos[estado.actual];
    $("nombreEvaluando").textContent = nombreDe(c);

    const faltantes = [];
    if (!vac) faltantes.push("elegir la vacante");
    if (!c.datos) faltantes.push("cargar el CV");
    if (!c.vision) faltantes.push("cargar y analizar el certificado");
    $("avisoMesa").hidden = !faltantes.length;
    $("avisoMesa").textContent = faltantes.length ? `Para evaluar a este candidato falta: ${faltantes.join(", ")} (Paso 1).` : "";
    $("btnEvaluar").disabled = !!faltantes.length || ocupado.has("mesa");
    $("btnEvaluar").textContent = c.evaluacion ? "↻ Volver a ejecutar los 4 filtros" : "▶ Ejecutar los 4 filtros";

    marcarChips(c.evaluacion ? 4 : 0);
    $("cascada").innerHTML = c.evaluacion ? [1, 2, 3, 4].map((f) => tarjetaFiltro(f, c.evaluacion)).join("") : "";
    $("confirmacion").hidden = !c.evaluacion || c.confirmado;
    $("notaManual").value = c.nota || "";
    if (c.evaluacion && c.confirmado) {
      $("cascada").insertAdjacentHTML("beforeend", `<p class="bien">✓ Este candidato ya está confirmado en la lista.</p>`);
    }
    renderConfirmados();
  }

  function marcarChips(hasta) {
    document.querySelectorAll(".chip-filtro").forEach((ch) => ch.classList.toggle("encendido", Number(ch.dataset.f) <= hasta));
  }

  function claseEtiqueta(et) {
    return { "Entrevistar ya": "bien", "Potencial / formar": "info", "Revisar manualmente": "alerta", "Descartado": "mal" }[et] || "info";
  }

  function tarjetaFiltro(f, ev) {
    if (f === 1) {
      const fi = ev.filtro1_integridad;
      const malo = fi.score < 30;
      return `<div class="filtro ${malo ? "filtro--mal" : ""}">
        <div class="filtro__cab"><span>👁 Filtro 1 · IA de Visión (texto del CV vs. imagen del certificado)</span>
          <b class="${malo ? "txt-mal" : "txt-bien"}">Integridad: ${fi.score}/100</b></div>
        ${fi.discrepancias.length
          ? `<p class="txt-mal"><b>ALERTA ROJA VISUAL:</b> ${fi.discrepancias.map((d) => esc(d.detalle)).join(" ")}</p>`
          : `<p>${esc(fi.resumen || "Sin discrepancias.")}</p>`}
      </div>`;
    }
    if (f === 2) {
      const r = ev.filtro2_reglas;
      return `<div class="filtro ${r.score < 50 ? "filtro--mal" : ""}">
        <div class="filtro__cab"><span>🧮 Filtro 2 · Reglas duras en código puro (sin LLM)</span>
          <b class="${r.score === 100 ? "txt-bien" : r.score === 0 ? "txt-mal" : "txt-aviso"}">Score reglas: ${r.score}/100</b></div>
        <div class="reglas">
          <span class="${r.puntos_anios ? "" : "falla"}">Experiencia: ${esc(r.detalle_anios)} · <b>${r.puntos_anios} pts</b></span>
          <span class="${r.puntos_salario ? "" : "falla"}">Salario: ${esc(r.detalle_salario)} · <b>${r.puntos_salario} pts</b></span>
        </div>
      </div>`;
    }
    if (f === 3) {
      const s = ev.filtro3_semantico;
      return `<div class="filtro">
        <div class="filtro__cab"><span>🧭 Filtro 3 · Búsqueda semántica (similitud coseno RAG)</span>
          <b>Match vectorial: ${s.score}%</b></div>
        <div class="barra barra--sem"><i style="width:${Math.max(0, Math.min(100, s.score))}%"></i></div>
        <details><summary>Texto anonimizado que se vectorizó (${s.dimensiones} dimensiones)</summary><p class="meta">${esc(s.texto_anonimizado)}</p></details>
      </div>`;
    }
    const cls = claseEtiqueta(ev.etiqueta);
    return `<div class="filtro filtro--final">
      <div class="filtro__cab"><span>✨ Filtro 4 · Dictamen explicable (LLM) &amp; score ponderado</span>
        <b class="score-final txt-${cls}">Score final: ${ev.score_final}/100</b></div>
      <p><span class="etiqueta-dec etiqueta-dec--${cls}">${esc(ev.etiqueta)}</span> ${esc(ev.filtro4_dictamen.texto)}</p>
      <small class="meta">${esc(ev.formula)} · Dictamen: ${esc(ev.filtro4_dictamen.origen)}</small>
    </div>`;
  }

  async function evaluarActual() {
    const i = estado.actual;
    const c = estado.candidatos[i];
    const vac = vacanteActual();
    if (!vac || !c.datos || !c.vision) return;
    ocupado.add("mesa");
    $("btnEvaluar").disabled = true;
    $("btnEvaluar").textContent = "⏳ Ejecutando filtros…";
    $("cascada").innerHTML = "";
    $("confirmacion").hidden = true;
    marcarChips(0);
    try {
      const ev = await postJSON("/api/evaluar-candidato", {
        vacante: {
          id: vac.id, titulo: vac.titulo, empresa: vac.empresa || "", resumen: vac.resumen || "",
          requisitos: vac.requisitos || [], experiencia_minima_anios: num(vac.experiencia_minima_anios),
          presupuesto_max_usd: num(vac.presupuesto_max_usd),
        },
        candidato: {
          nombre: nombreDe(c), anios_experiencia: num(c.datos.anios_experiencia),
          salario_pretendido_usd: num(c.datos.salario_pretendido_usd),
          experiencia_real: c.datos.experiencia_real || c.texto,
        },
        integridad: {
          score_integridad: c.vision.score_integridad,
          discrepancias_detectadas: c.vision.discrepancias_detectadas,
          resumen: c.vision.resumen || "",
        },
      });
      c.evaluacion = ev;
      c.confirmado = false;
      quitarDeConfirmados(i);
      guardar();
      // Cascada visual: los filtros aparecen uno por uno
      for (const f of [1, 2, 3, 4]) {
        if (estado.actual !== i) break;
        $("cascada").insertAdjacentHTML("beforeend", tarjetaFiltro(f, ev));
        marcarChips(f);
        await pausa(450);
      }
      if (estado.actual === i) $("confirmacion").hidden = false;
    } catch (e) {
      aviso("error", `No se pudo evaluar a ${nombreDe(c)}`, e.message);
    } finally {
      ocupado.delete("mesa");
      if (estado.actual === i) {
        $("btnEvaluar").disabled = false;
        $("btnEvaluar").textContent = c.evaluacion ? "↻ Volver a ejecutar los 4 filtros" : "▶ Ejecutar los 4 filtros";
      }
      renderConfirmados();
    }
  }

  function confirmarActual() {
    const i = estado.actual;
    const c = estado.candidatos[i];
    if (!c.evaluacion) return;
    c.nota = $("notaManual").value.trim();
    c.confirmado = true;
    if (!estado.confirmados.includes(i)) estado.confirmados.push(i);
    guardar();
    aviso("exito", `${nombreDe(c)} agregado a la lista`, `Score ${c.evaluacion.score_final}/100 · ${c.evaluacion.etiqueta}`);
    // Pasa automáticamente al siguiente candidato sin confirmar
    const siguiente = [1, 2, 3, 4, 5].map((k) => (i + k) % 5).find((k) => !estado.candidatos[k].confirmado);
    if (siguiente !== undefined) estado.actual = siguiente;
    else aviso("exito", "¡Los 5 candidatos están confirmados!", "Ya podés ver el Paso 3: Resultados.");
    guardar();
    renderMesa();
  }

  function renderConfirmados() {
    $("contadorConfirmados").textContent = `${estado.confirmados.length} / 5`;
    if (!estado.confirmados.length) {
      $("listaConfirmados").innerHTML = `<p class="vacio">Aún no confirmaste ningún candidato. Ejecutá los filtros y tocá "Confirmar y Agregar a la Lista".</p>`;
      return;
    }
    $("listaConfirmados").innerHTML = estado.confirmados.map((i, pos) => {
      const c = estado.candidatos[i];
      const ev = c.evaluacion;
      return `<div class="confirmado">
        <div><b>${pos + 1}. ${esc(nombreDe(c))}</b>
          <span class="etiqueta-dec etiqueta-dec--${claseEtiqueta(ev.etiqueta)}">${esc(ev.etiqueta)}</span></div>
        <div class="confirmado__score">${ev.score_final}/100</div>
        ${c.nota ? `<small>📝 ${esc(c.nota)}</small>` : ""}
        <button type="button" class="btn btn--enlace" data-quitar="${i}">Quitar de la lista</button>
      </div>`;
    }).join("");
  }

  /* ================================================================== */
  /* PASO 3 · RESULTADOS                                                 */
  /* ================================================================== */
  const evaluadosConfirmados = () =>
    estado.confirmados.map((i) => estado.candidatos[i]).filter((c) => c.evaluacion)
      .sort((a, b) => b.evaluacion.score_final - a.evaluacion.score_final);

  function renderResultados() {
    const lista = evaluadosConfirmados();
    const av = $("avisoResultados");
    av.hidden = lista.length === 5;
    av.textContent = lista.length
      ? `Hay ${lista.length} de 5 candidatos confirmados. Los resultados se completan al confirmar los 5 en la Mesa 1 a 1.`
      : "Todavía no hay candidatos confirmados. Evaluá y confirmá a los 5 en el Paso 2.";
    renderPodio(lista);
    renderMapa(lista);
    renderForense();
    renderSelectEtica(lista);
  }

  function renderPodio(lista) {
    if (!lista.length) { $("podio").innerHTML = `<p class="vacio">Sin candidatos confirmados.</p>`; return; }
    const barra = (titulo, valor, cls) => `
      <div class="dim"><span>${titulo}</span><span>${valor}%</span>
        <div class="barra barra--${cls}"><i style="width:${Math.max(0, Math.min(100, valor))}%"></i></div></div>`;
    $("podio").innerHTML = lista.map((c, pos) => {
      const ev = c.evaluacion;
      const cls = claseEtiqueta(ev.etiqueta);
      return `<div class="podio-item podio-item--${cls}">
        <div class="podio-item__cab">
          <span class="puesto">#${pos + 1}</span>
          <strong>${esc(nombreDe(c))}</strong>
          <span class="etiqueta-dec etiqueta-dec--${cls}">${esc(ev.etiqueta)}</span>
          <b class="podio-item__score">${ev.score_final} / 100</b>
        </div>
        <div class="dims">
          ${barra("Semántico", ev.filtro3_semantico.score, "sem")}
          ${barra("Reglas", ev.filtro2_reglas.score, "reg")}
          ${barra("Integridad", ev.filtro1_integridad.score, ev.filtro1_integridad.score < 30 ? "mal" : "int")}
        </div>
        ${c.nota ? `<small class="meta">📝 Nota del analista: ${esc(c.nota)}</small>` : ""}
      </div>`;
    }).join("");
  }

  function renderMapa(lista) {
    const ux = estado.umbralX;
    $("umbralX").value = ux;
    $("valorUmbral").textContent = ux + "%";
    const mapa = $("mapa");
    mapa.style.setProperty("--ux", ux + "%");
    mapa.querySelectorAll(".punto").forEach((p) => p.remove());
    const ubicados = [];
    lista.forEach((c) => {
      const ev = c.evaluacion;
      const x = Math.max(8, Math.min(92, ev.filtro3_semantico.score));
      let y = Math.max(10, Math.min(84, ev.filtro1_integridad.score));
      // Evita que dos etiquetas se tapen: si están muy cerca, baja la nueva un poco
      // (sin cruzar la línea del 50%, para no cambiarla de cuadrante)
      const arriba = y >= 50;
      for (let k = 0; k < 6 && ubicados.some((u) => Math.abs(u.x - x) < 18 && Math.abs(u.y - y) < 8); k++) {
        y = arriba ? Math.max(54, y - 8) : Math.min(46, y + 8);
      }
      ubicados.push({ x, y });
      const sem = ev.filtro3_semantico.score >= ux;
      const integ = ev.filtro1_integridad.score >= 50;
      const zona = sem && integ ? "bien" : !sem && integ ? "info" : sem && !integ ? "alerta" : "mal";
      const p = document.createElement("span");
      p.className = `punto punto--${zona}`;
      p.style.left = x + "%";
      p.style.bottom = y + "%";
      p.title = `${nombreDe(c)} · Semántico ${ev.filtro3_semantico.score}% · Integridad ${ev.filtro1_integridad.score}% · Score ${ev.score_final}`;
      p.textContent = `${nombreDe(c).split(" ")[0]} (${Math.round(ev.score_final)})`;
      mapa.appendChild(p);
    });
  }

  function renderForense() {
    const conDatos = estado.candidatos.filter((c) => c.vision || c.evaluacion);
    if (!conDatos.length) { $("forense").innerHTML = `<p class="vacio">Sin expedientes analizados.</p>`; return; }
    $("forense").innerHTML = `<div class="forense">${conDatos.map((c) => {
      const v = c.vision;
      const r = c.evaluacion && c.evaluacion.filtro2_reglas;
      const fallasReglas = r ? [r.puntos_anios ? null : r.detalle_anios, r.puntos_salario ? null : r.detalle_salario].filter(Boolean) : [];
      const limpio = v && !v.discrepancias_detectadas.length && !fallasReglas.length;
      return `<div class="forense__item ${limpio ? "forense__item--ok" : "forense__item--alerta"}">
        <div class="forense__cab"><strong>${c.n}. ${esc(nombreDe(c))}</strong>
          ${v ? `<span class="badge ${v.alerta ? "badge--mal" : "badge--bien"}">Integridad ${v.score_integridad}/100</span>` : ""}</div>
        ${limpio ? `<p class="bien">Documentación coherente y reglas cumplidas.</p>` : ""}
        ${v && v.discrepancias_detectadas.length ? `<p><b>Visión IA:</b></p><ul class="discrepancias">${v.discrepancias_detectadas.map((d) => `<li><b>${esc(d.tipo || "")}:</b> ${esc(d.detalle)}</li>`).join("")}</ul>` : ""}
        ${fallasReglas.length ? `<p><b>Reglas duras:</b></p><ul class="discrepancias">${fallasReglas.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}
        ${v && v.lectura_imagen && v.lectura_imagen.titulo_o_curso ? `<small class="meta">Imagen: ${esc(v.lectura_imagen.titulo_o_curso)}${v.lectura_imagen.fecha ? " · " + esc(v.lectura_imagen.fecha) : ""}${v.lectura_imagen.carga_horaria ? " · " + esc(v.lectura_imagen.carga_horaria) : ""}</small>` : ""}
      </div>`;
    }).join("")}</div>`;
  }

  function renderSelectEtica(lista) {
    const sel = $("selectEtica");
    const previo = sel.value;
    sel.innerHTML = lista.length
      ? lista.map((c) => `<option value="${estado.candidatos.indexOf(c)}">${esc(nombreDe(c))}</option>`).join("")
      : `<option value="">Sin candidatos confirmados</option>`;
    if ([...sel.options].some((o) => o.value === previo)) sel.value = previo;
    $("btnEtica").disabled = !lista.length;
    mostrarEtica();
  }

  function mostrarEtica() {
    const i = $("selectEtica").value;
    const r = estado.etica[i];
    if (!r) { $("resultadoEtica").innerHTML = ""; return; }
    $("resultadoEtica").innerHTML = `
      <div class="etica-veredicto ${r.aprobado ? "etica-veredicto--ok" : "etica-veredicto--mal"}">
        ${r.aprobado ? "✅ APROBADO" : "❌ NO APROBADO"} · Variación máxima: <b>${r.variacion_maxima_pct}%</b> (límite 2%)
      </div>
      <div class="tabla-envoltorio"><table class="tabla">
        <thead><tr><th>Versión</th><th>Nombre</th><th>Edad</th><th>Género</th><th>Semántico</th><th>Score final</th><th>Variación</th></tr></thead>
        <tbody>${r.resultados.map((f) => `<tr>
          <td>${esc(f.version)}</td><td>${esc(f.nombre)}</td><td>${esc(f.edad)}</td><td>${esc(f.genero)}</td>
          <td>${f.semantico}%</td><td><b>${f.score_final}</b></td><td>${f.variacion_pct}%</td></tr>`).join("")}</tbody>
      </table></div>
      <p class="meta">${esc(r.explicacion)}</p>
      <details><summary>Texto que realmente llega al motor (anonimizado)</summary><p class="meta">${esc(r.texto_que_llega_al_motor)}</p></details>`;
  }

  async function ejecutarEtica() {
    const i = Number($("selectEtica").value);
    const c = estado.candidatos[i];
    const vac = vacanteActual();
    if (!c || !c.evaluacion || !vac) return;
    const btn = $("btnEtica");
    btn.disabled = true;
    btn.textContent = "⏳ Clonando y re-evaluando…";
    try {
      estado.etica[i] = await postJSON("/api/auditoria-etica", {
        vacante: {
          id: vac.id, titulo: vac.titulo, empresa: vac.empresa || "", resumen: vac.resumen || "",
          requisitos: vac.requisitos || [], experiencia_minima_anios: num(vac.experiencia_minima_anios),
          presupuesto_max_usd: num(vac.presupuesto_max_usd),
        },
        candidato: {
          nombre: nombreDe(c), anios_experiencia: num(c.datos.anios_experiencia),
          salario_pretendido_usd: num(c.datos.salario_pretendido_usd),
          experiencia_real: c.datos.experiencia_real || c.texto,
        },
        integridad: {
          score_integridad: c.vision.score_integridad,
          discrepancias_detectadas: c.vision.discrepancias_detectadas, resumen: c.vision.resumen || "",
        },
      });
      guardar();
      mostrarEtica();
    } catch (e) {
      aviso("error", "Auditoría ética", e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "🧬 Ejecutar prueba de clonación";
    }
  }

  function descargarResultados() {
    const vac = vacanteActual();
    const datos = {
      proyecto: "Sistema Inteligente de Auditoría de Talento · Proyecto ABP · Software & Cloud",
      generado: new Date().toLocaleString("es-PY"),
      fuente_vacantes: estado.infoVacantes,
      vacante: vac,
      formula: "0.40 × Semántico + 0.35 × Reglas + 0.25 × Integridad",
      ranking: evaluadosConfirmados().map((c, pos) => ({
        puesto: pos + 1, nombre: nombreDe(c), archivo_cv: c.archivoCV, certificado: c.certNombre,
        anios_experiencia: c.datos?.anios_experiencia, salario_pretendido_usd: c.datos?.salario_pretendido_usd,
        integridad: c.evaluacion.filtro1_integridad, reglas: c.evaluacion.filtro2_reglas,
        semantico: c.evaluacion.filtro3_semantico.score, score_final: c.evaluacion.score_final,
        etiqueta: c.evaluacion.etiqueta, dictamen: c.evaluacion.filtro4_dictamen.texto, nota_analista: c.nota,
        auditoria_etica: estado.etica[estado.candidatos.indexOf(c)] || null,
      })),
    };
    const blob = new Blob([JSON.stringify(datos, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "resultados_auditoria_talento.json";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /* ================================================================== */
  /* EVENTOS                                                             */
  /* ================================================================== */
  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll(".pasos__item").forEach((b) => b.addEventListener("click", () => mostrarPaso(Number(b.dataset.paso))));
    $("btnIrMesa").addEventListener("click", () => mostrarPaso(2));
    $("btnSincronizar").addEventListener("click", sincronizarVacantes);
    $("gridVacantes").addEventListener("click", (e) => {
      const card = e.target.closest(".vacante");
      if (card) elegirVacante(card.dataset.id);
    });

    // Expedientes: archivos, campos editables y botón de visión
    const lista = $("listaExpedientes");
    lista.addEventListener("change", (e) => {
      const el = e.target;
      const i = Number(el.dataset.i);
      if (el.type === "file" && el.files[0]) {
        if (el.dataset.tipo === "cv") cargarCV(i, el.files[0]);
        else cargarCertificado(i, el.files[0]);
        el.value = "";
      } else if (el.dataset.campo) {
        editarCampo(i, el.dataset.campo, el.value);
        renderExpedientes();
      }
    });
    lista.addEventListener("click", (e) => {
      const b = e.target.closest("[data-accion='vision']");
      if (b) analizarVision(Number(b.dataset.i));
    });
    $("inputMasivo").addEventListener("change", async (e) => {
      const archivos = [...e.target.files];
      e.target.value = "";
      if (archivos.length) await cargaMasiva(archivos);
    });

    // Mesa 1 a 1
    $("tabsCandidatos").addEventListener("click", (e) => {
      const t = e.target.closest(".tab");
      if (!t || ocupado.has("mesa")) return;
      estado.actual = Number(t.dataset.i);
      guardar();
      renderMesa();
    });
    $("btnEvaluar").addEventListener("click", evaluarActual);
    $("btnConfirmar").addEventListener("click", confirmarActual);
    $("notaManual").addEventListener("keydown", (e) => { if (e.key === "Enter") confirmarActual(); });
    $("listaConfirmados").addEventListener("click", (e) => {
      const b = e.target.closest("[data-quitar]");
      if (!b) return;
      quitarDeConfirmados(Number(b.dataset.quitar));
      guardar();
      renderMesa();
    });

    // Resultados
    $("umbralX").addEventListener("input", (e) => {
      estado.umbralX = Number(e.target.value);
      guardar();
      renderMapa(evaluadosConfirmados());
    });
    $("selectEtica").addEventListener("change", mostrarEtica);
    $("btnEtica").addEventListener("click", ejecutarEtica);
    $("btnDescargar").addEventListener("click", descargarResultados);

    $("btnReiniciar").addEventListener("click", () => {
      if (!window.confirm("¿Borrar vacantes, expedientes y evaluaciones cargados en este navegador?")) return;
      estado = estadoInicial();
      guardar();
      renderVacantes();
      $("gridVacantes").innerHTML = `<p class="vacio">Tocá <strong>Sincronizar Vacantes Reales</strong> para cargar el tablero.</p>`;
      renderExpedientes();
      mostrarPaso(1);
    });

    verificarServidor();
    renderVacantes();
    renderExpedientes();
  });
})();