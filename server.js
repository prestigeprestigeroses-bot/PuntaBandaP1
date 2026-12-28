// server.js
// -------------------------------------------------------------
// Backend para Empaque — Rendimiento por bonchador (PRESTIGE P2)
// Formatos de escaneo:
//   • Bonchador + tallos: B16-T20
//   • Variedad + grado : V01-60
//   • Lámina           : L1, L2, L3 ...
//
// Guarda en DB:
//   worker, worker_name, tallos, variedad_id, grado_cm, lamina_id, lamina_nombre
//
// Requisito en DB:
//   ALTER TABLE public.scans
//   ADD COLUMN IF NOT EXISTS lamina_id character varying(20);
//   ADD COLUMN IF NOT EXISTS worker_name character varying(120);
//   ADD COLUMN IF NOT EXISTS lamina_nombre character varying(120);
//
// Incluye SSE para actualizaciones en tiempo real.
// -------------------------------------------------------------

const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");
const path = require("path");
const crypto = require("crypto");
const ExcelJS = require("exceljs");

// FORZAR ZONA HORARIA COLOMBIA
process.env.TZ = "America/Bogota";

const app = express();
app.use(cors());
app.use(express.json());

// -----------------------------
// Conexión a Postgres
// -----------------------------
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

// -----------------------------
// Configuración y estado
// -----------------------------
const WORKER_MIN = 1;
const WORKER_MAX = 20;
const VALID_FINCAS = new Set(["P1", "P2", "P3", "TRCRO"]);
const REPORT_PASSWORD = process.env.REPORT_PASSWORD || "P1-INFORME-2026";
const APP_ACCESS_PASSWORD = process.env.APP_ACCESS_PASSWORD || REPORT_PASSWORD;
const SESSION_COOKIE_NAME = "punta_banda_session";
const SESSION_DURATION_MS = 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
// Pesos base: se varían por variedad/finca y luego se normalizan hasta completar 100%.
const GRADE_ESTIMATE_PERCENTAGES = [
  { grado: 40, porcentaje: 15 },
  { grado: 50, porcentaje: 25 },
  { grado: 60, porcentaje: 45 },
  { grado: 70, porcentaje: 10 },
  { grado: 80, porcentaje: 1 },
  { grado: 90, porcentaje: 1 },
];

// Caché de nombres persistidos en PostgreSQL (p.ej. { B01: "Juan" })
let workerNameMap = {};
let scansNameColumnsReady = false;
let workerNamesTableReady = false;
let dataProtectionSchemaPromise = null;
let scansTimestampTypePromise = null;

// Conjunto de clientes SSE conectados
const clients = new Set();

const loginFailures = new Map();

function parseCookies(cookieHeader = "") {
  const cookies = {};
  for (const part of String(cookieHeader || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
  }
  return cookies;
}

function sessionSecret() {
  const configuredSecret = String(process.env.APP_SESSION_SECRET || "").trim();
  const source = configuredSecret || `${APP_ACCESS_PASSWORD}|punta-banda-p1-session-v1`;
  return crypto.createHash("sha256").update(source, "utf8").digest();
}

function signSessionValue(value) {
  return crypto.createHmac("sha256", sessionSecret()).update(String(value), "utf8").digest("base64url");
}

function createSessionToken(now = Date.now()) {
  const expiresAt = Number(now) + SESSION_DURATION_MS;
  const value = `v1.${expiresAt}`;
  return `${value}.${signSessionValue(value)}`;
}

function verifySessionToken(token, now = Date.now()) {
  const match = /^v1\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(String(token || ""));
  if (!match) return false;

  const expiresAt = Number(match[1]);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Number(now)) return false;

  const value = `v1.${match[1]}`;
  return secureTextEquals(match[2], signSessionValue(value));
}

function requestHasValidSession(req) {
  const cookies = parseCookies(req.headers.cookie);
  return verifySessionToken(cookies[SESSION_COOKIE_NAME]);
}

function cookieSecuritySuffix(req) {
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  return req.secure || forwardedProto === "https" || process.env.NODE_ENV === "production"
    ? "; Secure"
    : "";
}

function setSessionCookie(req, res) {
  const maxAgeSeconds = Math.floor(SESSION_DURATION_MS / 1000);
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(createSessionToken())}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${cookieSecuritySuffix(req)}`
  );
}

function clearSessionCookie(req, res) {
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecuritySuffix(req)}`
  );
}

function loginClientKey(req) {
  return String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "desconocido")
    .split(",")[0]
    .trim();
}

function getLoginFailureState(key, now = Date.now()) {
  const current = loginFailures.get(key);
  if (!current || current.resetAt <= now) {
    const fresh = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    loginFailures.set(key, fresh);
    return fresh;
  }
  return current;
}

app.get("/login", (req, res) => {
  if (requestHasValidSession(req)) return res.redirect(302, "/");
  res.setHeader("Cache-Control", "no-store");
  return res.sendFile(path.join(__dirname, "public", "login.html"));
});

app.get("/api/auth/status", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  return res.json({ authenticated: requestHasValidSession(req) });
});

app.post("/api/auth/login", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const key = loginClientKey(req);
  const state = getLoginFailureState(key);

  if (state.count >= LOGIN_MAX_FAILURES) {
    const retryAfterSeconds = Math.max(1, Math.ceil((state.resetAt - Date.now()) / 1000));
    res.setHeader("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({ error: "Demasiados intentos. Espere unos minutos y vuelva a intentar." });
  }

  if (!secureTextEquals(req.body?.password, APP_ACCESS_PASSWORD)) {
    state.count += 1;
    return res.status(401).json({ error: "Contraseña incorrecta" });
  }

  loginFailures.delete(key);
  setSessionCookie(req, res);
  return res.json({ ok: true });
});

app.post("/api/auth/logout", (req, res) => {
  clearSessionCookie(req, res);
  return res.json({ ok: true });
});

app.use((req, res, next) => {
  if (requestHasValidSession(req)) return next();

  res.setHeader("Cache-Control", "no-store");
  if (req.path.startsWith("/api/")) {
    return res.status(401).json({ error: "Sesión vencida. Ingrese nuevamente." });
  }
  return res.redirect(302, "/login");
});

// Servir la aplicación solo después de validar la sesión.
app.use(express.static(path.join(__dirname, "public"), { index: false }));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

/* ==========================================================
   RUTAS DE API
   ========================================================== */

function buildWorkersList() {
  return Array.from({ length: WORKER_MAX - WORKER_MIN + 1 }, (_, index) => {
    const workerNumber = WORKER_MIN + index;
    const code = `B${String(workerNumber).padStart(2, "0")}`;
    return { code, name: workerNameMap[code] || code };
  });
}

// Lista de bonchadores con nombres persistidos
app.get("/api/workers", async (req, res) => {
  try {
    await loadWorkerNames();
    res.json(buildWorkersList());
  } catch (err) {
    console.error("GET /api/workers error:", err);
    res.status(500).json({ error: "Error cargando bonchadores" });
  }
});

// Guardar/actualizar nombre de bonchador de forma persistente
app.post("/api/workers", async (req, res) => {
  try {
    const { code, name } = req.body || {};
    const workerCode = String(code || "").trim().toUpperCase();

    if (!/^B(?:0[1-9]|1\d|20)$/.test(workerCode)) {
      return res.status(400).json({ error: "Código de bonchador inválido" });
    }

    const workerName = String(name || "").trim() || workerCode;
    await ensureWorkerNamesTable();
    await pool.query(
      `
      INSERT INTO public.worker_names (code, name, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (code)
      DO UPDATE SET name = EXCLUDED.name, updated_at = NOW()
      `,
      [workerCode, workerName]
    );
    workerNameMap[workerCode] = workerName;

    await updateWorkerNameForDay(workerCode, workerName, new Date());
    broadcast({ kind: "workers", workers: buildWorkersList() });

    res.json({ ok: true, code: workerCode, name: workerName });
  } catch (err) {
    console.error("POST /api/workers error:", err);
    res.status(500).json({ error: "Error guardando bonchador" });
  }
});

// Traer escaneos recientes (con nombre de variedad por JOIN y nombre de lámina por JOIN)
app.get("/api/scans", async (req, res) => {
  try {
    await ensureScansNameColumns();

    const limit = parseInt(req.query.limit, 10) || 200;
    const day = String(req.query.day || "").trim().toLowerCase();
    const date = String(req.query.date || "").trim();
    const params = [];
    let whereSql = "";

    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const [year, month, dayNum] = date.split("-").map(Number);
      const start = new Date(year, month - 1, dayNum, 0, 0, 0, 0);
      const end = new Date(start);
      end.setDate(end.getDate() + 1);

      params.push(start, end);
      whereSql = `WHERE s.ts >= $1 AND s.ts < $2`;
    } else if (day === "today") {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const end = new Date(start);
      end.setDate(end.getDate() + 1);

      params.push(start, end);
      whereSql = `WHERE s.ts >= $1 AND s.ts < $2`;
    }

    params.push(limit);
    const limitParam = params.length;

    const query = `
      SELECT 
        s.id,
        s.ts, 
        s.worker, 
        COALESCE(s.worker_name, s.worker) AS worker_name,
        s.tallos, 
        s.variedad_id, 
        s.grado_cm,
        s.lamina_id,
        s.raw_a,
        s.raw_b,
        COALESCE(NULLIF(s.variedad_nombre, ''), v.nombre, s.variedad_id) AS variedad_nombre,
        COALESCE(s.lamina_nombre, l.nombre, s.lamina_id) AS lamina_nombre,
        s.finca
      FROM scans s
      LEFT JOIN variedades v ON s.variedad_id = v.id
      LEFT JOIN lamina l ON s.lamina_id = l.id
      ${whereSql}
      ORDER BY s.ts DESC 
      LIMIT $${limitParam}
    `;

    const result = await pool.query(query, params);

    const finalData = result.rows.map((row) => ({
      ...row,
      worker_name: row.worker_name || (row.worker ? (workerNameMap[row.worker] || row.worker) : null),
    }));

    res.json(finalData);
  } catch (err) {
    console.error("GET /api/scans error:", err);
    res.status(500).json({ error: "Error en DB" });
  }
});

