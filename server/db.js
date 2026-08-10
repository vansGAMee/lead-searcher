import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyMigrations, MIGRATION_VERSION } from './migrations.js'
import { parseJsonArray } from './logic.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const dataDir = path.join(root, 'data')
export const exportDir = path.join(root, 'exports')
fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(exportDir, { recursive: true })
export const dbPath = path.join(dataDir, 'lead-hunter.sqlite')
if(fs.existsSync(dbPath)){
  const probe=new Database(dbPath),hasMigrations=probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();let current=0
  if(hasMigrations)current=probe.prepare('SELECT coalesce(max(version),0) version FROM schema_migrations').get().version
  if(current<MIGRATION_VERSION){probe.pragma('wal_checkpoint(TRUNCATE)');const backupDir=path.join(root,'backups');fs.mkdirSync(backupDir,{recursive:true});const stamp=new Date().toISOString().replace(/[:.]/g,'-');fs.copyFileSync(dbPath,path.join(backupDir,`pre-migration-${stamp}.sqlite`))}
  probe.close()
}
export const db = new Database(dbPath)
db.pragma('journal_mode = WAL')
db.exec(`
CREATE TABLE IF NOT EXISTS leads (
 id INTEGER PRIMARY KEY AUTOINCREMENT, external_id TEXT, name TEXT NOT NULL, city TEXT NOT NULL, niche TEXT,
 address TEXT, lat REAL, lon REAL, website TEXT, website_status TEXT DEFAULT 'UNKNOWN', website_reason TEXT,
 phone TEXT, email TEXT, vk TEXT, telegram TEXT, whatsapp TEXT, max_url TEXT,
 activity_status TEXT DEFAULT 'UNKNOWN', activity_evidence_url TEXT, score INTEGER DEFAULT 1, score_reasons TEXT DEFAULT '[]',
 source_urls TEXT DEFAULT '[]', source_count INTEGER DEFAULT 1, verification_state TEXT DEFAULT 'CANDIDATE',
 outreach_status TEXT DEFAULT 'NEW', first_message TEXT, contacted_at TEXT, next_follow_up TEXT, follow_up_count INTEGER DEFAULT 0,
 notes TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(external_id)
);
CREATE TABLE IF NOT EXISTS jobs (
 id TEXT PRIMARY KEY, city TEXT, niches TEXT, status TEXT, phase TEXT, found INTEGER DEFAULT 0, total INTEGER DEFAULT 0,
 sources INTEGER DEFAULT 0, websites INTEGER DEFAULT 0, contacts INTEGER DEFAULT 0, verified INTEGER DEFAULT 0,
 errors TEXT DEFAULT '[]', cancel_requested INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, kind TEXT, text TEXT, channel TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
`)
applyMigrations(db)

export function rowToLead(row) {
  if (!row) return row
  return { ...row, sourceUrls: parseJsonArray(row.source_urls), scoreReasons: parseJsonArray(row.score_reasons), contactEvidence: parseJsonArray(row.contact_evidence), websiteEvidence: parseJsonArray(row.website_evidence), source_urls: undefined, score_reasons: undefined, contact_evidence: undefined, website_evidence: undefined }
}

