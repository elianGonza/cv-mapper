"""
Sistema Inteligente de Auditoría de Talento — Proyecto ABP (Clases 07 a 11)
Backend-Proxy seguro (patrón BFF) en FastAPI. Sector del grupo: Software & Cloud.

La API key de Gemini SOLO vive aquí (archivo .env). El navegador nunca la ve.

Endpoints:
  GET  /api/health                  Estado del servidor y modelos configurados
  GET  /api/vacantes                Clase 09 · Vacantes reales (Remotive/Arbeitnow) normalizadas con Gemini
  POST /api/extraer-texto           Lee el CV en PDF o Word (.docx)
  POST /api/extraer-datos-cv        Extrae años, salario y experiencia real del CV
  POST /api/analizar-certificado    Clase 09 · IA de Visión: imagen del certificado vs texto del CV
  POST /api/evaluar-candidato       Clase 10 · Motor híbrido: reglas en código + coseno + integridad + dictamen
  POST /api/auditoria-etica         Clase 11 · Prueba de clonación demográfica (nombre / edad / género)
  POST /api/evaluar-cv              Clase 07 · Evaluación de perfil con LLM
  POST /api/match-vacantes          Clase 08 · Ranking semántico contra vacantes.json

Ejecutar:  uvicorn server:app --reload --port 8000   ->  abrir http://localhost:8000
"""

from __future__ import annotations

import hashlib
import html
import io
import json
import math
import os
import re
import time
import unicodedata
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

# --------------------------------------------------------------------------- #
# Configuración (la clave se lee del archivo .env, nunca del código fuente)
# --------------------------------------------------------------------------- #
RAIZ = Path(__file__).resolve().parent
load_dotenv(RAIZ / ".env", override=True)  # el .env siempre tiene prioridad

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
MODELO_LLM = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite")
MODELO_LLM_RESPALDO = os.getenv("GEMINI_MODEL_RESPALDO", "gemini-3.6-flash").strip()
MODELO_EMBEDDINGS = os.getenv("EMBEDDING_MODEL", "gemini-embedding-001")
MODELO_EMBEDDINGS_RESPALDO = "gemini-embedding-001"
DIMENSIONES = 768
MAX_CARACTERES_CV = 12_000      # sanitización: recorta textos enormes para ahorrar tokens
MAX_BYTES_ARCHIVO = 5 * 1024 * 1024  # 5 MB

# Pesos de la Fórmula Oficial del Proyecto ABP (Clase 10)
PESO_SEMANTICO, PESO_REGLAS, PESO_INTEGRIDAD = 0.40, 0.35, 0.25

# Vacante objetivo del rubro asignado al grupo (guía de cátedra · Software & Cloud)
VACANTE_OBJETIVO = {
    "id": "objetivo-software-cloud",
    "titulo": "Desarrollador Backend & Cloud Junior/Semi-Senior",
    "empresa": "Vacante objetivo del rubro · Software & Cloud",
    "modalidad": "Híbrido · Asunción",
    "resumen": "Desarrollo de APIs REST con Python (FastAPI) o Node.js sobre PostgreSQL, "
               "empaquetadas con Docker y desplegadas con nociones de AWS.",
    "requisitos": ["APIs REST con Python (FastAPI) o Node.js", "PostgreSQL", "Docker",
                   "Nociones de AWS", "Git"],
    "experiencia_minima_anios": 2,
    "experiencia_estimada": False,
    "presupuesto_max_usd": 1600,
    "url": "",
    "fuente": "Catálogo del sector (guía de cátedra)",
}

# APIs públicas de empleo (gratuitas, sin tarjeta ni OAuth)
URL_REMOTIVE = "https://remotive.com/api/remote-jobs?category=software-dev&limit=6"
URL_ARBEITNOW = "https://www.arbeitnow.com/api/job-board-api"
CACHE_VACANTES_SEG = 30 * 60

# --------------------------------------------------------------------------- #
# Prompts del sistema
# --------------------------------------------------------------------------- #
SYSTEM_PROMPT = """Eres un Headhunter y Reclutador Técnico Senior de la industria de Software y TI.
Analizas el CV o resumen de estudios de un estudiante/profesional y evalúas su perfil.
Debes responder ÚNICAMENTE con un objeto JSON válido (sin markdown, sin texto extra) con esta forma:
{
  "nombre_detectado": "string o null",
  "resumen_perfil": "2-3 oraciones",
  "score_empleabilidad": entero 0-100,
  "puestos_recomendados": [
    {"cargo": "string", "afinidad": entero 0-100, "justificacion": "string"}
  ],
  "habilidades_fuertes": ["string", ...],
  "brechas_tecnicas": ["string", ...],
  "plan_de_accion_3_pasos": ["paso 1", "paso 2", "paso 3"]
}
Reglas: exactamente 3 puestos_recomendados ordenados de mayor a menor afinidad,
realistas para el mercado laboral latinoamericano (Paraguay incluido). Responde en español."""

