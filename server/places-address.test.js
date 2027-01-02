import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createApp} from './app.js';
import {parseWinorder, importWinorder} from './winorder.js';
import {fixture} from './test-helper.js';
import {addressFromPlaceDetails} from './places-address.js';

const KEY = 'places-test-key-never-leak';
const PLACE = 'ChIJExamplePlace123';
const credentials = {username:'test', password:'a-test-password-at-least-24-characters'};
const auth = 'Basic ' + Buffer.from(credentials.username + ':' + credentials.password).toString('base64');

function sample(orderId = 'UBER-PLACE') {
  return {OrderList:{CreateDateTime:'2026-10-25T10:00:00Z', Order:{OrderID:orderId, StoreData:{StoreId:'1'},
    Customer:{DeliveryAddress:{FirstName:'A.', LastName:'Test,', Street:'Places-ID: ' + PLACE, PhoneNo:'--', AddAddress:'2. Etage'}},
    AddInfo:{PaymentType:'UberEats Onlinezahlung', Total:'36.21', Tip:'5'},
    ArticleList:{Article:[
      {Count:'1', Price:'0', Comment:'UberEats (Testfiliale) Bestellung von 11:00'},
      {Count:'2', Price:'12.90', ArticleName:'Burger', Comment:'Ohne Zwiebeln'},
    ]}}}};
}

const placeDetails = () => Response.json({
  formattedAddress:'Bleisteinstraße 3, 80999 München-Allach-Untermenzing, Deutschland',
  addressComponents:[
    {longText:'3', shortText:'3', types:['street_number']},
    {longText:'Bleisteinstraße', shortText:'Bleisteinstraße', types:['route']},
    {longText:'80999', shortText:'80999', types:['postal_code']},
    {longText:'München', shortText:'München', types:['locality']},
  ],
  location:{latitude:48.191, longitude:11.462},
});

async function send(base, body) {
  const response = await fetch(base + '/sendorder', {method:'POST', headers:{authorization:auth}, body:JSON.stringify(body)});
  return {status:response.status, body:await response.json()};
}

function captureLogs() {
  const lines = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'];
  const original = Object.fromEntries(methods.map(name => [name, console[name]]));
  for (const name of methods) console[name] = (...args) => { lines.push(args.map(String).join(' ')); original[name](...args); };
  return {
    text: () => lines.join('\n'),
    restore: () => { for (const name of methods) console[name] = original[name]; },
  };
}

test('place details fill street, house number, postal code, city and coordinates', () => {
  assert.deepEqual(addressFromPlaceDetails(placeDetailsBody()), {
    address:'Bleisteinstraße 3', postalCode:'80999', city:'München', latitude:48.191, longitude:11.462,
  });
});

function placeDetailsBody() {
  return {
    formattedAddress:'Bleisteinstraße 3, 80999 München-Allach-Untermenzing, Deutschland',
    addressComponents:[
      {longText:'3', types:['street_number']},
      {longText:'Bleisteinstraße', types:['route']},
      {longText:'80999', types:['postal_code']},
      {longText:'München', types:['locality']},
    ],
    location:{latitude:48.191, longitude:11.462},
  };
}

test('import with a Places ID is resolved after the WinOrder response', async t => {
  let calls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const logs = captureLogs();
  t.after(() => logs.restore());
  const {app, base, request, login} = await fixture(t, {
    winorder:credentials,
    placesApiKey:KEY,
    placesRetryDelayMs:0,
    placesBackfillGapMs:0,
    placesFetch:async (url, options) => {
      calls++;
      assert.match(String(url), /places\.googleapis\.com\/v1\/places\/ChIJExamplePlace123\?languageCode=de/);
      assert.equal(options.headers['X-Goog-Api-Key'], KEY);
      assert.equal(options.headers['X-Goog-FieldMask'], 'formattedAddress,addressComponents,location');
      await gate;
      return placeDetails();
    },
  });
  const started = Date.now();
  const response = await send(base, sample());
  assert.equal(response.status, 200);
  assert.equal(response.body.data.imported, 1);
  assert.ok(Date.now() - started < 1000);
  const pending = app.locals.store.read().orders.find(order => order.orderNumber === 'UBER-PLACE');
  assert.match(pending.address, /^Places-ID:/);
  release();
  await app.locals.waitForPlaces();
  const order = app.locals.store.read().orders.find(item => item.id === pending.id);
  assert.equal(order.address, 'Bleisteinstraße 3');
  assert.equal(order.postalCode, '80999');
  assert.equal(order.city, 'München');
  assert.equal(order.latitude, 48.191);
  assert.equal(order.longitude, 11.462);
  assert.equal(order.placesId, PLACE);
  assert.match(order.deliveryNotes, /2\. Etage/);
  assert.equal(order.reviewIssues.includes('Lieferadresse ergänzen'), false);
  assert.equal(calls, 1);

  const again = await send(base, sample());
  assert.equal(again.body.data.duplicates, 1);
  await app.locals.waitForPlaces();
  assert.equal(calls, 1);

  const chef = await login('alex', '1234');
  const state = await request('/api/state', undefined, chef);
  const serialized = JSON.stringify(state.body);
  assert.equal(serialized.includes(KEY), false);
  assert.equal(logs.text().includes(KEY), false);
});

