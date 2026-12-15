// Two or more aligned measurements of the original cell pair. A visual
// change alone does not establish the resulting recipe, level or resource cost.
export function validCellChecks(checks) {
  return Array.isArray(checks) && checks.length>=2 && checks.length<=6 &&
    checks.every(row=>Array.isArray(row) && row.length===8 &&
      row.every(v=>Number.isSafeInteger(v) && v>=0) &&
      row[0]===1 && row[1]===1 && row[2]<=12 && row[3]<=4 &&
      row[4]>=20 && row[4]<=255 && row[5]>=9 && row[5]<=100 &&
      row[6]>=14 && row[6]<=220 && row[7]<65) &&
    Math.max(...checks.map(s=>s[5]))-Math.min(...checks.map(s=>s[5]))<=6;
}
