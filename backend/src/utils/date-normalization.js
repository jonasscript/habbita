const MONTH_ALIASES = Object.freeze({
  ene: 1, enero: 1, jan: 1, january: 1,
  feb: 2, febrero: 2, february: 2,
  mar: 3, marzo: 3, march: 3,
  abr: 4, abril: 4, apr: 4, april: 4,
  may: 5, mayo: 5,
  jun: 6, junio: 6, june: 6,
  jul: 7, julio: 7, july: 7,
  ago: 8, agosto: 8, aug: 8, august: 8,
  sep: 9, sept: 9, septiembre: 9, set: 9, setiembre: 9, september: 9,
  oct: 10, octubre: 10, october: 10,
  nov: 11, noviembre: 11, november: 11,
  dic: 12, diciembre: 12, dec: 12, december: 12,
});

function isoFromParts(yearValue, monthValue, dayValue) {
  let year = Number(yearValue);
  const month = Number(monthValue);
  const day = Number(dayValue);
  if (year >= 0 && year < 100) year += 2000;
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;

  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) return null;

  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function normalizeDateToIso(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }

  const text = String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  if (!text) return null;

  // ISO, with or without a time suffix.
  const iso = text.match(/(?:^|[^0-9])(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})(?=$|[^0-9])/);
  if (iso) return isoFromParts(iso[1], iso[2], iso[3]);

  // Ecuadorian numeric dates: DD/MM/YYYY, DD-MM-YY or DD.MM.YYYY.
  const numeric = text.match(/(?:^|[^0-9])(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})(?=$|[^0-9])/);
  if (numeric) return isoFromParts(numeric[3], numeric[2], numeric[1]);

  // Examples: "14 sept. 2026", "03 de junio de 2026".
  const dayFirst = text.match(
    /(?:^|[^0-9])(\d{1,2})\s+(?:de\s+)?([a-z]+)\.?\s+(?:(?:de|del)\s+)?(\d{2,4})(?=$|[^0-9])/,
  );
  if (dayFirst) {
    const month = MONTH_ALIASES[dayFirst[2]];
    if (month) return isoFromParts(dayFirst[3], month, dayFirst[1]);
  }

  // Also tolerate English/mobile formats such as "Sep 14, 2026".
  const monthFirst = text.match(
    /(?:^|[^a-z])([a-z]+)\.?\s+(\d{1,2})(?:,)?\s+(\d{2,4})(?=$|[^0-9])/,
  );
  if (monthFirst) {
    const month = MONTH_ALIASES[monthFirst[1]];
    if (month) return isoFromParts(monthFirst[3], month, monthFirst[2]);
  }

  return null;
}

module.exports = { normalizeDateToIso };
