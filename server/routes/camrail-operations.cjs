'use strict';

const { HttpError, dateOnly, num, audit, rowToJson, randomUUID, query } = require('../lib.cjs');

const TABLE = 'camrail_operations';
const MODULE = 'camrail-operations';

let schemaReady = false;
async function ensureSchema() {
  if (schemaReady) return;
  try {
    await query(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS "clientId" UUID`);
    await query(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS "clientOrderId" UUID`);
    await query(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS "prixUnitaire" NUMERIC(14, 2)`);
    await query(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS montant NUMERIC(14, 2)`);
    schemaReady = true;
  } catch (err) {
    console.error('[camrail] ensureSchema failed:', err.message);
    schemaReady = true;
  }
}

function normalizeImmat(v) {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, '').toUpperCase().trim();
  return s || null;
}

function normalizeCamionNom(v) {
  if (v == null) return null;
  const s = String(v).trim().toUpperCase();
  return s || null;
}

function normalizeWagon(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s || null;
}

function optionalDate(v) {
  if (v == null || v === '') return null;
  return dateOnly(v);
}

function optionalNum(v) {
  if (v == null || v === '') return null;
  const n = num(v);
  return Number.isFinite(n) ? n : null;
}

function mapRow(row) {
  if (!row) return null;
  const j = rowToJson(row);
  j.quantite = num(j.quantite);
  if (j.atComplement != null && j.atComplement !== '') {
    j.atComplement = num(j.atComplement);
  } else {
    j.atComplement = null;
  }
  if (j.created_at && !j.createdAt) j.createdAt = j.created_at;
  return j;
}

function validatePayload(body, partial) {
  if (!partial || body.date !== undefined) {
    if (!body.date?.trim()) throw HttpError(400, 'Date requise.');
  }
  if (!partial || body.quantite !== undefined) {
    const q = num(body.quantite);
    if (!Number.isFinite(q) || q < 0) throw HttpError(400, 'Quantité invalide.');
  }
  if (!partial || body.atComplement !== undefined) {
    if (body.atComplement != null && body.atComplement !== '') {
      const c = num(body.atComplement);
      if (!Number.isFinite(c) || c < 0) {
        throw HttpError(400, 'Complément AT invalide.');
      }
    }
  }
}

const CAMRAIL_MARKER = '@@camrail:';

async function syncCamrailClientOrder(op, actor) {
  const clientOps = require('./client-ops.cjs');
  const clientId = op.clientId || null;
  const prevOrderId = op.clientOrderId || null;

  if (!clientId) {
    if (prevOrderId) {
      try { await clientOps.deleteOrder(prevOrderId, actor); } catch (_) { /* order may already be gone */ }
      await query(`UPDATE ${TABLE} SET "clientOrderId" = NULL WHERE id = $1`, [op.id]);
    }
    return;
  }

  const designation = [op.typeProduit, op.destinataire].filter(Boolean).join(' · ') || 'Camrail';
  const notesParts = [CAMRAIL_MARKER + op.id];
  if (op.referenceAtc) notesParts.push(`ATC: ${op.referenceAtc}`);
  if (op.numeroWagon) notesParts.push(`Wagon: ${op.numeroWagon}`);
  if (op.transporteur) notesParts.push(`Transporteur: ${op.transporteur}`);
  const notes = notesParts.join(' · ');
  const statut = op.dateLivraison ? 'livree'
    : op.dateChargement ? 'en_preparation'
    : 'confirmee';
  // prixUnitaire / montant optionnels : viennent du payload d'origine (participants trajet).
  const pu = op.prixUnitaire != null && num(op.prixUnitaire) > 0 ? num(op.prixUnitaire) : undefined;
  const mt = op.montant != null && num(op.montant) > 0
    ? num(op.montant)
    : pu != null && op.quantite != null && num(op.quantite) > 0
      ? Math.round(num(op.quantite) * pu * 100) / 100
      : undefined;
  const fields = {
    clientId,
    clientNom: op.destinataire || null,
    designation,
    reference: op.referenceAtc || undefined,
    destination: op.numeroWagon ? `Wagon ${op.numeroWagon}` : undefined,
    quantite: op.quantite != null ? num(op.quantite) : undefined,
    unite: 'sacs',
    prixUnitaire: pu,
    montant: mt,
    statut,
    dateCommande: op.date,
    notes,
  };

  if (prevOrderId) {
    try {
      await clientOps.updateOrder(prevOrderId, fields, actor);
      return;
    } catch (_) { /* order deleted externally, recreate */ }
  }

  const order = await clientOps.createOrder(fields, actor);
  await query(`UPDATE ${TABLE} SET "clientOrderId" = $2 WHERE id = $1`, [op.id, order.id]);
}

async function listOperations() {
  await ensureSchema();
  const { rows } = await query(
    `SELECT * FROM ${TABLE} ORDER BY date DESC, created_at DESC, id DESC`,
  );
  return rows.map(mapRow);
}

async function getOperation(id) {
  await ensureSchema();
  const { rows } = await query(`SELECT * FROM ${TABLE} WHERE id = $1`, [id]);
  return mapRow(rows[0]);
}

