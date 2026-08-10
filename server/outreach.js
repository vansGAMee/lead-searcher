import nodemailer from 'nodemailer'
import { fallbackMessage, normalizeEmail, normalizeUrl } from './logic.js'

export function bestDestination(lead, strategy='best', smtpConfigured=false) {
  const options={
    vk:lead.vk&&{channel:'vk',destination:normalizeUrl(lead.vk,'vk'),capability:'ASSISTED_OPEN'},
    telegram:lead.telegram&&{channel:'telegram',destination:normalizeUrl(lead.telegram,'telegram'),capability:'ASSISTED_OPEN'},
    email:lead.email&&{channel:'email',destination:normalizeEmail(lead.email),capability:smtpConfigured?'DIRECT_EMAIL':'ASSISTED_OPEN'},
    whatsapp:lead.whatsapp&&{channel:'whatsapp',destination:normalizeUrl(lead.whatsapp,'whatsapp'),capability:'ASSISTED_OPEN'},
    phone:lead.phone&&{channel:'phone',destination:lead.phone,capability:'ASSISTED_OPEN'}
  }
  const order=strategy==='email'?['email','vk','telegram','whatsapp','phone']:strategy==='vk'?['vk','telegram','email','whatsapp','phone']:['vk','telegram','email','whatsapp','phone']
  return order.map(key=>options[key]).find(item=>item?.destination)||{channel:'none',destination:'',capability:'UNSENDABLE'}
}

export function buildCampaignItems(leads,{strategy='best',smtpConfigured=false}={}) {
  const seen=new Set(),items=[]
  for(const lead of leads.slice(0,100)){
    if(seen.has(lead.id))continue;seen.add(lead.id)
    const destination=bestDestination(lead,strategy,smtpConfigured)
    items.push({leadId:lead.id,...destination,message:lead.first_message||fallbackMessage({...lead,websiteStatus:lead.website_status})})
  }
  return items
}

export function createSmtpTransport(config,{mock=false}={}) {
  if(mock)return nodemailer.createTransport({jsonTransport:true})
  return nodemailer.createTransport({host:config.host,port:Number(config.port||587),secure:Boolean(config.secure),auth:{user:config.username,pass:config.password}})
}

export async function verifySmtp(config,{mock=false}={}) {
  const transport=createSmtpTransport(config,{mock}); if(mock)return true; return transport.verify()
}

export async function sendSmtp(config,{to,subject,text},{mock=false}={}) {
  const transport=createSmtpTransport(config,{mock})
  return transport.sendMail({from:{name:config.fromName||'',address:config.fromEmail||config.username},to,subject,text})
}
