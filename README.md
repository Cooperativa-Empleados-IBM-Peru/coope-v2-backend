# Cooperativa IBM — backend API

A small Express API for the portal. **All authentication is via IBMid (OIDC)** —
there is no username/password login. Administrators are the users listed in the
Db2 view `VWCOOPEADMINS`; that is checked on every admin request through the
data API (`POST {DATAAPI_URL}/users/is-admin`) and fails closed (403 if not an
admin, 503 if the data API is unreachable). It provides:

- `GET /api/auth/verify/login` / `GET /api/auth/verify/callback` — IBMid (OIDC) login; sets the httpOnly `auth_token` cookie
- `GET /api/auth/me` — current session: `{ socio, source, isAdmin }` (`isAdmin` comes from `VWCOOPEADMINS`)
- `POST /api/auth/socio-login` — dev-only (`ALLOW_SOCIO_LOGIN=true`), disabled by default
- `GET /api/content` — public: `{ anuncios, proveedores, tasas, servicios, ... }`, plus `updatedAt` (global) and `sectionUpdatedAt` (`{ tasas, ahorroTasas, anuncios, proveedores, historia, productos, servicios, ... }`) with the ISO timestamp of the last change to each section. El frontend hace *polling* de este endpoint cada 8 s y re-hidrata solo cuando cambia `updatedAt` (y no hay una edición admin en curso), de modo que las publicaciones se ven en todos los navegadores sin recargar.
- `POST /api/anuncios` / `DELETE /api/anuncios/:id` — admin only. Al crear un anuncio se envía un correo (BCC) a todos los socios con `NOMBC2` válido; la respuesta incluye `notified: { sent, skipped, source }`. La lista de destinatarios sale de db2 (padrón completo) cuando `DATAAPI_ENABLED=true`, unida con los socios que solo están en el mirror local; si db2 falla se cae al mirror local con un aviso. Requiere `SMTP_HOST` / `SMTP_USER` / `SMTP_PASS` (ver `.env.example`); si faltan, el anuncio se publica igual y el envío se omite con un aviso en el log.
- `POST /api/proveedores` / `PUT /api/proveedores/:id` / `DELETE /api/proveedores/:id` — admin only. El payload acepta `destacado` (bool): los proveedores con `destacado:true` encabezan el carrusel "Destacados de la semana". Al **crear** un proveedor se notifica por correo (BCC) a los socios igual que con los anuncios (mismo `SMTP_*`; respuesta con `notified: { sent, skipped }`).
- `PUT /api/tasas` — admin only
- `PUT /api/productos/:key` / `PUT /api/servicios/:key` — admin only; edita `title` / `desc` (productos también `cat`) del mapa fijo de tarjetas. Keys de servicios: `seguro-autos`, `fondo-sepelio`, `oncosalud`.
- `POST /api/socios/txt` — admin only; serializes partner updates to the 21-field semicolon-delimited TXT for the AS400

Storage is pluggable: a JSON file by default (fine for local testing), or
IBM Cloudant for a real deployment (`STORAGE=cloudant`).

## 1. Run it locally first

```bash
cd backend
cp .env.example .env
npm install
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"  # paste into JWT_SECRET in .env
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"  # run again: paste into STATE_SECRET in .env (must differ from JWT_SECRET)
npm start
```

The API listens on `http://localhost:8080`. Quick check:

```bash
curl http://localhost:8080/api/health
```

Sign in through the browser at `/api/auth/verify/login` (IBMid). Admin
endpoints additionally require the account to be listed in `VWCOOPEADMINS`, and
`DATAAPI_URL` must point to a reachable `coope-backend`.

With `STORAGE=file` (the default), data is kept in `backend/data.json`, created
automatically on first run.

## 2. Deploy to IBM Cloud

This app is designed for **IBM Cloud Code Engine** (serverless containers) +
**IBM Cloudant** (managed database) — no server to patch, scales to zero when idle.

