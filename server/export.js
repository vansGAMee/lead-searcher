import ExcelJS from 'exceljs'

export function buildLeadWorkbook(leads) {
  const wb=new ExcelJS.Workbook(), ws=wb.addWorksheet('Лиды',{views:[{state:'frozen',ySplit:1}]})
  ws.columns=[
    ['score','Opportunity',12],['need_score','Need',10],['contactability_score','Contactability',15],['activity_score','Activity score',14],['confidence_score','Confidence',12],
    ['name','Бизнес',28],['city','Город',16],['niche','Ниша',20],['address','Адрес',30],['website','Сайт',30],['website_status','Статус сайта',22],
    ['website_technical_status','Технический статус',20],['vk','VK',28],['telegram','Telegram',28],['whatsapp','WhatsApp',24],['max_url','MAX',24],['phone','Телефон',18],['email','Email',28],
    ['activity_status','Активность',16],['verification_state','Проверка',20],['scoreReasons','Причина',50],['first_message','Первое сообщение',55],['outreach_status','Статус контакта',20],
    ['contacted_at','Дата контакта',18],['next_follow_up','Следующий контакт',18],['sourceUrls','Источники',42],['notes','Заметки',40]
  ].map(([key,header,width])=>({key,header,width}))
  for(const lead of leads) ws.addRow({...lead,sourceUrls:(lead.sourceUrls||[]).join('\n'),scoreReasons:(lead.scoreReasons||[]).join('; '),contacted_at:lead.contacted_at?new Date(lead.contacted_at):null,next_follow_up:lead.next_follow_up?new Date(lead.next_follow_up):null})
  ws.autoFilter={from:'A1',to:`AA${Math.max(1,leads.length+1)}`}
  ws.getRow(1).font={bold:true,color:{argb:'FFF4F0ED'}}; ws.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF242022'}}; ws.getRow(1).height=24
  ws.eachRow((row,index)=>{if(index>1){row.alignment={vertical:'top',wrapText:true};['J','M','N','O','P'].forEach(column=>{const cell=ws.getCell(`${column}${index}`);if(cell.value)cell.value={text:String(cell.value),hyperlink:String(cell.value)}})}})
  return wb
}
