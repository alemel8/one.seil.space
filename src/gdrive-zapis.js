// Zápis na Google Disk jménem Google účtu majitele složky (OAuth 2.0).
//
// Čtení Disku dál obstarává účet služby (src/gdrive.js, právo Čtenář). Nahrát do
// složky v „Můj disk“ ale účet služby neumí ani s právem Editor: nemá vlastní
// úložiště a Google soubor odmítne (storageQuotaExceeded). Proto se jednou
// v Nastavení firmy → Google Disk připojí Google účet, kterému složka patří,
// a One SEIL nahrává jeho jménem do jeho úložiště.
//
// Nastavení:
//   GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET – klient OAuth typu Webová
//     aplikace v Google Cloud projektu, kde je i účet služby. Povolená adresa
//     přesměrování je adresaNavratu(): <APP_URL>/nastaveni/firma/disk/google/navrat.
//   MARKETING_SECRETS_KEY – obnovovací token se v databázi drží zašifrovaný.
//
// Obrazovka souhlasu musí být ve stavu „V produkci“: ve stavu „Testování“ Google
// obnovovací token po 7 dnech zneplatní a nahrávání by se tiše zastavilo.
//
// Rozsah je celý Disk (scope drive). Užší drive.file by nestačil: aplikace s ním
// nevidí složky, které sama nezaložila, takže by nenašla rok ani měsíc.

import { randomBytes } from 'node:crypto';
import { zasifruj, desifruj } from './marketing/tajemstvi.js';
import { monthOfFolder } from './gdrive.js';

const AUTH_URL   = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL  = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API        = 'https://www.googleapis.com/drive/v3';
const UPLOAD     = 'https://www.googleapis.com/upload/drive/v3';
export const SCOPE_DISK = 'https://www.googleapis.com/auth/drive';
const FOLDER = 'application/vnd.google-apps.folder';

/** Jak dlouho před vypršením se přístupový token bere jako prošlý. */
const REZERVA_MS = 60_000;

const PRIPOJTE_ZNOVU = 'V Nastavení firmy → Google Disk připojte Google účet znovu.';

/**
 * Chyba zápisu. retryable = zkusit později (síť, 429, 5xx); odpojeno = přihlášení
 * Googlu neplatí a nemá smysl zkoušet další faktury; trvala = u téhle faktury
 * se to samo nespraví (chybí soubor přílohy).
 */
export class ZapisError extends Error {
  constructor(message, { status = 0, retryable = false, odpojeno = false, trvala = false, detail = '' } = {}) {
    super(message);
    this.name = 'ZapisError';
    this.status = status;
    this.retryable = retryable;
    this.odpojeno = odpojeno;
    this.trvala = trvala;
    this.detail = detail;
  }
}

// ── OAuth ─────────────────────────────────────────────────────

function klient() {
  return {
    id: String(process.env.GOOGLE_OAUTH_CLIENT_ID ?? '').trim(),
    secret: String(process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? '').trim(),
  };
}

/** Je v prostředí klient OAuth (ID i tajemství)? */
export function maKlienta() {
  const { id, secret } = klient();
  return Boolean(id && secret);
}

export function adresaNavratu() {
  const zaklad = String(process.env.APP_URL || 'https://one.seil.space').replace(/\/+$/, '');
  return `${zaklad}/nastaveni/firma/disk/google/navrat`;
}

/** Náhodný řetězec pro parametr state (ochrana návratu před podvrženým požadavkem). */
export function novyStav() {
  return randomBytes(24).toString('hex');
}

/** Adresa přihlášení Googlu. prompt=consent: jinak Google při opakovaném připojení obnovovací token nevrátí. */
export function adresaPrihlaseni(state) {
  const u = new URL(AUTH_URL);
  u.search = new URLSearchParams({
    client_id: klient().id,
    redirect_uri: adresaNavratu(),
    response_type: 'code',
    scope: `openid email ${SCOPE_DISK}`,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'false',
    state,
  }).toString();
  return u.toString();
}

