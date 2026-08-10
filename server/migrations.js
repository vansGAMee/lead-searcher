import { scoreLead } from './logic.js'

function addColumn(db, table, definition) {
  const name = definition.trim().split(/\s+/)[0]
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)
  if (!columns.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`)
}

export const MIGRATION_VERSION = 2

export function applyMigrations(db) {
  const migrate = db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS evidence (
        id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, field TEXT NOT NULL, value TEXT,
        normalized_value TEXT, source_type TEXT, source_url TEXT, source_record_id TEXT,
        confidence INTEGER DEFAULT 0, collected_at TEXT DEFAULT CURRENT_TIMESTAMP, metadata TEXT DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS search_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, type TEXT NOT NULL, lead_id INTEGER,
        source_id TEXT, channel TEXT, payload TEXT DEFAULT '{}', created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_search_events_job ON search_events(job_id,id);
      CREATE TABLE IF NOT EXISTS city_cache (
        input TEXT PRIMARY KEY, normalized_name TEXT NOT NULL, region TEXT, bbox TEXT NOT NULL, center TEXT,
        source_ids TEXT DEFAULT '{}', resolved_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS campaigns (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT, filter_snapshot TEXT DEFAULT '{}', channel_strategy TEXT,
        message_version TEXT, status TEXT DEFAULT 'DRAFT', sent_count INTEGER DEFAULT 0, reply_count INTEGER DEFAULT 0,
        interested_count INTEGER DEFAULT 0, won_count INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS campaign_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id TEXT NOT NULL, lead_id INTEGER NOT NULL, capability TEXT NOT NULL,
        destination TEXT, message TEXT, status TEXT DEFAULT 'QUEUED', attempts INTEGER DEFAULT 0, last_error TEXT,
        sent_at TEXT, UNIQUE(campaign_id,lead_id)
      );
      CREATE TABLE IF NOT EXISTS outreach_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, campaign_id TEXT, channel TEXT, capability TEXT,
        destination TEXT, message TEXT, status TEXT, error TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS data_conflicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, field TEXT, existing_value TEXT, incoming_value TEXT,
        source TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, resolved_at TEXT
      );
    `)
    const leadColumns = [
      'need_score INTEGER DEFAULT 0', 'contactability_score INTEGER DEFAULT 0', 'activity_score INTEGER DEFAULT 35',
      'confidence_score INTEGER DEFAULT 0', "website_technical_status TEXT DEFAULT 'NOT_CHECKED'",
      'website_absence_confidence INTEGER DEFAULT 0', 'identity_confidence INTEGER DEFAULT 50',
      "contact_evidence TEXT DEFAULT '[]'", "website_evidence TEXT DEFAULT '[]'", "best_channel TEXT DEFAULT ''",
      'last_contact_at TEXT', "contact_channel TEXT DEFAULT ''", "last_message TEXT DEFAULT ''"
    ]
    for (const column of leadColumns) addColumn(db, 'leads', column)
    const jobColumns = ["diagnostics TEXT DEFAULT '{}'", "city_context TEXT DEFAULT '{}'", 'events_count INTEGER DEFAULT 0']
    for (const column of jobColumns) addColumn(db, 'jobs', column)

    const current = db.prepare('SELECT coalesce(max(version),0) version FROM schema_migrations').get().version
    if (current < 1) {
      db.exec(`
        UPDATE leads SET website_status='TIMEOUT',website_technical_status='TIMEOUT'
          WHERE website_status='BROKEN' AND (lower(coalesce(website_reason,'')) LIKE '%timeout%' OR lower(coalesce(website_reason,'')) LIKE '%aborted%');
        UPDATE leads SET website_status='UNKNOWN',website_technical_status='NETWORK_ERROR'
          WHERE website_status='BROKEN' AND (lower(coalesce(website_reason,'')) LIKE '%fetch failed%' OR lower(coalesce(website_reason,'')) LIKE '%network%');
        UPDATE leads SET website_status='UNKNOWN',website_technical_status='LEGACY_UNVERIFIED' WHERE website_status='BROKEN';
        UPDATE leads SET website_status='FOUND_WORKING',website_technical_status='OK' WHERE website_status='WORKING';
        UPDATE leads SET website_status='NO_SITE_LIKELY',website_technical_status='NOT_CHECKED' WHERE website_status='NO_WEBSITE_LIKELY';
        UPDATE leads SET website_status='NO_SITE_CONFIRMED',website_technical_status='NOT_CHECKED' WHERE website_status='NO_WEBSITE_CONFIRMED';
        UPDATE leads SET website_status='FOUND_POOR',website_technical_status='OK' WHERE website_status IN ('BAD_MOBILE','MENU_HARD_TO_VIEW');
        INSERT INTO schema_migrations(version) VALUES (1);
      `)
    }
    if (current < 2) {
      db.exec(`
        UPDATE leads SET website_status='TIMEOUT',website_technical_status='TIMEOUT'
          WHERE website_status='FOUND_BROKEN' AND (lower(coalesce(website_reason,'')) LIKE '%timeout%' OR lower(coalesce(website_reason,'')) LIKE '%aborted%');
        UPDATE leads SET website_status='UNKNOWN',website_technical_status='NETWORK_ERROR'
          WHERE website_status='FOUND_BROKEN' AND (lower(coalesce(website_reason,'')) LIKE '%fetch failed%' OR lower(coalesce(website_reason,'')) LIKE '%network%');
        UPDATE leads SET website_status='UNKNOWN',website_technical_status='LEGACY_UNVERIFIED'
          WHERE website_status='FOUND_BROKEN' AND (coalesce(identity_confidence,0)<75 OR lower(coalesce(website_reason,'')) NOT LIKE '%repeated across%');
        INSERT INTO schema_migrations(version) VALUES (2);
      `)
      const updateScore=db.prepare('UPDATE leads SET score=?,score_reasons=?,need_score=?,contactability_score=?,activity_score=?,confidence_score=? WHERE id=?')
      for(const row of db.prepare('SELECT * FROM leads').all()){
        const scored=scoreLead({websiteStatus:row.website_status,phone:row.phone,email:row.email,vk:row.vk,telegram:row.telegram,whatsapp:row.whatsapp,maxUrl:row.max_url,activityStatus:row.activity_status,identityConfidence:row.identity_confidence,sourceCount:row.source_count,verificationState:row.verification_state})
        updateScore.run(scored.score,JSON.stringify(scored.reasons),scored.needScore,scored.contactabilityScore,scored.activityScore,scored.confidenceScore,row.id)
      }
    }
  })
  migrate()
}