// Pendientes (si aún no llevas estado de pendientes, devolvemos vacío)
app.get("/api/pendingAll", (req, res) => {
  res.json({});
});

/* ==========================================================
   LÓGICA DE PARSEOS
   ========================================================== */

// Bonchador: B16-T20
function parseWorker(code) {
  const up = String(code || "").trim().toUpperCase();
  const m = up.match(/^B(\d{1,2})-T(\d{1,3})$/);
  if (!m) return null;

  const n = parseInt(m[1], 10);
  const tallos = parseInt(m[2], 10);

  if (!(n >= WORKER_MIN && n <= WORKER_MAX)) return null;
  if (!Number.isFinite(tallos) || tallos <= 0) return null;

  return {
    code: `B${String(n).padStart(2, "0")}`, // B01, B02... B20
    tallos,
    raw: up,
  };
}

// Producto: V01-60
// Variedad: V01, V02, V12...
function parseVariedad(code) {
  const up = String(code || "").trim().toUpperCase();
  const m = up.match(/^V(\d{1,2})$/);
  if (!m) return null;

  const n = parseInt(m[1], 10);
  if (!Number.isFinite(n) || n <= 0) return null;

  return {
    variedad_id: `V${String(n).padStart(2, "0")}`,
    raw: up,
  };
}

// Grado: G40, G50, G60...
function parseGrado(code) {
  const original = String(code || "").trim().toUpperCase();
  const up = original.replace(/_/g, " ").replace(/\s+/g, " ");
  const aliases = {
    "NACIONAL-GRANEL": "NACIONAL GRANEL",
    "NACIONALGRANEL": "NACIONAL GRANEL",
    "BAJAS-GRANEL": "BAJAS GRANEL",
    "BAJASGRANEL": "BAJAS GRANEL",
  };
  const gradoTexto = aliases[up] || up;

  // Grados numéricos: G60 o 60
  const mNum = gradoTexto.match(/^G?(\d{1,3})$/);
  if (mNum) {
    const grado_cm = parseInt(mNum[1], 10);

    if (!Number.isFinite(grado_cm) || grado_cm <= 0) return null;

    return {
      grado_cm: String(grado_cm),
      raw: `G${grado_cm}`,
    };
  }

  // Grados de texto permitidos
  const textosPermitidos = ["NACIONAL", "NACIONAL GRANEL", "ELITE", "BAJAS", "BAJAS GRANEL"];

  if (textosPermitidos.includes(gradoTexto)) {
    return {
      grado_cm: gradoTexto,
      raw: gradoTexto,
    };
  }

  return null;
}

// Lámina: L1, L2, L3...
function parseLamina(code) {
  const up = String(code || "").trim().toUpperCase();
  if (up === "PVC") {
    return {
      id: "PVC",
      raw: "PVC",
    };
  }
  const m = up.match(/^L(\d{1,3})$/);
  if (!m) return null;

  const n = parseInt(m[1], 10);
  if (!Number.isFinite(n) || n <= 0) return null;

  return {
    id: `L${n}`,
    raw: up,
  };
}

/* ==========================================================
   VALIDACIONES DE CATÁLOGOS
   ========================================================== */

async function getVariedadById(variedadId) {
  const result = await pool.query(
    `
    SELECT id, nombre
    FROM variedades
    WHERE id = $1
    LIMIT 1
    `,
    [variedadId]
  );

  return result.rows[0] || null;
}

async function getLaminaActiva(laminaId) {
  const id = String(laminaId || "").toUpperCase();
  if (id === "L9") {
    return {
      id: "L9",
      nombre: "Lámina Amarilla",
      activo: true
    };
  }
  const esLaminaTexto = id === "PVC";
  let result;
  try {
    result = await pool.query(
      esLaminaTexto
        ? `
          SELECT id, nombre, activo
          FROM lamina
          WHERE UPPER(id) = $1
             OR UPPER(nombre) LIKE $2
          ORDER BY CASE WHEN UPPER(id) = $1 THEN 0 ELSE 1 END
          LIMIT 1
        `
        : `
          SELECT id, nombre, activo
          FROM lamina
          WHERE UPPER(id) = $1
          LIMIT 1
        `,
      esLaminaTexto ? [id, "%PVC%"] : [id]
    );
  } catch (err) {
    if (id === "L9") {
      return {
        id: "L9",
        nombre: "Lámina Amarilla",
        activo: true
      };
    }
    throw err;
  }

  if (!result.rows[0] && id === "L9") {
    return {
      id: "L9",
      nombre: "Lámina Amarilla",
      activo: true
    };
  }
  if (!result.rows[0]) return null;
  if (!result.rows[0].activo) return { ...result.rows[0], invalida: true };

  if (id === "L9" && (!result.rows[0].nombre || String(result.rows[0].nombre).trim().toUpperCase() === "L9")) {
    return { ...result.rows[0], nombre: "Lámina Amarilla" };
  }

  return result.rows[0];
}

app.get("/api/variedades", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, nombre
      FROM variedades
      ORDER BY id
    `);

    res.json(result.rows);
  } catch (err) {
    console.error("GET /api/variedades error:", err);
    res.status(500).json({ error: "Error cargando variedades" });
  }
});

app.get("/api/variedades/:id", async (req, res) => {
  try {
    const vObj = parseVariedad(req.params.id);
    if (!vObj) {
      return res.status(400).json({ error: "Variedad inválida" });
    }

    const variedad = await getVariedadById(vObj.variedad_id);
    if (!variedad) {
      return res.status(404).json({ error: "Variedad no encontrada" });
    }

    res.json(variedad);
  } catch (err) {
    console.error("GET /api/variedades/:id error:", err);
    res.status(500).json({ error: "Error en DB" });
  }
});

app.get("/api/laminas/:id", async (req, res) => {
  try {
    const lObj = parseLamina(req.params.id);
    if (!lObj) {
      return res.status(400).json({ error: "Lámina inválida" });
    }

    const lamina = await getLaminaActiva(lObj.id);
    if (!lamina) {
      return res.status(404).json({ error: "Lámina no encontrada" });
    }

    if (lamina.invalida) {
      return res.status(400).json({ error: "Lámina inactiva" });
    }

    res.json({
      id: lamina.id,
      nombre: lamina.nombre,
      activo: lamina.activo
    });
  } catch (err) {
    console.error("GET /api/laminas/:id error:", err);
    res.status(500).json({ error: "Error en DB" });
  }
});

/* ==========================================================
   GUARDADO EN DB
   ========================================================== */

async function ensureScansNameColumns() {
  if (scansNameColumnsReady) return;

  await pool.query(`
    ALTER TABLE public.scans
    ADD COLUMN IF NOT EXISTS worker_name character varying(120),
    ADD COLUMN IF NOT EXISTS lamina_nombre character varying(120),
    ADD COLUMN IF NOT EXISTS finca character varying(10),
    ALTER COLUMN variedad_id DROP NOT NULL,
    ALTER COLUMN variedad_nombre DROP NOT NULL
  `);

  await pool.query(`
    UPDATE public.scans
    SET worker_name = worker
    WHERE (worker_name IS NULL OR worker_name = '')
      AND worker IS NOT NULL
  `);

  await pool.query(`
    UPDATE public.scans s
    SET lamina_nombre = COALESCE(l.nombre, s.lamina_id)
    FROM public.lamina l
    WHERE UPPER(l.id) = UPPER(s.lamina_id)
      AND (s.lamina_nombre IS NULL OR s.lamina_nombre = '')
  `);

  await pool.query(`
    UPDATE public.scans
    SET lamina_nombre = lamina_id
    WHERE (lamina_nombre IS NULL OR lamina_nombre = '')
      AND lamina_id IS NOT NULL
  `);

  scansNameColumnsReady = true;
}

async function ensureDataProtectionSchema() {
  if (dataProtectionSchemaPromise) return dataProtectionSchemaPromise;

  dataProtectionSchemaPromise = (async () => {
    await ensureScansNameColumns();

    await pool.query(`
      ALTER TABLE public.scans
      ADD COLUMN IF NOT EXISTS client_record_id uuid
    `);

    await pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS scans_client_record_id_unique_idx
      ON public.scans (client_record_id)
      WHERE client_record_id IS NOT NULL
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.scan_deletion_archive (
        archive_id bigserial PRIMARY KEY,
        original_scan_id bigint NOT NULL,
        scan_data jsonb NOT NULL,
        delete_source character varying(40) NOT NULL,
        delete_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        deleted_at timestamp with time zone NOT NULL DEFAULT NOW()
      )
    `);

    await pool.query(`
      CREATE INDEX IF NOT EXISTS scan_deletion_archive_deleted_at_idx
      ON public.scan_deletion_archive (deleted_at DESC)
    `);

    await pool.query(`
      CREATE INDEX IF NOT EXISTS scan_deletion_archive_original_id_idx
      ON public.scan_deletion_archive (original_scan_id)
    `);
  })().catch((err) => {
    dataProtectionSchemaPromise = null;
    throw err;
  });

  return dataProtectionSchemaPromise;
}