test('missing Places key leaves the imported address unchanged and claimable', async t => {
  let calls = 0;
  const {app, base, request, login} = await fixture(t, {
    winorder:credentials,
    placesApiKey:'',
    placesFetch:async () => { calls++; return placeDetails(); },
  });
  assert.equal((await send(base, sample('UBER-NOKEY'))).status, 200);
  await app.locals.waitForPlaces();
  const order = app.locals.store.read().orders.find(item => item.orderNumber === 'UBER-NOKEY');
  assert.match(order.address, /^Places-ID:/);
  assert.ok(order.reviewIssues.includes('Lieferadresse ergänzen'));
  assert.equal(calls, 0);
  const driver = await login('leo', '3456');
  assert.equal((await request('/api/action', {type:'claimOrder', id:order.id}, driver)).status, 200);
  assert.equal(app.locals.store.read().orders.find(item => item.id === order.id).employeeId, 'leo');
});

test('Places failure or timeout leaves the order unchanged and claimable', async t => {
  const {app, base, request, login} = await fixture(t, {
    winorder:credentials,
    placesApiKey:KEY,
    placesTimeoutMs:40,
    placesRetryDelayMs:0,
    placesBackfillGapMs:0,
    placesFetch:async (_url, options) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 200);
        options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), {name:'AbortError'})); });
      });
      return placeDetails();
    },
  });
  assert.equal((await send(base, sample('UBER-TIMEOUT'))).status, 200);
  await app.locals.waitForPlaces();
  const order = app.locals.store.read().orders.find(item => item.orderNumber === 'UBER-TIMEOUT');
  assert.match(order.address, /^Places-ID:/);
  assert.equal(order.postalCode, '');
  assert.ok(order.reviewIssues.includes('Lieferadresse ergänzen'));
  const driver = await login('leo', '3456');
  assert.equal((await request('/api/action', {type:'claimOrder', id:order.id}, driver)).status, 200);
});

test('a manually entered address is not overwritten by a later Places lookup', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const {app, base, request, login} = await fixture(t, {
    winorder:credentials,
    placesApiKey:KEY,
    placesRetryDelayMs:0,
    placesBackfillGapMs:0,
    placesFetch:async () => { await gate; return placeDetails(); },
  });
  assert.equal((await send(base, sample('UBER-MANUAL'))).status, 200);
  const order = app.locals.store.read().orders.find(item => item.orderNumber === 'UBER-MANUAL');
  const driver = await login('leo', '3456');
  assert.equal((await request('/api/action', {type:'claimOrder', id:order.id}, driver)).status, 200);
  assert.equal((await request('/api/action', {
    type:'reviewImportedOrder', id:order.id, address:'Handstraße 8', postalCode:'80802', city:'München', amount:31.21, payment:'online',
  }, driver)).status, 200);
  release();
  await app.locals.waitForPlaces();
  const saved = app.locals.store.read().orders.find(item => item.id === order.id);
  assert.equal(saved.address, 'Handstraße 8');
  assert.equal(saved.postalCode, '80802');
  assert.equal(saved.city, 'München');
});

test('startup backfill resolves open Places-ID orders and skips delivered history', async t => {
  const dir = await mkdtemp(tmpdir() + '/jeffreyys-places-');
  t.after(async () => { await rm(dir, {recursive:true, force:true}); });
  const dataFile = dir + '/db.json';
  const first = await createApp({dataFile, demo:true, winorder:credentials, placesApiKey:''});
  const open = parseWinorder(Buffer.from(JSON.stringify(sample('UBER-OPEN'))));
  const done = parseWinorder(Buffer.from(JSON.stringify(sample('UBER-DONE'))));
  await first.locals.store.transact(state => {
    importWinorder(state, open);
    importWinorder(state, done);
    const delivered = state.orders.find(order => order.orderNumber === 'UBER-DONE');
    delivered.status = 'delivered';
    delivered.deliveredAt = new Date().toISOString();
  });
  await first.locals.close();

  let calls = 0;
  const second = await createApp({
    dataFile, demo:true, winorder:credentials, placesApiKey:KEY, placesRetryDelayMs:0, placesBackfillGapMs:0,
    placesFetch:async () => { calls++; return placeDetails(); },
  });
  await second.locals.waitForPlaces();
  const orders = second.locals.store.read().orders;
  const resolved = orders.find(order => order.orderNumber === 'UBER-OPEN');
  const historical = orders.find(order => order.orderNumber === 'UBER-DONE');
  assert.equal(resolved.address, 'Bleisteinstraße 3');
  assert.equal(resolved.placesId, PLACE);
  assert.match(historical.address, /^Places-ID:/);
  assert.equal(calls, 1);

  await second.locals.close();
  const third = await createApp({
    dataFile, demo:true, winorder:credentials, placesApiKey:KEY, placesRetryDelayMs:0, placesBackfillGapMs:0,
    placesFetch:async () => { calls++; return placeDetails(); },
  });
  await third.locals.waitForPlaces();
  assert.equal(calls, 1);
  assert.equal(third.locals.store.read().orders.find(order => order.orderNumber === 'UBER-OPEN').address, 'Bleisteinstraße 3');
  await third.locals.close();
});

test('one Places lookup is reused for the same place ID', async t => {
  let calls = 0;
  const {app, base} = await fixture(t, {
    winorder:credentials,
    placesApiKey:KEY,
    placesRetryDelayMs:0,
    placesBackfillGapMs:0,
    placesFetch:async () => { calls++; return placeDetails(); },
  });
  assert.equal((await send(base, sample('UBER-CACHE-1'))).status, 200);
  await app.locals.waitForPlaces();
  assert.equal((await send(base, sample('UBER-CACHE-2'))).status, 200);
  await app.locals.waitForPlaces();
  assert.equal(calls, 1);
  assert.equal(app.locals.store.read().orders.find(order => order.orderNumber === 'UBER-CACHE-2').address, 'Bleisteinstraße 3');
});