### Install the CLI (once)

```bash
curl -fsSL https://clis.cloud.ibm.com/install/osx | sh   # macOS; see cloud.ibm.com/docs/cli for other OSes
ibmcloud login --sso                                      # or `ibmcloud login -u ...`
ibmcloud target -g Default                                # or your resource group
ibmcloud plugin install code-engine
```

### Create a Cloudant instance (persistent storage)

```bash
ibmcloud resource service-instance-create coop-cloudant cloudantnosqldb lite us-south
ibmcloud resource service-key-create coop-cloudant-key Manager --instance-name coop-cloudant
ibmcloud resource service-key coop-cloudant-key   # note the "url" and "apikey" values
```

`lite` is Cloudant's free tier — fine for this app's traffic.

### Create the Code Engine project and app

```bash
ibmcloud ce project create --name coop-backend
ibmcloud ce project select --name coop-backend

# Build straight from this backend/ folder's source (no Docker needed locally)
ibmcloud ce application create --name coop-api \
  --build-source . \
  --strategy buildpacks \
  --port 8080 \
  --min-scale 0 --max-scale 2 \
  --env STORAGE=cloudant \
  --env CLOUDANT_AUTH_TYPE=IAM \
  --env CLOUDANT_DB=cooperativa-ibm \
  --env ALLOWED_ORIGIN=https://aliceparedes.github.io

# Store secrets separately (not as plain env vars)
ibmcloud ce secret create --name coop-secrets \
  --from-literal CLOUDANT_URL=<url from service-key output> \
  --from-literal CLOUDANT_APIKEY=<apikey from service-key output> \
  --from-literal JWT_SECRET=<random string, min 32 chars> \
  --from-literal STATE_SECRET=<a different random string, min 32 chars>

ibmcloud ce application update --name coop-api --env-from-secret coop-secrets
```

(If you'd rather build a container image yourself, the included `Dockerfile`
works too: `ibmcloud ce application create --name coop-api --image <your-registry-image> --port 8080 ...`
with the same env/secret flags.)

### Get the app's public URL

```bash
ibmcloud ce application get --name coop-api --output url
```