function popisSite(err, timeoutMs) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return `vypršel čas (${Math.round(timeoutMs / 1000)} s)`;
  return err?.cause?.message || err?.message || 'síťová chyba';
}

async function postToken(parametry, timeoutMs = 20_000) {
  let res;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(parametry),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new ZapisError(`Google neodpověděl na přihlášení: ${popisSite(err, timeoutMs)}`, { retryable: true });
  }
  const telo = await res.json().catch(() => ({}));
  return { res, telo };
}

/** E-mail z id_tokenu. Token přišel přímo od Googlu přes TLS, podpis se proto neověřuje. */
function emailZIdTokenu(idToken) {
  try {
    const data = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
    return typeof data.email === 'string' ? data.email : '';
  } catch {
    return '';
  }
}

/** Přístupový token v paměti; klíč je zašifrovaný obnovovací token, po novém připojení se nepoužije starý. */
let pamet = { klic: '', token: '', platiDo: 0 };

export function zahodToken() {
  pamet = { klic: '', token: '', platiDo: 0 };
}

/**
 * Kód z návratu přihlášení → { tokenEnc, email }. Odmítne přihlášení bez přístupu
 * k Disku (na obrazovce souhlasu jde jednotlivé rozsahy odškrtnout) i bez
 * obnovovacího tokenu (bez něj by zápis přestal fungovat za hodinu).
 */
export async function vymenKod(code) {
  const { id, secret } = klient();
  const { res, telo } = await postToken({
    code: String(code ?? ''), client_id: id, client_secret: secret,
    redirect_uri: adresaNavratu(), grant_type: 'authorization_code',
  });
  if (!res.ok) {
    throw new ZapisError(`Google přihlášení odmítl: ${telo.error_description || telo.error || res.status}`, { status: res.status });
  }
  if (!String(telo.scope ?? '').split(' ').includes(SCOPE_DISK)) {
    throw new ZapisError('Google nepovolil přístup k Disku. Při přihlášení nechte zaškrtnutý přístup ke Google Disku.');
  }
  if (!telo.refresh_token) {
    throw new ZapisError('Google nevrátil obnovovací token. Odeberte One SEIL na myaccount.google.com/permissions a připojte účet znovu.');
  }
  const tokenEnc = zasifruj(telo.refresh_token);
  if (telo.access_token) {
    pamet = { klic: tokenEnc, token: telo.access_token, platiDo: Date.now() + (telo.expires_in || 3600) * 1000 };
  }
  return { tokenEnc, email: emailZIdTokenu(telo.id_token) };
}

/** Přístupový token z obnovovacího tokenu uloženého v company_settings. */
export async function pristupovyToken(sql) {
  const [firma] = await sql`SELECT gdrive_oauth_token_enc FROM company_settings LIMIT 1`;
  const enc = firma?.gdrive_oauth_token_enc;
  if (!enc) throw new ZapisError(`Google účet pro zápis na Disk není připojený. ${PRIPOJTE_ZNOVU}`, { odpojeno: true });
  if (pamet.klic === enc && pamet.platiDo > Date.now() + REZERVA_MS) return pamet.token;

  let refresh;
  try {
    refresh = desifruj(enc);
  } catch (err) {
    throw new ZapisError(`Uložené přihlášení Googlu nejde přečíst (${err.message}). ${PRIPOJTE_ZNOVU}`, { odpojeno: true });
  }
  const { id, secret } = klient();
  const { res, telo } = await postToken({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: 'refresh_token' });
  if (!res.ok) {
    // invalid_grant: token odvolaný, prošlý (obrazovka souhlasu v Testování), změněné heslo.
    if (telo.error === 'invalid_grant' || res.status === 401) {
      throw new ZapisError(`Přihlášení Googlu pro zápis na Disk vypršelo nebo bylo odvoláno. ${PRIPOJTE_ZNOVU}`, { status: res.status, odpojeno: true });
    }
    if (telo.error === 'invalid_client' || telo.error === 'unauthorized_client') {
      throw new ZapisError(`Google nepřijal klienta OAuth (${telo.error}). Zkontrolujte GOOGLE_OAUTH_CLIENT_ID a GOOGLE_OAUTH_CLIENT_SECRET.`, { status: res.status, odpojeno: true });
    }
    throw new ZapisError(`Google odmítl obnovit přihlášení: ${telo.error_description || telo.error || res.status}`,
      { status: res.status, retryable: res.status === 429 || res.status >= 500 });
  }
  pamet = { klic: enc, token: telo.access_token, platiDo: Date.now() + (telo.expires_in || 3600) * 1000 };
  return telo.access_token;
}

