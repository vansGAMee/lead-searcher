import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import Database from 'better-sqlite3'
import { fileURLToPath } from 'node:url'
import { dataDir, db, dbPath, exportDir, rowToLead, upsertLead } from './db.js'
import { enrichFromBrave, inspectWebsite, resolveCity, search2gis, searchOsm } from './collectors.js'
import { dedupeLeads, fallbackMessage, isFollowUpDue, normalizeEmail, normalizeUrl, normalizeWebsite, scoreLead } from './logic.js'
import { buildLeadWorkbook } from './export.js'
import { bestDestination, buildCampaignItems, sendSmtp, verifySmtp } from './outreach.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
for (const line of fs.existsSync(path.join(root,'.env')) ? fs.readFileSync(path.join(root,'.env'),'utf8').split(/\r?\n/) : []) {
  const match = line.match(/^\s*([^#=]+)=(.*)$/); if (match && !process.env[match[1].trim()]) process.env[match[1].trim()] = match[2].trim()
}
const app = express(); const port = Number(process.env.PORT || 8787)
app.use(express.json({ limit: '2mb' }))

for (const row of db.prepare('SELECT * FROM leads').all()) {
  const lead = rowToLead(row)
  const contacts = { vk: normalizeUrl(lead.vk,'vk'), telegram: normalizeUrl(lead.telegram,'telegram'), whatsapp: normalizeUrl(lead.whatsapp,'whatsapp'), max_url: normalizeUrl(lead.max_url,'max'),email:normalizeEmail(lead.email) }
  const scored = scoreLead({ ...lead, ...contacts, maxUrl: contacts.max_url, websiteStatus: lead.website_status, activityStatus: lead.activity_status, verificationState: lead.verification_state, sourceCount: lead.source_count })
  db.prepare('UPDATE leads SET vk=@vk,telegram=@telegram,whatsapp=@whatsapp,max_url=@max_url,email=@email,score=@score,score_reasons=@reasons,need_score=@need,contactability_score=@contactability,activity_score=@activity,confidence_score=@confidence WHERE id=@id').run({ ...contacts, score:scored.score, reasons:JSON.stringify(scored.reasons),need:scored.needScore,contactability:scored.contactabilityScore,activity:scored.activityScore,confidence:scored.confidenceScore,id:lead.id })
}

const jobStmt = db.prepare('SELECT * FROM jobs WHERE id=?')
const updateJob = (id, patch) => {
  const keys = Object.keys(patch); if (!keys.length) return
  db.prepare(`UPDATE jobs SET ${keys.map(k => `${k}=@${k}`).join(',')},updated_at=CURRENT_TIMESTAMP WHERE id=@id`).run({ id, ...patch })
}
const jobView = row => row && ({ ...row, niches: JSON.parse(row.niches || '[]'), errors: JSON.parse(row.errors || '[]'),diagnostics:JSON.parse(row.diagnostics||'{}'),cityContext:JSON.parse(row.city_context||'{}'), cancelRequested: Boolean(row.cancel_requested) })
const eventClients=new Map()
function emitJobEvent(jobId,type,payload={}){
  const info=db.prepare('INSERT INTO search_events(job_id,type,lead_id,source_id,channel,payload) VALUES (?,?,?,?,?,?)').run(jobId,type,payload.leadId||null,payload.sourceId||null,payload.channel||null,JSON.stringify(payload))
  updateJob(jobId,{events_count:db.prepare('SELECT count(*) n FROM search_events WHERE job_id=?').get(jobId).n})
  const event={id:Number(info.lastInsertRowid),type,timestamp:new Date().toISOString(),...payload},message=`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`
  for(const client of eventClients.get(jobId)||[])client.write(message)
}
function readSetting(key,fallback=null){const row=db.prepare('SELECT value FROM settings WHERE key=?').get(key);if(!row)return fallback;try{return JSON.parse(row.value)}catch{return row.value}}
async function getCityContext(input){
  const cached=db.prepare('SELECT * FROM city_cache WHERE input=?').get(input.toLocaleLowerCase('ru'))
  if(cached)return {input,normalizedName:cached.normalized_name,region:cached.region,country:'RU',bbox:JSON.parse(cached.bbox),center:JSON.parse(cached.center||'null'),sourceIds:JSON.parse(cached.source_ids||'{}')}
  const context=await resolveCity(input);db.prepare('INSERT OR REPLACE INTO city_cache(input,normalized_name,region,bbox,center,source_ids) VALUES (?,?,?,?,?,?)').run(input.toLocaleLowerCase('ru'),context.normalizedName,context.region,JSON.stringify(context.bbox),JSON.stringify(context.center),JSON.stringify(context.sourceIds));return context
}

async function runSearch(id, input) {
  const errors = [],diagnostics={osm:{status:'PENDING'},twoGis:{status:(input.twoGisKey||process.env.TWO_GIS_API_KEY)?'PENDING':'KEY_MISSING'},brave:{status:process.env.BRAVE_SEARCH_API_KEY?'PENDING':'KEY_MISSING'},vk:{status:process.env.VK_API_TOKEN?'CONFIGURED':'CONFIG_NEEDED'}}
  updateJob(id,{status:'SEARCHING',phase:'DISCOVER',diagnostics:JSON.stringify(diagnostics)});emitJobEvent(id,'job.stage',{stage:'DISCOVER'})
  let candidates=[],cityContext
  try{cityContext=await getCityContext(input.city);updateJob(id,{city_context:JSON.stringify(cityContext)});emitJobEvent(id,'city.resolved',{sourceId:'nominatim',city:cityContext.normalizedName,bbox:cityContext.bbox})}
  catch(e){errors.push(String(e.message||e));return updateJob(id,{status:'FAILED',phase:'FAILED',errors:JSON.stringify(errors)})}
  try { const osm=await searchOsm(cityContext,input.niches,input.maxResults);candidates.push(...osm);diagnostics.osm={status:'CONNECTED',count:osm.length,detail:'resolved city bbox applied'};for(const lead of osm)emitJobEvent(id,'lead.discovered',{sourceId:'osm',name:lead.name,city:lead.city});updateJob(id,{found:candidates.length,sources:candidates.length,diagnostics:JSON.stringify(diagnostics)}) }
  catch(e){errors.push(String(e.message||e));diagnostics.osm={status:'ERROR',error:String(e.message||e)};updateJob(id,{errors:JSON.stringify(errors),diagnostics:JSON.stringify(diagnostics)})}
  if(jobStmt.get(id)?.cancel_requested)return updateJob(id,{status:'CANCELLED',phase:'CANCELLED'})
  try { const key=input.twoGisKey||process.env.TWO_GIS_API_KEY||'';if(key){const two=await search2gis(cityContext.normalizedName,input.niches,key,input.maxResults);candidates.push(...two);diagnostics.twoGis={status:'CONNECTED',count:two.length,detail:'city query + no-site/all passes'};for(const lead of two)emitJobEvent(id,'lead.discovered',{sourceId:'2gis',name:lead.name,city:lead.city});updateJob(id,{found:candidates.length,sources:candidates.length,diagnostics:JSON.stringify(diagnostics)})} }
  catch(e){errors.push(String(e.message||e));diagnostics.twoGis={status:'LIMITED',error:String(e.message||e)};updateJob(id,{errors:JSON.stringify(errors),diagnostics:JSON.stringify(diagnostics)})}
  updateJob(id,{phase:'NORMALIZE'});emitJobEvent(id,'job.stage',{stage:'NORMALIZE'})
  const rawCount=candidates.length;candidates=dedupeLeads(candidates).slice(0,input.maxResults)
  updateJob(id,{phase:'MERGE',total:candidates.length,found:candidates.length});emitJobEvent(id,'lead.merge.completed',{sourceId:'identity',rawCount,mergedCount:candidates.length})
  const concurrency=Math.max(1,Math.min(Number(input.concurrency||8),16)),braveKey=process.env.BRAVE_SEARCH_API_KEY||'',braveBudget=input.profile==='FAST'?0:input.profile==='DEEP'?40:15;let cursor=0,done=0,braveUsed=0,jobContacts=0,jobVerified=0
  async function worker() {
    while (cursor < candidates.length) {
      if (jobStmt.get(id)?.cancel_requested) return
      let lead=candidates[cursor++]
      try {
        updateJob(id,{status:'ENRICHING',phase:'DISCOVER_WEBSITES'});emitJobEvent(id,'lead.website.discovery.started',{sourceId:'pipeline',name:lead.name})
        if(braveKey&&braveUsed<braveBudget&&(!lead.website||![lead.vk,lead.telegram,lead.phone,lead.email].some(Boolean))){braveUsed++;try{lead=await enrichFromBrave(lead,braveKey);diagnostics.brave={status:'CONNECTED',queries:braveUsed}}catch(e){diagnostics.brave={status:'ERROR',error:String(e.message||e)}}}
        updateJob(id,{phase:'VERIFY_WEBSITES'});const checked=await inspectWebsite(lead,Math.max(3000,Math.min(Number(input.timeout||10000),30000)))
        emitJobEvent(id,'lead.website.checked',{sourceId:'http',name:lead.name,status:checked.websiteStatus,technicalStatus:checked.websiteTechnicalStatus})
        updateJob(id,{phase:'DISCOVER_CONTACTS'});for(const channel of ['vk','telegram','whatsapp','maxUrl','phone','email'])if(checked[channel])emitJobEvent(id,'lead.contact.found',{sourceId:checked.website?'website':'source',channel:channel==='maxUrl'?'max':channel,name:lead.name})
        updateJob(id,{phase:'VERIFY_CONTACTS'});emitJobEvent(id,'lead.contacts.verified',{sourceId:'normalizer',name:lead.name,contactable:['vk','telegram','whatsapp','maxUrl','phone','email'].some(channel=>Boolean(checked[channel]))})
        updateJob(id,{phase:'CHECK_ACTIVITY'});emitJobEvent(id,'lead.activity.checked',{sourceId:'source_evidence',name:lead.name,status:checked.activityStatus||'UNKNOWN'})
        updateJob(id,{phase:'SCORE'});const weights=readSetting('score_weights',{need:.45,contactability:.30,activity:.15,confidence:.10}),scored=scoreLead(checked,weights)
        const best=bestDestination(checked,'best',Boolean(readSetting('smtp_config',null)?.host)),leadId=upsertLead({...checked,...scored,score:scored.score,scoreReasons:scored.reasons,bestChannel:best.channel})
        for(const evidence of [...(checked.contactEvidence||[]),...(checked.websiteEvidence||[])])db.prepare('INSERT INTO evidence(lead_id,field,value,normalized_value,source_type,source_url,confidence,metadata) VALUES (?,?,?,?,?,?,?,?)').run(leadId,evidence.field||'website',evidence.value||'',evidence.value||'',evidence.sourceType||'',evidence.sourceUrl||'',evidence.confidence||0,JSON.stringify(evidence))
        if(scored.contactabilityScore>0)jobContacts++
        if(checked.verificationState==='VERIFIED')jobVerified++
        done++;emitJobEvent(id,'lead.ready',{leadId,sourceId:'score',name:lead.name,opportunityScore:scored.score,contactable:scored.contactabilityScore>0})
      } catch(e) {
        const reason=String(e.message||e);errors.push(`${lead.name}: ${reason}`);done++;emitJobEvent(id,'lead.failed',{sourceId:'pipeline',name:lead.name,status:'ERROR',error:reason})
      }
      updateJob(id,{websites:done,verified:jobVerified,contacts:jobContacts,phase:'SCORE',errors:JSON.stringify(errors),diagnostics:JSON.stringify(diagnostics)})
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length || 1) }, worker))
  if(jobStmt.get(id)?.cancel_requested){updateJob(id,{status:'CANCELLED',phase:'CANCELLED'});emitJobEvent(id,'job.cancelled',{})}
  else{updateJob(id,{status:candidates.length||!errors.length?'DONE':'FAILED',phase:'READY',errors:JSON.stringify(errors),diagnostics:JSON.stringify(diagnostics)});emitJobEvent(id,'job.ready',{count:candidates.length})}
}

function providerStatus(){const smtp=readSetting('smtp_config',{});return[
  {id:'osm',name:'OSM / Overpass',status:'CONNECTED',capabilities:['discovery','source contacts','city bbox']},
  {id:'2gis',name:'2GIS',status:process.env.TWO_GIS_API_KEY?'CONFIGURED':'KEY_MISSING',capabilities:['discovery','no-site pass','contacts with permission']},
  {id:'brave',name:'Brave Search',status:process.env.BRAVE_SEARCH_API_KEY?'CONFIGURED':'KEY_MISSING',capabilities:['website discovery','social discovery']},
  {id:'vk',name:'VK',status:process.env.VK_API_TOKEN?'CONFIGURED':'CONFIG_NEEDED',capabilities:['public community validation','direct send only with supported permission']},
  {id:'ai',name:'AI',status:process.env.AI_API_KEY?'CONFIGURED':'OFF',capabilities:['optional personalization']},
  {id:'smtp',name:'SMTP',status:smtp.host&&smtp.username?'CONFIGURED':'CONFIG_NEEDED',capabilities:['direct email','connection test']}
]}
app.get('/api/health', (_,res) => res.json({ ok: true, database: dbPath,providers:providerStatus() }))
app.get('/api/providers',(_,res)=>res.json(providerStatus()))
app.post('/api/providers/:id/test',async(req,res)=>{try{
  if(req.params.id==='osm'){const context=await getCityContext(String(req.body.city||'Саратов'));return res.json({ok:true,detail:`${context.normalizedName}: bbox resolved`})}
  if(req.params.id==='smtp'){const config=readSetting('smtp_config',{});if(!config.host)return res.status(400).json({error:'SMTP не настроен'});await verifySmtp(config);if(req.body.to){const to=normalizeEmail(req.body.to);if(!to)return res.status(400).json({error:'Некорректный адрес тестового письма'});await sendSmtp(config,{to,subject:'Lead Scanner SMTP test',text:'SMTP connection and delivery path are configured.'})}return res.json({ok:true,detail:req.body.to?'CONNECTION + TEST MESSAGE OK':'CONNECTION OK'})}
  const provider=providerStatus().find(x=>x.id===req.params.id);if(!provider||['KEY_MISSING','CONFIG_NEEDED','OFF'].includes(provider.status))return res.status(400).json({error:`${provider?.status||'UNKNOWN'}`});res.json({ok:true,status:provider.status})
}catch(e){res.status(502).json({error:e.message})}})
app.post('/api/search', (req,res) => {
  const input = { city: String(req.body.city || '').trim(), niches: Array.isArray(req.body.niches) ? req.body.niches : [], maxResults: Math.max(1, Math.min(Number(req.body.maxResults || 200),1000)), concurrency: req.body.concurrency, timeout: req.body.timeout, twoGisKey: req.body.twoGisKey,profile:['FAST','BALANCED','DEEP'].includes(req.body.profile)?req.body.profile:'BALANCED' }
  if (!input.city || !input.niches.length) return res.status(400).json({ error: 'Укажите город и хотя бы одну нишу' })
  const id = crypto.randomUUID(); db.prepare('INSERT INTO jobs (id,city,niches,status,phase) VALUES (?,?,?,?,?)').run(id,input.city,JSON.stringify(input.niches),'QUEUED','QUEUED')
  runSearch(id,input).catch(e => updateJob(id,{ status:'FAILED',phase:'FAILED',errors:JSON.stringify([String(e.message||e)]) })); res.status(202).json({ id })
})
app.get('/api/jobs/:id', (req,res) => { const row=jobStmt.get(req.params.id); row ? res.json(jobView(row)) : res.status(404).json({error:'Задание не найдено'}) })
app.post('/api/jobs/:id/cancel', (req,res) => { updateJob(req.params.id,{cancel_requested:1}); res.json({ok:true}) })
app.delete('/api/jobs/:id',(req,res)=>{if(!jobStmt.get(req.params.id))return res.status(404).json({error:'Задание не найдено'});const tx=db.transaction(()=>{db.prepare('DELETE FROM search_events WHERE job_id=?').run(req.params.id);db.prepare('DELETE FROM jobs WHERE id=?').run(req.params.id)});tx();res.json({ok:true})})
app.get('/api/jobs/:id/events',(req,res)=>{if(!jobStmt.get(req.params.id))return res.status(404).end();res.setHeader('Content-Type','text/event-stream');res.setHeader('Cache-Control','no-cache');res.setHeader('Connection','keep-alive');res.flushHeaders();const after=Number(req.headers['last-event-id']||req.query.after||0);for(const row of db.prepare('SELECT * FROM search_events WHERE job_id=? AND id>? ORDER BY id LIMIT 250').all(req.params.id,after)){res.write(`id: ${row.id}\ndata: ${JSON.stringify({id:row.id,type:row.type,timestamp:row.created_at,...JSON.parse(row.payload||'{}')})}\n\n`)}if(!eventClients.has(req.params.id))eventClients.set(req.params.id,new Set());eventClients.get(req.params.id).add(res);const keep=setInterval(()=>res.write(': keepalive\n\n'),15000);req.on('close',()=>{clearInterval(keep);eventClients.get(req.params.id)?.delete(res)})})

app.get('/api/settings',(_,res)=>{const rows=db.prepare('SELECT key,value FROM settings').all(),settings={};for(const row of rows){try{settings[row.key]=JSON.parse(row.value)}catch{settings[row.key]=row.value}}if(settings.smtp_config?.password)settings.smtp_config={...settings.smtp_config,password:'••••••••'};res.json(settings)})
app.put('/api/settings',(req,res)=>{
  const clean={}
  if(['FAST','BALANCED','DEEP'].includes(req.body.search_profile))clean.search_profile=req.body.search_profile
  if(req.body.max_results!==undefined)clean.max_results=Math.max(1,Math.min(Number(req.body.max_results)||200,1000))
  if(req.body.concurrency!==undefined)clean.concurrency=Math.max(1,Math.min(Number(req.body.concurrency)||8,16))
  if(req.body.timeout!==undefined)clean.timeout=Math.max(1000,Math.min(Number(req.body.timeout)||8000,30000))
  if(req.body.minimum_opportunity!==undefined)clean.minimum_opportunity=Math.max(0,Math.min(Number(req.body.minimum_opportunity)||0,100))
  if(req.body.follow_up_days!==undefined)clean.follow_up_days=Math.max(1,Math.min(Number(req.body.follow_up_days)||3,60))
  if(['OFF','LOW_COST','QUALITY'].includes(req.body.ai_mode))clean.ai_mode=req.body.ai_mode
  if(req.body.score_weights&&typeof req.body.score_weights==='object'){
    const raw=['need','contactability','activity','confidence'].map(key=>Math.max(0,Number(req.body.score_weights[key])||0)),sum=raw.reduce((a,b)=>a+b,0)
    if(sum>0)clean.score_weights={need:raw[0]/sum,contactability:raw[1]/sum,activity:raw[2]/sum,confidence:raw[3]/sum}
  }
  if(req.body.smtp_config&&typeof req.body.smtp_config==='object'){
    const old=readSetting('smtp_config',{}),input=req.body.smtp_config
    clean.smtp_config={host:String(input.host||'').trim(),port:Math.max(1,Math.min(Number(input.port)||587,65535)),secure:Boolean(input.secure),username:String(input.username||'').trim(),password:input.password==='••••••••'?(old.password||''):String(input.password||''),fromEmail:normalizeEmail(input.fromEmail)||normalizeEmail(input.username),fromName:String(input.fromName||'').slice(0,100)}
  }
  const stmt=db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)'),tx=db.transaction(()=>{for(const [key,value] of Object.entries(clean))stmt.run(key,JSON.stringify(value))});tx();res.json({ok:true,settings:clean})
})

