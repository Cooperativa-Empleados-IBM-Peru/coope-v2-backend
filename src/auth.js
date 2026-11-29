const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");

const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const JWT_SECRET_MIN_LENGTH = 32;
const secret = process.env.JWT_SECRET || "";

// Obligatorio: sin un secreto fuerte cualquiera podria firmar tokens admin/socio.
if (secret.trim().length < JWT_SECRET_MIN_LENGTH) {
  throw new Error(
    `JWT_SECRET is required and must be at least ${JWT_SECRET_MIN_LENGTH} characters long (not set, empty or too short). Refusing to start.`
  );
}

if (!ADMIN_PASSWORD_HASH && !ADMIN_PASSWORD) {
  console.warn(
    "[WARN] Neither ADMIN_PASSWORD_HASH nor ADMIN_PASSWORD is set. Admin login will always fail until one is configured."
  );
}

async function login(user, pass) {
  if (user !== ADMIN_USER) return null;

  let ok = false;
  if (ADMIN_PASSWORD_HASH) {
    ok = await bcrypt.compare(pass, ADMIN_PASSWORD_HASH);
  } else if (ADMIN_PASSWORD) {
    ok = pass === ADMIN_PASSWORD;
  }
  if (!ok) return null;

  return jwt.sign({ role: "admin", user }, secret, { expiresIn: "12h" });
}

function requireAdmin(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "No autorizado." });
  try {
    const payload = jwt.verify(token, secret);
    if (payload.role !== "admin") return res.status(403).json({ error: "Prohibido." });
    req.admin = payload;
    next();
  } catch {
    return res.status(401).json({ error: "Sesión inválida o expirada." });
  }
}

// Socio login — PLACEHOLDER (seam para IBM Verify).
// Hoy solo verifica que el DOCUME existe en el store y emite un JWT
// role:"socio"; en producción esto se reemplaza por la validación del token
// de IBM Verify y la emisión (o mapeo) del JWT interno que usa el resto de
// endpoints del portal.
function socioLogin(socio) {
  const docume = socio && (socio.DOCUME || socio.CODEMPLEADO);
  if (!docume) {
    throw new Error("No se pudo determinar el código de socio (DOCUME/CODEMPLEADO).");
  }
  return jwt.sign({ role: "socio", docume }, secret, { expiresIn: "12h" });
}

// Middleware para endpoints de socio: agrega req.socio = { role, docume }
// sacado del token. Cada socio solo opera su propio DOCUME (PRD §11: editar
// solo sus propios datos); el dueño se valida en cada ruta contra req.socio.
function requireSocio(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "No autorizado." });
  try {
    const payload = jwt.verify(token, secret);
    if (payload.role !== "socio") return res.status(403).json({ error: "Prohibido." });
    req.socio = payload;
    next();
  } catch {
    return res.status(401).json({ error: "Sesión inválida o expirada." });
  }
}

module.exports = { login, requireAdmin, socioLogin, requireSocio };
