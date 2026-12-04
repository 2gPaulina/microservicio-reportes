require("dotenv").config();
const express = require("express");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const { MongoClient } = require("mongodb");

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;
const DB_NAME = process.env.DB_NAME || "puntoventaGCP";
const JWT_SECRET = process.env.JWT_SECRET;
const TZ = "America/Mexico_City";

if (!MONGO_URI || !JWT_SECRET) {
  console.error("Faltan las variables de entorno MONGO_URI y/o JWT_SECRET.");
  process.exit(1);
}

const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 10000 });
let db = null;
async function getDb() {
  if (!db) {
    await client.connect();
    db = client.db(DB_NAME);
  }
  return db;
}

const entero = (v, def, min, max) => {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? def : Math.min(max, Math.max(min, n));
};
// Las fechas se guardan como texto "YYYY-MM-DD HH:mm:ss" en UTC
const desdeUTC = (dias) =>
  new Date(Date.now() - dias * 86400000).toISOString().slice(0, 19).replace("T", " ");
const handler = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    console.error(e);
    res.status(500).json({ detail: "Error interno del servicio." });
  });

// Valida el mismo JWT que emite FastAPI y exige rol Encargado
async function requiereEncargado(req, res, next) {
  try {
    const h = req.headers.authorization || "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : null;
    if (!token) return res.status(401).json({ detail: "Token no proporcionado" });

    let payload;
    try {
      payload = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
    } catch {
      return res.status(401).json({ detail: "Token inválido o expirado" });
    }
    if (payload.rol !== "Encargado")
      return res.status(403).json({ detail: "No tienes permisos (Requiere Encargado)" });

    const d = await getDb();
    const u = await d
      .collection("usuarios")
      .findOne({ correo: String(payload.correo || "").toLowerCase() }, { projection: { bloqueado: 1 } });
    if (u && u.bloqueado) return res.status(403).json({ detail: "Usuario bloqueado." });

    req.usuario = payload;
    next();
  } catch (e) {
    console.error(e);
    res.status(500).json({ detail: "Error interno del servicio." });
  }
}

async function ventasPorDia(d, dias) {
  return d.collection("tickets").aggregate([
    { $match: { tipo: "VENTA", fecha: { $gte: desdeUTC(dias + 1) } } },
    { $addFields: { _f: { $dateFromString: { dateString: "$fecha", format: "%Y-%m-%d %H:%M:%S", timezone: "UTC", onError: null } } } },
    { $match: { _f: { $ne: null } } },
    { $group: {
        _id: { $dateToString: { format: "%Y-%m-%d", date: "$_f", timezone: TZ } },
        ventas: { $sum: 1 }, unidades: { $sum: "$cantidad" }, total: { $sum: "$total" } } },
    { $sort: { _id: -1 } },
    { $limit: dias },
    { $project: { _id: 0, fecha: "$_id", ventas: 1, unidades: 1, total: { $round: ["$total", 2] } } },
  ]).toArray();
}

const app = express();
app.use(cors());
app.use(express.json());

// Estado del servicio y de la conexión con MongoDB Atlas (público)
app.get("/", handler(async (req, res) => {
  let conectada = false;
  try {
    const d = await getDb();
    await d.command({ ping: 1 });
    conectada = true;
  } catch (e) {
    console.error("MongoDB:", e.message);
  }
  res.status(conectada ? 200 : 503).json({
    servicio: "microservicio-reportes (Node.js/Express)",
    estado: "activo",
    base_de_datos: conectada ? "conectada a MongoDB Atlas" : "sin conexión",
    hora_utc: new Date().toISOString(),
  });
}));

app.get("/reportes/resumen", requiereEncargado, handler(async (req, res) => {
  const d = await getDb();
  const productos = d.collection("productos");
  const [activos, bajos, dias] = await Promise.all([
    productos.countDocuments({ activo: { $ne: false } }),
    productos.countDocuments({ activo: { $ne: false }, inventario: { $lt: 5 } }),
    ventasPorDia(d, 1),
  ]);
  const hoy = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
  res.json({
    fecha: hoy,
    productos_activos: activos,
    productos_stock_bajo: bajos,
    ventas_hoy: dias.find((x) => x.fecha === hoy) || { ventas: 0, unidades: 0, total: 0 },
  });
}));

app.get("/reportes/ventas-por-dia", requiereEncargado, handler(async (req, res) => {
  const dias = entero(req.query.dias, 7, 1, 90);
  res.json({ dias, resultado: await ventasPorDia(await getDb(), dias) });
}));

app.get("/reportes/top-productos", requiereEncargado, handler(async (req, res) => {
  const dias = entero(req.query.dias, 30, 1, 365);
  const limite = entero(req.query.limite, 10, 1, 50);
  const d = await getDb();
  const resultado = await d.collection("tickets").aggregate([
    { $match: { tipo: "VENTA", fecha: { $gte: desdeUTC(dias) } } },
    { $group: { _id: "$producto_id", nombre: { $first: "$nombre_producto" },
                unidades: { $sum: "$cantidad" }, total: { $sum: "$total" } } },
    { $sort: { unidades: -1 } },
    { $limit: limite },
    { $project: { _id: 0, producto_id: "$_id", nombre: 1, unidades: 1, total: { $round: ["$total", 2] } } },
  ]).toArray();
  res.json({ dias, resultado });
}));

app.get("/reportes/consumo-propio", requiereEncargado, handler(async (req, res) => {
  const dias = entero(req.query.dias, 30, 1, 365);
  const d = await getDb();
  const resultado = await d.collection("tickets").aggregate([
    { $match: { tipo: "CONSUMO_PROPIO", fecha: { $gte: desdeUTC(dias) } } },
    { $group: { _id: { $ifNull: ["$origen", "app"] }, registros: { $sum: 1 },
                unidades: { $sum: "$cantidad" }, valor: { $sum: "$costo_real" } } },
    { $project: { _id: 0, origen: "$_id", registros: 1, unidades: 1, valor: { $round: ["$valor", 2] } } },
  ]).toArray();
  res.json({ dias, resultado });
}));

app.use((req, res) => res.status(404).json({ detail: "Ruta no encontrada." }));

if (require.main === module) {
  app.listen(PORT, "0.0.0.0", () => console.log(`Microservicio de reportes escuchando en el puerto ${PORT}`));
}
module.exports = app;
