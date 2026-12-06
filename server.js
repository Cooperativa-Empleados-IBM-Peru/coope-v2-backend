const express = require("express");
const cors = require("cors");

// Configuracion del Dotenv (solo fuera de produccion: en produccion las variables vienen del entorno
// y dotenv es una devDependency que no se instala en la imagen)
if (process.env.NODE_ENV !== "production") {
	require("dotenv").config();
}

const { requireAdmin, socioLogin, requireSocio } = require("./src/auth");
const dataapi = require("./src/dataapi");
const verify = require("./src/verify");
const store = require("./src/store");
const txt = require("./src/txt");
const reads = require("./src/reads");
const mailer = require("./src/mailer");

const app = express();
app.use(express.json({ limit: "20mb" }));

const allowedOrigins = (process.env.ALLOWED_ORIGIN || "*").split(",").map((o) => o.trim());
app.use(
  cors({
    origin: allowedOrigins.includes("*") ? "*" : allowedOrigins,
    credentials: true
  })
);

// Cookie parser (para IBM Verify state + auth_token)
app.use(require("cookie-parser")());

// Middleware: cookie → Authorization header (compatible con requireSocio existente)
app.use(verify.cookieToAuth);

app.get("/api/health", (req, res) => res.json({ ok: true }));

// No hay login con usuario/contraseña: toda autenticacion (socios y admins) es
// via IBMid (OIDC), ver /api/auth/verify/*. El perfil Admin se valida contra la
// vista VWCOOPEADMINS de db2 (via dataapi) en requireAdmin.

// Socio login — PLACEHOLDER (seam para IBM Verify).
// DESHABILITADO EN PRODUCCIÓN: todos los socios entran con IBMid (OIDC),
// nunca con DOCUME. Este endpoint solo se activa en desarrollo con
// ALLOW_SOCIO_LOGIN=true (para probar el flujo de perfil sin OIDC).
app.post("/api/auth/socio-login", async (req, res) => {
  if (process.env.ALLOW_SOCIO_LOGIN !== "true") {
    return res.status(403).json({ error: "Login por DOCUME deshabilitado. Usa IBMid." });
  }
  const { docume } = req.body || {};
  if (!docume || !String(docume).trim()) {
    return res.status(400).json({ error: "Falta el código de socio (DOCUME)." });
  }
  const key = String(docume).trim();
  let read;
  try {
    read = await reads.readSocio(store, key);
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message });
  }
  if (!read.socio) return res.status(404).json({ error: "Socio no encontrado con el código " + key });
  const token = await socioLogin(read.socio);
  res.json({ token, socio: read.socio, source: read.source });
});

// ─── IBM Verify OIDC ────────────────────────────────────────────────────────
// Redirect al login de IBM Verify (genera state firmado en cookie)
app.get("/api/auth/verify/login", verify.verifyLoginHandler);

// Callback de IBM Verify: valida state → exchange code → validateIdToken → socioLogin → cookie
app.get("/api/auth/verify/callback", verify.verifyCallbackHandler);

// Logout: limpiar cookie
app.post("/api/auth/verify/logout", (req, res) => {
  verify.clearAuthCookie(res);
  res.json({ ok: true });
});

