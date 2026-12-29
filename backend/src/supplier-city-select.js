'use strict';

const { normalizeSupplierText, cityMatchScore, cityCandidateInfo } = require('./supplier-search-utils');
const OPTION_SELECTOR = '[role="option"],li,[data-value],.a-dropdown__item,.a-select-option';

function pickCitySuggestion(options, city) {
  const visible = (options || []).filter(item => item && item.visible && item.text && !item.hasCandidateChild);
  const exact = visible.filter(item => !cityCandidateInfo(item.text).airport && cityMatchScore(item.text, city) >= 90);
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
  return Boolean(suggestionAccepted) && !invalid && field === role &&
    cityMatchScore(value, city) >= 90;
}

async function readPopupOptions(popup) {
  return popup.locator(OPTION_SELECTOR).evaluateAll((nodes, selector) => nodes.map((node, index) => {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const text = clean(node.innerText || node.textContent);
    return {
      index, text,
      visible: rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden',
      hasCandidateChild: Array.from(node.querySelectorAll(selector))
        .some(child => clean(child.innerText || child.textContent) === text),
      className: typeof node.className === 'string' ? node.className.slice(0, 100) : '',
      tag: node.tagName.toLowerCase(),
      role: node.getAttribute('role') || ''
    };
  }), OPTION_SELECTOR);
}

const inputState = input => input.evaluate(el => ({
  focused: document.activeElement === el,
  field: el.closest('[data-test="origin"],[data-test="destination"]')?.getAttribute('data-test') || '',
  popupRefs: {
    dataDropdownId: el.getAttribute('data-dropdown-id') || '',
    ariaControls: el.getAttribute('aria-controls') || '',
    ariaOwns: el.getAttribute('aria-owns') || '',
    ariaExpanded: el.getAttribute('aria-expanded') || '',
    ariaActiveDescendant: el.getAttribute('aria-activedescendant') || ''
  },
  popupId: el.getAttribute('data-dropdown-id') || el.getAttribute('aria-controls') ||
    el.getAttribute('aria-owns') || '',
  invalid: el.getAttribute('aria-invalid') === 'true',
  value: el.value || ''
}));


async function collectUnlinkedDropdowns(frame, input) {
  const handle = await input.elementHandle();
  if (!handle) return [];
  return frame.evaluate(inputEl => {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const visible = el => {
      const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' &&
        style.visibility !== 'hidden' && Number(style.opacity || 1) > 0;
    };
    const field = inputEl.getBoundingClientRect();
    return Array.from(document.querySelectorAll('.v-dropdown.is-open')).map((el, index) => {
      const menu = el.querySelector('ul.a-menu');
      if (!visible(el) || !menu || !visible(menu)) return null;
      const rect = el.getBoundingClientRect();
      const overlap = Math.max(0, Math.min(field.right, rect.right) - Math.max(field.left, rect.left));
      const verticalGap = rect.top > field.bottom ? rect.top - field.bottom :
        field.top > rect.bottom ? field.top - rect.bottom : 0;
      if (overlap < Math.min(24, Math.min(field.width, rect.width) * 0.35) || verticalGap > 220) return null;
      const options = Array.from(menu.children).filter(node => node.tagName === 'LI').map((node, optionIndex) => {
        const nodeRect = node.getBoundingClientRect(), style = getComputedStyle(node);
        return { index: optionIndex, text: clean(node.innerText || node.textContent),
          visible: nodeRect.width > 0 && nodeRect.height > 0 && style.display !== 'none' &&
            style.visibility !== 'hidden' && Number(style.opacity || 1) > 0,
          hasCandidateChild: false, className: typeof node.className === 'string' ? node.className.slice(0, 100) : '',
          tag: node.tagName.toLowerCase(), role: node.getAttribute('role') || '' };
      });
      return { index, text: clean(el.innerText || el.textContent).slice(0, 240), options };
    }).filter(Boolean);
  }, handle).catch(() => []);
}