/** Odvolá přístup u Googlu. Nepovedené odvolání nevadí, token se v One SEIL stejně smaže. */
export async function odvolej(tokenEnc) {
  try {
    await fetch(REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: desifruj(tokenEnc) }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { /* odpojení platí i bez odvolání */ }
  zahodToken();
}

// ── Volání Disku ──────────────────────────────────────────────

function duvody(text) {
  return [...String(text ?? '').matchAll(/"reason"\s*:\s*"(\w+)"/g)].map(m => m[1]);
}

function zprava(text) {
  try {
    const m = JSON.parse(text)?.error?.message;
    if (typeof m === 'string') return m;
  } catch { /* není JSON */ }
  return '';
}

/** Česká hláška k chybě zápisu na Disk. */
export function popisChybyZapisu(status, text) {
  const r = duvody(text);
  const m = zprava(text);
  if (r.includes('accessNotConfigured') || r.includes('SERVICE_DISABLED') || m.includes('has not been used in project')) {
    return 'Google Drive API není v projektu klienta OAuth zapnuté. Zapněte ji v Google Cloud (APIs & Services → Library → Google Drive API).';
  }
  if (r.includes('storageQuotaExceeded')) return 'Google Disk připojeného účtu je plný, soubor se nevešel.';
  if (status === 404) return 'Google Disk složku nebo soubor nenašel (404). Zkontrolujte ID složky v Nastavení firmy a že k ní připojený účet má přístup.';
  if (status === 403 && !r.some(x => /rate|limit|quota/i.test(x))) {
    return 'Google Disk odmítl zápis (403). Připojený účet musí mít ke složce právo upravovat.';
  }
  const kratka = m.replace(/\s+/g, ' ').trim().slice(0, 200);
  return `Google Disk vrátil ${status}${kratka ? `: ${kratka}` : '.'}`;
}

/**
 * Volání Drive API s tokenem připojeného účtu. `body` je objekt (JSON) nebo Buffer
 * s `contentType`. Vrací rozparsovanou odpověď, 204 → null.
 */
async function disk(sql, url, { method = 'GET', params = {}, body, contentType, timeoutMs = 60_000 } = {}) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, String(v));
  const token = await pristupovyToken(sql);
  const json = body !== undefined && !Buffer.isBuffer(body);

  let res;
  try {
    res = await fetch(u, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': json ? 'application/json' : contentType } : {}),
      },
      body: body === undefined ? undefined : json ? JSON.stringify(body) : body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new ZapisError(`Google Disk neodpověděl: ${popisSite(err, timeoutMs)}`, { retryable: true });
  }
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 1000);
    if (res.status === 401) zahodToken();
    throw new ZapisError(popisChybyZapisu(res.status, text), {
      status: res.status, retryable: res.status === 401 || res.status === 429 || res.status >= 500, detail: text.slice(0, 500),
    });
  }
  if (res.status === 204) return null;
  return res.json().catch(() => null);
}

const SPOLECNE = { supportsAllDrives: 'true' };

async function slozkyV(sql, parentId) {
  const out = [];
  let pageToken;
  do {
    const strana = await disk(sql, `${API}/files`, {
      params: {
        q: `'${parentId}' in parents and mimeType = '${FOLDER}' and trashed = false`,
        fields: 'nextPageToken, files(id, name)',
        pageSize: '1000', orderBy: 'name', includeItemsFromAllDrives: 'true', pageToken, ...SPOLECNE,
      },
    });
    out.push(...(strana?.files || []));
    pageToken = strana?.nextPageToken;
  } while (pageToken);
  return out;
}