// Get current socio from auth cookie (used after OIDC redirect).
// isAdmin viene de VWCOOPEADMINS (via dataapi); solo informa a la UI: la
// autorizacion real la hace requireAdmin en cada endpoint admin.
app.get("/api/auth/me", requireSocio, async (req, res) => {
  try {
    const read = await reads.readSocio(store, req.socio.docume);
    let isAdmin = false;
    if (req.socio.email) {
      const check = await dataapi.isAdminEmail(req.socio.email);
      if (check.status === "ok") isAdmin = check.isAdmin;
      else console.error("[auth/me] admin check unavailable:", check.error);
    }
    res.json({ socio: read.socio, source: read.source, isAdmin });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Secciones de contenido público del portal. Se listan explícitamente para no
// filtrar nunca `socios` / `changes` / `batches` (PII) por este endpoint público,
// que además el frontend sondea cada pocos segundos.
const PUBLIC_CONTENT_KEYS = [
  "tasas",
  "anuncios",
  "proveedores",
  "historia",
  "productos",
  "servicios",
  "prestamos",
  "docLinks",
  "ahorroInfo",
  "ahorroTasas",
  "sectionUpdatedAt",
  "updatedAt"
];

app.get("/api/content", async (req, res) => {
  const data = await store.getAll();
  const publicData = {};
  for (const k of PUBLIC_CONTENT_KEYS) {
    if (data[k] !== undefined) publicData[k] = data[k];
  }
  res.json(publicData);
});

app.post("/api/anuncios", requireAdmin, async (req, res) => {
  const { text } = req.body || {};
  if (!text || !text.trim()) return res.status(400).json({ error: "El anuncio no puede estar vacío." });
  const post = await store.addAnuncio(text.trim());

  // Notifica a todos los socios con correo válido (db2 completo si DATAAPI_ENABLED,
  // si no el mirror local). No bloquea ni falla la publicación.
  let notified = null;
  try {
    const { socios, source } = await reads.listSociosForNotify(store);
    notified = { ...(await mailer.sendAnuncioEmail(post, socios)), source };
  } catch (e) {
    console.error(`[anuncios] no se pudo notificar el anuncio ${post.id}: ${e.message}`);
  }

  res.status(201).json({ ...post, notified });
});

app.delete("/api/anuncios/:id", requireAdmin, async (req, res) => {
  await store.removeAnuncio(req.params.id);
  res.status(204).end();
});

function parseProveedorPayload(body) {
  const { name, cat, desc, disc, photo, link, docs, links, destacado } = body || {};
  if (!name || !name.trim()) return { error: "Falta el nombre del proveedor." };
  if (photo && !/^data:image\//.test(photo)) return { error: "El adjunto debe ser una imagen." };
  const cleanDocs = Array.isArray(docs)
    ? docs
        .filter((d) => d && typeof d.name === "string" && typeof d.data === "string" && /^data:/.test(d.data))
        .map((d) => ({ name: d.name.trim(), data: d.data }))
    : [];
  const cleanLinks = Array.isArray(links)
    ? links
        .filter((l) => l && typeof l.url === "string" && /^https?:\/\//i.test(l.url))
        .map((l) => ({ label: (typeof l.label === "string" && l.label.trim()) || l.url, url: l.url }))
    : [];
  return {
    payload: {
      name: name.trim(),
      cat: (cat || "").trim() || "General",
      desc: (desc || "").trim(),
      disc: (disc || "").trim() || "Beneficios",
      photo: (photo || "").trim(),
      link: (link || "").trim(),
      docs: cleanDocs,
      links: cleanLinks,
      destacado: !!destacado
    }
  };
}

app.post("/api/proveedores", requireAdmin, async (req, res) => {
  const { error, payload } = parseProveedorPayload(req.body);
  if (error) return res.status(400).json({ error });
  const prov = await store.addProveedor(payload);

  // Notifica a los socios del nuevo convenio (db2 completo si DATAAPI_ENABLED,
  // si no el mirror local). No bloquea ni falla la creación.
  let notified = null;
  try {
    const { socios, source } = await reads.listSociosForNotify(store);
    notified = { ...(await mailer.sendProveedorEmail(prov, socios)), source };
  } catch (e) {
    console.error(`[proveedores] no se pudo notificar el proveedor ${prov.id}: ${e.message}`);
  }

  res.status(201).json({ ...prov, notified });
});

app.put("/api/proveedores/:id", requireAdmin, async (req, res) => {
  const { error, payload } = parseProveedorPayload(req.body);
  if (error) return res.status(400).json({ error });
  const prov = await store.updateProveedor(req.params.id, payload);
  if (!prov) return res.status(404).json({ error: "Proveedor no encontrado." });
  res.json(prov);
});

app.delete("/api/proveedores/:id", requireAdmin, async (req, res) => {
  await store.removeProveedor(req.params.id);
  res.status(204).end();
});

app.put("/api/tasas", requireAdmin, async (req, res) => {
  const allowed = ["sola-firma", "consumo", "largo-plazo", "automotriz", "hipotecario", "garantia", "academico"];
  const patch = {};
  for (const k of allowed) {
    const v = req.body && req.body[k];
    if (typeof v === "number" && !Number.isNaN(v)) patch[k] = v;
  }
  const tasas = await store.updateTasas(patch);
  res.json(tasas);
});

const PRODUCTO_KEYS = ["bebidas", "rimac", "movistar", "perufarma", "smartfit", "oncosalud"];

app.put("/api/productos/:key", requireAdmin, async (req, res) => {
  if (!PRODUCTO_KEYS.includes(req.params.key)) return res.status(404).json({ error: "Producto no encontrado." });
  const { title, cat, desc } = req.body || {};
  const patch = {};
  if (typeof title === "string") patch.title = title.trim();
  if (typeof cat === "string") patch.cat = cat.trim();
  if (typeof desc === "string") patch.desc = desc.trim();
  const producto = await store.updateProducto(req.params.key, patch);
  res.json(producto);
});

const SERVICIO_KEYS = ["seguro-autos", "fondo-sepelio", "oncosalud"];

app.put("/api/servicios/:key", requireAdmin, async (req, res) => {
  if (!SERVICIO_KEYS.includes(req.params.key)) return res.status(404).json({ error: "Servicio no encontrado." });
  const { title, desc } = req.body || {};
  const patch = {};
  if (typeof title === "string") patch.title = title.trim();
  if (typeof desc === "string") patch.desc = desc.trim();
  const servicio = await store.updateServicio(req.params.key, patch);
  res.json(servicio);
});

const PRESTAMO_KEYS = ["sola-firma", "consumo", "largo-plazo", "automotriz", "hipotecario", "garantia", "academico"];
const PRESTAMO_NUMERIC_FIELDS = ["montoMin", "montoMax", "montoStep", "plazoMin", "plazoMax", "plazoStep", "bank", "defMonto", "defPlazo"];

app.put("/api/prestamos/:key", requireAdmin, async (req, res) => {
  if (!PRESTAMO_KEYS.includes(req.params.key)) return res.status(404).json({ error: "Préstamo no encontrado." });
  const body = req.body || {};
  const patch = {};
  if (typeof body.title === "string") patch.title = body.title.trim();
  if (typeof body.desc === "string") patch.desc = body.desc.trim();
  for (const k of PRESTAMO_NUMERIC_FIELDS) {
    const v = body[k];
    if (typeof v === "number" && !Number.isNaN(v)) patch[k] = v;
  }
  const prestamo = await store.updateLoanProduct(req.params.key, patch);
  res.json(prestamo);
});

function parseHistoriaPayload(body) {
  const { date, text } = body || {};
  if (!date || !String(date).trim()) return { error: "Falta la fecha." };
  if (!text || !String(text).trim()) return { error: "Falta el texto." };
  return { payload: { date: String(date).trim(), text: String(text).trim() } };
}

app.post("/api/historia", requireAdmin, async (req, res) => {
  const { error, payload } = parseHistoriaPayload(req.body);
  if (error) return res.status(400).json({ error });
  const h = await store.addHistoria(payload);
  res.status(201).json(h);
});

app.put("/api/historia/:id", requireAdmin, async (req, res) => {
  const { error, payload } = parseHistoriaPayload(req.body);
  if (error) return res.status(400).json({ error });
  const h = await store.updateHistoria(req.params.id, payload);
  if (!h) return res.status(404).json({ error: "Elemento no encontrado." });
  res.json(h);
});

app.delete("/api/historia/:id", requireAdmin, async (req, res) => {
  await store.removeHistoria(req.params.id);
  res.status(204).end();
});

const DOCLINK_KEYS = ["estatuto", "memorias", "directiva", "organigrama"];

app.put("/api/doclinks/:key", requireAdmin, async (req, res) => {
  if (!DOCLINK_KEYS.includes(req.params.key)) return res.status(404).json({ error: "Documento no encontrado." });
  const { label, url } = req.body || {};
  const patch = {};
  if (typeof label === "string") patch.label = label.trim();
  if (typeof url === "string") {
    if (url.trim() && !/^https?:\/\//i.test(url.trim())) return res.status(400).json({ error: "El enlace debe comenzar con http:// o https://." });
    patch.url = url.trim();
  }
  const docLink = await store.updateDocLink(req.params.key, patch);
  res.json(docLink);
});

const AHORRO_INFO_KEYS = ["simple", "plazoFijo"];

app.put("/api/ahorro-info/:key", requireAdmin, async (req, res) => {
  if (!AHORRO_INFO_KEYS.includes(req.params.key)) return res.status(404).json({ error: "No encontrado." });
  const { title, items } = req.body || {};
  const patch = {};
  if (typeof title === "string") patch.title = title.trim();
  if (Array.isArray(items)) patch.items = items.map((i) => String(i).trim()).filter(Boolean);
  const info = await store.updateAhorroInfo(req.params.key, patch);
  res.json(info);
});

function parseAhorroTasaPayload(body) {
  const { plazo, soles, dolares } = body || {};
  if (!plazo || !String(plazo).trim()) return { error: "Falta el plazo." };
  if (!soles || !String(soles).trim()) return { error: "Falta la tasa en soles." };
  if (!dolares || !String(dolares).trim()) return { error: "Falta la tasa en dólares." };
  return { payload: { plazo: String(plazo).trim(), soles: String(soles).trim(), dolares: String(dolares).trim() } };
}

app.post("/api/ahorro-tasas", requireAdmin, async (req, res) => {
  const { error, payload } = parseAhorroTasaPayload(req.body);
  if (error) return res.status(400).json({ error });
  const t = await store.addAhorroTasa(payload);
  res.status(201).json(t);
});

app.put("/api/ahorro-tasas/:id", requireAdmin, async (req, res) => {
  const { error, payload } = parseAhorroTasaPayload(req.body);
  if (error) return res.status(400).json({ error });
  const t = await store.updateAhorroTasa(req.params.id, payload);
  if (!t) return res.status(404).json({ error: "Elemento no encontrado." });
  res.json(t);
});

app.delete("/api/ahorro-tasas/:id", requireAdmin, async (req, res) => {
  await store.removeAhorroTasa(req.params.id);
  res.status(204).end();
});

// ---------- socios: perfiles autoservicio + TXT bulk para el AS400 ----------
// Los socios leen/actualizan su propio perfil (login demo) y el admin genera
// el TXT delimitado con todos los socios desde la BD.

function pickSocioFields(body) {
  const out = {};
  for (const col of txt.LAYOUT) {
    const k = col.key;
    if (k === "DOCUME") continue;
    if (col.readOnly) continue; // identity/nationality locked: never writable
    if (body[k] !== undefined) out[k] = body[k] == null ? "" : String(body[k]);
  }
  return out;
}

// lista todos los socios (admin)
app.get("/api/socios", requireAdmin, async (req, res) => {
  const socios = await store.listSocios();
  res.json({ socios });
});

// perfil de un socio (requiere token de socio — placeholder IBM Verify)
// db2 autoritativo si DATAAPI_ENABLED; si no, mirror local. El overlay de
// cambios pendientes solo se aplica sobre base db2 (Fase C).
app.get("/api/socios/:docume", requireSocio, async (req, res) => {
  if (String(req.params.docume).trim() !== String(req.socio.docume).trim()) {
    return res.status(403).json({ error: "Solo puedes ver tu propio perfil." });
  }
  let read;
  try {
    read = await reads.readSocio(store, req.params.docume);
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message });
  }
  if (!read.socio) return res.status(404).json({ error: "Socio no encontrado." });
  const body = { socio: read.socio, source: read.source };
  if (read.overlaid && read.overlaid.length) body.overlaid = read.overlaid;
  if (read.autoCleared && read.autoCleared.length) body.autoCleared = read.autoCleared;
  res.json(body);
});

// actualizar perfil de un socio (autoservicio demo)
app.put("/api/socios/:docume", requireSocio, async (req, res) => {
  const docume = String(req.params.docume || "").trim();
  if (docume !== String(req.socio.docume).trim()) {
    return res.status(403).json({ error: "Solo puedes editar tu propio perfil." });
  }
  let existing = null;
  try {
    const read = await reads.readSocio(store, docume);
    existing = read.socio || null;
  } catch (e) {
    console.error("[PUT socio] db2 read failed, falling back to mirror:", e.message);
    existing = await store.getSocio(docume);
  }
  const base = existing || { DOCUME: docume };
  const patch = pickSocioFields(req.body || {});
  const next = { ...base, ...patch, DOCUME: docume };

  const errors = txt.validateRow(next);
  if (docume.trim() === "") errors.unshift({ key: "DOCUME", field: "DOCUME", msg: "DOCUME es obligatorio (clave del socio)." });
  if (errors.length) {
    res.statusCode = 422;
    return res.json({ error: "Hay campos con errores.", report: [{ row: 1, docume, errors }] });
  }

  // Persist the updated profile
  await store.saveSocio(next);

  // Create pending changes for each modified field
  const changes = [];
  for (const [field, value] of Object.entries(patch)) {
    if (field !== "DOCUME" && value !== (existing ? existing[field] : undefined)) {
      const change = await store.addChange({
        docume,
        field,
        value,
        previousValue: existing ? existing[field] : null
      });
      changes.push(change);
    }
  }

  res.json({ ok: true, socio: next, pendingChanges: changes.length });
});

// genera el TXT delimitado con cambios pendientes (admin)
app.post("/api/socios/txt", requireAdmin, async (req, res) => {
  const pendingChanges = await store.getPendingChanges();
  if (!pendingChanges.length) {
    return res.status(400).json({ error: "No hay cambios pendientes." });
  }

  // Consolidate changes by socio (last value wins per field)
  const changesBySocio = {};
  for (const change of pendingChanges) {
    if (!changesBySocio[change.docume]) {
      changesBySocio[change.docume] = { DOCUME: change.docume };
    }
    // Last value wins for the same field
    changesBySocio[change.docume][change.field] = change.value;
  }

  // Build rows from consolidated changes
  const rows = Object.values(changesBySocio);
  const result = txt.build(rows);
  
  if (result.hasErrors) {
    res.statusCode = 422;
    return res.json({ error: "Hay filas con errores.", report: result.report });
  }

  // Create batch
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").split(".")[0];
  const batchId = `BATCH-${timestamp}`;
  const filename = `socios_delta_${timestamp}.txt`;
  
  const batch = await store.createBatch({
    id: batchId,
    filename,
    recordCount: rows.length,
    status: "EXPORTED",
    createdBy: (req.admin && req.admin.email) || "unknown",
    txt: result.txt  // Store the TXT content with the batch
  });

  // Mark all pending changes as EXPORTED and associate with batch
  for (const change of pendingChanges) {
    await store.updateChangeStatus(change.id, "EXPORTED", batch.id);
  }

  res.json({
    ok: true,
    batch: {
      id: batch.id,
      filename: batch.filename,
      recordCount: batch.recordCount,
      createdAt: batch.createdAt
    },
    txt: result.txt,
    bytes: Buffer.byteLength(result.txt, "utf8")
  });
});
// admin: ver cambios pendientes
app.get("/api/admin/pending-changes", requireAdmin, async (req, res) => {
  const pendingChanges = await store.getPendingChanges();
  
  // Group by socio for easier display
  const changesBySocio = {};
  for (const change of pendingChanges) {
    if (!changesBySocio[change.docume]) {
      changesBySocio[change.docume] = {
        docume: change.docume,
        changes: []
      };
    }
    changesBySocio[change.docume].changes.push({
      id: change.id,
      field: change.field,
      value: change.value,
      previousValue: change.previousValue,
      createdAt: change.createdAt
    });
  }

  const summary = {
    totalSocios: Object.keys(changesBySocio).length,
    totalChanges: pendingChanges.length,
    socios: Object.values(changesBySocio)
  };

  res.json(summary);
});

// admin: ver historial de batches
app.get("/api/admin/batches", requireAdmin, async (req, res) => {
  const batches = await store.listBatches();
  // Sort by creation date, newest first
  batches.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ batches });
});

// admin: obtener un batch específico
app.get("/api/admin/batches/:id", requireAdmin, async (req, res) => {
  const batch = await store.getBatch(req.params.id);
  if (!batch) return res.status(404).json({ error: "Batch no encontrado." });
  
  // Get all changes associated with this batch
  const allChanges = await store.listChanges();
  const batchChanges = allChanges.filter((c) => c.batchId === batch.id);
  
  res.json({ batch, changes: batchChanges });
});

// admin: download historical batch TXT
app.get("/api/admin/batches/:id/download", requireAdmin, async (req, res) => {
  const batch = await store.getBatch(req.params.id);
  
  if (!batch) {
    return res.status(404).json({ error: "Batch no encontrado." });
  }
  
  if (!batch.txt) {
    return res.status(404).json({
      error: "El TXT de este batch no está disponible. Los batches antiguos no almacenaban el contenido."
    });
  }
  
  // Return the historical TXT content
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${batch.filename}"`);
  res.send(batch.txt);
});


const port = process.env.PORT || 8080;
app.listen(port, () => console.log(`Cooperativa IBM backend listening on port ${port}`));
