import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import ExcelJS from 'exceljs'
import {
  WEBSITE, classifyWebsite, dedupeLeads, fallbackMessage, hasInconvenientMenuDocument,
  isFollowUpDue, normalizeEmail, normalizeName, normalizePhone, normalizeUrl, normalizeWebsite,
  parseJsonArray, scoreLead
} from '../server/logic.js'
import { inspectWebsite, isPopulatedPlaceResult, resolveCity, searchOsm, validateWebsiteIdentity } from '../server/collectors.js'
import { applyMigrations, MIGRATION_VERSION } from '../server/migrations.js'
import { buildLeadWorkbook } from '../server/export.js'
import { bestDestination, buildCampaignItems, sendSmtp } from '../server/outreach.js'

function response(status, body = '', url = '') {
  return { status, url, ok: status >= 200 && status < 300, text: async () => body, json: async () => JSON.parse(body || 'null') }
}

test('strictly normalizes contacts and rejects malformed destinations',()=>{
  assert.equal(normalizePhone('8 (8452) 23-58-61'),'+78452235861')
  assert.equal(normalizePhone('34-94-48'),'')
  assert.equal(normalizePhone('+7 000 000-00-00'),'')
  assert.equal(normalizeEmail(' Sales@Cafe.RU  '),'sales@cafe.ru')
  assert.equal(normalizeEmail('.sales@cafe.ru'),'')
  assert.equal(normalizeEmail('sales..team@cafe.ru'),'')
  assert.equal(normalizeWebsite('rolik164'),'')
  assert.equal(normalizeWebsite('https://instagram.com/cafe'),'')
  assert.equal(normalizeUrl('https://m.vk.com/cafe?utm_source=x','vk'),'https://vk.com/cafe')
  assert.equal(normalizeUrl('rolik164','vk'),'https://vk.com/rolik164')
  assert.equal(normalizeUrl('https://vk.com/rtrg?p=tracking','vk'),'')
  assert.equal(normalizeUrl('https://evil.vk.com/cafe','vk'),'')
  assert.equal(normalizeUrl('@cafe64','telegram'),'https://t.me/cafe64')
  assert.equal(normalizeUrl('https://evil.t.me/cafe64','telegram'),'')
  assert.equal(normalizeUrl('@abc','telegram'),'')
  assert.equal(normalizeUrl('+79001112233','whatsapp'),'https://wa.me/79001112233')
  assert.equal(normalizeUrl('123','whatsapp'),'')
  assert.equal(normalizeUrl('https://max.ru','max'),'')
})

test('malformed JSON evidence is tolerated as an empty array',()=>{
  assert.deepEqual(parseJsonArray('[{"field":"phone"}]'),[{field:'phone'}])
  assert.deepEqual(parseJsonArray('{broken'),[])
  assert.deepEqual(parseJsonArray('{"not":"an array"}'),[])
  assert.deepEqual(parseJsonArray(null),[])
})

test('Cyrillic generic words normalize and same-city source records merge',()=>{
  assert.equal(normalizeName('Кафе «Луна»'),normalizeName('Луна'))
  const out=dedupeLeads([
    {externalId:'osm:1',name:'Кафе «Луна»',city:'Саратов',address:'Мира, 1',sourceUrls:['osm']},
    {externalId:'2gis:2',name:'Луна',city:'Саратов',address:'Мира, 1',vk:'https://vk.com/luna',sourceUrls:['2gis']}
  ])
  assert.equal(out.length,1)
  assert.deepEqual(out[0].sourceUrls,['osm','2gis'])
  assert.equal(out[0].vk,'https://vk.com/luna')
})

test('same phone or domain never merges businesses from different cities',()=>{
  const out=dedupeLeads([
    {name:'Луна',city:'Саратов',phone:'+79001112233',website:'https://luna.ru',sourceUrls:['s']},
    {name:'Луна',city:'Энгельс',phone:'+79001112233',website:'https://luna.ru',sourceUrls:['e']}
  ])
  assert.equal(out.length,2)
})

