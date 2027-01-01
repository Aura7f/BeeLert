// IST (Asia/Kolkata) helpers shared by v2 features.
function istParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const out = {};
  for (const p of fmt.formatToParts(date)) out[p.type] = p.value;
  return out; // {year, month, day, hour, minute}
}

const istDateString = (date = new Date()) => {
  const p = istParts(date);
  return `${p.year}-${p.month}-${p.day}`;
};
const istHHMM = (date = new Date()) => {
  const p = istParts(date);
  return `${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
};
const todayMMDD = (date = new Date()) => {
  const p = istParts(date);
  return `${p.month}-${p.day}`;
};

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

const isValidHHMM = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s || '');

module.exports = { istParts, istDateString, istHHMM, todayMMDD, addDays, isValidHHMM };