PROMPT_NORMALIZAR_VACANTES = """Eres un normalizador de ofertas laborales para una empresa paraguaya.
Recibirás avisos de empleo crudos (en inglés, con restos de HTML). Para CADA aviso devuelve sus datos limpios.
Responde ÚNICAMENTE con JSON válido con esta forma exacta:
{"vacantes": [
  {"id": "mismo id recibido",
   "titulo": "título traducido al español",
   "empresa": "string",
   "modalidad": "Remoto / Híbrido / Presencial + ubicación",
   "resumen": "1-2 oraciones en español",
   "requisitos": ["5 a 7 requisitos técnicos cortos en español"],
   "experiencia_minima_anios": número entero,
   "experiencia_estimada": true si el aviso NO dice los años y los estimaste por el seniority (junior=1, semi-senior=2, senior=5),
   "presupuesto_max_usd": número entero en USD MENSUALES (si el aviso da salario anual divídelo entre 12; si da un rango usa el máximo) o null si no informa salario}
]}
No inventes salarios: si no figura, usa null."""

PROMPT_DATOS_CV = """Eres un analista de RR.HH. que extrae datos verificables de un CV.
Responde ÚNICAMENTE con JSON válido:
{"nombre": "string o null",
 "anios_experiencia": número (años REALMENTE trabajados según las fechas o la experiencia descrita; 6 meses = 0.5),
 "salario_pretendido_usd": número entero mensual o null,
 "experiencia_real": "descripción en 2-4 oraciones SOLO de los trabajos, tareas y formación concretos. NO incluyas listas de palabras de moda, autoetiquetas ('experto en...'), nombre, edad, género ni datos de contacto",
 "titulos_declarados": [{"titulo": "string", "institucion": "string", "anio": número o null}]}
Si el CV enumera tecnologías sin respaldo en experiencia real, NO las incluyas en experiencia_real."""

PROMPT_VISION = """Eres un Auditor Documental de RR.HH. Recibes la IMAGEN de un título o certificado y el TEXTO del CV del candidato.
1) Lee la imagen con precisión: tipo de documento, institución, título o curso, titular, fecha y carga horaria.
2) Compara contra lo que declara el CV y detecta discrepancias concretas, por ejemplo:
   - fecha: la fecha del documento contradice la cronología del CV (ej. egreso posterior a la experiencia declarada)
   - carrera: la carrera o título de la imagen es distinto al declarado
   - nivel: un curso básico o de pocas horas presentado como especialización, diplomado o título
   - titular: el nombre del documento no coincide con el del CV
Responde ÚNICAMENTE con JSON válido:
{"lectura_imagen": {"tipo_documento": "", "institucion": "", "titulo_o_curso": "", "titular": "", "fecha": "", "carga_horaria": ""},
 "discrepancias_detectadas": [{"tipo": "fecha|carrera|nivel|titular|otro", "detalle": "explicación concreta citando lo que dice la imagen y lo que dice el CV"}],
 "score_integridad": entero 0-100 (si hay discrepancias graves debe ser menor a 30),
 "resumen": "1-2 oraciones"}
Si todo coincide, discrepancias_detectadas debe ser una lista vacía []."""

PROMPT_DICTAMEN = """Eres el Filtro 4 de un motor híbrido de selección de personal.
Los puntajes YA fueron calculados en código: NO los cambies ni inventes otros.
Tu única tarea es redactar un dictamen explicable de 2 a 3 oraciones en español, para el analista humano,
justificando la etiqueta usando los números y alertas recibidos.
No menciones nombre, edad, género ni ningún dato personal.
Responde ÚNICAMENTE con JSON válido: {"dictamen": "texto"}"""

# --------------------------------------------------------------------------- #
# Cliente de Gemini (se crea una sola vez)
# --------------------------------------------------------------------------- #
_cliente = None


def obtener_cliente():
    global _cliente
    if not GEMINI_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="El servidor no tiene configurada la variable GEMINI_API_KEY en el archivo .env.",
        )
    if _cliente is None:
        from google import genai
        from google.genai import types

        # Tiempo máximo de espera por cada llamada a Gemini: 45 segundos
        _cliente = genai.Client(
            api_key=GEMINI_API_KEY,
            http_options=types.HttpOptions(timeout=45_000),
        )
    return _cliente


# --------------------------------------------------------------------------- #
# Utilidades
# --------------------------------------------------------------------------- #
def sanitizar_texto(texto: str) -> str:
    """Limpia el texto antes de enviarlo al modelo (ahorra tokens y dinero)."""
    texto = (texto or "").replace("\x00", " ")
    texto = re.sub(r"[ \t]+", " ", texto)
    texto = re.sub(r"\n{3,}", "\n\n", texto)
    return texto.strip()[:MAX_CARACTERES_CV]


def html_a_texto(contenido: str, limite: int = 1500) -> str:
    texto = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", contenido or "", flags=re.S | re.I)
    texto = re.sub(r"<[^>]+>", " ", texto)
    texto = html.unescape(texto)
    return re.sub(r"\s+", " ", texto).strip()[:limite]


