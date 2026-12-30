'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pickCitySuggestion, isCityCommitted, selectSupplierCity } = require('../src/supplier-city-select');
const { searchAlibabaFlights } = require('../src/operator-agent');
const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'route-form.html'), 'utf8');
let browser = null;
let unavailable = '';
test.before(async () => {
  try {
    const { chromium } = require('playwright');
    const systemPath = process.env.CHROMIUM_PATH ||
      ['/usr/bin/chromium', '/usr/bin/chromium-browser'].find(p => fs.existsSync(p));
    browser = await chromium.launch({ args: ['--no-sandbox'], ...(systemPath ? { executablePath: systemPath } : {}) });
  } catch (error) { unavailable = 'Chromium is not available: ' + String(error).split('\n')[0]; }
});
test.after(async () => { await browser?.close(); });
async function openForm(options = {}) {
  const page = await browser.newPage();
  await page.setContent(fixture.replace('<script>',
    '<script>window.fixtureOptions = ' + JSON.stringify(options) + ';'));
  const resolveInput = role => async () => {
    const scoped = page.locator('[data-test="' + role + '"] input:visible');
    assert.equal(await scoped.count(), 1, 'exactly one visible ' + role + ' input');
    return scoped;
  };
  const select = (role, city, extra = {}) => selectSupplierCity({ page, frame: page, role, city,
    resolveInput: resolveInput(role), suggestionWaitMs: 2500, ...extra });
  const values = () => page.evaluate(() => ({
    origin: document.querySelector('#international-form [data-test="origin"] input').value,
    destination: document.querySelector('#international-form [data-test="destination"] input').value,
    model: window.model, submitted: window.submitted,
    hiddenTouched: Array.from(document.querySelectorAll('#domestic-form input')).some(el => el.value)
  }));
  return { page, select, values };
}
const browserTest = (name, fn) => test(name, async t => {
  if (!browser) return t.skip(unavailable);
  await fn(t);
});
for (const [origin, destination] of [['تهران', 'استانبول'], ['استانبول', 'تهران'], ['تهران', 'شیراز'], ['شیراز', 'تهران']]) {
  browserTest('route ' + origin + ' to ' + destination + ' is committed in both fields', async () => {
    const { page, select, values } = await openForm();
    await select('destination', destination);
    await select('origin', origin);
    const v = await values();
    assert.deepEqual([v.origin, v.destination], [origin, destination]);
    assert.deepEqual(v.model, { origin, destination });
    assert.equal(v.hiddenTouched, false);
    assert.equal(v.submitted, 0);
    await page.close();
  });
}
browserTest('similar names select the exact city row', async () => {
  const { page, select, values } = await openForm({ cities: ['استانبول جدید', 'استانبول', 'شیروان', 'شیراز'] });
  await select('destination', 'استانبول');
  await select('origin', 'شیراز');
  assert.deepEqual((await values()).model, { origin: 'شیراز', destination: 'استانبول' });
  await page.close();
});
browserTest('a first choice can be replaced by another city', async () => {
  const { page, select, values } = await openForm();
  await select('destination', 'شیراز');
  await select('destination', 'استانبول');
  assert.equal((await values()).model.destination, 'استانبول');
  await page.close();
});
browserTest('a field cleared by the other field commit is detected and repaired alone', async () => {
  const { page, select, values } = await openForm({ clearOtherOnCommit: 'destination' });
  await select('destination', 'استانبول');
  await select('origin', 'تهران');
  assert.equal((await values()).destination, '');
  await select('destination', 'استانبول');
  assert.deepEqual((await values()).model, { origin: 'تهران', destination: 'استانبول' });
  await page.close();
});
browserTest('suggestions that arrive late and are rebuilt are still selected', async () => {
  const { page, select, values } = await openForm({ delay: 1200, rebuild: true });
  await select('destination', 'استانبول');
  assert.equal((await values()).model.destination, 'استانبول');
  await page.close();
});
browserTest('typed text without a matching suggestion is rejected and nothing is submitted', async () => {
  const { page, select, values } = await openForm({ cities: ['استانبول جدید', 'استانبول قدیم'] });
  let failure;
  try {
    await select('destination', 'استانبول', { attempts: 1, suggestionWaitMs: 800 });
  } catch (error) { failure = error; }
  assert.ok(failure, 'unmatched typed text must fail closed');
  assert.match(failure.message, /انتخاب واقعی شهر/);
  assert.match(failure.message, /"popupCount":1/);
  assert.match(failure.message, /"rawOptionCount":2/);
  assert.match(failure.message, /"visibleOptionCount":2/);
  assert.match(failure.message, /no-matching-suggestion/);
  const v = await values();
  assert.equal(v.model.destination, null);
  assert.equal(v.submitted, 0);
  await page.close();
});
browserTest('Alibaba portal dropdown without ARIA linkage is selected only when aligned to destination input', async () => {
  const { page, select, values } = await openForm();
  await page.evaluate(() => {
    const input = document.querySelector('#international-form [data-test="destination"] input');
    input.removeAttribute('data-dropdown-id');
    input.addEventListener('input', () => {
      const linked = document.getElementById('route-popup');
      linked.innerHTML = '';
      document.querySelectorAll('.v-dropdown.is-open').forEach(el => el.remove());
      const rect = input.getBoundingClientRect();
      const dropdown = document.createElement('div');
      dropdown.className = 'v-dropdown pretty-scroll is-open';
      Object.assign(dropdown.style, { position: 'absolute', left: rect.left + 'px',
        top: rect.bottom + 'px', width: rect.width + 'px', zIndex: '9999' });
      const card = document.createElement('div');
      card.className = 'a-card is-flat overflow-auto h-full py-1';
      const list = document.createElement('ul');
      list.className = 'a-menu pretty-scroll';
      const row = document.createElement('li');
      row.textContent = 'استانبول';
      row.addEventListener('click', () => {
        input.value = 'استانبول';
        window.model.destination = 'استانبول';
        dropdown.remove();
      });
      list.appendChild(row); card.appendChild(list); dropdown.appendChild(card);
      document.body.appendChild(dropdown);
    });
  });
  await select('destination', 'استانبول');
  const v = await values();
  assert.equal(v.destination, 'استانبول');
  assert.equal(v.model.destination, 'استانبول');
  assert.equal(v.submitted, 0);
  await page.close();
});
browserTest('a linked popup id that does not exist is distinguished from an empty suggestion list', async () => {
  const { page, select } = await openForm();
  await page.evaluate(() => {
    const input = document.querySelector('#international-form [data-test="destination"] input');
    input.setAttribute('data-dropdown-id', 'missing-live-popup');
  });
  let failure;
  try {
    await select('destination', 'استانبول', { attempts: 1, suggestionWaitMs: 400 });
  } catch (error) { failure = error; }
  assert.ok(failure);
  assert.match(failure.message, /unlinked-visible-overlay/);
  assert.match(failure.message, /"popupCount":0/);
  await page.close();
});
test('suggestion choice is exact and refuses ambiguity', () => {
  const row = (text, extra = {}) => ({ text, visible: true, hasCandidateChild: false, ...extra });
  assert.equal(pickCitySuggestion([row('ازمیر'), row('استانبول - ترکیه')], 'استانبول').choice.text, 'استانبول - ترکیه');
  assert.equal(pickCitySuggestion([row('تهران (فرودگاه مهرآباد)'), row('تهران')], 'تهران').choice.text, 'تهران');
  assert.equal(pickCitySuggestion([row('Istanbul Airport (IST)'), row('Istanbul, Turkey')], 'استانبول').choice.text, 'Istanbul, Turkey');
  assert.equal(pickCitySuggestion([row('استانبول', { visible: false })], 'استانبول').reason, 'no-suggestions');
  assert.equal(pickCitySuggestion([row('New York, USA')], 'York').reason, 'no-matching-suggestion');
});
test('typed text alone never counts as a selected city', () => {
  assert.equal(isCityCommitted({ suggestionAccepted: '', value: 'استانبول', city: 'استانبول' }), false);
  assert.equal(isCityCommitted({ suggestionAccepted: 'استانبول', value: '', city: 'استانبول' }), false);
  assert.equal(isCityCommitted({ suggestionAccepted: 'استانبول', value: 'استانبول', city: 'استانبول', field: 'destination' }, 'destination'), true);
  assert.equal(isCityCommitted({ suggestionAccepted: 'استانبول', value: 'استانبول', city: 'استانبول', invalid: true, field: 'destination' }, 'destination'), false);
  assert.equal(isCityCommitted({ suggestionAccepted: 'استانبول', value: 'استانبول', city: 'استانبول', field: 'origin' }, 'destination'), false);
  assert.equal(isCityCommitted({ suggestionAccepted: 'استانبول', value: 'استانبول', city: 'استانبول' }, 'destination'), false);
});
test('a search without a live supplier session is refused', async () => {
  await assert.rejects(searchAlibabaFlights({ routeType: 'international', origin: 'تهران', destination: 'استانبول' }),
    /نشست فعال علی‌بابا پیدا نشد/);
});

