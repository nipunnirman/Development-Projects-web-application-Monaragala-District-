/**
 * Re-import all projects from "සංවර්ධන යෝජනා - 2026.xlsx".
 *
 *   node import-2026.js --dry-run   → read Excel + match DS/GN against the DB, write nothing
 *   node import-2026.js             → back up current projects, delete them all, insert from Excel
 *
 * Optional: pass a different Excel path as the first non-flag argument.
 * Districts, DS divisions, GN divisions, admins and suggestions are NOT touched.
 */
import xlsx from 'xlsx';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import 'dotenv/config';

import District from './src/models/District.js';
import DsDivision from './src/models/DsDivision.js';
import GnDivision from './src/models/GnDivision.js';
import Project from './src/models/Project.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = path.resolve(__dirname, '../සංවර්ධන යෝජනා - 2026.xlsx');

// Rows whose DS column means "whole district"
const DISTRICT_WIDE = ['මුළු දිස්ත්‍රික්කය', 'මොනරාගල දිස්ත්‍රික්කය', 'දිස්ත්‍රික්කයේ පොදු', 'පොදු', ''];

// Spelling differences between the Excel and the DB (Excel → DB)
const ALIASES = {
  'සියඹලාණ්ඩුව': 'සියඹලාන්ඩුව',
  'කිවුලේයාය': 'කිවුලෙයාය',
  'බෙරලියපොල': 'බෙරලිය පොල',
  'යුධගනාව': 'යුදගනාව',
  'මාළිගාවිල': 'මාලිගාවිල',
  'සමඟිපුර': 'සමගිපුර',
  'නුගේයාය': 'නුගයාය',
};

export function norm(s) {
  if (s === null || s === undefined) return '';
  let t = String(s).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [a, b] of Object.entries(ALIASES)) t = t.split(a).join(b);
  return t;
}
const key = (s) => norm(s).replace(/\s+/g, '');   // space-insensitive match key
const clean = (v) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim());

// Progress column: 0–1 fractions, whole percents, or ranges like "26-50%"
export function parseProgress(v) {
  if (v === null || v === undefined || v === '') return { pct: 0, ok: true };
  if (typeof v === 'number') {
    if (v >= 0 && v <= 1) return { pct: Math.round(v * 100), ok: true };
    if (v > 1 && v <= 100) return { pct: Math.round(v), ok: true };
    return { pct: 0, ok: false };
  }
  const nums = String(v).match(/\d+(\.\d+)?/g);
  if (!nums) return { pct: 0, ok: false };
  const n = nums.map(Number);
  const pct = n.length >= 2 ? Math.round((n[0] + n[1]) / 2) : Math.round(n[0]); // range → midpoint
  return pct >= 0 && pct <= 100 ? { pct, ok: true } : { pct: 0, ok: false };
}

export function parseExcel(file) {
  const wb = xlsx.readFile(file);
  const rows = xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: null });
  const out = [];
  const warnings = [];
  for (let r = 4; r < rows.length; r++) {            // rows 0–3 are titles/headers
    const row = rows[r];
    if (!row) continue;
    const projectName = clean(row[3]);
    if (!projectName) continue;
    if (/^(මුළු\s*)?එකතුව$/.test(projectName)) continue;   // total rows

    const prog = parseProgress(row[8]);
    if (!prog.ok) warnings.push(`Row ${r + 1}: progress "${row[8]}" not understood → set to 0%`);
    const amount = typeof row[4] === 'number' ? row[4] : parseFloat(row[4]) || 0;

    out.push({
      excelRow: r + 1,
      ds: clean(row[1]),
      gn: clean(row[2]),
      projectName,
      amountMn: amount,
      fundingBody: clean(row[5]),
      implementingBody: clean(row[6]),
      chairman: clean(row[7]),
      progress: prog.pct,
      note: clean(row[9]) === '=' ? '' : clean(row[9]),
    });
  }
  return { items: out, warnings };
}