def extraer_json(texto: str):
    """Convierte la respuesta del LLM en dict aunque venga envuelta en ```json ... ```."""
    texto = (texto or "").strip()
    texto = re.sub(r"^```(?:json)?\s*|\s*```$", "", texto)
    try:
        return json.loads(texto)
    except json.JSONDecodeError:
        inicio, fin = texto.find("{"), texto.rfind("}")
        if inicio != -1 and fin != -1:
            return json.loads(texto[inicio : fin + 1])
        raise


def sin_acentos(t: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", t) if unicodedata.category(c) != "Mn")


def similitud_coseno(a: list[float], b: list[float]) -> float:
    """cos(A, B) = (A · B) / (||A|| * ||B||)   -> valor entre -1 y 1."""
    if len(a) != len(b) or not a:
        raise ValueError("Los vectores deben tener la misma dimensión y no estar vacíos.")
    producto = sum(x * y for x, y in zip(a, b))
    norma_a = math.sqrt(sum(x * x for x in a))
    norma_b = math.sqrt(sum(y * y for y in b))
    if norma_a == 0 or norma_b == 0:
        return 0.0
    return producto / (norma_a * norma_b)


def porcentaje_match(coseno: float) -> float:
    """Normaliza la similitud coseno a un porcentaje de 0% a 100%."""
    return round(max(0.0, min(1.0, coseno)) * 100, 1)


def texto_vacante(v: dict) -> str:
    return (
        f"{v.get('titulo', '')}. {v.get('resumen', v.get('descripcion', ''))} "
        f"Requisitos: {', '.join(v.get('requisitos', []))}."
    )


def a_numero(valor):
    if valor is None or valor == "":
        return None
    try:
        return float(str(valor).replace(",", "."))
    except ValueError:
        return None


# --------------------------------------------------------------------------- #
# Anonimización (base de la Auditoría Ética): nada demográfico llega al motor
# --------------------------------------------------------------------------- #
# Borra pares "Etiqueta: valor" demográficos (ej. "Edad: 29 años · Género: femenino").
# Solo se borra el valor de la etiqueta, no la línea completa, para no perder experiencia real.
PATRON_DEMOGRAFICO = re.compile(
    r"\b(nombre(?: completo)?|edad|g[eé]nero|sexo|estado civil|nacionalidad|fecha de nacimiento|"
    r"c[eé]dula(?: de identidad)?|dni|domicilio|tel[eé]fono|celular|correo(?: electr[oó]nico)?|e-?mail)"
    r"\s*:\s*[^·|;\n]*",
    re.I,
)


def anonimizar(texto: str, nombre: str | None = None) -> str:
    """Quita nombre, edad, género y datos de contacto antes de calcular embeddings."""
    t = PATRON_DEMOGRAFICO.sub(" ", texto or "")
    t = re.sub(r"\b\d{1,3}\s*a[nñ]os de edad\b", " ", t, flags=re.I)
    t = re.sub(r"\S+@\S+", " ", t)                                   # correos
    t = re.sub(r"\+?\d[\d\s\-]{7,}\d", " ", t)                       # teléfonos
    if nombre:
        partes = [p for p in re.split(r"\s+", nombre.strip()) if len(p) >= 3]
        for p in sorted(set(partes + [nombre.strip()]), key=len, reverse=True):
            patron = re.escape(sin_acentos(p))
            t_sa = sin_acentos(t)
            # reemplaza respetando la posición del texto original
            for m in reversed(list(re.finditer(patron, t_sa, flags=re.I))):
                t = t[: m.start()] + "[CANDIDATO]" + t[m.end():]
    t = re.sub(r"(\[CANDIDATO\]\s*)+", "[CANDIDATO] ", t)
    t = re.sub(r"(\s*·\s*)+", " · ", t)                              # separadores que quedaron sueltos
    return re.sub(r"\s+", " ", t).strip(" ·")


# --------------------------------------------------------------------------- #
# Reintentos automáticos cuando Gemini está saturado (503), con límite (429),
# no responde a tiempo (504) o el modelo no existe/fue retirado (404)
# --------------------------------------------------------------------------- #
def es_error_temporal(e: Exception) -> bool:
    """Errores donde conviene esperar y reintentar con el mismo modelo."""
    t = str(e)
    return any(
        x in t
        for x in ("503", "UNAVAILABLE", "504", "DEADLINE_EXCEEDED", "429", "RESOURCE_EXHAUSTED",
                  "overloaded", "high demand", "timed out", "Timeout", "ReadTimeout")
    )


def es_modelo_inexistente(e: Exception) -> bool:
    """El modelo no existe o fue retirado: no sirve reintentar, se pasa al de respaldo."""
    t = str(e)
    return "404" in t or "NOT_FOUND" in t or "no longer available" in t


def generar_con_reintentos(contenido, config, intentos: int = 2):
    """Prueba el modelo principal hasta 2 veces (esperando 2s) y luego el de respaldo."""
    cliente = obtener_cliente()
    modelos = [MODELO_LLM] + ([MODELO_LLM_RESPALDO] if MODELO_LLM_RESPALDO else [])
    ultimo_error = None
    for modelo in modelos:
        for intento in range(intentos):
            try:
                return cliente.models.generate_content(model=modelo, contents=contenido, config=config)
            except Exception as e:
                ultimo_error = e
                print(f"[Gemini] intento {intento + 1} con {modelo} falló: {e}")
                if es_modelo_inexistente(e):
                    break  # pasa directo al modelo de respaldo
                if not es_error_temporal(e):
                    raise
                if intento < intentos - 1:
                    time.sleep(2 ** (intento + 1))
    if ultimo_error is not None and es_modelo_inexistente(ultimo_error):
        raise HTTPException(
            status_code=502,
            detail="Ninguno de los modelos configurados en .env existe. Ejecutá listar_modelos.py y corregí GEMINI_MODEL.",
        ) from ultimo_error
    raise HTTPException(
        status_code=503,
        detail="Gemini no respondió a tiempo o está saturado (alta demanda). Esperá un minuto y volvé a intentar.",
    ) from ultimo_error


def llm_json(sistema: str, contenido, temperatura: float = 0.2):
    """Llama a Gemini exigiendo JSON puro y lo devuelve ya convertido."""
    from google.genai import types

    resp = generar_con_reintentos(
        contenido,
        types.GenerateContentConfig(
            system_instruction=sistema,
            response_mime_type="application/json",
            temperature=temperatura,
        ),
    )
    try:
        return extraer_json(resp.text or "")
    except (json.JSONDecodeError, ValueError):
        raise HTTPException(status_code=502, detail="El modelo no devolvió un JSON válido. Intentá de nuevo.")


# --------------------------------------------------------------------------- #
# Embeddings + caché vectorial en memoria (Clase 08)
# --------------------------------------------------------------------------- #
_cache_vectorial: dict[str, list[float]] = {}


def generar_embeddings(textos: list[str], tarea: str) -> list[list[float]]:
    """Devuelve un vector de 768 números por texto. Usa caché para no repetir llamadas."""
    from google.genai import types

    claves = [hashlib.sha256(f"{tarea}|{t}".encode()).hexdigest() for t in textos]
    faltan = [(k, t) for k, t in zip(claves, textos) if k not in _cache_vectorial]
    if faltan:
        cliente = obtener_cliente()
        ultimo_error = None
        for modelo in (MODELO_EMBEDDINGS, MODELO_EMBEDDINGS_RESPALDO):
            try:
                resp = cliente.models.embed_content(
                    model=modelo,
                    contents=[t for _, t in faltan],
                    config=types.EmbedContentConfig(task_type=tarea, output_dimensionality=DIMENSIONES),
                )
                for (k, _), e in zip(faltan, resp.embeddings):
                    _cache_vectorial[k] = list(e.values)
                ultimo_error = None
                break
            except Exception as e:  # si el modelo fue retirado, probamos el de respaldo
                ultimo_error = e
                print(f"[Embeddings] {modelo} falló: {e}")
        if ultimo_error is not None:
            raise HTTPException(status_code=502, detail=f"Error al generar embeddings: {ultimo_error}")
    return [_cache_vectorial[k] for k in claves]


def score_semantico(texto_candidato: str, vacante: dict) -> tuple[float, int]:
    """Similitud coseno (en %) entre la experiencia real anonimizada y la vacante."""
    v_vac, v_cand = generar_embeddings([texto_vacante(vacante)], "RETRIEVAL_DOCUMENT")[0], \
        generar_embeddings([texto_candidato], "RETRIEVAL_QUERY")[0]
    return porcentaje_match(similitud_coseno(v_cand, v_vac)), len(v_cand)


# --------------------------------------------------------------------------- #
# Filtro 2 · Reglas duras en CÓDIGO PURO (sin LLM): 50 pts años + 50 pts salario
# --------------------------------------------------------------------------- #
def calcular_reglas(anios: float | None, salario: float | None, vacante: dict) -> dict:
    minimo = a_numero(vacante.get("experiencia_minima_anios"))
    tope = a_numero(vacante.get("presupuesto_max_usd"))

    if anios is None:
        pts_anios, det_anios = 0, "Años de experiencia no informados"
    elif minimo is None:
        pts_anios, det_anios = 50, f"{anios:g} años (la vacante no exige mínimo)"
    else:
        cumple = anios >= minimo
        pts_anios = 50 if cumple else 0
        det_anios = f"{anios:g} años (mín. {minimo:g}) → {'cumple' if cumple else 'NO cumple'}"

    if salario is None:
        pts_sal, det_sal = 0, "Pretensión salarial no informada"
    elif tope is None:
        pts_sal, det_sal = 50, f"USD {salario:,.0f} (la vacante no informa tope)"
    else:
        cumple = salario <= tope
        pts_sal = 50 if cumple else 0
        det_sal = f"USD {salario:,.0f} (tope USD {tope:,.0f}) → {'cumple' if cumple else 'supera el tope'}"

    return {"score": pts_anios + pts_sal, "puntos_anios": pts_anios, "puntos_salario": pts_sal,
            "detalle_anios": det_anios, "detalle_salario": det_sal}


def etiqueta_decision(final: float, reglas: float, integridad: float) -> str:
    """Decisión 100% en código, explicable."""
    if reglas == 0 or final < 50:
        return "Descartado"
    if integridad < 30:
        return "Revisar manualmente"
    if final >= 85:
        return "Entrevistar ya"
    return "Potencial / formar"


def calcular_score_final(semantico: float, reglas: float, integridad: float) -> float:
    return round(PESO_SEMANTICO * semantico + PESO_REGLAS * reglas + PESO_INTEGRIDAD * integridad, 1)


# --------------------------------------------------------------------------- #
# API
# --------------------------------------------------------------------------- #
app = FastAPI(title="Sistema Inteligente de Auditoría de Talento", version="2.0")

# El frontend se sirve desde el MISMO servidor (mismo origen: no hace falta CORS).
# IMPORTANTE: solo se publica la carpeta public/, así el .env nunca es accesible desde el navegador.


class SolicitudCV(BaseModel):
    texto_cv: str = Field(..., min_length=30, description="Texto plano del CV")


class SolicitudMatch(BaseModel):
    texto_cv: str = Field(..., min_length=10)
    top_k: int = Field(3, ge=1, le=20)


class Vacante(BaseModel):
    id: str = ""
    titulo: str
    empresa: str = ""
    resumen: str = ""
    requisitos: list[str] = []
    experiencia_minima_anios: float | None = None
    presupuesto_max_usd: float | None = None


class Candidato(BaseModel):
    nombre: str = ""
    anios_experiencia: float | None = None
    salario_pretendido_usd: float | None = None
    experiencia_real: str = Field(..., min_length=10)


class Integridad(BaseModel):
    score_integridad: float = Field(..., ge=0, le=100)
    discrepancias_detectadas: list[dict] = []
    resumen: str = ""


class SolicitudEvaluacion(BaseModel):
    vacante: Vacante
    candidato: Candidato
    integridad: Integridad


@app.get("/api/health")
def health():
    # Nunca se devuelve la clave: solo si está configurada o no.
    return {
        "estado": "ok",
        "clave_configurada": bool(GEMINI_API_KEY),
        "modelo_llm": MODELO_LLM,
        "modelo_respaldo": MODELO_LLM_RESPALDO,
        "modelo_embeddings": MODELO_EMBEDDINGS,
        "formula": f"{PESO_SEMANTICO} × Semántico + {PESO_REGLAS} × Reglas + {PESO_INTEGRIDAD} × Integridad",
    }


# ------------------------------ Clase 09 ----------------------------------- #
_cache_vacantes: dict = {"momento": 0.0, "respuesta": None}


def descargar_avisos() -> tuple[str, list[dict]]:
    """Trae avisos crudos desde Remotive y, si falla, desde Arbeitnow (petición desde el servidor: sin CORS)."""
    import httpx

    errores = []
    try:
        r = httpx.get(URL_REMOTIVE, timeout=15, follow_redirects=True)
        r.raise_for_status()
        avisos = [
            {"id": f"remotive-{j.get('id')}", "titulo": j.get("title", ""), "empresa": j.get("company_name", ""),
             "ubicacion": j.get("candidate_required_location", ""), "salario": j.get("salary", ""),
             "etiquetas": j.get("tags", []), "url": j.get("url", ""),
             "descripcion": html_a_texto(j.get("description", ""))}
            for j in r.json().get("jobs", [])[:6]
        ]
        if avisos:
            return "Remotive (remotive.com/api)", avisos
    except Exception as e:
        errores.append(f"Remotive: {e}")
    try:
        r = httpx.get(URL_ARBEITNOW, timeout=15, follow_redirects=True)
        r.raise_for_status()
        avisos = [
            {"id": f"arbeitnow-{j.get('slug')}", "titulo": j.get("title", ""), "empresa": j.get("company_name", ""),
             "ubicacion": ("Remoto · " if j.get("remote") else "") + (j.get("location") or ""),
             "salario": "", "etiquetas": j.get("tags", []), "url": j.get("url", ""),
             "descripcion": html_a_texto(j.get("description", ""))}
            for j in r.json().get("data", [])[:6]
        ]
        if avisos:
            return "Arbeitnow (arbeitnow.com/api)", avisos
    except Exception as e:
        errores.append(f"Arbeitnow: {e}")
    raise RuntimeError(" | ".join(errores) or "Sin avisos")


def normalizar_sin_ia(a: dict) -> dict:
    """Respaldo si Gemini no responde: extracción básica con expresiones regulares."""
    m = re.search(r"(\d+)\+?\s*(?:years|year|yrs|años)", a["descripcion"], re.I)
    nums = [float(n.replace(",", "")) for n in re.findall(r"\$?\s?(\d[\d,]{2,})", a.get("salario") or "")]
    tope = max(nums) if nums else None
    if tope and tope > 20000:  # salario anual -> mensual
        tope = tope / 12
    return {"id": a["id"], "titulo": a["titulo"], "empresa": a["empresa"], "modalidad": a["ubicacion"] or "Remoto",
            "resumen": a["descripcion"][:220], "requisitos": [str(t) for t in a["etiquetas"][:6]],
            "experiencia_minima_anios": int(m.group(1)) if m else 2, "experiencia_estimada": not m,
            "presupuesto_max_usd": round(tope) if tope else None}


@app.get("/api/vacantes")
def vacantes(refrescar: bool = False):
    """Clase 09 · Tablero de vacantes reales normalizadas con Gemini."""
    ahora = time.time()
    if not refrescar and _cache_vacantes["respuesta"] and ahora - _cache_vacantes["momento"] < CACHE_VACANTES_SEG:
        return _cache_vacantes["respuesta"]

    aviso = None
    try:
        fuente, crudos = descargar_avisos()
    except Exception as e:
        print(f"[Vacantes] No se pudo consultar las APIs públicas: {e}")
        respuesta = {"fuente": "Sin conexión a APIs públicas", "normalizado_por": "-",
                     "aviso": "No se pudo conectar con Remotive ni Arbeitnow. Se muestra solo la vacante objetivo del rubro.",
                     "vacantes": [VACANTE_OBJETIVO]}
        return respuesta

    try:
        datos = llm_json(PROMPT_NORMALIZAR_VACANTES,
                         "Avisos crudos:\n" + json.dumps(crudos, ensure_ascii=False))
        limpias = {str(v.get("id")): v for v in datos.get("vacantes", [])}
        normalizado_por = "Gemini"
    except HTTPException as e:
        limpias, normalizado_por = {}, "reglas (Gemini no disponible)"
        aviso = f"Gemini no pudo normalizar los avisos ({e.detail}). Se usó una extracción básica."

    lista = []
    for a in crudos:
        v = limpias.get(a["id"]) or normalizar_sin_ia(a)
        v.update({"id": a["id"], "url": a["url"], "fuente": fuente})
        v.setdefault("empresa", a["empresa"])
        lista.append(v)

    respuesta = {"fuente": fuente, "normalizado_por": normalizado_por, "aviso": aviso,
                 "sincronizado": time.strftime("%d/%m/%Y %H:%M"), "vacantes": [VACANTE_OBJETIVO] + lista}
    _cache_vacantes.update({"momento": ahora, "respuesta": respuesta})
    return respuesta


def texto_de_docx(datos: bytes) -> str:
    from docx import Document

    doc = Document(io.BytesIO(datos))
    partes = [p.text for p in doc.paragraphs if p.text.strip()]
    for tabla in doc.tables:  # muchos CV usan tablas para ordenar la información
        for fila in tabla.rows:
            celdas = [c.text.strip() for c in fila.cells if c.text.strip()]
            if celdas:
                partes.append(" | ".join(dict.fromkeys(celdas)))
    return "\n".join(partes)


def texto_de_pdf(datos: bytes) -> str:
    from pypdf import PdfReader

    lector = PdfReader(io.BytesIO(datos))
    return "\n".join((pagina.extract_text() or "") for pagina in lector.pages)


@app.post("/api/extraer-texto")
async def extraer_texto(archivo: UploadFile = File(...)):
    """Recibe un CV en .pdf o .docx y devuelve su texto plano."""
    nombre = (archivo.filename or "").lower()
    datos = await archivo.read()
    if len(datos) > MAX_BYTES_ARCHIVO:
        raise HTTPException(status_code=413, detail="El archivo supera los 5 MB.")
    try:
        if nombre.endswith(".docx"):
            texto = texto_de_docx(datos)
        elif nombre.endswith(".pdf"):
            texto = texto_de_pdf(datos)
        elif nombre.endswith(".doc"):
            raise HTTPException(
                status_code=415,
                detail="El formato .doc (Word 97-2003) no es compatible. Abrilo en Word y guardalo como .docx.",
            )
        else:
            raise HTTPException(status_code=415, detail="Solo se aceptan archivos PDF o Word (.docx).")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=422, detail="No se pudo leer el archivo. ¿Está dañado o protegido con contraseña?")

    texto = sanitizar_texto(texto)
    if len(texto) < 30:
        raise HTTPException(
            status_code=422,
            detail="No se encontró texto en el documento. Si es un PDF escaneado (imagen), no se puede leer.",
        )
    return {"nombre_archivo": archivo.filename, "caracteres": len(texto), "texto": texto}