async function createOperation(body, actor) {
  await ensureSchema();
  validatePayload(body, false);
  const id = randomUUID();
  const q = num(body.quantite);

  await query(
    `INSERT INTO ${TABLE}
      (id, date, "camionNom", "camionImmatriculation", quantite, "typeProduit",
       "referenceAtc", "atComplement", destinataire, "dateChargement",
       "dateLivraison", "numeroWagon", commentaires, transporteur, notes, utilisateur, "tripId",
       "clientId", "prixUnitaire", montant)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [
      id,
      dateOnly(body.date),
      normalizeCamionNom(body.camionNom),
      normalizeImmat(body.camionImmatriculation),
      q,
      body.typeProduit?.trim() || null,
      body.referenceAtc?.trim() || null,
      optionalNum(body.atComplement),
      body.destinataire?.trim() || null,
      optionalDate(body.dateChargement),
      optionalDate(body.dateLivraison),
      normalizeWagon(body.numeroWagon),
      body.commentaires?.trim() || null,
      body.transporteur?.trim() || null,
      body.notes?.trim() || null,
      body.utilisateur?.trim() || actor?.login || 'Système',
      body.tripId?.trim() || null,
      body.clientId || null,
      optionalNum(body.prixUnitaire),
      optionalNum(body.montant),
    ],
  );

  const row = await getOperation(id);
  try { await audit(MODULE, 'CREATE', id, 'Opération Camrail', null, row, actor); } catch (_) {}

  if (row) {
    try { await syncCamrailClientOrder(row, actor); } catch (err) {
      console.error('[camrail] sync client order failed:', err && err.message);
    }
  }

  return await getOperation(id);
}

async function updateOperation(id, body, actor) {
  await ensureSchema();
  const prev = await getOperation(id);
  if (!prev) throw HttpError(404, 'Opération introuvable.');
  validatePayload(body, true);

  await query(
    `UPDATE ${TABLE} SET
      date = COALESCE($2, date),
      "camionNom" = COALESCE($3, "camionNom"),
      "camionImmatriculation" = COALESCE($4, "camionImmatriculation"),
      quantite = COALESCE($5, quantite),
      "typeProduit" = COALESCE($6, "typeProduit"),
      "referenceAtc" = COALESCE($7, "referenceAtc"),
      "atComplement" = COALESCE($8, "atComplement"),
      destinataire = COALESCE($9, destinataire),
      "dateChargement" = COALESCE($10, "dateChargement"),
      "dateLivraison" = COALESCE($11, "dateLivraison"),
      "numeroWagon" = COALESCE($12, "numeroWagon"),
      commentaires = COALESCE($13, commentaires),
      transporteur = COALESCE($14, transporteur),
      notes = COALESCE($15, notes),
      "tripId" = COALESCE($16, "tripId"),
      "clientId" = $17,
      "prixUnitaire" = COALESCE($18, "prixUnitaire"),
      montant = COALESCE($19, montant)
     WHERE id = $1`,
    [
      id,
      body.date !== undefined ? dateOnly(body.date) : null,
      body.camionNom !== undefined ? normalizeCamionNom(body.camionNom) : null,
      body.camionImmatriculation !== undefined
        ? normalizeImmat(body.camionImmatriculation)
        : null,
      body.quantite !== undefined ? num(body.quantite) : null,
      body.typeProduit !== undefined ? body.typeProduit?.trim() || null : null,
      body.referenceAtc !== undefined ? body.referenceAtc?.trim() || null : null,
      body.atComplement !== undefined ? optionalNum(body.atComplement) : null,
      body.destinataire !== undefined ? body.destinataire?.trim() || null : null,
      body.dateChargement !== undefined ? optionalDate(body.dateChargement) : null,
      body.dateLivraison !== undefined ? optionalDate(body.dateLivraison) : null,
      body.numeroWagon !== undefined ? normalizeWagon(body.numeroWagon) : null,
      body.commentaires !== undefined ? body.commentaires?.trim() || null : null,
      body.transporteur !== undefined ? body.transporteur?.trim() || null : null,
      body.notes !== undefined ? body.notes?.trim() || null : null,
      body.tripId !== undefined ? body.tripId?.trim() || null : null,
      body.clientId !== undefined ? body.clientId || null : prev.clientId || null,
      body.prixUnitaire !== undefined ? optionalNum(body.prixUnitaire) : null,
      body.montant !== undefined ? optionalNum(body.montant) : null,
    ],
  );

  const row = await getOperation(id);
  try { await audit(MODULE, 'UPDATE', id, 'Opération Camrail', prev, row, actor); } catch (_) {}

  if (row) {
    try { await syncCamrailClientOrder(row, actor); } catch (err) {
      console.error('[camrail] sync client order failed:', err && err.message);
    }
  }

  return await getOperation(id);
}

async function deleteOperation(id, actor) {
  await ensureSchema();
  const prev = await getOperation(id);
  if (!prev) throw HttpError(404, 'Opération introuvable.');

  if (prev.clientOrderId) {
    const clientOps = require('./client-ops.cjs');
    try { await clientOps.deleteOrder(prev.clientOrderId, actor); } catch (_) { /* ok */ }
  }

  await query(`DELETE FROM ${TABLE} WHERE id = $1`, [id]);
  try { await audit(MODULE, 'DELETE', id, 'Opération Camrail', prev, null, actor); } catch (_) {}
}

module.exports = {
  listOperations,
  getOperation,
  createOperation,
  updateOperation,
  deleteOperation,
};