async function zalozSlozku(sql, parentId, name) {
  return disk(sql, `${API}/files`, {
    method: 'POST', params: { fields: 'id, name', ...SPOLECNE },
    body: { name, mimeType: FOLDER, parents: [parentId] },
  });
}

// ── Názvy složek ──────────────────────────────────────────────

const MESICE = ['Leden', 'Únor', 'Březen', 'Duben', 'Květen', 'Červen',
  'Červenec', 'Srpen', 'Září', 'Říjen', 'Listopad', 'Prosinec'];

const bezDiakritiky = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '');
const normal = (s) => bezDiakritiky(s).toLowerCase().trim();

/** Složka roku podle sourozence („2025“ → „2026“, „Rok 2025“ → „Rok 2026“), jinak jen číslo. */
export function nazevRoku(sourozenci, rok) {
  const vzor = sourozenci.find(n => /(^|\D)20\d\d(\D|$)/.test(n));
  return vzor ? vzor.replace(/20\d\d/, String(rok)) : String(rok);
}

/**
 * Složka měsíce ve stejném tvaru jako ostatní: „11. Listopad“ → „12. Prosinec“,
 * „07 - červenec“ → „08 - srpen“. Diakritiku pozná podle všech vzorů (na Disku
 * SEIL je „2. Unor“ bez háčků); bez vzoru „12. Prosinec“ jako ostatní složky SEIL.
 */
export function nazevMesice(vzory, mesic) {
  const nove = MESICE[mesic - 1];
  const sMesicem = vzory.filter(n => monthOfFolder(n));
  if (!sMesicem.length) return `${mesic}. ${bezDiakritiky(nove)}`;

  // Háčky jen tehdy, když je má aspoň jeden měsíc ve vzorech („Únor“); „Listopad“
  // nic neprozradí a SEIL má složky bez háčků.
  const slova = sMesicem.flatMap(n => String(n).match(/\p{L}+/gu) || []);
  const hacky = slova.some(s => bezDiakritiky(s) !== s && MESICE.some(m => normal(m) === normal(s)));

  // Nula na začátku jen podle vzoru, který ji má („07 - červenec“); „11. Listopad“ nic neprozradí.
  const nuly = sMesicem.some(n => /^\s*0\d/.test(n));
  const vzor = sMesicem[0];
  const puvodni = monthOfFolder(vzor);
  let nazev = vzor.replace(/^(\s*)(\d{1,2})/, (_, mezera) => mezera + (nuly ? String(mesic).padStart(2, '0') : String(mesic)));
  nazev = nazev.replace(/\p{L}+/gu, (slovo) => {
    if (normal(slovo) !== normal(MESICE[puvodni - 1])) return slovo;
    const text = hacky ? nove : bezDiakritiky(nove);
    if (slovo === slovo.toLowerCase()) return text.toLowerCase();
    if (slovo === slovo.toUpperCase() && slovo.length > 1) return text.toUpperCase();
    return text;
  });
  return nazev;
}

/**
 * ID složky <kořen>/<rok>/<měsíc>/Přijaté faktury, chybějící části založí ve tvaru
 * sousedních složek. `pamet` drží nalezené složky po dobu jednoho běhu.
 */
