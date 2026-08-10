export const WEBSITE = Object.freeze({
  NONE_CONFIRMED: 'NO_SITE_CONFIRMED', NONE_LIKELY: 'NO_SITE_LIKELY', WORKING: 'FOUND_WORKING',
  BROKEN: 'FOUND_BROKEN', PARKED: 'PARKED', SOCIAL_ONLY: 'SOCIAL_ONLY', BAD_MOBILE: 'FOUND_POOR',
  MENU_HARD: 'FOUND_POOR', UNKNOWN: 'UNKNOWN', NOT_SEARCHED: 'NOT_SEARCHED', TIMEOUT: 'TIMEOUT',
  BLOCKED: 'BLOCKED', AMBIGUOUS: 'AMBIGUOUS'
})

export function parseJsonArray(value, fallback = []) {
  if (Array.isArray(value)) return value
  if (value == null || value === '') return fallback
  try {
    const parsed = JSON.parse(String(value))
    return Array.isArray(parsed) ? parsed : fallback
  } catch {
    return fallback
  }
}

export function normalizePhone(value = '') {
  let digits = String(value).replace(/\D/g, '')
  if (digits.length === 11 && digits[0] === '8') digits = `7${digits.slice(1)}`
  if (digits.length === 10) digits = `7${digits}`
  if (digits.length !== 11 || digits[0] !== '7' || /^(\d)\1{9}$/.test(digits.slice(1))) return ''
  return `+${digits}`
}

export function normalizeEmail(value = '') {
  const email = String(value).trim().toLowerCase().replace(/^mailto:/, '').split('?')[0]
  if (!/^[^\s@]+@[^\s@]+\.[a-zа-я]{2,}$/iu.test(email)) return ''
  const [local,domain]=email.split('@')
  if(local.startsWith('.')||local.endsWith('.')||local.includes('..')||domain.includes('..'))return ''
  if (/^(test|example|name|email|mail)@|@(example|test)\./i.test(email)) return ''
  return email
}

