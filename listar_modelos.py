"""Muestra los modelos 'flash' de Gemini que tu API key puede usar para generar texto."""
import os
from pathlib import Path

from dotenv import load_dotenv
from google import genai

load_dotenv(Path(__file__).resolve().parent / ".env", override=True)
cliente = genai.Client(api_key=os.getenv("GEMINI_API_KEY"))

EXCLUIR = ("tts", "image", "live", "audio", "transcribe", "omni", "robotics", "embedding")

print("Modelos FLASH disponibles para analizar texto:\n")
for m in cliente.models.list():
    nombre = m.name.replace("models/", "")
    if "generateContent" not in (m.supported_actions or []):
        continue
    if "flash" in nombre and not any(x in nombre for x in EXCLUIR):
        print("  ", nombre)