const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const dbPath = path.join(__dirname, 'data.json');

// Struktur awal mode JSON lokal
let data = {
  businesses: [],
  cards: [],
  events: [],
  nextBusinessId: 1,
  nextCardId: 1
};

let lastMtime = 0;
let pool = null;
let initPromise = null;

function isPg() {
  return Boolean(process.env.DATABASE_URL);
}

// Tanggal lokal (WIB) dalam format YYYY-MM-DD
function dayOf(iso) {
  return new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
}

function reload() {
  if (fs.existsSync(dbPath)) {
    try {
      const stat = fs.statSync(dbPath);
      data = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      if (!data.events) data.events = [];
      lastMtime = stat.mtimeMs;
    } catch (e) {
      console.error('Gagal membaca data.json:', e.message);
    }
  }
}

function checkReload() {
  try {
    if (fs.existsSync(dbPath)) {
      const stat = fs.statSync(dbPath);
      if (stat.mtimeMs > lastMtime) {
        reload();
      }
    }
  } catch (e) {
    // Ignore error
  }
}

function save() {
  if (isPg()) return;
  fs.writeFileSync(dbPath, JSON.stringify(data, null, 2));
  try {
    lastMtime = fs.statSync(dbPath).mtimeMs;
  } catch (e) {}
}

function getPool() {
  if (!pool) {
    const url = process.env.DATABASE_URL;
    const isLocal = /localhost|127\.0\.0\.1|sslmode=disable/i.test(url);
    pool = new Pool({
      connectionString: url,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 10000
    });
  }
  return pool;
}

