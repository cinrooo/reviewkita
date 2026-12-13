require("dotenv").config({ path: require("path").join(__dirname, ".env") });
const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const QRCode = require("qrcode");
const db = require("./database/db");

let helmet, rateLimit;
try {
  helmet = require("helmet");
} catch (e) {
  helmet = null;
}
try {
  rateLimit = require("express-rate-limit");
} catch (e) {
  rateLimit = null;
}

const app = express();
const PORT = process.env.PORT || 3000;
const SESSION_COOKIE = "rk_admin_session";
const SESSION_SECRET = process.env.SESSION_SECRET || "reviewkita_secret_default";

// Diperlukan agar IP & HTTPS proxy terdeteksi di balik Vercel/cPanel/Nginx
app.set("trust proxy", 1);

if (helmet) {
  app.use(helmet({ contentSecurityPolicy: false }));
}

if (rateLimit) {
  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    message: { error: "Terlalu banyak request, coba lagi nanti." },
  });
  app.use("/api/", apiLimiter);
}

app.use(express.static(path.join(__dirname, "public")));
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true }));

// ==========================================
// Stateless Signed Cookie Session (kompatibel serverless Vercel & cPanel)
// ==========================================
function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  cookieHeader.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx > -1) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try {
        out[k] = decodeURIComponent(v);
      } catch (e) {
        out[k] = v;
      }
    }
  });
  return out;
}

function signSessionToken(ttlMs = 24 * 60 * 60 * 1000) {
  const payload = Buffer.from(JSON.stringify({ admin: true, exp: Date.now() + ttlMs })).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== "string") return false;
  const dot = token.indexOf(".");
  if (dot < 1) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return Boolean(data && data.admin && data.exp > Date.now());
  } catch (e) {
    return false;
  }
}

function isHttpsRequest(req) {
  return req.secure || req.headers["x-forwarded-proto"] === "https";
}

function requireAdmin(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  if (verifySessionToken(cookies[SESSION_COOKIE])) {
    return next();
  }
  res.redirect("/admin/login");
}

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "views", "index.html"));
});

app.get("/api/health", async (req, res) => {
  try {
    await db.init();
    res.json({ status: "ok", app: "reviewkita", db: db.isPg() ? "postgres" : "json" });
  } catch (err) {
    res.status(500).json({ status: "error", message: err.message });
  }
});