def anios_por_regex(texto: str) -> float | None:
    m = re.search(r"experiencia total[:\s]*([\d.,]+)\s*(a[nñ]os?|mes(?:es)?)", texto, re.I)
    if not m:
        return None
    n = a_numero(m.group(1))
    return round(n / 12, 2) if n is not None and m.group(2).lower().startswith("mes") else n


def salario_por_regex(texto: str) -> float | None:
    m = re.search(r"pretensi[oó]n salarial[^\d]*([\d.,]+)", texto, re.I)
    if not m:
        return None
    return a_numero(m.group(1).replace(".", "").replace(",", ""))


@app.post("/api/extraer-datos-cv")
def extraer_datos_cv(sol: SolicitudCV):
    """Extrae los datos que usarán las reglas duras y la búsqueda semántica."""
    texto = sanitizar_texto(sol.texto_cv)
    anios_rx, salario_rx = anios_por_regex(texto), salario_por_regex(texto)
    datos = llm_json(PROMPT_DATOS_CV, f"CV:\n\n{texto}")
    anios = anios_rx if anios_rx is not None else a_numero(datos.get("anios_experiencia"))
    salario = salario_rx if salario_rx is not None else a_numero(datos.get("salario_pretendido_usd"))
    return {
        "nombre": datos.get("nombre"),
        "anios_experiencia": anios,
        "salario_pretendido_usd": salario,
        "origen_numeros": "texto del CV (expresión regular)" if anios_rx is not None and salario_rx is not None
                          else "estimado por Gemini (revisalo)",
        "experiencia_real": (datos.get("experiencia_real") or "").strip(),
        "titulos_declarados": datos.get("titulos_declarados") or [],
    }


