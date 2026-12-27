// Barevný tón stavu pro odznak (.badge-ok, -varovani, -chyba, -info, -neutral
// v public/css/components.css). Jedna mapa místo kopií barev v šablonách.

const TONY = new Map(Object.entries({
  // Faktury
  Zaplacena: 'ok', Nezaplacena: 'varovani', 'Po splatnosti': 'chyba', Storno: 'neutral',
  // Účtenky
  'Zaúčtována': 'ok', 'Nezaúčtována': 'varovani',
  // Objednávky
  'Přijata': 'info', 'Čeká na platbu': 'varovani', Zaplaceno: 'ok', 'Vyřízena': 'neutral', 'Stornována': 'chyba',
  // Úkoly
  done: 'ok', in_progress: 'info', on_hold: 'neutral', todo: 'varovani',
  // Projekty a smlouvy
  'Aktivní': 'ok', 'Pozastaveno': 'varovani', 'Dokončeno': 'ok', 'Archivováno': 'neutral', 'Ukončená': 'neutral',
  // Firmy podle ARES (src/ares.js); Neaktivní zůstává neutrální
  'Zaniklá': 'chyba',
  // Upomínky (zrusena platí i pro Zrušenou poptávku)
  ceka: 'varovani', odeslana: 'ok', zrusena: 'neutral',
  // Poptávky (src/poptavky.js)
  nova: 'varovani', domlouva_se: 'info', nabidka_odeslana: 'info', objednana: 'ok',
  prize_odeslana: 'info', poslat_zakaznikovi: 'varovani', odeslana_zakaznikovi: 'info', hotova: 'ok',
  // Pletařky (src/pletarky.js); nespolupracuje zůstává neutrální
  spolupracuje: 'ok',
  // Oslovení pletařek poptávkou (src/pletarky-rozeslani.js); zrusena viz výš
  odeslano: 'info', chyba: 'chyba', nabidla: 'varovani', odmitla: 'neutral', vybrana: 'ok', nevybrana: 'neutral',
}));

// Vydané nabídky (src/nabidky.js) mají vlastní mapu: „odeslana“ je u Upomínek
// hotová věc (ok), u nabídky čeká na zákazníka (info).
const TONY_NABIDEK = new Map(Object.entries({
  rozpracovana: 'varovani', odeslana: 'info', po_platnosti: 'varovani',
  schvalena: 'ok', odmitnuta: 'chyba', zrusena: 'neutral',
}));

// Nákupní doklady (src/nakupni-doklady.js): vydaná poptávka čeká na
// dodavatele (odeslana info), zodpovězená je vyřízená; nabídka od dodavatele
// čeká na rozhodnutí (nova varovani); objednávka zboží čeká na dodání
// (objednana info), dodaná je vyřízená.
const TONY_NAKUPU = new Map(Object.entries({
  rozpracovana: 'varovani', odeslana: 'info', zodpovezena: 'ok', zrusena: 'neutral',
  nova: 'varovani', schvalena: 'ok', odmitnuta: 'chyba',
  objednana: 'info', dodana: 'ok',
}));

/**
 * Tón odznaku. `druh` 'nabidka' bere mapu Vydaných nabídek, 'nakup' mapu
 * nákupních dokladů, jinak společnou.
 */
export function tonStavu(stav, druh) {
  if (druh === 'nabidka') return TONY_NABIDEK.get(stav) ?? 'neutral';
  if (druh === 'nakup') return TONY_NAKUPU.get(stav) ?? 'neutral';
  return TONY.get(stav) ?? 'neutral';
}

const ZDROJE = new Map(Object.entries({
  rucne: 'Ručně', gdrive: 'Google Disk', pohoda: 'POHODA', eshop: 'E-shop', sablona: 'Šablona', email: 'E-mail',
}));

/** Odkud doklad přišel. Doklad z Disku připojený k existující faktuře nese oba zdroje. */
export function zdrojDokladu(doklad) {
  const zdroj = ZDROJE.get(doklad.source) ?? doklad.source ?? '–';
  return doklad.gdrive_file_id && doklad.source !== 'gdrive' ? `${zdroj} + Disk` : zdroj;
}
