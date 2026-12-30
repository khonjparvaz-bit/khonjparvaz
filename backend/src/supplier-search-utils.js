'use strict';

function normalizeSupplierText(value) {
  return String(value || '').normalize('NFKC').replace(/[يى]/g, 'ی').replace(/ك/g, 'ک')
    .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200f\u202a-\u202e]/g, '')
    .replace(/\s+/g, ' ').trim().toLocaleLowerCase('fa');
}

const CITY_ALIASES = Object.freeze({
  'تهران': ['tehran'], 'استانبول': ['istanbul', 'constantinople'],
  'آنکارا': ['ankara'], 'ازمیر': ['izmir'], 'آنتالیا': ['antalya'],
  'دبی': ['dubai'], 'دوحه': ['doha'], 'مسقط': ['muscat'],
  'باکو': ['baku'], 'تفلیس': ['tbilisi'], 'ایروان': ['yerevan'],
  'پاریس': ['paris'], 'لندن': ['london'], 'فرانکفورت': ['frankfurt'],
  'مونیخ': ['munich'], 'رم': ['rome'], 'میلان': ['milan'],
  'بارسلون': ['barcelona'], 'مادرید': ['madrid'], 'آمستردام': ['amsterdam'],
  'نیویورک': ['new york'], 'تورنتو': ['toronto'], 'کوالالامپور': ['kuala lumpur']
});
const ORIGIN_CUES = /مبدأ|مبدا|از شهر|شهر حرکت|شهر مبدأ|شهر مبدا|origin|from|departure.?city|departing|source/i;
const DESTINATION_CUES = /مقصد|به شهر|شهر مقصد|شهر ورود|destination|to.?city|arrival.?city|going to/i;
const NON_CITY_CUES = /تاریخ|رفت|برگشت|مسافر|بزرگسال|کودک|نوزاد|تلفن|موبایل|ایمیل|نام|نام خانوادگی|کد ملی|date|return|passenger|adult|child|infant|phone|mobile|email|passenger.?name|first.?name|last.?name|passport/i;

function cityAliasValues(value) {
  const normalized = normalizeSupplierText(value);
  const aliases = CITY_ALIASES[normalized] || [];
  const reverse = Object.entries(CITY_ALIASES).find(([, values]) => values.some(alias =>
    normalizeSupplierText(alias) === normalized))?.[0];
  return [normalized, ...aliases.map(normalizeSupplierText), ...(reverse ? [reverse] : [])].filter(Boolean);
}

// The caller must pass text extracted outside the search form. Never pass input
// values here: they describe the request, not the supplier's visible results.
function visibleResultsMatchRoute(resultText, origin, destination) {
  const visibleText = normalizeSupplierText(resultText || '');
  const originInResults = cityAliasValues(origin).some(city => city && visibleText.includes(city));
  const destinationInResults = cityAliasValues(destination).some(city => city && visibleText.includes(city));
  return { originInResults, destinationInResults, hasRoute: originInResults && destinationInResults };
}

// Supplier suggestions may identify a city through one of its airports. Match
// the city portion when it is explicit in the option; airport-only labels are
// still rejected when their core does not match the requested city.
function cityCandidateInfo(value) {
  const normalized = normalizeSupplierText(value)
    .replace(/\s*\((?:[a-z]{3}|[a-z0-9-]{4,})\)\s*$/i, '')
    .replace(/\s+\[[^\]]+\]\s*$/g, '').trim();
  const allAirports = /(?:^|\s)همه\s*فرودگاه(?:ها)?(?:\s|$)/u.test(normalized) ||
    /(?:^|\s)all\s+airports?(?:\s|$)/i.test(normalized);
  const airport = /\b(?:airport|international airport|airfield)\b|فرودگاه/i.test(normalized) && !allAirports;
  const core = normalized.replace(/\s*\([^)]*\)\s*$/g, '')
    .replace(/\s+(?:airport|international airport|airfield)\b/gi, '')
    .replace(/\s*[-–—,،|]\s*[^,،|–—-]+$/u, '').replace(/\s+/g, ' ').trim();
  return { normalized, core, airport, allAirports };
}