test('website classification needs repeated matching failures and high identity',()=>{
  assert.equal(classifyWebsite({url:'https://x.ru',status:503,attempts:1,identityConfidence:90}).status,WEBSITE.UNKNOWN)
  assert.equal(classifyWebsite({url:'https://x.ru',status:503,attempts:2,identityConfidence:90}).status,WEBSITE.BROKEN)
  assert.equal(classifyWebsite({url:'https://x.ru',status:503,attempts:2,identityConfidence:60}).status,WEBSITE.AMBIGUOUS)
  assert.equal(classifyWebsite({url:'https://x.ru',status:0,error:'operation timed out',attempts:2,identityConfidence:90}).status,WEBSITE.TIMEOUT)
})

test('PDF quality rule ignores unrelated and supplementary documents',()=>{
  const privacy='<a href="privacy.pdf">Privacy policy</a>'
  const hardMenu='<a href="/files/menu.pdf">Скачать меню</a>'
  const usable='<section class="menu"><div>Кофе 250 ₽</div><div>Чай 180 руб.</div></section><a href="menu.pdf">Скачать меню</a>'
  assert.equal(hasInconvenientMenuDocument(privacy),false)
  assert.equal(hasInconvenientMenuDocument(hardMenu),true)
  assert.equal(hasInconvenientMenuDocument(usable),false)
  assert.equal(classifyWebsite({url:'https://x.ru',status:200,html:privacy}).status,WEBSITE.WORKING)
  assert.equal(classifyWebsite({url:'https://x.ru',status:200,html:hardMenu}).status,WEBSITE.MENU_HARD)
  assert.equal(classifyWebsite({url:'https://x.ru',status:200,html:usable}).status,WEBSITE.WORKING)
})

test('website retry recovers after a timeout without verifying the whole lead',async()=>{
  let calls=0
  const fetchImpl=async url=>{
    calls++
    if(calls===1)throw new Error('The operation was aborted due to timeout')
    return response(200,'<html><body>Кафе Луна, Саратов</body></html>',url)
  }
  const checked=await inspectWebsite({name:'Луна',city:'Саратов',website:'https://luna.ru',identityConfidence:85,verificationState:'CANDIDATE'},50,{fetchImpl,retryDelayMs:0})
  assert.equal(calls,2)
  assert.equal(checked.websiteStatus,WEBSITE.WORKING)
  assert.equal(checked.verificationState,'PARTIALLY_VERIFIED')
})

test('mixed HTTP 503 and timeouts remain unknown rather than broken',async()=>{
  let calls=0
  const fetchImpl=async url=>{
    calls++
    if(calls===1)return response(503,'',url)
    throw new Error('request timed out')
  }
  const checked=await inspectWebsite({name:'Луна',city:'Саратов',website:'https://luna.ru',identityConfidence:90},50,{fetchImpl,retryDelayMs:0})
  assert.equal(calls,3)
  assert.equal(checked.websiteStatus,WEBSITE.UNKNOWN)
  assert.equal(checked.websiteTechnicalStatus,'MIXED_FAILURE')
})

test('repeated matching HTTP failure is broken only for a high-identity site',async()=>{
  const fetchImpl=async url=>response(503,'',url)
  const strong=await inspectWebsite({name:'Луна',city:'Саратов',website:'https://luna.ru',identityConfidence:90},50,{fetchImpl,retryDelayMs:0})
  const weak=await inspectWebsite({name:'Луна',city:'Саратов',website:'https://luna.ru',identityConfidence:50},50,{fetchImpl,retryDelayMs:0})
  assert.equal(strong.websiteStatus,WEBSITE.BROKEN)
  assert.equal(weak.websiteStatus,WEBSITE.AMBIGUOUS)
})

