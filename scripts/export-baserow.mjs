// ─────────────────────────────────────────────
// NIGHTLY EXPORT  Baserow → public file for the app
//
// Reads the 3 Baserow tables with a SECRET token (never inside the app),
// keeps only what the public may see:
//   · shows with Statut = « publié » (no « à valider », « refusé »…)
//   · public columns only (no internal comment, no « Soumis par », no venue e-mails)
// finds missing venue coordinates once (Swiss federal geo service),
// and writes one file: peanut-data.json (root of the public repository peanut-data)
//
// Run:  BASEROW_TOKEN=xxxx node scripts/export-baserow.mjs
// ─────────────────────────────────────────────
import { writeFile } from 'node:fs/promises';

const API = 'https://api.baserow.io';
const TABLES = { villes: 1234612, lieux: 1234639, expo: 1234653 }; // same numbers as src/constants/baserow.ts
// token: GitHub secret BASEROW_TOKEN (Settings → Secrets and variables → Actions). Never written in a file.
const TOKEN = process.env.BASEROW_TOKEN;
const OUT = new URL('../peanut-data.json', import.meta.url); // published at the root of this public repository
const DAYS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];

if (!TOKEN) {
  console.error('BASEROW_TOKEN manquant');
  process.exit(1);
}

// ── same conversions as src/data/remote.ts ──
function txt(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(txt).filter(Boolean).join(', ');
  if (typeof v === 'object' && 'value' in v) return txt(v.value);
  return '';
}
const bool = (v) => v === true || v === 'true' || v === 'True' || v === 1;
function num(v) {
  const n = parseFloat(txt(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
function date(v) {
  const s = txt(v);
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{2,4})$/);
  if (!m) return null;
  let y = Number(m[3]);
  if (y < 100) y += 2000;
  return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}
const images = (v) => (Array.isArray(v) ? v.map((f) => (f && typeof f === 'object' ? txt(f.url) : '')).filter(Boolean) : []);
// 30.12: « Vidéo » column of the shows (type File): the first video file of the cell, hosted by Baserow like the photos.
// Column absent or empty → null. A file that is not a video is left out, and written in the log of the export.
const VIDEO_COLUMN = 'Vidéo';
const VIDEO_CREDIT_COLUMN = 'Crédit vidéo'; // text, optional: only when the video comes from someone else
const VIDEO_MAX_MB = 20; // above: exported anyway, with a warning (long to download on the phone)
const videoWarnings = [];
function video(v, show) {
  const files = Array.isArray(v) ? v.filter((f) => f && typeof f === 'object' && txt(f.url)) : [];
  if (!files.length) return null;
  const file = files.find((f) => /^https:/.test(f.url) && /^video\//.test(txt(f.mime_type)));
  if (!file) {
    videoWarnings.push(`${show} → « ${txt(files[0].visible_name) || 'fichier'} » n'est pas une vidéo (ignoré)`);
    return null;
  }
  const mb = (num(file.size) ?? 0) / 1e6;
  if (mb > VIDEO_MAX_MB) videoWarnings.push(`${show} → vidéo de ${Math.round(mb)} Mo, lourde (conseillé: moins de 10 Mo)`);
  return txt(file.url);
}
// 09.12: « Fermetures » column of the venues: one period per line (or separated by ;)
// e.g. "24.12.2026–3.1.2027" or "25.12.2026" (one day). Past periods are dropped.
function closures(v, todayISO) {
  return txt(v)
    .split(/[\n;]+/)
    .map((line) => {
      const parts = line.split(/\s*(?:–|—|-(?=\s*\d{1,2}[./])|\bau\b|\bbis\b|\bto\b)\s*/).map((x) => x.trim()).filter(Boolean);
      const from = date(parts[0]);
      const to = date(parts[1] ?? parts[0]);
      return from && to ? { from, to: to < from ? from : to } : null;
    })
    .filter((c) => c && c.to >= todayISO);
}
// 28.12: « Jours gratuits » column of the venues: one or several codes separated by ;
//   « 1er dimanche » · « dernier samedi » · « 1er week-end » (of the month) — « jeudi » (every week)
//   each one may have hours: « jeudi 17:00-20:00 » · « jeudi dès 17:00 »
// → { day: 0 (Monday) … 6 (Sunday), 7 (weekend), nth: 1-4, -1 = last, null = every week, from, to: "17:00" or null }
// A code that is not understood is left out, and written in the log of the export.
const unknownFreeDays = [];
function freeDays(v, venue) {
  const time = (h, m) => (h == null ? null : Number(h) <= 24 && Number(m ?? 0) < 60 ? `${h.padStart(2, '0')}:${m || '00'}` : undefined);
  return txt(v)
    .split(/[\n;]+/)
    .map((code) => code.trim())
    .filter(Boolean)
    .map((code) => {
      const c = code.normalize('NFD').replace(/[\u0300-\u036f\u00AD]/g, '').toLowerCase().replace(/\s+/g, ' ');
      const T = '(\\d{1,2})(?: ?[:h] ?(\\d{2})?)?';
      const m = c.match(new RegExp(`^(?:(1er|[2-4]e|[2-4]eme|dernier) )?(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|week[- ]?end)s?(?:,? (?:(?:de )?${T} ?(?:-|–|—|a) ?${T}|des ${T}))?$`));
      const from = m && time(m[3] ?? m[7], m[4] ?? m[8]);
      const to = m && time(m[5], m[6]);
      if (!m || from === undefined || to === undefined || (to && to <= from)) {
        unknownFreeDays.push(`${venue} → « ${code} »`);
        return null;
      }
      const day = m[2].startsWith('week') ? 7 : DAYS.findIndex((d) => d.toLowerCase() === m[2]);
      return { day, nth: !m[1] ? null : m[1] === 'dernier' ? -1 : Number(m[1][0]), from, to };
    })
    .filter(Boolean);
}
const firstLinkId = (v) => (Array.isArray(v) && v[0] && typeof v[0] === 'object' ? v[0].id : null);

async function getTable(id) {
  const rows = [];
  let url = `${API}/api/database/rows/table/${id}/?user_field_names=true&size=200`;
  while (url) {
    const res = await fetch(url, { headers: { Authorization: `Token ${TOKEN}` } });
    if (!res.ok) throw new Error(`Baserow ${res.status} (table ${id})`);
    const page = await res.json();
    rows.push(...page.results);
    url = page.next;
  }
  return rows;
}

// 30.11: web links typed without « https:// » (e.g. www.beyeler.com) can't be opened by the iPhone
function url(v) {
  const t = txt(v).trim();
  if (!t) return null;
  return /^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t.replace(/^\/+/, '')}`;
}

// Swiss federal geo service (geo.admin.ch): address → coordinates, free, no key
async function geocode(address) {
  try {
    const u = `https://api3.geo.admin.ch/rest/services/api/SearchServer?type=locations&origins=address&limit=1&sr=4326&searchText=${encodeURIComponent(address)}`;
    const res = await fetch(u);
    if (!res.ok) return null;
    const a = (await res.json()).results?.[0]?.attrs;
    return a && Number.isFinite(a.lat) && Number.isFinite(a.lon) ? { lat: a.lat, lng: a.lon } : null;
  } catch {
    return null;
  }
}