async function ensureWorkerNamesTable() {
  if (workerNamesTableReady) return;

  await ensureScansNameColumns();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.worker_names (
      code character varying(10) PRIMARY KEY,
      name character varying(120) NOT NULL,
      updated_at timestamp with time zone NOT NULL DEFAULT NOW()
    )
  `);

  // Solo recuperar nombres de la jornada actual para el catálogo de hoy.
  await pool.query(`
    INSERT INTO public.worker_names (code, name)
    SELECT DISTINCT ON (UPPER(worker))
      UPPER(worker),
      TRIM(worker_name)
    FROM public.scans
    WHERE worker IS NOT NULL
      AND ts >= $1 AND ts < $2
      AND worker_name IS NOT NULL
      AND TRIM(worker_name) <> ''
      AND UPPER(TRIM(worker_name)) <> UPPER(TRIM(worker))
    ORDER BY UPPER(worker), ts DESC
    ON CONFLICT (code) DO NOTHING
  `, workerDayRange(new Date()));

  workerNamesTableReady = true;
}

async function loadWorkerNames() {
  await ensureWorkerNamesTable();
  const result = await pool.query(`
    SELECT code, name
    FROM public.worker_names
    ORDER BY code
  `);

  const persistedNames = {};
  for (const row of result.rows) {
    const code = String(row.code || "").trim().toUpperCase();
    const name = String(row.name || "").trim();
    if (code) persistedNames[code] = name || code;
  }
  workerNameMap = persistedNames;
  return workerNameMap;
}

async function getPersistedWorkerName(workerCode) {
  const code = String(workerCode || "").trim().toUpperCase();
  await ensureWorkerNamesTable();
  const result = await pool.query(
    `SELECT name FROM public.worker_names WHERE code = $1 LIMIT 1`,
    [code]
  );
  const name = String(result.rows[0]?.name || "").trim() || code;
  workerNameMap[code] = name;
  return name;
}

function workerDayRange(date) {
  const start = new Date(date);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return [start, end];
}

async function updateWorkerNameForDay(workerCode, workerName, date) {
  await ensureScansNameColumns();
  const result = await pool.query(
    `
    UPDATE public.scans
    SET worker_name = $2
    WHERE UPPER(worker) = $1
      AND ts >= $3
      AND ts < $4
    `,
    [workerCode, workerName, ...workerDayRange(date)]
  );
  return result.rowCount;
}

async function saveScan(
  wObj,
  vObj,
  gObj,
  lObj,
  variedadNombre,
  workerName,
  laminaNombre,
  finca = null,
  clientRecordId = null,
  capturedAt = new Date()
) {
  await ensureDataProtectionSchema();

  const client = await pool.connect();

  try {
    const localTimestamp = capturedAt instanceof Date ? capturedAt : new Date();

    const query = `
      INSERT INTO scans (
        ts,
        worker,
        worker_name,
        tallos,
        variedad_id,
        variedad_nombre,
        grado_cm,
        raw_a,
        raw_b,
        lamina_id,
        lamina_nombre,
        finca,
        client_record_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT (client_record_id) WHERE client_record_id IS NOT NULL
      DO UPDATE SET client_record_id = EXCLUDED.client_record_id
      RETURNING *
    `;

    const values = [
      localTimestamp,
      wObj.code,           // B01
      workerName,
      wObj.tallos,         // 20
      vObj?.variedad_id || null, // V01 o vacía para QR sin variedad
      variedadNombre,
      gObj.grado_cm,       // 60
      wObj.raw,            // B01-T20
      vObj ? `${vObj.raw}-${gObj.raw}` : gObj.raw,
      lObj.id,             // L1
      laminaNombre,
      finca,
      clientRecordId
    ];

    const result = await client.query(query, values);
    return result.rows[0];

  } finally {
    client.release();
  }
}

async function saveHistoricalScansBatch(
  wObj,
  vObj,
  gObj,
  lObj,
  variedadNombre,
  workerName,
  laminaNombre,
  finca,
  timestamp,
  quantity
) {
  await ensureScansNameColumns();

  const timestampType = await getScansTimestampType();
  const localTimestampText = formatLocalTimestampForDatabase(timestamp);
  if (!localTimestampText) throw new Error("Fecha u hora histórica inválida");
  const timestampSql = timestampType === "timestamp with time zone"
    ? "($1::timestamp without time zone AT TIME ZONE 'America/Bogota')"
    : "$1::timestamp without time zone";

  const result = await pool.query(
    `
    INSERT INTO scans (
      ts,
      worker,
      worker_name,
      tallos,
      variedad_id,
      variedad_nombre,
      grado_cm,
      raw_a,
      raw_b,
      lamina_id,
      lamina_nombre,
      finca
    )
    SELECT
      ${timestampSql} + (serie.numero * INTERVAL '1 millisecond'),
      $2,
      $3,
      $4,
      $5,
      $6,
      $7,
      $8,
      $9,
      $10,
      $11,
      $12
    FROM generate_series(0, $13::integer - 1) AS serie(numero)
    RETURNING *
    `,
    [
      localTimestampText,
      wObj.code,
      workerName,
      wObj.tallos,
      vObj.variedad_id,
      variedadNombre,
      gObj.grado_cm,
      wObj.raw,
      `${vObj.raw}-${gObj.raw}`,
      lObj.id,
      laminaNombre,
      finca,
      quantity,
    ]
  );

  return result.rows;
}

async function getScansTimestampType() {
  if (!scansTimestampTypePromise) {
    scansTimestampTypePromise = pool.query(
      `
      SELECT data_type
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'scans'
        AND column_name = 'ts'
      LIMIT 1
      `
    ).then((result) => {
      const type = String(result.rows[0]?.data_type || "").trim().toLowerCase();
      if (type !== "timestamp without time zone" && type !== "timestamp with time zone") {
        throw new Error("No se pudo identificar el tipo de fecha de scans.ts");
      }
      return type;
    }).catch((error) => {
      scansTimestampTypePromise = null;
      throw error;
    });
  }
  return scansTimestampTypePromise;
}

function formatLocalTimestampForDatabase(value) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null;
  const pad = (number, length = 2) => String(number).padStart(length, "0");
  return `${pad(value.getFullYear(), 4)}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
    + ` ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}.${pad(value.getMilliseconds(), 3)}`;
}

function parseHistoricalTimestamp(dateValue, timeValue) {
  const dateMatch = String(dateValue || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const timeMatch = String(timeValue || "12:00").trim().match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!dateMatch || !timeMatch) return null;

  const [, yearText, monthText, dayText] = dateMatch;
  const [, hourText, minuteText, secondText = "0"] = timeMatch;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const timestamp = new Date(year, month - 1, day, hour, minute, second, 0);

  if (
    timestamp.getFullYear() !== year
    || timestamp.getMonth() !== month - 1
    || timestamp.getDate() !== day
    || timestamp.getHours() !== hour
    || timestamp.getMinutes() !== minute
    || timestamp.getSeconds() !== second
  ) return null;

  return timestamp;
}

function isValidClientRecordId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(String(value || "").trim());
}

function normalizeFinca(value) {
  const normalized = String(value || "").trim().toUpperCase();
  return VALID_FINCAS.has(normalized) ? normalized : null;
}

function parseClientTimestamp(value) {
  const text = String(value || "").trim();
  if (!text) return new Date();

  const timestamp = new Date(text);
  return Number.isNaN(timestamp.getTime()) ? null : timestamp;
}

function historicalWorkerSelection(input) {
  const date = parseHistoricalTimestamp(input.date, "00:00");
  const worker = String(input.worker || "").trim().toUpperCase();
  if (!date || date >= workerDayRange(new Date())[0] || !/^B(?:0[1-9]|1\d|20)$/.test(worker)) {
    return null;
  }
  return { date, worker };
}

function historicalWorkerName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  return name.length <= 120 ? name : "";
}

app.get("/api/historical-worker", async (req, res) => {
  const selection = historicalWorkerSelection(req.query);
  if (!selection) return res.status(400).json({ error: "Seleccione una fecha pasada y un bonchador válido." });
  try {
    await ensureScansNameColumns();
    const { rows } = await pool.query(`
      SELECT TRIM(worker_name) AS name, COUNT(*)::integer AS count
      FROM scans
      WHERE UPPER(worker) = $1 AND ts >= $2 AND ts < $3
      GROUP BY TRIM(worker_name)
      ORDER BY name
    `, [selection.worker, ...workerDayRange(selection.date)]);
    res.json({ names: rows });
  } catch (err) {
    console.error("GET /api/historical-worker:", err);
    res.status(500).json({ error: "No se pudo consultar la pareja de esa fecha." });
  }
});