Copy that URL — you'll paste it into the frontend's `apiBase` (see the main
project's HTML file, near the top of the `Component` class) so the site
starts calling your live backend instead of holding admin edits only in the
browser tab.

### Update `ALLOWED_ORIGIN`

Set it to the exact origin your site is served from (e.g.
`https://aliceparedes.github.io` or your custom domain) so only your site can
call the API:

```bash
ibmcloud ce application update --name coop-api --env ALLOWED_ORIGIN=https://your-domain
```

## Autoservicio de socios + export TXT para el AS400

Los socios actualizan su propio perfil desde el sitio; el administrador solo
**descarga el TXT bulk** con todos los socios (formato delimitado por `;`, 21
campos, CRLF) para cargarlo en el AS400.

### Flujo

1. **Socio** entra a su perfil — login actual **placeholder** en
   `POST /api/auth/socio-login` (seam para IBM Verify; hoy valida el DOCUME en
   el store y emite el JWT `role:"socio"`) — y edita sus datos →
   `GET /api/socios/:docume` para leer su registro y
   `PUT /api/socios/:docume` para guardar cambios.
2. **Admin** entra, nav **Descargar TXT**, y pulsa **Descargar TXT**: baja
   `socios-{YYYYMMDD}.txt` con todos los socios actualizados.
3. Entregar ese archivo a José para cargarlo en el AS400.

El admin **no edita socios desde la web**; eso se hace directo en el AS400.

### Convenciones del TXT

- Formato de José: filas separadas por `;`, exactamente **21 campos por fila**
  (20 separadores, sin `;` final), line endings CRLF, UTF-8. El AS400 carga cada
  fila partiéndola con `;` y validando que tenga exactamente 21 partes.
- **21 campos** en orden fijo (ver `LAYOUT` en `backend/src/txt.js`):
  `DOCUME(6) | TIPDID(1) | DOCIDE(11) | APEPAT(20) | APEMAT(20) | NOMBRE(30) |
  DIRECC(80) | LOCALI(40) | PROVIN(40) | DEPART(40) | NCOMPL(60) |
  NOMBC2(50) | TELCEL(9) | NACION(1) | CCIUDA(6) | NOMCON(40) | DNICY(8, DNI
  del cónyuge) | ESTCIV(1) | CARGAM(2) | OFICIO(20) | SECTO1(2)`.
- **Campo vacío = no tocar** → se escribe como `;` consecutivo (nada entre
  separadores) y el AS400 conserva el valor actual.
- La **clave de la fila** es `DOCUME` y siempre se manda (nunca vacío).
- `;` y saltos de línea están prohibidos dentro de cualquier valor (romperían
  el formato delimitado).

### Endpoint

`POST /api/socios/txt` (admin only) — serializa **todos** los socios de la BD
(autoservicio + demo), sin body.

Responde `200 { ok, txt, bytes }` o `422 { error, report }` donde `report`
es una lista de filas con errores, p.ej.:

```json
{
  "error": "Hay filas con errores.",
  "report": [
    { "row": 1, "docume": "100001", "errors": [{ "key": "DNICY", "field": "DNICY", "msg": "..." }] }
  ]
}
```

Las filas con errores se aíslan (el TXT no se genera si alguna falla). El
layout exacto de campos vive en `backend/src/txt.js` (21 campos, delimitado,
CRLF). Los catálogos TIPDID / NACION / ESTCIV están en el frontend y en el
`.dc.html` (constantes `OPTS`). El fixture de referencia
`backend/test/fixtures/cooperativa-txt-prueba.gold.txt` reproduce el formato
acordado con José y se verifica con `node test/txt.gold.test.js` en `backend/`.

## Notificaciones por correo (anuncios / proveedores)

Al crear un anuncio (`POST /api/anuncios`) o un proveedor (`POST /api/proveedores`)
se envía un correo (BCC) a todos los socios con `NOMBC2` válido. Requiere
`SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` /
`MAIL_FROM` (ver `.env.example`); si faltan, la publicación se hace igual y el
envío se omite con un aviso en el log. La respuesta incluye
`notified: { sent, skipped, source }`.

Destinatarios: `src/reads.js → listSociosForNotify()`. Con `DATAAPI_ENABLED=true`
sale el padrón completo de db2 (`dataapi.listAllSocios()`, `limit`
= `DATAAPI_LIST_LIMIT`, default 10000) unido con los socios que solo están en el
mirror local; si db2 falla se cae al mirror local con un aviso. El envío es
best-effort: nunca aborta ni revierte la creación.

> **Recordatorio — cobertura de correos (verificado contra `coop-dataapi`, 2026-08):**
> de **935** socios en db2, solo **530** tienen correo en `NOMBC2`; los otros
> **405 (43%) no reciben nada**. Es un hueco de datos en db2, no del código.
> Antes de anunciar "llega a todos", revisar que suba la cobertura de `NOMBC2`.
>
> db2 también tiene `EMAILEMPLEADO` / `EMAILEMPLEADO2`, y en algunas filas no
> coinciden con `NOMBC2`. Si `NOMBC2` resulta no ser la dirección de contacto
> fiable, hay que revisar qué campo usar como destinatario — pero eso es zona
> S-400 / integración de socios, confirmar con quien lleva la migración antes de
> tocarlo.

## Notes

- The admin account is a single set of credentials (no per-user accounts) —
  matches the site's current "one admin, one public" design.
- Post "likes" stay client-side only (not synced) — only anuncios,
  proveedores, and tasas are persisted through the API.
- With `STORAGE=file`, data lives in a file inside the container. Code
  Engine's filesystem isn't guaranteed to persist across restarts/scaling —
  use `STORAGE=cloudant` for anything beyond local testing.
