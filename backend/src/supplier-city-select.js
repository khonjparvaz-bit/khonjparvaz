'use strict';

const { normalizeSupplierText, cityMatchScore } = require('./supplier-search-utils');
const OPTION_SELECTOR = '[role="option"],li,[data-value],.a-dropdown__item,.a-select-option';

function pickCitySuggestion(options, city) {
  const visible = (options || []).filter(item => item && item.visible && item.text && !item.hasCandidateChild);
  const exact = visible.filter(item => cityMatchScore(item.text, city) >= 90);
  if (exact.length === 1) return { choice: exact[0], reason: 'unique-match', visible };
  if (exact.length > 1) {
    const wanted = normalizeSupplierText(city);
    const whole = exact.filter(item => normalizeSupplierText(item.text) === wanted);
    if (whole.length === 1) return { choice: whole[0], reason: 'whole-text-match', visible };
    return { choice: null, reason: 'ambiguous-matches', visible };
  }
  return { choice: null, reason: visible.length ? 'no-matching-suggestion' : 'no-suggestions', visible };
}

function isCityCommitted({ suggestionAccepted, value, city, invalid = false, field = '' }, role) {
  return Boolean(suggestionAccepted) && !invalid && (!field || field === role) &&
    cityMatchScore(value, city) >= 90;
}

async function readPopupOptions(popup) {
  return popup.locator(OPTION_SELECTOR).evaluateAll((nodes, selector) => nodes.map((node, index) => {
    const clean = value => String(value || '').replace(/\\s+/g, ' ').trim();
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const text = clean(node.innerText || node.textContent);
    return {
      index, text,
      visible: rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden',
      hasCandidateChild: Array.from(node.querySelectorAll(selector))
        .some(child => clean(child.innerText || child.textContent) === text),
      className: typeof node.className === 'string' ? node.className.slice(0, 100) : ''
    };
  }), OPTION_SELECTOR);
}

const inputState = input => input.evaluate(el => ({
  focused: document.activeElement === el,
  field: el.closest('[data-test="origin"],[data-test="destination"]')?.getAttribute('data-test') || '',
  popupId: el.getAttribute('data-dropdown-id') || el.getAttribute('aria-controls') ||
    el.getAttribute('aria-owns') || '',
  invalid: Boolean(el.closest('.is-invalid')),
  value: el.value || ''
}));

async function selectSupplierCity({ page, frame, resolveInput, role, city, attempts = 3, suggestionWaitMs = 6000 }) {
  let diagnostics = {};
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const input = await resolveInput();
    await input.waitFor({ state: 'visible', timeout: 5000 });
    await input.fill(city, { timeout: 8000 });
    await input.click({ timeout: 4000 });
    const state = await inputState(input);
    if (!state.focused || (state.field && state.field !== role) ||
        normalizeSupplierText(state.value) !== normalizeSupplierText(city)) {
      throw new Error('فوکوس یا هویت فیلد ' + role + ' پس از ورود شهر تأیید نشد؛ جست‌وجو متوقف شد. ' +
        JSON.stringify({ role, focusState: state }));
    }

    const seen = [];
    let reason = state.popupId ? 'no-suggestions' : 'no-linked-popup';
    let accepted = '';
    let method = '';
    if (state.popupId) {
      const popup = frame.locator('[id=' + JSON.stringify(state.popupId) + ']');
      const deadline = Date.now() + suggestionWaitMs;
      while (!accepted && Date.now() < deadline) {
        const options = await readPopupOptions(popup).catch(() => []);
        const picked = pickCitySuggestion(options, city);
        reason = picked.reason;
        seen.splice(0, seen.length, ...picked.visible.slice(0, 12).map(item => item.text));
        if (picked.choice) {
          const row = popup.locator(OPTION_SELECTOR).nth(picked.choice.index);
          const liveText = await row.evaluate(node =>
            String(node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim()).catch(() => null);
          if (liveText === picked.choice.text) {
            const clicked = await row.click({ timeout: 2000 }).then(() => true, () => false);
            if (clicked) { accepted = picked.choice.text; method = 'suggestion-click'; break; }
          }
          reason = 'suggestion-changed-before-click';
        }
        await page.waitForTimeout(200);
      }
    }

    for (let step = 0; !accepted && step < 20; step++) {
      const live = await inputState(input).catch(() => ({ focused: false }));
      if (!live.focused) break;
      await input.press('ArrowDown', { timeout: 2000 }).catch(() => {});
      const activeText = await input.evaluate(el => {
        const clean = node => String(node?.innerText || node?.textContent || '').replace(/\\s+/g, ' ').trim();
        const popupId = el.getAttribute('data-dropdown-id') || el.getAttribute('aria-controls') || '';
        const activeId = el.getAttribute('aria-activedescendant') || '';
        const byId = activeId ? document.getElementById(activeId) : null;
        const popup = popupId ? document.getElementById(popupId) : null;
        return clean(byId || popup?.querySelector(
          '[aria-selected="true"],[aria-current="true"],[data-active="true"],.is-active,.active'));
      }).catch(() => '');
      if (!activeText) break;
      if (cityMatchScore(activeText, city) >= 90) {
        const pressed = await input.press('Enter', { timeout: 2500 }).then(() => true, () => false);
        if (pressed) { accepted = activeText; method = 'keyboard-enter'; }
        break;
      }
    }

    let after = { value: '', invalid: false, field: '' };
    for (let wait = 0; wait < 2; wait++) {
      await page.waitForTimeout(350);
      after = await inputState(await resolveInput()).catch(() => ({ value: '', invalid: false, field: '' }));
    }
    diagnostics = { requested: city, role, attempt, method, reason, acceptedSuggestion: accepted,
      selected: after.value, invalid: after.invalid, field: after.field, suggestions: seen };
    if (isCityCommitted({ suggestionAccepted: accepted, value: after.value, city,
      invalid: after.invalid, field: after.field }, role)) return diagnostics;

    await (await resolveInput()).fill('', { timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(300);
  }
  throw new Error('انتخاب واقعی شهر در فهرست متصل به فیلد تأیید نشد؛ جست‌وجو متوقف شد. ' +
    JSON.stringify(diagnostics).slice(0, 2600));
}

module.exports = { OPTION_SELECTOR, pickCitySuggestion, isCityCommitted, selectSupplierCity };
