-- ============================================================
-- one.seil.space – přijaté faktury k firmám v CRM
-- ============================================================
-- Rozhodnutí majitele 13. 12. 2026: k firmě v CRM patří všechny její
-- faktury, i přijaté. Párování (src/parovani-faktur.js) dosud bralo jen
-- vydané, přijatá faktura dostala firmu jen při importu z POHODY, a to jen
-- když firma už existovala. Od teď páruje sparujFaktury i přijaté a nová
-- přijatá faktura dostane firmu při vzniku (src/dodavatel-faktury.js).
--
-- Tady se jednou přiřadí dosavadní přijaté faktury bez firmy, stejnými
-- pravidly jako sparujFaktury: podle IČO dodavatele (ico_klic, migrace 045),
-- kde IČO chybí, podle DIČ; firma se stejným IČO (DIČ) víckrát = nic.
-- Faktura, která firmu má, se nemění. Opakované spuštění nic nezmění.

SET LOCAL lock_timeout = '2s';

-- Podle IČO dodavatele.
UPDATE accounting_invoices i SET crm_company_id = c.id
  FROM crm_companies c
 WHERE i.type = 'received'
   AND i.crm_company_id IS NULL
   AND ico_klic(c.ico) IS NOT NULL
   AND ico_klic(i.supplier_ico) = ico_klic(c.ico)
   AND NOT EXISTS (
     SELECT 1 FROM crm_companies d WHERE d.id <> c.id AND ico_klic(d.ico) = ico_klic(c.ico)
   );

-- Podle DIČ, jen když IČO chybí aspoň na jedné straně (zahraniční dodavatel).
UPDATE accounting_invoices i SET crm_company_id = c.id
  FROM crm_companies c
 WHERE i.type = 'received'
   AND i.crm_company_id IS NULL
   AND NULLIF(regexp_replace(upper(regexp_replace(COALESCE(c.dic, ''), '[^0-9A-Za-z]', '', 'g')), '^CZ', ''), '') IS NOT NULL
   AND NULLIF(regexp_replace(upper(regexp_replace(COALESCE(i.supplier_dic, ''), '[^0-9A-Za-z]', '', 'g')), '^CZ', ''), '')
     = NULLIF(regexp_replace(upper(regexp_replace(COALESCE(c.dic, ''), '[^0-9A-Za-z]', '', 'g')), '^CZ', ''), '')
   AND (ico_klic(c.ico) IS NULL OR ico_klic(i.supplier_ico) IS NULL)
   AND NOT EXISTS (
     SELECT 1 FROM crm_companies e WHERE e.id <> c.id AND ico_klic(e.ico) = ico_klic(i.supplier_ico)
   )
   AND NOT EXISTS (
     SELECT 1 FROM crm_companies d
      WHERE d.id <> c.id
        AND NULLIF(regexp_replace(upper(regexp_replace(COALESCE(d.dic, ''), '[^0-9A-Za-z]', '', 'g')), '^CZ', ''), '')
          = NULLIF(regexp_replace(upper(regexp_replace(COALESCE(c.dic, ''), '[^0-9A-Za-z]', '', 'g')), '^CZ', ''), '')
   );