function leadFilter(query) {
  const clauses=[], params=[]
  if (query.city) { clauses.push('city=?'); params.push(query.city) }
  if (query.niche) { clauses.push('niche=?'); params.push(query.niche) }
  if (query.score) { clauses.push('score>=?'); params.push(Number(query.score)) }
  if (query.needScore) { clauses.push('need_score>=?'); params.push(Number(query.needScore)) }
  if (query.contactabilityScore) { clauses.push('contactability_score>=?'); params.push(Number(query.contactabilityScore)) }
  if (query.confidenceScore) { clauses.push('confidence_score>=?'); params.push(Number(query.confidenceScore)) }
  if (query.websiteStatus) { clauses.push('website_status=?'); params.push(query.websiteStatus) }
  if (query.contact === 'phone') clauses.push("phone<>''"); if (query.contact === 'telegram') clauses.push("telegram<>''"); if (query.contact === 'vk') clauses.push("vk<>''");if(query.contact==='email')clauses.push("email<>''");if(query.contact==='whatsapp')clauses.push("whatsapp<>''")
  if(query.activity){clauses.push('activity_status=?');params.push(query.activity)}
  if (query.status) { clauses.push('outreach_status=?'); params.push(query.status) }
  if (query.active === 'true') clauses.push("activity_status IN ('ACTIVE','LIKELY_ACTIVE')")
  if (query.verified === 'true') clauses.push("verification_state='VERIFIED'")
  if(query.followUpDue==='true')clauses.push("next_follow_up<>'' AND datetime(next_follow_up)<=datetime('now')")
  if(query.source){clauses.push('source_urls LIKE ?');params.push(`%${query.source}%`)}
  if(query.preset==='best'){clauses.push("score>=? AND (phone<>'' OR email<>'' OR vk<>'' OR telegram<>'' OR whatsapp<>'' OR max_url<>'') AND activity_status NOT IN ('CLOSED','LIKELY_CLOSED')");params.push(Math.max(0,Math.min(Number(readSetting('minimum_opportunity',55))||55,100)))}
  if(query.preset==='no_vk')clauses.push("website_status IN ('NO_SITE_CONFIRMED','NO_SITE_LIKELY') AND vk<>''")
  if(query.preset==='no_contact')clauses.push("website_status IN ('NO_SITE_CONFIRMED','NO_SITE_LIKELY') AND (phone<>'' OR email<>'' OR vk<>'' OR telegram<>'' OR whatsapp<>'' OR max_url<>'')")
  if(query.preset==='bad_site')clauses.push("website_status IN ('FOUND_BROKEN','FOUND_POOR','PARKED')")
  if(query.preset==='vk_first')clauses.push("vk<>''")
  if(query.preset==='email_first')clauses.push("email<>''")
  if(query.preset==='followup')clauses.push("next_follow_up<>'' AND datetime(next_follow_up)<=datetime('now')")
  if (query.q) { clauses.push('(name LIKE ? OR address LIKE ?)'); params.push(`%${query.q}%`,`%${query.q}%`) }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params }
}
function sortSql(sort) { return sort === 'newest' ? 'updated_at DESC' : sort === 'contacts' ? "((phone<>'')+(email<>'')+(vk<>'')+(telegram<>'')+(whatsapp<>'')) DESC, score DESC" : sort==='contactability'?'contactability_score DESC,score DESC':sort==='need'?'need_score DESC,confidence_score DESC':sort==='confidence'?'confidence_score DESC,score DESC':sort==='activity'?'activity_score DESC,score DESC':'score DESC, updated_at DESC' }
app.get('/api/leads', (req,res) => { const f=leadFilter(req.query); res.json(db.prepare(`SELECT * FROM leads ${f.where} ORDER BY ${sortSql(req.query.sort)}`).all(...f.params).map(rowToLead)) })
app.get('/api/leads/:id', (req,res) => { const row=db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id); row ? res.json(rowToLead(row)) : res.status(404).json({error:'Лид не найден'}) })
app.patch('/api/leads/:id', (req,res) => {
  const allowed={ outreachStatus:'outreach_status', contactedAt:'contacted_at', nextFollowUp:'next_follow_up', notes:'notes', firstMessage:'first_message', followUpCount:'follow_up_count',lastContactAt:'last_contact_at',contactChannel:'contact_channel',lastMessage:'last_message' }
  const patch=Object.entries(req.body).filter(([k])=>allowed[k]); if (!patch.length) return res.json({ok:true})
  const values={ id:req.params.id }; db.prepare(`UPDATE leads SET ${patch.map(([k])=>`${allowed[k]}=@${k}`).join(',')},updated_at=CURRENT_TIMESTAMP WHERE id=@id`).run(Object.assign(values,Object.fromEntries(patch)))
  res.json(rowToLead(db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id)))
})
app.post('/api/leads/:id/message', (req,res) => {
  const lead=rowToLead(db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id)); if(!lead)return res.status(404).json({error:'Лид не найден'})
  const kind=req.body.kind==='followup'?'followup':'first'; const text=req.body.text || fallbackMessage({ ...lead, websiteStatus: lead.website_status },kind==='followup')
  if(kind==='followup'&&['REPLIED','NOT_INTERESTED','DO_NOT_CONTACT','WON'].includes(lead.outreach_status)&&!req.body.override)return res.status(409).json({error:'Follow-up blocked for current lead status'})
  db.prepare('INSERT INTO messages (lead_id,kind,text,channel) VALUES (?,?,?,?)').run(lead.id,kind,text,req.body.channel||'')
  if(kind==='first') db.prepare('UPDATE leads SET first_message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(text,lead.id)
  else db.prepare('UPDATE leads SET last_message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(text,lead.id)
  res.json({text,kind})
})
app.get('/api/leads/:id/best-action',(req,res)=>{const lead=rowToLead(db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id));if(!lead)return res.status(404).json({error:'Лид не найден'});const smtp=readSetting('smtp_config',{}),action=bestDestination(lead,req.query.strategy||'best',Boolean(smtp.host&&smtp.username));res.json({...action,message:lead.first_message||fallbackMessage({...lead,websiteStatus:lead.website_status})})})
app.get('/api/followups', (_,res) => { const rows=db.prepare("SELECT * FROM leads WHERE next_follow_up IS NOT NULL AND next_follow_up<>'' ORDER BY next_follow_up").all().map(rowToLead); res.json(rows.filter(x=>isFollowUpDue(x.next_follow_up))) })