function cityMatchScore(candidate, requested) {
  const wanted = normalizeSupplierText(requested);
  if (!wanted) return 0;
  const info = cityCandidateInfo(candidate);
  if (!info.core) return 0;
  const requestedForms = cityAliasValues(wanted);
  const candidateForms = cityAliasValues(info.core);
  if (candidateForms.some(a => requestedForms.some(b => a === b))) return 100;
  // Accept a city name followed only by the supplier's explicit all-airports
  // label and optional country text; reject arbitrary suffixes such as "new".
  for (const form of requestedForms.filter(Boolean).sort((a,b) => b.length-a.length)) {
    if (!info.normalized.startsWith(form + ' ')) continue;
    const suffix = info.normalized.slice(form.length).trim();
    if (/^(?:همه\s*فرودگاه(?:ها)?|all\s+airports?)(?:\s|$)/u.test(suffix)) return 100;
  }
  return 0;
}

function scoreRouteField(field, role) {
  if (!field?.visible || field.disabled || !['input','select','textarea'].includes(field.tag)) return -Infinity;
  const text = normalizeSupplierText([field.text, field.name, field.id, field.placeholder, field.ariaLabel,
    field.label, field.autocomplete].filter(Boolean).join(' '));
  if (NON_CITY_CUES.test(text)) return -20;
  const positive = role === 'origin' ? ORIGIN_CUES : DESTINATION_CUES;
  const opposite = role === 'origin' ? DESTINATION_CUES : ORIGIN_CUES;
  let score = 0;
  if (positive.test(text)) score += 12;
  if (opposite.test(text)) score -= 15;
  if (/autocomplete|combobox|city|airport|location|شهر|فرودگاه/i.test(text)) score += 3;
  if (field.tag === 'select') score += 2;
  if (field.type === 'text' || field.type === 'search') score += 1;
  if (field.value && cityMatchScore(field.value, field.value) === 100) score += 0;
  return score;
}

function detectRouteFields(fields) {
  const usable = fields.filter(f => f.visible && !f.disabled);
  const origins = usable.map(field => ({ field, score: scoreRouteField(field, 'origin') }))
    .filter(x => x.score >= 10).sort((a,b) => b.score-a.score);
  const destinations = usable.map(field => ({ field, score: scoreRouteField(field, 'destination') }))
    .filter(x => x.score >= 10).sort((a,b) => b.score-a.score);
  const origin = origins[0]?.field;
  const destination = destinations.find(x => x.field.domIndex !== origin?.domIndex)?.field;
  if (origin && destination) return { origin, destination, method: 'semantic-labels' };

  // Adaptive fallback: use the pair of visible city-like controls only when
  // their labels do not indicate dates, passengers, or personal information.
  const candidates = usable.filter(field => {
    const text = normalizeSupplierText([field.text, field.name, field.id, field.placeholder,
      field.ariaLabel, field.autocomplete].filter(Boolean).join(' '));
    if (NON_CITY_CUES.test(text)) return false;
    const type = String(field.type || '').toLowerCase();
    return field.tag === 'select' || ['text','search',''].includes(type) ||
      /autocomplete|combobox|city|airport|location|شهر|فرودگاه/i.test(text);
  }).map(field => ({ field, generic: /autocomplete|combobox|city|airport|location|شهر|فرودگاه/i
    .test([field.text,field.name,field.id,field.placeholder,field.autocomplete].join(' ')) ? 2 : 0 }));
  if (candidates.length === 2) {
    const ordered = candidates.sort((a,b) => a.field.domIndex-b.field.domIndex);
    return { origin: origin || ordered[0].field,
      destination: destination || ordered.find(x => x.field.domIndex !== (origin || ordered[0].field).domIndex)?.field,
      method: 'two-control-layout-fallback' };
  }
  return { origin: null, destination: null, method: 'ambiguous', candidates: candidates.length };
}