async function init() {
  if (!isPg()) {
    reload();
    return;
  }
  if (!initPromise) {
    initPromise = (async () => {
      const p = getPool();
      await p.query(`
        CREATE TABLE IF NOT EXISTS businesses (
          id SERIAL PRIMARY KEY,
          google_place_id TEXT NOT NULL,
          business_name TEXT NOT NULL,
          address TEXT NOT NULL DEFAULT '',
          review_url TEXT,
          wa_number TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS cards (
          id SERIAL PRIMARY KEY,
          card_code TEXT UNIQUE NOT NULL,
          activation_pin TEXT,
          activation_pin_hash TEXT,
          status TEXT NOT NULL DEFAULT 'READY',
          business_id INTEGER REFERENCES businesses(id) ON DELETE SET NULL,
          activated_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS events (
          id SERIAL PRIMARY KEY,
          card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          rating INTEGER,
          text TEXT,
          at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_events_card_id ON events(card_id);
        CREATE INDEX IF NOT EXISTS idx_cards_code ON cards(card_code);
      `);
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

module.exports = {
  isPg,
  init,
  reload,
  save,

  async getCardByCode(code) {
    await init();
    if (isPg()) {
      const { rows } = await getPool().query('SELECT * FROM cards WHERE card_code = $1 LIMIT 1', [code]);
      return rows[0] || null;
    }
    checkReload();
    return data.cards.find((c) => c.card_code === code) || null;
  },

  async getCardById(id) {
    await init();
    if (isPg()) {
      const { rows } = await getPool().query('SELECT * FROM cards WHERE id = $1 LIMIT 1', [Number(id)]);
      return rows[0] || null;
    }
    checkReload();
    return data.cards.find((c) => c.id === Number(id)) || null;
  },

  async getBusinessById(id) {
    await init();
    if (isPg()) {
      const { rows } = await getPool().query('SELECT * FROM businesses WHERE id = $1 LIMIT 1', [Number(id)]);
      return rows[0] || null;
    }
    checkReload();
    return data.businesses.find((b) => b.id === Number(id)) || null;
  },

  async addBusiness(placeId, name, address, reviewUrl = null) {
    await init();
    const isUrl = typeof placeId === 'string' && (placeId.startsWith('http://') || placeId.startsWith('https://'));
    const finalReviewUrl = reviewUrl || (isUrl ? placeId : null);

    if (isPg()) {
      const { rows } = await getPool().query(
        `INSERT INTO businesses (google_place_id, business_name, address, review_url, wa_number)
         VALUES ($1, $2, $3, $4, NULL)
         RETURNING id`,
        [placeId, name, address || '', finalReviewUrl]
      );
      return rows[0].id;
    }

    checkReload();
    const id = data.nextBusinessId++;
    data.businesses.push({
      id,
      google_place_id: placeId,
      business_name: name,
      address,
      review_url: finalReviewUrl,
      wa_number: null,
      created_at: new Date().toISOString()
    });
    save();
    return id;
  },

  async updateBusinessReviewUrl(businessId, googlePlaceId, reviewUrl) {
    await init();
    if (isPg()) {
      await getPool().query(
        'UPDATE businesses SET google_place_id = $1, review_url = $2 WHERE id = $3',
        [googlePlaceId, reviewUrl, Number(businessId)]
      );
      return;
    }
    checkReload();
    const business = data.businesses.find((b) => b.id === Number(businessId));
    if (business) {
      business.google_place_id = googlePlaceId;
      business.review_url = reviewUrl;
      save();
    }
  },

  async setBusinessWa(businessId, waNumber) {
    await init();
    if (isPg()) {
      const res = await getPool().query('UPDATE businesses SET wa_number = $1 WHERE id = $2', [waNumber, Number(businessId)]);
      return res.rowCount > 0;
    }
    checkReload();
    const business = data.businesses.find((b) => b.id === Number(businessId));
    if (!business) return false;
    business.wa_number = waNumber;
    save();
    return true;
  },

  async activateCard(cardId, businessId) {
    await init();
    if (isPg()) {
      await getPool().query(
        `UPDATE cards SET status = 'ACTIVE', business_id = $1, activated_at = NOW() WHERE id = $2`,
        [Number(businessId), Number(cardId)]
      );
      return;
    }
    checkReload();
    const card = data.cards.find((c) => c.id === Number(cardId));
    if (card) {
      card.status = 'ACTIVE';
      card.business_id = Number(businessId);
      card.activated_at = new Date().toISOString();
      save();
    }
  },

  async addCard(cardCode, pin = null) {
    await init();
    if (isPg()) {
      const res = await getPool().query(
        `INSERT INTO cards (card_code, activation_pin, status)
         VALUES ($1, $2, 'READY')
         ON CONFLICT (card_code) DO NOTHING
         RETURNING id`,
        [cardCode, pin]
      );
      return res.rowCount > 0;
    }
    checkReload();
    if (data.cards.find((c) => c.card_code === cardCode)) return false;
    const id = data.nextCardId++;
    data.cards.push({
      id,
      card_code: cardCode,
      activation_pin: pin,
      activation_pin_hash: null,
      status: 'READY',
      business_id: null,
      activated_at: null,
      created_at: new Date().toISOString()
    });
    save();
    return true;
  },

  async updateCardPin(cardCode, pinHash, plainPin = null) {
    await init();
    if (isPg()) {
      await getPool().query(
        `UPDATE cards
         SET activation_pin_hash = $1,
             activation_pin = COALESCE($2, activation_pin)
         WHERE card_code = $3`,
        [pinHash, plainPin, cardCode]
      );
      return;
    }
    checkReload();
    const card = data.cards.find((c) => c.card_code === cardCode);
    if (card) {
      card.activation_pin_hash = pinHash;
      if (plainPin) card.activation_pin = plainPin;
      save();
    }
  },

  async getAllCardsWithBusiness() {
    await init();
    if (isPg()) {
      const { rows } = await getPool().query(`
        SELECT
          c.id, c.card_code, c.activation_pin, c.activation_pin_hash,
          c.status, c.business_id, c.activated_at, c.created_at,
          b.business_name, b.address, b.wa_number
        FROM cards c
        LEFT JOIN businesses b ON b.id = c.business_id
        ORDER BY c.id DESC
      `);
      return rows;
    }
    checkReload();
    return data.cards
      .map((c) => {
        const b = c.business_id ? data.businesses.find((x) => x.id === Number(c.business_id)) : null;
        return {
          ...c,
          business_id: c.business_id || null,
          business_name: b ? b.business_name : null,
          address: b ? b.address : null,
          wa_number: b ? b.wa_number : null
        };
      })
      .reverse();
  },

  async deleteCard(cardId) {
    await init();
    if (isPg()) {
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query('SELECT * FROM cards WHERE id = $1 LIMIT 1', [Number(cardId)]);
        const card = rows[0];
        if (!card) {
          await client.query('ROLLBACK');
          return null;
        }
        await client.query('DELETE FROM cards WHERE id = $1', [card.id]);
        if (card.business_id) {
          await client.query('DELETE FROM businesses WHERE id = $1', [card.business_id]);
        }
        await client.query('COMMIT');
        return card;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    checkReload();
    const cardIndex = data.cards.findIndex((c) => c.id === Number(cardId));
    if (cardIndex > -1) {
      const card = data.cards[cardIndex];
      if (card.business_id) {
        data.businesses = data.businesses.filter((b) => b.id !== card.business_id);
      }
      data.cards.splice(cardIndex, 1);
      if (data.events) data.events = data.events.filter((e) => e.card_id !== card.id);
      save();
      return card;
    }
    return null;
  },

  async resetCard(cardId, newPin = null, newPinHash = null) {
    await init();
    if (isPg()) {
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query('SELECT * FROM cards WHERE id = $1 LIMIT 1', [Number(cardId)]);
        const card = rows[0];
        if (!card) {
          await client.query('ROLLBACK');
          return null;
        }
        const oldBizId = card.business_id;
        const updated = await client.query(
          `UPDATE cards
           SET status = 'READY',
               business_id = NULL,
               activated_at = NULL,
               activation_pin = COALESCE($2, activation_pin),
               activation_pin_hash = COALESCE($3, activation_pin_hash)
           WHERE id = $1
           RETURNING *`,
          [card.id, newPin, newPinHash]
        );
        if (oldBizId) {
          await client.query('DELETE FROM businesses WHERE id = $1', [oldBizId]);
        }
        await client.query('COMMIT');
        return updated.rows[0];
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    checkReload();
    const card = data.cards.find((c) => c.id === Number(cardId));
    if (card) {
      if (card.business_id) {
        data.businesses = data.businesses.filter((b) => b.id !== card.business_id);
      }
      card.status = 'READY';
      card.business_id = null;
      card.activated_at = null;
      if (newPin) card.activation_pin = newPin;
      if (newPinHash) card.activation_pin_hash = newPinHash;
      save();
      return card;
    }
    return null;
  },

  async addEvent(cardId, type, extra = {}) {
    await init();
    if (isPg()) {
      await getPool().query(
        'INSERT INTO events (card_id, type, rating, text, at) VALUES ($1, $2, $3, $4, NOW())',
        [Number(cardId), type, extra.rating ?? null, extra.text ?? null]
      );
      return;
    }

    checkReload();
    if (!data.events) data.events = [];
    data.events.push({ card_id: Number(cardId), type, at: new Date().toISOString(), ...extra });
    if (data.events.length > 5000) data.events = data.events.slice(-5000);
    save();
  },

  async getCardStats(cardId) {
    await init();
    const id = Number(cardId);
    const today = dayOf(new Date().toISOString());

    let evs;
    if (isPg()) {
      const { rows } = await getPool().query(
        'SELECT type, rating, text, at FROM events WHERE card_id = $1 ORDER BY at ASC, id ASC',
        [id]
      );
      evs = rows;
    } else {
      checkReload();
      evs = (data.events || []).filter((e) => e.card_id === id);
    }

    const ratings = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    evs
      .filter((e) => e.type === 'rating')
      .forEach((e) => {
        ratings[e.rating] = (ratings[e.rating] || 0) + 1;
      });
    const scans = evs.filter((e) => e.type === 'scan');
    return {
      scans_total: scans.length,
      scans_today: scans.filter((e) => dayOf(e.at) === today).length,
      ratings,
      complaints: evs.filter((e) => e.type === 'complaint').slice(-20).reverse()
    };
  },

  async getStats() {
    await init();
    if (isPg()) {
      const { rows } = await getPool().query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'READY')::int AS ready,
          COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS active
        FROM cards
      `);
      return rows[0];
    }
    checkReload();
    return {
      total: data.cards.length,
      ready: data.cards.filter((c) => c.status === 'READY').length,
      active: data.cards.filter((c) => c.status === 'ACTIVE').length
    };
  },

  // Impor data dari backup data.json ke database aktif (PG atau JSON lokal)
  async importJsonData(payload) {
    await init();
    const businesses = Array.isArray(payload.businesses) ? payload.businesses : [];
    const cards = Array.isArray(payload.cards) ? payload.cards : [];
    const events = Array.isArray(payload.events) ? payload.events : [];

    if (!isPg()) {
      checkReload();
      let addedBiz = 0;
      let addedCards = 0;
      let addedEvents = 0;
      const bizMap = new Map(businesses.map((b) => [b.id, b]));
      const bizIdMap = new Map();
      const cardIdMap = new Map();

      for (const c of cards) {
        const existing = data.cards.find((x) => x.card_code === c.card_code);
        if (existing) continue;

        let newBizId = null;
        if (c.business_id && bizMap.has(c.business_id)) {
          if (bizIdMap.has(c.business_id)) {
            newBizId = bizIdMap.get(c.business_id);
          } else {
            const b = bizMap.get(c.business_id);
            newBizId = data.nextBusinessId++;
            bizIdMap.set(b.id, newBizId);
            data.businesses.push({
              id: newBizId,
              google_place_id: b.google_place_id || '',
              business_name: b.business_name || '',
              address: b.address || '',
              review_url: b.review_url || null,
              wa_number: b.wa_number || null,
              created_at: b.created_at || new Date().toISOString()
            });
            addedBiz++;
          }
        }

        const id = data.nextCardId++;
        cardIdMap.set(c.id, id);
        data.cards.push({
          id,
          card_code: c.card_code,
          activation_pin: c.activation_pin ?? null,
          activation_pin_hash: c.activation_pin_hash ?? null,
          status: c.status || 'READY',
          business_id: newBizId,
          activated_at: c.activated_at || null,
          created_at: c.created_at || new Date().toISOString()
        });
        addedCards++;
      }

      if (!data.events) data.events = [];
      for (const ev of events) {
        const mappedCardId = cardIdMap.get(ev.card_id);
        if (!mappedCardId) continue;
        data.events.push({
          card_id: mappedCardId,
          type: ev.type,
          rating: ev.rating,
          text: ev.text,
          at: ev.at || new Date().toISOString()
        });
        addedEvents++;
      }
      save();
      return { businesses: addedBiz, cards: addedCards, events: addedEvents };
    }

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const bizMap = new Map(businesses.map((b) => [b.id, b]));
      const bizIdMap = new Map();
      const cardIdMap = new Map();
      let addedBiz = 0;
      let addedCards = 0;
      let addedEvents = 0;

      for (const c of cards) {
        const existing = await client.query('SELECT id FROM cards WHERE card_code = $1 LIMIT 1', [c.card_code]);
        if (existing.rows[0]) continue;

        let mappedBizId = null;
        if (c.business_id && bizMap.has(c.business_id)) {
          if (bizIdMap.has(c.business_id)) {
            mappedBizId = bizIdMap.get(c.business_id);
          } else {
            const b = bizMap.get(c.business_id);
            const bizRes = await client.query(
              `INSERT INTO businesses (google_place_id, business_name, address, review_url, wa_number, created_at)
               VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, NOW()))
               RETURNING id`,
              [
                b.google_place_id || '',
                b.business_name || '',
                b.address || '',
                b.review_url || null,
                b.wa_number || null,
                b.created_at || null
              ]
            );
            mappedBizId = bizRes.rows[0].id;
            bizIdMap.set(b.id, mappedBizId);
            addedBiz++;
          }
        }

        const { rows } = await client.query(
          `INSERT INTO cards (card_code, activation_pin, activation_pin_hash, status, business_id, activated_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz, COALESCE($7::timestamptz, NOW()))
           RETURNING id`,
          [
            c.card_code,
            c.activation_pin ?? null,
            c.activation_pin_hash ?? null,
            c.status || 'READY',
            mappedBizId,
            c.activated_at || null,
            c.created_at || null
          ]
        );
        cardIdMap.set(c.id, rows[0].id);
        addedCards++;
      }

      for (const ev of events) {
        const mappedCardId = cardIdMap.get(ev.card_id);
        if (!mappedCardId) continue;
        await client.query(
          `INSERT INTO events (card_id, type, rating, text, at)
           VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, NOW()))`,
          [mappedCardId, ev.type, ev.rating ?? null, ev.text ?? null, ev.at || null]
        );
        addedEvents++;
      }

      await client.query('COMMIT');
      return { businesses: addedBiz, cards: addedCards, events: addedEvents };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
};