app.patch("/api/historical-worker", async (req, res) => {
  const selection = historicalWorkerSelection(req.body || {});
  const name = historicalWorkerName(req.body?.workerName);
  if (!selection || !name) return res.status(400).json({ error: "Revise la fecha pasada, el código y el nombre de la pareja." });
  try {
    const count = await updateWorkerNameForDay(selection.worker, name, selection.date);
    res.json({ count });
  } catch (err) {
    console.error("PATCH /api/historical-worker:", err);
    res.status(500).json({ error: "No se pudo corregir el nombre de la pareja." });
  }
});

app.post("/api/manual-records", async (req, res) => {
  try {
    const { date, time, worker, tallos, variedad, grado, lamina, finca, quantity } = req.body || {};
    const workerCode = String(worker || "").trim().toUpperCase().replace(/-T\d+$/, "");
    const stems = Number(tallos);
    const amount = Number(quantity);
    const wObj = parseWorker(`${workerCode}-T${stems}`);
    const vObj = parseVariedad(variedad);
    const gObj = parseGrado(grado);
    const lObj = parseLamina(lamina);
    const fincaValue = String(finca || "").trim().toUpperCase();
    const timestamp = parseHistoricalTimestamp(date, time);

    if (!timestamp) {
      return res.status(400).json({ error: "Fecha u hora inválida" });
    }
    if (!wObj) {
      return res.status(400).json({ error: "Bonchador o cantidad de tallos inválida" });
    }
    if (!vObj) {
      return res.status(400).json({ error: "Variedad inválida. Formato esperado: V01" });
    }
    if (!gObj) {
      return res.status(400).json({ error: "Grado inválido" });
    }
    if (!lObj) {
      return res.status(400).json({ error: "Lámina inválida" });
    }
    if (!normalizeFinca(fincaValue)) {
      return res.status(400).json({ error: "Finca inválida" });
    }
    if (!Number.isInteger(amount) || amount < 1 || amount > 500) {
      return res.status(400).json({ error: "La cantidad de registros debe estar entre 1 y 500" });
    }

    const past = timestamp < workerDayRange(new Date())[0];
    const historicalName = historicalWorkerName(req.body.workerName);
    if (past && !historicalName) {
      return res.status(400).json({ error: "Escriba el nombre de la pareja que trabajó ese día." });
    }
    const [variedadDb, laminaDb, workerName] = await Promise.all([
      getVariedadById(vObj.variedad_id),
      getLaminaActiva(lObj.id),
      past ? historicalName : getPersistedWorkerName(wObj.code),
    ]);
    if (!variedadDb) {
      return res.status(400).json({ error: `La variedad ${vObj.variedad_id} no existe` });
    }
    if (!laminaDb) {
      return res.status(400).json({ error: `La lámina ${lObj.id} no existe` });
    }
    if (laminaDb.invalida) {
      return res.status(400).json({ error: `La lámina ${lObj.id} está inactiva` });
    }

    lObj.id = laminaDb.id || lObj.id;
    const savedRows = await saveHistoricalScansBatch(
      wObj,
      vObj,
      gObj,
      lObj,
      variedadDb.nombre || vObj.variedad_id,
      workerName,
      laminaDb.nombre || lObj.id,
      fincaValue,
      timestamp,
      amount
    );

    const regs = savedRows.map((row) => ({
      ...row,
      variedad_nombre: row.variedad_nombre || variedadDb.nombre || vObj.variedad_id,
      worker_name: row.worker_name || workerName,
      lamina_nombre: row.lamina_nombre || laminaDb.nombre || lObj.id,
      finca: row.finca || fincaValue,
    }));
    regs.forEach((reg) => broadcast({ kind: "scan", reg }));

    return res.json({ ok: true, count: regs.length, regs });
  } catch (err) {
    console.error("POST /api/manual-records error:", err);
    return res.status(500).json({ error: "No se pudieron guardar los registros manuales" });
  }
});

/* ==========================================================
   ESCANEO PRINCIPAL
   Espera:
   {
     "worker": "B16-T20",
     "barcode": "V01-60",
     "lamina": "L1"
   }
   ========================================================== */

app.post("/api/scan", async (req, res) => {
  try {
    const {
      worker,
      variedad,
      grado,
      lamina,
      finca,
      qrSinVariedad,
      clientRecordId,
      capturedAt,
    } = req.body || {};

    const wObj = parseWorker(worker);
    const vObj = parseVariedad(variedad);
    const gObj = parseGrado(grado);
    const lObj = parseLamina(lamina);
    const variedadIngresada = String(variedad || "").trim();
    const permiteVariedadVacia = qrSinVariedad === true && !variedadIngresada;
    const requestedClientRecordId = String(clientRecordId || "").trim().toLowerCase();
    const stableClientRecordId = requestedClientRecordId || crypto.randomUUID();
    const capturedTimestamp = parseClientTimestamp(capturedAt);

    if (!isValidClientRecordId(stableClientRecordId)) {
      return res.status(400).json({
        error: "Identificador de registro inválido",
      });
    }

    if (!capturedTimestamp) {
      return res.status(400).json({
        error: "Fecha original del registro inválida",
      });
    }

    if (!wObj) {
      return res.status(400).json({
        error: "Bonchador inválido. Formato esperado: B01-T20",
      });
    }

    if (!vObj && !permiteVariedadVacia) {
      return res.status(400).json({
        error: "Variedad inválida. Formato esperado: V01",
      });
    }

    if (!gObj) {
      return res.status(400).json({
        error: "Grado inválido. Formato esperado: G60, 60, NACIONAL, BAJAS o BAJAS GRANEL",
      });
    }

    if (!lObj) {
      return res.status(400).json({
        error: "Lámina inválida. Formato esperado: L1, L2, L3 o PVC",
      });
    }

    const variedadDb = vObj ? await getVariedadById(vObj.variedad_id) : null;

    if (vObj && !variedadDb) {
      return res.status(400).json({
        error: `La variedad ${vObj.variedad_id} no existe en la tabla variedades`,
      });
    }

    const laminaDb = await getLaminaActiva(lObj.id);

    if (!laminaDb) {
      return res.status(400).json({
        error: `La lámina ${lObj.id} no existe en la tabla lamina`,
      });
    }

    if (laminaDb.invalida) {
      return res.status(400).json({
        error: `La lámina ${lObj.id} está inactiva`,
      });
    }

    lObj.id = laminaDb.id || lObj.id;

    const workerName = await getPersistedWorkerName(wObj.code);
    const laminaNombre = laminaDb.nombre || lObj.id;
    const requestedFinca = String(finca || "").trim();
    const fincaValue = normalizeFinca(requestedFinca);

    if (requestedFinca && !fincaValue) {
      return res.status(400).json({
        error: "Finca inválida. Valores permitidos: P1, P2, P3 o TRCRO",
      });
    }

    const savedReg = await saveScan(
      wObj,
      vObj,
      gObj,
      lObj,
      variedadDb?.nombre || null,
      workerName,
      laminaNombre,
      fincaValue,
      stableClientRecordId,
      capturedTimestamp
    );

    const broadcastData = {
      ...savedReg,
      variedad_nombre: variedadDb?.nombre || vObj?.variedad_id || null,
      worker_name: savedReg.worker_name || workerName,
      lamina_nombre: savedReg.lamina_nombre || laminaNombre,
      finca: savedReg.finca || fincaValue,
    };

    broadcast({ kind: "scan", reg: broadcastData });

    return res.json({
      ok: true,
      reg: broadcastData,
    });

  } catch (err) {
    console.error("POST /api/scan error:", err);
    res.status(500).json({ error: "Error interno" });
  }
});

function secureTextEquals(value, expected) {
  const left = Buffer.from(String(value || ""), "utf8");
  const right = Buffer.from(String(expected || ""), "utf8");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function seededRandom(seedText) {
  let seed = 2166136261;
  for (const char of String(seedText || "")) {
    seed ^= char.charCodeAt(0);
    seed = Math.imul(seed, 16777619);
  }

  return () => {
    seed += 0x6D2B79F5;
    let value = seed;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function buildVarietyGradeProfile(seedText) {
  const random = seededRandom(seedText);
  const variedWeights = GRADE_ESTIMATE_PERCENTAGES.map((item) => ({
    ...item,
    weight: item.porcentaje * (0.82 + random() * 0.36),
  }));
  const totalWeight = variedWeights.reduce((sum, item) => sum + item.weight, 0) || 1;

  return variedWeights.map(({ grado, weight }) => ({
    grado,
    porcentaje: weight * 100 / totalWeight,
  }));
}

function distributeIntegerTotal(total, profile = GRADE_ESTIMATE_PERCENTAGES) {
  const safeTotal = Math.max(0, Math.trunc(Number(total) || 0));
  const totalWeight = profile.reduce((sum, item) => sum + Number(item.porcentaje || 0), 0) || 1;
  const result = profile.map((item, index) => {
    const normalizedPercentage = Number(item.porcentaje || 0) * 100 / totalWeight;
    const exact = safeTotal * normalizedPercentage / 100;
    return {
      grado: item.grado,
      porcentaje: normalizedPercentage,
      index,
      cantidad: Math.floor(exact),
      remainder: exact - Math.floor(exact),
    };
  });

  let pending = safeTotal - result.reduce((sum, item) => sum + item.cantidad, 0);
  const priority = [...result].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let i = 0; i < pending; i += 1) priority[i % priority.length].cantidad += 1;

  return result.sort((a, b) => a.index - b.index);
}

function styleReportHeader(row) {
  row.font = { bold: true, color: { argb: "FFFFFFFF" } };
  row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } };
  row.alignment = { vertical: "middle", horizontal: "center" };
  row.height = 22;
}