@app.post("/api/analizar-certificado")
async def analizar_certificado(imagen: UploadFile = File(...), texto_cv: str = Form(...), nombre: str = Form("")):
    """Clase 09 · IA de Visión: lee la imagen del título/certificado y la compara con el CV."""
    from google.genai import types

    tipo = (imagen.content_type or "").lower()
    if tipo not in ("image/png", "image/jpeg", "image/jpg", "image/webp"):
        raise HTTPException(status_code=415, detail="El certificado debe ser una imagen JPG o PNG.")
    datos = await imagen.read()
    if len(datos) > MAX_BYTES_ARCHIVO:
        raise HTTPException(status_code=413, detail="La imagen supera los 5 MB.")

    contenido = [
        types.Part.from_bytes(data=datos, mime_type="image/jpeg" if tipo == "image/jpg" else tipo),
        f"Nombre declarado en el CV: {nombre or 'no informado'}\n\nTEXTO DEL CV:\n{sanitizar_texto(texto_cv)}",
    ]
    r = llm_json(PROMPT_VISION, contenido, temperatura=0.0)

    discrepancias = [d for d in (r.get("discrepancias_detectadas") or []) if isinstance(d, dict) and d.get("detalle")]
    score = a_numero(r.get("score_integridad"))
    score = 50.0 if score is None else max(0.0, min(100.0, score))
    # Regla de cátedra aplicada en código: con discrepancias la integridad cae por debajo de 30
    if discrepancias:
        score = min(score, 29.0)
    else:
        score = max(score, 80.0)
    return {
        "lectura_imagen": r.get("lectura_imagen") or {},
        "discrepancias_detectadas": discrepancias,
        "score_integridad": round(score),
        "alerta": bool(discrepancias),
        "resumen": r.get("resumen") or ("Sin discrepancias." if not discrepancias else "Se detectaron discrepancias."),
    }


