const express = require("express");
const helmet = require("helmet");
const multer = require("multer");
const rateLimit = require("express-rate-limit");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const BASE_URL = (process.env.BASE_URL || "").replace(/\/$/, "");
const MAX_FILE_MB = Math.max(1, Number(process.env.MAX_FILE_MB || 307200));
const CHUNK_MB = 8;
const CHUNK_BYTES = CHUNK_MB * 1024 * 1024;
const TEMP_UPLOAD_DIR = path.join(ROOT, "temp_uploads");
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const ROOT = __dirname;
const UPLOAD_DIR = path.join(ROOT, "uploads");
const DATA_DIR = path.join(ROOT, "data");
const DB_FILE = path.join(DATA_DIR, "files.json");

for (const dir of [UPLOAD_DIR, DATA_DIR, TEMP_UPLOAD_DIR]) fs.mkdirSync(dir, { recursive: true });
if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, "[]");

function readFiles() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); }
  catch { return []; }
}
function writeFiles(rows) {
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
function safeName(name) {
  return path.basename(name).replace(/[^\p{L}\p{N}._() -]/gu, "_").slice(0, 180) || "file";
}
function adminOnly(req, res, next) {
  const token = req.get("x-admin-token") || req.query.token || "";
  if (!ADMIN_TOKEN || token !== ADMIN_TOKEN) return res.status(401).json({ error: "غير مصرح" });
  next();
}

app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "32kb" }));
app.use(rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false }));
app.use(express.static(path.join(ROOT, "public")));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => cb(null, crypto.randomBytes(18).toString("hex"))
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, _file, cb) => cb(null, true)
});

function validUploadId(id) {
  return /^[a-f0-9]{32}$/.test(id);
}
function uploadTempPath(id) {
  return path.join(TEMP_UPLOAD_DIR, id);
}
function loadUploadMeta(id) {
  const dir = uploadTempPath(id);
  const metaPath = path.join(dir, "meta.json");
  if (!fs.existsSync(metaPath)) return null;
  try { return JSON.parse(fs.readFileSync(metaPath, "utf8")); } catch { return null; }
}
function saveUploadMeta(id, meta) {
  fs.writeFileSync(path.join(uploadTempPath(id), "meta.json"), JSON.stringify(meta));
}

app.post("/api/upload/init", (req, res) => {
  const { name, size, type } = req.body || {};
  const totalSize = Number(size);
  if (!name || !Number.isSafeInteger(totalSize) || totalSize <= 0) {
    return res.status(400).json({ error: "بيانات الملف غير صحيحة" });
  }
  if (totalSize > MAX_FILE_MB * 1024 * 1024) {
    return res.status(413).json({ error: `حجم الملف يتجاوز الحد (${MAX_FILE_MB} MB)` });
  }
  const id = crypto.randomBytes(16).toString("hex");
  fs.mkdirSync(uploadTempPath(id), { recursive: true });
  const totalChunks = Math.ceil(totalSize / CHUNK_BYTES);
  saveUploadMeta(id, {
    name: safeName(name), size: totalSize, type: type || "application/octet-stream",
    totalChunks, received: [], createdAt: Date.now()
  });
  res.json({ ok: true, uploadId: id, chunkSize: CHUNK_BYTES, totalChunks, maxFileMB: MAX_FILE_MB });
});

const chunkReceiver = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => cb(null, uploadTempPath(req.params.id)),
    filename: (_req, _file, cb) => cb(null, crypto.randomBytes(12).toString("hex") + ".part")
  }),
  limits: { fileSize: CHUNK_BYTES, files: 1 }
});

app.post("/api/upload/:id/chunk", (req, res) => {
  const id = req.params.id;
  if (!validUploadId(id)) return res.status(400).json({ error: "معرّف الرفع غير صالح" });
  const meta = loadUploadMeta(id);
  if (!meta) return res.status(404).json({ error: "جلسة الرفع غير موجودة أو انتهت" });

  chunkReceiver.single("chunk")(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "حجم جزء الرفع أكبر من المسموح" : "تعذر استقبال جزء الملف" });
    if (!req.file) return res.status(400).json({ error: "جزء الملف غير موجود" });
    const index = Number(req.body.chunkIndex);
    if (!Number.isInteger(index) || index < 0 || index >= meta.totalChunks) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: "رقم جزء الملف غير صحيح" });
    }
    const destination = path.join(uploadTempPath(id), `${index}.part`);
    if (fs.existsSync(destination)) fs.unlinkSync(destination);
    fs.renameSync(req.file.path, destination);
    if (!meta.received.includes(index)) meta.received.push(index);
    saveUploadMeta(id, meta);
    res.json({ ok: true, received: meta.received.length, totalChunks: meta.totalChunks });
  });
});