export function upsertLead(lead) {
  const existing = lead.externalId ? db.prepare('SELECT * FROM leads WHERE external_id=?').get(lead.externalId) : db.prepare('SELECT * FROM leads WHERE lower(name)=lower(?) AND city=? AND coalesce(address,\'\')=coalesce(?,\'\')').get(lead.name, lead.city, lead.address || '')
  const data = {
    external_id: lead.externalId || null, name: lead.name, city: lead.city, niche: lead.niche || '', address: lead.address || '', lat: lead.lat || null, lon: lead.lon || null,
    website: lead.website || '', website_status: lead.websiteStatus || 'UNKNOWN', website_reason: lead.websiteReason || '', phone: lead.phone || '', email: lead.email || '',
    vk: lead.vk || '', telegram: lead.telegram || '', whatsapp: lead.whatsapp || '', max_url: lead.maxUrl || '', activity_status: lead.activityStatus || 'UNKNOWN',
    activity_evidence_url: lead.activityEvidenceUrl || '', score: lead.score ?? 1, score_reasons: JSON.stringify(parseJsonArray(lead.scoreReasons)), source_urls: JSON.stringify(parseJsonArray(lead.sourceUrls)),
    source_count: lead.sourceCount || (lead.sourceUrls?.length || 1), verification_state: lead.verificationState || 'PARTIALLY_VERIFIED',
    need_score: lead.needScore ?? 0, contactability_score: lead.contactabilityScore ?? 0, activity_score: lead.activityScore ?? 35, confidence_score: lead.confidenceScore ?? 0,
    website_technical_status: lead.websiteTechnicalStatus || 'NOT_CHECKED', website_absence_confidence: lead.websiteAbsenceConfidence ?? 0, identity_confidence: lead.identityConfidence ?? 50,
    contact_evidence: JSON.stringify(parseJsonArray(lead.contactEvidence)), website_evidence: JSON.stringify(parseJsonArray(lead.websiteEvidence)), best_channel: lead.bestChannel || ''
  }
  if (existing) {
    const preserve=['website','phone','email','vk','telegram','whatsapp','max_url','address','activity_evidence_url']
    for(const field of preserve)if(!data[field]&&existing[field])data[field]=existing[field]
    const strong=new Set(['FOUND_WORKING','FOUND_POOR','FOUND_BROKEN','PARKED','NO_SITE_CONFIRMED']),weak=new Set(['UNKNOWN','NOT_SEARCHED','TIMEOUT','BLOCKED','AMBIGUOUS','NO_SITE_LIKELY'])
    if(strong.has(existing.website_status)&&weak.has(data.website_status)){data.website_status=existing.website_status;data.website_reason=existing.website_reason;data.website_technical_status=existing.website_technical_status;data.website_absence_confidence=existing.website_absence_confidence;data.score=existing.score;data.score_reasons=existing.score_reasons;data.need_score=existing.need_score;data.contactability_score=existing.contactability_score;data.activity_score=existing.activity_score;data.confidence_score=existing.confidence_score}
    if(existing.verification_state==='VERIFIED'&&data.verification_state!=='VERIFIED')data.verification_state='VERIFIED'
    if(['ACTIVE','LIKELY_ACTIVE'].includes(existing.activity_status)&&['UNKNOWN',''].includes(data.activity_status))data.activity_status=existing.activity_status
    const oldSources=parseJsonArray(existing.source_urls),newSources=parseJsonArray(data.source_urls);data.source_urls=JSON.stringify([...new Set([...oldSources,...newSources])]);data.source_count=parseJsonArray(data.source_urls).length
    const oldContacts=parseJsonArray(existing.contact_evidence),newContacts=parseJsonArray(data.contact_evidence);data.contact_evidence=JSON.stringify([...oldContacts,...newContacts])
    const oldWeb=parseJsonArray(existing.website_evidence),newWeb=parseJsonArray(data.website_evidence);data.website_evidence=JSON.stringify([...oldWeb,...newWeb])
    for(const field of ['phone','email','vk','telegram','whatsapp','website'])if(existing[field]&&data[field]&&existing[field]!==data[field]&&existing.verification_state==='VERIFIED'){db.prepare('INSERT INTO data_conflicts(lead_id,field,existing_value,incoming_value,source) VALUES (?,?,?,?,?)').run(existing.id,field,existing[field],data[field],lead.externalId||'import');data[field]=existing[field];if(field==='website'){data.website_status=existing.website_status;data.website_reason=existing.website_reason;data.website_technical_status=existing.website_technical_status;data.website_absence_confidence=existing.website_absence_confidence;data.score=existing.score;data.score_reasons=existing.score_reasons;data.need_score=existing.need_score;data.contactability_score=existing.contactability_score;data.activity_score=existing.activity_score;data.confidence_score=existing.confidence_score}}
    db.prepare(`UPDATE leads SET external_id=@external_id,name=@name,city=@city,niche=@niche,address=@address,lat=@lat,lon=@lon,website=@website,website_status=@website_status,website_reason=@website_reason,phone=@phone,email=@email,vk=@vk,telegram=@telegram,whatsapp=@whatsapp,max_url=@max_url,activity_status=@activity_status,activity_evidence_url=@activity_evidence_url,score=@score,score_reasons=@score_reasons,source_urls=@source_urls,source_count=@source_count,verification_state=@verification_state,need_score=@need_score,contactability_score=@contactability_score,activity_score=@activity_score,confidence_score=@confidence_score,website_technical_status=@website_technical_status,website_absence_confidence=@website_absence_confidence,identity_confidence=@identity_confidence,contact_evidence=@contact_evidence,website_evidence=@website_evidence,best_channel=@best_channel,updated_at=CURRENT_TIMESTAMP WHERE id=${Number(existing.id)}`).run(data)
    return existing.id
  }
  return db.prepare(`INSERT INTO leads (external_id,name,city,niche,address,lat,lon,website,website_status,website_reason,phone,email,vk,telegram,whatsapp,max_url,activity_status,activity_evidence_url,score,score_reasons,source_urls,source_count,verification_state,need_score,contactability_score,activity_score,confidence_score,website_technical_status,website_absence_confidence,identity_confidence,contact_evidence,website_evidence,best_channel) VALUES (@external_id,@name,@city,@niche,@address,@lat,@lon,@website,@website_status,@website_reason,@phone,@email,@vk,@telegram,@whatsapp,@max_url,@activity_status,@activity_evidence_url,@score,@score_reasons,@source_urls,@source_count,@verification_state,@need_score,@contactability_score,@activity_score,@confidence_score,@website_technical_status,@website_absence_confidence,@identity_confidence,@contact_evidence,@website_evidence,@best_channel)`).run(data).lastInsertRowid
}