export function normalizeWebsite(value = '') {
  if (!value) return ''
  let raw = String(value).trim()
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`
  try {
    const url = new URL(raw)
    if (!['http:','https:'].includes(url.protocol) || !url.hostname.includes('.')) return ''
    const host = url.hostname.toLowerCase().replace(/^www\./,'')
    if (['vk.com','t.me','telegram.me','wa.me','whatsapp.com','max.ru','instagram.com','facebook.com','ok.ru','youtube.com','youtu.be'].some(domain => host === domain || host.endsWith(`.${domain}`))) return ''
    ;['utm_source','utm_medium','utm_campaign','utm_content','utm_term','yclid','gclid'].forEach(p => url.searchParams.delete(p))
    url.hash = ''
    return url.toString().replace(/\/$/,'')
  } catch { return '' }
}

export function normalizeUrl(value = '', kind = '') {
  if (!value) return ''
  let raw = String(value).trim()
  if (kind === 'website') return normalizeWebsite(raw)
  if (!kind) return normalizeWebsite(raw)
  if (kind === 'telegram') raw = raw.replace(/^@/, 'https://t.me/').replace(/^https?:\/\/(www\.)?telegram\.me/i, 'https://t.me')
  if (kind === 'vk') raw = raw.replace(/^https?:\/\/(www\.|m\.)?vk\.com/i, 'https://vk.com')
  if (kind === 'whatsapp' && /^\+?\d/.test(raw)) {
    const phone = normalizePhone(raw)
    return phone ? `https://wa.me/${phone.replace(/\D/g, '')}` : ''
  }
  if (!/^https?:\/\//i.test(raw) && /^[a-z0-9_.-]{2,64}$/i.test(raw)) {
    if (kind === 'vk') raw = `https://vk.com/${raw.replace(/^@/,'')}`
    if (kind === 'telegram') raw = `https://t.me/${raw.replace(/^@/,'')}`
    if (kind === 'max') raw = `https://max.ru/${raw.replace(/^@/,'')}`
  }
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`
  try {
    const u = new URL(raw)
    if (u.username || u.password) return ''
    ;['utm_source','utm_medium','utm_campaign','utm_content','utm_term','yclid','gclid'].forEach(p => u.searchParams.delete(p))
    u.hash = ''
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    const allowed = {
      telegram: ['t.me', 'telegram.me'], vk: ['vk.com'],
      whatsapp: ['wa.me', 'whatsapp.com', 'api.whatsapp.com'], max: ['max.ru']
    }
    if (allowed[kind] && !allowed[kind].includes(host)) return ''
    if (kind === 'vk') {
      if (!/^\/[a-z0-9_.-]{2,64}\/?$/i.test(u.pathname)) return ''
      if (/^\/(away\.php|share|login|feed|search|rtrg|ads|dev|apps?|im)(\/|$)/i.test(u.pathname)) return ''
      u.search = ''
    }
    if (kind === 'telegram') {
      if (!/^\/[a-z0-9_]{5,32}\/?$/i.test(u.pathname)) return ''
      u.search = ''
    }
    if (kind === 'whatsapp') {
      if (host === 'wa.me') {
        if (!/^\/\d{10,15}$/.test(u.pathname)) return ''
      } else {
        const phone = normalizePhone(u.searchParams.get('phone') || '')
        if (!phone || !/^\/send\/?$/i.test(u.pathname)) return ''
        return `https://wa.me/${phone.replace(/\D/g, '')}`
      }
    }
    if (kind === 'max' && !/^\/[a-z0-9_.-]{2,64}\/?$/i.test(u.pathname)) return ''
    u.protocol = 'https:'
    if (kind === 'telegram') u.hostname = 't.me'
    if (kind === 'vk') u.hostname = 'vk.com'
    return u.toString().replace(/\/$/, '')
  } catch { return kind ? '' : raw }
}