async function inspectUnlinkedOverlays(frame) {
  return frame.evaluate(() => {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const visible = el => {
      const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const selector = '[role="listbox"],[role="option"],[aria-live],ul[class*="drop"],div[class*="drop"],div[class*="auto"],div[class*="suggest"]';
    return Array.from(document.querySelectorAll(selector)).filter(visible).slice(0, 8).map(el => ({
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      role: el.getAttribute('role') || '',
      className: typeof el.className === 'string' ? el.className.slice(0, 120) : '',
      childCount: el.childElementCount,
      text: clean(el.innerText || el.textContent).slice(0, 180),
      childSamples: Array.from(el.children).slice(0, 8).map(child => ({
        tag: child.tagName.toLowerCase(),
        role: child.getAttribute('role') || '',
        className: typeof child.className === 'string' ? child.className.slice(0, 80) : '',
        text: clean(child.innerText || child.textContent).slice(0, 100)
      }))
    }));
  }).catch(error => [{ inspectionError: String(error?.message || error).slice(0, 180) }]);
}

async function collectLinkedPopup(frame, popupId) {
  try {
    const popup = frame.locator('[id=' + JSON.stringify(popupId) + ']');
    const popupCount = await popup.count();
    if (!popupCount) return { popupCount: 0, rawOptionCount: 0, options: [], readError: '' };
    const options = await readPopupOptions(popup);
    return { popupCount, rawOptionCount: options.length, options, readError: '' };
  } catch (error) {
    return {
      popupCount: null, rawOptionCount: null, options: [],
      readError: String(error?.message || error).slice(0, 300)
    };
  }
}

async function selectSupplierCity({ page, frame, resolveInput, role, city, attempts = 3, suggestionWaitMs = 6000 }) {
  let diagnostics = {};
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let input = await resolveInput();
    await input.waitFor({ state: 'visible', timeout: 5000 });
    await input.fill(city, { timeout: 8000 });
    // Some supplier builds briefly clear a controlled autocomplete input while
    // rebuilding its portal. Wait for the value to settle before treating this
    // transient empty read as a wrong-field/focus failure.
    let state = await inputState(input);
    const expectedValue = normalizeSupplierText(city);
    const settleDeadline = Date.now() + 1800;
    while (state.focused && state.field === role &&
        normalizeSupplierText(state.value) !== expectedValue && Date.now() < settleDeadline) {
      await page.waitForTimeout(120);
      input = await resolveInput();
      state = await inputState(input);
    }
    // If fill was swallowed by the supplier's controlled input, type into the
    // already verified field as a fallback; never switch to a different field.
    if (state.focused && state.field === role &&
        normalizeSupplierText(state.value) !== expectedValue) {
      await input.fill('', { timeout: 3000 }).catch(() => {});
      await input.pressSequentially(city, { delay: 90, timeout: 8000 }).catch(() => {});
      const typingDeadline = Date.now() + 1200;
      do {
        state = await inputState(await resolveInput());
        if (normalizeSupplierText(state.value) === expectedValue) break;
        await page.waitForTimeout(100);
      } while (Date.now() < typingDeadline);
    }
    // Do not click the input after typing: some autocomplete widgets close their
    // suggestion overlay on a second click. Re-read live anchors while waiting.
    if (!state.focused || state.field !== role ||
        normalizeSupplierText(state.value) !== expectedValue) {
      throw new Error('فوکوس یا هویت فیلد ' + role + ' پس از ورود شهر تأیید نشد؛ جست‌وجو متوقف شد. ' +
        JSON.stringify({ role, focusState: state }));
    }

    const seen = [];
    let reason = state.popupId ? 'linked-popup-not-found' : 'no-linked-popup';
    let accepted = '';
    let method = '';
    let popupDiagnostics = {
      popupId: state.popupId,
      popupRefs: state.popupRefs,
      popupCount: 0,
      rawOptionCount: 0,
      visibleOptionCount: 0,
      readError: '',
      unlinkedOverlays: [],
      unlinkedDropdowns: []
    };
    const deadline = Date.now() + suggestionWaitMs;
    while (!accepted && Date.now() < deadline) {
      input = await resolveInput();
      state = await inputState(input);
      popupDiagnostics.popupId = state.popupId;
      popupDiagnostics.popupRefs = state.popupRefs;

      if (state.popupId) {
        const collected = await collectLinkedPopup(frame, state.popupId);
        popupDiagnostics.popupCount = collected.popupCount;
        popupDiagnostics.rawOptionCount = collected.rawOptionCount;
        popupDiagnostics.readError = collected.readError;
        if (collected.readError) {
          reason = 'popup-read-error';
        } else if (!collected.popupCount) {
          reason = 'linked-popup-not-found';
        } else {
          const picked = pickCitySuggestion(collected.options, city);
          popupDiagnostics.visibleOptionCount = picked.visible.length;
          seen.splice(0, seen.length, ...picked.visible.slice(0, 12).map(item => item.text));
          reason = picked.reason;
          if (picked.choice) {
            const row = frame.locator('[id=' + JSON.stringify(state.popupId) + ']')
              .locator(OPTION_SELECTOR).nth(picked.choice.index);
            const live = await row.evaluate(node => ({
              text: String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim(),
              tag: node.tagName.toLowerCase()
            })).catch(error => ({ text: '', error: String(error?.message || error).slice(0, 180) }));
            if (live.text === picked.choice.text) {
              const clicked = await row.click({ timeout: 2500 }).then(() => true, () => false);
              if (clicked) { accepted = picked.choice.text; method = 'suggestion-click'; break; }
            }
            reason = live.error ? 'suggestion-read-failed-before-click' : 'suggestion-changed-before-click';
          }
        }
      } else {
        reason = 'no-linked-popup';
      }
      // Alibaba may render its autocomplete in a portal (.v-dropdown.is-open)
      // without linking it through aria-controls/data-dropdown-id. Associate it
      // geometrically with the active input, then require one unique city match.
      if (!accepted) {
        const dropdowns = await collectUnlinkedDropdowns(frame, input);
        popupDiagnostics.unlinkedDropdowns = dropdowns.map(item => ({
          index: item.index, text: item.text,
          rawOptionCount: item.options.length,
          visibleOptionCount: item.options.filter(option => option.visible && option.text).length
        }));
        if (dropdowns.length > 1) {
          reason = 'ambiguous-unlinked-dropdowns';
        } else if (dropdowns.length === 1) {
          const item = dropdowns[0];
          const picked = pickCitySuggestion(item.options, city);
          const dropdown = frame.locator('.v-dropdown.is-open').nth(item.index);
          const liveRows = dropdown.locator('ul.a-menu > li');
          const liveOptions = await liveRows.evaluateAll(nodes => nodes.map((node, index) => {
            const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
            return { index, text: String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim(),
              visible: rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden',
              hasCandidateChild: false };
          })).catch(() => []);
          const livePick = pickCitySuggestion(liveOptions, city);
          if (picked.choice && livePick.choice && livePick.choice.text === picked.choice.text) {
            const row = liveRows.nth(livePick.choice.index);
            const liveText = await row.evaluate(node =>
              String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim()
            ).catch(() => '');
            if (liveText === picked.choice.text) {
              const clicked = await row.click({ timeout: 2500 }).then(() => true, () => false);
              if (clicked) { accepted = liveText; method = 'geometric-unlinked-dropdown-click'; reason = 'unique-unlinked-dropdown-match'; }
            } else reason = 'suggestion-changed-before-click';
          } else reason = picked.reason || 'no-matching-suggestion';
        }
      }
      popupDiagnostics.unlinkedOverlays = await inspectUnlinkedOverlays(frame);
      if (!accepted && popupDiagnostics.unlinkedOverlays.some(item => item.text)) {
        if (!popupDiagnostics.popupCount || popupDiagnostics.rawOptionCount === 0) reason = 'unlinked-visible-overlay';
      }
      await page.waitForTimeout(200);
    }

    // Keyboard fallback is allowed only when the supplier exposes an explicit
    // active option marker. It never treats the typed input value as a choice.
    for (let step = 0; !accepted && step < 3; step++) {
      const live = await inputState(await resolveInput()).catch(() => ({ focused: false }));
      if (!live.focused) break;
      await (await resolveInput()).press('ArrowDown', { timeout: 2000 }).catch(() => {});
      const activeText = await (await resolveInput()).evaluate(el => {
        const clean = node => String(node?.innerText || node?.textContent || '').replace(/\s+/g, ' ').trim();
        const activeId = el.getAttribute('aria-activedescendant') || '';
        const byId = activeId ? document.getElementById(activeId) : null;
        const popupId = el.getAttribute('data-dropdown-id') || el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '';
        const popup = popupId ? document.getElementById(popupId) : null;
        return clean(byId || popup?.querySelector('[aria-selected="true"],[aria-current="true"],[data-active="true"],.is-active,.active'));
      }).catch(() => '');
      if (!activeText) break;
      if (cityMatchScore(activeText, city) >= 90) {
        const pressed = await (await resolveInput()).press('Enter', { timeout: 2500 }).then(() => true, () => false);
        if (pressed) { accepted = activeText; method = 'keyboard-enter'; }
        break;
      }
    }

    let after = { value: '', invalid: false, field: '' };
    for (let wait = 0; wait < 2; wait++) {
      await page.waitForTimeout(350);
      after = await inputState(await resolveInput()).catch(error => ({
        value: '', invalid: false, field: '', readError: String(error?.message || error).slice(0, 180)
      }));
    }
    diagnostics = {
      requested: city, role, attempt, method, reason,
      acceptedSuggestion: accepted,
      selected: after.value,
      invalid: after.invalid,
      field: after.field,
      suggestions: seen,
      popup: popupDiagnostics,
      finalFieldReadError: after.readError || ''
    };
    if (isCityCommitted({ suggestionAccepted: accepted, value: after.value, city,
      invalid: after.invalid, field: after.field }, role)) return diagnostics;

    await (await resolveInput()).fill('', { timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(300);
  }
  throw new Error('انتخاب واقعی شهر در فهرست متصل به فیلد تأیید نشد؛ جست‌وجو متوقف شد. ' +
    JSON.stringify(diagnostics).slice(0, 4200));
}

module.exports = {
  OPTION_SELECTOR, pickCitySuggestion, isCityCommitted,
  readPopupOptions, collectLinkedPopup, selectSupplierCity
};
