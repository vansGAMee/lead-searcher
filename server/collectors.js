import * as cheerio from 'cheerio'
import { classifyWebsite, normalizeEmail, normalizeName, normalizePhone, normalizeUrl, normalizeWebsite, WEBSITE } from './logic.js'

const headers = { 'User-Agent': 'LocalLeadHunter/1.0 (single-user research tool; contact: local)' }
const nicheMap = {
  'Кафе': { amenity: ['cafe'], shop: [] }, 'Рестораны': { amenity: ['restaurant'], shop: [] },
  'Кофейни': { amenity: ['cafe'], shop: ['coffee'] }, 'Бары': { amenity: ['bar','pub'], shop: [] },
  'Шаверма / фастфуд': { amenity: ['fast_food'], shop: [] }, 'Салоны': { amenity: [], shop: ['hairdresser','beauty'] }
}

function tagValue(tags, ...keys) { for (const k of keys) if (tags?.[k]) return tags[k]; return '' }
function inferNiche(tags) {
  const a = tags.amenity, s = tags.shop
  if (a === 'restaurant') return 'Рестораны'; if (a === 'bar' || a === 'pub') return 'Бары'; if (a === 'fast_food') return 'Шаверма / фастфуд'
  if (s === 'hairdresser' || s === 'beauty') return 'Салоны'; return tags.cuisine === 'coffee_shop' ? 'Кофейни' : 'Кафе'
}

export function isPopulatedPlaceResult(geo, input = '') {
  if (!geo || !Array.isArray(geo.boundingbox) || geo.boundingbox.length !== 4 || geo.boundingbox.some(value => !Number.isFinite(Number(value)))) return false
  const address = geo.address || {}, countryCode = String(address.country_code || '').toLowerCase()
  if (countryCode && countryCode !== 'ru') return false
  const type = String(geo.addresstype || geo.type || '').toLowerCase()
  const populatedTypes = new Set(['city','town','village','hamlet','municipality'])
  const hasPopulatedAddress = ['city','town','village','hamlet','municipality'].some(key => address[key])
  if (!populatedTypes.has(type) && !hasPopulatedAddress) return false
  const requested = normalizeName(String(input).split(',')[0])
  const names = [geo.name,address.city,address.town,address.village,address.hamlet,address.municipality].filter(Boolean).map(normalizeName)
  return Boolean(requested && names.some(name => name === requested))
}

export async function resolveCity(city, { fetchImpl = globalThis.fetch } = {}) {
  const geoParams = new URLSearchParams({ format: 'json', limit: '5', countrycodes: 'ru', addressdetails: '1', featuretype: 'city', 'accept-language': 'ru', q: city })
  const geoResponse = await fetchImpl(`https://nominatim.openstreetmap.org/search?${geoParams}`, { headers, signal: AbortSignal.timeout(15000) })
  if (!geoResponse.ok) throw new Error(`Геокодирование города: HTTP ${geoResponse.status}`)
  const geo = (await geoResponse.json()).find(candidate => isPopulatedPlaceResult(candidate,city))
  if (!geo) throw new Error(`Город «${city}» не найден или результат не является населённым пунктом`)
  const [south,north,west,east] = geo.boundingbox.map(Number)
  return { input:city, normalizedName:geo.name||city, region:String(geo.display_name||'').split(',').slice(1,3).join(',').trim(), country:'RU', bbox:{south,north,west,east}, center:{lat:Number(geo.lat),lon:Number(geo.lon)}, sourceIds:{osm:`${geo.osm_type}:${geo.osm_id}`} }
}

