// Převod záznamů z Airtable na řádky pro PostgreSQL.
//
// Čisté funkce bez databáze i bez sítě – jádro migrace se tak dá otestovat
// na skutečných odpovědích z API, aniž by se něco kamkoli zapisovalo.
//
// Pole se čtou přes ID, ne přes název (returnFieldsByFieldId=true). Kdyby se
// sloupec v Airtable přejmenoval, import to nerozbije.

export const TABULKY = {
  podklady:    'tblpvABCTR0afRzZF',
  mzdy:        'tblDAOXFI2Ae3jKBy',
  extra:       'tblj2XyBFMI4NMFtV',
  dokumenty:   'tblpmrSONl35jRNoP',
  tasks:       'tbl5q7NpcM0tz8Ru4',
  timetracker: 'tblCbIrkDvr3wCaw3',
  payroll:     'tblBeO1F5Gk7qQIOw',
  users:       'tblqyqtIGSdAqrEJD',
};

const F = {
  podklad: {
    oznaceni: 'fldsurfhjtQOdwJnc', projekty: 'fldpCbHTtztlEbaF3', lokality: 'fldjrK1Xnotnk2lIf',
    rozpisPrace: 'fldsy5PHZkNgKBiPP', vydajoveDoklady: 'fldWCeLISQa2cm13A',
    rozpisText: 'flddqC7b7reh4eiK7', castka: 'fldwkXqoaDEhcNGRN',
    faktura: 'fldOsfb4NsbqbvqoK', status: 'fldL0ZgmgXvq2fzn6', datum: 'fldHuTEdPbGJKs6QR',
  },
  mzda: {
    mesic: 'fldn4EzhwYLVLIZe9', rok: 'fldqvesYDwN3ynYv2',
    paska: 'fldOeVt58SxjTEgky', rozpis: 'fldHfFNNyhodUKzHu',
    nakladyFirmy: 'fldtN3ELHIW04YSXx', hruba: 'fldXl8F5pyddnO2kc',
    socialni: 'fld0aNTM8i5WK2FYU', zdravotni: 'fldw3XK3322IyV6qW',
    insolvence: 'fldM6wkPJrX3XzFm2', exekuce: 'fldfVc3MzY5wGxxJr',
    fu: 'fldHPfgoAEyg7tUnx', kooperativa: 'fldGNcaeCeeMOlLtn',
    cista: 'fldIqeQmZaGzDJIM4', uhrazeno: 'fld0j33q7oymWKHnt',
    vyplaceno: 'fld7UjWNKcDwuBl3c', vytvoreno: 'fld6SkA4OO8PK7WC0',
  },
  extra:    { datum: 'fldz9xhiT1oSKQziC', poznamka: 'fldD5wjw6j1UZMydY', castka: 'fldC5KInyTYPwxjJx' },
  dokument: { nazev: 'fldO8GUdkzmHa0hQC', kategorie: 'flddo83yR5pdchLrL',
              soubor: 'fldDg1GJp4RoAogYw', status: 'fldt89b01ZIFehy5n', datum: 'fldjY99OReDMZ1UbH' },
  task: {
    kod: 'fldR5wi6LCr0GrA08', seq: 'fldg698HzUfKJ8N0d', klient: 'fldAsEDt9NTPElLjY',
    typ: 'fldy9D5bt5DKfVT4l', status: 'fldEcrVbiUhRQc5nl', priorita: 'fldBwmn89GQ03mn72',
    souhrn: 'fldJCoZsUN50dhtD0', popis: 'fldQ2RpXogoOrLopC',
    nadrazeny: 'fldadlNNK82GmLpGT', start: 'fldEBOXolHzl5vQ5k', termin: 'fldpUbAPNtLi9Dghs',
    dokonceno: 'fld5oIlnLLelYn3pG', priloha: 'fldVAsHTqMYDEkItv',
    autor: 'fldj1riYHg9GvzFko', resitel: 'fldkbUsazPvqkDR4r',
  },
  cas: { ukol: 'fld5ONJqegpDX9O2w', typ: 'fldmMRhykwyUIFz86',
         start: 'fldXfOBDCr9KhYyKD', konec: 'fldtvueGogE87VyN8', uzivatel: 'fldDS44uUNJTekXmG' },
  payroll: {
    zamestnanec: 'fldERu5xLB6eqapeg', sazba: 'fldYY5tGdxEeLENv3',
    zacatekMesice: 'fldGoBhsBR3ors3fb', hodiny: 'fldd7enwrQ4sIPp1r',
    odmena: 'fldwR0wVBz5PfUVHp', hruba: 'fldUPt2gygHqtOrDH',
    hotovost: 'fldoMQLJTOYOgWSaz', extraBonus: 'fld9XvhXBN6VKfKFO',
    poznamka: 'fldANpFgwBzqgKvYw', prilohy: 'fld9dI2tIWj5QoH8K',
  },
  user: { email: 'fldAdVbRyUea1zvkL', jmeno: 'fldiCbHxvRtCYpgNd',
          prijmeni: 'fldbsioEBbeHYMw1X', sazba: 'fldTjE0QVVMca1pMA' },
  // Základna Dílny Vlněnky (POPTAVKY_DILNY níž)
  poptavka: {
    nazev: 'fldsdwGG3qvQBVapW', stav: 'fldQ08XkyJCPi05Tl', jmeno: 'fldKRwDcqlW3ehKtG',
    email: 'fldu0uMU4kiFbEa5d', telefon: 'fldMbRflpIKVMvBsh', druh: 'fldj7fZQiN3e2Aytr',
    velikost: 'fldJNtnbxjGU2WO8Y', prize: 'fldRlQJBmYWcGPsq5', termin: 'fldx9GLhwcH6cL20Y',
    poznamka: 'fldZXf8LXACkIYPur', predloha: 'fldCf5N029sbjCIAe', kosik: 'fldK1tn7oWm4E8HgD',
    pletarka: 'fldNAso1NkEB1UfeQ', cenaUpleteni: 'fldC1HEKDkxSqvLdA', platnostDo: 'fldgRh6oxLETvkc4M',
    poznamkaObsluhy: 'fldlVxNlibiTpfFYC', smazatPo: 'fldRVnF8EVoa3jp7c', vytvoreno: 'fldgUcyISixhgbIY9',
  },
  polozkaNabidky: {
    nazev: 'fldR6p0beZwYQrHl8', poptavka: 'fldDEXM0Nv3d5wn4Z', varianta: 'fldtQeNxBSss2u0sL',
    pocet: 'fldamibI3a4IyPrLK', cenaZaKus: 'fld3qsZtI8cZxOUJ4', poznamka: 'fldzldJSGYk7VvAJz',
    vytvoreno: 'fldJTEA05z2FdJEnL',
  },
  // Registrované pletařky: jméno čte i převzetí poptávek (zhotovitel),
  // ostatní pole import pletařek (PLETARKY_DILNY níž).
  pletarka: {
    jmeno: 'fldA5ZOJAm9ZUOu9U', email: 'fldfv2xUmFgBjCYUm', telefon: 'fldhst8FpfC5OdKwZ',
    region: 'fldRqc3SIvAeqvyiz', dovednosti: 'flde6OPWKF5Z05Pgm', kapacita: 'fldnJ2mlYYajX7bsY',
    zkusenost: 'fldalVZAuuoIUfHEZ', oSobe: 'fldPGmwmoDRAJCtZJ', ico: 'fld1i2YbTdUYHML5h',
    firmaAres: 'fldCTeofCTT4StvCm', vydejniMistoId: 'fldZhCa7qEbxaehFD', vydejniMisto: 'fld4vPdh6kr1nVIBu',
    ukazka: 'fldofWVkpz0m71jk4', souhlas: 'fldKIZvkEPGiEqHzy', stav: 'fld5cTq2I17kGPWz0',
    poznamka: 'fldTT9IKTvXEToaAf', smazatPo: 'fldWKzUe5QgirKuwt', vytvoreno: 'fldz35lsy6kH0sPzE',
  },
  varianta: { sku: 'fld4wBUWMPORM8jvj' },
};