app.post("/api/upload/:id/complete", async (req, res) => {
  const id = req.params.id;
  if (!validUploadId(id)) return res.status(400).json({ error: "معرّف الرفع غير صالح" });
  const meta = loadUploadMeta(id);
  if (!meta) return res.status(404).json({ error: "جلسة الرفع غير موجودة أو انتهت" });
  if (meta.received.length !== meta.totalChunks) {
    return res.status(400).json({ error: "لم تكتمل جميع أجزاء الملف بعد" });
  }

  const stored = crypto.randomBytes(18).toString("hex");
  const destination = path.join(UPLOAD_DIR, stored);
  try {
    for (let i = 0; i < meta.totalChunks; i++) {
      const part = path.join(uploadTempPath(id), `${i}.part`);
      if (!fs.existsSync(part)) throw new Error("جزء مفقود");
      fs.appendFileSync(destination, fs.readFileSync(part));
    }
    const finalSize = fs.statSync(destination).size;
    if (finalSize !== meta.size) throw new Error("حجم الملف النهائي غير مطابق");
    const row = {
      id: crypto.randomBytes(9).toString("hex"),
      name: meta.name, stored, size: finalSize, type: meta.type,
      createdAt: new Date().toISOString()
    };
    const rows = readFiles();
    rows.unshift(row);
    writeFiles(rows);
    fs.rmSync(uploadTempPath(id), { recursive: true, force: true });
    res.json({ ok: true, file: {
      id: row.id, name: row.name, size: row.size,
      url: `${BASE_URL || `${req.protocol}://${req.get("host")}`}/f/${row.id}`
    }});
  } catch (error) {
    if (fs.existsSync(destination)) fs.unlinkSync(destination);
    console.error("Upload assembly failed:", error);
    res.status(500).json({ error: "تعذر تجميع الملف بعد الرفع" });
  }
});

app.delete("/api/upload/:id", (req, res) => {
  const id = req.params.id;
  if (!validUploadId(id)) return res.status(400).json({ error: "معرّف الرفع غير صالح" });
  fs.rmSync(uploadTempPath(id), { recursive: true, force: true });
  res.json({ ok: true });
});

// Direct-upload endpoint retained for API compatibility; the website uses chunked uploads.
const directUpload = multer({ storage, limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 1 } });
app.post("/api/upload", (req, res) => {
  directUpload.single("file")(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? `حجم الملف أكبر من الحد (${MAX_FILE_MB} MB)` : "تعذر رفع الملف" });
    if (!req.file) return res.status(400).json({ error: "اختر ملفاً أولاً" });
    const row = { id: crypto.randomBytes(9).toString("hex"), name: safeName(req.file.originalname), stored: req.file.filename, size: req.file.size, type: req.file.mimetype || "application/octet-stream", createdAt: new Date().toISOString() };
    const rows = readFiles(); rows.unshift(row); writeFiles(rows);
    res.json({ ok: true, file: { id: row.id, name: row.name, size: row.size, url: `${BASE_URL || `${req.protocol}://${req.get("host")}`}/f/${row.id}` } });
  });
});

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "WEX UPLOAD" }));

app.get("/f/:id", (req, res) => {
  const row = readFiles().find(x => x.id === req.params.id);
  if (!row) return res.status(404).send("الملف غير موجود");
  const target = path.join(UPLOAD_DIR, path.basename(row.stored));
  if (!fs.existsSync(target)) return res.status(404).send("الملف غير موجود على الخادم");
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.sendFile(target);
});

app.get("/api/admin/files", adminOnly, (_req, res) => {
  res.json(readFiles().map(({ id, name, size, type, createdAt }) => ({ id, name, size, type, createdAt })));
});

app.delete("/api/admin/files/:id", adminOnly, (req, res) => {
  const rows = readFiles();
  const row = rows.find(x => x.id === req.params.id);
  if (!row) return res.status(404).json({ error: "الملف غير موجود" });
  const target = path.join(UPLOAD_DIR, path.basename(row.stored));
  if (fs.existsSync(target)) fs.unlinkSync(target);
  writeFiles(rows.filter(x => x.id !== row.id));
  res.json({ ok: true });
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "حدث خطأ داخلي" });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`WEX UPLOAD running on port ${PORT}`);
  console.log(`Max file size: ${MAX_FILE_MB} MB; chunk size: ${CHUNK_MB} MB`);
});