export function buildDoc(item, district, dsByKey, gnByKey, report) {
  const dsRaw = norm(item.ds);
  const districtWide = DISTRICT_WIDE.includes(dsRaw);
  const ds = districtWide ? null : dsByKey.get(key(dsRaw));
  if (!districtWide && !ds) report.unknownDs[dsRaw] = (report.unknownDs[dsRaw] || 0) + 1;

  let scope = 'public', gnId = null, affectedDs = [];
  if (ds) {
    affectedDs = [ds._id];
    const gnRaw = norm(item.gn);
    if (gnRaw && !/පොදු/.test(gnRaw)) {
      const gn = gnByKey.get(`${ds._id}|${key(gnRaw)}`);
      if (gn) { gnId = gn._id; scope = 'specific'; affectedDs = []; }
      else { const k = `${dsRaw} → ${gnRaw}`; report.unknownGn[k] = (report.unknownGn[k] || 0) + 1; }
    }
  } else if (districtWide && item.gn) {
    // e.g. "වැල්ලවාය, තණමල්විල" – list the DS divisions it covers
    affectedDs = item.gn.split(/[,،]/).map(s => dsByKey.get(key(s))).filter(Boolean).map(d => d._id);
  }

  const details = [];
  if (item.fundingBody) details.push(`අරමුදල්: ${item.fundingBody}`);
  if (item.implementingBody) details.push(`ක්‍රියාත්මක කරන ආයතනය: ${item.implementingBody}`);
  if (item.chairman) details.push(`ප්‍රජාශක්ති සභාපති: ${item.chairman}`);
  if (districtWide && item.gn) details.push(`ආවරණය: ${item.gn}`);
  if (item.note) details.push(`සටහන: ${item.note}`);

  const progress = item.progress;
  return {
    projectName: item.projectName,
    description: `වර්ෂය: 2026 | ${details.join(' | ') || 'තොරතුරු නොමැත'}`,
    scope,
    districtId: district._id,
    dsDivisionId: ds ? ds._id : null,
    gnDivisionId: gnId,
    affectedDsDivisions: affectedDs,
    affectedGnDivisions: [],
    estimatedAmount: Math.round(item.amountMn * 1_000_000 * 100) / 100,
    progress,
    status: progress >= 100 ? 'completed' : progress > 0 ? 'ongoing' : 'planned',
    latitude: null,
    longitude: null,
    createdBy: 'mahinda',
  };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const fileArg = process.argv.slice(2).find(a => !a.startsWith('--'));
  const file = fileArg ? path.resolve(fileArg) : DEFAULT_FILE;
  if (!fs.existsSync(file)) { console.error(`❌ Excel file not found: ${file}`); process.exit(1); }

  console.log(`📊 Reading ${path.basename(file)} ...`);
  const { items, warnings } = parseExcel(file);
  console.log(`   ${items.length} project rows found`);
  warnings.forEach(w => console.log(`   ⚠️  ${w}`));

  console.log('🔄 Connecting to MongoDB ...');
  await mongoose.connect(process.env.MONGODB_URI);

  const district = await District.findOne({ name: 'Monaragala' });
  if (!district) throw new Error('Monaragala district not found in DB (run npm run seed first).');
  const dsList = await DsDivision.find({});
  const gnList = await GnDivision.find({});
  const dsByKey = new Map(dsList.map(d => [key(d.nameSi), d]));
  const gnByKey = new Map(gnList.map(g => [`${g.dsDivisionId}|${key(g.nameSi)}`, g]));

  const report = { unknownDs: {}, unknownGn: {} };
  const docs = items.map(it => buildDoc(it, district, dsByKey, gnByKey, report));

  const count = (f) => docs.filter(f).length;
  const total = docs.reduce((s, d) => s + d.estimatedAmount, 0);
  console.log('\n📋 Summary');
  console.log(`   Projects:            ${docs.length}`);
  console.log(`   Linked to a GN:      ${count(d => d.gnDivisionId)}`);
  console.log(`   DS-wide (public):    ${count(d => !d.gnDivisionId && d.dsDivisionId)}`);
  console.log(`   District-wide:       ${count(d => !d.dsDivisionId)}`);
  console.log(`   Status planned/ongoing/completed: ${count(d => d.status === 'planned')}/${count(d => d.status === 'ongoing')}/${count(d => d.status === 'completed')}`);
  console.log(`   Total value:         Rs. ${(total / 1e6).toFixed(2)} Mn`);
  if (Object.keys(report.unknownDs).length) console.log('   ⚠️  DS names not in DB (imported as district-wide):', report.unknownDs);
  if (Object.keys(report.unknownGn).length) {
    console.log('   ⚠️  GN names not in DB (imported as DS-wide):');
    for (const [k, n] of Object.entries(report.unknownGn)) console.log(`       ${k}  (${n})`);
  }

  if (dryRun) {
    console.log('\n🟡 Dry run – nothing was changed in the database.');
    await mongoose.disconnect();
    return;
  }

  // Back up existing projects before deleting
  const existing = await Project.find({}).lean();
  const backupDir = path.resolve(__dirname, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupFile = path.join(backupDir, `projects_backup_${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(backupFile, JSON.stringify(existing, null, 2), 'utf-8');
  console.log(`\n💾 Backed up ${existing.length} existing projects → ${path.relative(__dirname, backupFile)}`);

  const del = await Project.deleteMany({});
  console.log(`🗑️  Deleted ${del.deletedCount} projects`);
  const ins = await Project.insertMany(docs);
  console.log(`🚀 Inserted ${ins.length} projects`);
  console.log(`✅ Projects in DB now: ${await Project.countDocuments({})}`);
  await mongoose.disconnect();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async (err) => {
    console.error('❌ Import failed:', err.message);
    try { await mongoose.disconnect(); } catch {}
    process.exit(1);
  });
}