export async function searchOsm(cityOrContext, niches, limit = 250) {
  const amenities = new Set(), shops = new Set()
  for (const niche of niches) {
    const mapped = nicheMap[niche]
    mapped?.amenity.forEach(x => amenities.add(x)); mapped?.shop.forEach(x => shops.add(x))
  }
  if (!amenities.size && !shops.size) return []
  const context=typeof cityOrContext==='string'?await resolveCity(cityOrContext):cityOrContext, city=context.normalizedName
  const {south,north,west,east}=context.bbox, bbox = `${south},${west},${north},${east}`
  const filters = []
  if (amenities.size) filters.push(`nwr["amenity"~"^(${[...amenities].join('|')})$"](${bbox});`)
  if (shops.size) filters.push(`nwr["shop"~"^(${[...shops].join('|')})$"](${bbox});`)
  const query = `[out:json][timeout:45];(${filters.join('')});out center tags ${Math.max(1, Math.min(limit, 1000))};`
  let response,lastError
  for(const endpoint of ['https://overpass-api.de/api/interpreter','https://overpass.kumi.systems/api/interpreter']){
    try{response=await fetch(endpoint,{method:'POST',headers:{...headers,'Content-Type':'application/x-www-form-urlencoded'},body:`data=${encodeURIComponent(query)}`,signal:AbortSignal.timeout(55000)});if(response.ok)break;lastError=new Error(`HTTP ${response.status}`)}catch(error){lastError=error}
  }
  if (!response?.ok) throw new Error(`OpenStreetMap: ${lastError?.message||'provider unavailable'}`)
  const data = await response.json()
  return data.elements.filter(x => x.tags?.name).map(x => {
    const t = x.tags, lat = x.lat || x.center?.lat, lon = x.lon || x.center?.lon
    const website = tagValue(t, 'contact:website','website','url')
    const vk = tagValue(t, 'contact:vk','vk')
    const telegram = tagValue(t, 'contact:telegram','telegram')
    const phone = normalizePhone(tagValue(t, 'contact:phone','phone').split(/[;,]/)[0])
    const address = [t['addr:street'], t['addr:housenumber']].filter(Boolean).join(', ')
    return {
      externalId: `osm:${x.type}:${x.id}`, name: t.name, city, niche: inferNiche(t), address, lat, lon,
      website: normalizeWebsite(website), phone, email: normalizeEmail(tagValue(t,'contact:email','email')), vk: normalizeUrl(vk,'vk'), telegram: normalizeUrl(telegram,'telegram'),
      whatsapp: normalizeUrl(tagValue(t,'contact:whatsapp'),'whatsapp'), maxUrl: normalizeUrl(tagValue(t,'contact:max','max'),'max'), activityStatus: ['yes','true','1'].includes(String(t.disused||t.closed||'').toLowerCase()) || t['disused:amenity'] || t['was:amenity'] ? 'LIKELY_CLOSED' : 'UNKNOWN',
      sourceUrls: [`https://www.openstreetmap.org/${x.type}/${x.id}`], sourceCount: 1, identityConfidence:75,
      contactEvidence:[['phone',phone],['email',normalizeEmail(tagValue(t,'contact:email','email'))],['vk',normalizeUrl(vk,'vk')],['telegram',normalizeUrl(telegram,'telegram')]].filter(([,v])=>v).map(([field,value])=>({field,value,sourceType:'osm',sourceUrl:`https://www.openstreetmap.org/${x.type}/${x.id}`,confidence:75,collectedAt:new Date().toISOString()})),
      websiteEvidence:website?[{value:normalizeWebsite(website),sourceType:'osm',sourceUrl:`https://www.openstreetmap.org/${x.type}/${x.id}`,confidence:75,collectedAt:new Date().toISOString()}]:[]
    }
  })
}

export async function search2gis(city, niches, key, limit = 100) {
  if (!key) return []
  const results = []
  for (const niche of niches) for (const noSitePass of [true,false]) {
    const params = new URLSearchParams({ q: `${niche} ${city}`, key, page_size: String(Math.min(limit, 50)), fields: 'items.point,items.address,items.contact_groups,items.links,items.rubrics' })
    if(noSitePass)params.set('has_site','false')
    const response = await fetch(`https://catalog.api.2gis.com/3.0/items?${params}`, { headers, signal: AbortSignal.timeout(20000) })
    if (!response.ok) throw new Error(`2GIS: HTTP ${response.status}`)
    const data = await response.json()
    for (const item of data.result?.items || []) {
      const contacts = (item.contact_groups || []).flatMap(g => g.contacts || [])
      const get = type => contacts.find(c => c.type === type)?.value || ''
      const website = get('website') || (item.links || []).find(l => l.type === 'website')?.value || ''
      results.push({
        externalId: `2gis:${item.id}`, name: item.name, city, niche, address: item.address_name || '', lat: item.point?.lat, lon: item.point?.lon,
        website: normalizeWebsite(website), phone: normalizePhone(get('phone')), email: normalizeEmail(get('email')), vk: normalizeUrl(get('vkontakte'),'vk'),
        telegram: normalizeUrl(get('telegram'),'telegram'), whatsapp: normalizeUrl(get('whatsapp'),'whatsapp'), maxUrl: normalizeUrl(get('max'),'max'),
        activityStatus: 'UNKNOWN', sourceUrls: [`https://2gis.ru/search/${encodeURIComponent(item.name)}`], sourceCount: 1, identityConfidence:80, twoGisNoSiteSignal:noSitePass,
        websiteAbsenceConfidence:noSitePass?35:0
      })
    }
  }
  return results
}

