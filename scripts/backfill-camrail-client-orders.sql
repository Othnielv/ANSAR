-- =============================================================================
-- Script de rattrapage : lier les operations Camrail existantes aux fiches client
-- et creer les commandes client + factures FAC-CMD correspondantes.
--
-- Etape 1 : Mettre a jour clientId sur camrail_operations en matchant destinataire → third_parties.nom
-- Etape 2 : Creer les client_orders manquantes
-- Etape 3 : Creer les invoices FAC-CMD pour chaque commande
-- Etape 4 : Lier les clientOrderId sur camrail_operations
--
-- A executer dans Supabase SQL Editor.
-- =============================================================================

-- Ajouter les colonnes si elles n'existent pas encore
ALTER TABLE camrail_operations ADD COLUMN IF NOT EXISTS "clientId" UUID;
ALTER TABLE camrail_operations ADD COLUMN IF NOT EXISTS "clientOrderId" UUID;

-- =============================================================================
-- Etape 1 : Remplir clientId en matchant le nom du destinataire
-- =============================================================================
UPDATE camrail_operations co
SET "clientId" = tp.id
FROM third_parties tp
WHERE co."clientId" IS NULL
  AND co.destinataire IS NOT NULL
  AND TRIM(co.destinataire) != ''
  AND LOWER(TRIM(co.destinataire)) = LOWER(TRIM(tp.nom));

-- Verification : combien d'operations ont ete matchees ?
-- SELECT count(*) AS matched FROM camrail_operations WHERE "clientId" IS NOT NULL AND "clientOrderId" IS NULL;

-- =============================================================================
-- Etape 2 + 3 + 4 : Creer les commandes client + factures pour chaque operation matchee
-- =============================================================================
DO $$
DECLARE
  r RECORD;
  v_order_id UUID;
  v_invoice_id UUID;
  v_fac_numero TEXT;
  v_fac_count INT;
  v_year INT := EXTRACT(YEAR FROM NOW())::INT;
  v_designation TEXT;
BEGIN
  -- Compteur de factures existantes pour le numero sequentiel
  SELECT COUNT(*)::INT INTO v_fac_count
  FROM invoices
  WHERE numero LIKE 'FAC-CMD-' || v_year || '-%';

  FOR r IN
    SELECT co.id, co."clientId", co.destinataire, co.quantite, co.date,
           co."typeProduit", co."numeroWagon", co."referenceAtc"
    FROM camrail_operations co
    WHERE co."clientId" IS NOT NULL
      AND co."clientOrderId" IS NULL
    ORDER BY co.date ASC
  LOOP
    v_order_id := gen_random_uuid();
    v_invoice_id := gen_random_uuid();
    v_fac_count := v_fac_count + 1;
    v_fac_numero := 'FAC-CMD-' || v_year || '-' || LPAD(v_fac_count::TEXT, 3, '0');

    v_designation := COALESCE(r."typeProduit", '') || ' · ' || COALESCE(r.destinataire, '');
    v_designation := TRIM(BOTH ' ·' FROM v_designation);
    IF v_designation = '' THEN v_designation := 'Camrail'; END IF;

    -- Creer la commande client
    INSERT INTO client_orders (
      id, "clientId", "clientNom", designation, quantite, unite,
      statut, "dateCommande", notes, "invoiceId"
    ) VALUES (
      v_order_id,
      r."clientId",
      r.destinataire,
      v_designation,
      r.quantite,
      'sacs',
      'confirmee',
      r.date,
      '@@camrail:' || r.id,
      v_invoice_id
    );

    -- Creer la facture FAC-CMD (montant = 0 car pas de prix unitaire connu)
    -- Le montant sera mis a jour quand l'utilisateur renseignera un prix
    INSERT INTO invoices (
      id, numero, statut,
      "montantHT", "montantTTC", "montantHTApresRemise", "montantPaye",
      "dateCreation", notes,
      "clientTierId", "clientOrderId", "factureClientLibelle"
    ) VALUES (
      v_invoice_id,
      v_fac_numero,
      'en_attente',
      0, 0, 0, 0,
      r.date,
      'Commande Camrail · ' || COALESCE(r."referenceAtc", '') || ' wagon ' || COALESCE(r."numeroWagon", ''),
      r."clientId",
      v_order_id,
      v_designation
    );

    -- Lier la commande a l'operation Camrail
    UPDATE camrail_operations
    SET "clientOrderId" = v_order_id
    WHERE id = r.id;

  END LOOP;

  RAISE NOTICE 'Backfill termine : % commandes client creees.', v_fac_count;
END $$;

-- =============================================================================
-- Verification finale
-- =============================================================================
SELECT
  co.id AS camrail_op_id,
  co.destinataire,
  co."clientId",
  co."clientOrderId",
  o.designation AS order_designation,
  i.numero AS invoice_numero,
  i.statut AS invoice_statut
FROM camrail_operations co
LEFT JOIN client_orders o ON o.id = co."clientOrderId"
LEFT JOIN invoices i ON i."clientOrderId" = co."clientOrderId"
WHERE co."clientId" IS NOT NULL
ORDER BY co.date DESC
LIMIT 20;