function formatMinutesAsHHMM(value) {
  const safeMinutes = Math.max(0, Math.round(Number(value) || 0));
  const hours = Math.floor(safeMinutes / 60);
  const minutes = safeMinutes % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function minutesToExcelDuration(value) {
  return Math.max(0, Number(value) || 0) / (24 * 60);
}

function clockTimeToExcelValue(value) {
  const match = /^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?$/.exec(String(value || "").trim());
  if (!match) return null;
  const hours = Number(match[1]);
  if (hours > 23) return null;
  const minutes = Number(match[2]);
  const seconds = Number(match[3] || 0);
  return (hours * 3600 + minutes * 60 + seconds) / (24 * 60 * 60);
}

function calculateStemsPerHour(stems, effectiveMinutes) {
  const safeMinutes = Math.max(0, Number(effectiveMinutes) || 0);
  return safeMinutes > 0 ? Number(stems || 0) / (safeMinutes / 60) : null;
}

function buildWorkerPerformance(rows, lunchMinutes = 30) {
  const byWorker = new Map();

  for (const source of rows || []) {
    const worker = String(source.worker || "SIN CÓDIGO").trim().toUpperCase() || "SIN CÓDIGO";
    const workerName = String(source.worker_name || worker).trim() || worker;
    const key = JSON.stringify([worker, workerName.toUpperCase()]);
    const current = byWorker.get(key) || {
      worker,
      workerName,
      activeDays: 0,
      ramos: 0,
      tallos: 0,
      recordedTotalMinutes: 0,
      lunchTotalMinutes: 0,
      effectiveTotalMinutes: 0,
    };
    const recordedMinutes = Math.max(0, Math.trunc(Number(source.raw_minutes) || 0));
    current.activeDays += 1;
    current.ramos += Number(source.ramos || 0);
    current.tallos += Number(source.tallos || 0);
    current.recordedTotalMinutes += recordedMinutes;
    current.lunchTotalMinutes += lunchMinutes;
    current.effectiveTotalMinutes += Math.max(0, recordedMinutes - lunchMinutes);
    byWorker.set(key, current);
  }

  return [...byWorker.values()]
    .map((item) => ({
      ...item,
      stemsPerHour: calculateStemsPerHour(item.tallos, item.effectiveTotalMinutes),
      over400: item.tallos > 400,
    }))
    .sort((a, b) => a.worker.localeCompare(b.worker, "es", { numeric: true }));
}

app.post("/api/reports/worker-performance", async (req, res) => {
  try {
    const dateFrom = String(req.body?.dateFrom || "").trim();
    const dateTo = String(req.body?.dateTo || "").trim();
    const password = req.body?.password;

    if (!secureTextEquals(password, REPORT_PASSWORD)) {
      return res.status(401).json({ error: "Contraseña incorrecta" });
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
      return res.status(400).json({ error: "Rango de fechas inválido" });
    }

    const parseLocalDate = (value) => {
      const [year, month, day] = value.split("-").map(Number);
      const parsed = new Date(year, month - 1, day, 0, 0, 0, 0);
      return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day
        ? parsed
        : null;
    };
    const start = parseLocalDate(dateFrom);
    const lastDay = parseLocalDate(dateTo);
    if (!start || !lastDay) {
      return res.status(400).json({ error: "Rango de fechas inválido" });
    }
    if (start > lastDay) {
      return res.status(400).json({ error: "La fecha inicial no puede ser posterior a la fecha final" });
    }

    await ensureScansNameColumns();
    const result = await pool.query(
      `
      WITH localized_scans AS (
        SELECT
          s.*,
          CASE
            WHEN pg_typeof(s.ts)::text = 'timestamp without time zone'
              THEN s.ts::timestamp without time zone
            ELSE (s.ts AT TIME ZONE 'America/Bogota')::timestamp without time zone
          END AS local_ts
        FROM public.scans s
      )
      SELECT
        TO_CHAR(s.local_ts::date, 'YYYY-MM-DD') AS work_date,
        COALESCE(NULLIF(UPPER(TRIM(s.worker)), ''), 'SIN CÓDIGO') AS worker,
        COALESCE(
          NULLIF(MAX(TRIM(s.worker_name)), ''),
          COALESCE(NULLIF(UPPER(TRIM(s.worker)), ''), 'SIN CÓDIGO')
        ) AS worker_name,
        COUNT(*)::integer AS ramos,
        COALESCE(SUM(s.tallos), 0)::integer AS tallos,
        TO_CHAR(MIN(s.local_ts), 'HH24:MI:SS') AS first_scan_time,
        TO_CHAR(MAX(s.local_ts), 'HH24:MI:SS') AS last_scan_time,
        FLOOR(EXTRACT(EPOCH FROM (MAX(s.local_ts) - MIN(s.local_ts))) / 60)::integer AS raw_minutes
      FROM localized_scans s
      WHERE s.local_ts::date >= $1::date
        AND s.local_ts::date <= $2::date
      GROUP BY
        s.local_ts::date,
        COALESCE(NULLIF(UPPER(TRIM(s.worker)), ''), 'SIN CÓDIGO'),
        UPPER(TRIM(s.worker_name))
      ORDER BY work_date, worker, worker_name
      `,
      [dateFrom, dateTo]
    );

    const performance = buildWorkerPerformance(result.rows, 30);
    const totalRamos = performance.reduce((sum, item) => sum + item.ramos, 0);
    const totalTallos = performance.reduce((sum, item) => sum + item.tallos, 0);
    const totalRecordedMinutes = performance.reduce((sum, item) => sum + item.recordedTotalMinutes, 0);
    const totalLunchMinutes = performance.reduce((sum, item) => sum + item.lunchTotalMinutes, 0);
    const totalEffectiveMinutes = performance.reduce((sum, item) => sum + item.effectiveTotalMinutes, 0);
    const totalPerformance = calculateStemsPerHour(totalTallos, totalEffectiveMinutes);
    const over400Count = performance.filter((item) => item.over400).length;

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Punta de Banda P1";
    workbook.created = new Date();
    workbook.calcProperties.fullCalcOnLoad = true;
    workbook.calcProperties.forceFullCalc = true;

    const summary = workbook.addWorksheet("Rendimiento trabajadores", {
      views: [{ state: "frozen", ySplit: 9 }],
    });
    summary.columns = [
      { key: "worker", width: 27 },
      { key: "workerName", width: 28 },
      { key: "activeDays", width: 18 },
      { key: "ramos", width: 18 },
      { key: "tallos", width: 19 },
      { key: "recorded", width: 44 },
      { key: "lunch", width: 29 },
      { key: "effective", width: 36 },
      { key: "performance", width: 25 },
      { key: "over400", width: 22 },
    ];
    summary.mergeCells("A1:J1");
    summary.getCell("A1").value = "INFORME DE RENDIMIENTO POR TRABAJADOR";
    summary.getCell("A1").font = { bold: true, size: 16, color: { argb: "FFFFFFFF" } };
    summary.getCell("A1").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F766E" } };
    summary.getCell("A1").alignment = { horizontal: "center", vertical: "middle" };
    summary.getRow(1).height = 30;
    summary.addRow(["Fecha inicial", dateFrom, "Fecha final", dateTo]);
    const calculationRow = summary.addRow([
      "Cálculo de horas",
      "Primer ramo registrado hasta el último",
      "Almuerzo diario descontado",
      minutesToExcelDuration(30),
    ]);
    calculationRow.getCell(4).numFmt = "[h]:mm";
    summary.addRow([
      "Horario diario",
      "El cálculo se realiza por pareja y día; consulte primer y último ramo en Detalle diario (AM/PM)",
    ]);
    summary.addRow(["Trabajadores / parejas", performance.length, "Con más de 400 tallos", over400Count]);
    summary.addRow(["Total de ramos", totalRamos, "Total de tallos", totalTallos]);
    summary.addRow(["Promedio general", "Tallos totales ÷ horas efectivas totales (promedio ponderado)"]);
    summary.addRow([]);

    const header = summary.addRow([
      "Bonchador",
      "Nombre",
      "Días con registros",
      "Ramos procesados",
      "Tallos procesados",
      "Tiempo acumulado entre primer y último ramo ([h]:mm)",
      "Almuerzo acumulado ([h]:mm)",
      "Horas efectivas acumuladas ([h]:mm)",
      "Rendimiento (tallos/hora)",
      "Más de 400 tallos",
    ]);
    styleReportHeader(header);

    performance.forEach((item, index) => {
      const row = summary.addRow([
        item.worker,
        item.workerName,
        item.activeDays,
        item.ramos,
        item.tallos,
        minutesToExcelDuration(item.recordedTotalMinutes),
        minutesToExcelDuration(item.lunchTotalMinutes),
        minutesToExcelDuration(item.effectiveTotalMinutes),
        null,
        item.over400 ? "SÍ" : "NO",
      ]);
      for (let column = 6; column <= 8; column += 1) row.getCell(column).numFmt = "[h]:mm";
      if (item.stemsPerHour !== null) {
        row.getCell(9).value = {
          formula: `E${row.number}/(H${row.number}*24)`,
          result: item.stemsPerHour,
        };
      }
      row.getCell(9).numFmt = "0.00";
      if (index % 2 === 0) {
        row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFF6FF" } };
      }
      row.getCell(10).font = {
        bold: true,
        color: { argb: item.over400 ? "FF166534" : "FF991B1B" },
      };
      row.getCell(10).fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: item.over400 ? "FFDCFCE7" : "FFFEE2E2" },
      };
    });

    const totalRow = summary.addRow([
      "TOTAL / PROMEDIO GENERAL",
      "",
      "",
      totalRamos,
      totalTallos,
      minutesToExcelDuration(totalRecordedMinutes),
      minutesToExcelDuration(totalLunchMinutes),
      minutesToExcelDuration(totalEffectiveMinutes),
      null,
      `${over400Count} pareja(s)`,
    ]);
    for (let column = 6; column <= 8; column += 1) totalRow.getCell(column).numFmt = "[h]:mm";
    if (totalPerformance !== null) {
      totalRow.getCell(9).value = {
        formula: `E${totalRow.number}/(H${totalRow.number}*24)`,
        result: totalPerformance,
      };
    }
    totalRow.font = { bold: true };
    totalRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD1FAE5" } };
    totalRow.getCell(9).numFmt = "0.00";
    summary.autoFilter = `A${header.number}:J${header.number}`;

    const detail = workbook.addWorksheet("Detalle diario", {
      views: [{ state: "frozen", ySplit: 1 }],
    });
    detail.columns = [
      { header: "Fecha", key: "date", width: 15 },
      { header: "Bonchador", key: "worker", width: 16 },
      { header: "Nombre", key: "name", width: 28 },
      { header: "Primer ramo (formato 12 horas)", key: "first", width: 28 },
      { header: "Último ramo (formato 12 horas)", key: "last", width: 28 },
      { header: "Ramos procesados", key: "ramos", width: 19 },
      { header: "Tallos procesados", key: "tallos", width: 19 },
      { header: "Tiempo acumulado ([h]:mm)", key: "recorded", width: 27 },
      { header: "Almuerzo descontado ([h]:mm)", key: "lunch", width: 30 },
      { header: "Horas efectivas ([h]:mm)", key: "effective", width: 25 },
      { header: "Rendimiento (tallos/hora)", key: "performance", width: 25 },
      { header: "Más de 400 tallos en el día", key: "over400", width: 27 },
    ];
    styleReportHeader(detail.getRow(1));
    result.rows.forEach((source, index) => {
      const tallos = Number(source.tallos || 0);
      const recordedMinutes = Math.max(0, Math.trunc(Number(source.raw_minutes) || 0));
      const effectiveMinutes = Math.max(0, recordedMinutes - 30);
      const row = detail.addRow({
        date: String(source.work_date || "").slice(0, 10),
        worker: source.worker,
        name: source.worker_name,
        first: clockTimeToExcelValue(source.first_scan_time),
        last: clockTimeToExcelValue(source.last_scan_time),
        ramos: Number(source.ramos || 0),
        tallos,
        recorded: minutesToExcelDuration(recordedMinutes),
        lunch: minutesToExcelDuration(30),
        effective: minutesToExcelDuration(effectiveMinutes),
        performance: null,
        over400: tallos > 400 ? "SÍ" : "NO",
      });
      row.getCell(4).numFmt = "h:mm AM/PM";
      row.getCell(5).numFmt = "h:mm AM/PM";
      for (let column = 8; column <= 10; column += 1) row.getCell(column).numFmt = "[h]:mm";
      const dailyPerformance = calculateStemsPerHour(tallos, effectiveMinutes);
      if (dailyPerformance !== null) {
        row.getCell(11).value = {
          formula: `G${row.number}/(J${row.number}*24)`,
          result: dailyPerformance,
        };
      }
      row.getCell(11).numFmt = "0.00";
      if (index % 2 === 0) {
        row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
      }
    });
    detail.autoFilter = "A1:L1";

    [summary, detail].forEach((sheet) => {
      sheet.eachRow((row) => {
        row.alignment = { vertical: "middle" };
        row.eachCell((cell) => {
          cell.border = {
            top: { style: "thin", color: { argb: "FFD6E0EF" } },
            left: { style: "thin", color: { argb: "FFD6E0EF" } },
            bottom: { style: "thin", color: { argb: "FFD6E0EF" } },
            right: { style: "thin", color: { argb: "FFD6E0EF" } },
          };
        });
      });
    });

    const buffer = await workbook.xlsx.writeBuffer();
    const filename = `informe_rendimiento_trabajadores_${dateFrom}_a_${dateTo}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(Buffer.from(buffer));
  } catch (err) {
    console.error("POST /api/reports/worker-performance error:", err);
    return res.status(500).json({ error: "No se pudo generar el informe de rendimiento" });
  }
});

app.post("/api/reports/grade-estimate", async (req, res) => {
  try {
    const dateFrom = String(req.body?.dateFrom || "").trim();
    const dateTo = String(req.body?.dateTo || "").trim();
    const password = req.body?.password;

    if (!secureTextEquals(password, REPORT_PASSWORD)) {
      return res.status(401).json({ error: "Contraseña incorrecta" });
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
      return res.status(400).json({ error: "Rango de fechas inválido" });
    }

    const parseLocalDate = (value) => {
      const [year, month, day] = value.split("-").map(Number);
      const parsed = new Date(year, month - 1, day, 0, 0, 0, 0);
      return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day
        ? parsed
        : null;
    };
    const start = parseLocalDate(dateFrom);
    const lastDay = parseLocalDate(dateTo);
    if (!start || !lastDay) {
      return res.status(400).json({ error: "Rango de fechas inválido" });
    }
    if (start > lastDay) {
      return res.status(400).json({ error: "La fecha inicial no puede ser posterior a la fecha final" });
    }

    await ensureScansNameColumns();

    const end = new Date(lastDay);
    end.setDate(end.getDate() + 1);

    const result = await pool.query(
      `
      SELECT
        COALESCE(NULLIF(s.variedad_id, ''), 'SIN CÓDIGO') AS variedad_id,
        COALESCE(NULLIF(s.variedad_nombre, ''), v.nombre, s.variedad_id, 'SIN VARIEDAD') AS variedad_nombre,
        COALESCE(NULLIF(s.finca, ''), 'SIN FINCA') AS finca,
        COUNT(*)::integer AS ramos,
        COALESCE(SUM(s.tallos), 0)::integer AS tallos
      FROM scans s
      LEFT JOIN variedades v ON s.variedad_id = v.id
      WHERE s.ts >= $1
        AND s.ts < $2
        AND CASE
          WHEN TRIM(s.grado_cm::text) ~ '^[0-9]+$' THEN TRIM(s.grado_cm::text)::integer
          ELSE NULL
        END BETWEEN 40 AND 100
      GROUP BY
        COALESCE(NULLIF(s.variedad_id, ''), 'SIN CÓDIGO'),
        COALESCE(NULLIF(s.variedad_nombre, ''), v.nombre, s.variedad_id, 'SIN VARIEDAD'),
        COALESCE(NULLIF(s.finca, ''), 'SIN FINCA')
      ORDER BY variedad_nombre, finca
      `,
      [start, end]
    );

    const totalRamos = result.rows.reduce((sum, row) => sum + Number(row.ramos || 0), 0);
    const totalTallos = result.rows.reduce((sum, row) => sum + Number(row.tallos || 0), 0);
    const estimatedGroups = result.rows.map((sourceRow) => {
      const ramos = Number(sourceRow.ramos || 0);
      const tallos = Number(sourceRow.tallos || 0);
      const seed = `${dateFrom}|${dateTo}|${sourceRow.variedad_id}|${sourceRow.variedad_nombre}|${sourceRow.finca}`;
      const gradeProfile = buildVarietyGradeProfile(seed);
      return {
        ...sourceRow,
        ramos,
        tallos,
        gradeProfile,
        ramosPorGrado: distributeIntegerTotal(ramos, gradeProfile),
        tallosPorGrado: distributeIntegerTotal(tallos, gradeProfile),
      };
    });

    const ramosTotalsByGrade = Object.fromEntries(GRADE_ESTIMATE_PERCENTAGES.map(({ grado }) => [grado, 0]));
    const tallosTotalsByGrade = Object.fromEntries(GRADE_ESTIMATE_PERCENTAGES.map(({ grado }) => [grado, 0]));
    estimatedGroups.forEach((group) => {
      group.ramosPorGrado.forEach((item) => { ramosTotalsByGrade[item.grado] += item.cantidad; });
      group.tallosPorGrado.forEach((item) => { tallosTotalsByGrade[item.grado] += item.cantidad; });
    });
    const ramosEstimados = GRADE_ESTIMATE_PERCENTAGES.map(({ grado }) => ({
      grado,
      porcentaje: totalTallos > 0 ? tallosTotalsByGrade[grado] * 100 / totalTallos : 0,
      cantidad: ramosTotalsByGrade[grado],
    }));
    const tallosEstimados = GRADE_ESTIMATE_PERCENTAGES.map(({ grado }) => ({
      grado,
      porcentaje: totalTallos > 0 ? tallosTotalsByGrade[grado] * 100 / totalTallos : 0,
      cantidad: tallosTotalsByGrade[grado],
    }));

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Punta de Banda P1";
    workbook.created = new Date();

    const summary = workbook.addWorksheet("Resumen estimado", {
      views: [{ state: "frozen", ySplit: 8 }]
    });
    summary.columns = [
      { key: "grado", width: 24 },
      { key: "porcentaje", width: 18 },
      { key: "ramos", width: 22 },
      { key: "tallos", width: 22 },
      { key: "finca", width: 18 },
    ];
    summary.mergeCells("A1:E1");
    summary.getCell("A1").value = "INFORME ESTIMADO DE GRADOS DE PROCESO";
    summary.getCell("A1").font = { bold: true, size: 16, color: { argb: "FFFFFFFF" } };
    summary.getCell("A1").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F766E" } };
    summary.getCell("A1").alignment = { horizontal: "center", vertical: "middle" };
    summary.getRow(1).height = 30;
    summary.addRow(["Fecha inicial", dateFrom]);
    summary.addRow(["Fecha final", dateTo]);
    summary.addRow(["Ramos normales procesados", totalRamos]);
    summary.addRow(["Tallos normales procesados", totalTallos]);
    summary.addRow(["Excluidos", "NACIONAL, BAJAS, NACIONAL GRANEL y BAJAS GRANEL"]);
    summary.addRow([]);
    const header = summary.addRow(["Grado estimado", "% de tallos", "Ramos estimados", "Tallos estimados"]);
    styleReportHeader(header);

    ramosEstimados.forEach((item, index) => {
      const row = summary.addRow([
        `Grado ${item.grado}`,
        item.porcentaje / 100,
        item.cantidad,
        tallosEstimados[index].cantidad,
      ]);
      row.getCell(2).numFmt = "0.00%";
      if (index % 2 === 0) {
        row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFF6FF" } };
      }
    });
    const totalRow = summary.addRow(["TOTAL", 1, totalRamos, totalTallos]);
    totalRow.font = { bold: true };
    totalRow.getCell(2).numFmt = "0%";
    totalRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD1FAE5" } };
    summary.addRow([]);
    summary.addRow(["Nota", "Distribución variable por variedad y finca; es estable para el mismo rango de fechas y no modifica la base de datos."]);
    summary.addRow([]);

    const varietyTitle = summary.addRow(["RESUMEN POR VARIEDAD"]);
    summary.mergeCells(varietyTitle.number, 1, varietyTitle.number, 5);
    varietyTitle.font = { bold: true, size: 13, color: { argb: "FFFFFFFF" } };
    varietyTitle.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F766E" } };
    varietyTitle.alignment = { horizontal: "center", vertical: "middle" };
    varietyTitle.height = 24;

    const varietyHeader = summary.addRow([
      "Código variedad",
      "Variedad",
      "Finca",
      "Ramos incluidos",
      "Tallos incluidos",
    ]);
    styleReportHeader(varietyHeader);

    estimatedGroups.forEach((sourceRow, index) => {
      const row = summary.addRow([
        sourceRow.variedad_id,
        sourceRow.variedad_nombre,
        sourceRow.finca,
        sourceRow.ramos,
        sourceRow.tallos,
      ]);
      if (index % 2 === 0) {
        row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFF6FF" } };
      }
    });

    const varietyTotalRow = summary.addRow([
      "TOTAL VARIEDADES",
      "",
      "",
      totalRamos,
      totalTallos,
    ]);
    varietyTotalRow.font = { bold: true };
    varietyTotalRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD1FAE5" } };

    const matrixGrades = [...GRADE_ESTIMATE_PERCENTAGES].sort((a, b) => b.grado - a.grado);
    const matrix = workbook.addWorksheet("Cuadro por variedad", {
      views: [{ state: "frozen", xSplit: 2, ySplit: 1 }]
    });
    const matrixHeaders = ["VARIEDADES", "FINCA"];
    matrixGrades.forEach(({ grado }) => {
      matrixHeaders.push(`TALLOS EN ${grado}`, `%${grado}`);
    });
    matrixHeaders.push("TOTAL TALLOS");

    const matrixHeader = matrix.addRow(matrixHeaders);
    matrixHeader.font = { bold: true, color: { argb: "FF111827" } };
    matrixHeader.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    matrixHeader.height = 34;
    matrixHeader.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF4B6EF" } };
    matrixHeader.getCell(2).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF4B6EF" } };
    for (let column = 3; column < matrixHeaders.length; column += 1) {
      matrixHeader.getCell(column).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFBDD7EE" } };
    }
    matrixHeader.getCell(matrixHeaders.length).fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFC6E0B4" },
    };

    matrix.getColumn(1).width = 30;
    matrix.getColumn(2).width = 14;
    for (let column = 3; column < matrixHeaders.length; column += 2) {
      matrix.getColumn(column).width = 16;
      matrix.getColumn(column + 1).width = 11;
    }
    matrix.getColumn(matrixHeaders.length).width = 18;

    const matrixGradeTotals = Object.fromEntries(matrixGrades.map(({ grado }) => [grado, 0]));
    const varietyMatrixRows = [...estimatedGroups].sort((a, b) =>
      String(a.variedad_nombre).localeCompare(String(b.variedad_nombre), "es")
      || String(a.finca).localeCompare(String(b.finca), "es")
    );

    varietyMatrixRows.forEach((sourceRow, rowIndex) => {
      const distributed = sourceRow.tallosPorGrado;
      const byGrade = Object.fromEntries(distributed.map((item) => [item.grado, item.cantidad]));
      const values = [sourceRow.variedad_nombre || sourceRow.variedad_id, sourceRow.finca];

      matrixGrades.forEach(({ grado }) => {
        const gradeStems = Number(byGrade[grado] || 0);
        matrixGradeTotals[grado] += gradeStems;
        values.push(gradeStems, sourceRow.tallos > 0 ? gradeStems / sourceRow.tallos : 0);
      });
      values.push(sourceRow.tallos);

      const row = matrix.addRow(values);
      row.alignment = { horizontal: "center", vertical: "middle" };
      for (let column = 4; column < matrixHeaders.length; column += 2) {
        row.getCell(column).numFmt = "0.00%";
      }
      if (rowIndex % 2 === 0) {
        row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
      }
    });

    const matrixTotalValues = ["TOTAL", "TODAS"];
    matrixGrades.forEach(({ grado }) => {
      const gradeStems = matrixGradeTotals[grado];
      matrixTotalValues.push(gradeStems, totalTallos > 0 ? gradeStems / totalTallos : 0);
    });
    matrixTotalValues.push(totalTallos);
    const matrixTotalRow = matrix.addRow(matrixTotalValues);
    matrixTotalRow.font = { bold: true };
    matrixTotalRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD1FAE5" } };
    matrixTotalRow.alignment = { horizontal: "center", vertical: "middle" };
    for (let column = 4; column < matrixHeaders.length; column += 2) {
      matrixTotalRow.getCell(column).numFmt = "0.00%";
    }
    matrix.autoFilter = `A1:${matrix.getColumn(matrixHeaders.length).letter}1`;

    const detail = workbook.addWorksheet("Estimado por variedad", {
      views: [{ state: "frozen", ySplit: 1 }]
    });
    detail.columns = [
      { header: "Código variedad", key: "variedad_id", width: 18 },
      { header: "Variedad", key: "variedad_nombre", width: 30 },
      { header: "Finca", key: "finca", width: 14 },
      { header: "Ramos base", key: "ramos_base", width: 16 },
      { header: "Tallos base", key: "tallos_base", width: 16 },
      { header: "Grado estimado", key: "grado", width: 18 },
      { header: "Porcentaje", key: "porcentaje", width: 14 },
      { header: "Ramos estimados", key: "ramos_estimados", width: 20 },
      { header: "Tallos estimados", key: "tallos_estimados", width: 20 },
    ];
    styleReportHeader(detail.getRow(1));
    estimatedGroups.forEach((sourceRow, varietyIndex) => {
      const ramosBase = sourceRow.ramos;
      const tallosBase = sourceRow.tallos;
      const ramosPorGrado = sourceRow.ramosPorGrado;
      const tallosPorGrado = sourceRow.tallosPorGrado;

      ramosPorGrado.forEach((gradeRow, gradeIndex) => {
        const row = detail.addRow({
          variedad_id: sourceRow.variedad_id,
          variedad_nombre: sourceRow.variedad_nombre,
          finca: sourceRow.finca,
          ramos_base: ramosBase,
          tallos_base: tallosBase,
          grado: `Grado ${gradeRow.grado}`,
          porcentaje: tallosBase > 0 ? tallosPorGrado[gradeIndex].cantidad / tallosBase : 0,
          ramos_estimados: gradeRow.cantidad,
          tallos_estimados: tallosPorGrado[gradeIndex].cantidad,
        });
        row.getCell(7).numFmt = "0.00%";
        if (varietyIndex % 2 === 0) {
          row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFF6FF" } };
        }
      });
    });
    detail.autoFilter = "A1:I1";

    [summary, matrix, detail].forEach((sheet) => {
      sheet.eachRow((row) => {
        row.eachCell((cell) => {
          cell.border = {
            top: { style: "thin", color: { argb: "FFD6E0EF" } },
            left: { style: "thin", color: { argb: "FFD6E0EF" } },
            bottom: { style: "thin", color: { argb: "FFD6E0EF" } },
            right: { style: "thin", color: { argb: "FFD6E0EF" } },
          };
        });
      });
    });

    const buffer = await workbook.xlsx.writeBuffer();
    const filename = `informe_grados_estimados_${dateFrom}_a_${dateTo}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(Buffer.from(buffer));
  } catch (err) {
    console.error("POST /api/reports/grade-estimate error:", err);
    return res.status(500).json({ error: "No se pudo generar el informe" });
  }
});

