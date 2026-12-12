import bcryptjs from 'bcryptjs';
import { getDb, generateId } from '../db.js';
import { writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCESS_SECTIONS, ACCESS_KEYS, VERZE_KATALOGU, accessItem, isAllowed, loadAccessMatrix, saveUserAccess,
} from '../access.js';
import {
  osobniUcet, posledniPohyby, podkladyUzivatele, mzdyUzivatele,
  platbyUzivatele, dokumentyUzivatele, PLATBA_DRUHY, PODKLAD_STAVY, hodinyPoMesicich,
} from '../hr.js';
import { addAttachment, isArchivableMime } from '../attachments.js';
import { rezimUprav } from '../upravy.js';
import { parametr, strankovani } from '../strankovani.js';
import { bezpecnyNavrat } from '../navrat.js';
import { nactiRozsahy, ulozRozsah } from '../rozsah-eshopu.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEDIA_DIR = path.resolve(__dirname, '../../data/media');

// Hlášky detailu člena podle ?error=. Text nikdy nejde z adresy.
const CHYBY_CLENA = {
  __proto__: null,
  'duplicitni-email': 'Tento e-mail už používá jiný člen týmu.',
  castka: 'Částka musí být číslo a nesmí být záporná.',
  nazev: 'Vyplňte název dokumentu.',
  nofile: 'Vyberte soubor s fotkou.',
  notimage: 'Fotka musí být obrázek.',
};