test('unrelated successful redirect is ambiguous and cannot supply contacts',async()=>{
  const fetchImpl=async()=>response(200,'<body>Other company, Moscow <a href="mailto:wrong@example.org">mail</a></body>','https://unrelated.example')
  const checked=await inspectWebsite({name:'Луна',city:'Саратов',website:'https://luna.ru',identityConfidence:90,email:''},50,{fetchImpl,retryDelayMs:0})
  assert.equal(checked.websiteStatus,WEBSITE.AMBIGUOUS)
  assert.equal(checked.website,'https://luna.ru')
  assert.equal(checked.email,'')
  assert.equal(validateWebsiteIdentity({name:'Луна',city:'Саратов',website:'https://luna.ru'},'https://unrelated.example','<body>Луна, Саратов</body>').matched,true)
})

test('city resolver accepts a matching populated place and rejects a road',async()=>{
  const road={name:'Саратов',type:'residential',addresstype:'road',boundingbox:['51','52','45','46'],address:{country_code:'ru'}}
  const city={name:'Саратов',type:'city',addresstype:'city',lat:'51.53',lon:'46.03',boundingbox:['51.3','51.8','45.7','46.3'],osm_type:'relation',osm_id:1,display_name:'Саратов, Саратовская область, Россия',address:{city:'Саратов',country_code:'ru'}}
  assert.equal(isPopulatedPlaceResult(road,'Саратов'),false)
  assert.equal(isPopulatedPlaceResult(city,'Саратов'),true)
  const resolved=await resolveCity('Саратов',{fetchImpl:async()=>response(200,JSON.stringify([road,city]))})
  assert.equal(resolved.normalizedName,'Саратов')
  assert.equal(resolved.country,'RU')
})

test('unknown OSM niche returns no candidates instead of generic food',async()=>{
  const originalFetch=globalThis.fetch
  let called=false
  globalThis.fetch=async()=>{called=true;throw new Error('must not fetch')}
  try{
    const result=await searchOsm({normalizedName:'Саратов',bbox:{south:51,north:52,west:45,east:46}},['ветеринарная клиника'],20)
    assert.deepEqual(result,[])
    assert.equal(called,false)
  }finally{globalThis.fetch=originalFetch}
})

test('opportunity scoring validates contacts and keeps timeout below no-site evidence',()=>{
  const invalid=scoreLead({websiteStatus:WEBSITE.TIMEOUT,activityStatus:'UNKNOWN',phone:'34-94-48',vk:'https://vk.com/rtrg?p=x',email:'bad'})
  const valid=scoreLead({websiteStatus:WEBSITE.TIMEOUT,activityStatus:'UNKNOWN',phone:'+79001112233',telegram:'https://t.me/cafe64'})
  const noSite=scoreLead({websiteStatus:WEBSITE.NONE_CONFIRMED,activityStatus:'UNKNOWN',phone:'+79001112233',telegram:'https://t.me/cafe64'})
  assert.equal(invalid.contactabilityScore,0)
  assert.ok(valid.contactabilityScore>invalid.contactabilityScore)
  assert.ok(noSite.score>valid.score)
  assert.equal(valid.reasons.length,4)
  assert.match(valid.reasons[0],/^NEED /)
  assert.equal(scoreLead({websiteStatus:WEBSITE.TIMEOUT},{need:0,contactability:0,activity:0,confidence:0}).score,scoreLead({websiteStatus:WEBSITE.TIMEOUT}).score)
})