test('Alibaba all-airports city row is selected while airport rows and similar city names are rejected', () => {
  const row = text => ({ text, visible: true, hasCandidateChild: false });
  const result = pickCitySuggestion([
    row('استانبول همه فرودگاهها ترکیه'),
    row('فرودگاه استانبول ترکیه IST'),
    row('فرودگاه صابیحا گوکچن ترکیه SAW'),
    row('فرودگاه آتاتورک ترکیه ISL')
  ], 'استانبول');
  assert.equal(result.choice.text, 'استانبول همه فرودگاهها ترکیه');
  assert.equal(pickCitySuggestion([row('استانبول جدید ترکیه')], 'استانبول').reason, 'no-matching-suggestion');
  assert.equal(pickCitySuggestion([row('فرودگاه استانبول ترکیه IST')], 'استانبول').reason, 'no-matching-suggestion');
  assert.equal(isCityCommitted({ suggestionAccepted: 'استانبول همه فرودگاهها ترکیه',
    value: 'استانبول همه فرودگاهها ترکیه', city: 'استانبول', field: 'destination' }, 'destination'), true);
  assert.equal(isCityCommitted({ suggestionAccepted: 'فرودگاه استانبول IST',
    value: 'فرودگاه استانبول IST', city: 'استانبول', field: 'destination' }, 'destination'), false);
});