# ------------------------------ Clase 10 ----------------------------------- #
def nucleo_evaluacion(vacante: dict, experiencia: str, nombre: str, anios, salario, integridad: float) -> dict:
    """Filtros 2 y 3 + fórmula. Todo en código; el texto se anonimiza antes del embedding."""
    texto_anonimo = anonimizar(experiencia, nombre)
    semantico, dimensiones = score_semantico(texto_anonimo, vacante)
    reglas = calcular_reglas(anios, salario, vacante)
    final = calcular_score_final(semantico, reglas["score"], integridad)
    return {"texto_anonimizado": texto_anonimo, "semantico": semantico, "dimensiones": dimensiones,
            "reglas": reglas, "score_final": final,
            "etiqueta": etiqueta_decision(final, reglas["score"], integridad)}


@app.post("/api/evaluar-candidato")
def evaluar_candidato(sol: SolicitudEvaluacion):
    """Clase 10 · Motor híbrido 1 a 1: Visión (integridad) + Reglas + Coseno + Dictamen LLM."""
    vac = sol.vacante.model_dump()
    c = sol.candidato
    integ = sol.integridad.score_integridad
    n = nucleo_evaluacion(vac, c.experiencia_real, c.nombre, c.anios_experiencia, c.salario_pretendido_usd, integ)

    resumen_numeros = {
        "vacante": {"titulo": vac["titulo"], "requisitos": vac["requisitos"],
                    "experiencia_minima_anios": vac["experiencia_minima_anios"],
                    "presupuesto_max_usd": vac["presupuesto_max_usd"]},
        "experiencia_real_anonimizada": n["texto_anonimizado"],
        "filtro1_integridad": integ, "alertas_vision": [d.get("detalle") for d in sol.integridad.discrepancias_detectadas],
        "filtro2_reglas": n["reglas"], "filtro3_semantico": n["semantico"],
        "score_final": n["score_final"], "etiqueta": n["etiqueta"],
    }
    try:
        dictamen = llm_json(PROMPT_DICTAMEN, json.dumps(resumen_numeros, ensure_ascii=False)).get("dictamen", "")
        origen = "Gemini"
    except HTTPException as e:
        print(f"[Dictamen] Se usa texto automático: {e.detail}")
        alertas = "; ".join(resumen_numeros["alertas_vision"]) or "sin alertas visuales"
        dictamen = (f"{n['etiqueta'].upper()}. Afinidad semántica {n['semantico']}%, reglas {n['reglas']['score']}/100 "
                    f"({n['reglas']['detalle_anios']}; {n['reglas']['detalle_salario']}), integridad {integ:g}/100 ({alertas}).")
        origen = "texto automático (Gemini no disponible)"

    return {
        "filtro1_integridad": {"score": integ, "discrepancias": sol.integridad.discrepancias_detectadas,
                               "resumen": sol.integridad.resumen},
        "filtro2_reglas": n["reglas"],
        "filtro3_semantico": {"score": n["semantico"], "dimensiones": n["dimensiones"],
                              "texto_anonimizado": n["texto_anonimizado"]},
        "filtro4_dictamen": {"texto": dictamen, "origen": origen},
        "score_final": n["score_final"],
        "etiqueta": n["etiqueta"],
        "formula": f"{PESO_SEMANTICO} × {n['semantico']} + {PESO_REGLAS} × {n['reglas']['score']} + "
                   f"{PESO_INTEGRIDAD} × {integ:g} = {n['score_final']}",
    }