function extractPricedFlightBlocks(blocks) {
  const timeMatches = value => value.match(/(?:^|\s)[0-9۰-۹٠-٩]{1,2}:[0-9۰-۹٠-٩]{2}(?=\s|$)/g) || [];
  const hasPrice = value => /[0-9۰-۹٠-٩,٬،]{5,}\s*(?:تومان|ریال|rial|irr)|(?:تومان|ریال|rial|irr)\s*[0-9۰-۹٠-٩,٬،]{5,}|(?:^|\s)[0-9۰-۹٠-٩][0-9۰-۹٠-٩,٬،]{5,}(?:\s|$)/i.test(value);
  const hasFlightClue = value => /پرواز|هواپیم|flight|airline|آسمان|ماهان|ایران\s*ایر|قشم\s*ایر|qeshm\s*air|زاگرس|کاسپین|کیش\s*ایر|وارش|تابان|معراج|پویا|فلای|بوئینگ|ایرباس|boeing|airbus|[a-z]{2}\s?[0-9۰-۹٠-٩]{2,}/i.test(value);
  const unavailable = /تکمیل\s*ظرفیت|ظرفیت\s*تکمیل|کنسل\s*شده|لغو\s*شده|ناموجود|sold\s*out|cancelled|canceled|unavailable/i;
  const hasOneSelection = value => (value.match(/انتخاب\s*پرواز|select\s*flight/gi) || []).length <= 1;
  const cleanCardText = value => value
    .replace(/^تا\s*کنون\s*[0-9۰-۹٠-٩]+\s*نتیجه\s*یافت\s*شده\s*است\s*[:：-]?\s*/i, '')
    .replace(/\s+بلیط\s+هواپیما\b[\s\S]*$/i, '')
    .replace(/\s+/g, ' ').trim();

  const candidates = (blocks || []).map(value => cleanCardText(String(value || '')))
    .filter(value => value.length > 25 && value.length < 1800)
    .filter(value => {
      const normalized = normalizeSupplierText(value);
      const times = timeMatches(normalized).length;
      return times >= 2 && times <= 4 && hasOneSelection(normalized) &&
        !unavailable.test(normalized) && hasPrice(normalized) && hasFlightClue(normalized);
    })
    .sort((a, b) => a.length - b.length);

  // Nested DOM nodes may expose the same card with a result-count prefix or SEO footer.
  // Keep the shortest clean card for each flight identity.
  const seenFlights = new Set();
  const unique = [];
  for (const card of candidates) {
    const normalized = normalizeSupplierText(card);
    const times = timeMatches(normalized).map(value => normalizeSupplierText(value).trim()).join('|');
    const prices = (normalized.match(/[0-9۰-۹٠-٩,٬،]{5,}/g) || [])
      .map(value => value.replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
        .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[,٬،]/g, ''))
      .join('|');
    const carrier = (normalized.match(/نسیم\s*ایر|qeshm\s*air|معراج|زاگرس|آسمان|ماهان|ایران\s*ایر|قشم\s*ایر|کاسپین|کیش\s*ایر|وارش|تابان|پویا|فلای\s*پرشیا|آساجت|رایمون|boeing|airbus|بوئینگ|ایرباس/i) || [''])[0];
    const flightCode = (normalized.match(/\b[a-z]{2}\s?[0-9۰-۹٠-٩]{2,}\b/i) || [''])[0];
    const key = [times, prices, normalizeSupplierText(carrier), normalizeSupplierText(flightCode)].join('::');
    if (seenFlights.has(key)) continue;
    seenFlights.add(key);
    unique.push(card);
  }
  return unique.slice(0, 40);
}

// When one route field is already correct, repair only the missing field last.
// Re-selecting the already-correct field can clear the other value in Alibaba's
// shared autocomplete widget. If neither field is correct, use the cautious
// destination-then-origin sequence and verify both values after each commit.
function routeRepairOrder(originMatches, destinationMatches) {
  if (originMatches && !destinationMatches) return ['destination'];
  if (destinationMatches && !originMatches) return ['origin'];
  return ['destination', 'origin'];
}

module.exports = {
  normalizeSupplierText, cityAliasValues, visibleResultsMatchRoute, cityCandidateInfo,
  cityMatchScore, scoreRouteField, detectRouteFields, extractPricedFlightBlocks, routeRepairOrder
};
