const { SignJWT, jwtVerify } = require("jose");
const dataapi = require("./dataapi");

const JWT_SECRET_MIN_LENGTH = 32;
const secret = process.env.JWT_SECRET || "";

// Obligatorio: sin un secreto fuerte cualquiera podria firmar tokens de sesion.
if (secret.trim().length < JWT_SECRET_MIN_LENGTH) {
  throw new Error(
    `JWT_SECRET is required and must be at least ${JWT_SECRET_MIN_LENGTH} characters long (not set, empty or too short). Refusing to start.`
  );
}

const secretKey = new TextEncoder().encode(secret);
const JWT_ALG = "HS256";

// Toda autenticacion es via IBMid (OIDC). No existe login con usuario/contraseña.
// El token de sesion identifica al socio (role:"socio") y lleva el correo
// verificado por IBMid. El perfil Admin NO viaja en el token: se valida contra
// la vista VWCOOPEADMINS de db2 (a traves del dataapi) en cada peticion admin.
async function socioLogin(socio, email) {
  const docume = socio && (socio.DOCUME || socio.CODEMPLEADO);
  if (!docume) {
    throw new Error("No se pudo determinar el código de socio (DOCUME/CODEMPLEADO).");
  }
  const claims = { role: "socio", docume };
  if (email) claims.email = String(email).trim().toLowerCase();
  return new SignJWT(claims)
    .setProtectedHeader({ alg: JWT_ALG })
    .setIssuedAt()
    .setExpirationTime("12h")
    .sign(secretKey);
}

async function verifyToken(token) {
  const { payload } = await jwtVerify(token, secretKey, { algorithms: [JWT_ALG] });
  return payload;
}

function readToken(req) {
  const header = req.headers.authorization || "";
  return header.startsWith("Bearer ") ? header.slice(7) : null;
}

// Middleware para endpoints de socio: agrega req.socio = { role, docume, email? }
// sacado del token. Cada socio solo opera su propio DOCUME (PRD §11: editar
// solo sus propios datos); el dueño se valida en cada ruta contra req.socio.
async function requireSocio(req, res, next) {
  const token = readToken(req);
  if (!token) return res.status(401).json({ error: "No autorizado." });
  try {
    const payload = await verifyToken(token);
    if (payload.role !== "socio") return res.status(403).json({ error: "Prohibido." });
    req.socio = payload;
    next();
  } catch {
    return res.status(401).json({ error: "Sesión inválida o expirada." });
  }
}

// Middleware para endpoints de administrador. Requiere una sesion IBMid valida
// Y que el correo figure en VWCOOPEADMINS (validado en cada peticion, asi que
// revocar un admin en db2 surte efecto de inmediato). Falla cerrado: si el
// dataapi no responde, se deniega el acceso.
async function requireAdmin(req, res, next) {
  const token = readToken(req);
  if (!token) return res.status(401).json({ error: "No autorizado." });

  let payload;
  try {
    payload = await verifyToken(token);
  } catch {
    return res.status(401).json({ error: "Sesión inválida o expirada." });
  }
  if (payload.role !== "socio" || !payload.email) {
    return res.status(403).json({ error: "Prohibido." });
  }

  const check = await dataapi.isAdminEmail(payload.email);
  if (check.status !== "ok") {
    console.error("[auth] admin check unavailable:", check.error);
    return res.status(503).json({ error: "No se pudo validar el perfil de administrador." });
  }
  if (!check.isAdmin) return res.status(403).json({ error: "Prohibido." });

  req.admin = { email: payload.email, docume: payload.docume };
  next();
}

module.exports = { socioLogin, requireSocio, requireAdmin };