app.get("/api/scans/audit-summary", async (req, res) => {
  try {
    const date = String(req.query?.date || "").trim();
    const worker = String(req.query?.worker || "").trim().toUpperCase();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !parseHistoricalTimestamp(date, "00:00:00")) {
      return res.status(400).json({ error: "Fecha inválida" });
    }
    if (!/^B(?:0[1-9]|1\d|20)$/.test(worker)) {
      return res.status(400).json({ error: "Bonchador inválido" });
    }

    await ensureDataProtectionSchema();
    const timestampType = await getScansTimestampType();
    const localTimestampSql = timestampType === "timestamp with time zone"
      ? "(s.ts AT TIME ZONE 'America/Bogota')"
      : "s.ts";

    const [activeResult, archivedResult] = await Promise.all([
      pool.query(
        `
        SELECT COUNT(*)::integer AS count
        FROM public.scans s
        WHERE UPPER(s.worker) = $2
          AND (${localTimestampSql})::date = $1::date
        `,
        [date, worker]
      ),
      pool.query(
        `
        SELECT
          COUNT(*)::integer AS count,
          COUNT(*) FILTER (WHERE delete_source = 'single')::integer AS single_count,
          COUNT(*) FILTER (WHERE delete_source = 'batch')::integer AS batch_count,
          MIN(deleted_at) AS first_deleted_at,
          MAX(deleted_at) AS last_deleted_at
        FROM public.scan_deletion_archive
        WHERE UPPER(scan_data->>'worker') = $2
          AND COALESCE(
            NULLIF(delete_metadata->>'date', ''),
            LEFT(scan_data->>'ts', 10)
          ) = $1
        `,
        [date, worker]
      ),
    ]);

    const activeCount = Number(activeResult.rows[0]?.count || 0);
    const archived = archivedResult.rows[0] || {};
    const deletedCount = Number(archived.count || 0);
    return res.json({
      date,
      worker,
      activeCount,
      archivedDeletedCount: deletedCount,
      totalRecordedIncludingDeleted: activeCount + deletedCount,
      deletionSources: {
        single: Number(archived.single_count || 0),
        batch: Number(archived.batch_count || 0),
      },
      firstDeletedAt: archived.first_deleted_at || null,
      lastDeletedAt: archived.last_deleted_at || null,
    });
  } catch (err) {
    console.error("GET /api/scans/audit-summary error:", err);
    return res.status(500).json({ error: "No se pudo auditar los registros" });
  }
});