// Fallback QR code dinamis jika file statis tidak ada di disk (misalnya di Vercel read-only filesystem)
app.get("/qrcodes/:filename", async (req, res, next) => {
  const match = req.params.filename.match(/^([A-Za-z0-9_-]+)\.png$/);
  if (!match) return next();
  try {
    const card = await db.getCardByCode(match[1]);
    if (!card) return res.status(404).send("QR tidak ditemukan");
    const baseUrl = (process.env.BASE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
    const cardUrl = `${baseUrl}/card/${card.card_code}`;
    const pngBuffer = await QRCode.toBuffer(cardUrl, { width: 300, margin: 2 });
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send(pngBuffer);
  } catch (err) {
    res.status(500).send("Gagal membuat QR");
  }
});

// ==========================================
// Rute Admin Login & Dashboard
// ==========================================
app.get("/admin/login", (req, res) => {
  res.sendFile(path.join(__dirname, "views", "admin-login.html"));
});

app.post("/admin/login", (req, res) => {
  const username = (req.body.username || "").trim();
  const password = (req.body.password || "").trim();
  const adminUser = (process.env.ADMIN_USER || "").trim();
  const adminPass = (process.env.ADMIN_PASS || "").trim();

  if (adminUser && adminPass && username === adminUser && password === adminPass) {
    const token = signSessionToken();
    const parts = [
      `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      "Max-Age=86400",
    ];
    if (isHttpsRequest(req)) parts.push("Secure");
    res.setHeader("Set-Cookie", parts.join("; "));
    return res.redirect("/admin");
  }

  console.log(`[LOGIN GAGAL] User: '${username}', Expected: '${adminUser}'`);
  res.send(
    '<script>alert("Username atau Password Salah!"); window.location.href="/admin/login";</script>',
  );
});

app.get("/admin/logout", (req, res) => {
  const parts = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (isHttpsRequest(req)) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
  res.redirect("/admin/login");
});

app.get("/admin", requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, "views", "admin-dashboard.html"));
});

app.get("/api/admin/cards", requireAdmin, async (req, res) => {
  try {
    const cards = await db.getAllCardsWithBusiness();
    res.json(cards);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Generate Kartu Baru dari Dashboard Admin
app.post("/api/admin/cards/generate", requireAdmin, async (req, res) => {
  try {
    const amount = Math.min(Math.max(parseInt(req.body.count) || 5, 1), 50);
    const generated = [];
    const qrFolder = path.join(__dirname, "public", "qrcodes");
    let canWriteQr = false;
    try {
      if (!fs.existsSync(qrFolder)) fs.mkdirSync(qrFolder, { recursive: true });
      canWriteQr = true;
    } catch (e) {
      canWriteQr = false; // Read-only filesystem (Vercel): QR dilayani dinamis via GET /qrcodes/:code.png
    }

    const baseHost = process.env.BASE_URL || `${req.protocol}://${req.get("host")}`;
    const BASE_URL = baseHost.replace(/\/+$/, "") + "/card/";

    for (let i = 0; i < amount; i++) {
      let code = "RV-";
      const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
      for (let j = 0; j < 8; j++) code += chars.charAt(Math.floor(Math.random() * chars.length));
      const pin = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
      const hashedPin = bcrypt.hashSync(pin, 10);

      if (await db.addCard(code, pin)) {
        await db.updateCardPin(code, hashedPin, pin);
        const cardUrl = BASE_URL + code;
        if (canWriteQr) {
          try {
            await QRCode.toFile(path.join(qrFolder, `${code}.png`), cardUrl, { width: 300, margin: 2 });
          } catch (e) {
            canWriteQr = false;
          }
        }
        generated.push({ code, pin, qrUrl: `/qrcodes/${code}.png` });
      }
    }
    res.json({ success: true, count: generated.length, cards: generated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Impor backup data.json dari dasbor admin
app.post("/api/admin/import-json", requireAdmin, async (req, res) => {
  try {
    if (!req.body || !Array.isArray(req.body.cards)) {
      return res.status(400).json({ success: false, message: "Format JSON tidak valid (harus berisi array cards)" });
    }
    const result = await db.importJsonData(req.body);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==========================================
// Rute Aktivasi dan Review
// ==========================================
app.get("/api/search-business", async (req, res) => {
  const query = (req.query.q || "").trim();
  if (!query) return res.status(400).json({ error: "Query kosong" });

  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey || apiKey === "your_api_key_here") {
    return res.json([
      { place_id: "ChIJ_dummy_1", name: query + " (Pusat)", address: "Jl. Merdeka No. 1" },
      { place_id: "ChIJ_dummy_2", name: query + " (Cabang)", address: "Jl. Sudirman No. 2" },
    ]);
  }

  try {
    const response = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress",
      },
      body: JSON.stringify({ textQuery: query, languageCode: "id", regionCode: "ID" }),
    });
    const data = await response.json();

    if (!response.ok) {
      console.error("Google Places error:", JSON.stringify(data.error || data));
      return res.status(502).json({
        error: "Google Places API menolak permintaan: " + ((data.error && data.error.message) || "alasan tidak diketahui"),
      });
    }

    const results = (data.places || []).map((place) => ({
      place_id: place.id,
      name: place.displayName ? place.displayName.text : "(tanpa nama)",
      address: place.formattedAddress || "",
    }));
    res.json(results);
  } catch (error) {
    console.error("Search error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

// Helper: Otomatis mencari Google Place ID resmi dari URL Google Maps (misal https://maps.app.goo.gl/...)
async function resolveGooglePlaceIdFromUrl(url) {
  try {
    const res = await fetch(url, { redirect: "follow" });
    const finalUrl = res.url || "";

    const placeIdParam = finalUrl.match(/placeid=([a-zA-Z0-9_-]+)/);
    if (placeIdParam && placeIdParam[1] && !placeIdParam[1].startsWith("http")) {
      return placeIdParam[1];
    }

    const matchName = finalUrl.match(/\/maps\/place\/([^/@]+)/);
    if (matchName) {
      const rawText = decodeURIComponent(matchName[1]).replace(/\+/g, " ");
      const parts = rawText.split(",");
      const query = parts.slice(0, 3).join(" ").trim();

      const apiKey = process.env.GOOGLE_MAPS_API_KEY;
      if (apiKey && apiKey !== "your_api_key_here") {
        const searchRes = await fetch("https://places.googleapis.com/v1/places:searchText", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": apiKey,
            "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress",
          },
          body: JSON.stringify({ textQuery: query, languageCode: "id", regionCode: "ID" }),
        });
        const searchData = await searchRes.json();
        if (searchData.places && searchData.places.length > 0) {
          return searchData.places[0].id;
        }
      }
    }
  } catch (err) {
    console.error("Gagal resolve Place ID dari URL:", err.message);
  }
  return null;
}

// Helper untuk menentukan URL review (support Place ID Google Maps maupun Direct Link/Share Link)
async function getReviewUrlForBusiness(business) {
  if (!business) return null;
  if (business.review_url && !business.review_url.includes("placeid=http")) {
    return business.review_url;
  }

  const placeId = business.google_place_id || "";

  if (placeId.startsWith("http://") || placeId.startsWith("https://")) {
    const resolvedId = await resolveGooglePlaceIdFromUrl(placeId);
    if (resolvedId) {
      const reviewUrl = `https://search.google.com/local/writereview?placeid=${resolvedId}`;
      await db.updateBusinessReviewUrl(business.id, resolvedId, reviewUrl);
      return reviewUrl;
    }
    return placeId;
  }

  return `https://search.google.com/local/writereview?placeid=${placeId}`;
}

app.post("/api/cards/:cardCode/activate", async (req, res) => {
  try {
    const cardCode = req.params.cardCode;
    const { place_id, business_name, address, pin } = req.body;
    const waNumber = String(req.body.wa_number || "").replace(/\D/g, "").replace(/^0/, "62");

    if (!place_id || !business_name || !pin)
      return res.status(400).json({ success: false, message: "Data belum lengkap!" });
    if (!/^62\d{8,14}$/.test(waNumber))
      return res.status(400).json({ success: false, message: "Nomor WA tidak valid (contoh: 0831-9278-3854)" });

    const card = await db.getCardByCode(cardCode);

    if (!card)
      return res.status(404).json({ success: false, message: "Kartu tidak ditemukan" });
    if (card.status !== "READY")
      return res.status(400).json({ success: false, message: "Kartu sudah aktif/diblokir" });

    const isMatch = await bcrypt.compare(pin, card.activation_pin_hash);
    if (!isMatch)
      return res.status(401).json({ success: false, message: "PIN Salah!" });

    let finalPlaceId = place_id.trim();
    if (finalPlaceId.startsWith("http://") || finalPlaceId.startsWith("https://")) {
      const resolvedId = await resolveGooglePlaceIdFromUrl(finalPlaceId);
      if (resolvedId) {
        finalPlaceId = resolvedId;
      }
    }

    const cleanAddress = address ? address.trim() : "Lokasi Google Maps";
    const businessId = await db.addBusiness(finalPlaceId, business_name.trim(), cleanAddress);
    await db.setBusinessWa(businessId, waNumber);
    await db.activateCard(card.id, businessId);

    res.json({ success: true, message: "Aktivasi berhasil!" });
  } catch (err) {
    console.error("Activate error:", err);
    res.status(500).json({ success: false, message: "Terjadi kesalahan server" });
  }
});

app.get("/card/:cardCode", async (req, res) => {
  try {
    const cardCode = req.params.cardCode;
    const card = await db.getCardByCode(cardCode);

    if (!card)
      return res.status(404).send('<h1 style="text-align:center; margin-top:50px;">Kartu tidak ditemukan</h1>');

    if (card.status === "READY") {
      return res.sendFile(path.join(__dirname, "views", "activation.html"));
    } else if (card.status === "ACTIVE") {
      await db.addEvent(card.id, "scan");
      return res.sendFile(path.join(__dirname, "views", "review.html"));
    } else {
      return res.status(403).send('<h1 style="text-align:center; margin-top:50px;">Kartu tidak dapat digunakan</h1>');
    }
  } catch (err) {
    console.error("Card route error:", err);
    res.status(500).send('<h1 style="text-align:center; margin-top:50px;">Server Error</h1>');
  }
});

app.get("/api/cards/:cardCode/info", async (req, res) => {
  try {
    const cardCode = req.params.cardCode;
    const card = await db.getCardByCode(cardCode);

    if (!card || card.status !== "ACTIVE") {
      return res.status(404).json({ success: false, message: "Kartu tidak ditemukan atau belum aktif" });
    }

    const business = await db.getBusinessById(card.business_id);
    if (!business) {
      return res.status(404).json({ success: false, message: "Data bisnis tidak ditemukan" });
    }

    const reviewUrl = await getReviewUrlForBusiness(business);

    res.json({
      success: true,
      business_name: business.business_name,
      address: business.address,
      review_url: reviewUrl,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// Catat rating 4-5 (pelanggan diteruskan ke Google, tidak lewat feedback)
app.post("/api/cards/:cardCode/rate", async (req, res) => {
  try {
    const card = await db.getCardByCode(req.params.cardCode);
    if (!card || card.status !== "ACTIVE")
      return res.status(404).json({ success: false });
    const rating = parseInt(req.body.rating, 10);
    if (rating >= 1 && rating <= 5) await db.addEvent(card.id, "rating", { rating });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false });
  }
});

// Statistik per kartu untuk dasbor admin (scan, rating, masukan)
app.get("/api/admin/cards/:id/stats", requireAdmin, async (req, res) => {
  try {
    const card = await db.getCardById(Number(req.params.id));
    if (!card) return res.status(404).json({ success: false, message: "Kartu tidak ditemukan" });
    const stats = await db.getCardStats(card.id);
    res.json({ success: true, card_code: card.card_code, ...stats });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

// Rating 1-3: masukan pelanggan dikirim ke WA admin (wa.me, pelanggan tekan kirim)
app.post("/api/cards/:cardCode/feedback", async (req, res) => {
  try {
    const card = await db.getCardByCode(req.params.cardCode);
    if (!card || card.status !== "ACTIVE")
      return res.status(404).json({ success: false, message: "Kartu tidak ditemukan atau belum aktif" });

    const rating = parseInt(req.body.rating, 10);
    const complaint = String(req.body.complaint || "").trim().slice(0, 1000);
    if (!(rating >= 1 && rating <= 3) || !complaint)
      return res.status(400).json({ success: false, message: "Rating (1-3) dan keluhan wajib diisi" });

    const business = await db.getBusinessById(card.business_id);
    const waRaw = (business && business.wa_number) || process.env.ADMIN_WA_NUMBER || "";
    const adminWa = String(waRaw).replace(/\D/g, "");
    if (!adminWa)
      return res.status(500).json({ success: false, message: "Nomor WA admin belum diatur untuk bisnis ini" });

    const text =
      `MASUKAN PELANGGAN BINTANG ${rating}/5\n` +
      (business ? `Bisnis: ${business.business_name}\n` : "") +
      `\n${complaint}`;

    await db.addEvent(card.id, "rating", { rating });
    await db.addEvent(card.id, "complaint", { rating, text: complaint });

    res.json({ success: true, wa_url: `https://wa.me/${adminWa}?text=${encodeURIComponent(text)}` });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

app.get("/api/admin/export-csv", requireAdmin, async (req, res) => {
  try {
    const cards = await db.getAllCardsWithBusiness();

    let csv = "ID,Kode Kartu,PIN Aktivasi,Status,Nama Bisnis,Alamat,Tanggal Aktivasi,Tanggal Dibuat\n";
    cards.forEach((c) => {
      const pinVal = c.status === "READY" ? (c.activation_pin || "") : "";
      csv += `${c.id},"${c.card_code}","${pinVal}","${c.status}","${c.business_name || ""}","${(c.address || "").replace(/"/g, '""')}","${c.activated_at || ""}","${c.created_at || ""}"\n`;
    });

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=reviewkita-cards.csv");
    res.send(csv);
  } catch (err) {
    res.status(500).send("Error mengekspor CSV");
  }
});

app.delete("/api/admin/cards/:id", requireAdmin, async (req, res) => {
  const cardId = req.params.id;
  try {
    const card = await db.deleteCard(cardId);

    if (!card) {
      return res.status(404).json({ success: false, message: "Kartu tidak ditemukan" });
    }

    try {
      const qrPath = path.join(__dirname, "public", "qrcodes", `${card.card_code}.png`);
      if (fs.existsSync(qrPath)) fs.unlinkSync(qrPath);
    } catch (e) {}

    res.json({ success: true, message: "Kartu berhasil dihapus" });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

app.post("/api/admin/cards/:id/reset", requireAdmin, async (req, res) => {
  const cardId = req.params.id;
  try {
    const newPin = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
    const newPinHash = bcrypt.hashSync(newPin, 10);

    const card = await db.resetCard(Number(cardId), newPin, newPinHash);

    if (!card) {
      return res.status(404).json({ success: false, message: "Kartu tidak ditemukan" });
    }

    res.json({
      success: true,
      message: "Kartu berhasil direset ke status READY",
      card_code: card.card_code,
      new_pin: newPin,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

app.post("/api/admin/businesses/:id/wa", requireAdmin, async (req, res) => {
  try {
    const raw = String(req.body.wa_number || "").replace(/\D/g, "");
    if (raw && !/^62\d{8,14}$/.test(raw))
      return res.status(400).json({ success: false, message: "Format harus 62xxxxxxxxxx" });

    const ok = await db.setBusinessWa(Number(req.params.id), raw || null);
    if (!ok) return res.status(404).json({ success: false, message: "Bisnis tidak ditemukan" });
    res.json({ success: true, message: raw ? "Nomor WA disimpan" : "Nomor WA dihapus" });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server Error" });
  }
});

app.get("/api/admin/stats", requireAdmin, async (req, res) => {
  try {
    const stats = await db.getStats();
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: "Server Error" });
  }
});

const isEntryScript =
  !process.env.VERCEL &&
  (require.main === module || (require.main && path.basename(require.main.filename) === "app.js"));

if (isEntryScript) {
  app.listen(PORT, () => {
    console.log(`ReviewKita berjalan di http://localhost:${PORT}`);
    console.log(`Admin panel: http://localhost:${PORT}/admin`);
  });
}

module.exports = app;