export function normalizeName(value = '') {
  return String(value).toLocaleLowerCase('ru').replace(/[«»"'`]/g, '').replace(/(^|[^a-zа-яё0-9])(ооо|ип|кафе|ресторан|кофейня|бар|салон)(?=$|[^a-zа-яё0-9])/giu, '$1').replace(/[^a-zа-яё0-9]/gi, '')
}

function distanceMeters(a, b) {
  if (![a?.lat,a?.lon,b?.lat,b?.lon].every(Number.isFinite)) return Infinity
  const rad = x => x * Math.PI / 180, dLat = rad(b.lat-a.lat), dLon = rad(b.lon-a.lon)
  const q = Math.sin(dLat/2) ** 2 + Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dLon/2) ** 2
  return 6371000 * 2 * Math.atan2(Math.sqrt(q),Math.sqrt(1-q))
}

export function identityScore(a, b) {
  if (!a || !b || String(a.city).toLocaleLowerCase('ru') !== String(b.city).toLocaleLowerCase('ru')) return { score: 0, reasons: ['different city'] }
  const reasons = [], phoneA=normalizePhone(a.phone||''), phoneB=normalizePhone(b.phone||'')
  if (phoneA.startsWith('+7') && phoneA === phoneB) return { score: 100, reasons: ['exact phone'] }
  const host = value => { try { return new URL(normalizeWebsite(value)).hostname.replace(/^www\./,'') } catch { return '' } }
  if (host(a.website) && host(a.website) === host(b.website)) return { score: 96, reasons: ['exact website domain'] }
  if (a.externalId && a.externalId === b.externalId) return { score: 100, reasons: ['same source record'] }
  const sameName = normalizeName(a.name) && normalizeName(a.name) === normalizeName(b.name)
  const sameAddress = a.address && b.address && normalizeName(a.address) === normalizeName(b.address)
  if (sameName) reasons.push('same normalized name'); if (sameAddress) reasons.push('same address')
  if (sameName && sameAddress) return { score: 90, reasons }
  if (sameName && distanceMeters(a,b) <= 100) return { score: 84, reasons:[...reasons,'coordinates within 100m'] }
  return { score: sameName ? 45 : 0, reasons }
}

export function dedupeLeads(leads) {
  const result = []
  for (const lead of leads) {
    const idx = result.findIndex(x => identityScore(x,lead).score >= 80)
    if (idx < 0) result.push({ ...lead, sourceUrls: [...new Set(lead.sourceUrls || [])] })
    else {
      const current = result[idx]
      const identity = identityScore(current,lead), sourceUrls = [...new Set([...(current.sourceUrls || []), ...(lead.sourceUrls || [])])]
      result[idx] = { ...current, ...Object.fromEntries(Object.entries(lead).filter(([,v]) => v !== '' && v != null)), sourceUrls, sourceCount: sourceUrls.length, identityConfidence: identity.score,twoGisNoSiteSignal:Boolean(current.twoGisNoSiteSignal||lead.twoGisNoSiteSignal),websiteAbsenceConfidence:Math.max(current.websiteAbsenceConfidence||0,lead.websiteAbsenceConfidence||0),contactEvidence:[...(current.contactEvidence||[]),...(lead.contactEvidence||[])],websiteEvidence:[...(current.websiteEvidence||[]),...(lead.websiteEvidence||[])] }
    }
  }
  return result
}

function failureKind({ status = 0, error = '' } = {}) {
  const errorText = String(error || '')
  if (/timeout|aborted|timed out/i.test(errorText)) return { key: 'TIMEOUT', technicalStatus: 'TIMEOUT' }
  if (/enotfound|getaddrinfo|name_not_resolved|dns/i.test(errorText)) return { key: 'DNS_FAILED', technicalStatus: 'DNS_FAILED' }
  if (errorText || status === 0) return { key: 'NETWORK_ERROR', technicalStatus: 'NETWORK_ERROR' }
  if ([401,403,429].includes(status)) return { key: `BLOCKED_${status}`, technicalStatus: `HTTP_${status}` }
  return { key: `HTTP_${status}`, technicalStatus: `HTTP_${status}` }
}

export function classifyWebsiteFailures(outcomes = [], identityConfidence = 0) {
  const failures = outcomes.map(outcome => ({ ...outcome, ...failureKind(outcome) }))
  if (!failures.length) return { status: WEBSITE.UNKNOWN, technicalStatus: 'UNKNOWN', reason: 'No conclusive website response' }
  if (failures.every(item => item.key === 'TIMEOUT')) {
    return { status: WEBSITE.TIMEOUT, technicalStatus: 'TIMEOUT', reason: `HTTP timeout after ${failures.length} attempt(s)` }
  }
  if (failures.every(item => item.key.startsWith('BLOCKED_'))) {
    return { status: WEBSITE.BLOCKED, technicalStatus: failures[0].technicalStatus, reason: `Access check blocked after ${failures.length} attempt(s)` }
  }
  const keys = new Set(failures.map(item => item.key))
  const repeatedMatchingStrongFailure = failures.length >= 2 && keys.size === 1 &&
    (failures[0].key === 'DNS_FAILED' || /^HTTP_(404|5\d\d)$/.test(failures[0].key))
  if (repeatedMatchingStrongFailure) {
    if (Number(identityConfidence || 0) >= 75) {
      return { status: WEBSITE.BROKEN, technicalStatus: failures[0].technicalStatus, reason: `${failures[0].key} repeated across ${failures.length} attempts for a high-confidence site` }
    }
    return { status: WEBSITE.AMBIGUOUS, technicalStatus: failures[0].technicalStatus, reason: `Repeated failure, but website identity confidence is only ${Number(identityConfidence || 0)}` }
  }
  return { status: WEBSITE.UNKNOWN, technicalStatus: keys.size > 1 ? 'MIXED_FAILURE' : failures[0].technicalStatus, reason: `Inconclusive website checks: ${[...keys].join(', ')}` }
}

export function hasInconvenientMenuDocument(html = '') {
  const source=String(html), anchors = source.match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) || []
  const menuTerm = /(?:\bmenu\b|\bmenyu\b|\bprice(?:[-_\s]?list)?\b|меню|прайс)/iu
  const priceCount=(source.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi,' ').match(/\b\d{2,5}\s*(?:₽|руб(?:\.|лей)?)/giu)||[]).length
  const hasUsableHtmlMenu=/<(?:section|div|ul)\b[^>]*(?:id|class)\s*=\s*["'][^"']*(?:menu|меню)[^"']*["']/iu.test(source)&&priceCount>=2
  if(hasUsableHtmlMenu)return false
  return anchors.some(anchor => {
    const href = anchor.match(/href\s*=\s*["']([^"']+)["']/i)?.[1] || ''
    if (!/\.pdf(?:[?#]|$)/i.test(href)) return false
    const text = anchor.replace(/<[^>]+>/g, ' ')
    return menuTerm.test(href) || menuTerm.test(text)
  })
}

export function classifyWebsite({ url, status, html = '', error = '', attempts = 1, outcomes, identityConfidence = 0 }) {
  if (!url) return { status: WEBSITE.NONE_LIKELY, reason: 'Сайт не найден в доступных источниках' }
  if (!(status >= 200 && status < 400)) {
    const synthesized = outcomes || Array.from({ length: Math.max(1, Number(attempts) || 1) }, () => ({ status, error }))
    return classifyWebsiteFailures(synthesized, identityConfidence)
  }
  const text = html.toLocaleLowerCase('ru')
  if (/domain (is )?for sale|купить домен|домен прода[её]тся|parkingcrew|sedoparking/.test(text)) return { status: WEBSITE.PARKED, technicalStatus:'OK', reason: 'Обнаружена доменная парковка' }
  if (hasInconvenientMenuDocument(html)) return { status: WEBSITE.MENU_HARD, technicalStatus:'OK', reason: 'Меню доступно как PDF или набор изображений' }
  return { status: WEBSITE.WORKING, technicalStatus:'OK', reason: `Сайт отвечает: HTTP ${status}` }
}

export function scoreLead(lead, weights={need:.45,contactability:.30,activity:.15,confidence:.10}) {
  const status=lead.websiteStatus||WEBSITE.UNKNOWN, needMap={NO_SITE_CONFIRMED:100,NO_SITE_LIKELY:85,FOUND_BROKEN:90,FOUND_POOR:78,PARKED:92,SOCIAL_ONLY:82,FOUND_WORKING:12,TIMEOUT:25,BLOCKED:25,AMBIGUOUS:30,UNKNOWN:25,NOT_SEARCHED:20}
  const needScore=needMap[status] ?? 25, needReasons=[]
  if (status==='NO_SITE_CONFIRMED') needReasons.push('no official site after independent discovery')
  else if (status==='NO_SITE_LIKELY') needReasons.push('no site in available sources; web search unavailable or inconclusive')
  else if (status==='FOUND_BROKEN') needReasons.push('repeated strong failure evidence for identified site')
  else if (status==='FOUND_POOR') needReasons.push('identified site has a sales-relevant usability problem')
  else if (status==='TIMEOUT') needReasons.push('site check timed out; business conclusion remains uncertain')
  else if (status==='FOUND_WORKING') needReasons.push('identified site is working')
  else needReasons.push('website conclusion is uncertain')
  const channels=[
    ['validated VK',normalizeUrl(lead.vk||'','vk'),28],
    ['Telegram',normalizeUrl(lead.telegram||'','telegram'),26],
    ['phone',normalizePhone(lead.phone||''),22],
    ['email',normalizeEmail(lead.email||''),22],
    ['WhatsApp',normalizeUrl(lead.whatsapp||'','whatsapp'),26],
    ['MAX',normalizeUrl(lead.maxUrl||lead.max_url||'','max'),18]
  ]
  let contactabilityScore=0; const contactReasons=[]
  for(const [label,value,points] of channels) if(value){contactabilityScore+=points;contactReasons.push(label)}
  if(contactReasons.length>=2)contactabilityScore+=10; contactabilityScore=Math.min(100,contactabilityScore)
  const activityMap={ACTIVE:95,LIKELY_ACTIVE:75,UNKNOWN:45,LIKELY_CLOSED:15,CLOSED:0,INACTIVE:10}, activityScore=activityMap[lead.activityStatus] ?? 45
  let confidenceScore=Math.max(0,Math.min(100,lead.identityConfidence ?? 50))
  if((lead.sourceCount||lead.sourceUrls?.length||0)>=2)confidenceScore=Math.min(100,confidenceScore+15)
  if(lead.verificationState==='VERIFIED')confidenceScore=Math.min(100,confidenceScore+15)
  if(status==='TIMEOUT'||status==='UNKNOWN')confidenceScore=Math.min(confidenceScore,55)
  const defaults={need:.45,contactability:.30,activity:.15,confidence:.10}, safeWeights={}
  for(const key of Object.keys(defaults))safeWeights[key]=Number.isFinite(Number(weights?.[key]))&&Number(weights[key])>=0?Number(weights[key]):defaults[key]
  if(!(safeWeights.need+safeWeights.contactability+safeWeights.activity+safeWeights.confidence))Object.assign(safeWeights,defaults)
  const totalWeight=safeWeights.need+safeWeights.contactability+safeWeights.activity+safeWeights.confidence
  const score=Math.round((needScore*safeWeights.need+contactabilityScore*safeWeights.contactability+activityScore*safeWeights.activity+confidenceScore*safeWeights.confidence)/totalWeight)
  const reasons=[`NEED ${needScore} · ${needReasons[0]}`,`CONTACT ${contactabilityScore} · ${contactReasons.length?contactReasons.join(', '):'no validated contact'}`,`ACTIVITY ${activityScore} · ${lead.activityStatus||'UNKNOWN'}`,`CONFIDENCE ${confidenceScore} · ${(lead.sourceCount||1)} source(s)`]
  return {score,opportunityScore:score,needScore,contactabilityScore,activityScore,confidenceScore,reasons,breakdown:{need:needReasons,contacts:contactReasons}}
}

export function fallbackMessage(lead, followUp = false) {
  if (followUp) return `Здравствуйте! Возвращаюсь к сообщению о компактном сайте для «${lead.name}». Могу прислать короткий пример главной страницы с меню и контактами — будет удобно посмотреть?`
  const detail = lead.websiteStatus === WEBSITE.MENU_HARD ? 'меню сейчас не очень удобно смотреть с телефона' :
    [WEBSITE.NONE_CONFIRMED, WEBSITE.NONE_LIKELY].includes(lead.websiteStatus) ? 'не нашёл у вас отдельного сайта с меню и контактами' :
    lead.websiteStatus === WEBSITE.BROKEN ? 'сайт сейчас несколько раз открылся с подтверждённой ошибкой' :
    lead.websiteStatus === WEBSITE.TIMEOUT ? 'не удалось надёжно проверить сайт, поэтому не хочу делать поспешных выводов' : 'увидел вашу страницу в городском каталоге'
  return `Здравствуйте! Увидел «${lead.name}» и заметил, что ${detail}. Я делаю компактные сайты для заведений: меню, адрес, акции и контакты удобно открываются с телефона. Можно прислать короткий пример?`
}

export function isFollowUpDue(date, now = new Date()) {
  return Boolean(date) && new Date(date).getTime() <= now.getTime()
}