app.post("/api/scans/delete-batch", async (req, res) => {
  let client;
  try {
    const date = String(req.body?.date || "").trim();
    const worker = String(req.body?.worker || "").trim().toUpperCase();
    const requestedIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = [...new Set(requestedIds.map((id) => String(id).trim()))]
      .filter((id) => /^\d+$/.test(id));

    if (!/^B(?:0[1-9]|1\d|20)$/.test(worker)) {
      return res.status(400).json({ error: "Bonchador inválido" });
    }
    if (ids.length < 1 || ids.length > 1000 || ids.length !== requestedIds.length) {
      return res.status(400).json({ error: "Seleccione entre 1 y 1000 registros válidos" });
    }

    const start = parseHistoricalTimestamp(date, "00:00:00");
    if (!start) {
      return res.status(400).json({ error: "Fecha inválida" });
    }
    const end = new Date(start);
    end.setDate(end.getDate() + 1);

    await ensureDataProtectionSchema();
    client = await pool.connect();
    await client.query("BEGIN");

    const deleteMetadata = JSON.stringify({
      ip: req.ip || null,
      userAgent: req.get("user-agent") || null,
      worker,
      date,
    });

    const lockedRows = await client.query(
      `
      SELECT id
      FROM public.scans
      WHERE id = ANY($1::bigint[])
        AND UPPER(worker) = $2
        AND ts >= $3
        AND ts < $4
      FOR UPDATE
      `,
      [ids, worker, start, end]
    );
    const lockedIds = lockedRows.rows.map((row) => String(row.id));

    await client.query(
      `
      INSERT INTO public.scan_deletion_archive (
        original_scan_id,
        scan_data,
        delete_source,
        delete_metadata
      )
      SELECT id, to_jsonb(s), 'batch', $5::jsonb
      FROM public.scans s
      WHERE id = ANY($1::bigint[])
        AND UPPER(worker) = $2
        AND ts >= $3
        AND ts < $4
      `,
      [lockedIds, worker, start, end, deleteMetadata]
    );

    const result = await client.query(
      `
      DELETE FROM public.scans
      WHERE id = ANY($1::bigint[])
        AND UPPER(worker) = $2
        AND ts >= $3
        AND ts < $4
      RETURNING id
      `,
      [lockedIds, worker, start, end]
    );

    await client.query("COMMIT");

    const deletedIds = result.rows.map((row) => String(row.id));
    deletedIds.forEach((id) => broadcast({ kind: "delete", id }));
    return res.json({ ok: true, archived: true, count: deletedIds.length, ids: deletedIds });
  } catch (err) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    console.error("POST /api/scans/delete-batch error:", err);
    return res.status(500).json({ error: "No se pudieron eliminar los registros seleccionados" });
  } finally {
    client?.release();
  }
});

