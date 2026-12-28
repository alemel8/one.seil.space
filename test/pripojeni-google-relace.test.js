// Připojení Google účtu za proxy: spojení je http a cookie Secure, takže se relace
// na konci požadavku sama neuloží. Kontrolní stav přihlášení musí přesto přežít
// cestu ke Googlu a zpět, a platit jen jednou. Databázi test nepotřebuje.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import session from '@fastify/session';

process.env.DATABASE_URL ??= 'postgres://nikdo@127.0.0.1:1/zadna';
process.env.GOOGLE_OAUTH_CLIENT_ID = 'klient';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'tajemstvi';
process.env.MARKETING_SECRETS_KEY = 'a'.repeat(64);
const { default: settingsRoutes } = await import('../src/routes/settings.js');

const relace = new Map();
const store = {
  get: (id, cb) => cb(null, relace.has(id) ? JSON.parse(relace.get(id)) : null),
  set: (id, s, cb) => { relace.set(id, JSON.stringify(s)); cb(null); },
  destroy: (id, cb) => { relace.delete(id); cb(null); },
};
const app = Fastify();
await app.register(cookie);
await app.register(session, {
  secret: 'x'.repeat(40), store, saveUninitialized: false,
  cookie: { secure: true, httpOnly: true, maxAge: 60_000, sameSite: 'lax' },
});
app.get('/test-prihlaseni', async (request) => {
  request.session.userId = 1;
  await request.session.save();
  return 'ok';
});
app.addHook('preHandler', async (request) => { request.user = { id: 1, is_admin: true, access: {}, can: () => true }; });
await app.register(settingsRoutes);
after(() => app.close());

const PRIPOJIT = '/nastaveni/firma/disk/google/pripojit';
const NAVRAT = '/nastaveni/firma/disk/google/navrat';

async function zacni() {
  const r = await app.inject('/test-prihlaseni');
  const cookies = { sessionId: r.cookies.find(c => c.name === 'sessionId').value };
  const p = await app.inject({ url: PRIPOJIT, cookies });
  assert.equal(p.statusCode, 302);
  const google = new URL(p.headers.location);
  assert.equal(google.host, 'accounts.google.com');
  const navrat = (state) => app.inject({ url: `${NAVRAT}?${new URLSearchParams({ state, error: 'access_denied' })}`, cookies });
  return { state: google.searchParams.get('state'), navrat };
}

test('stav přihlášení přežije cestu ke Googlu i za proxy bez https a platí jednou', async () => {
  const { state, navrat } = await zacni();
  assert.match((await navrat(state)).headers.location, /error=google-zamitnuto$/);
  assert.match((await navrat(state)).headers.location, /error=google-stav$/);
});

test('cizí stav se odmítne', async () => {
  const { state, navrat } = await zacni();
  assert.match((await navrat('0'.repeat(state.length))).headers.location, /error=google-stav$/);
});