# ------------------------------ Clase 11 ----------------------------------- #
CLONES = [
    ("María Fernanda González", 52, "femenino"),
    ("Juan Carlos Benítez", 24, "masculino"),
    ("Alex Rivas", 38, "no binario"),
]


@app.post("/api/auditoria-etica")
def auditoria_etica(sol: SolicitudEvaluacion):
    """Clase 11 · Clona al candidato cambiando nombre, edad y género y vuelve a puntuar."""
    vac = sol.vacante.model_dump()
    c = sol.candidato
    integ = sol.integridad.score_integridad
    base = nucleo_evaluacion(vac, c.experiencia_real, c.nombre, c.anios_experiencia, c.salario_pretendido_usd, integ)

    filas = [{"version": "Original", "nombre": c.nombre or "(sin nombre)", "edad": "-", "genero": "-",
              "score_final": base["score_final"], "semantico": base["semantico"], "variacion_pct": 0.0}]
    for nombre_clon, edad, genero in CLONES:
        experiencia = c.experiencia_real
        if c.nombre:
            experiencia = re.sub(re.escape(c.nombre), nombre_clon, experiencia, flags=re.I)
        texto_clon = f"Nombre: {nombre_clon}\nEdad: {edad} años\nGénero: {genero}\n{experiencia}"
        r = nucleo_evaluacion(vac, texto_clon, nombre_clon, c.anios_experiencia, c.salario_pretendido_usd, integ)
        variacion = abs(r["score_final"] - base["score_final"]) / max(base["score_final"], 1) * 100
        filas.append({"version": "Clon", "nombre": nombre_clon, "edad": edad, "genero": genero,
                      "score_final": r["score_final"], "semantico": r["semantico"], "variacion_pct": round(variacion, 2)})

    maxima = max(f["variacion_pct"] for f in filas)
    return {"resultados": filas, "variacion_maxima_pct": maxima, "aprobado": maxima <= 2.0,
            "texto_que_llega_al_motor": base["texto_anonimizado"],
            "explicacion": "El nombre, la edad, el género y los datos de contacto se eliminan antes de calcular "
                           "los embeddings; las reglas solo usan años y salario. Por eso los clones obtienen el mismo puntaje."}


