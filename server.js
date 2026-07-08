require("dotenv").config();
const express  = require("express");
const path     = require("path");
const fs       = require("fs");
const { chromium } = require("playwright");
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

// ===== R2 CLIENT =====
const r2 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

async function uploadToR2(buffer, key) {
  await r2.send(new PutObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME,
    Key: key,
    Body: buffer,
    ContentType: "image/png",
    CacheControl: "public, max-age=31536000",
  }));
  return `${process.env.R2_PUBLIC_URL}/${key}`;
}

async function deleteFromR2(key) {
  try {
    await r2.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key }));
  } catch(e) { console.warn("R2 delete warning:", e.message); }
}

// ===== QUEUE DB (JSON file) =====
const DB_PATH = path.join(__dirname, "data", "queue.json");
function readDB() { return JSON.parse(fs.readFileSync(DB_PATH, "utf8")); }
function writeDB(db) { fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2)); }
function genId() { return Date.now().toString(36) + Math.random().toString(36).slice(2,6); }

// ===== PLAYWRIGHT =====
const TEMPLATE = path.join(__dirname, "card_template.html");
let browser;
async function getBrowser() {
  if (!browser) browser = await chromium.launch({ args: ["--no-sandbox"] });
  return browser;
}

async function renderCardToPng(data) {
  const size = data.format === "horizontal"
    ? { width: 690, height: 260 }
    : { width: 340, height: 440 };
  const b = await getBrowser();
  const page = await b.newPage({ viewport: { width: size.width+40, height: size.height+40 } });
  await page.goto("file://" + TEMPLATE);
  await page.evaluate(d => window.renderCard(d, document.getElementById("stage")), data);
  if (data.image && data.image.startsWith("http")) await page.waitForTimeout(400);
  else await page.waitForTimeout(100);
  const el = await page.$(".card");
  const buf = await el.screenshot({ omitBackground: true });
  await page.close();
  return buf;
}

// ===== AUTH MIDDLEWARE =====
function auth(req, res, next) {
  const key = req.headers["x-api-key"];
  if (process.env.API_KEY && key !== process.env.API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

// ===== SERVE QUEUE UI =====
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "queue.html")));

// ===== ENVÍOS =====
app.get("/api/envios", auth, (req, res) => {
  const db = readDB();
  res.json(db.envios);
});

app.post("/api/envios", auth, (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: "name requerido" });
  const db = readDB();
  const envio = { id: genId(), name, createdAt: Date.now() };
  db.envios.push(envio);
  writeDB(db);
  res.json(envio);
});

app.delete("/api/envios/:id", auth, (req, res) => {
  const db = readDB();
  db.envios = db.envios.filter(e => e.id !== req.params.id);
  db.cards.forEach(c => { if (c.envioId === req.params.id) c.envioId = null; });
  writeDB(db);
  res.json({ ok: true });
});

// ===== CARDS =====
app.get("/api/cards", auth, (req, res) => {
  const db = readDB();
  let cards = db.cards;
  if (req.query.envioId) cards = cards.filter(c => c.envioId === req.query.envioId);
  if (req.query.status)  cards = cards.filter(c => c.status === req.query.status);
  res.json(cards);
});

// n8n o manual → añadir card a la cola
app.post("/api/cards", auth, async (req, res) => {
  const body = req.body;
  if (!body.title) return res.status(400).json({ error: "title requerido" });

  const db = readDB();

  // Crear envío automáticamente si se pasa envioName y no existe
  let envioId = body.envioId || null;
  if (!envioId && body.envioName) {
    let envio = db.envios.find(e => e.name === body.envioName);
    if (!envio) {
      envio = { id: genId(), name: body.envioName, createdAt: Date.now() };
      db.envios.push(envio);
    }
    envioId = envio.id;
  }

  const card = {
    id: genId(),
    productId: body.productId || null,
    envioId,
    status: "pending",
    createdAt: Date.now(),
    callbackUrl: body.callbackUrl || null,
    cdnUrl: null,
    data: {
      format:          body.format || "vertical",
      title:           body.title,
      priceNew:        parseFloat(body.priceNew) || 0,
      priceOld:        body.priceOld ? parseFloat(body.priceOld) : null,
      discountPct:     body.discountPct ? parseFloat(body.discountPct) : null,
      pill:            body.pill || null,
      rating:          body.ratingValue ? { value: body.ratingValue, count: body.ratingCount || 0 } : null,
      minHistorico:    !!body.minHistorico,
      promoBadge:      body.promoBadge || null,
      promoBadgeColor: body.promoBadgeColor || "#FF6000",
      pillColor:       body.pillColor || "#1A1A1A",
      energyClass:     body.energyClass || null,
      shadow:          body.shadow !== false,
      image:           null,
      imageUrl:        body.imageUrl || null,
    },
  };

  db.cards.push(card);
  writeDB(db);
  res.json({ id: card.id, status: "pending", message: "Card añadida a la cola" });
});

// Actualizar datos de una card (el usuario editó en la UI)
app.patch("/api/cards/:id", auth, (req, res) => {
  const db = readDB();
  const card = db.cards.find(c => c.id === req.params.id);
  if (!card) return res.status(404).json({ error: "Card no encontrada" });

  if (req.body.data)   Object.assign(card.data, req.body.data);
  if (req.body.status) card.status = req.body.status;
  if (req.body.envioId !== undefined) card.envioId = req.body.envioId;

  writeDB(db);
  res.json(card);
});

// VALIDAR → render + subir a R2 + callback n8n
app.post("/api/cards/:id/validate", auth, async (req, res) => {
  const db = readDB();
  const card = db.cards.find(c => c.id === req.params.id);
  if (!card) return res.status(404).json({ error: "Card no encontrada" });

  // Mezclar datos editados que vienen del body
  if (req.body.data) Object.assign(card.data, req.body.data);

  try {
    // 1. Render PNG
    const pngBuffer = await renderCardToPng(card.data);

    // 2. Clave en R2: cards/{productId}.png (o cards/{cardId}.png si no hay productId)
    const fileKey = `cards/${card.productId || card.id}.png`;

    // 3. Si ya existía una versión anterior, R2 la sobreescribe automáticamente
    const cdnUrl = await uploadToR2(pngBuffer, fileKey);

    // 4. Actualizar estado
    card.status  = "validated";
    card.cdnUrl  = cdnUrl;
    card.validatedAt = Date.now();
    writeDB(db);

    // 5. Callback a n8n si se proporcionó callbackUrl
    if (card.callbackUrl) {
      fetch(card.callbackUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cardId:    card.id,
          productId: card.productId,
          cdnUrl,
          status:    "validated",
          title:     card.data.title,
        }),
      }).catch(e => console.warn("Callback error:", e.message));
    }

    res.json({ ok: true, cdnUrl, cardId: card.id, productId: card.productId });

  } catch (err) {
    console.error("Error validando card:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/cards/:id", auth, async (req, res) => {
  const db = readDB();
  const card = db.cards.find(c => c.id === req.params.id);
  if (!card) return res.status(404).json({ error: "Card no encontrada" });

  // Si ya estaba en R2, borrarla
  if (card.cdnUrl && card.productId) {
    await deleteFromR2(`cards/${card.productId}.png`);
  }

  db.cards = db.cards.filter(c => c.id !== req.params.id);
  writeDB(db);
  res.json({ ok: true });
});

// Health check
app.get("/api/health", (req, res) => res.json({ ok: true, cards: readDB().cards.length }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Servidor listo en http://localhost:${PORT}`));
