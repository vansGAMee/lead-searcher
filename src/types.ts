export type Lead = {
  id:number; name:string; city:string; niche:string; address:string; score:number; scoreReasons:string[];
  need_score:number;contactability_score:number;activity_score:number;confidence_score:number;website_technical_status:string;website_absence_confidence:number;identity_confidence:number;best_channel:string;
  website:string; website_status:string; website_reason:string; phone:string; email:string; vk:string; telegram:string; whatsapp:string; max_url:string;
  activity_status:string; activity_evidence_url:string; verification_state:string; outreach_status:string; sourceUrls:string[]; source_count:number;
  first_message:string; contacted_at:string; next_follow_up:string; follow_up_count:number; notes:string; created_at:string; updated_at:string;
}
export type Job = { id:string; city:string; niches:string[]; status:string; phase:string; found:number; total:number; sources:number; websites:number; contacts:number; verified:number; errors:string[]; cancelRequested:boolean;diagnostics?:Record<string,{status:string;count?:number;detail?:string;error?:string}>;cityContext?:Record<string,unknown> }
export type StatGroup = {label:string;value:number}
export type Stats = { totalScanned:number;found:number;verified:number;noWebsite:number;contactable:number;withVk:number;withTelegram:number;withPhone:number;highPriority:number;contacted:number;won:number;followUpDue:number;categories:StatGroup[];quality:StatGroup[];websites:StatGroup[];sources:StatGroup[];channels:StatGroup[];funnel:StatGroup[] }
export type SearchEvent={id:number;type:string;timestamp:string;sourceId?:string;channel?:string;name?:string;stage?:string;status?:string;technicalStatus?:string;opportunityScore?:number;contactable?:boolean}
export type Provider={id:string;name:string;status:string;capabilities:string[]}