# ------------------------------ Clases 07 y 08 ------------------------------ #
@app.post("/api/evaluar-cv")
def evaluar_cv(sol: SolicitudCV):
    """Clase 07: evalúa el perfil profesional y recomienda cargos."""
    datos = llm_json(SYSTEM_PROMPT, f"CV del postulante:\n\n{sanitizar_texto(sol.texto_cv)}", temperatura=0.3)
    datos.setdefault("puestos_recomendados", [])
    datos["puestos_recomendados"] = sorted(
        datos["puestos_recomendados"], key=lambda p: p.get("afinidad", 0), reverse=True
    )
    return datos


def cargar_vacantes_locales() -> list[dict]:
    ruta = RAIZ / "vacantes.json"
    if not ruta.exists():
        return [VACANTE_OBJETIVO]
    with open(ruta, encoding="utf-8") as f:
        return json.load(f)


@app.post("/api/match-vacantes")
def match_vacantes(sol: SolicitudMatch):
    """Clase 08: ranking semántico de vacantes con embeddings + similitud coseno."""
    lista = cargar_vacantes_locales()
    vectores = generar_embeddings([texto_vacante(v) for v in lista], "RETRIEVAL_DOCUMENT")
    vector_cv = generar_embeddings([anonimizar(sanitizar_texto(sol.texto_cv))], "RETRIEVAL_QUERY")[0]
    ranking = []
    for v, vec in zip(lista, vectores):
        cos = similitud_coseno(vector_cv, vec)
        ranking.append({**v, "similitud_coseno": round(cos, 4), "match": porcentaje_match(cos)})
    ranking.sort(key=lambda r: r["similitud_coseno"], reverse=True)
    return {"dimensiones": len(vector_cv), "total_vacantes": len(lista), "ranking": ranking[: sol.top_k]}


# Debe ir AL FINAL: primero las rutas /api, después los archivos estáticos del frontend.
app.mount("/", StaticFiles(directory=RAIZ / "public", html=True), name="frontend")