test('legacy migration is conservative, idempotent, and preserves rows and messages',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lead-migration-')),file=path.join(dir,'legacy.sqlite')
  const db=new Database(file)
  db.exec(`
    CREATE TABLE leads(
      id INTEGER PRIMARY KEY, website_status TEXT, website_reason TEXT, score INTEGER DEFAULT 1, score_reasons TEXT DEFAULT '[]',
      phone TEXT DEFAULT '',email TEXT DEFAULT '',vk TEXT DEFAULT '',telegram TEXT DEFAULT '',whatsapp TEXT DEFAULT '',max_url TEXT DEFAULT '',
      activity_status TEXT DEFAULT 'UNKNOWN',identity_confidence INTEGER DEFAULT 50,source_count INTEGER DEFAULT 1,verification_state TEXT DEFAULT 'CANDIDATE'
    );
    CREATE TABLE jobs(id TEXT PRIMARY KEY);
    CREATE TABLE messages(id INTEGER PRIMARY KEY,lead_id INTEGER,text TEXT);
    INSERT INTO leads(id,website_status,website_reason) VALUES
      (1,'BROKEN','The operation was aborted due to timeout'),
      (2,'BROKEN','fetch failed'),
      (3,'BROKEN','HTTP 503'),
      (4,'WORKING','HTTP 200');
    INSERT INTO messages(id,lead_id,text) VALUES(1,1,'keep me');
  `)
  const before=db.prepare('SELECT count(*) n FROM leads').get().n
  applyMigrations(db)
  assert.equal(db.prepare('SELECT count(*) n FROM leads').get().n,before)
  assert.equal(db.prepare('SELECT text FROM messages WHERE id=1').get().text,'keep me')
  assert.deepEqual(db.prepare('SELECT id,website_status FROM leads ORDER BY id').all(),[
    {id:1,website_status:'TIMEOUT'},{id:2,website_status:'UNKNOWN'},{id:3,website_status:'UNKNOWN'},{id:4,website_status:'FOUND_WORKING'}
  ])
  assert.equal(db.prepare('SELECT max(version) version FROM schema_migrations').get().version,MIGRATION_VERSION)
  assert.equal(db.prepare('SELECT activity_score FROM leads WHERE id=1').get().activity_score,45)
  applyMigrations(db)
  assert.equal(db.prepare('SELECT count(*) n FROM leads').get().n,before)
  assert.equal(db.prepare('SELECT count(*) n FROM schema_migrations').get().n,MIGRATION_VERSION)
  db.close();fs.rmSync(dir,{recursive:true,force:true})
})

test('real XLSX builder exports lead rows, values, filters, and hyperlinks',async()=>{
  const wb=buildLeadWorkbook([{score:88,need_score:90,contactability_score:70,activity_score:45,confidence_score:80,name:'Луна',city:'Саратов',website:'https://luna.ru',sourceUrls:['https://source.example/luna'],scoreReasons:['verified evidence']}])
  const buffer=await wb.xlsx.writeBuffer(),loaded=new ExcelJS.Workbook();await loaded.xlsx.load(buffer)
  const sheet=loaded.getWorksheet(1)
  assert.equal(sheet.rowCount,2)
  assert.equal(sheet.getCell('F2').value,'Луна')
  assert.deepEqual(sheet.getCell('J2').value,{text:'https://luna.ru',hyperlink:'https://luna.ru'})
  assert.equal(sheet.views[0].ySplit,1)
  assert.ok(sheet.autoFilter)
})

test('outreach queue validates destinations, deduplicates leads, and supports mock SMTP',async()=>{
  const lead={id:1,name:'Луна',vk:'https://vk.com/rtrg?p=x',email:'hello@luna.ru',website_status:WEBSITE.NONE_LIKELY}
  assert.deepEqual(bestDestination(lead,'best',false),{channel:'email',destination:'hello@luna.ru',capability:'ASSISTED_OPEN'})
  assert.equal(buildCampaignItems([lead,lead],{smtpConfigured:true}).length,1)
  const sent=await sendSmtp({fromEmail:'sender@example.org'},{to:'hello@luna.ru',subject:'Test',text:'Hello'},{mock:true})
  assert.ok(sent.messageId)
})

test('deterministic messages and follow-up dates still work without external services',()=>{
  const lead={name:'Луна',websiteStatus:WEBSITE.NONE_LIKELY}
  assert.match(fallbackMessage(lead),/Луна/)
  assert.match(fallbackMessage(lead,true),/Возвращаюсь/)
  const now=new Date('2026-08-10T12:00:00Z')
  assert.equal(isFollowUpDue('2026-08-10',now),true)
  assert.equal(isFollowUpDue('2026-08-11',now),false)
})