export async function enrichFromBrave(lead,key) {
  if(!key)return lead
  const q=`"${lead.name}" "${lead.city}" ${lead.address||''}`.trim(), params=new URLSearchParams({q,count:'8',country:'ru',search_lang:'ru'})
  const response=await fetch(`https://api.search.brave.com/res/v1/web/search?${params}`,{headers:{...headers,'Accept':'application/json','X-Subscription-Token':key},signal:AbortSignal.timeout(15000)})
  if(!response.ok)throw new Error(`Brave Search: HTTP ${response.status}`)
  const results=(await response.json()).web?.results||[], name=normalizeName(lead.name), city=String(lead.city).toLocaleLowerCase('ru')
  const relevant=results.filter(r=>normalizeName(`${r.title||''} ${r.description||''}`).includes(name)&&`${r.title||''} ${r.description||''}`.toLocaleLowerCase('ru').includes(city))
  const urls=relevant.map(r=>r.url).filter(Boolean), sourceUrl=urls[0]||''
  const website=lead.website||urls.map(normalizeWebsite).find(Boolean)||''
  return {...lead,website,vk:lead.vk||normalizeUrl(urls.find(u=>/\/\/([^/]+\.)?vk\.com\//i.test(u))||'','vk'),telegram:lead.telegram||normalizeUrl(urls.find(u=>/\/\/(t\.me|telegram\.me)\//i.test(u))||'','telegram'),sourceUrls:[...new Set([...(lead.sourceUrls||[]),...(sourceUrl?[sourceUrl]:[])])],sourceCount:new Set([...(lead.sourceUrls||[]),...(sourceUrl?[sourceUrl]:[])]).size,websiteEvidence:website&&website!==lead.website?[...(lead.websiteEvidence||[]),{value:website,sourceType:'brave',sourceUrl,confidence:65,collectedAt:new Date().toISOString()}]:(lead.websiteEvidence||[])}
}

function normalizedHost(value) {
  try { return new URL(normalizeWebsite(value)).hostname.toLowerCase().replace(/^www\./,'') } catch { return '' }
}

export function validateWebsiteIdentity(lead, finalUrl, html = '') {
  const originalHost=normalizedHost(lead.website), finalHost=normalizedHost(finalUrl)
  const relatedHost=Boolean(originalHost&&finalHost&&(originalHost===finalHost||originalHost.endsWith(`.${finalHost}`)||finalHost.endsWith(`.${originalHost}`)))
  if(relatedHost)return {matched:true,confidence:Math.max(75,Number(lead.identityConfidence||0)),evidence:['same or related domain']}
  const text=cheerio.load(String(html||''))('body').text(), normalizedText=normalizeName(text)
  const name=normalizeName(lead.name||''),city=normalizeName(lead.city||''),address=normalizeName(lead.address||'')
  const phone=normalizePhone(lead.phone||''),digits=text.replace(/\D/g,'')
  const nameMatch=name.length>=3&&normalizedText.includes(name)
  const cityMatch=city.length>=3&&normalizedText.includes(city)
  const addressMatch=address.length>=5&&normalizedText.includes(address)
  const phoneMatch=Boolean(phone&&digits.includes(phone.replace(/\D/g,'')))
  const supporting=[cityMatch&&'city',addressMatch&&'address',phoneMatch&&'phone'].filter(Boolean)
  return {matched:Boolean(nameMatch&&supporting.length),confidence:nameMatch?Math.min(90,45+supporting.length*20):10,evidence:[nameMatch&&'business name',...supporting].filter(Boolean)}
}

export async function inspectWebsite(lead, timeoutMs = 10000, { fetchImpl = globalThis.fetch, retryDelayMs = 250 } = {}) {
  if (!lead.website) return { ...lead, websiteStatus: WEBSITE.NONE_LIKELY, websiteTechnicalStatus:'NOT_CHECKED',websiteAbsenceConfidence:Math.max(lead.websiteAbsenceConfidence||0,lead.twoGisNoSiteSignal?55:35),websiteReason: 'Официальный сайт не найден в настроенных источниках; это не подтверждённое отсутствие', verificationState: lead.verificationState === 'VERIFIED' ? 'VERIFIED' : 'PARTIALLY_VERIFIED' }
  const canonical = normalizeWebsite(lead.website)
  if (!canonical) return { ...lead, website:'', websiteStatus:WEBSITE.UNKNOWN, websiteTechnicalStatus:'INVALID_URL', websiteReason:'Некорректный URL сайта', verificationState:lead.verificationState === 'VERIFIED' ? 'VERIFIED' : 'PARTIALLY_VERIFIED' }

  let alternate = ''
  try {
    const url = new URL(canonical)
    url.protocol = url.protocol === 'https:' ? 'http:' : 'https:'
    alternate = url.toString().replace(/\/$/,'')
  } catch {}
  const attemptUrls = [canonical,canonical,...(alternate && alternate !== canonical ? [alternate] : [])]
  const outcomes = []
  let response = null, responseUrl = canonical

  for (let index=0; index<attemptUrls.length; index++) {
    const url = attemptUrls[index]
    try {
      const attemptResponse = await fetchImpl(url,{redirect:'follow',headers,signal:AbortSignal.timeout(timeoutMs)})
      outcomes.push({url,status:attemptResponse.status})
      if (attemptResponse.status >= 200 && attemptResponse.status < 400) {
        response = attemptResponse
        responseUrl = normalizeWebsite(attemptResponse.url || url) || canonical
        break
      }
    } catch (error) {
      outcomes.push({url,status:0,error:String(error?.message||error||'Network error')})
    }
    if (index < attemptUrls.length-1 && retryDelayMs > 0) await new Promise(resolve=>setTimeout(resolve,retryDelayMs))
  }

  if (response) {
    try {
      const started = Date.now(), html = (await response.text()).slice(0,500000)
      const identity=validateWebsiteIdentity(lead,responseUrl,html)
      if(!identity.matched)return {...lead,website:canonical,websiteStatus:WEBSITE.AMBIGUOUS,websiteTechnicalStatus:'IDENTITY_MISMATCH',websiteReason:`Redirected website does not match the business (${identity.evidence.join(', ')||'no identity evidence'})`,verificationState:lead.verificationState === 'VERIFIED' ? 'VERIFIED' : 'PARTIALLY_VERIFIED',websiteEvidence:[...(lead.websiteEvidence||[]),{value:responseUrl,sourceType:'http_check',sourceUrl:responseUrl,confidence:identity.confidence,collectedAt:new Date().toISOString(),technicalStatus:'IDENTITY_MISMATCH',outcomes}]}
      const classification = classifyWebsite({url:canonical,status:response.status,html,identityConfidence:lead.identityConfidence||0})
      const $ = cheerio.load(html)
      const links = $('a[href]').map((_, el) => $(el).attr('href')).get()
      const rawUrls = html.match(/https?:\/\/[^\s"'<>]+/gi) || []
      const candidates = [...new Set([...links,...rawUrls])]
      const find = patterns => candidates.find(h => patterns.some(pattern => pattern.test(h||''))) || ''
      const absolutize = value => { if(!value)return '';try{return new URL(value,responseUrl).toString()}catch{return value} }
      const telegramHandle = $('body').text().match(/(?:telegram|телеграм|tg)\s*[:—-]?\s*@([a-z0-9_]{5,32})/i)?.[1] || ''
      const visiblePhone = $('body').text().match(/(?:\+7|8)[\s(-]*\d{3}[)\s-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/)?.[0] || ''
      return {
        ...lead,website:responseUrl,websiteStatus:classification.status,websiteTechnicalStatus:classification.technicalStatus,websiteReason:`${classification.reason}; ${Date.now()-started} мс`,
        vk:lead.vk||normalizeUrl(absolutize(find([/(?:^|\/)vk\.com\//i])),'vk'),telegram:lead.telegram||normalizeUrl(absolutize(find([/(?:^|\/)t\.me\//i,/telegram\.me\//i]))||telegramHandle,'telegram'),
        whatsapp:lead.whatsapp||normalizeUrl(absolutize(find([/wa\.me\//i,/whatsapp/i])),'whatsapp'),maxUrl:lead.maxUrl||normalizeUrl(absolutize(find([/(?:^|\/)max\.ru\//i])),'max'),
        email:lead.email||normalizeEmail(String(find([/^mailto:/i]))),phone:lead.phone||normalizePhone(String(find([/^tel:/i])).replace(/^tel:/i,'')||visiblePhone),
        verificationState:lead.verificationState === 'VERIFIED' ? 'VERIFIED' : 'PARTIALLY_VERIFIED',websiteAbsenceConfidence:0,
        websiteEvidence:[...(lead.websiteEvidence||[]),{value:responseUrl,sourceType:'http_check',sourceUrl:responseUrl,confidence:Math.min(classification.status===WEBSITE.WORKING?95:70,identity.confidence),collectedAt:new Date().toISOString(),technicalStatus:classification.technicalStatus,identityEvidence:identity.evidence,outcomes}]
      }
    } catch (error) {
      outcomes.push({url:responseUrl,status:0,error:String(error?.message||error||'Response read failed')})
    }
  }

  const classification=classifyWebsite({url:canonical,status:0,outcomes,identityConfidence:lead.identityConfidence||0})
  return {...lead,website:canonical,websiteStatus:classification.status,websiteTechnicalStatus:classification.technicalStatus,websiteReason:classification.reason,verificationState:lead.verificationState === 'VERIFIED' ? 'VERIFIED' : 'PARTIALLY_VERIFIED',websiteEvidence:[...(lead.websiteEvidence||[]),{value:canonical,sourceType:'http_check',sourceUrl:canonical,confidence:35,collectedAt:new Date().toISOString(),technicalStatus:classification.technicalStatus,error:classification.reason,outcomes}]}
}