export async function cilovaSlozka(sql, rootId, rok, mesic, pamet = new Map()) {
  const klic = `${rok}-${mesic}`;
  if (pamet.has(klic)) return pamet.get(klic);

  const roky = await slozkyV(sql, rootId);
  const najdiRok = (r) => roky.find(f => normal(f.name).includes(String(r)));
  const rokSl = najdiRok(rok) || await zalozSlozku(sql, rootId, nazevRoku(roky.map(f => f.name), rok));

  const mesice = await slozkyV(sql, rokSl.id);
  let mesSl = mesice.find(f => monthOfFolder(f.name) === mesic);
  if (!mesSl) {
    let vzory = mesice.map(f => f.name);
    if (!vzory.some(n => monthOfFolder(n))) {
      const loni = najdiRok(rok - 1);
      if (loni) vzory = (await slozkyV(sql, loni.id)).map(f => f.name);
    }
    mesSl = await zalozSlozku(sql, rokSl.id, nazevMesice(vzory, mesic));
  }

  const podslozky = await slozkyV(sql, mesSl.id);
  let prijate = podslozky.find(f => normal(f.name).includes('prijate'));
  if (!prijate) {
    // Název podle jiného měsíce téhož roku, ať je na Disku všude stejný.
    let nazev = 'Přijaté faktury';
    for (const jiny of mesice.filter(f => f.id !== mesSl.id && monthOfFolder(f.name)).slice(0, 3)) {
      const vzor = (await slozkyV(sql, jiny.id)).find(f => normal(f.name).includes('prijate'));
      if (vzor) { nazev = vzor.name; break; }
    }
    prijate = await zalozSlozku(sql, mesSl.id, nazev);
  }

  const vysledek = { id: prijate.id, cesta: `${rokSl.name} / ${mesSl.name} / ${prijate.name}` };
  pamet.set(klic, vysledek);
  return vysledek;
}

// ── Soubory ───────────────────────────────────────────────────

/** ID pro nový soubor. Nahrání se stejným ID je opakovatelné: po výpadku nevznikne kopie. */
export async function vyhradId(sql) {
  const odpoved = await disk(sql, `${API}/files/generateIds`, { params: { count: '1', space: 'drive', type: 'files' } });
  const id = odpoved?.ids?.[0];
  if (!id) throw new ZapisError('Google Disk nevrátil ID pro nový soubor.', { retryable: true });
  return id;
}

const PRIPONY = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/heic': '.heic', 'image/gif': '.gif' };

/** „WEDOS Internet, a.s. 2026-0042.pdf“: dodavatel a číslo, bez znaků, které Disk nebo stažení rozbijí. */
export function nazevSouboru({ supplier, number }, mime) {
  const zaklad = `${String(supplier ?? '').trim()} ${String(number ?? '').trim()}`
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Faktura';
  return zaklad + (PRIPONY[mime] || '');
}

/**
 * Nahraje nový soubor s vyhrazeným ID. Když soubor s tím ID už je (předchozí pokus
 * doběhl, jen odpověď nepřišla), bere se jako nahraný.
 */
export async function nahrajNovy(sql, { id, nazev, mime, parentId, buf }) {
  const hranice = `oneseil${randomBytes(12).toString('hex')}`;
  const metadata = JSON.stringify({ id, name: nazev, mimeType: mime, parents: [parentId] });
  const body = Buffer.concat([
    Buffer.from(`--${hranice}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${hranice}\r\nContent-Type: ${mime}\r\n\r\n`),
    buf,
    Buffer.from(`\r\n--${hranice}--\r\n`),
  ]);
  try {
    return await disk(sql, `${UPLOAD}/files`, {
      method: 'POST', params: { uploadType: 'multipart', fields: 'id, name', ...SPOLECNE },
      body, contentType: `multipart/related; boundary=${hranice}`, timeoutMs: 120_000,
    });
  } catch (err) {
    const uzJe = (err.status === 409 || err.status === 400) && /already exists|duplicate/i.test(`${err.detail} ${err.message}`);
    if (!uzJe) {
      if (err.status === 400 && /not usable|fileIdNotUsable|invalid.*id/i.test(`${err.detail} ${err.message}`)) err.noveId = true;
      throw err;
    }
    const soubor = await disk(sql, `${API}/files/${id}`, { params: { fields: 'id, name, trashed', ...SPOLECNE } });
    if (soubor?.trashed) throw new ZapisError('Soubor nahraný dřív je na Disku v koši. Obnovte ho, nebo zkuste nahrání znovu.', { trvala: true });
    return soubor;
  }
}

/** Nová verze obsahu souboru, který nahrál One SEIL (vyměněná příloha). Disk drží i starší verze. */
export async function nahrajVerzi(sql, { fileId, mime, buf }) {
  return disk(sql, `${UPLOAD}/files/${fileId}`, {
    method: 'PATCH', params: { uploadType: 'media', fields: 'id', ...SPOLECNE },
    body: buf, contentType: mime, timeoutMs: 120_000,
  });
}