// ── drobní pomocníci ─────────────────────────────────────────

const MESICE = ['leden','únor','březen','duben','květen','červen',
                'červenec','srpen','září','říjen','listopad','prosinec'];

/** České jméno měsíce na číslo. „Červen" a „Červenec" se liší až na osmém znaku. */
export function cisloMesice(nazev) {
  const n = String(nazev ?? '').trim().toLowerCase();
  const i = MESICE.indexOf(n);
  return i === -1 ? null : i + 1;
}

function pole(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

/** singleSelect přijde jako {id,name}, multipleSelects jako pole objektů. */
function jmenaVoleb(v) {
  return pole(v).map(x => (typeof x === 'string' ? x : x?.name)).filter(Boolean);
}

function jednaVolba(v) {
  return typeof v === 'string' ? v : v?.name ?? null;
}

function cislo(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function datum(v) {
  const s = String(v ?? '');
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

/** Přílohy záznamu v pořadí, jak jsou v Airtable. */
export function prilohy(rec, fieldId, kategorie) {
  return pole(rec.cellValuesByFieldId?.[fieldId] ?? rec.fields?.[fieldId])
    .filter(a => a && a.url)
    .map((a, i) => ({
      airtableId: a.id, url: a.url, filename: a.filename || 'priloha',
      mime: a.type || 'application/octet-stream', size: a.size || 0,
      kategorie, poradi: i,
    }));
}

const bunky = rec => rec.cellValuesByFieldId ?? rec.fields ?? {};

// ── fakturační podklady ──────────────────────────────────────

const PODKLAD_STAV = { 'Odesláno': 'odeslano', 'Zpracovává se': 'rozpracovano', 'Vyfakturováno': 'fakturovano' };

/** Číslo faktury z názvu PDF: Faktura_25240001.pdf → 25240001. */
export function cisloFakturyZNazvu(filename) {
  const m = /^faktura[_\s-]*(\d{6,12})/i.exec(String(filename ?? '').trim());
  return m ? m[1] : '';
}

export function mapujPodklad(rec) {
  const c = bunky(rec);
  const fakturaPriloha = prilohy(rec, F.podklad.faktura, 'vystavena_faktura')[0] ?? null;
  return {
    airtableId: rec.id,
    title: jednaVolba(c[F.podklad.oznaceni]) ?? String(c[F.podklad.oznaceni] ?? ''),
    reportDate: datum(c[F.podklad.datum]) ?? datum(rec.createdTime),
    breakdown: String(c[F.podklad.rozpisText] ?? ''),
    totalAmount: cislo(c[F.podklad.castka]),
    status: PODKLAD_STAV[jednaVolba(c[F.podklad.status])] ?? 'odeslano',
    // Vícehodnotové: jeden podklad pokrývá i tři zakázky ve dvou zemích.
    // Nečte se z formule „Označení" – u vícehodnotových ji nejde rozebrat zpět.
    projekty: jmenaVoleb(c[F.podklad.projekty]),
    lokality: jmenaVoleb(c[F.podklad.lokality]).map(rozdelLokalitu),
    invoiceNumber: fakturaPriloha ? cisloFakturyZNazvu(fakturaPriloha.filename) : '',
    fakturaPriloha,
    prilohy: [
      ...prilohy(rec, F.podklad.rozpisPrace, 'rozpis_prace'),
      ...prilohy(rec, F.podklad.vydajoveDoklady, 'vydajovy_doklad'),
    ],
  };
}

/** „Singapore, Singapore" → město + země. Dělí se na POSLEDNÍ čárce. */
export function rozdelLokalitu(text) {
  const s = String(text ?? '').trim();
  const i = s.lastIndexOf(',');
  return i === -1 ? { city: s, country: '' }
                  : { city: s.slice(0, i).trim(), country: s.slice(i + 1).trim() };
}

// ── mzdový rozpis ────────────────────────────────────────────

/** Kategorie přílohy z názvu souboru – balíček od účetní má stabilní názvy. */
export function kategoriePrilohyMzdy(filename) {
  const n = String(filename ?? '').toLowerCase();
  if (/\.xml$/.test(n) || /cssz|čssz|mh-\d/.test(n)) return 'epodani_cssz';
  if (/p[rř][ií]kaz|qr/.test(n))                     return 'prikaz_k_uhrade';
  if (/v[yý]platnice|v[yý]platn[ií].*p[aá]sk/.test(n)) return 'vyplatni_paska';
  return 'mzdovy_rozpis';
}

export function mapujMzdu(rec) {
  const c = bunky(rec);
  const m = cisloMesice(jednaVolba(c[F.mzda.mesic]));
  const rok = parseInt(jednaVolba(c[F.mzda.rok]) ?? '', 10);
  const period = m && rok ? `${rok}-${String(m).padStart(2, '0')}-01` : null;

  return {
    airtableId: rec.id,
    period,
    gross: cislo(c[F.mzda.hruba]),
    net: cislo(c[F.mzda.cista]),
    social: cislo(c[F.mzda.socialni]),
    health: cislo(c[F.mzda.zdravotni]),
    tax: cislo(c[F.mzda.fu]),
    insolvency: cislo(c[F.mzda.insolvence]),
    garnishment: cislo(c[F.mzda.exekuce]),
    accidentInsurance: cislo(c[F.mzda.kooperativa]),
    companyCost: cislo(c[F.mzda.nakladyFirmy]),
    // UHRAZENO je v cíli generovaný sloupec; hodnotu z Airtable si vezmeme
    // jen na kontrolu, že dopočet sedí.
    uhrazenoAirtable: cislo(c[F.mzda.uhrazeno]),
    paid: Boolean(c[F.mzda.vyplaceno]),
    paidOn: datum(c[F.mzda.vytvoreno]) ?? datum(rec.createdTime),
    prilohy: [
      ...prilohy(rec, F.mzda.paska, 'vyplatni_paska'),
      ...prilohy(rec, F.mzda.rozpis, 'mzdovy_rozpis')
        .map(p => ({ ...p, kategorie: kategoriePrilohyMzdy(p.filename) })),
    ],
  };
}

/** Kontrola, že dopočtené UHRAZENO sedí na to z Airtable. */
export function kontrolaUhrazeno(m) {
  const dopocet = m.net + m.social + m.health + m.garnishment
                + m.tax + m.insolvency + m.accidentInsurance;
  return { dopocet, sedi: Math.abs(dopocet - m.uhrazenoAirtable) < 0.01 };
}

// ── platby mimo mzdu ─────────────────────────────────────────

export function mapujExtraVydaj(rec) {
  const c = bunky(rec);
  return {
    airtableId: rec.id,
    paidOn: datum(c[F.extra.datum]) ?? datum(rec.createdTime),
    amount: cislo(c[F.extra.castka]),
    description: String(c[F.extra.poznamka] ?? '').trim(),
    // Všechno jako záloha. Zálohu od proplaceného nákladu nejde z dat
    // spolehlivě poznat (u dvanácti záznamů je poznámka prázdná) a špatné
    // zařazení by posunulo hrubý zisk o desítky tisíc. Druh se překlikne v UI.
    kind: 'zaloha',
  };
}

// ── dokumenty ────────────────────────────────────────────────

// Na pořadí záleží: „DODATEK Č.1 PRACOVNÍ SMLOUVY" obsahuje obojí, takže
// specifičtější vzor musí být první, jinak z dodatku vyjde smlouva.
const KATEGORIE_PODLE_NAZVU = [
  [/dodatek/i,                     'Dodatek smlouvy'],
  [/pracovn[ií]\s*smlouv/i,        'Pracovní smlouva'],
  [/mzdov[yý]\s*v[yý]m[eě]r/i,     'Mzdový výměr'],
  [/ozn[aá]men[ií]/i,              'Oznámení'],
  [/registrace/i,                  'Registrace'],
  [/p[rř]ihl[aá][sš]k/i,           'Přihláška'],
  [/prohl[aá][sš]en[ií]/i,         'Prohlášení'],
];

/** Kategorie z názvu – v Airtable je vyplněná jen u tří záznamů z deseti. */
export function kategorieDokumentu(nazev, zAirtable) {
  if (zAirtable) return zAirtable;
  for (const [re, kat] of KATEGORIE_PODLE_NAZVU) if (re.test(String(nazev ?? ''))) return kat;
  return '';
}

export function mapujDokument(rec) {
  const c = bunky(rec);
  const nazev = String(c[F.dokument.nazev] ?? '').trim();
  return {
    airtableId: rec.id,
    title: nazev || 'Dokument',
    category: kategorieDokumentu(nazev, jednaVolba(c[F.dokument.kategorie])),
    documentDate: datum(c[F.dokument.datum]) ?? datum(rec.createdTime),
    signed: Boolean(c[F.dokument.status]),
    prilohy: prilohy(rec, F.dokument.soubor, 'smluvni_dokument'),
  };
}

// ── úkoly a čas ──────────────────────────────────────────────

const TASK_STAV = { 'Todo': 'todo', 'In progress': 'in_progress', 'Done': 'done',
                    'Testing': 'testing', 'On hold': 'on_hold' };

function slug(text) {
  return String(text ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'ukol';
}

export function mapujUkol(rec) {
  const c = bunky(rec);
  const prio = jednaVolba(c[F.task.priorita]);
  const prioCislo = prio ? parseInt(prio, 10) : null;
  return {
    airtableId: rec.id,
    code: jednaVolba(c[F.task.kod]) ?? String(c[F.task.kod] ?? '') ?? null,
    seq: c[F.task.seq] ?? null,
    kind: slug(jednaVolba(c[F.task.typ]) ?? 'úkol'),
    status: TASK_STAV[jednaVolba(c[F.task.status])] ?? 'todo',
    priority: Number.isInteger(prioCislo) && prioCislo >= 1 && prioCislo <= 10 ? prioCislo : null,
    priorityLabel: (prio ?? '').trim(),
    summary: String(c[F.task.souhrn] ?? '').trim(),
    description: String(c[F.task.popis] ?? ''),
    startDate: datum(c[F.task.start]),
    dueDate: datum(c[F.task.termin]),
    doneAt: c[F.task.dokonceno] ?? null,
    klientAirtableId: pole(c[F.task.klient])[0]?.id ?? null,
    nadrazenyAirtableId: pole(c[F.task.nadrazeny])[0]?.id ?? null,
    autorAirtableId: pole(c[F.task.autor])[0]?.id ?? null,
    resitelAirtableId: pole(c[F.task.resitel])[0]?.id ?? null,
    prilohy: prilohy(rec, F.task.priloha, 'priloha_ukolu'),
  };
}

export function mapujMereni(rec) {
  const c = bunky(rec);
  return {
    airtableId: rec.id,
    startedAt: c[F.cas.start] ?? null,
    endedAt: c[F.cas.konec] ?? null,
    kind: jednaVolba(c[F.cas.typ]) === 'Meeting' ? 'meeting' : 'task',
    ukolAirtableId: pole(c[F.cas.ukol])[0]?.id ?? null,
    uzivatelAirtableId: pole(c[F.cas.uzivatel])[0]?.id ?? null,
  };
}

// ── Heříkova mzdová tabulka ──────────────────────────────────

/**
 * Rozdělí řádek Payroll na mzdu nebo proplacený nákup.
 * Airtable je mísil: řádky s Extra Bonusem jsou nákupy (tablet, sluchátka,
 * O2 tarif) s fakturou v příloze, zbytek jsou mzdy. Rozhoduje se podle dat,
 * ne podle seznamu názvů – nová položka by jinak propadla.
 */
export function mapujPayroll(rec) {
  const c = bunky(rec);
  const extraBonus = cislo(c[F.payroll.extraBonus]);
  const hodiny = c[F.payroll.hodiny] == null ? null : cislo(c[F.payroll.hodiny]);
  const hruba = cislo(c[F.payroll.hruba]);
  const hotovost = cislo(c[F.payroll.hotovost]);
  const period = datum(c[F.payroll.zacatekMesice]);
  const poznamka = String(c[F.payroll.poznamka] ?? '').trim();
  const lookup = c[F.payroll.sazba];
  const sazba = cislo(
    lookup?.valuesByLinkedRecordId
      ? Object.values(lookup.valuesByLinkedRecordId)[0]?.[0]
      : pole(lookup)[0]
  );

  const spolecne = {
    airtableId: rec.id, period, poznamka,
    uzivatelAirtableId: pole(c[F.payroll.zamestnanec])[0]?.id ?? null,
    prilohy: prilohy(rec, F.payroll.prilohy, 'doklad_o_nakupu'),
  };

  if (extraBonus > 0) {
    return { ...spolecne, druh: 'naklad', amount: extraBonus,
             description: poznamka || 'Proplacený náklad' };
  }
  if (hodiny || hruba || hotovost) {
    return { ...spolecne, druh: 'mzda', hours: hodiny, hourlyRate: sazba || null,
             earned: hodiny != null ? hodiny * sazba : null, gross: hruba, cashPaid: hotovost,
             prilohy: spolecne.prilohy.map(p => ({ ...p, kategorie: 'mzdovy_rozpis' })) };
  }
  return { ...spolecne, druh: 'prazdny' };
}

export function mapujUzivatele(rec) {
  const c = bunky(rec);
  return {
    airtableId: rec.id,
    email: String(c[F.user.email] ?? '').trim().toLowerCase(),
    // Jména v Airtable mají místy úvodní mezeru z formule
    jmeno: String(c[F.user.jmeno] ?? '').trim(),
    prijmeni: String(c[F.user.prijmeni] ?? '').trim(),
    hourlyRate: c[F.user.sazba] == null ? null : cislo(c[F.user.sazba]),
  };
}

// ── poptávky Dílny Vlněnky ───────────────────────────────────
//
// Základna Dílny (ne HR): tabulky Poptávky a Položky nabídky, které plnil
// formulář /upleteme-za-vas, než web začal posílat poptávky do One SEIL.
// ID podle eshop-dilnavlnenka.cz src/lib/zakazky/schema.generated.ts.
// Převzatá poptávka má stejný tvar jako nová z API e-shopu (typ Upletení,
// stejné údaje ve stejném pořadí), ať se v seznamu neliší.
// Import: src/poptavky-import.js, scripts/import-poptavky-airtable.js.

export const POPTAVKY_DILNY = Object.freeze({
  baze: 'appvGZ7FkCrmJXYvg',
  poptavky: 'tblPTJxZBuVDpm9Jd',
  polozky: 'tblg0qw3KSb4rtQyx',
  pletarky: 'tblZntmMJn6Jhc0LY',
  varianty: 'tblfht602pmjPq1g8',
});

// Popisky stavů jsou v Airtable i v One SEIL stejné (src/poptavky.js
// STAVY_POPTAVEK, test to hlídá). Map, ne objekt: „constructor“ není stav.
const STAV_POPTAVKY = new Map([
  ['Nová', 'nova'], ['Domlouvá se', 'domlouva_se'], ['Nabídka odeslaná', 'nabidka_odeslana'],
  ['Objednaná', 'objednana'], ['Příze odeslaná', 'prize_odeslana'], ['Poslat zákazníkovi', 'poslat_zakaznikovi'],
  ['Odeslaná zákazníkovi', 'odeslana_zakaznikovi'], ['Hotová', 'hotova'], ['Zrušená', 'zrusena'],
]);
export const STAVY_POPTAVEK_AIRTABLE = STAV_POPTAVKY;

// Údaje v pořadí, v jakém je posílá web Dílny (src/app/api/poptavka-upleteni/route.ts).
const UDAJE_POPTAVKY = [
  ['druh', 'Co uplést'], ['velikost', 'Velikost a míry'], ['prize', 'Příze'],
  ['kosik', 'Zboží z košíku'], ['termin', 'Termín'],
];

/** Odkaz na záznam: REST API vrací ['rec…'], konektor Airtable [{ id, name }]. */
function odkazy(v) {
  return pole(v)
    .map(x => (typeof x === 'string' ? { id: x, name: '' } : { id: String(x?.id ?? ''), name: String(x?.name ?? '').trim() }))
    .filter(x => x.id);
}

const retezec = v => (v == null ? '' : String(typeof v === 'object' ? (v.name ?? '') : v)).trim();

/**
 * Co se musí dohledat zvlášť: jména pletařek a SKU variant (REST API vrací
 * u odkazu jen ID). Pletařka z konektoru jméno nese, dohledávat ji netřeba.
 */
export function odkazyKDohledani(poptavky, polozky) {
  const pletarky = new Set();
  const varianty = new Set();
  for (const rec of poptavky) for (const o of odkazy(bunky(rec)[F.poptavka.pletarka])) if (!o.name) pletarky.add(o.id);
  for (const rec of polozky) for (const o of odkazy(bunky(rec)[F.polozkaNabidky.varianta])) varianty.add(o.id);
  return { pletarky: [...pletarky], varianty: [...varianty] };
}

/** Řádek tabulky Položky nabídky. SKU z mapy ID varianty → SKU. */
export function mapujPolozkuNabidky(rec, skuVariant = new Map()) {
  const c = bunky(rec);
  const varianta = odkazy(c[F.polozkaNabidky.varianta])[0]?.id ?? null;
  const pocet = c[F.polozkaNabidky.pocet];
  return {
    airtableId: rec.id,
    poptavka: odkazy(c[F.polozkaNabidky.poptavka])[0]?.id ?? null,
    vytvoreno: retezec(c[F.polozkaNabidky.vytvoreno] ?? rec.createdTime),
    varianta,
    sku: varianta ? retezec(skuVariant.get(varianta)) : '',
    nazev: retezec(c[F.polozkaNabidky.nazev]),
    pocet: pocet == null || pocet === '' ? null : Number(pocet),
    cenaZaKus: Math.round(cislo(c[F.polozkaNabidky.cenaZaKus])),
    poznamka: retezec(c[F.polozkaNabidky.poznamka]),
  };
}

/**
 * Poptávka z Airtable na vstup pro normalizujPoptavku() a pole, která
 * zalozPoptavku() bere jen při importu (stav, datum přijetí, lhůta…).
 *
 * polozky: záznamy Položek nabídky (stačí všechny, berou se jen ty s odkazem
 * na tuhle poptávku), pletarky: ID → jméno, skuVariant: ID → SKU.
 * Řádky nabídky: Cena za upletení jako „Upletení“ 1 ks, za ní položky podle
 * času založení. smazatPo chybí (undefined), když ho Airtable nemá: lhůtu pak
 * dopočítá zalozPoptavku() podle e-shopu, null by znamenalo „řídí se objednávkou“.
 */
export function mapujPoptavku(rec, { polozky = [], pletarky = new Map(), skuVariant = new Map() } = {}) {
  const c = bunky(rec);
  const upozorneni = [];

  const stavAirtable = retezec(c[F.poptavka.stav]);
  let stav = STAV_POPTAVKY.get(stavAirtable) ?? null;
  if (!stav) {
    if (stavAirtable) upozorneni.push(`Stav „${stavAirtable}“ One SEIL nezná, poptávka je Nová.`);
    stav = 'nova';
  }

  const pletarka = odkazy(c[F.poptavka.pletarka])[0] ?? null;
  const zhotovitel = pletarka ? (pletarka.name || retezec(pletarky.get(pletarka.id))) : '';
  if (pletarka && !zhotovitel) upozorneni.push(`Pletařka ${pletarka.id} nemá v Airtable jméno, zhotovitel zůstal prázdný.`);

  const radky = [];
  const cenaUpleteni = c[F.poptavka.cenaUpleteni];
  if (cenaUpleteni != null && cenaUpleteni !== '' && Number.isFinite(Number(cenaUpleteni))) {
    radky.push({ sku: '', nazev: 'Upletení', pocet: 1, cenaZaKus: Math.round(Number(cenaUpleteni)), poznamka: '' });
  }
  const vlastni = polozky
    .map(p => mapujPolozkuNabidky(p, skuVariant))
    .filter(p => p.poptavka === rec.id)
    .sort((a, b) => a.vytvoreno.localeCompare(b.vytvoreno) || a.airtableId.localeCompare(b.airtableId));
  for (const p of vlastni) {
    if (p.varianta && !p.sku) upozorneni.push(`Položka „${p.nazev}“: varianta ${p.varianta} nemá SKU, řádek je bez něj.`);
    radky.push({ sku: p.sku, nazev: p.nazev, pocet: p.pocet, cenaZaKus: p.cenaZaKus, poznamka: p.poznamka });
  }

  const udaje = UDAJE_POPTAVKY
    .map(([klic, popisek]) => ({ klic, popisek, hodnota: retezec(c[F.poptavka[klic]]) }))
    .filter(u => u.hodnota);

  return {
    airtableId: rec.id,
    prijatoAt: retezec(c[F.poptavka.vytvoreno] ?? rec.createdTime) || null,
    stav, stavAirtable,
    smazatPo: datum(c[F.poptavka.smazatPo]) ?? undefined,
    nabidkaPlatiDo: datum(c[F.poptavka.platnostDo]),
    zhotovitel,
    poznamkaObsluhy: retezec(c[F.poptavka.poznamkaObsluhy]),
    vstup: {
      typ: 'Upletení',
      nazev: retezec(c[F.poptavka.nazev]),
      jmeno: retezec(c[F.poptavka.jmeno]),
      email: retezec(c[F.poptavka.email]),
      telefon: retezec(c[F.poptavka.telefon]),
      zprava: retezec(c[F.poptavka.poznamka]),
      jazyk: 'cs',
      udaje,
      polozky: radky,
    },
    prilohy: prilohy(rec, F.poptavka.predloha, 'predloha'),
    upozorneni,
  };
}

// ── registrované pletařky Dílny Vlněnky ──────────────────────
//
// Tabulka Registrované pletařky v základně Dílny, kterou plnil formulář
// /pro-pletarky, než web začal posílat registrace do One SEIL. ID polí podle
// eshop-dilnavlnenka.cz src/lib/zakazky/schema.generated.ts. Volby výběrů
// jsou popisky z formuláře (DOVEDNOSTI a KAPACITY v src/content/formulare.ts,
// STAVY_PLETARKY v src/lib/zakazky/schema.ts); na kódy je převede číselník
// One SEIL (DOVEDNOSTI a KAPACITY v src/pletarky.js), který předá volající,
// ať tenhle soubor zůstane bez závislostí.
// Sloučení duplicit, kontrola a zápis: src/pletarky-import.js,
// scripts/import-pletarky-airtable.js.

export const PLETARKY_DILNY = Object.freeze({ baze: POPTAVKY_DILNY.baze, pletarky: POPTAVKY_DILNY.pletarky });

/**
 * Stavy registrace v Airtable. V One SEIL registrovaná pletařka spolupracuje
 * hned (rozhodnutí majitele 6. 12. 2026), takže Nová i Kontaktovaná jsou
 * `spolupracuje`.
 *  - overeno: obsluha s pletařkou na té adrese už je v kontaktu, e-mail se
 *    bere jako potvrzený. U Nové ho potvrdí až nastavení hesla z pozvánky.
 *  - rozhoduje: o stavu sloučených záznamů rozhoduje nejnovější záznam
 *    s takovým stavem.
 * Map, ne objekt: „constructor“ není stav.
 */
const STAV_PLETARKY = new Map([
  ['Nová',           Object.freeze({ stav: 'spolupracuje',   overeno: false, rozhoduje: false })],
  ['Kontaktovaná',   Object.freeze({ stav: 'spolupracuje',   overeno: true,  rozhoduje: false })],
  ['Spolupracuje',   Object.freeze({ stav: 'spolupracuje',   overeno: true,  rozhoduje: true })],
  ['Nespolupracuje', Object.freeze({ stav: 'nespolupracuje', overeno: false, rozhoduje: true })],
]);
export const STAVY_PLETAREK_AIRTABLE = STAV_PLETARKY;

/**
 * Popisek volby k porovnání: bez rozdílu velikosti písmen, mezer a druhu
 * pomlčky (web dřív psal „2–3 kusy“ s krátkou pomlčkou, dnes se spojovníkem).
 */
export function klicVolby(popisek) {
  return String(popisek ?? '').normalize('NFC').replace(/\p{Pd}/gu, '-')
    .replace(/\s+/g, ' ').trim().toLocaleLowerCase('cs');
}

/** Číselník [[kód, popisek], …] → mapa popisku i kódu na kód. */
function kodyVoleb(ciselnik) {
  const mapa = new Map();
  for (const [kod, popisek] of ciselnik) {
    mapa.set(klicVolby(kod), kod);
    mapa.set(klicVolby(popisek), kod);
  }
  return mapa;
}

/** Jméno a příjmení z jednoho pole: dělí se na POSLEDNÍ mezeře, bez mezery jde celé do jména. */
export function rozdelJmeno(cele) {
  const s = String(cele ?? '').replace(/\s+/g, ' ').trim();
  const i = s.lastIndexOf(' ');
  return i === -1 ? { jmeno: s, prijmeni: '' } : { jmeno: s.slice(0, i), prijmeni: s.slice(i + 1) };
}

/**
 * Proč rozdělení jména nemusí sedět, nebo null. Text je pro výpis, proto
 * bez jména samotného: hlásí prázdné jméno, jedno slovo, víc než dvě slova
 * a tečku či čárku (titul).
 */
export function sporneJmeno(cele) {
  const s = String(cele ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return 'chybí, účet zůstane bez jména';
  if (/[.,]/.test(s)) return 'obsahuje tečku nebo čárku (titul?), jméno a příjmení zkontrolujte';
  const slov = s.split(' ').length;
  if (slov === 1) return 'jedno slovo, celé jde do jména';
  if (slov > 2) return `${slov} ${slov < 5 ? 'slova' : 'slov'}, příjmení je jen poslední z nich`;
  return null;
}

const UDELEN = /udělen\s+(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(Z|[+-]\d{2}:?\d{2})?/iu;

/**
 * Čas souhlasu z textu „udělen <ISO> …“ (tak ho zapisoval web) jako ISO
 * řetězec, nebo null. Bez pásma platí UTC: pole Souhlas je v UTC.
 */
export function casSouhlasu(text) {
  const m = UDELEN.exec(String(text ?? ''));
  if (!m) return null;
  const [, den, hodinyMinuty, sekundy = '00', zlomek = '', pasmo = 'Z'] = m;
  const ms = zlomek ? `.${zlomek.slice(0, 3).padEnd(3, '0')}` : '';
  const zona = /^[+-]\d{4}$/.test(pasmo) ? `${pasmo.slice(0, 3)}:${pasmo.slice(3)}` : pasmo.toUpperCase();
  const d = new Date(`${den}T${hodinyMinuty}:${sekundy}${ms}${zona}`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Okamžik jako ISO řetězec, nebo null. */
function okamzik(v) {
  const s = retezec(v);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Záznam tabulky Registrované pletařky na hodnoty pro One SEIL.
 *
 * ciselniky: { dovednosti, kapacity } jako DOVEDNOSTI a KAPACITY
 * v src/pletarky.js ([[kód, popisek], …]). Popisky z Airtable se převedou
 * na kódy (dovednosti v pořadí číselníku). Neznámý popisek se vynechá,
 * ohlásí v `upozorneni` a pole se zapíše do `ztraty` (hodnota z Airtable,
 * která se do One SEIL nepřenese).
 *
 * Texty jsou jen oříznuté, e-mail malými písmeny. Délky a tvary (IČO,
 * telefon, výdejní místo) kontroluje až import stejnými pravidly jako
 * formulář One SEIL. Upozornění nikdy nenesou jméno, e-mail ani telefon.
 */
export function mapujPletarku(rec, { dovednosti: ciselnikDovednosti, kapacity: ciselnikKapacit } = {}) {
  if (!ciselnikDovednosti || !ciselnikKapacit) {
    throw new Error('mapujPletarku potřebuje číselníky dovedností a kapacit (src/pletarky.js)');
  }
  const c = bunky(rec);
  const upozorneni = [];
  const ztraty = new Set();

  const stavAirtable = retezec(c[F.pletarka.stav]);
  let stav = STAV_PLETARKY.get(stavAirtable);
  if (!stav) {
    upozorneni.push(stavAirtable ? `Stav „${stavAirtable}“ One SEIL nezná, bere se jako Nová.` : 'Záznam nemá stav, bere se jako Nová.');
    stav = STAV_PLETARKY.get('Nová');
  }

  const kodDovednosti = kodyVoleb(ciselnikDovednosti);
  const znameDovednosti = new Set();
  for (const popisek of jmenaVoleb(c[F.pletarka.dovednosti])) {
    const kod = kodDovednosti.get(klicVolby(popisek));
    if (kod) znameDovednosti.add(kod);
    else {
      upozorneni.push(`Dovednost „${retezec(popisek)}“ One SEIL nezná, vynechá se.`);
      ztraty.add('dovednosti');
    }
  }

  const popisekKapacity = retezec(c[F.pletarka.kapacita]);
  const kapacita = popisekKapacity ? (kodyVoleb(ciselnikKapacit).get(klicVolby(popisekKapacity)) ?? '') : '';
  if (popisekKapacity && !kapacita) {
    upozorneni.push(`Kapacitu „${popisekKapacity}“ One SEIL nezná, zůstane prázdná.`);
    ztraty.add('kapacita');
  }

  const jmenoCele = retezec(c[F.pletarka.jmeno]).replace(/\s+/g, ' ');
  const souhlasText = retezec(c[F.pletarka.souhlas]);
  return {
    airtableId: rec.id,
    vytvoreno: okamzik(c[F.pletarka.vytvoreno]) ?? okamzik(rec.createdTime),
    email: retezec(c[F.pletarka.email]).toLowerCase(),
    jmenoCele,
    ...rozdelJmeno(jmenoCele),
    telefon: retezec(c[F.pletarka.telefon]),
    stavAirtable,
    stav: stav.stav,
    overeno: stav.overeno,
    rozhodujeOStavu: stav.rozhoduje,
    dovednosti: ciselnikDovednosti.map(([kod]) => kod).filter(kod => znameDovednosti.has(kod)),
    kapacita,
    region: retezec(c[F.pletarka.region]),
    zkusenost: retezec(c[F.pletarka.zkusenost]),
    oSobe: retezec(c[F.pletarka.oSobe]),
    ico: retezec(c[F.pletarka.ico]),
    firmaAres: retezec(c[F.pletarka.firmaAres]),
    vydejniMistoId: retezec(c[F.pletarka.vydejniMistoId]),
    vydejniMisto: retezec(c[F.pletarka.vydejniMisto]),
    souhlasText,
    souhlasAt: casSouhlasu(souhlasText),
    poznamka: retezec(c[F.pletarka.poznamka]),
    smazatPo: datum(c[F.pletarka.smazatPo]),
    // recordId: ze kterého záznamu se ukázka stahuje (obnova propadlého odkazu)
    ukazky: prilohy(rec, F.pletarka.ukazka, 'ukazka').map(a => ({ ...a, recordId: rec.id })),
    upozorneni,
    ztraty: [...ztraty],
  };
}

export const POLE = F;
