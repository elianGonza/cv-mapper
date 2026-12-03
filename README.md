# Gestor de Candidatos CV

Aplicación web (HTML + CSS + JavaScript puro) que importa candidatos desde CSV o Excel,
permite mapear las columnas del archivo a los campos de un CV, carga un candidato en el
formulario y guarda todo el estado en LocalStorage.

## Cómo ejecutar
1. Descomprimí la carpeta `cv-mapper`.
2. Abrí `index.html` con doble clic (Chrome, Edge o Firefox). No requiere internet ni servidor.
3. Subí `dataset_candidatos_cv.csv` (o `datos/ejemplo_candidatos.csv` para probar).
4. Revisá el mapeo de columnas, confirmá, y elegí un candidato de la lista.

## Funcionalidades
- Ingesta de .csv, .xlsx y .xls (SheetJS incluido en `libs/`, funciona offline).
- Mapeo de columnas con preselección automática (coincidencia exacta, sinónimos y similitud de texto).
- Lista de candidatos con buscador; al hacer clic se rellena el formulario.
- Persistencia en LocalStorage: archivo importado, mapeo, candidato seleccionado y ediciones del formulario.
- Botón "Limpiar datos guardados".
- Validaciones: archivo vacío, formato no soportado, campos sin mapear, columnas repetidas,
  correo inválido, años de experiencia y salario no numéricos.

## Estructura
```
cv-mapper/
├── index.html
├── styles.css
├── app.js
├── README.md
├── libs/
│   ├── xlsx.full.min.js        (SheetJS 0.18.5)
│   └── LICENSE-sheetjs.txt
└── datos/
    └── ejemplo_candidatos.csv  (datos de prueba)
```