export default async function peopleRoutes(fastify) {
  const sql = getDb();

  fastify.addHook('preHandler', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Přístup odepřen');
  });

  /**
   * Přečte formulář, který může a nemusí nést soubor. Multipart stream se
   * musí vždy dočíst do konce, jinak se požadavek zasekne – stejný důvod
   * jako v receipts.js.
   */
  async function ctiFormular(request) {
    if (!request.isMultipart()) return { fields: request.body || {}, soubor: null };
    const fields = {};
    let soubor = null;
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        const buf = await part.toBuffer();
        if (buf.length && isArchivableMime(part.mimetype)) {
          soubor = { buf, mime: part.mimetype, originalName: part.filename };
        }
      } else {
        fields[part.fieldname] = part.value;
      }
    }
    return { fields, soubor };
  }

  // Hledá primárně podle public_id; číselné id bereme jen jako fallback
  // pro staré odkazy a záložky v prohlížeči.
  async function findMember(idParam) {
    const raw = String(idParam || '');
    const [byPublic] = await sql`SELECT * FROM users WHERE public_id = ${raw}`;
    if (byPublic) return { member: byPublic, legacy: false };

    if (/^\d+$/.test(raw)) {
      const [byId] = await sql`SELECT * FROM users WHERE id = ${Number(raw)}`;
      if (byId) return { member: byId, legacy: true };
    }
    return { member: null, legacy: false };
  }

  // ── Seznam členů týmu ────────────────────────────────────────
  fastify.get('/lide/tym', async (request, reply) => {
    const q = parametr(request.query.q);
    const where = q
      ? sql`WHERE first_name ILIKE ${'%'+q+'%'} OR last_name ILIKE ${'%'+q+'%'} OR email ILIKE ${'%'+q+'%'}`
      : sql``;
    const members = await sql`SELECT * FROM users ${where} ORDER BY last_name, first_name`;

    return reply.view('pages/people/team.ejs', {
      pageTitle: 'SEIL tým', currentPath: '/lide/tym', user: request.user,
      members, q, total: members.length,
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Vytvořit člena ──────────────────────────────────────────
  fastify.post('/lide/tym/vytvorit', async (request, reply) => {
    const b = request.body || {};
    if (!b.email || !b.password || b.password.length < 8) {
      return reply.redirect('/lide/tym?error=invalid');
    }
    const hash = bcryptjs.hashSync(b.password, 10);
    try {
      await sql`
        INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
        VALUES (${b.email.trim().toLowerCase()}, ${hash},
                ${(b.first_name||'').trim()}, ${(b.last_name||'').trim()},
                ${b.is_admin === 'on' || b.is_admin === '1'})
      `;
    } catch {
      return reply.redirect('/lide/tym?error=duplicate');
    }
    return reply.redirect('/lide/tym');
  });

  // ── Přístupová matice ────────────────────────────────────────
  // Řádky = sekce a jejich záložky, sloupce = uživatelé v pořadí, v jakém
  // do systému přibyli (Aleš, Nikola, Lukáš H., Lukáš T., …).
  fastify.get('/lide/pristupy', async (request, reply) => {
    const members = await sql`SELECT * FROM users ORDER BY id`;
    const [matrix, rozsahy, podprojekty, eshopyBezPodprojektu] = await Promise.all([
      loadAccessMatrix(sql, members.map(m => m.id)),
      nactiRozsahy(sql, members.map(m => m.id)),
      // Všechny podprojekty po projektech, i pozastavené a dokončené: omezení
      // na ně platí dál a data jejich e-shopů v systému zůstávají.
      sql`
        SELECT pi.id, pi.name, pi.type, pi.status, pi.shop_id, s.name AS shop_name,
               p.id AS project_id, p.name AS project_name, p.status AS project_status
          FROM project_items pi
          JOIN projects p ON p.id = pi.project_id
          LEFT JOIN shops s ON s.id = pi.shop_id
         ORDER BY p.status = 'Archivováno', p.name, p.id, pi.name, pi.id`,
      // E-shop bez podprojektu omezený neuvidí nikdy; matice na to upozorní.
      sql`SELECT s.id, s.name FROM shops s
           WHERE NOT EXISTS (SELECT 1 FROM project_items pi WHERE pi.shop_id = s.id)
           ORDER BY s.active DESC, s.name`,
    ]);
    // Skupiny po projektech v pořadí dotazu.
    const projektyPodprojektu = [];
    for (const it of podprojekty) {
      let skupina = projektyPodprojektu.at(-1);
      if (skupina?.id !== it.project_id) {
        skupina = { id: it.project_id, name: it.project_name, status: it.project_status, items: [] };
        projektyPodprojektu.push(skupina);
      }
      skupina.items.push(it);
    }

    return reply.view('pages/people/access.ejs', {
      pageTitle: 'Přístupy', currentPath: '/lide/pristupy', user: request.user,
      members, matrix, rozsahy, projektyPodprojektu, eshopyBezPodprojektu,
      sections: ACCESS_SECTIONS, isAllowed, verzeKatalogu: VERZE_KATALOGU,
      saved: request.query.saved === '1', zastarale: request.query.error === 'zastarale',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/lide/pristupy', async (request, reply) => {
    const b = request.body || {};
    // Stránka otevřená před nasazením nové položky (nebo podpráva) ji nemá
    // a uložení by ji všem odeslaným vypnulo. Nic se neuloží, uživatel
    // stránku načte znovu (VERZE_KATALOGU, src/access.js).
    if (b.acc_verze !== VERZE_KATALOGU) {
      request.log.info({ userId: request.user?.id }, 'Přístupy: formulář se starým katalogem, neuloženo');
      return reply.redirect('/lide/pristupy?error=zastarale');
    }
    const known = new Set(ACCESS_KEYS);
    const existing = new Set((await sql`SELECT id FROM users`).map(m => m.id));

    // Ukládáme jen sloupce, které formulář opravdu poslal (skryté acc_user).
    // Kdybychom brali všechny uživatele z databáze, neúplný požadavek by
    // ostatním smazal celou matici – nezaškrtnutý checkbox se neodesílá.
    const perUser = new Map(
      [].concat(b.acc_user ?? [])
        .map(Number)
        .filter(id => existing.has(id))
        .map(id => [id, []])
    );
    if (!perUser.size) return reply.redirect('/lide/pristupy');

    for (const field of Object.keys(b)) {
      const match = /^acc__(\d+)__(.+)$/.exec(field);
      if (!match) continue;
      const userId = Number(match[1]);
      if (!perUser.has(userId) || !known.has(match[2])) continue;
      perUser.get(userId).push(match[2]);
    }

    // Podprávo bez zaškrtnuté položky se uloží jako vypnuté. Uložené by
    // jinak čekalo pod vypnutou položkou a po jejím pozdějším zaškrtnutí
    // potichu ožilo (Všechny systémy po návratu Poptávek).
    for (const [userId, keys] of perUser) {
      const zaskrtnute = new Set(keys);
      perUser.set(userId, keys.filter(k => {
        const parent = accessItem(k)?.parent;
        return !parent || zaskrtnute.has(parent.key);
      }));
    }

    // Rozsah podprojektů (migrace 079): pp__<id>__omezit a pp__<id>__p_<podprojekt>.
    // Ukládá se se stejnými sloupci jako matice; neznámý podprojekt ulozRozsah
    // zahodí, správci uloží vlajku vypnutou.
    const rozsahy = new Map([...perUser.keys()].map(id => [id, { omezeny: false, podprojekty: [] }]));
    for (const field of Object.keys(b)) {
      const match = /^pp__(\d+)__(?:(omezit)|p_([A-Za-z0-9_-]{1,64}))$/.exec(field);
      if (!match || !rozsahy.has(Number(match[1]))) continue;
      const r = rozsahy.get(Number(match[1]));
      if (match[2]) r.omezeny = true;
      else r.podprojekty.push(match[3]);
    }

    await sql.begin(async tx => {
      for (const [userId, keys] of perUser) await saveUserAccess(tx, userId, keys);
      for (const [userId, rozsah] of rozsahy) await ulozRozsah(tx, userId, rozsah);
    });

    return reply.redirect('/lide/pristupy?saved=1');
  });

  const ZALOZKY = ['detail','banka','ekonomika','podklady','mzdy','hodiny','vydaje','dokumenty','pristupy'];
  // Strážce v server.js vidí jen cestu, ne ?tab=. Bez téhle mapy by správce bez práva
  // na Mzdy četl mzdy přes záložku člena. Hodiny staví měření vedle hodin ve mzdě.
  const PRAVO_ZALOZKY = { ekonomika: 'lide.ekonomika', vydaje: 'lide.ekonomika', mzdy: 'lide.mzdy', hodiny: 'lide.mzdy', podklady: 'ucetnictvi.vydane-objednavky' };
  const smiZalozku = (user, tab) => !PRAVO_ZALOZKY[tab] || isAllowed(user, PRAVO_ZALOZKY[tab]);

  // ── Detail člena ─────────────────────────────────────────────
  fastify.get('/lide/tym/:id', async (request, reply) => {
    const { member, legacy } = await findMember(request.params.id);
    if (!member) return reply.code(404).send('Člen nenalezen');
    // Staré číselné odkazy pošleme na kanonickou adresu s public_id
    if (legacy) return reply.redirect(`/lide/tym/${member.public_id}`);

    const currentTab = ZALOZKY.includes(request.query.tab) && smiZalozku(request.user, request.query.tab) ? request.query.tab : 'detail';
    const zalozkyPovolene = ZALOZKY.filter(z => smiZalozku(request.user, z));

    const matrix = await loadAccessMatrix(sql, [member.id]);
    member.access = matrix[member.id] ?? {};
    // Rozsah podprojektů do přehledu přístupů (isAllowed čte jen vlajku z řádku
    // users). Správce omezený není, ani s vlajkou v databázi.
    member.jen_vybrane_eshopy = Boolean(member.jen_vybrane_eshopy && !member.is_admin);
    const podprojektyClena = member.jen_vybrane_eshopy
      ? await sql`
          SELECT pi.name, p.name AS project_name, s.name AS shop_name
            FROM user_podprojekty up
            JOIN project_items pi ON pi.id = up.project_item_id
            JOIN projects p ON p.id = pi.project_id
            LEFT JOIN shops s ON s.id = pi.shop_id
           WHERE up.user_id = ${member.id}
           ORDER BY p.name, pi.name`
      : [];

    // Počty do popisků záložek se musí spočítat vždy, obsah jen pro tu
    // otevřenou – načítat všech pět seznamů při každém otevření profilu
    // by bylo plýtvání.
    const [[pocty], ucet] = await Promise.all([
      sql`SELECT
            (SELECT COUNT(*)::int FROM hr_work_reports  WHERE user_id = ${member.id}) AS podklady,
            (SELECT COUNT(*)::int FROM hr_payroll_runs  WHERE user_id = ${member.id}) AS mzdy,
            (SELECT COUNT(*)::int FROM hr_payroll_items WHERE user_id = ${member.id}) AS platby,
            (SELECT COUNT(*)::int FROM hr_documents     WHERE user_id = ${member.id}) AS dokumenty,
            (SELECT COUNT(*)::int FROM time_entries      WHERE user_id = ${member.id}) AS mereni`,
      osobniUcet(sql, member.id),
    ]);

    // Tři dlouhé seznamy stránkují. Počet je z `pocty`, součty v hlavičce karty z `ucet`.
    const pocetZalozky = { podklady: pocty.podklady, mzdy: pocty.mzdy, vydaje: pocty.platby }[currentTab];
    const strany = pocetZalozky === undefined ? null : strankovani({
      cesta: `/lide/tym/${member.public_id}`, query: request.query, celkem: pocetZalozky, pevne: { tab: currentTab },
    });
    const stranka = strany && { limit: strany.naStranku, offset: strany.offset };

    const data = { pohyby: [], podklady: [], mzdy: [], platby: [], dokumenty: [], mesice: [] };
    if (currentTab === 'ekonomika') data.pohyby    = await posledniPohyby(sql, member.id);
    if (currentTab === 'podklady')  data.podklady  = await podkladyUzivatele(sql, member.id, stranka);
    if (currentTab === 'mzdy')      data.mzdy      = await mzdyUzivatele(sql, member.id, stranka);
    if (currentTab === 'vydaje')    data.platby    = await platbyUzivatele(sql, member.id, stranka);
    if (currentTab === 'dokumenty') data.dokumenty = await dokumentyUzivatele(sql, member.id);
    if (currentTab === 'hodiny')    data.mesice    = await hodinyPoMesicich(sql, member.id);

    return reply.view('pages/people/member-detail.ejs', {
      pageTitle: (`${member.first_name} ${member.last_name}`.trim() || member.email),
      currentPath: '/lide/tym', user: request.user, member,
      sections: ACCESS_SECTIONS, isAllowed,
      currentTab, pocty, ucet, strany, ...data, podprojektyClena,
      maData: pocty.podklady + pocty.mzdy + pocty.platby > 0,
      zalozkyPovolene,
      PLATBA_DRUHY, PODKLAD_STAVY,
      saved: request.query.saved === '1',
      error: CHYBY_CLENA[request.query.error] || null,
      rezimUprav: rezimUprav(request.query),
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Uložit detail člena ──────────────────────────────────────
  // Každá záložka zapisuje jen své sloupce. Skrytá pole druhé záložky by nesla
  // stav z načtení stránky: uložení účtu ze starší stránky by vrátilo práva
  // správce nebo aktivovalo účet, který mezitím někdo vypnul.
  fastify.post('/lide/tym/:id', async (request, reply) => {
    const { member } = await findMember(request.params.id);
    if (!member) return reply.code(404).send('Člen nenalezen');
    const b = request.body || {};
    if (b.tab === 'banka') {
      await sql`
        UPDATE users SET
          bank_account = ${(b.bank_account||'').trim()},
          bank_name    = ${(b.bank_name||'').trim()},
          iban         = ${(b.iban||'').trim()},
          updated_at   = NOW()
        WHERE id = ${member.id}
      `;
    } else {
      try {
        await sql`
          UPDATE users SET
            email        = ${(b.email||'').trim().toLowerCase()},
            first_name   = ${(b.first_name||'').trim()},
            last_name    = ${(b.last_name||'').trim()},
            title        = ${(b.title||'').trim()},
            phone        = ${(b.phone||'').trim()},
            position     = ${(b.position||'').trim()},
            bio          = ${(b.bio||'').trim()},
            address      = ${(b.address||'').trim()},
            city         = ${(b.city||'').trim()},
            zip          = ${(b.zip||'').trim()},
            country      = ${(b.country||'').trim()},
            is_admin     = ${b.is_admin === 'on' || b.is_admin === '1'},
            is_active    = ${b.is_active === '1' || b.is_active === 'on'},
            updated_at   = NOW()
          WHERE id = ${member.id}
        `;
      } catch (err) {
        if (err.code !== '23505') throw err; // unique_violation: e-mail je jediný unikátní sloupec
        return reply.redirect(`/lide/tym/${member.public_id}?tab=detail&error=duplicitni-email&upravit=1`);
      }
    }
    const tab = ZALOZKY.includes(b.tab) ? b.tab : 'detail';
    return reply.redirect(`/lide/tym/${member.public_id}?tab=${tab}&saved=1`);
  });

  // ── Platby mimo mzdu ─────────────────────────────────────────
  // Vlastní routa, ne sdílený POST /lide/tym/:id – ten přepisuje všechny
  // sloupce záložky naráz a formulář odjinud by je vynuloval.
  fastify.post('/lide/tym/:id/platby/vytvorit', async (request, reply) => {
    if (!smiZalozku(request.user, 'vydaje')) return reply.code(403).send('K platbám nemáte přístup.');
    const { member } = await findMember(request.params.id);
    if (!member) return reply.code(404).send('Člen nenalezen');

    const { fields, soubor } = await ctiFormular(request);
    const castka = Number(String(fields.amount || '').replace(',', '.'));
    if (!Number.isFinite(castka) || castka < 0) {
      return reply.redirect(`/lide/tym/${member.public_id}?tab=vydaje&error=castka`);
    }

    const [platba] = await sql`
      INSERT INTO hr_payroll_items (id, user_id, kind, paid_on, amount, description, created_by)
      VALUES (${generateId()}, ${member.id},
              ${PLATBA_DRUHY.some(d => d[0] === fields.kind) ? fields.kind : 'zaloha'},
              ${fields.paid_on || new Date().toISOString().slice(0, 10)},
              ${castka}, ${(fields.description || '').trim()}, ${request.user.id})
      RETURNING id
    `;

    if (soubor) {
      await addAttachment(sql, 'payroll_item', platba.id, {
        ...soubor, category: 'doklad_o_nakupu', baseName: 'platba',
        uploadedBy: request.user.id, log: request.log,
      }).catch(err => request.log.error({ err }, 'přílohu platby se nepodařilo uložit'));
    }
    return reply.redirect(`/lide/tym/${member.public_id}?tab=vydaje&saved=1`);
  });

  fastify.post('/lide/tym/:id/platby/:platbaId/smazat', async (request, reply) => {
    if (!smiZalozku(request.user, 'vydaje')) return reply.code(403).send('K platbám nemáte přístup.');
    const { member } = await findMember(request.params.id);
    if (!member) return reply.code(404).send('Člen nenalezen');
    // user_id v podmínce, aby nešlo smazat cizí platbu podvrženým ID
    await sql`DELETE FROM hr_payroll_items
               WHERE id = ${request.params.platbaId} AND user_id = ${member.id}`;
    const navrat = bezpecnyNavrat(request.body?.redirect_to, `/lide/tym/${member.public_id}?tab=vydaje`);
    return reply.redirect(`${navrat}${navrat.includes('?') ? '&' : '?'}saved=1`);
  });

  // ── Osobní a smluvní dokumenty ───────────────────────────────
  fastify.post('/lide/tym/:id/dokumenty/vytvorit', async (request, reply) => {
    const { member } = await findMember(request.params.id);
    if (!member) return reply.code(404).send('Člen nenalezen');

    const { fields, soubor } = await ctiFormular(request);
    const nazev = (fields.title || '').trim();
    if (!nazev) return reply.redirect(`/lide/tym/${member.public_id}?tab=dokumenty&error=nazev`);

    const [dok] = await sql`
      INSERT INTO hr_documents (id, user_id, title, category, document_date, created_by)
      VALUES (${generateId()}, ${member.id}, ${nazev},
              ${(fields.category || '').trim()},
              ${fields.document_date || null}, ${request.user.id})
      RETURNING id
    `;

    if (soubor) {
      await addAttachment(sql, 'document', dok.id, {
        ...soubor, category: 'smluvni_dokument', baseName: 'dokument',
        uploadedBy: request.user.id, log: request.log,
      }).catch(err => request.log.error({ err }, 'přílohu dokumentu se nepodařilo uložit'));
    }
    return reply.redirect(`/lide/tym/${member.public_id}?tab=dokumenty&saved=1`);
  });

  // ── Upload fotky člena (admin) ───────────────────────────────
  fastify.post('/lide/tym/:id/foto', async (request, reply) => {
    const { member } = await findMember(request.params.id);
    if (!member) return reply.code(404).send('Člen nenalezen');
    const data = await request.file();
    if (!data) return reply.redirect(`/lide/tym/${member.public_id}?error=nofile`);

    const mime = data.mimetype || '';
    if (!mime.startsWith('image/')) return reply.redirect(`/lide/tym/${member.public_id}?error=notimage`);

    const ext = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
    const filename = `user_${member.id}${ext}`;

    if (!existsSync(MEDIA_DIR)) await mkdir(MEDIA_DIR, { recursive: true });
    const buf = await data.toBuffer();
    await writeFile(path.join(MEDIA_DIR, filename), buf);

    await sql`UPDATE users SET photo = ${filename}, updated_at = NOW() WHERE id = ${member.id}`;
    return reply.redirect(`/lide/tym/${member.public_id}?saved=1`);
  });
}
