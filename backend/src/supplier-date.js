'use strict';

async function setSupplierDate(page, field, dateValue, readFields, locatorFor) {
  const input = await locatorFor(field);
  const readonly = await input.evaluate(el => el.readOnly || el.hasAttribute('readonly')).catch(() => false);
  if (!readonly) {
    await input.fill(dateValue, { timeout: 5000 });
    return;
  }

  // Alibaba displays the selected date in both Gregorian and Jalali forms.
  // If the readonly field already represents the exact requested Gregorian
  // date, do not reopen the calendar or risk selecting a duplicate day cell.
  const normalizeDateDigits = value => String(value || '')
    .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  const currentValue = normalizeDateDigits(await input.inputValue().catch(() => ''));
  const [requestedYear, requestedMonth, requestedDay] = dateValue.split('-');
  const requestedDate = new Date(Date.UTC(Number(requestedYear), Number(requestedMonth) - 1, Number(requestedDay), 12));
  const jalaliParts = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
    year: 'numeric', month: '2-digit', day: '2-digit', numberingSystem: 'latn'
  }).formatToParts(requestedDate);
  const jalaliPart = type => jalaliParts.find(p => p.type === type)?.value || '';
  const jalaliYear = normalizeDateDigits(jalaliPart('year'));
  const jalaliMonth = normalizeDateDigits(jalaliPart('month'));
  const jalaliDay = normalizeDateDigits(jalaliPart('day'));
  const dateForms = [
    dateValue,
    requestedYear + '/' + requestedMonth + '/' + requestedDay,
    requestedDay + '/' + requestedMonth + '/' + requestedYear,
    jalaliYear + '/' + jalaliMonth + '/' + jalaliDay,
    jalaliDay + '/' + jalaliMonth + '/' + jalaliYear
  ];
  if (dateForms.some(form => currentValue.includes(form))) return;

  await input.click({ timeout: 5000 });
  await page.waitForTimeout(350);
  const selected = await page.evaluate(({ dateValue, currentValue }) => {
    const visible = el => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const normalize = value => String(value || '').normalize('NFKC')
      .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
      .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
      .replace(/\s+/g, ' ').trim().toLowerCase();
    const [gy, gm, gd] = dateValue.split('-').map(Number);
    const target = new Date(Date.UTC(gy, gm - 1, gd, 12));
    const persian = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
      year: 'numeric', month: 'long', day: 'numeric', numberingSystem: 'latn'
    }).formatToParts(target);
    const part = type => persian.find(p => p.type === type)?.value || '';
    const pYear = normalize(part('year'));
    const pMonth = normalize(part('month'));
    const pDay = normalize(part('day'));
    const monthAliases = {
      'فروردین':1,'اردیبهشت':2,'خرداد':3,'تیر':4,'مرداد':5,'شهریور':6,
      'مهر':7,'آبان':8,'آذر':9,'دی':10,'بهمن':11,'اسفند':12
    };
    const monthNum = monthAliases[part('month').replace(/\s+/g,'')] || 0;

    const allVisible = Array.from(document.querySelectorAll('body *')).filter(visible);
    const popupRoots = allVisible.filter(el => {
      const c = String(el.className || '');
      const role = el.getAttribute('role') || '';
      return /calendar|datepicker|date-picker|datepick|picker|popover|dropdown/i.test(c) ||
        ['dialog','grid','application'].includes(role);
    }).sort((a,b) => (a.innerText || '').length - (b.innerText || '').length);
    const root = popupRoots.find(el => {
      const text = normalize(el.innerText || el.textContent);
      return text.length > 10 && /[۰-۹0-9]/.test(text);
    }) || popupRoots.find(el => (el.innerText || '').length > 0) || document.body;
    const rootText = normalize(root.innerText || root.textContent);
    // Calendar headers and the day grid can be rendered in sibling containers.
    // Validate the target month/year against all visible popup regions, while
    // keeping day-cell selection scoped to the actual calendar grid.
    const popupText = popupRoots.map(el => normalize(el.innerText || el.textContent)).join(' ');
    const pageCalendarText = normalize(document.body?.innerText || '');
    const jalaliCalendar = allVisible.find(el => el.classList?.contains('calendar') && el.classList?.contains('is-jalali'));
    const jalaliCalendarText = normalize(jalaliCalendar?.innerText || '');
    const gregorianYear = dateValue.slice(0, 4);
    const inputConfirmsYear = normalize(currentValue).includes(pYear) ||
      normalize(currentValue).includes(gregorianYear);
    // Alibaba's Jalali calendar header exposes the month but not the year.
    // The requested Gregorian date is converted to Jalali above; we scope the
    // click to that calendar's own grid and verify the resulting input value
    // against the full requested date immediately after selection.
    const monthVisible = jalaliCalendarText.includes(pMonth) ||
      (rootText.includes(pMonth) && (rootText.includes(pYear) || inputConfirmsYear)) ||
      (popupText.includes(pMonth) && (popupText.includes(pYear) || inputConfirmsYear)) ||
      (pageCalendarText.includes(pMonth) && (pageCalendarText.includes(pYear) || inputConfirmsYear));

    const digitForms = new Set([pDay, String(Number(pDay)), String(Number(pDay)).padStart(2,'0')]);
    const cellRoot = jalaliCalendar?.querySelector('.calendar-grid') || root;
    // Convert the target Gregorian date to its weekday and derive the exact
    // calendar-grid slot for that Jalali day. This prevents clicking a
    // duplicate day number belonging to the previous/next month.
    const firstOfTargetMonth = new Date(target);
    firstOfTargetMonth.setUTCDate(firstOfTargetMonth.getUTCDate() - (Number(pDay) - 1));
    const firstDayOffset = (firstOfTargetMonth.getUTCDay() + 1) % 7; // Saturday = 0
    const expectedSlot = firstDayOffset + Number(pDay) - 1;
    const gridChildren = Array.from(cellRoot.children);
    const expectedGridCell = gridChildren[expectedSlot] || null;
    // Alibaba renders day numbers as plain nested divs. Find exact text leaves,
    // but prefer only the cell at the mathematically correct month/day position.
    const cells = Array.from(cellRoot.querySelectorAll('*'))
      .filter(visible)
      .filter(el => digitForms.has(normalize(el.innerText || el.textContent)))
      .filter(el => {
        const c = String(el.className || '');
        const hasExactChild = Array.from(el.children).some(child =>
          digitForms.has(normalize(child.innerText || child.textContent)));
        return !hasExactChild && !/disabled|outside|other|prev|next|adjacent|muted|unavailable/i.test(c) &&
          el.getAttribute('aria-disabled') !== 'true' && !el.disabled;
      });
    const candidates = cells;
    // Do not assume the supplier's DOM column order is Saturday-first.
    // Read the visible weekday header and match the requested weekday by its
    // actual screen column. This avoids a one-column shift when the supplier
    // renders its calendar Sunday-first or reverses the grid for RTL.
    const weekdayNames = {
      'شنبه': 6, 'ش': 6, 'یکشنبه': 0, 'ی': 0, 'یک': 0,
      'دوشنبه': 1, 'د': 1, 'سهشنبه': 2, 'سه شنبه': 2, 'س': 2,
      'چهارشنبه': 3, 'چ': 3, 'پنجشنبه': 4, 'پ': 4,
      'جمعه': 5, 'ج': 5
    };
    const headerRoot = jalaliCalendar || root;
    const weekdayHeaders = Array.from(headerRoot.querySelectorAll('*'))
      .filter(visible)
      .filter(el => el.children.length === 0)
      .map(el => ({ el, label: normalize(el.innerText || el.textContent),
        rect: el.getBoundingClientRect() }))
      .filter(x => Object.prototype.hasOwnProperty.call(weekdayNames, x.label) &&
        x.rect.width > 0 && x.rect.height > 0);
    const targetWeekday = target.getUTCDay();
    const matchingHeaders = weekdayHeaders.filter(x => weekdayNames[x.label] === targetWeekday);
    const headerColumn = matchingHeaders.length
      ? matchingHeaders.sort((a,b) => a.rect.top - b.rect.top)[0].rect.left +
        matchingHeaders.sort((a,b) => a.rect.top - b.rect.top)[0].rect.width / 2
      : null;
    const positionedCandidates = candidates.map(el => {
      const r = el.getBoundingClientRect();
      return { el, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    let selectedCell = candidates.length === 1 ? candidates[0] : null;
    let selectionMethod = candidates.length === 1 ? 'unique-day-leaf' : null;
    if (!selectedCell && headerColumn !== null) {
      const sameColumn = positionedCandidates
        .map(x => ({ ...x, distance: Math.abs(x.x - headerColumn) }))
        .sort((a,b) => a.distance - b.distance);
      if (sameColumn.length && (sameColumn.length === 1 ||
          sameColumn[0].distance + 3 < sameColumn[1].distance)) {
        selectedCell = sameColumn[0].el;
        selectionMethod = 'weekday-header-column';
      }
    }
    if (selectedCell && monthVisible) {
      const clickable = selectedCell.closest('button,[role="gridcell"],[role="button"],td') || selectedCell;
      clickable.click();
      return { clicked: true, method: selectionMethod,
        day: pDay, month: pMonth, year: pYear, weekday: targetWeekday, expectedSlot,
        headerColumnFound: headerColumn !== null, candidateCount: candidates.length };
    }

    // Some calendar widgets expose a Gregorian ISO date on a descendant even
    // when the outer day cell has no accessibility metadata.
    const iso = Array.from(root.querySelectorAll('[data-date],[data-value],[datetime],[aria-label],[title]'))
      .filter(visible).find(el => [el.getAttribute('data-date'),el.getAttribute('data-value'),
        el.getAttribute('datetime'),el.getAttribute('aria-label'),el.getAttribute('title')]
        .some(v => normalize(v).includes(normalize(dateValue))));
    if (iso) {
      (iso.closest('button,[role="gridcell"],[role="button"],td') || iso).click();
      return { clicked: true, method: 'iso-attribute' };
    }
    const sample = normalize(root.innerText || root.textContent).slice(0, 500);
    const visibleHints = allVisible.map(el => {
      const text = normalize(el.innerText || el.textContent);
      const attrs = ['aria-label','title','datetime','data-date','data-value','data-month','data-year']
        .map(name => el.getAttribute(name)).filter(Boolean).join(' ');
      return { tag: el.tagName.toLowerCase(), cls: String(el.className || '').slice(0,100),
        text: text.slice(0,100), attrs: normalize(attrs).slice(0,160) };
    }).filter(x => (x.text + ' ' + x.attrs).length > 0 &&
      (x.text.includes(pMonth) || x.text.includes(pYear) || x.attrs.includes(pMonth) ||
       x.attrs.includes(pYear) || /month|year|calendar|datepicker|date-picker|header|title/i.test(x.cls)))
      .slice(0,25);
    const rootAncestors = [];
    for (let el = root; el && rootAncestors.length < 5; el = el.parentElement) {
      rootAncestors.push({ tag: el.tagName.toLowerCase(), cls: String(el.className || '').slice(0,160),
        text: normalize(el.innerText || el.textContent).slice(0,300) });
    }
    return { clicked: false, monthVisible, expected: { day:pDay, month:pMonth, year:pYear, monthNum },
      calendarText: sample, candidates: candidates.length, visibleHints, rootAncestors };
  }, { dateValue, currentValue }).catch(error => ({ clicked: false, error: String(error) }));

  if (!selected.clicked) {
    throw new Error('تقویم علی‌بابا باز شد، اما روز موردنظر در ماه صحیح پیدا نشد؛ ' +
      'برای جلوگیری از انتخاب تاریخ اشتباه متوقف شد. ' +
      JSON.stringify({ expected: selected.expected, monthVisible: selected.monthVisible,
        candidates: selected.candidates, calendarText: selected.calendarText,
        visibleHints: selected.visibleHints, rootAncestors: selected.rootAncestors,
        error: selected.error }).slice(0, 6500));
  }
  await page.waitForTimeout(300);
  const actual = normalizeDateDigits(await input.inputValue().catch(() => ''));
  if (actual && !dateForms.some(form => actual.includes(form))) {
    throw new Error('تاریخ انتخاب‌شده با تاریخ درخواستی مطابقت ندارد؛ مقدار نمایش‌داده‌شده: ' + actual);
  }
}

module.exports = { setSupplierDate };