app.delete("/api/scans/:id", async (req, res) => {
  let client;
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        ok: false,
        error: "ID inválido"
      });
    }

    await ensureDataProtectionSchema();
    client = await pool.connect();
    await client.query("BEGIN");

    const deleteMetadata = JSON.stringify({
      ip: req.ip || null,
      userAgent: req.get("user-agent") || null,
    });

    const lockedRows = await client.query(
      `
      SELECT id
      FROM public.scans
      WHERE id = $1
      FOR UPDATE
      `,
      [id]
    );

    if (!lockedRows.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        ok: false,
        error: "Registro no encontrado"
      });
    }

    await client.query(
      `
      INSERT INTO public.scan_deletion_archive (
        original_scan_id,
        scan_data,
        delete_source,
        delete_metadata
      )
      SELECT id, to_jsonb(s), 'single', $2::jsonb
      FROM public.scans s
      WHERE id = $1
      `,
      [id, deleteMetadata]
    );

    const result = await client.query(
      `
      DELETE FROM public.scans
      WHERE id = $1
      RETURNING id
      `,
      [id]
    );

    if (!result.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        ok: false,
        error: "Registro no encontrado"
      });
    }

    await client.query("COMMIT");

    broadcast({
      kind: "delete",
      id
    });

    return res.json({
      ok: true,
      archived: true,
      id
    });

  } catch (err) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    console.error("DELETE /api/scans/:id error:", err);
    return res.status(500).json({
      ok: false,
      error: "Error eliminando registro"
    });
  } finally {
    client?.release();
  }
});

/* ==========================================================
   SSE (Server-Sent Events) en /api/stream
   ========================================================== */

function broadcast(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  clients.forEach((res) => res.write(msg));
}

app.get("/api/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  clients.add(res);

  req.on("close", () => {
    clients.delete(res);
    try {
      res.end();
    } catch {}
  });
});

/* ==========================================================
   ARRANQUE DEL SERVIDOR
   ========================================================== */

const PORT = process.env.PORT || 3000;
function startServer(port = PORT) {
  return app.listen(port, "0.0.0.0", () => {
    console.log(`Servidor en puerto ${port} (Formatos: Bxx-Tyy, Vxx-gg y Lx)`);
    loadWorkerNames()
      .then(() => console.log(`Nombres persistentes cargados: ${Object.keys(workerNameMap).length}`))
      .catch((err) => console.error("No se pudieron precargar los nombres de bonchadores:", err));
  });
}

if (require.main === module) startServer();

module.exports = {
  app,
  buildWorkerPerformance,
  calculateStemsPerHour,
  clockTimeToExcelValue,
  createSessionToken,
  formatMinutesAsHHMM,
  formatLocalTimestampForDatabase,
  isValidClientRecordId,
  minutesToExcelDuration,
  normalizeFinca,
  parseCookies,
  parseClientTimestamp,
  parseGrado,
  parseHistoricalTimestamp,
  parseLamina,
  parseVariedad,
  parseWorker,
  startServer,
  verifySessionToken,
};