app.get('/api/campaigns',(_,res)=>res.json(db.prepare('SELECT * FROM campaigns ORDER BY created_at DESC').all()))
app.post('/api/campaigns',(req,res)=>{const leadIds=[...new Set((req.body.leadIds||[]).map(Number).filter(Boolean))].slice(0,100);if(!leadIds.length)return res.status(400).json({error:'Выберите лиды'});const leads=db.prepare(`SELECT * FROM leads WHERE id IN (${leadIds.map(()=>'?').join(',')})`).all(...leadIds).map(rowToLead),smtp=readSetting('smtp_config',{}),items=buildCampaignItems(leads,{strategy:req.body.strategy||'best',smtpConfigured:Boolean(smtp.host&&smtp.username)}),id=crypto.randomUUID(),name=String(req.body.name||`${req.body.city||''} campaign`).slice(0,100);const tx=db.transaction(()=>{db.prepare('INSERT INTO campaigns(id,name,city,filter_snapshot,channel_strategy,message_version) VALUES (?,?,?,?,?,?)').run(id,name,req.body.city||'',JSON.stringify(req.body.filterSnapshot||{}),req.body.strategy||'best','v1');const stmt=db.prepare('INSERT OR IGNORE INTO campaign_items(campaign_id,lead_id,capability,destination,message,status) VALUES (?,?,?,?,?,?)');for(const item of items)stmt.run(id,item.leadId,item.capability,item.destination,item.message,item.capability==='UNSENDABLE'?'UNSENDABLE':'QUEUED')});tx();res.status(201).json({id,name,dryRun:true,total:items.length,direct:items.filter(x=>x.capability==='DIRECT_EMAIL').length,assisted:items.filter(x=>x.capability==='ASSISTED_OPEN').length,unsendable:items.filter(x=>x.capability==='UNSENDABLE').length,sample:items.slice(0,5)})})
app.get('/api/campaigns/:id',(req,res)=>{const campaign=db.prepare('SELECT * FROM campaigns WHERE id=?').get(req.params.id);if(!campaign)return res.status(404).json({error:'Campaign not found'});res.json({...campaign,items:db.prepare('SELECT ci.*,l.name FROM campaign_items ci JOIN leads l ON l.id=ci.lead_id WHERE campaign_id=? ORDER BY ci.id').all(req.params.id)})})
async function runCampaign(id){const smtp=readSetting('smtp_config',{}),delay=Math.max(1000,Number(readSetting('outreach_delay_ms',3000)));db.prepare("UPDATE campaigns SET status='RUNNING',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(id);for(const item of db.prepare("SELECT ci.*,l.name FROM campaign_items ci JOIN leads l ON l.id=ci.lead_id WHERE campaign_id=? AND ci.status='QUEUED' ORDER BY ci.id").all(id)){const campaign=db.prepare('SELECT status FROM campaigns WHERE id=?').get(id);if(!campaign||['PAUSED','STOPPED'].includes(campaign.status))return;if(item.capability!=='DIRECT_EMAIL'){db.prepare("UPDATE campaign_items SET status='ASSISTED' WHERE id=?").run(item.id);continue}try{await sendSmtp(smtp,{to:item.destination,subject:`Сайт для ${item.name}`,text:item.message});db.prepare("UPDATE campaign_items SET status='SENT',attempts=attempts+1,sent_at=CURRENT_TIMESTAMP WHERE id=?").run(item.id);db.prepare("UPDATE campaigns SET sent_count=sent_count+1 WHERE id=?").run(id);db.prepare("UPDATE leads SET outreach_status='CONTACTED',contacted_at=CURRENT_TIMESTAMP,last_contact_at=CURRENT_TIMESTAMP,contact_channel='email',last_message=? WHERE id=?").run(item.message,item.lead_id);db.prepare('INSERT INTO outreach_attempts(lead_id,campaign_id,channel,capability,destination,message,status) VALUES (?,?,?,?,?,?,?)').run(item.lead_id,id,'email','DIRECT_EMAIL',item.destination,item.message,'SENT')}catch(e){db.prepare("UPDATE campaign_items SET status='FAILED',attempts=attempts+1,last_error=? WHERE id=?").run(String(e.message||e),item.id);db.prepare('INSERT INTO outreach_attempts(lead_id,campaign_id,channel,capability,destination,message,status,error) VALUES (?,?,?,?,?,?,?,?)').run(item.lead_id,id,'email','DIRECT_EMAIL',item.destination,item.message,'FAILED',String(e.message||e))}await new Promise(resolve=>setTimeout(resolve,delay))}db.prepare("UPDATE campaigns SET status='DONE',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(id)}
app.post('/api/campaigns/:id/start',(req,res)=>{const campaign=db.prepare('SELECT * FROM campaigns WHERE id=?').get(req.params.id);if(!campaign)return res.status(404).json({error:'Campaign not found'});const direct=db.prepare("SELECT count(*) n FROM campaign_items WHERE campaign_id=? AND capability='DIRECT_EMAIL'").get(req.params.id).n;if(direct&&!readSetting('smtp_config',{}).host)return res.status(409).json({error:'SMTP CONFIG NEEDED'});runCampaign(req.params.id).catch(console.error);res.status(202).json({ok:true})})
app.post('/api/campaigns/:id/:action',(req,res)=>{if(!['pause','stop','retry'].includes(req.params.action))return res.status(404).end();if(req.params.action==='retry'){db.prepare("UPDATE campaign_items SET status='QUEUED',last_error=NULL WHERE campaign_id=? AND status='FAILED' AND attempts<3").run(req.params.id);runCampaign(req.params.id).catch(console.error);return res.status(202).json({ok:true})}db.prepare('UPDATE campaigns SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(req.params.action==='pause'?'PAUSED':'STOPPED',req.params.id);res.json({ok:true})})
app.delete('/api/campaigns/:id',(req,res)=>{const tx=db.transaction(()=>{db.prepare('DELETE FROM campaign_items WHERE campaign_id=?').run(req.params.id);db.prepare('DELETE FROM campaigns WHERE id=?').run(req.params.id)});tx();res.json({ok:true})})
app.get('/api/stats', (_,res) => {
  const one=q=>db.prepare(q).get().n, grouped=(column)=>db.prepare(`SELECT ${column} label,count(*) value FROM leads GROUP BY ${column} ORDER BY value DESC LIMIT 6`).all()
  res.json({
    totalScanned:one('SELECT coalesce(sum(sources),0) n FROM jobs'), found:one('SELECT count(*) n FROM leads'), verified:one("SELECT count(*) n FROM leads WHERE verification_state='VERIFIED'"),
    noWebsite:one("SELECT count(*) n FROM leads WHERE website_status IN ('NO_SITE_LIKELY','NO_SITE_CONFIRMED')"), contactable:one("SELECT count(*) n FROM leads WHERE phone<>'' OR email<>'' OR vk<>'' OR telegram<>'' OR whatsapp<>''"),
    withVk:one("SELECT count(*) n FROM leads WHERE vk<>''"), withTelegram:one("SELECT count(*) n FROM leads WHERE telegram<>''"), withPhone:one("SELECT count(*) n FROM leads WHERE phone<>''"), highPriority:one('SELECT count(*) n FROM leads WHERE score>=70'),
    contacted:one("SELECT count(*) n FROM leads WHERE outreach_status<>'NEW'"), won:one("SELECT count(*) n FROM leads WHERE outreach_status='WON'"), followUpDue:db.prepare("SELECT next_follow_up FROM leads WHERE next_follow_up IS NOT NULL AND next_follow_up<>''").all().filter(x=>isFollowUpDue(x.next_follow_up)).length,
    categories:grouped('niche'), quality:[{label:'HIGH 70+',value:one('SELECT count(*) n FROM leads WHERE score>=70')},{label:'WARM 50–69',value:one('SELECT count(*) n FROM leads WHERE score>=50 AND score<70')},{label:'LOW <50',value:one('SELECT count(*) n FROM leads WHERE score<50')}],
    websites:[{label:'NO SITE',value:one("SELECT count(*) n FROM leads WHERE website_status IN ('NO_SITE_LIKELY','NO_SITE_CONFIRMED')")},{label:'BAD/BROKEN',value:one("SELECT count(*) n FROM leads WHERE website_status IN ('FOUND_BROKEN','FOUND_POOR','PARKED')")},{label:'WORKING',value:one("SELECT count(*) n FROM leads WHERE website_status='FOUND_WORKING'")},{label:'TIMEOUT',value:one("SELECT count(*) n FROM leads WHERE website_status='TIMEOUT'")}],
    channels:[{label:'PHONE',value:one("SELECT count(*) n FROM leads WHERE phone<>''")},{label:'VK',value:one("SELECT count(*) n FROM leads WHERE vk<>''")},{label:'TG',value:one("SELECT count(*) n FROM leads WHERE telegram<>''")},{label:'EMAIL',value:one("SELECT count(*) n FROM leads WHERE email<>''")}],
    funnel:[{label:'FOUND',value:one('SELECT count(*) n FROM leads')},{label:'VERIFIED',value:one("SELECT count(*) n FROM leads WHERE verification_state='VERIFIED'")},{label:'CONTACTABLE',value:one("SELECT count(*) n FROM leads WHERE contactability_score>0")},{label:'CONTACTED',value:one("SELECT count(*) n FROM leads WHERE outreach_status<>'NEW'")},{label:'REPLIED',value:one("SELECT count(*) n FROM leads WHERE outreach_status='REPLIED'")},{label:'INTERESTED',value:one("SELECT count(*) n FROM leads WHERE outreach_status='INTERESTED'")},{label:'WON',value:one("SELECT count(*) n FROM leads WHERE outreach_status='WON'")}],
    sources:[{label:'OSM',value:one("SELECT count(*) n FROM leads WHERE source_urls LIKE '%openstreetmap.org%'")},{label:'2GIS',value:one("SELECT count(*) n FROM leads WHERE source_urls LIKE '%2gis.ru%'")},{label:'WEBSITE',value:one("SELECT count(*) n FROM leads WHERE website<>''")}]
  })
})

app.get('/api/export.xlsx', async (req,res,next) => { try {
  const f=leadFilter(req.query), leads=db.prepare(`SELECT * FROM leads ${f.where} ORDER BY ${sortSql(req.query.sort)}`).all(...f.params).map(rowToLead)
  const wb=buildLeadWorkbook(leads)
  const name=`leads-${new Date().toISOString().slice(0,10)}.xlsx`, file=path.join(exportDir,name); await wb.xlsx.writeFile(file); res.download(file,name)
} catch(e){next(e)} })
app.get('/api/backup', (_,res) => { db.pragma('wal_checkpoint(TRUNCATE)'); res.download(dbPath,'lead-hunter-backup.sqlite') })
app.post('/api/restore',(_,res)=>res.status(410).json({error:'Destructive restore disabled. Use previewed database merge.'}))
function mergeDatabaseBuffer(buffer,apply=false){
  const temp=path.join(dataDir,`merge-${crypto.randomUUID()}.sqlite`);fs.writeFileSync(temp,buffer);let incoming
  try{incoming=new Database(temp,{readonly:true});if(!incoming.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='leads'").get())throw new Error('Missing leads table');const table=name=>Boolean(incoming.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)),incomingLeads=incoming.prepare('SELECT * FROM leads').all(),messages=table('messages')?incoming.prepare('SELECT * FROM messages').all():[],campaigns=table('campaigns')?incoming.prepare('SELECT * FROM campaigns').all():[],campaignItems=table('campaign_items')?incoming.prepare('SELECT * FROM campaign_items').all():[],current=db.prepare('SELECT * FROM leads').all(),matches=new Map();let duplicates=0
    for(const row of incomingLeads){const match=current.find(x=>(row.external_id&&x.external_id===row.external_id)||(row.phone&&x.phone===row.phone)||(String(x.name).toLocaleLowerCase('ru')===String(row.name).toLocaleLowerCase('ru')&&x.city===row.city&&x.address&&row.address&&x.address===row.address));if(match){duplicates++;matches.set(row.id,match.id)}}
    const preview={incomingLeads:incomingLeads.length,duplicates,newLeads:incomingLeads.length-duplicates,messages:messages.length,followUps:incomingLeads.filter(row=>row.next_follow_up||row.follow_up_count).length,campaigns:campaigns.length,applied:false}
    if(apply){const parse=(value,fallback=[])=>{try{return JSON.parse(value||JSON.stringify(fallback))}catch{return fallback}},campaignMap=new Map(),tx=db.transaction(()=>{
      for(const row of incomingLeads){let target=matches.get(row.id);if(!target){target=Number(upsertLead({externalId:row.external_id,name:row.name,city:row.city,niche:row.niche,address:row.address,lat:row.lat,lon:row.lon,website:row.website,websiteStatus:row.website_status,websiteReason:row.website_reason,phone:row.phone,email:row.email,vk:row.vk,telegram:row.telegram,whatsapp:row.whatsapp,maxUrl:row.max_url,activityStatus:row.activity_status,score:row.score,scoreReasons:parse(row.score_reasons),sourceUrls:parse(row.source_urls),sourceCount:row.source_count,verificationState:row.verification_state,needScore:row.need_score,contactabilityScore:row.contactability_score,activityScore:row.activity_score,confidenceScore:row.confidence_score,websiteTechnicalStatus:row.website_technical_status,websiteAbsenceConfidence:row.website_absence_confidence,identityConfidence:row.identity_confidence,contactEvidence:parse(row.contact_evidence),websiteEvidence:parse(row.website_evidence)}))}db.prepare('UPDATE leads SET outreach_status=?,first_message=coalesce(nullif(?,\'\'),first_message),contacted_at=coalesce(?,contacted_at),next_follow_up=coalesce(?,next_follow_up),follow_up_count=max(follow_up_count,?),notes=coalesce(nullif(?,\'\'),notes) WHERE id=?').run(row.outreach_status||'NEW',row.first_message||'',row.contacted_at||null,row.next_follow_up||null,row.follow_up_count||0,row.notes||'',target);matches.set(row.id,target)}
      for(const message of messages){const leadId=matches.get(message.lead_id);if(leadId&&!db.prepare('SELECT id FROM messages WHERE lead_id=? AND kind=? AND text=?').get(leadId,message.kind,message.text))db.prepare('INSERT INTO messages(lead_id,kind,text,channel,created_at) VALUES (?,?,?,?,?)').run(leadId,message.kind,message.text,message.channel,message.created_at)}
      for(const campaign of campaigns){let targetId=campaign.id;if(db.prepare('SELECT id FROM campaigns WHERE id=?').get(targetId))targetId=crypto.randomUUID();campaignMap.set(campaign.id,targetId);db.prepare('INSERT INTO campaigns(id,name,city,filter_snapshot,channel_strategy,message_version,status,sent_count,reply_count,interested_count,won_count,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(targetId,campaign.name,campaign.city,campaign.filter_snapshot||'{}',campaign.channel_strategy,campaign.message_version,campaign.status||'DRAFT',campaign.sent_count||0,campaign.reply_count||0,campaign.interested_count||0,campaign.won_count||0,campaign.created_at)}
      const insertItem=db.prepare('INSERT OR IGNORE INTO campaign_items(campaign_id,lead_id,capability,destination,message,status,attempts,last_error,sent_at) VALUES (?,?,?,?,?,?,?,?,?)');for(const item of campaignItems){const campaignId=campaignMap.get(item.campaign_id),leadId=matches.get(item.lead_id);if(campaignId&&leadId)insertItem.run(campaignId,leadId,item.capability||'UNSENDABLE',item.destination||'',item.message||'',item.status||'QUEUED',item.attempts||0,item.last_error||null,item.sent_at||null)}
    });tx();preview.applied=true}return preview
  }finally{incoming?.close();if(fs.existsSync(temp))fs.unlinkSync(temp)}
}
app.post('/api/data/merge',express.raw({type:'application/octet-stream',limit:'100mb'}),(req,res)=>{if(!Buffer.isBuffer(req.body)||req.body.length<100)return res.status(400).json({error:'Некорректный файл'});try{res.json(mergeDatabaseBuffer(req.body,req.query.apply==='true'))}catch(e){res.status(400).json({error:`Merge failed: ${e.message}`})}})
app.post('/api/data/clear',(req,res)=>{if(req.body.confirm!=='CLEAR LEADS')return res.status(400).json({error:'Type CLEAR LEADS'});const tx=db.transaction(()=>{for(const table of ['campaign_items','campaigns','outreach_attempts','messages','evidence','search_events','jobs','leads','data_conflicts'])db.prepare(`DELETE FROM ${table}`).run()});tx();res.json({ok:true,settingsPreserved:true})})
app.post('/api/data/reset',(req,res)=>{if(req.body.confirm!=='RESET ALL LOCAL DATA')return res.status(400).json({error:'Type RESET ALL LOCAL DATA'});const tx=db.transaction(()=>{for(const table of ['campaign_items','campaigns','outreach_attempts','messages','evidence','search_events','jobs','leads','data_conflicts','settings','city_cache'])db.prepare(`DELETE FROM ${table}`).run()});tx();res.json({ok:true})})
app.delete('/api/leads',(req,res)=>{const ids=[...new Set((req.body.ids||[]).map(Number).filter(Boolean))];if(!ids.length)return res.status(400).json({error:'No leads selected'});const slots=ids.map(()=>'?').join(','),tx=db.transaction(()=>{db.prepare(`DELETE FROM messages WHERE lead_id IN (${slots})`).run(...ids);db.prepare(`DELETE FROM evidence WHERE lead_id IN (${slots})`).run(...ids);db.prepare(`DELETE FROM leads WHERE id IN (${slots})`).run(...ids)});tx();res.json({ok:true,deleted:ids.length})})

const dist=path.join(root,'dist'); if(fs.existsSync(dist)){ app.use(express.static(dist)); app.get('*path',(_,res)=>res.sendFile(path.join(dist,'index.html'))) }
app.use((err,_,res,next)=>{ console.error(err); res.status(500).json({error:err.message||'Внутренняя ошибка'}) })
app.listen(port,'127.0.0.1',()=>console.log(`Lead Hunter: http://127.0.0.1:${port}`))