const [villes, lieux, expos] = await Promise.all([getTable(TABLES.villes), getTable(TABLES.lieux), getTable(TABLES.expo)]);

// 09.12 AUTO-ARCHIVE: a « publié » show whose end date has passed becomes « archivé » in Baserow.
// The app already hides finished shows; this only keeps Baserow tidy. Shows without an end date are never touched.
// If Baserow refuses (token without the right to edit), the export goes on as before.
const ARCHIVED = 8793614; // id of the « archivé » option in the Statut column
const todayCH = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Zurich' }).format(new Date()); // YYYY-MM-DD, Swiss date
const ended = expos.filter((e) => txt(e['Statut']) === 'publié' && !bool(e['Permanent']) && date(e['Date fin']) && date(e['Date fin']) < todayCH);
if (ended.length) {
  try {
    for (let i = 0; i < ended.length; i += 100) {
      const res = await fetch(`${API}/api/database/rows/table/${TABLES.expo}/batch/?user_field_names=true`, {
        method: 'PATCH',
        headers: { Authorization: `Token ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: ended.slice(i, i + 100).map((e) => ({ id: e.id, Statut: ARCHIVED })) }),
      });
      if (!res.ok) throw new Error(`Baserow ${res.status}`);
    }
    for (const e of ended) e['Statut'] = { value: 'archivé' };
    console.log(`Archivées (date de fin passée): ${ended.map((e) => txt(e['Titre'])).join(' · ')}`);
  } catch (err) {
    console.log(`ATTENTION: archivage automatique impossible (${err.message}). L'export continue ; l'app masque déjà les expos finies.`);
  }
}

const venueIdByName = new Map(lieux.map((l) => [txt(l['Nom']), `v${l.id}`]));

const venues = [];
const notLocated = [];
for (const l of lieux) {
  const v = {
    id: `v${l.id}`,
    name: txt(l['Nom']),
    type: txt(l['Type']),
    city: txt(l['Ville']),
    address: txt(l['Adresse']),
    zip: txt(l['NPA']) || null,
    lat: num(l['Latitude']),
    lng: num(l['Longitude']),
    hours: DAYS.map((d) => txt(l[d])),
    website: url(l['Site web']),
    ticketLink: url(l['Lien billets']), // 28.12: ticket shop of the venue, used when the show has no link of its own (column absent or empty → null)
    free: bool(l['Gratuit']), // 28.12: free admission to the venue (column absent → false)
    freeDays: freeDays(l['Jours gratuits'], txt(l['Nom'])), // 28.12: free days (column absent or empty → none)
    closures: closures(l['Fermetures'], todayCH), // 09.12: special closures (holidays…)
    // NOT exported: Email, internal columns
  };
  if ((v.lat == null || v.lng == null) && v.address) {
    const c = await geocode(`${v.address} ${v.zip ?? ''} ${v.city}`.trim());
    if (c) Object.assign(v, c);
    else notLocated.push(v.name);
  }
  venues.push(v);
}

const shows = expos
  .filter((e) => txt(e['Statut']) === 'publié') // only what the public may see
  .map((e) => {
    const lieu = firstLinkId(e['Lieu']);
    return {
      id: `s${e.id}`,
      title: txt(e['Titre']),
      artists: txt(e['Artistes']).replace(/\.$/, ''),
      venueId: lieu != null ? `v${lieu}` : (venueIdByName.get(txt(e['Lieu']).split(',')[0].trim()) ?? null),
      start: date(e['Date début']),
      end: date(e['Date fin']),
      images: images(e['Images']),
      video: video(e[VIDEO_COLUMN], txt(e['Titre'])), // 30.12: shown in place of the first photo, everywhere in the app
      credits: txt(e['Crédits photo']) || null,
      videoCredit: txt(e[VIDEO_CREDIT_COLUMN]) || null, // 30.12: optional; null → the app writes its usual name
      text: txt(e['Texte']) || txt(e['Texte proposé']) || null,
      textFr: txt(e['Texte FR']) || null,
      textDe: txt(e['Texte DE']) || null,
      textIt: txt(e['Texte IT']) || null,
      vernissageDate: date(e['Vernissage date']),
      vernissageTime: txt(e['Vernissage heure']) || null,
      link: url(e['Lien']),
      ticketLink: url(e['Lien billets']),
      free: bool(e['Gratuit']), // 28.12: free admission to this show (column absent → false)
      featured: bool(e['Featured']),
      status: 'publié',
      permanent: bool(e['Permanent']),
      note: txt(e['Note']) || null,
      // NOT exported: Commentaire interne, Soumis par, Accord images
    };
  });

// 27.12: « Rangée sous » column of the cities: the big city under which a town is listed in the app (Pully → Lausanne).
// Empty → null. Column absent (deleted or renamed) → no « group » at all: the app then uses its own built-in list.
const GROUP_COLUMN = 'Rangée sous';
const hasGroupColumn = villes.some((v) => GROUP_COLUMN in v);
if (!hasGroupColumn) console.log(`ATTENTION: colonne « ${GROUP_COLUMN} » introuvable dans la table villes. L'export continue ; l'app garde son regroupement d'origine.`);
// a name that is not in the table (typing mistake) is ignored by the app: say it here
const cityKey = (s) => s.normalize('NFD').replace(/[\u0300-\u036f\u00AD]/g, '').toLowerCase().trim();
const cityKeys = new Set(villes.map((v) => cityKey(txt(v['Nom']))));
const unknownGroups = villes.filter((v) => txt(v[GROUP_COLUMN]) && !cityKeys.has(cityKey(txt(v[GROUP_COLUMN]))));
if (unknownGroups.length) console.log(`ATTENTION, « ${GROUP_COLUMN} » inconnue dans la table villes (ignorée): ${unknownGroups.map((v) => `${txt(v['Nom'])} → ${txt(v[GROUP_COLUMN])}`).join(' · ')}`);

const data = {
  exportedAt: new Date().toISOString(),
  cities: villes.map((v) => ({ name: txt(v['Nom']), region: txt(v['Région']) || null, ...(hasGroupColumn && { group: txt(v[GROUP_COLUMN]) || null }) })),
  venues,
  shows,
};

// 30.11 SAFETY: never publish an empty or half-empty file (e.g. if the « publié » option is renamed in Baserow).
// The run fails (red in GitHub Actions) and the app keeps the previous data.
const MIN_SHOWS = 20;
if (shows.length < MIN_SHOWS) {
  console.error(`STOP: only ${shows.length} published shows (minimum ${MIN_SHOWS}). Nothing written. Check the « Statut » column in Baserow.`);
  process.exit(1);
}
if (unknownFreeDays.length) console.log(`ATTENTION, « Jours gratuits » non reconnu (ignoré): ${unknownFreeDays.join(' · ')}`);
// 30.12: each show plays its own video; it needs a photo too (shown while the video loads, or if it can't be read)
for (const s of shows) if (s.video && !s.images.length) videoWarnings.push(`${s.title} → vidéo sans photo: ajouter une photo, sinon l'app n'affiche pas la vidéo`);
const withVideo = shows.filter((s) => s.video && s.images.length && (!s.start || s.start <= todayCH) && (s.permanent || !s.end || s.end >= todayCH));
const byEnd = (a, b) => ((a.permanent ? null : a.end) ?? '9999').localeCompare((b.permanent ? null : b.end) ?? '9999');
if (withVideo.length) console.log(`Info, « ${VIDEO_COLUMN} »: ${withVideo.length} expo(s) en cours avec vidéo (${withVideo.map((s) => s.title).join(' · ')}). En haut de Picks: ${[...withVideo].sort(byEnd)[0].title} (finit en premier)`);
if (expos.length && !(VIDEO_COLUMN in expos[0])) console.log(`Info: pas de colonne « ${VIDEO_COLUMN} » dans la table expo, donc pas de vidéo dans l'app.`);
if (videoWarnings.length) console.log(`ATTENTION, « ${VIDEO_COLUMN} »: ${videoWarnings.join(' · ')}`);
const noVenue = shows.filter((s) => !s.venueId).map((s) => `${s.artists} – ${s.title}`);
if (noVenue.length) console.log(`ATTENTION, expos sans lieu (invisibles dans l'app): ${noVenue.join(' · ')}`);

await writeFile(OUT, JSON.stringify(data));
console.log(`OK: ${shows.length} expos publiées (sur ${expos.length}), ${venues.length} lieux, ${villes.length} villes`);
if (notLocated.length) console.log(`Sans coordonnées (adresse introuvable): ${notLocated.join(' · ')}`);
